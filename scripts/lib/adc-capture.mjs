import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { runAvrdude, flashOperation } from './eeprom-check.mjs'

/*
 * Host side of the ADC capture firmware in firmware/bench/rxcapture.
 *
 * That firmware records what the audio input looks like to the ADC: it reads its settings from the MCU's
 * internal EEPROM, captures bursts of samples into RAM and writes them to its own flash, where avrdude can
 * read them. This module encodes the settings, decodes the result and offers the small analysis helpers
 * the measurements need.
 */

/** Samples per burst and the flash address of the first burst, see firmware/bench/rxcapture/src/main.cpp. */
export const BURST_BYTES = 384
export const CAPTURE_BASE = 0x0800
export const MAX_BURSTS = 16

/** Marker of valid settings and the states the firmware reports. */
export const CONFIG_MAGIC = 0xc5
export const STATE_ARMED = 0x11
export const STATE_DONE = 0xa5

/**
 * ADC sample rate for a prescaler setting: 8 MHz system clock, 13 ADC clock cycles per conversion.
 *
 * @param {number} adps ADC prescaler bits (ADPS2..0).
 * @returns {number} Samples per second.
 */
export function adcRate(adps) {
    return 8e6 / (1 << adps) / 13
}

/** Display patterns the capture firmware can show while it measures. */
export const DISPLAY_PATTERNS = Object.freeze({
    0: 'display off',
    1: 'all LEDs on',
    2: 'checkerboard',
    3: 'one pixel',
    4: 'left half on',
    5: 'alternating columns',
    6: 'transfer cue frame'
})

/**
 * Encode the settings of the capture firmware as the first bytes of the internal EEPROM.
 *
 * @param {object} [config={}] Capture settings.
 * @param {number} [config.adps=5] ADC prescaler bits; 5 is the firmware's 19.2 kHz, 4 gives 38.5 kHz.
 * @param {number} [config.format=0] 0 stores the upper eight bits of a sample, 1 the sample minus the idle level plus 128 (clamped).
 * @param {number} [config.pattern=1] Display pattern, see DISPLAY_PATTERNS.
 * @param {number} [config.trigger=0] 0 starts after the delay, 1 waits for a signal first.
 * @param {number} [config.threshold=40] Trigger threshold in ADC counts around the idle level.
 * @param {number} [config.delay16=0] Delay before the first burst in units of 16 ADC samples.
 * @param {number} [config.bursts=1] Number of bursts, at most MAX_BURSTS.
 * @param {number} [config.gap16=0] Gap between bursts in units of 16 ADC samples.
 * @param {number} [config.bias=1] 1 switches the front-end bias on like the firmware does.
 * @param {number} [config.decim=1] Keep every n-th sample.
 * @param {number} [config.offset=0xffff] Zoom offset for format 1; 0xffff uses the measured idle level.
 * @returns {number[]} Settings bytes.
 */
export function encodeCaptureConfig({
    adps = 5,
    format = 0,
    pattern = 1,
    trigger = 0,
    threshold = 40,
    delay16 = 0,
    bursts = 1,
    gap16 = 0,
    bias = 1,
    decim = 1,
    offset = 0xffff
} = {}) {
    if (!Number.isInteger(bursts) || bursts < 1 || bursts > MAX_BURSTS) {
        throw new RangeError(`bursts must be an integer between 1 and ${MAX_BURSTS}`)
    }
    for (const [name, value, max] of [
        ['adps', adps, 7],
        ['format', format, 1],
        ['pattern', pattern, 6],
        ['trigger', trigger, 1],
        ['threshold', threshold, 255],
        ['delay16', delay16, 0xffff],
        ['gap16', gap16, 0xffff],
        ['bias', bias, 1],
        ['decim', decim, 255],
        ['offset', offset, 0xffff]
    ]) {
        if (!Number.isInteger(value) || value < 0 || value > max) {
            throw new RangeError(`${name} must be an integer between 0 and ${max}`)
        }
    }

    // Field order and sizes follow struct Config in the firmware; 16-bit fields are little-endian.
    return [
        CONFIG_MAGIC,
        adps,
        format,
        pattern,
        trigger,
        threshold,
        delay16 & 0xff,
        delay16 >> 8,
        bursts,
        gap16 & 0xff,
        gap16 >> 8,
        bias,
        decim,
        offset & 0xff,
        offset >> 8
    ]
}

/**
 * Decode the status the capture firmware leaves in the internal EEPROM.
 *
 * @param {Uint8Array} eeprom Internal EEPROM contents.
 * @returns {{burstsDone: number, idleLevel: number, idleMin: number, idleMax: number, state: number, done: boolean}} Bursts written so far, the idle level with its extremes in ADC counts and the firmware state.
 */
export function parseCaptureStatus(eeprom) {
    if (eeprom.length < 0x28) {
        throw new RangeError('internal EEPROM dump is too short')
    }

    return {
        burstsDone: eeprom[0x20],
        idleLevel: eeprom[0x21] | (eeprom[0x22] << 8),
        state: eeprom[0x23],
        idleMin: eeprom[0x24] | (eeprom[0x25] << 8),
        idleMax: eeprom[0x26] | (eeprom[0x27] << 8),
        done: eeprom[0x23] === STATE_DONE
    }
}

/**
 * Cut the captured bursts out of a flash dump.
 *
 * @param {Uint8Array} flash Flash contents.
 * @param {number} bursts Number of bursts that were requested.
 * @returns {number[][]} Samples of every burst; erased flash reads as 255.
 */
export function splitBursts(flash, bursts) {
    return Array.from({ length: bursts }, (_, burst) => {
        const start = CAPTURE_BASE + burst * BURST_BYTES
        return Array.from({ length: BURST_BYTES }, (_, index) => (start + index < flash.length ? flash[start + index] : 0xff))
    })
}

/**
 * Summarize a series of samples.
 *
 * @param {ArrayLike<number>} values Samples.
 * @returns {{min: number, max: number, mean: number, rms: number, peakToPeak: number}} Extremes, mean, RMS around the mean and peak-to-peak span.
 */
export function summarize(values) {
    let min = Infinity
    let max = -Infinity
    let sum = 0

    for (let index = 0; index < values.length; index += 1) {
        min = Math.min(min, values[index])
        max = Math.max(max, values[index])
        sum += values[index]
    }

    const mean = sum / values.length
    let squares = 0
    for (let index = 0; index < values.length; index += 1) {
        squares += (values[index] - mean) ** 2
    }

    return { min, max, mean: Number(mean.toFixed(2)), rms: Number(Math.sqrt(squares / values.length).toFixed(2)), peakToPeak: max - min }
}

/**
 * Amplitude of one frequency in a series of samples (Goertzel-style correlation with a Hann window).
 *
 * @param {ArrayLike<number>} values Samples.
 * @param {number} frequency Frequency to look for in hertz.
 * @param {number} sampleRate Sample rate in hertz.
 * @returns {number} Amplitude in sample units.
 */
export function toneAmplitude(values, frequency, sampleRate) {
    const mean = Array.prototype.reduce.call(values, (sum, value) => sum + value, 0) / values.length
    let real = 0
    let imaginary = 0

    for (let index = 0; index < values.length; index += 1) {
        const window = 0.5 - 0.5 * Math.cos((2 * Math.PI * index) / (values.length - 1))
        real += (values[index] - mean) * window * Math.cos((2 * Math.PI * frequency * index) / sampleRate)
        imaginary += (values[index] - mean) * window * Math.sin((2 * Math.PI * frequency * index) / sampleRate)
    }

    // The Hann window halves the sum, the correlation halves it again.
    return (4 * Math.hypot(real, imaginary)) / values.length
}

/**
 * Find a tone near a nominal frequency. The board's RC oscillator is a few percent off, so the tone does
 * not sit exactly where the sender put it.
 *
 * @param {ArrayLike<number>} values Samples.
 * @param {number} frequency Nominal frequency in hertz.
 * @param {number} sampleRate Sample rate in hertz.
 * @returns {{frequency: number, amplitude: number}} Strongest frequency within 15 % and its amplitude.
 */
export function findTone(values, frequency, sampleRate) {
    let best = { frequency: 0, amplitude: 0 }

    for (let candidate = frequency * 0.85; candidate <= frequency * 1.15; candidate += frequency * 0.005) {
        const amplitude = toneAmplitude(values, candidate, sampleRate)
        if (amplitude > best.amplitude) {
            best = { frequency: candidate, amplitude }
        }
    }

    return best
}

/**
 * Measure the time between level changes the way the fast decoder does: a comparator with hysteresis
 * around the middle of the signal.
 *
 * @param {ArrayLike<number>} values Samples of one burst.
 * @returns {number[]} Samples between consecutive level changes.
 */
export function measureIntervals(values) {
    const { min, max, peakToPeak } = summarize(values)
    const middle = (max + min) / 2
    const hysteresis = Math.max(1, peakToPeak / 8)
    const intervals = []
    let level = values[0] > middle ? 1 : 0
    let last = -1

    for (let index = 1; index < values.length; index += 1) {
        let next = level
        if (level && values[index] < middle - hysteresis) {
            next = 0
        } else if (!level && values[index] > middle + hysteresis) {
            next = 1
        }
        if (next !== level) {
            if (last >= 0) {
                intervals.push(index - last)
            }
            last = index
            level = next
        }
    }

    return intervals
}

/**
 * Count how often each value occurs.
 *
 * @param {Iterable<number>} values Values to count.
 * @returns {Map<number, number>} Count by value, ascending.
 */
export function histogram(values) {
    const counts = new Map()
    for (const value of values) {
        counts.set(value, (counts.get(value) ?? 0) + 1)
    }
    return new Map([...counts].sort((a, b) => a[0] - b[0]))
}

/**
 * Draw samples as a small text plot.
 *
 * @param {ArrayLike<number>} values Samples; only the first `width` are drawn.
 * @param {{height?: number, width?: number}} [options={}] Size of the plot in characters.
 * @returns {string} Plot with a line that names the drawn range.
 */
export function asciiPlot(values, { height = 12, width = 128 } = {}) {
    const count = Math.min(values.length, width)
    const drawn = Array.prototype.slice.call(values, 0, count)
    const min = Math.min(...drawn)
    const max = Math.max(...drawn)
    const rows = Array.from({ length: height }, () => new Array(count).fill(' '))

    drawn.forEach((value, index) => {
        const row = max === min ? 0 : Math.round(((value - min) / (max - min)) * (height - 1))
        rows[height - 1 - row][index] = '*'
    })

    return `${rows.map((row) => row.join('')).join('\n')}\n[min ${min} max ${max}]`
}

/**
 * Create the test signal of the interval measurement: a square wave whose level changes are one or two
 * units apart in a pseudo-random order, with a pair of four-unit intervals once per period.
 *
 * @param {{unitSamples?: number, amplitude?: number, rampSamples?: number, seconds?: number, sampleRate?: number}} [options={}] Length of one unit in samples, level, length of a raised-cosine edge (0 = hard edge) and duration.
 * @returns {Float32Array} Normalized samples.
 */
export function createIntervalTestSignal({ unitSamples = 10, amplitude = 0.5, rampSamples = 0, seconds = 6, sampleRate = 48000 } = {}) {
    // One period of a 7-bit maximal-length sequence, then the marker.
    const units = []
    let register = 0x5a
    for (let index = 0; index < 127; index += 1) {
        const bit = ((register >> 6) ^ (register >> 5)) & 1
        register = ((register << 1) | bit) & 0x7f
        units.push(bit ? 2 : 1)
    }
    units.push(4, 4)

    const samples = new Float32Array(Math.round(sampleRate * seconds))
    let level = 1
    let position = 0

    for (let symbol = 0; position < samples.length; symbol += 1) {
        const length = units[symbol % units.length] * unitSamples
        for (let offset = 0; offset < length && position < samples.length; offset += 1, position += 1) {
            // A raised-cosine edge runs from the previous level to the new one.
            const shape = rampSamples > 0 && offset < rampSamples ? -Math.cos((Math.PI * (offset + 0.5)) / rampSamples) : 1
            samples[position] = amplitude * level * shape
        }
        level = -level
    }

    return samples
}

/**
 * Turn settings bytes into avrdude's immediate-value syntax for the internal EEPROM.
 *
 * @param {number[]} bytes Settings bytes.
 * @returns {string} Operation in avrdude's `-U` syntax.
 */
export function configOperation(bytes) {
    return `eeprom:w:${bytes.map((byte) => `0x${byte.toString(16).padStart(2, '0')}`).join(',')}:m`
}

/**
 * Flash the capture firmware together with its first settings.
 *
 * The firmware stores its samples with self-programming, which the SELFPRGEN fuse has to allow
 * (efuse 0xfe). Flash the normal firmware with its fuses afterwards, as firmware/dist/flash.sh does.
 *
 * @param {string} captureHex Path of the capture firmware image.
 * @param {object} config Capture settings, see encodeCaptureConfig().
 * @param {{avrdudeBin?: string, mcu?: string, programmer?: string, port?: string}} [programmer={}] Programmer options.
 * @returns {Promise<void>} Resolves when the board runs the capture firmware.
 */
export function flashCaptureFirmware(captureHex, config, programmer = {}) {
    return runAvrdude(['efuse:w:0xfe:m', flashOperation(captureHex), configOperation(encodeCaptureConfig(config))], programmer)
}

/**
 * Give the capture firmware new settings; avrdude's reset starts the next capture.
 *
 * @param {object} config Capture settings, see encodeCaptureConfig().
 * @param {{avrdudeBin?: string, mcu?: string, programmer?: string, port?: string}} [programmer={}] Programmer options.
 * @returns {Promise<void>} Resolves when the settings are written.
 */
export function writeCaptureConfig(config, programmer = {}) {
    return runAvrdude([configOperation(encodeCaptureConfig(config))], programmer)
}

/**
 * Read the captured bursts and the status back from the board.
 *
 * @param {number} bursts Number of bursts that were requested.
 * @param {{avrdudeBin?: string, mcu?: string, programmer?: string, port?: string}} [programmer={}] Programmer options.
 * @returns {Promise<{status: ReturnType<typeof parseCaptureStatus>, bursts: number[][]}>} Status and samples.
 */
export async function readCapture(bursts, programmer = {}) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'blinkenstar-rxcapture-'))
    const flashFile = path.join(directory, 'flash.bin')
    const eepromFile = path.join(directory, 'eeprom.bin')

    try {
        await runAvrdude([`flash:r:${flashFile}:r`, `eeprom:r:${eepromFile}:r`], programmer)
        return { status: parseCaptureStatus(fs.readFileSync(eepromFile)), bursts: splitBursts(fs.readFileSync(flashFile), bursts) }
    } finally {
        fs.rmSync(directory, { recursive: true, force: true })
    }
}
