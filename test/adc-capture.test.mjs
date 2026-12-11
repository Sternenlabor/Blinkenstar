import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import {
    BURST_BYTES,
    CAPTURE_BASE,
    CONFIG_MAGIC,
    DISPLAY_PATTERNS,
    MAX_BURSTS,
    STATE_ARMED,
    STATE_DONE,
    adcRate,
    asciiPlot,
    configOperation,
    createIntervalTestSignal,
    encodeCaptureConfig,
    findTone,
    histogram,
    measureIntervals,
    parseCaptureStatus,
    splitBursts,
    summarize,
    toneAmplitude
} from '../scripts/lib/adc-capture.mjs'
import { ADC_RATE } from '../scripts/lib/adc-channel.mjs'
import { resolveRepoRoot } from '../scripts/lib/bench-io.mjs'

const firmwareSource = fs.readFileSync(path.join(resolveRepoRoot(), 'firmware', 'bench', 'rxcapture', 'src', 'main.cpp'), 'utf8')

/**
 * Split a signal into the lengths of its runs of equal sign.
 *
 * @param {ArrayLike<number>} samples Signal.
 * @returns {number[]} Run lengths in samples.
 */
function runLengths(samples) {
    const runs = []
    let start = 0

    for (let index = 1; index <= samples.length; index += 1) {
        if (index === samples.length || Math.sign(samples[index]) !== Math.sign(samples[start])) {
            runs.push(index - start)
            start = index
        }
    }

    return runs
}

/**
 * The host and the capture firmware share a settings layout, a flash layout and state codes.
 */
test('capture layout matches the firmware source', () => {
    assert.match(firmwareSource, new RegExp(`#define CAPTURE_BASE 0x0*${CAPTURE_BASE.toString(16)}u`, 'i'))
    assert.match(firmwareSource, new RegExp(`#define BURST_BYTES ${BURST_BYTES}u`))
    assert.match(firmwareSource, new RegExp(`#define MAX_BURSTS ${MAX_BURSTS}u`))
    assert.match(firmwareSource, new RegExp(`#define CONFIG_MAGIC 0x${CONFIG_MAGIC.toString(16)}`, 'i'))
    assert.match(firmwareSource, new RegExp(`#define STATE_ARMED 0x${STATE_ARMED.toString(16)}`, 'i'))
    assert.match(firmwareSource, new RegExp(`#define STATE_DONE 0x${STATE_DONE.toString(16)}`, 'i'))

    // Field order and width of struct Config are what encodeCaptureConfig() writes.
    const struct = firmwareSource.slice(
        firmwareSource.indexOf('struct Config'),
        firmwareSource.indexOf('};', firmwareSource.indexOf('struct Config'))
    )
    const fields = [...struct.matchAll(/^\s*(uint8_t|uint16_t) (\w+);/gm)].map((match) => `${match[1]} ${match[2]}`)
    assert.deepEqual(fields, [
        'uint8_t magic',
        'uint8_t adps',
        'uint8_t format',
        'uint8_t pattern',
        'uint8_t trigger',
        'uint8_t threshold',
        'uint16_t delay16',
        'uint8_t bursts',
        'uint16_t gap16',
        'uint8_t bias',
        'uint8_t decim',
        'uint16_t offset'
    ])

    // The captures must not overwrite the image, and all bursts have to fit into the 8 KB of flash.
    assert.ok(CAPTURE_BASE + MAX_BURSTS * BURST_BYTES <= 8192)
    assert.equal(BURST_BYTES % 64, 0)
    // Every display pattern the host offers exists in setPattern().
    for (const pattern of Object.keys(DISPLAY_PATTERNS).filter((key) => key !== '0')) {
        assert.match(firmwareSource, new RegExp(`case ${pattern}:`))
    }
})

/**
 * The capture has to look at the same pin with the same reference as the firmware's modem.
 */
test('capture firmware samples the audio input like the modem does', () => {
    const modem = fs.readFileSync(path.join(resolveRepoRoot(), 'firmware', 'lib', 'Modem', 'Modem.cpp'), 'utf8')

    const modemHeader = fs.readFileSync(path.join(resolveRepoRoot(), 'firmware', 'lib', 'Modem', 'Modem.h'), 'utf8')

    // AVCC reference, ADC6 as input and PA3 driving the bias of the front end.
    assert.match(modem, /ADMUX = _BV\(REFS0\) \| \(MODEM_ADC_CHANNEL & 0x0F\);/)
    assert.match(modemHeader, /#define MODEM_ADC_CHANNEL 6\b/)
    assert.match(firmwareSource, /ADMUX = _BV\(REFS0\) \| 6;/)
    assert.match(modem, /PORTA \|= _BV\(PA3\);/)
    assert.match(firmwareSource, /PORTA \|= _BV\(PA3\);/)
    // 2048 timer ticks at 8 MHz are the 256 us of the firmware's display multiplexing.
    assert.match(firmwareSource, /OCR1A = 2047;/)
})

/**
 * Prescaler 32 is the firmware's setting; the channel model uses the same rate.
 */
test('ADC rate follows the prescaler', () => {
    assert.equal(adcRate(5), ADC_RATE)
    assert.ok(Math.abs(adcRate(5) - 19230.77) < 0.01)
    assert.equal(adcRate(4), 2 * adcRate(5))
})

/**
 * Settings are the first fifteen bytes of the internal EEPROM, 16-bit fields low byte first.
 */
test('capture settings are encoded in the firmware struct layout', () => {
    assert.deepEqual(encodeCaptureConfig(), [0xc5, 5, 0, 1, 0, 40, 0, 0, 1, 0, 0, 1, 1, 0xff, 0xff])
    assert.deepEqual(
        encodeCaptureConfig({
            adps: 4,
            format: 1,
            pattern: 6,
            trigger: 1,
            threshold: 25,
            delay16: 0x1234,
            bursts: 16,
            gap16: 0x00f0,
            bias: 0,
            decim: 3,
            offset: 459
        }),
        [0xc5, 4, 1, 6, 1, 25, 0x34, 0x12, 16, 0xf0, 0x00, 0, 3, 0xcb, 0x01]
    )
    assert.equal(configOperation([0xc5, 5, 0]), 'eeprom:w:0xc5,0x05,0x00:m')

    assert.throws(() => encodeCaptureConfig({ bursts: 17 }), /bursts must be an integer between 1 and 16/)
    assert.throws(() => encodeCaptureConfig({ bursts: 0 }), RangeError)
    assert.throws(() => encodeCaptureConfig({ adps: 8 }), /adps must be an integer between 0 and 7/)
    assert.throws(() => encodeCaptureConfig({ pattern: 7 }), /pattern/)
    assert.throws(() => encodeCaptureConfig({ delay16: 70000 }), /delay16/)
    assert.throws(() => encodeCaptureConfig({ threshold: 2.5 }), /threshold/)
})

/**
 * The firmware reports its progress and the idle level next to the settings.
 */
test('capture status is decoded from the internal EEPROM', () => {
    const eeprom = Buffer.alloc(64, 0xff)
    eeprom[0x20] = 4
    eeprom.writeUInt16LE(459, 0x21)
    eeprom[0x23] = STATE_DONE
    eeprom.writeUInt16LE(457, 0x24)
    eeprom.writeUInt16LE(463, 0x26)

    assert.deepEqual(parseCaptureStatus(eeprom), {
        burstsDone: 4,
        idleLevel: 459,
        state: STATE_DONE,
        idleMin: 457,
        idleMax: 463,
        done: true
    })
    eeprom[0x23] = STATE_ARMED
    assert.equal(parseCaptureStatus(eeprom).done, false)
    assert.throws(() => parseCaptureStatus(eeprom.subarray(0, 0x20)), /too short/)
})

/**
 * Bursts sit one after the other behind the firmware image.
 */
test('bursts are cut out of the flash dump', () => {
    const flash = Buffer.alloc(CAPTURE_BASE + 2 * BURST_BYTES, 0xff)
    flash.fill(10, CAPTURE_BASE, CAPTURE_BASE + BURST_BYTES)
    flash.fill(20, CAPTURE_BASE + BURST_BYTES)
    flash[CAPTURE_BASE + BURST_BYTES - 1] = 11

    const bursts = splitBursts(flash, 3)
    assert.equal(bursts.length, 3)
    assert.ok(bursts.every((burst) => burst.length === BURST_BYTES))
    assert.deepEqual([bursts[0][0], bursts[0][BURST_BYTES - 1], bursts[1][0], bursts[1][BURST_BYTES - 1]], [10, 11, 20, 20])
    // avrdude leaves out trailing erased flash; it reads as 0xff.
    assert.ok(bursts[2].every((value) => value === 0xff))
})

/**
 * The measurements are reduced to a few numbers per burst.
 */
test('summaries and histograms describe a burst', () => {
    assert.deepEqual(summarize([1, 3, 1, 3]), { min: 1, max: 3, mean: 2, rms: 1, peakToPeak: 2 })
    assert.deepEqual(summarize(Uint8Array.of(128, 128, 128)), { min: 128, max: 128, mean: 128, rms: 0, peakToPeak: 0 })
    assert.deepEqual(
        [...histogram([5, 11, 5, 6, 5, 11])],
        [
            [5, 3],
            [6, 1],
            [11, 2]
        ]
    )
    assert.equal(histogram([]).size, 0)
})

/**
 * The gain measurement looks for the test tone in the capture; the board's clock moves it by a few percent.
 */
test('tone amplitude and frequency are measured in a burst', () => {
    const rate = adcRate(5)
    /**
     * Create a burst that holds a tone on top of the idle level, in ADC byte units.
     *
     * @param {number} frequency Tone frequency in hertz.
     * @param {number} amplitude Tone amplitude.
     * @returns {number[]} One burst.
     */
    const tone = (frequency, amplitude) =>
        Array.from({ length: BURST_BYTES }, (_, index) => 115 + amplitude * Math.sin((2 * Math.PI * frequency * index) / rate))

    assert.ok(Math.abs(toneAmplitude(tone(1000, 50), 1000, rate) - 50) < 1)
    assert.ok(toneAmplitude(tone(1000, 50), 3000, rate) < 1)
    assert.ok(toneAmplitude(new Array(BURST_BYTES).fill(115), 1000, rate) < 1e-9)

    const found = findTone(tone(940, 30), 1000, rate)
    assert.ok(Math.abs(found.frequency - 940) <= 5)
    assert.ok(Math.abs(found.amplitude - 30) < 1)
})

/**
 * Intervals are measured like the fast decoder does: time between level changes, with hysteresis.
 */
test('intervals between level changes are measured with hysteresis', () => {
    // 5 and 10 samples per level, as the fast signal looks at the ADC, with one count of noise on top.
    const levels = [5, 5, 10, 5, 10, 10, 5, 5, 5, 10, 5]
    const burst = []
    levels.forEach((length, index) => {
        for (let offset = 0; offset < length; offset += 1) {
            burst.push((index % 2 ? 60 : 180) + ((burst.length * 7) % 3) - 1)
        }
    })

    // The first and the last stretch have no change on one side.
    assert.deepEqual(measureIntervals(burst), levels.slice(1, -1))
    assert.deepEqual(measureIntervals(new Array(100).fill(128)), [])
    // Ripple smaller than the hysteresis does not count as a level change.
    const ripple = Array.from({ length: 40 }, (_, index) => (index < 20 ? 60 : 180) + (index % 2 ? 6 : -6))
    assert.deepEqual(measureIntervals(ripple), [])
})

/**
 * The text plot gives a quick look at a capture in the terminal.
 */
test('text plot draws one mark per sample and names the range', () => {
    // Only the first `width` samples are drawn; the highest value is in the top row.
    const plot = asciiPlot([0, 5, 10, 5, 0], { height: 3, width: 4 })

    assert.deepEqual(plot.split('\n'), ['  * ', ' * *', '*   ', '[min 0 max 10]'])
    assert.equal(asciiPlot(new Array(300).fill(7)).split('\n')[0].length, 128)
    assert.match(asciiPlot(new Array(10).fill(7)), /\[min 7 max 7\]$/)
})

/**
 * The interval measurement plays a square wave with one- and two-unit levels and a four-unit marker.
 */
test('interval test signal mixes short and long levels with a marker', () => {
    const signal = createIntervalTestSignal({ unitSamples: 13, amplitude: 0.8, seconds: 1 })
    const runs = runLengths(signal).slice(0, -1)

    assert.equal(signal.length, 48000)
    assert.ok(signal.every((sample) => Math.abs(Math.abs(sample) - 0.8) < 1e-6))
    assert.deepEqual(
        [...new Set(runs)].sort((a, b) => a - b),
        [13, 26, 52]
    )
    // One period: 127 levels of the pseudo-random sequence and the two marker levels.
    assert.deepEqual(runs.slice(127, 129), [52, 52])
    assert.equal(runs.slice(0, 127).filter((run) => run === 26).length, 64)
    assert.equal(runs.slice(0, 127).filter((run) => run === 13).length, 63)
    assert.deepEqual(runs.slice(129, 258), runs.slice(0, 129))

    // With shaped edges every level change passes through zero instead of jumping.
    const shaped = createIntervalTestSignal({ unitSamples: 12, amplitude: 0.5, rampSamples: 6, seconds: 0.1 })
    const steps = Array.from(shaped.subarray(1), (sample, index) => Math.abs(sample - shaped[index]))
    assert.ok(Math.max(...steps) < 0.3)
    assert.ok(Math.max(...Array.from(shaped, Math.abs)) <= 0.5)
})
