import fs from 'node:fs'
import path from 'node:path'

import { SAMPLE_RATE, joinSamples, parseOptions, resolveRepoRoot, silence } from './bench-io.mjs'
import { expectedIndexBytes, judgeTransfer, pagesToJudge, programmerOptionsFromEnv, restoreFirmware } from './eeprom-check.mjs'
import {
    DATA_PAGES,
    DEFAULT_AMPLITUDE,
    DEFAULT_PASSES,
    ENTRY_HEADER_BYTES,
    PAGE_BYTES,
    buildStorageImage,
    createFastIntervals,
    encodeFastBlocks,
    encodeFastEntries,
    renderIntervals
} from './fast-transfer.mjs'
import { FALLBACK_PAUSE_SECONDS, TRANSFER_MODES } from './transfer-signal.mjs'
import { createTransferSamples } from './transfer-tone.mjs'

/*
 * End-to-end check of a transfer on a real board: flash the firmware under test, play a transfer, read
 * back what the external EEPROM holds and say which protocol stored it. The hardware steps are passed in,
 * so the sequence itself is covered by host tests.
 */

const TEXT_CHARACTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 '

/**
 * Pages per entry of a test library, repeated until the requested size is reached. A short entry after
 * a long one and entries that never end on a page boundary make the two protocols leave different bytes
 * behind (see expectedCompatiblePages()), so the check can tell which one stored the library.
 */
export const ENTRY_PAGE_PATTERN = Object.freeze([2, 1, 3, 4])

/** Size of the default test library in data pages: the first three entries of ENTRY_PAGE_PATTERN. */
export const DEFAULT_LIBRARY_PAGES = 6

/** Time the firmware needs after reset before its receiver listens, in milliseconds. */
export const BOOT_WAIT_MS = 2500

/** Time for the last EEPROM writes and the reload after the signal has ended, in milliseconds. */
export const STORE_WAIT_MS = 1500

/** Pause between two transfers that are played without a reset in between, in milliseconds. */
export const TRANSFER_GAP_MS = 2000

const OPTION_SCHEMA = Object.freeze({
    fast: 'boolean',
    compatible: 'boolean',
    firmware: 'string',
    against: 'string',
    helper: 'string',
    pages: 'number',
    'fast-pages': 'number',
    passes: 'number',
    'fast-amplitude': 'number',
    'compatible-level': 'number',
    'drop-commit': 'boolean',
    editor: 'string',
    transfers: 'number',
    runs: 'number',
    expect: 'string',
    wav: 'string',
    shots: 'string',
    'keep-helper': 'boolean'
})

/**
 * Check that an option holds an integer in a range.
 *
 * @param {number} value Value to check.
 * @param {string} name Option name for the error message.
 * @param {number} min Smallest allowed value.
 * @param {number} max Largest allowed value.
 * @returns {number} The value.
 */
function requireInteger(value, name, min, max) {
    if (!Number.isInteger(value) || value < min || value > max) {
        throw new RangeError(`${name} must be an integer between ${min} and ${max}`)
    }
    return value
}

/**
 * Parse the options of the verification script.
 *
 * @param {string[]} [argv=[]] CLI arguments without `node` or script path.
 * @param {NodeJS.ProcessEnv} [env=process.env] Environment values.
 * @returns {object} Parsed options, see the usage text in scripts/verify-transfer.mjs.
 */
export function parseVerifyArgs(argv = [], env = process.env) {
    const repoRoot = resolveRepoRoot()
    const { options: given, positional } = parseOptions(argv, OPTION_SCHEMA)

    if (positional.length > 0) {
        throw new RangeError(`unexpected argument ${positional[0]}`)
    }
    if (given.fast && given.compatible) {
        throw new RangeError('use either --fast or --compatible, or neither to play both signals')
    }

    const options = {
        mode: given.fast ? 'fast' : given.compatible ? 'compatible' : 'auto',
        firmwareHex: path.resolve(given.firmware ?? path.join(repoRoot, 'firmware', '.pio', 'build', 'release', 'firmware.hex')),
        againstHex: given.against ? path.resolve(given.against) : null,
        helperHex: path.resolve(
            given.helper ?? path.join(repoRoot, 'firmware', 'bench', 'eecheck', '.pio', 'build', 'eecheck', 'firmware.hex')
        ),
        pages: requireInteger(given.pages ?? DEFAULT_LIBRARY_PAGES, '--pages', 0, DATA_PAGES),
        fastPages: given['fast-pages'] === undefined ? null : requireInteger(given['fast-pages'], '--fast-pages', 0, DATA_PAGES),
        passes: requireInteger(given.passes ?? DEFAULT_PASSES, '--passes', 1, 10),
        fastAmplitude: given['fast-amplitude'] ?? DEFAULT_AMPLITUDE,
        compatibleLevel: given['compatible-level'] ?? 1,
        dropCommit: Boolean(given['drop-commit']),
        editorDir: given.editor ? path.resolve(given.editor) : null,
        transfers: requireInteger(given.transfers ?? 1, '--transfers', 1, 10),
        runs: requireInteger(given.runs ?? 1, '--runs', 1, 100),
        expect: given.expect ?? null,
        wavFile: given.wav ? path.resolve(given.wav) : null,
        shots: given.shots ?? null,
        restore: !given['keep-helper'],
        ...programmerOptionsFromEnv(env)
    }

    if (!(options.fastAmplitude > 0 && options.fastAmplitude <= 1)) {
        throw new RangeError('--fast-amplitude must be above 0 and at most 1')
    }
    if (!(options.compatibleLevel > 0 && options.compatibleLevel <= 1)) {
        throw new RangeError('--compatible-level must be above 0 and at most 1')
    }
    if (options.expect !== null && !['fast', 'compatible', 'empty'].includes(options.expect)) {
        throw new RangeError('--expect must be fast, compatible or empty')
    }
    if (options.pages === 0 && options.mode !== 'fast') {
        // The old protocol has no frame for an empty library.
        throw new RangeError('--pages 0 (an empty library) can only be sent with --fast')
    }
    if (options.editorDir !== null) {
        for (const [flag, used] of [
            ['--fast-pages', options.fastPages !== null],
            ['--drop-commit', options.dropCommit],
            ['--passes', given.passes !== undefined],
            ['--fast-amplitude', given['fast-amplitude'] !== undefined],
            ['--compatible-level', given['compatible-level'] !== undefined]
        ]) {
            if (used) {
                throw new RangeError(`${flag} shapes the bench encoder's signal and cannot be combined with --editor`)
            }
        }
    }

    return options
}

/**
 * Split a library size into the page counts of its entries.
 *
 * @param {number} pages Data pages the library has to fill.
 * @returns {number[]} Pages per entry.
 */
export function planEntryPages(pages) {
    const plan = []
    let remaining = pages

    for (let index = 0; remaining > 0; index += 1) {
        const entryPages = Math.min(ENTRY_PAGE_PATTERN[index % ENTRY_PAGE_PATTERN.length], remaining)
        plan.push(entryPages)
        remaining -= entryPages
    }

    return plan
}

/**
 * Create a test library of random texts that fills a number of data pages.
 *
 * @param {number} pages Data pages to fill.
 * @param {() => number} [random=Math.random] Random source returning values in [0, 1).
 * @returns {Array<{type: string, text: string, speed: number, delay: number, direction: number, repeat: number}>} Patterns to transfer.
 */
export function createTextLibrary(pages, random = Math.random) {
    return planEntryPages(pages).map((entryPages) => {
        // Stay 1..20 bytes short of the page boundary, see ENTRY_PAGE_PATTERN.
        const length = entryPages * PAGE_BYTES - ENTRY_HEADER_BYTES - 1 - Math.floor(random() * 20)
        const characters = Array.from({ length }, () => TEXT_CHARACTERS[Math.floor(random() * TEXT_CHARACTERS.length)])
        // A leading space would scroll in as blank columns and look like an empty display.
        characters[0] = 'T'
        return { type: 'text', text: characters.join(''), speed: 13, delay: 0, direction: 0, repeat: 0 }
    })
}

/**
 * Build the signal of one bench transfer and the libraries its two parts carry.
 *
 * @param {object} options Parsed options, see parseVerifyArgs().
 * @param {() => number} [random=Math.random] Random source returning values in [0, 1).
 * @returns {{samples: Float32Array, fastEntries: Uint8Array[], compatibleEntries: Uint8Array[], fastSeconds: number}} Signal, the stored bytes of both libraries and the length of the fast part.
 */
export function createBenchTransfer(options, random = Math.random) {
    const patterns = createTextLibrary(options.pages, random)
    const fastPatterns = options.fastPages === null ? patterns : createTextLibrary(options.fastPages, random)
    const compatibleEntries = encodeFastEntries(patterns)
    const fastEntries = encodeFastEntries(fastPatterns)
    const parts = []
    let fastSeconds = 0

    if (options.mode !== 'compatible') {
        // The id comes from the same source as the library, so a seeded source gives a reproducible signal. 0 is reserved.
        const sessionId = 1 + Math.floor(random() * 0xffff)
        const blocks = encodeFastBlocks(buildStorageImage(fastEntries), sessionId)
        // Page 0 travels last and commits the transfer; without it the receiver must not keep the library.
        const sent = options.dropCommit ? blocks.slice(0, -1) : blocks
        const fast = renderIntervals(createFastIntervals(sent, { passes: options.passes }), options.fastAmplitude)
        fastSeconds = fast.length / SAMPLE_RATE
        parts.push(fast)
    }
    if (options.mode === 'auto') {
        parts.push(silence(FALLBACK_PAUSE_SECONDS))
    }
    if (options.mode !== 'fast') {
        parts.push(createTransferSamples(patterns).map((sample) => sample * options.compatibleLevel))
    }

    return { samples: joinSamples(...parts), fastEntries, compatibleEntries, fastSeconds }
}

/**
 * What a correct board holds after the transfer the options describe.
 *
 * @param {object} options Parsed options, see parseVerifyArgs().
 * @returns {'fast'|'compatible'|'empty'|'any'} Expected storing protocol; 'any' accepts either one.
 */
export function expectedOutcome(options) {
    if (options.expect) {
        return options.expect
    }
    if (options.mode === 'compatible') {
        return 'compatible'
    }
    if (options.mode === 'fast') {
        return options.dropCommit ? 'empty' : 'fast'
    }
    // Both signals: firmware 1.1 stores the fast one, older firmware the old one. Without the commit
    // block every firmware has to fall back to the old signal.
    return options.dropCommit ? 'compatible' : 'any'
}

/**
 * Write a list of page numbers so that a long one stays readable: neighbours are joined into ranges.
 *
 * @param {number[]} pages Page numbers, ascending.
 * @returns {string} For example `0, 9-10, 175-255`, or `none` for an empty list.
 */
export function formatPages(pages) {
    const ranges = []

    for (const page of pages) {
        const last = ranges.at(-1)
        if (last && page === last.end + 1) {
            last.end = page
        } else {
            ranges.push({ start: page, end: page })
        }
    }

    return ranges.map(({ start, end }) => (start === end ? `${start}` : `${start}-${end}`)).join(', ') || 'none'
}

/**
 * Turn the board's answer into a pass or fail.
 *
 * @param {'fast'|'compatible'|'empty'|'any'} expected Result of expectedOutcome().
 * @param {{storedBy: 'fast'|'compatible'|'both'|null, empty: boolean, indexOk: boolean, fastMismatches: number[], compatibleMismatches: number[]}} verdict Result of judgeTransfer().
 * @returns {{ok: boolean, message: string}} Outcome and a one-line explanation.
 */
export function describeVerdict(expected, verdict) {
    const names = { fast: 'the fast protocol', compatible: 'the old protocol', both: 'either protocol (identical result)' }

    if (expected === 'empty') {
        return verdict.empty
            ? { ok: true, message: 'The library is empty, as it has to be after an interrupted fast transfer.' }
            : { ok: false, message: 'The board still lists entries although the fast transfer was never committed.' }
    }

    if (verdict.storedBy === null) {
        const state = verdict.empty ? ' The library is empty.' : verdict.indexOk ? '' : ' The index page does not list the entries.'
        // Only the protocol that had to store the library is of interest; the other list would name every
        // page on which the two protocols leave different bytes.
        const differences = [
            expected === 'compatible' ? null : `from a fast transfer: ${formatPages(verdict.fastMismatches)}`,
            expected === 'fast' ? null : `from a transfer with the old protocol: ${formatPages(verdict.compatibleMismatches)}`
        ].filter(Boolean)
        return {
            ok: false,
            message: `The EEPROM does not hold the transferred library.${state} Pages that differ ${differences.join('; ')}.`
        }
    }

    const ok = expected === 'any' || verdict.storedBy === 'both' || verdict.storedBy === expected
    return {
        ok,
        message: ok
            ? `The library was stored correctly by ${names[verdict.storedBy]}.`
            : `The library was stored by ${names[verdict.storedBy]}, expected ${names[expected]}.`
    }
}

/**
 * Put the runs of a session in order. With an image to compare against, every run is done with that image
 * first and with the firmware under test right after it, so both meet the same conditions: the old
 * protocol has no repeats, and a disturbance on the audio path breaks a long transfer for any firmware.
 *
 * @param {{firmwareHex: string, againstHex: string|null, runs: number, restore: boolean}} options Parsed options, see parseVerifyArgs().
 * @returns {Array<{firmwareHex: string, role: 'test'|'comparison', restore: boolean}>} One entry per run on the board; the board keeps the firmware under test after the last one.
 */
export function planVerifyRuns(options) {
    const plan = []

    for (let run = 0; run < options.runs; run += 1) {
        if (options.againstHex) {
            plan.push({ firmwareHex: options.againstHex, role: 'comparison', restore: false })
        }
        // Every run starts by flashing its image, so only the last one has to put the firmware back.
        plan.push({ firmwareHex: options.firmwareHex, role: 'test', restore: options.restore && run === options.runs - 1 })
    }

    return plan
}

/**
 * Count the outcomes of a session.
 *
 * @param {Array<{firmwareHex: string, role: 'test'|'comparison', ok: boolean}>} results Outcome of every run, see planVerifyRuns().
 * @returns {{ok: boolean, lines: string[]}} Whether every run of the firmware under test passed, and the lines to print: none for a single run, one per image otherwise.
 */
export function summarizeRuns(results) {
    const tested = results.filter((result) => result.role === 'test')
    const compared = results.filter((result) => result.role === 'comparison')
    /**
     * Count the runs that passed.
     *
     * @param {Array<{ok: boolean}>} runs Runs of one image.
     * @returns {string} For example `2 of 3 runs passed`.
     */
    const tally = (runs) => `${runs.filter((run) => run.ok).length} of ${runs.length} runs passed`
    const lines = []

    if (compared.length > 0) {
        lines.push(`${path.basename(tested[0].firmwareHex)} (under test): ${tally(tested)}`)
        lines.push(`${path.basename(compared[0].firmwareHex)} (comparison): ${tally(compared)}`)
    } else if (tested.length > 1) {
        lines.push(tally(tested))
    }

    return { ok: tested.every((result) => result.ok), lines }
}

/**
 * Run one verification on the board.
 *
 * @param {object} options Parsed options, see parseVerifyArgs().
 * @param {{flash: (hexPath: string) => Promise<void>, play: (samples: Float32Array) => Promise<void>, readBoardState: (pages: number[], indexLength: number) => Promise<{checksums: Map<number, number>, indexBytes: Uint8Array}>, sleep: (ms: number) => Promise<void>, log: (message: string) => void, createTransfer?: (options: object) => {samples: Float32Array, fastEntries: Uint8Array[], compatibleEntries: Uint8Array[], fastSeconds: number}, takeShots?: (name: string) => Promise<string>}} board Hardware steps; createTransfer replaces the bench encoder (used for the web editor's signal).
 * @returns {Promise<{ok: boolean, message: string}>} Outcome and a one-line explanation.
 */
export async function verifyTransfer(options, board) {
    for (const [name, file] of [
        ['firmware under test', options.firmwareHex],
        ['helper firmware', options.helperHex]
    ]) {
        if (!fs.existsSync(file)) {
            throw new Error(
                `Missing ${name} ${file}. Build it first: "pio run -e release" in firmware/ and "pio run" in firmware/bench/eecheck/.`
            )
        }
    }

    const createTransfer = board.createTransfer ?? createBenchTransfer
    let transfer

    // A reset also clears the firmware's receive buffer, which expectedCompatiblePages() relies on.
    board.log(`Flashing ${path.basename(options.firmwareHex)} and waiting for it to boot`)
    await board.flash(options.firmwareHex)
    await board.sleep(BOOT_WAIT_MS)

    for (let index = 0; index < options.transfers; index += 1) {
        transfer = createTransfer(options)
        const pages = buildStorageImage(transfer.fastEntries).size
        board.log(
            `Playing transfer ${index + 1} of ${options.transfers}: ${(transfer.samples.length / SAMPLE_RATE).toFixed(1)} s, fast part ${transfer.fastSeconds.toFixed(1)} s, ${pages} pages`
        )
        await board.play(transfer.samples)
        await board.sleep(index + 1 < options.transfers ? TRANSFER_GAP_MS : STORE_WAIT_MS)
    }

    if (options.shots && board.takeShots) {
        board.log(`Camera contact sheet: ${await board.takeShots(options.shots)}`)
    }

    try {
        board.log('Reading the EEPROM back through the helper firmware')
        // The index is compared byte by byte, so it has to be read as far as the library has entries.
        const indexLength = expectedIndexBytes(transfer.compatibleEntries).length
        const state = await board.readBoardState(pagesToJudge(transfer.fastEntries, transfer.compatibleEntries), indexLength)
        const verdict = judgeTransfer(transfer.fastEntries, transfer.compatibleEntries, state.checksums, state.indexBytes)
        return describeVerdict(expectedOutcome(options), verdict)
    } finally {
        if (options.restore) {
            board.log(`Restoring ${path.basename(options.firmwareHex)}`)
            await restoreFirmware(options.firmwareHex, board.flash)
        }
    }
}

export { TRANSFER_MODES }
