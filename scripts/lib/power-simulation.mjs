import fs from 'node:fs'
import path from 'node:path'

import { createRandom, simulateAdc } from './adc-channel.mjs'
import { judgeTransfer, pagesToJudge } from './eeprom-check.mjs'
import {
    DEFAULT_AMPLITUDE,
    DEFAULT_PASSES,
    INDEX_PAGES,
    PAGE_BYTES,
    buildStorageImage,
    crc16,
    encodeFastEntries
} from './fast-transfer.mjs'
import { BoardSimulator, CPU_HZ, EEPROM_BYTES, parseIntelHex, sharesBetween } from './firmware-sim.mjs'
import {
    BOOT_WAIT_MS,
    STORE_WAIT_MS,
    createBenchTransfer,
    createTextLibrary,
    describeVerdict,
    expectedOutcome
} from './transfer-verify.mjs'

/*
 * Scenarios for the board model of firmware-sim.mjs: what the board does in everyday use, measured from
 * the inside. Every scenario reports, stretch by stretch, how long the CPU was awake, idle and powered
 * down and how long the ADC, the bias divider of the audio input and the analog comparator were on. It
 * also keeps what the matrix showed and what was written to the EEPROM, so two firmware images can be run
 * through the same scenario and compared: a change that is meant to save power must not change either.
 */

/**
 * Typical supply currents in milliamperes at 3.3 V with the 8 MHz oscillator. They turn the measured
 * shares into an estimate; they are not measurements of a board, and the LEDs come on top.
 *
 * - CPU: the typical values of the ATtiny48/88 datasheet for 4 MHz at 3 V (1.4 mA active, 0.25 mA idle),
 *   scaled linearly to 8 MHz and 3.3 V. Power-down is the typical value at 3 V with the watchdog off.
 * - ADC and analog comparator: read off the datasheet's charts of their current over the supply voltage.
 * - Bias divider of the audio input: 8.2 kOhm and 6.8 kOhm across the supply while PA3 is high.
 */
export const TYPICAL_CURRENT_MA = Object.freeze({
    active: 3.1,
    idle: 0.55,
    powerDown: 0.0002,
    adc: 0.2,
    comparator: 0.065,
    bias: 0.22
})

/** Time a button is held for a browse step, and both buttons to switch the board off or on, in seconds. */
const PRESS_SECONDS = 0.1
const SWITCH_OFF_HOLD_SECONDS = 1
const SWITCH_ON_HOLD_SECONDS = 0.3

/** Time the board gets to play its shutdown animation, debounce the buttons and stop, in seconds. */
const SWITCH_OFF_SETTLE_SECONDS = 2

/** Time between two events of the same kind in two runs that still counts as the same behaviour. */
export const DEFAULT_TOLERANCE_MS = 25

/** CPU cycles per reading of a played signal: one conversion of the free-running ADC. */
const READING_CYCLES = 13 * 32

/** A played signal is cut into slices of this many readings, 10 ms, to tell its tones from its silent parts. */
const SLICE_READINGS = 192

/**
 * Difference between the largest and the smallest reading of a slice from which the slice counts as
 * tone. The noise of the input stays below 10 counts, the weakest signal that is still received swings
 * by about 50.
 */
const TONE_SWING = 20

/**
 * Start of the text an empty board scrolls: the firmware version and the name, for example
 * `v1.2 - Blinkenstar`. The text is stored in the image as it is shown.
 */
const VERSION_TEXT = /v(\d+\.\d+) - Blinkenstar/

/**
 * A picture that is replaced within one refresh of the matrix (2.05 ms) is a transition: the firmware
 * changed its picture while the columns were being scanned, so one scan showed columns of the old and of
 * the new picture. Which column the scan had reached is a matter of microseconds and differs from build
 * to build. Pictures shorter than this, in seconds, are left out before two runs are compared.
 */
export const TRANSITION_SECONDS = 0.003

/**
 * Estimate the supply current of the MCU and the audio input for a stretch of a run.
 *
 * @param {{awake: number, idle: number, powerDown: number, adc: number, bias: number, comparator: number}} shares Shares of the stretch, see sharesBetween().
 * @param {typeof TYPICAL_CURRENT_MA} [current=TYPICAL_CURRENT_MA] Currents of the consumers in milliamperes.
 * @returns {number} Average current in milliamperes, without the LEDs.
 */
export function estimateCurrent(shares, current = TYPICAL_CURRENT_MA) {
    const cpu = shares.awake * current.active + shares.idle * current.idle + shares.powerDown * current.powerDown
    const analog = shares.adc * current.adc + shares.comparator * current.comparator + shares.bias * current.bias

    return cpu + analog
}

/**
 * Build the EEPROM contents of a board that has a library of random texts stored.
 *
 * @param {number} pages Data pages the library fills.
 * @param {number} seed Seed of the texts.
 * @returns {Uint8Array} EEPROM image; everything the library does not use is erased.
 */
export function createLibraryImage(pages, seed) {
    const image = new Uint8Array(EEPROM_BYTES).fill(0xff)

    for (const [page, data] of buildStorageImage(encodeFastEntries(createTextLibrary(pages, createRandom(seed))))) {
        image.set(data, page * PAGE_BYTES)
    }
    return image
}

/**
 * One board in one scenario: runs it stretch by stretch and collects what was measured.
 */
class Recording {
    /**
     * @param {Uint8Array} flash Firmware image, see parseIntelHex().
     * @param {Uint8Array} [eeprom] Contents of the EEPROM; erased when left out.
     */
    constructor(flash, eeprom) {
        this.board = new BoardSimulator(flash, { eeprom })
        this.phases = []
        this.checks = []
    }

    /**
     * Do something with the board and measure what it did meanwhile.
     *
     * @param {string} name Name of the stretch in the report.
     * @param {(board: BoardSimulator) => void} action Runs the board.
     * @returns {object} The figures of the stretch, see sharesBetween(), with the estimated current in `current`.
     */
    measure(name, action) {
        const start = this.board.counters()
        action(this.board)
        const shares = sharesBetween(start, this.board.counters())
        const phase = { name, ...shares, current: estimateCurrent(shares) }

        this.phases.push(phase)
        return phase
    }

    /**
     * Put a signal on the audio input and measure its tones and its silent parts apart. A playback is
     * silent before the old signals start and between the fast signal and them; the firmware may sleep
     * there, but not while a tone is on the input.
     *
     * @param {ArrayLike<number>} readings 10-bit ADC readings at the ADC's conversion rate, see simulateAdc().
     * @returns {{signal: object|null, silence: object|null}} Figures of all slices with a tone and of all slices without one, as measure() returns them; null for a part the playback does not have.
     */
    measureSignal(readings) {
        const { board } = this
        const keys = Object.keys(board.counters())
        const zero = Object.fromEntries(keys.map((key) => [key, 0]))
        const totals = { signal: { ...zero }, silence: { ...zero } }

        board.playSignal(readings)
        const startCycle = board.cycle

        for (let first = 0; first < readings.length; first += SLICE_READINGS) {
            const last = Math.min(first + SLICE_READINGS, readings.length)
            let low = Infinity
            let high = -Infinity

            for (let index = first; index < last; index += 1) {
                low = Math.min(low, readings[index])
                high = Math.max(high, readings[index])
            }

            const before = board.counters()
            // Every slice ends on the clock of the signal, so the slices add up to its exact length.
            board.run((startCycle + last * READING_CYCLES - board.cycle) / CPU_HZ)
            const after = board.counters()
            const total = high - low >= TONE_SWING ? totals.signal : totals.silence

            for (const key of keys) {
                total[key] += after[key] - before[key]
            }
        }

        const phases = { signal: null, silence: null }
        for (const name of ['signal', 'silence']) {
            if (totals[name].cycle > 0) {
                const shares = sharesBetween(zero, totals[name])

                phases[name] = { name, ...shares, current: estimateCurrent(shares) }
                this.phases.push(phases[name])
            }
        }
        return phases
    }

    /**
     * Note whether the scenario itself worked, for example that the board really switched off.
     *
     * @param {string} name What was checked.
     * @param {boolean} ok Outcome.
     * @param {string} [detail=''] What was found.
     */
    check(name, ok, detail = '') {
        this.checks.push({ name, ok, detail })
    }

    /**
     * Press or release both buttons.
     *
     * @param {boolean} pressed True to press them.
     */
    setBothButtons(pressed) {
        this.board.setButton('previous', pressed)
        this.board.setButton('next', pressed)
    }

    /**
     * Collect the result of the scenario.
     *
     * @returns {{phases: object[], checks: Array<{name: string, ok: boolean, detail: string}>, frames: Array<{seconds: number, frame: string}>, writes: Array<{seconds: number, address: number, data: number[]}>, seconds: number}} Stretches, checks, every change of the picture on the matrix (eight column bytes as hex), every EEPROM write and the length of the run.
     */
    result() {
        return {
            phases: this.phases,
            checks: this.checks,
            frames: this.board.frames.map(({ cycle, frame }) => ({ seconds: cycle / CPU_HZ, frame })),
            writes: this.board.eeprom.writes.map(({ cycle, address, data }) => ({ seconds: cycle / CPU_HZ, address, data })),
            seconds: this.board.seconds
        }
    }
}

/**
 * The scenarios by name. Each takes the firmware image and the options of resolveOptions().
 *
 * @type {Record<string, {description: string, seconds: number, run: (flash: Uint8Array, options: object) => object}>}
 */
export const SCENARIOS = Object.freeze({
    playback: {
        description: 'a board with a stored library plays its first entry',
        seconds: 6,
        /**
         * Switch the board on and let it play.
         *
         * @param {Uint8Array} flash Firmware image.
         * @param {{pages: number, seed: number, seconds: number}} options Size and seed of the library, length of the measured stretch.
         * @returns {object} Result, see Recording.result().
         */
        run(flash, options) {
            const recording = new Recording(flash, createLibraryImage(options.pages, options.seed))

            // The receiver starts one second after the reset; the stretch after it is the steady state.
            recording.measure('start', (board) => board.run(1.5))
            const playing = recording.measure('playing', (board) => board.run(options.seconds))
            recording.check(
                'the matrix shows the stored text',
                playing.litLeds > 0 && recording.board.frames.length > 2,
                `${recording.board.frames.length} pictures`
            )
            return recording.result()
        }
    },
    empty: {
        description: 'a board without a library scrolls its version text, once around',
        seconds: 14,
        /**
         * Switch on a board whose EEPROM is erased.
         *
         * @param {Uint8Array} flash Firmware image.
         * @param {{seconds: number}} options Length of the measured stretch.
         * @returns {object} Result, see Recording.result().
         */
        run(flash, options) {
            const recording = new Recording(flash)

            recording.measure('start', (board) => board.run(1.5))
            const scrolling = recording.measure('scrolling', (board) => board.run(options.seconds))
            recording.check(
                'the matrix scrolls the built-in text',
                scrolling.litLeds > 0 && recording.board.frames.length > 2,
                `${recording.board.frames.length} pictures`
            )
            return recording.result()
        }
    },
    transfer: {
        description: 'a library is transferred through the model of the audio input and stored',
        seconds: 3,
        /**
         * Play a transfer to the board, as the bench does, and look at the EEPROM afterwards.
         *
         * @param {Uint8Array} flash Firmware image.
         * @param {{mode: 'auto'|'fast'|'compatible', pages: number, seed: number, seconds: number}} options Signal, size and seed of the library, length of the stretch after the transfer.
         * @returns {object} Result, see Recording.result(), with the protocol that stored the library in `storedBy`.
         */
        run(flash, options) {
            const recording = new Recording(flash)
            const transferOptions = {
                mode: options.mode,
                pages: options.pages,
                fastPages: null,
                passes: DEFAULT_PASSES,
                fastAmplitude: DEFAULT_AMPLITUDE,
                compatibleLevel: 1,
                dropCommit: false,
                expect: null
            }
            const transfer = createBenchTransfer(transferOptions, createRandom(options.seed))
            const readings = simulateAdc(transfer.samples, { seed: options.seed })

            recording.measure('start', (board) => board.run(BOOT_WAIT_MS / 1000))
            // Two stretches that are not in a row: all parts of the playback with a tone, and all silent ones.
            recording.measureSignal(readings)
            recording.measure('storing', (board) => board.run(STORE_WAIT_MS / 1000))
            // Back to everyday operation: the CPU has to sleep again once the input is quiet.
            recording.measure('after', (board) => board.run(options.seconds))

            const { memory } = recording.board.eeprom
            const checksums = new Map(
                pagesToJudge(transfer.fastEntries, transfer.compatibleEntries).map((page) => [
                    page,
                    crc16(memory.subarray(page * PAGE_BYTES, (page + 1) * PAGE_BYTES))
                ])
            )
            const verdict = judgeTransfer(
                transfer.fastEntries,
                transfer.compatibleEntries,
                checksums,
                memory.subarray(0, INDEX_PAGES * PAGE_BYTES)
            )
            const outcome = describeVerdict(expectedOutcome(transferOptions), verdict)

            recording.check('the library is stored', outcome.ok, outcome.message)
            return { ...recording.result(), storedBy: verdict.storedBy }
        }
    },
    buttons: {
        description: 'the buttons step forward twice and back once through a stored library',
        seconds: 1.5,
        /**
         * Press the buttons one at a time.
         *
         * @param {Uint8Array} flash Firmware image.
         * @param {{pages: number, seed: number, seconds: number}} options Size and seed of the library, time the board plays after each press.
         * @returns {object} Result, see Recording.result().
         */
        run(flash, options) {
            const recording = new Recording(flash, createLibraryImage(options.pages, options.seed))

            recording.measure('start', (board) => board.run(BOOT_WAIT_MS / 1000))
            for (const [name, button] of [
                ['next', 'next'],
                ['next again', 'next'],
                ['previous', 'previous']
            ]) {
                const phase = recording.measure(name, (board) => {
                    board.setButton(button, true)
                    board.run(PRESS_SECONDS)
                    board.setButton(button, false)
                    board.run(options.seconds)
                })
                // The entry the button selects is loaded from the EEPROM when the button is released.
                recording.check(`"${name}" loads an entry`, phase.eepromRead > 0, `${phase.eepromRead} bytes read from the EEPROM`)
            }
            return recording.result()
        }
    },
    shutdown: {
        description: 'both buttons switch the board off and, after a while, on again',
        seconds: 5,
        /**
         * Switch the board off with both buttons, leave it off and wake it again.
         *
         * @param {Uint8Array} flash Firmware image.
         * @param {{pages: number, seed: number, seconds: number}} options Size and seed of the library, time the board stays off.
         * @returns {object} Result, see Recording.result(), with the registers at the moment the MCU stopped in `registers`.
         */
        run(flash, options) {
            const recording = new Recording(flash, createLibraryImage(options.pages, options.seed))
            const { board } = recording

            recording.measure('start', () => board.run(BOOT_WAIT_MS / 1000))
            // Every step takes a fixed time, so two firmware images get their button presses at the same moments.
            recording.measure('switching off', () => {
                recording.setBothButtons(true)
                board.run(SWITCH_OFF_HOLD_SECONDS)
                recording.setBothButtons(false)
                board.run(SWITCH_OFF_SETTLE_SECONDS)
            })
            recording.check('the MCU stops its clock', board.clockState === 'power-down', `clock state: ${board.clockState}`)

            const off = recording.measure('off', () => board.run(options.seconds))
            recording.check(
                'the matrix is dark while the board is off',
                off.litLeds === 0 && off.refreshes === 0,
                `${off.refreshes} refreshes`
            )

            recording.measure('switching on', () => {
                recording.setBothButtons(true)
                board.run(SWITCH_ON_HOLD_SECONDS)
                recording.setBothButtons(false)
                board.run(0.5)
            })
            const on = recording.measure('on again', () => board.run(2))
            recording.check(
                'the board shows its text again',
                board.clockState !== 'power-down' && on.refreshes > 0 && on.litLeds > 0,
                `${on.refreshes} refreshes`
            )

            return { ...recording.result(), registers: board.powerDowns.at(-1)?.registers ?? null }
        }
    }
})

/**
 * Fill in the defaults of the scenario options.
 *
 * @param {string} scenario Scenario name.
 * @param {{pages?: number, seed?: number, seconds?: number, mode?: 'auto'|'fast'|'compatible'}} [options={}] Options that were given.
 * @returns {{pages: number, seed: number, seconds: number, mode: 'auto'|'fast'|'compatible'}} Complete options.
 */
export function resolveOptions(scenario, options = {}) {
    if (!Object.hasOwn(SCENARIOS, scenario)) {
        throw new RangeError(`unknown scenario ${scenario}; known scenarios: ${Object.keys(SCENARIOS).join(', ')}`)
    }

    const resolved = {
        // Six pages are three texts, see ENTRY_PAGE_PATTERN: enough to step forward and back.
        pages: options.pages ?? 6,
        seed: options.seed ?? 3,
        seconds: options.seconds ?? SCENARIOS[scenario].seconds,
        mode: options.mode ?? 'auto'
    }

    if (!Number.isInteger(resolved.pages) || resolved.pages < 1 || resolved.pages > 248) {
        throw new RangeError('the library has to fill between 1 and 248 pages')
    }
    if (!(resolved.seconds > 0)) {
        throw new RangeError('the measured stretch needs a length above zero')
    }
    if (!['auto', 'fast', 'compatible'].includes(resolved.mode)) {
        throw new RangeError('the transfer signal is auto, fast or compatible')
    }
    return resolved
}

/**
 * Run one scenario with one firmware image.
 *
 * @param {string} scenario Scenario name, a key of SCENARIOS.
 * @param {Uint8Array} flash Firmware image, see parseIntelHex().
 * @param {object} [options={}] Scenario options, see resolveOptions().
 * @returns {object} Result of the scenario with its name in `scenario` and `ok` for the outcome of its checks.
 */
export function runScenario(scenario, flash, options = {}) {
    const resolved = resolveOptions(scenario, options)
    const result = SCENARIOS[scenario].run(flash, resolved)

    return { scenario, ok: result.checks.every((check) => check.ok), ...result }
}

/**
 * Compare two lists of timed events: the same events in the same order, each at about the same time.
 * An event at the very end of a run may be missing in the other one, where it would have come a moment later.
 *
 * @param {Array<{seconds: number}>} events Events of the firmware under test.
 * @param {Array<{seconds: number}>} reference Events of the firmware to compare against.
 * @param {(event: object) => string} key Returns what has to be equal.
 * @param {{seconds: number, referenceSeconds: number, toleranceMs: number}} limits Lengths of the two runs and the allowed time shift.
 * @returns {{count: number, same: boolean, firstDifference: number|null, largestShiftMs: number}} Number of events, whether the two lists agree, the first position where they do not, and the largest time shift of the events that agree.
 */
export function compareEvents(events, reference, key, { seconds, referenceSeconds, toleranceMs }) {
    const common = Math.min(events.length, reference.length)
    let firstDifference = null
    let largestShiftMs = 0

    for (let index = 0; index < common && firstDifference === null; index += 1) {
        if (key(events[index]) !== key(reference[index])) {
            firstDifference = index
        } else {
            largestShiftMs = Math.max(largestShiftMs, Math.abs(events[index].seconds - reference[index].seconds) * 1000)
        }
    }

    if (firstDifference === null && events.length !== reference.length) {
        const [longer, end] = events.length > reference.length ? [events, seconds] : [reference, referenceSeconds]
        // Only an event the other run had no time left for is not a difference.
        if (longer.length > common + 1 || (end - longer[common].seconds) * 1000 > toleranceMs) {
            firstDifference = common
        }
    }

    return {
        count: events.length,
        same: firstDifference === null && largestShiftMs <= toleranceMs,
        firstDifference,
        largestShiftMs
    }
}

/**
 * Leave out the pictures that were on the matrix for a single refresh, see TRANSITION_SECONDS.
 *
 * @param {Array<{seconds: number, frame: string}>} frames Every change of the picture, in order.
 * @returns {Array<{seconds: number, frame: string}>} The pictures that stayed, each once.
 */
export function stablePictures(frames) {
    const stable = []

    for (const [index, picture] of frames.entries()) {
        // The last picture stays: the run ended before it could be replaced.
        const replacedAfter = index + 1 < frames.length ? frames[index + 1].seconds - picture.seconds : Infinity

        // Without the transition between them, two pictures in a row can be the same one.
        if (replacedAfter >= TRANSITION_SECONDS && stable.at(-1)?.frame !== picture.frame) {
            stable.push(picture)
        }
    }
    return stable
}

/**
 * Compare what two firmware images did in the same scenario: the pictures on the matrix and the EEPROM
 * writes. The supply figures are expected to differ and are not part of the verdict.
 *
 * Pictures of a single refresh are left out first, see stablePictures(). Two images with different
 * version numbers scroll different texts on an empty board; see withVersion() for how to compare them.
 *
 * @param {object} result Result of the firmware under test, see runScenario().
 * @param {object} reference Result of the firmware to compare against.
 * @param {number} [toleranceMs=DEFAULT_TOLERANCE_MS] Time shift that still counts as the same behaviour.
 * @returns {{ok: boolean, display: object, eeprom: object, storedBy: boolean}} Verdict and details, see compareEvents(); `display.transitions` holds how many pictures of a single refresh were left out of the two runs, `storedBy` says whether the same protocol stored a transfer.
 */
export function compareResults(result, reference, toleranceMs = DEFAULT_TOLERANCE_MS) {
    const limits = { seconds: result.seconds, referenceSeconds: reference.seconds, toleranceMs }
    const pictures = stablePictures(result.frames)
    const referencePictures = stablePictures(reference.frames)
    const display = {
        ...compareEvents(pictures, referencePictures, (event) => event.frame, limits),
        transitions: [result.frames.length - pictures.length, reference.frames.length - referencePictures.length]
    }
    const eeprom = compareEvents(result.writes, reference.writes, (event) => `${event.address}:${event.data.join(',')}`, limits)
    const storedBy = result.storedBy === reference.storedBy

    return { ok: display.same && eeprom.same && storedBy, display, eeprom, storedBy }
}

/**
 * Read the firmware version from the built-in text of an image.
 *
 * @param {Uint8Array} flash Firmware image.
 * @returns {{version: string, offset: number}|null} The version, for example `1.2`, and where its first character is; null for an image without the text.
 */
export function readVersion(flash) {
    const match = VERSION_TEXT.exec(Buffer.from(flash).toString('latin1'))

    return match ? { version: match[1], offset: match.index + 1 } : null
}

/**
 * Copy an image and write another version number into its built-in text.
 *
 * Two firmware versions scroll different texts on an empty board, and the font is proportional, so every
 * picture behind the number differs. With the number of the image under test written into the image to
 * compare against, both scroll the same text and every picture can be compared. Only bytes of the text
 * change, no code.
 *
 * @param {Uint8Array} flash Firmware image.
 * @param {string} version Version to write, for example `1.2`.
 * @returns {Uint8Array|null} The changed copy; null when the image has no such text or its number has another length.
 */
export function withVersion(flash, version) {
    const found = readVersion(flash)

    if (!found || found.version.length !== version.length || !/^\d+\.\d+$/.test(version)) {
        return null
    }
    const copy = Uint8Array.from(flash)
    copy.set(Buffer.from(version, 'latin1'), found.offset)
    return copy
}

/**
 * Read a firmware image from an Intel HEX file.
 *
 * @param {string} hexPath Path of the file.
 * @returns {Uint8Array} Flash image.
 */
export function loadFirmware(hexPath) {
    if (!fs.existsSync(hexPath)) {
        throw new Error(`Missing firmware image ${hexPath}. Build it first: "pio run -e release" in firmware/.`)
    }
    return parseIntelHex(fs.readFileSync(hexPath, 'utf8'))
}

/**
 * Format a share as a percentage of fixed width.
 *
 * @param {number} share Value between 0 and 1.
 * @returns {string} For example ` 52.3 %`.
 */
function percent(share) {
    return `${(share * 100).toFixed(1).padStart(5)} %`
}

/**
 * Format an estimated current with a unit that suits its size.
 *
 * @param {number} milliamperes Current in milliamperes.
 * @returns {string} For example `2.01 mA` or `0.2 µA`.
 */
export function formatCurrent(milliamperes) {
    return milliamperes < 0.01 ? `${(milliamperes * 1000).toFixed(1)} µA` : `${milliamperes.toFixed(2)} mA`
}

/**
 * Describe the comparison of one kind of event in a few words.
 *
 * @param {{count: number, same: boolean, firstDifference: number|null, largestShiftMs: number}} comparison Result of compareEvents().
 * @param {string} noun What the events are, in the plural.
 * @returns {string} One clause for the report.
 */
function describeComparison(comparison, noun) {
    if (comparison.firstDifference !== null) {
        return `${noun} differ from number ${comparison.firstDifference + 1} on`
    }
    if (comparison.count === 0) {
        return `no ${noun}`
    }

    // Pictures of a single refresh are not compared; the report says how many each run had.
    const leftOut = comparison.transitions?.some((count) => count > 0)
        ? ` (${comparison.transitions.join(' and ')} pictures of a single refresh left out)`
        : ''

    // Without a first difference only the time shift can have failed the comparison.
    return `${comparison.count} ${noun}, the same, ${comparison.same ? 'at most' : 'but up to'} ${comparison.largestShiftMs.toFixed(1)} ms apart${leftOut}`
}

/**
 * Write the result of a scenario as a table, one line per stretch.
 *
 * @param {object} result Result of runScenario().
 * @param {string} label Name of the firmware image.
 * @returns {string[]} Lines of the report.
 */
export function formatResult(result, label) {
    const lines = [
        `${result.scenario}: ${label}`,
        `  ${'stretch'.padEnd(14)} ${'time'.padStart(8)}  ${'awake'.padStart(7)}  ${'idle'.padStart(7)}  ${'stopped'.padStart(7)}  ${'ADC'.padStart(7)}  ${'bias'.padStart(7)}  ${'compar.'.padStart(7)}  ${'LEDs lit'.padStart(8)}  MCU and input`
    ]

    for (const phase of result.phases) {
        lines.push(
            `  ${phase.name.padEnd(14)} ${`${phase.seconds.toFixed(2)} s`.padStart(8)}  ${percent(phase.awake)}  ${percent(phase.idle)}  ${percent(phase.powerDown)}  ${percent(phase.adc)}  ${percent(phase.bias)}  ${percent(phase.comparator)}  ${phase.litLeds.toFixed(2).padStart(8)}  ${formatCurrent(phase.current)}`
        )
    }
    for (const check of result.checks) {
        lines.push(`  ${check.ok ? 'OK  ' : 'FAIL'} ${check.name}${check.detail ? ` (${check.detail})` : ''}`)
    }
    return lines
}

/**
 * Write the comparison of two results as one line.
 *
 * @param {{ok: boolean, display: object, eeprom: object, storedBy: boolean}} comparison Result of compareResults().
 * @param {string} referenceLabel Name of the firmware image that was compared against.
 * @returns {string} Line of the report.
 */
export function formatComparison(comparison, referenceLabel) {
    const parts = [describeComparison(comparison.display, 'pictures on the matrix'), describeComparison(comparison.eeprom, 'EEPROM writes')]

    if (!comparison.storedBy) {
        parts.push('the transfer was stored by a different protocol')
    }
    return `  ${comparison.ok ? 'SAME' : 'DIFFERENT'} behaviour as ${referenceLabel}: ${parts.join('; ')}`
}

/**
 * Run scenarios with one firmware image and, if given, with a second one to compare against.
 *
 * If the two images carry different version numbers, the one to compare against runs with the number
 * of the image under test in its built-in text, see withVersion(); the report says so.
 *
 * @param {{firmwareHex: string, againstHex?: string|null, scenarios: string[], options?: object, toleranceMs?: number}} settings Images, scenario names and scenario options.
 * @returns {{ok: boolean, versions: {firmware: string|null, against: string|null, aligned: boolean}, runs: Array<{scenario: string, result: object, reference: object|null, comparison: object|null}>, lines: string[]}} Outcome, the versions read from the images and whether the second one was given the first one's number, the results and the report.
 */
export function runPowerSimulation({ firmwareHex, againstHex = null, scenarios, options = {}, toleranceMs = DEFAULT_TOLERANCE_MS }) {
    const flash = loadFirmware(firmwareHex)
    let referenceFlash = againstHex ? loadFirmware(againstHex) : null
    const versions = {
        firmware: readVersion(flash)?.version ?? null,
        against: referenceFlash ? (readVersion(referenceFlash)?.version ?? null) : null,
        aligned: false
    }
    const runs = []
    const lines = []
    let ok = true

    if (referenceFlash && versions.firmware !== versions.against) {
        const relabelled = versions.firmware ? withVersion(referenceFlash, versions.firmware) : null

        if (relabelled) {
            referenceFlash = relabelled
            versions.aligned = true
            lines.push(
                `${path.basename(againstHex)} runs with the version number in its built-in text changed from ${versions.against} to ${versions.firmware},`,
                'so that both images scroll the same text on an empty board.',
                ''
            )
        } else {
            lines.push('The built-in texts of the two images differ and cannot be made the same: pictures of that text will differ.', '')
        }
    }

    for (const scenario of scenarios) {
        const result = runScenario(scenario, flash, options)
        const reference = referenceFlash ? runScenario(scenario, referenceFlash, options) : null
        const comparison = reference ? compareResults(result, reference, toleranceMs) : null

        if (reference) {
            lines.push(...formatResult(reference, path.basename(againstHex)))
        }
        lines.push(...formatResult(result, path.basename(firmwareHex)))
        if (comparison) {
            lines.push(formatComparison(comparison, path.basename(againstHex)))
        }
        lines.push('')

        // The image to compare against only has to get through the scenario; its checks are shown above.
        ok = ok && result.ok && (comparison ? comparison.ok : true)
        runs.push({ scenario, result, reference, comparison })
    }

    return { ok, versions, runs, lines }
}
