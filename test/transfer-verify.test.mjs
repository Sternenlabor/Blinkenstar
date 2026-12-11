import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createRandom } from '../scripts/lib/adc-channel.mjs'
import { SAMPLE_RATE, resolveRepoRoot } from '../scripts/lib/bench-io.mjs'
import { expectedCompatiblePages, expectedFastPages, expectedIndexBytes } from '../scripts/lib/eeprom-check.mjs'
import {
    BLOCK_BYTES,
    DATA_PAGES,
    GAP_INTERVALS,
    PAGE_BYTES,
    SHORT_SAMPLES,
    SYNC_SAMPLES,
    crc16,
    encodeFastEntries
} from '../scripts/lib/fast-transfer.mjs'
import { FALLBACK_PAUSE_SECONDS } from '../scripts/lib/transfer-signal.mjs'
import { createTransferSamples } from '../scripts/lib/transfer-tone.mjs'
import {
    BOOT_WAIT_MS,
    DEFAULT_LIBRARY_PAGES,
    ENTRY_PAGE_PATTERN,
    STORE_WAIT_MS,
    TRANSFER_GAP_MS,
    createBenchTransfer,
    createTextLibrary,
    describeVerdict,
    expectedOutcome,
    formatPages,
    parseVerifyArgs,
    planEntryPages,
    planVerifyRuns,
    summarizeRuns,
    verifyTransfer
} from '../scripts/lib/transfer-verify.mjs'

const repoRoot = resolveRepoRoot()

/**
 * Compute the checksums a board reports for a set of pages.
 *
 * @param {Map<number, Uint8Array>} pages Page contents by page number.
 * @returns {Map<number, number>} CRC-16 by page number.
 */
function checksumsOf(pages) {
    return new Map([...pages].map(([page, data]) => [page, crc16(data)]))
}

/**
 * Create two existing files that stand in for the firmware images.
 *
 * @param {import('node:test').TestContext} t Test context.
 * @returns {{firmwareHex: string, helperHex: string}} Paths of the files.
 */
function createImages(t) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'blinkenstar-verify-test-'))
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }))

    const firmwareHex = path.join(directory, 'firmware.hex')
    const helperHex = path.join(directory, 'eecheck.hex')
    fs.writeFileSync(firmwareHex, '')
    fs.writeFileSync(helperHex, '')
    return { firmwareHex, helperHex }
}

/**
 * Create a board whose steps only record what was asked of them.
 *
 * @param {(pages: number[], indexLength: number) => {checksums: Map<number, number>, indexBytes: Uint8Array}} readBoardState Answer of the pretended board.
 * @param {object} [extra={}] Additional board steps.
 * @returns {{steps: string[], logs: string[], board: object}} Recorded steps, log lines and the board.
 */
function recordingBoard(readBoardState, extra = {}) {
    const steps = []
    const logs = []

    return {
        steps,
        logs,
        board: {
            /**
             * Record a flash.
             *
             * @param {string} hexPath Image that would be flashed.
             */
            flash: async (hexPath) => {
                steps.push(`flash ${path.basename(hexPath)}`)
            },
            /**
             * Record a playback.
             *
             * @param {Float32Array} samples Signal that would be played.
             */
            play: async (samples) => {
                steps.push(`play ${samples.length}`)
            },
            /**
             * Record a read-back and return the pretended board state.
             *
             * @param {number[]} pages Pages that were asked for.
             * @param {number} indexLength Index bytes that were asked for.
             * @returns {Promise<{checksums: Map<number, number>, indexBytes: Uint8Array}>} Board state.
             */
            readBoardState: async (pages, indexLength) => {
                steps.push(`read ${pages.join(',')}`)
                return readBoardState(pages, indexLength)
            },
            /**
             * Record a wait.
             *
             * @param {number} ms Time that would be waited.
             */
            sleep: async (ms) => {
                steps.push(`sleep ${ms}`)
            },
            /**
             * Collect a log line.
             *
             * @param {string} message Log line.
             */
            log: (message) => {
                logs.push(message)
            },
            ...extra
        }
    }
}

/**
 * Without arguments the tool tests the release build with the signal the web editor plays.
 */
test('options default to the complete signal and the release build', () => {
    const options = parseVerifyArgs([], {})

    assert.equal(options.mode, 'auto')
    assert.equal(options.firmwareHex, path.join(repoRoot, 'firmware', '.pio', 'build', 'release', 'firmware.hex'))
    assert.equal(options.helperHex, path.join(repoRoot, 'firmware', 'bench', 'eecheck', '.pio', 'build', 'eecheck', 'firmware.hex'))
    assert.equal(options.pages, DEFAULT_LIBRARY_PAGES)
    assert.equal(options.fastPages, null)
    assert.equal(options.passes, 2)
    assert.equal(options.fastAmplitude, 0.8)
    assert.equal(options.compatibleLevel, 1)
    assert.equal(options.dropCommit, false)
    assert.equal(options.editorDir, null)
    assert.equal(options.transfers, 1)
    assert.equal(options.runs, 1)
    assert.equal(options.expect, null)
    assert.equal(options.wavFile, null)
    assert.equal(options.shots, null)
    assert.equal(options.restore, true)
    assert.deepEqual([options.avrdudeBin, options.mcu, options.programmer, options.port], ['avrdude', 'attiny88', 'atmelice_isp', 'usb'])
})

/**
 * Every option of the usage text is understood.
 */
test('options select signal, library, images and programmer', () => {
    const options = parseVerifyArgs(
        [
            '--fast',
            '--pages',
            '40',
            '--fast-pages',
            '12',
            '--passes',
            '1',
            '--fast-amplitude',
            '0.5',
            '--compatible-level',
            '0.25',
            '--drop-commit',
            '--transfers',
            '2',
            '--runs',
            '3',
            '--expect',
            'empty',
            '--firmware',
            'old.hex',
            '--helper',
            'helper.hex',
            '--wav',
            'signal.wav',
            '--shots',
            'after',
            '--keep-helper'
        ],
        { PROGRAMMER: 'usbasp', PORT: 'usb:01' }
    )

    assert.equal(options.mode, 'fast')
    assert.equal(options.pages, 40)
    assert.equal(options.fastPages, 12)
    assert.equal(options.passes, 1)
    assert.equal(options.fastAmplitude, 0.5)
    assert.equal(options.compatibleLevel, 0.25)
    assert.equal(options.dropCommit, true)
    assert.equal(options.transfers, 2)
    assert.equal(options.runs, 3)
    assert.equal(options.expect, 'empty')
    assert.equal(options.firmwareHex, path.resolve('old.hex'))
    assert.equal(options.helperHex, path.resolve('helper.hex'))
    assert.equal(options.wavFile, path.resolve('signal.wav'))
    assert.equal(options.shots, 'after')
    assert.equal(options.restore, false)
    assert.equal(options.programmer, 'usbasp')
    assert.equal(options.port, 'usb:01')

    assert.equal(parseVerifyArgs(['--compatible'], {}).mode, 'compatible')
    assert.equal(parseVerifyArgs(['--editor', 'checkout'], {}).editorDir, path.resolve('checkout'))
    assert.equal(parseVerifyArgs(['--fast', '--pages', '0'], {}).pages, 0)
    assert.equal(parseVerifyArgs(['--pages', String(DATA_PAGES)], {}).pages, DATA_PAGES)
})

/**
 * Combinations that cannot work are refused before the board is touched.
 */
test('options that contradict each other are refused', () => {
    assert.throws(() => parseVerifyArgs(['--fast', '--compatible'], {}), /either --fast or --compatible/)
    assert.throws(() => parseVerifyArgs(['--pages', '0'], {}), /empty library\) can only be sent with --fast/)
    assert.throws(() => parseVerifyArgs(['--compatible', '--pages', '0'], {}), /only be sent with --fast/)
    assert.throws(() => parseVerifyArgs(['--pages', '249'], {}), /--pages must be an integer between 0 and 248/)
    assert.throws(() => parseVerifyArgs(['--pages', '2.5'], {}), /--pages must be an integer/)
    assert.throws(() => parseVerifyArgs(['--passes', '0'], {}), /--passes/)
    assert.throws(() => parseVerifyArgs(['--transfers', '0'], {}), /--transfers/)
    assert.throws(() => parseVerifyArgs(['--runs', '0'], {}), /--runs/)
    assert.throws(() => parseVerifyArgs(['--fast-amplitude', '1.5'], {}), /--fast-amplitude/)
    assert.throws(() => parseVerifyArgs(['--fast-amplitude', '0'], {}), /--fast-amplitude/)
    assert.throws(() => parseVerifyArgs(['--compatible-level', '2'], {}), /--compatible-level/)
    assert.throws(() => parseVerifyArgs(['--expect', 'magic'], {}), /--expect must be fast, compatible or empty/)
    assert.throws(() => parseVerifyArgs(['--volume', '3'], {}), /unknown option --volume/)
    assert.throws(() => parseVerifyArgs(['stray'], {}), /unexpected argument stray/)
    for (const flag of [
        ['--fast-pages', '3'],
        ['--drop-commit'],
        ['--passes', '1'],
        ['--fast-amplitude', '0.5'],
        ['--compatible-level', '0.5']
    ]) {
        assert.throws(
            () => parseVerifyArgs(['--editor', 'checkout', ...flag], {}),
            new RegExp(`${flag[0]} shapes the bench encoder's signal`)
        )
    }
})

/**
 * The library is cut into entries of changing size so the stale-buffer effect of the old protocol shows.
 */
test('library plan fills exactly the requested number of pages', () => {
    assert.deepEqual(planEntryPages(DEFAULT_LIBRARY_PAGES), [2, 1, 3])
    assert.deepEqual(planEntryPages(0), [])
    assert.deepEqual(planEntryPages(1), [1])
    assert.deepEqual(planEntryPages(11), [2, 1, 3, 4, 1])
    assert.deepEqual(planEntryPages(12), [2, 1, 3, 4, 2])

    const full = planEntryPages(DATA_PAGES)
    assert.equal(
        full.reduce((sum, pages) => sum + pages, 0),
        DATA_PAGES
    )
    assert.deepEqual(full.slice(0, 8), [...ENTRY_PAGE_PATTERN, ...ENTRY_PAGE_PATTERN])
    // A short entry directly after a longer one is what makes the two protocols differ.
    assert.ok(ENTRY_PAGE_PATTERN[1] < ENTRY_PAGE_PATTERN[0])
})

/**
 * No entry may end on a page boundary, or the verdict could not tell the protocols apart.
 */
test('test library fills its pages without ending on a page boundary', () => {
    for (const pages of [1, DEFAULT_LIBRARY_PAGES, 40, DATA_PAGES]) {
        const library = createTextLibrary(pages, createRandom(pages))
        const entries = encodeFastEntries(library)
        const plan = planEntryPages(pages)

        assert.equal(library.length, plan.length)
        entries.forEach((entry, index) => {
            assert.equal(Math.ceil(entry.length / PAGE_BYTES), plan[index], `entry ${index} of ${pages} pages`)
            assert.notEqual(entry.length % PAGE_BYTES, 0)
        })
        for (const pattern of library) {
            assert.match(pattern.text, /^T[A-Z0-9 ]*$/)
        }
        assert.equal(expectedFastPages(entries).size, pages + Math.ceil((1 + entries.length) / PAGE_BYTES))
        // The same library looks different after the old protocol, see expectedCompatiblePages().
        if (pages >= 3) {
            const fast = expectedFastPages(entries)
            const differing = [...expectedCompatiblePages(entries)].filter(
                ([page, data]) => Buffer.compare(Buffer.from(data), Buffer.from(fast.get(page))) !== 0
            )
            assert.ok(differing.length > 0)
        }
    }

    assert.deepEqual(createTextLibrary(0), [])
    assert.deepEqual(createTextLibrary(6, createRandom(9)), createTextLibrary(6, createRandom(9)))
})

/**
 * The bench signal has the same structure as the editor's: fast part, pause, old protocol.
 */
test('bench transfer is built from the selected signals', () => {
    const base = parseVerifyArgs([], {})
    const auto = createBenchTransfer(base, createRandom(1))
    const fast = createBenchTransfer({ ...base, mode: 'fast' }, createRandom(1))
    const compatible = createBenchTransfer({ ...base, mode: 'compatible' }, createRandom(1))
    const pause = Math.round(FALLBACK_PAUSE_SECONDS * SAMPLE_RATE)
    const slow = createTransferSamples(createTextLibrary(DEFAULT_LIBRARY_PAGES, createRandom(1)))

    assert.deepEqual(auto.fastEntries, auto.compatibleEntries)
    assert.deepEqual(auto.fastEntries, encodeFastEntries(createTextLibrary(DEFAULT_LIBRARY_PAGES, createRandom(1))))
    assert.equal(compatible.samples.length, slow.length)
    assert.equal(compatible.fastSeconds, 0)
    assert.equal(fast.samples.length, Math.round(fast.fastSeconds * SAMPLE_RATE))
    // The fast part depends on the random session id, so only its structure is compared.
    assert.equal(auto.samples.length, Math.round(auto.fastSeconds * SAMPLE_RATE) + pause + slow.length)
    const fastLength = Math.round(auto.fastSeconds * SAMPLE_RATE)
    assert.ok(auto.samples.subarray(fastLength, fastLength + pause).every((sample) => sample === 0))
    assert.deepEqual(auto.samples.subarray(fastLength + pause), slow)
    assert.ok(auto.samples.subarray(0, fastLength).every((sample) => Math.abs(Math.abs(sample) - 0.8) < 1e-6))
})

/**
 * The bench can shape the signal in ways the editor never does, to probe the receiver's limits.
 */
test('bench transfer honours level, passes, a separate fast library and a missing commit block', () => {
    const base = parseVerifyArgs(['--fast'], {})
    // Lower bound of one block: gap, sync interval and 38 bytes of short intervals.
    const blockSamples = (GAP_INTERVALS + BLOCK_BYTES * 8) * SHORT_SAMPLES + SYNC_SAMPLES

    const twoPasses = createBenchTransfer(base, createRandom(2))
    const onePass = createBenchTransfer({ ...base, passes: 1 }, createRandom(2))
    assert.ok(twoPasses.samples.length - onePass.samples.length >= 7 * blockSamples)

    const quiet = createBenchTransfer({ ...base, fastAmplitude: 0.25 }, createRandom(2))
    assert.ok(quiet.samples.every((sample) => Math.abs(Math.abs(sample) - 0.25) < 1e-6))

    // The same seed gives the same library and session id, so the two signals differ by the commit block only.
    const dropped = createBenchTransfer({ ...base, passes: 1, dropCommit: true }, createRandom(2))
    assert.ok(onePass.samples.length - dropped.samples.length >= blockSamples)
    assert.ok(onePass.samples.length - dropped.samples.length < 2 * blockSamples)
    assert.deepEqual(createBenchTransfer({ ...base, passes: 1 }, createRandom(2)).samples, onePass.samples)
    // The library the board is checked against is still the complete one.
    assert.deepEqual(dropped.fastEntries, onePass.fastEntries)

    const split = createBenchTransfer({ ...parseVerifyArgs([], {}), fastPages: 12 }, createRandom(2))
    assert.equal(expectedCompatiblePages(split.compatibleEntries).size, DEFAULT_LIBRARY_PAGES)
    assert.equal(expectedCompatiblePages(split.fastEntries).size, 12)

    const scaled = createBenchTransfer({ ...parseVerifyArgs(['--compatible'], {}), compatibleLevel: 0.5 }, createRandom(2))
    const full = createBenchTransfer(parseVerifyArgs(['--compatible'], {}), createRandom(2))
    assert.ok(scaled.samples.every((sample, index) => Math.abs(sample - full.samples[index] * 0.5) < 1e-6))

    const empty = createBenchTransfer({ ...base, pages: 0 }, createRandom(2))
    assert.deepEqual(empty.fastEntries, [])
    assert.ok(empty.samples.length > 0)
})

/**
 * What counts as a pass depends on the signal that was played.
 */
test('expected outcome follows the played signal', () => {
    const base = parseVerifyArgs([], {})

    assert.equal(expectedOutcome(base), 'any')
    assert.equal(expectedOutcome({ ...base, mode: 'fast' }), 'fast')
    assert.equal(expectedOutcome({ ...base, mode: 'compatible' }), 'compatible')
    // An uncommitted fast transfer must leave the library empty, or be replaced by the old signal after it.
    assert.equal(expectedOutcome({ ...base, mode: 'fast', dropCommit: true }), 'empty')
    assert.equal(expectedOutcome({ ...base, dropCommit: true }), 'compatible')
    assert.equal(expectedOutcome({ ...base, expect: 'compatible' }), 'compatible')
    assert.equal(expectedOutcome({ ...base, mode: 'fast', expect: 'empty' }), 'empty')
})

/**
 * The verdict is turned into one line a person can act on.
 */
test('verdicts are explained in one line', () => {
    const verdict = (storedBy, extra = {}) => ({
        storedBy,
        empty: false,
        indexOk: true,
        fastMismatches: [],
        compatibleMismatches: [],
        ...extra
    })

    assert.deepEqual(describeVerdict('any', verdict('fast')), {
        ok: true,
        message: 'The library was stored correctly by the fast protocol.'
    })
    assert.deepEqual(describeVerdict('any', verdict('compatible')), {
        ok: true,
        message: 'The library was stored correctly by the old protocol.'
    })
    assert.equal(describeVerdict('fast', verdict('fast')).ok, true)
    assert.equal(describeVerdict('fast', verdict('both')).ok, true)
    assert.equal(describeVerdict('compatible', verdict('both')).ok, true)
    assert.deepEqual(describeVerdict('fast', verdict('compatible')), {
        ok: false,
        message: 'The library was stored by the old protocol, expected the fast protocol.'
    })
    assert.deepEqual(describeVerdict('compatible', verdict('fast')), {
        ok: false,
        message: 'The library was stored by the fast protocol, expected the old protocol.'
    })

    const lost = describeVerdict('any', verdict(null, { empty: true, indexOk: false, fastMismatches: [0, 8], compatibleMismatches: [8] }))
    assert.equal(lost.ok, false)
    assert.match(
        lost.message,
        /does not hold the transferred library\. The library is empty\. Pages that differ from a fast transfer: 0, 8; from a transfer with the old protocol: 8\./
    )
    assert.match(
        describeVerdict('fast', verdict(null, { indexOk: false, fastMismatches: [9] })).message,
        /The index page does not list the entries\./
    )
    // A transfer with one protocol only names the pages that protocol should have written.
    const broken = { fastMismatches: [9, 10, 13, 17], compatibleMismatches: [175, 176, 177, 255] }
    assert.equal(
        describeVerdict('compatible', verdict(null, broken)).message,
        'The EEPROM does not hold the transferred library. Pages that differ from a transfer with the old protocol: 175-177, 255.'
    )
    assert.equal(
        describeVerdict('fast', verdict(null, broken)).message,
        'The EEPROM does not hold the transferred library. Pages that differ from a fast transfer: 9-10, 13, 17.'
    )

    assert.equal(describeVerdict('empty', verdict(null, { empty: true })).ok, true)
    assert.equal(describeVerdict('empty', verdict('fast')).ok, false)
})

/**
 * A full library that broke off names some eighty pages; ranges keep that readable.
 */
test('page lists join neighbours into ranges', () => {
    assert.equal(formatPages([]), 'none')
    assert.equal(formatPages([7]), '7')
    assert.equal(formatPages([0, 8, 9]), '0, 8-9')
    assert.equal(formatPages([0, 9, 10, 13, 175, 176, 177, 178, 255]), '0, 9-10, 13, 175-178, 255')
})

/**
 * With an image to compare against, both images take turns and the firmware under test stays on the board.
 */
test('a comparison alternates the two images and restores the firmware under test last', () => {
    const options = parseVerifyArgs(['--runs', '2', '--firmware', '/images/new.hex', '--against', '/images/old.hex'], {})

    assert.equal(options.againstHex, path.resolve('/images/old.hex'))
    assert.deepEqual(planVerifyRuns(options), [
        { firmwareHex: path.resolve('/images/old.hex'), role: 'comparison', restore: false },
        { firmwareHex: path.resolve('/images/new.hex'), role: 'test', restore: false },
        { firmwareHex: path.resolve('/images/old.hex'), role: 'comparison', restore: false },
        { firmwareHex: path.resolve('/images/new.hex'), role: 'test', restore: true }
    ])

    const single = parseVerifyArgs(['--runs', '3', '--firmware', '/images/new.hex'], {})
    assert.equal(single.againstHex, null)
    assert.deepEqual(
        planVerifyRuns(single).map(({ role, restore }) => `${role} ${restore}`),
        ['test false', 'test false', 'test true']
    )
    // --keep-helper leaves the helper firmware on the board after the last run as well.
    assert.deepEqual(
        planVerifyRuns(parseVerifyArgs(['--keep-helper', '--against', '/images/old.hex'], {})).map(({ restore }) => restore),
        [false, false]
    )
})

/**
 * The summary counts each image on its own; only the firmware under test decides the exit code.
 */
test('runs are counted per image and only the firmware under test decides', () => {
    /**
     * Build the result of one run.
     *
     * @param {'test'|'comparison'} role Which image ran.
     * @param {boolean} ok Outcome.
     * @returns {{firmwareHex: string, role: 'test'|'comparison', ok: boolean}} Result entry.
     */
    const run = (role, ok) => ({ firmwareHex: role === 'test' ? '/images/new.hex' : '/images/old.hex', role, ok })

    assert.deepEqual(summarizeRuns([run('test', true)]), { ok: true, lines: [] })
    assert.deepEqual(summarizeRuns([run('test', false)]), { ok: false, lines: [] })
    assert.deepEqual(summarizeRuns([run('test', true), run('test', false), run('test', true)]), {
        ok: false,
        lines: ['2 of 3 runs passed']
    })
    assert.deepEqual(summarizeRuns([run('comparison', false), run('test', true), run('comparison', true), run('test', true)]), {
        ok: true,
        lines: ['new.hex (under test): 2 of 2 runs passed', 'old.hex (comparison): 1 of 2 runs passed']
    })
    assert.equal(summarizeRuns([run('comparison', true), run('test', false)]).ok, false)
})

/**
 * The sequence on the board: flash, wait for the boot, play, wait for the EEPROM, read back, restore.
 */
test('verification flashes, plays, reads back and restores the firmware', async (t) => {
    const options = { ...parseVerifyArgs(['--fast'], {}), ...createImages(t) }
    const transfer = createBenchTransfer(options, createRandom(4))
    const { steps, logs, board } = recordingBoard(() => ({
        checksums: checksumsOf(expectedFastPages(transfer.fastEntries)),
        indexBytes: Uint8Array.from([...expectedIndexBytes(transfer.fastEntries), ...new Array(50).fill(0)])
    }))

    const result = await verifyTransfer(options, { ...board, createTransfer: () => transfer })

    assert.deepEqual(result, { ok: true, message: 'The library was stored correctly by the fast protocol.' })
    assert.deepEqual(steps, [
        'flash firmware.hex',
        `sleep ${BOOT_WAIT_MS}`,
        `play ${transfer.samples.length}`,
        `sleep ${STORE_WAIT_MS}`,
        'read 0,8,9,10,11,12,13',
        'flash firmware.hex'
    ])
    assert.ok(logs.some((line) => /Playing transfer 1 of 1: \d+\.\d s, fast part \d+\.\d s, 7 pages/.test(line)))
})

/**
 * A board that stored something else fails the check, and the firmware is restored all the same.
 */
test('verification fails when the board holds different data', async (t) => {
    const options = { ...parseVerifyArgs([], {}), ...createImages(t) }
    const { steps, board } = recordingBoard(() => ({ checksums: new Map(), indexBytes: new Uint8Array(60) }))

    const result = await verifyTransfer(options, board)

    assert.equal(result.ok, false)
    assert.match(result.message, /does not hold the transferred library/)
    assert.equal(steps.at(-1), 'flash firmware.hex')
})

/**
 * Transfers played back to back share one boot; only the last one is checked.
 */
test('verification can play several transfers without a reset', async (t) => {
    const options = { ...parseVerifyArgs(['--transfers', '3', '--keep-helper', '--shots', 'after'], {}), ...createImages(t) }
    const transfers = []
    const { steps, logs, board } = recordingBoard(
        () => ({
            checksums: checksumsOf(expectedCompatiblePages(transfers.at(-1).compatibleEntries)),
            indexBytes: expectedIndexBytes(transfers.at(-1).compatibleEntries)
        }),
        {
            /**
             * Create a transfer and remember it.
             *
             * @param {object} transferOptions Options passed on by verifyTransfer().
             * @returns {object} The transfer.
             */
            createTransfer: (transferOptions) => {
                transfers.push(createBenchTransfer(transferOptions, createRandom(10 + transfers.length)))
                return transfers.at(-1)
            },
            /**
             * Pretend to take a camera contact sheet.
             *
             * @param {string} name Name of the sheet.
             * @returns {Promise<string>} Path of the sheet.
             */
            takeShots: async (name) => `${name}-sheet.jpg`
        }
    )

    const result = await verifyTransfer(options, board)

    assert.deepEqual(result, { ok: true, message: 'The library was stored correctly by the old protocol.' })
    assert.equal(transfers.length, 3)
    assert.deepEqual(
        steps.filter((step) => !step.startsWith('play')),
        [
            'flash firmware.hex',
            `sleep ${BOOT_WAIT_MS}`,
            `sleep ${TRANSFER_GAP_MS}`,
            `sleep ${TRANSFER_GAP_MS}`,
            `sleep ${STORE_WAIT_MS}`,
            'read 0,8,9,10,11,12,13'
        ]
    )
    assert.equal(steps.filter((step) => step.startsWith('play')).length, 3)
    assert.ok(logs.includes('Camera contact sheet: after-sheet.jpg'))
})

/**
 * A full library has about a hundred entries. The index of the old protocol is compared byte by byte, so
 * the read-back has to be asked for one byte per entry and the entry count.
 */
test('verification asks for the whole index of a large library', async (t) => {
    const options = { ...parseVerifyArgs(['--compatible', '--pages', '248'], {}), ...createImages(t) }
    const transfer = createBenchTransfer(options, createRandom(7))
    const index = expectedIndexBytes(transfer.compatibleEntries)
    const asked = []
    const { board } = recordingBoard((_pages, indexLength) => {
        asked.push(indexLength)
        // Like the board: whole raw answers, never fewer bytes than were asked for.
        return {
            checksums: checksumsOf(expectedCompatiblePages(transfer.compatibleEntries)),
            indexBytes: Uint8Array.from([...index, ...new Array(28).fill(0xff)]).subarray(0, Math.max(60, indexLength))
        }
    })

    const result = await verifyTransfer(options, { ...board, createTransfer: () => transfer })

    assert.ok(transfer.compatibleEntries.length > 59)
    assert.deepEqual(asked, [1 + transfer.compatibleEntries.length])
    assert.deepEqual(result, { ok: true, message: 'The library was stored correctly by the old protocol.' })
})

/**
 * A failing read-back must not leave the helper firmware on the board.
 */
test('verification restores the firmware when the read-back fails', async (t) => {
    const options = { ...parseVerifyArgs([], {}), ...createImages(t) }
    const { steps, board } = recordingBoard(() => {
        throw new Error('avrdude failed')
    })

    await assert.rejects(() => verifyTransfer(options, board), /avrdude failed/)
    assert.equal(steps.at(-1), 'flash firmware.hex')
    assert.equal(steps.filter((step) => step.startsWith('flash')).length, 2)
})

/**
 * When the firmware cannot be put back the helper is still on the board, and the error has to say so.
 */
test('verification says what state the board is in when the firmware cannot be restored', async (t) => {
    const options = { ...parseVerifyArgs([], {}), ...createImages(t) }
    let flashes = 0
    const { board } = recordingBoard(() => ({ checksums: new Map(), indexBytes: new Uint8Array(60) }), {
        /**
         * Flash once, then fail like avrdude does when the programmer is gone.
         */
        flash: async () => {
            flashes += 1
            if (flashes > 1) {
                throw new Error('no device found')
            }
        }
    })

    await assert.rejects(() => verifyTransfer(options, board), {
        message: /^no device found\nfirmware\.hex could not be put back\.[\s\S]*firmware\/dist\/flash\.sh release/
    })
    assert.equal(flashes, 2)
})

/**
 * Missing builds are reported with the command that creates them, before anything is flashed.
 */
test('verification names the build that is missing', async (t) => {
    const images = createImages(t)
    const { steps, board } = recordingBoard(() => ({ checksums: new Map(), indexBytes: new Uint8Array(60) }))

    await assert.rejects(
        () => verifyTransfer({ ...parseVerifyArgs([], {}), ...images, firmwareHex: path.join(os.tmpdir(), 'missing-firmware.hex') }, board),
        /Missing firmware under test .*pio run -e release/
    )
    await assert.rejects(
        () => verifyTransfer({ ...parseVerifyArgs([], {}), ...images, helperHex: path.join(os.tmpdir(), 'missing-helper.hex') }, board),
        /Missing helper firmware .*firmware\/bench\/eecheck/
    )
    assert.deepEqual(steps, [])
})
