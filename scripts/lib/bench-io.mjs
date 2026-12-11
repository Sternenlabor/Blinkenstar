import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { playBufferOnce } from './audio-output.mjs'
import { samplesToPcmBuffer } from './fast-transfer.mjs'

/*
 * Small shared helpers of the bench tools: where they put their files, how they play samples and how they
 * read their command line.
 */

/** Sample rate of every signal the bench tools generate. */
export const SAMPLE_RATE = 48000

/**
 * Resolve the repository root from this library module location.
 *
 * @returns {string} Absolute repository root path.
 */
export function resolveRepoRoot() {
    return fileURLToPath(new URL('../..', import.meta.url))
}

/**
 * Directory for files the bench tools write (signals, captures, camera frames). It is ignored by Git.
 *
 * @param {NodeJS.ProcessEnv} [env=process.env] Environment values; BENCH_OUT overrides the default.
 * @returns {string} Absolute path of the existing directory.
 */
export function benchOutputDir(env = process.env) {
    const directory = path.resolve(env.BENCH_OUT || path.join(resolveRepoRoot(), 'bench-out'))
    fs.mkdirSync(directory, { recursive: true })
    return directory
}

/**
 * Wait for a number of milliseconds.
 *
 * @param {number} ms Time to wait.
 * @returns {Promise<void>} Resolves after the delay.
 */
export function sleep(ms) {
    return new Promise((resolve) => {
        setTimeout(resolve, ms)
    })
}

/**
 * Encode normalized mono samples as a 16-bit WAV file.
 *
 * @param {ArrayLike<number>} samples Samples between -1 and 1; values outside are clamped.
 * @param {number} [sampleRate=SAMPLE_RATE] Sample rate in hertz.
 * @returns {Buffer} Complete WAV file.
 */
export function encodeWav(samples, sampleRate = SAMPLE_RATE) {
    const data = samplesToPcmBuffer(samples)
    const header = Buffer.alloc(44)

    header.write('RIFF', 0, 'ascii')
    header.writeUInt32LE(36 + data.length, 4)
    header.write('WAVEfmt ', 8, 'ascii')
    header.writeUInt32LE(16, 16) // size of the format chunk
    header.writeUInt16LE(1, 20) // PCM
    header.writeUInt16LE(1, 22) // mono
    header.writeUInt32LE(sampleRate, 24)
    header.writeUInt32LE(sampleRate * 2, 28) // bytes per second
    header.writeUInt16LE(2, 32) // bytes per sample
    header.writeUInt16LE(16, 34) // bits per sample
    header.write('data', 36, 'ascii')
    header.writeUInt32LE(data.length, 40)

    return Buffer.concat([header, data])
}

/**
 * Decode a 16-bit PCM WAV file into normalized mono samples.
 *
 * @param {Buffer} file Complete WAV file.
 * @returns {{samples: Float32Array, sampleRate: number}} First channel and the sample rate.
 */
export function decodeWav(file) {
    if (file.length < 12 || file.toString('ascii', 0, 4) !== 'RIFF' || file.toString('ascii', 8, 12) !== 'WAVE') {
        throw new RangeError('not a WAV file')
    }

    let format = null
    for (let offset = 12; offset + 8 <= file.length; ) {
        const id = file.toString('ascii', offset, offset + 4)
        const size = file.readUInt32LE(offset + 4)
        const body = offset + 8

        if (id === 'fmt ') {
            format = {
                encoding: file.readUInt16LE(body),
                channels: file.readUInt16LE(body + 2),
                sampleRate: file.readUInt32LE(body + 4),
                bits: file.readUInt16LE(body + 14)
            }
        } else if (id === 'data') {
            if (!format || format.encoding !== 1 || format.bits !== 16) {
                throw new RangeError('only 16-bit PCM WAV files are supported')
            }
            const frames = Math.floor(Math.min(size, file.length - body) / (2 * format.channels))
            const samples = new Float32Array(frames)
            for (let frame = 0; frame < frames; frame += 1) {
                samples[frame] = file.readInt16LE(body + frame * 2 * format.channels) / 32767
            }
            return { samples, sampleRate: format.sampleRate }
        }

        // Chunks are padded to an even number of bytes.
        offset = body + size + (size & 1)
    }

    throw new RangeError('WAV file has no data chunk')
}

/**
 * Join sample arrays into one.
 *
 * @param {...ArrayLike<number>} parts Sample arrays in playback order.
 * @returns {Float32Array} All samples in one array.
 */
export function joinSamples(...parts) {
    const joined = new Float32Array(parts.reduce((length, part) => length + part.length, 0))
    let offset = 0

    for (const part of parts) {
        joined.set(part, offset)
        offset += part.length
    }

    return joined
}

/**
 * Create silence.
 *
 * @param {number} seconds Duration in seconds.
 * @param {number} [sampleRate=SAMPLE_RATE] Sample rate in hertz.
 * @returns {Float32Array} Zero samples.
 */
export function silence(seconds, sampleRate = SAMPLE_RATE) {
    return new Float32Array(Math.round(seconds * sampleRate))
}

/**
 * Play samples on the default audio output and optionally keep them as a WAV file.
 *
 * @param {ArrayLike<number>} samples Samples between -1 and 1.
 * @param {{sampleRate?: number, paddingSeconds?: number, wavFile?: string|null, play?: (buffer: Buffer, options: {sampleRate: number}) => Promise<void>}} [options={}] Playback options; `play` replaces the audio output in tests.
 * @returns {Promise<void>} Resolves when playback has finished.
 */
export function playSamples(samples, { sampleRate = SAMPLE_RATE, paddingSeconds = 0.3, wavFile = null, play = playBufferOnce } = {}) {
    // Silence on both sides keeps the audio device from swallowing the first or the last milliseconds.
    const padded = joinSamples(silence(paddingSeconds, sampleRate), samples, silence(paddingSeconds, sampleRate))

    if (wavFile) {
        fs.writeFileSync(wavFile, encodeWav(padded, sampleRate))
    }

    return play(samplesToPcmBuffer(padded), { sampleRate })
}

/**
 * Parse `--name value` options and `--flag` switches.
 *
 * @param {string[]} argv CLI arguments without `node` or script path.
 * @param {Record<string, 'string'|'number'|'boolean'|'list'>} schema Option names (without dashes) and their kinds.
 * @returns {{options: Record<string, string|number|boolean|number[]>, positional: string[]}} Parsed options and the remaining arguments.
 */
export function parseOptions(argv, schema) {
    const options = {}
    const positional = []

    for (let index = 0; index < argv.length; index += 1) {
        const argument = argv[index]

        if (!argument.startsWith('--')) {
            positional.push(argument)
            continue
        }

        const name = argument.slice(2)
        const kind = schema[name]
        if (kind === undefined) {
            throw new RangeError(
                `unknown option ${argument}; known options: ${Object.keys(schema)
                    .map((key) => `--${key}`)
                    .join(', ')}`
            )
        }
        if (kind === 'boolean') {
            options[name] = true
            continue
        }

        const value = argv[index + 1]
        if (value === undefined) {
            throw new RangeError(`${argument} needs a value`)
        }
        index += 1

        if (kind === 'number') {
            options[name] = parseNumber(value, argument)
        } else if (kind === 'list') {
            options[name] = value.split(',').map((item) => parseNumber(item, argument))
        } else {
            options[name] = value
        }
    }

    return { options, positional }
}

/**
 * Parse one numeric option value.
 *
 * @param {string} value Text from the command line.
 * @param {string} option Option name for the error message.
 * @returns {number} Parsed number.
 */
function parseNumber(value, option) {
    const number = Number(value)

    if (value.trim() === '' || !Number.isFinite(number)) {
        throw new RangeError(`${option} needs a number, got "${value}"`)
    }

    return number
}
