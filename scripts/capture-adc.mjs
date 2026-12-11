#!/usr/bin/env node
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

import {
    DISPLAY_PATTERNS,
    STATE_DONE,
    adcRate,
    asciiPlot,
    createIntervalTestSignal,
    findTone,
    flashCaptureFirmware,
    histogram,
    measureIntervals,
    readCapture,
    summarize,
    toneAmplitude,
    writeCaptureConfig
} from './lib/adc-capture.mjs'
import { SAMPLE_RATE, benchOutputDir, decodeWav, parseOptions, playSamples, resolveRepoRoot, sleep } from './lib/bench-io.mjs'
import { flashFirmware, programmerOptionsFromEnv, restoreFirmware } from './lib/eeprom-check.mjs'
import { TRANSFER_MODES, createTransferSignal } from './lib/transfer-signal.mjs'
import { createTransferTestPattern } from './lib/transfer-tone.mjs'

const USAGE = `Usage: npm run adc:capture -- <measurement> [options]

Records what the audio input looks like to the board's ADC, using the capture firmware in
firmware/bench/rxcapture (build it with "pio run" there). Needs the programmer and avrdude; the
measurements that play audio need the audio cable. Results go to bench-out/ as JSON.
The capture firmware replaces the board's firmware and sets efuse 0xfe; pass --restore <hex> to
put a normal image and the normal fuses back when the measurement is done.

Measurements
  idle                     idle level and noise with different display patterns
  tone                     ADC amplitude of a tone at several levels
      --frequency <hz>     tone frequency (default 1000)
      --amplitudes <list>  digital levels, comma separated (default 1)
      --shape <shape>      sine or square (default sine)
  signal                   ADC view of a transfer signal, triggered by its start
      --transfer <mode>    ${TRANSFER_MODES.join(', ')} (default fast)
      --wav <file>         play this 16-bit WAV file instead
      --delay16 <n>        delay after the trigger in units of 16 ADC samples (default 0)
      --bursts <n>         number of 384-sample bursts (default 4)
      --gap16 <n>          gap between bursts in units of 16 ADC samples (default 0)
  intervals                histogram of the time between level changes of a test square wave
      --unit <samples>     length of the short interval in 48 kHz samples (default 10)
      --amplitude <a>      level of the square wave (default 0.5)
      --ramp <samples>     length of a raised-cosine edge, 0 for hard edges (default 0)
  outputs                  find the audio output that reaches the board (macOS, needs ffmpeg)
      --devices <list>     AudioToolbox device indexes to try, comma separated
      --amplitude <a>      level of the test tone (default 0.05)

Common options
  --pattern <n>            display pattern while measuring: ${Object.entries(DISPLAY_PATTERNS)
      .map(([key, name]) => `${key} ${name}`)
      .join(', ')}
  --adps <n>               ADC prescaler bits: 5 = 19.2 kHz like the firmware (default), 4 = 38.5 kHz
  --format <n>             0 = upper eight bits of a sample (default), 1 = full resolution around the idle level
  --plot                   draw the first samples as a text plot
  --capture <hex>          capture firmware image (default firmware/bench/rxcapture/.pio/build/rxcapture/firmware.hex)
  --restore <hex>          flash this image with the normal fuses afterwards`

const OPTION_SCHEMA = {
    frequency: 'number',
    amplitudes: 'list',
    shape: 'string',
    transfer: 'string',
    wav: 'string',
    delay16: 'number',
    bursts: 'number',
    gap16: 'number',
    unit: 'number',
    amplitude: 'number',
    ramp: 'number',
    devices: 'list',
    pattern: 'number',
    adps: 'number',
    format: 'number',
    plot: 'boolean',
    capture: 'string',
    restore: 'string'
}

const programmer = programmerOptionsFromEnv()
let captureHex = path.join(resolveRepoRoot(), 'firmware', 'bench', 'rxcapture', '.pio', 'build', 'rxcapture', 'firmware.hex')
let firmwareLoaded = false

/**
 * Start a capture with new settings. The first call also puts the capture firmware on the board.
 *
 * @param {object} config Capture settings, see encodeCaptureConfig().
 * @returns {Promise<void>} Resolves when the board has been reset with the settings.
 */
async function startCapture(config) {
    if (firmwareLoaded) {
        await writeCaptureConfig(config, programmer)
    } else {
        await flashCaptureFirmware(captureHex, config, programmer)
        firmwareLoaded = true
    }
}

/**
 * Read a finished capture and warn when the firmware did not get through all bursts.
 *
 * @param {number} bursts Number of bursts that were requested.
 * @returns {Promise<{status: object, bursts: number[][]}>} Status and samples.
 */
async function finishCapture(bursts) {
    const capture = await readCapture(bursts, programmer)
    if (capture.status.state !== STATE_DONE) {
        console.log(
            `WARNING: capture not finished (state 0x${capture.status.state.toString(16)}, ${capture.status.burstsDone} of ${bursts} bursts)`
        )
    }
    return capture
}

/**
 * Write a result file into the bench output directory.
 *
 * @param {string} name File name without extension.
 * @param {object} result Data to store as JSON.
 */
function saveResult(name, result) {
    const file = path.join(benchOutputDir(), `${name}.json`)
    fs.writeFileSync(file, JSON.stringify(result))
    console.log(`Saved ${file}`)
}

/**
 * Idle level and noise of the audio input for several display patterns.
 *
 * @param {object} options Parsed command line options.
 * @returns {Promise<void>} Resolves when all patterns are measured.
 */
async function measureIdle(options) {
    const result = {}

    for (const pattern of [0, 3, 6, 2, 5, 1]) {
        // Format 1 keeps the full resolution, which the few counts of idle noise need.
        await startCapture({ pattern, format: 1, trigger: 0, delay16: 0, bursts: 1, adps: options.adps ?? 5 })
        await sleep(2500)
        const { status, bursts } = await finishCapture(1)
        result[pattern] = { name: DISPLAY_PATTERNS[pattern], status, samples: bursts[0] }
        console.log(
            `\npattern ${pattern} (${DISPLAY_PATTERNS[pattern]}): idle level ${status.idleLevel}, min/max ${status.idleMin}/${status.idleMax} (${status.idleMax - status.idleMin} counts peak to peak), burst ${JSON.stringify(summarize(bursts[0]))}`
        )
        console.log(asciiPlot(bursts[0].slice(0, 120), { height: 10 }))
    }

    saveResult('adc-idle', result)
}

/**
 * ADC amplitude of a tone at several digital levels: the gain of the path from the audio output to the ADC.
 *
 * @param {object} options Parsed command line options.
 * @returns {Promise<void>} Resolves when all levels are measured.
 */
async function measureTone(options) {
    const frequency = options.frequency ?? 1000
    const adps = options.adps ?? 5
    const rows = []

    for (const amplitude of options.amplitudes ?? [1]) {
        const samples = new Float32Array(SAMPLE_RATE * 5)
        for (let index = 0; index < samples.length; index += 1) {
            const sine = Math.sin((2 * Math.PI * frequency * index) / SAMPLE_RATE)
            samples[index] = amplitude * (options.shape === 'square' ? Math.sign(sine) : sine)
        }

        // The burst starts two seconds after the reset, in the middle of the tone.
        await startCapture({
            pattern: options.pattern ?? 0,
            format: 0,
            trigger: 0,
            delay16: Math.round((2 * adcRate(adps)) / 16),
            bursts: 1,
            adps
        })
        const playing = playSamples(samples)
        await sleep(4500)
        const { status, bursts } = await finishCapture(1)
        await playing

        const summary = summarize(bursts[0])
        const tone = findTone(bursts[0], frequency, adcRate(adps))
        // Format 0 drops the two lowest bits; the factor 4 brings the numbers back to ADC counts.
        const row = {
            amplitude,
            idleLevel: status.idleLevel,
            min: summary.min * 4,
            max: summary.max * 4,
            peakToPeak: summary.peakToPeak * 4,
            toneAmplitude: Number((tone.amplitude * 4).toFixed(1)),
            toneFrequency: Math.round(tone.frequency)
        }
        rows.push(row)
        console.log(JSON.stringify(row))
        if (options.plot) {
            console.log(asciiPlot(bursts[0]))
        }
    }

    saveResult('adc-tone', { frequency, shape: options.shape ?? 'sine', rows })
}

/**
 * ADC view of a transfer signal or a WAV file, captured from the moment the signal starts.
 *
 * @param {object} options Parsed command line options.
 * @returns {Promise<void>} Resolves when the capture is read back.
 */
async function measureSignal(options) {
    const mode = options.transfer ?? 'fast'
    const samples = options.wav
        ? decodeWav(fs.readFileSync(options.wav)).samples
        : createTransferSignal([createTransferTestPattern()], { mode })
    const config = {
        pattern: options.pattern ?? 6,
        format: options.format ?? 0,
        trigger: 1,
        threshold: 40,
        delay16: options.delay16 ?? 0,
        bursts: options.bursts ?? 4,
        gap16: options.gap16 ?? 0,
        adps: options.adps ?? 5
    }

    await startCapture(config)
    // The firmware measures the idle level first; the signal must not start before that is done.
    await sleep(1500)
    await playSamples(samples)
    await sleep(800)
    const { status, bursts } = await finishCapture(config.bursts)

    console.log(`status ${JSON.stringify(status)}`)
    bursts.forEach((burst, index) => {
        console.log(`burst ${index}: ${JSON.stringify(summarize(burst))}`)
        if (options.plot) {
            console.log(asciiPlot(burst))
        }
    })
    saveResult('adc-signal', { source: options.wav ? path.basename(options.wav) : mode, config, status, bursts })
}

/**
 * Histogram of the time between level changes of a square wave, as the fast decoder would measure it.
 *
 * @param {object} options Parsed command line options.
 * @returns {Promise<void>} Resolves when the histogram is printed.
 */
async function measureIntervalHistogram(options) {
    const unit = options.unit ?? 10
    const adps = options.adps ?? 5
    const amplitude = options.amplitude ?? 0.5
    const ramp = options.ramp ?? 0
    const pattern = options.pattern ?? 0
    const format = options.format ?? 0
    const samples = createIntervalTestSignal({ unitSamples: unit, amplitude, rampSamples: ramp, seconds: 6 })

    // Sixteen bursts spread over the tone, the first one two seconds after the reset.
    await startCapture({ adps, pattern, format, trigger: 0, delay16: Math.round((2 * adcRate(adps)) / 16), bursts: 16, gap16: 60 })
    await playSamples(samples)
    await sleep(1200)
    const { status, bursts } = await finishCapture(16)

    const counts = histogram(bursts.flatMap((burst) => measureIntervals(burst)))
    const peakToPeak = Math.max(...bursts.map((burst) => summarize(burst).peakToPeak)) * (format === 0 ? 4 : 1)
    console.log(
        `unit ${unit} samples at 48 kHz = ${((unit / SAMPLE_RATE) * adcRate(adps)).toFixed(2)} ADC samples; amplitude ${amplitude}, ramp ${ramp}, pattern ${pattern}: idle level ${status.idleLevel}, ${peakToPeak} counts peak to peak`
    )
    console.log([...counts].map(([length, count]) => `${length}:${count}`).join('  '))
    if (options.plot) {
        console.log(asciiPlot(bursts[0]))
    }
    saveResult(`adc-intervals-u${unit}-adps${adps}-amp${amplitude}-ramp${ramp}-pattern${pattern}`, {
        unit,
        adps,
        amplitude,
        ramp,
        pattern,
        status,
        histogram: Object.fromEntries(counts),
        bursts
    })
}

/**
 * Play a quiet tone on each audio output in turn and look for it at the ADC.
 *
 * @param {object} options Parsed command line options.
 * @returns {Promise<void>} Resolves when all outputs are tried.
 */
async function probeOutputs(options) {
    if (!options.devices) {
        throw new RangeError(
            'outputs needs --devices, for example --devices 0,1,2 (list them with: ffmpeg -f lavfi -i anullsrc -t 0.1 -f audiotoolbox -list_devices true -)'
        )
    }

    for (const device of options.devices) {
        await startCapture({ pattern: 0, format: 1, trigger: 0, delay16: 2400, bursts: 1 })
        // ffmpeg can address one AudioToolbox output directly; the Node speaker module only knows the default one.
        const player = spawn(
            process.env.FFMPEG_BIN || 'ffmpeg',
            [
                '-hide_banner',
                '-loglevel',
                'error',
                '-f',
                'lavfi',
                '-i',
                'sine=frequency=1000:duration=4:sample_rate=48000',
                '-af',
                `volume=${options.amplitude ?? 0.05}`,
                '-ac',
                '2',
                '-f',
                'audiotoolbox',
                '-audio_device_index',
                String(device),
                '-'
            ],
            { stdio: 'ignore' }
        )
        await sleep(4300)
        const { bursts } = await finishCapture(1)
        player.kill()
        const amplitudes = [800, 900, 1000, 1100, 1200].map((frequency) => toneAmplitude(bursts[0], frequency, adcRate(5)).toFixed(2))
        console.log(`device ${device}: ${JSON.stringify(summarize(bursts[0]))}, amplitude at 800..1200 Hz: ${amplitudes.join(' ')}`)
    }
}

const MEASUREMENTS = {
    idle: measureIdle,
    tone: measureTone,
    signal: measureSignal,
    intervals: measureIntervalHistogram,
    outputs: probeOutputs
}

/**
 * Run the measurement the command line asks for.
 *
 * @returns {Promise<void>} Resolves when the measurement is done.
 */
async function main() {
    if (process.argv.includes('--help') || process.argv.length < 3) {
        console.log(USAGE)
        return
    }

    const { options, positional } = parseOptions(process.argv.slice(2), OPTION_SCHEMA)
    const measurement = MEASUREMENTS[positional[0]]
    if (!measurement || positional.length !== 1) {
        throw new RangeError(`choose one measurement: ${Object.keys(MEASUREMENTS).join(', ')}`)
    }
    if (options.transfer !== undefined && !TRANSFER_MODES.includes(options.transfer)) {
        throw new RangeError(`--transfer must be one of ${TRANSFER_MODES.join(', ')}`)
    }

    captureHex = path.resolve(options.capture ?? captureHex)
    if (!fs.existsSync(captureHex)) {
        throw new Error(`Missing capture firmware ${captureHex}. Build it first: "pio run" in firmware/bench/rxcapture/.`)
    }

    try {
        await measurement(options)
    } finally {
        if (options.restore) {
            console.log(`Restoring ${path.basename(options.restore)} with the normal fuses`)
            await restoreFirmware(options.restore, (hexPath) => flashFirmware(hexPath, { writeFuses: true, ...programmer }))
        } else if (firmwareLoaded) {
            console.log(
                'The capture firmware is still on the board (efuse 0xfe). Flash the normal firmware with its fuses when you are done, for example with firmware/dist/flash.sh.'
            )
        }
    }
}

main().catch((error) => {
    console.error(`ADC capture failed: ${error.message}`)
    process.exitCode = 1
})
