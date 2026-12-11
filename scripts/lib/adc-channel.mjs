/*
 * Model of the board's audio input as the firmware sees it: sound card output, the clamp diodes and the
 * RC low-pass in front of the ADC pin, supply noise from the multiplexed display and the ADC itself.
 * The host tests use it to run generated transfer signals through the firmware decoders.
 *
 * The numbers are bench measurements of a version 2 board on a 3.34 V supply (see
 * docs/superpowers/specs/2026-12-11-fast-transfer-design.md): a MacBook headphone output at full volume
 * moves the ADC by 405 counts per unit of digital amplitude, the diodes start to limit at about
 * 150 counts and saturate near 235 counts around an idle level of 459 counts.
 */

/** ADC conversions per second at the nominal 8 MHz clock: prescaler 32, 13 ADC clocks per conversion. */
export const ADC_RATE = 8e6 / 32 / 13

const OVERSAMPLING = 8
const SINC_HALF_WIDTH = 8
const INPUT_CAPACITANCE = 0.47e-6
const SERIES_RESISTANCE = 16
const DISPLAY_COLUMN_SECONDS = 256e-6

/**
 * Create a small deterministic random number generator so simulated noise is repeatable.
 *
 * @param {number} seed Any integer.
 * @returns {() => number} Function returning uniformly distributed numbers in [0, 1).
 */
export function createRandom(seed) {
    let state = seed >>> 0 || 1
    return () => {
        // xorshift32
        state ^= state << 13
        state >>>= 0
        state ^= state >>> 17
        state ^= state << 5
        state >>>= 0
        return state / 0x100000000
    }
}

/**
 * Limit a voltage the way the antiparallel clamp diodes do: linear up to the knee, then saturating.
 *
 * @param {number} value Input in ADC counts around the idle level.
 * @param {number} knee Level where the diodes start to conduct.
 * @param {number} limit Level the output approaches for large inputs.
 * @returns {number} Limited value.
 */
function softClip(value, knee, limit) {
    const magnitude = Math.abs(value)
    if (magnitude <= knee) {
        return value
    }
    const range = limit - knee
    return Math.sign(value) * (knee + range * (1 - Math.exp(-(magnitude - knee) / range)))
}

/**
 * Precompute the windowed-sinc taps that reconstruct the sound card output between its samples.
 *
 * @returns {Float64Array[]} One tap set per oversampling phase.
 */
function createReconstructionTaps() {
    const phases = []
    for (let phase = 0; phase < OVERSAMPLING; phase += 1) {
        const taps = new Float64Array(2 * SINC_HALF_WIDTH)
        for (let tap = 0; tap < taps.length; tap += 1) {
            // Distance from the output instant to the input sample, in input samples.
            const distance = tap - SINC_HALF_WIDTH + 1 - phase / OVERSAMPLING
            const sinc = distance === 0 ? 1 : Math.sin(Math.PI * distance) / (Math.PI * distance)
            const window = 0.5 + 0.5 * Math.cos((Math.PI * distance) / SINC_HALF_WIDTH)
            taps[tap] = sinc * window
        }
        phases.push(taps)
    }
    return phases
}

const ReconstructionTaps = createReconstructionTaps()

/**
 * Run a 48 kHz signal through the modelled input stage and return what the ADC would convert.
 *
 * @param {Float32Array} samples Normalized sender samples.
 * @param {object} [options={}] Channel parameters.
 * @param {number} [options.sampleRate=48000] Sender sample rate in hertz.
 * @param {number} [options.adcRate=ADC_RATE] Nominal ADC conversion rate in hertz.
 * @param {number} [options.clockError=0] Relative error of the board's RC oscillator; 0.05 means it runs 5 % fast.
 * @param {number} [options.gain=405] ADC counts per unit of digital amplitude before the diodes.
 * @param {boolean} [options.invert=false] Swap the polarity, as some sound cards do.
 * @param {number} [options.sourceResistance=1] Output resistance of the sound card in ohms.
 * @param {number} [options.idleLevel=459] ADC reading without signal.
 * @param {number} [options.noise=0.5] Standard deviation of white noise in ADC counts.
 * @param {number} [options.displayNoise=0] Peak supply-induced step in ADC counts; a new step every display column.
 * @param {number} [options.dropEvery=0] Drop one conversion in this many, as a late interrupt would; 0 disables it.
 * @param {boolean} [options.sinc=true] Reconstruct the output band-limited (with ringing) instead of as steps.
 * @param {number} [options.seed=1] Seed for the noise generator.
 * @returns {Uint16Array} 10-bit ADC readings.
 */
export function simulateAdc(samples, options = {}) {
    const {
        sampleRate = 48000,
        adcRate = ADC_RATE,
        clockError = 0,
        gain = 405,
        invert = false,
        sourceResistance = 1,
        idleLevel = 459,
        noise = 0.5,
        displayNoise = 0,
        dropEvery = 0,
        sinc = true,
        seed = 1
    } = options

    const random = createRandom(seed)
    const fineRate = sampleRate * OVERSAMPLING
    const fineCount = samples.length * OVERSAMPLING
    const tau = (sourceResistance + SERIES_RESISTANCE) * INPUT_CAPACITANCE
    const alpha = 1 - Math.exp(-1 / (fineRate * tau))
    const polarity = invert ? -1 : 1
    const effectiveRate = adcRate * (1 + clockError)
    const fineStepsPerConversion = fineRate / effectiveRate
    const fineStepsPerColumn = DISPLAY_COLUMN_SECONDS * fineRate * (1 + clockError)

    const output = []
    let filtered = 0
    let nextConversion = random() * fineStepsPerConversion
    let conversions = 0
    let columnEnd = 0
    let columnOffset = 0
    // Each of the eight display columns draws a different current, the pattern repeats every refresh.
    const columnLevels = Array.from({ length: 8 }, () => (random() * 2 - 1) * displayNoise)
    let column = 0

    for (let fine = 0; fine < fineCount; fine += 1) {
        const base = Math.floor(fine / OVERSAMPLING)
        let value
        if (sinc) {
            const taps = ReconstructionTaps[fine % OVERSAMPLING]
            value = 0
            for (let tap = 0; tap < taps.length; tap += 1) {
                const index = base + tap - SINC_HALF_WIDTH + 1
                if (index >= 0 && index < samples.length) {
                    value += samples[index] * taps[tap]
                }
            }
        } else {
            value = samples[base]
        }

        filtered += (softClip(polarity * gain * value, 150, 235) - filtered) * alpha

        if (fine >= columnEnd) {
            columnOffset = columnLevels[column]
            column = (column + 1) & 7
            columnEnd += fineStepsPerColumn
        }

        if (fine >= nextConversion) {
            nextConversion += fineStepsPerConversion
            conversions += 1
            if (dropEvery > 0 && conversions % dropEvery === 0) {
                continue
            }
            // Box-Muller turns two uniform numbers into one normally distributed noise sample.
            const gaussian = Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random())
            const reading = Math.round(idleLevel + filtered + columnOffset + gaussian * noise)
            output.push(Math.max(0, Math.min(1023, reading)))
        }
    }

    return Uint16Array.from(output)
}

/**
 * Reduce 10-bit ADC readings to the eight bits the fast decoder works with.
 *
 * @param {Uint16Array} readings 10-bit ADC readings.
 * @returns {Uint8Array} Upper eight bits of every reading.
 */
export function toEightBit(readings) {
    return Uint8Array.from(readings, (reading) => reading >> 2)
}
