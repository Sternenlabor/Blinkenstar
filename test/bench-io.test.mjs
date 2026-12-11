import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
    SAMPLE_RATE,
    benchOutputDir,
    decodeWav,
    encodeWav,
    joinSamples,
    parseOptions,
    playSamples,
    resolveRepoRoot,
    silence,
    sleep
} from '../scripts/lib/bench-io.mjs'

/**
 * Create a temporary directory that is removed when the test ends.
 *
 * @param {import('node:test').TestContext} t Test context.
 * @returns {string} Path of the directory.
 */
function temporaryDirectory(t) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'blinkenstar-bench-io-test-'))
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
    return directory
}

/**
 * Build a RIFF chunk.
 *
 * @param {string} id Four-character chunk id.
 * @param {Buffer} body Chunk contents.
 * @returns {Buffer} Chunk with header and padding to an even length.
 */
function chunk(id, body) {
    const header = Buffer.alloc(8)
    header.write(id, 0, 'ascii')
    header.writeUInt32LE(body.length, 4)
    return Buffer.concat([header, body, Buffer.alloc(body.length & 1)])
}

/**
 * Build a WAV format chunk body.
 *
 * @param {{encoding?: number, channels?: number, sampleRate?: number, bits?: number}} [format={}] Format fields.
 * @returns {Buffer} Sixteen bytes of format data.
 */
function formatBody({ encoding = 1, channels = 1, sampleRate = 48000, bits = 16 } = {}) {
    const body = Buffer.alloc(16)
    body.writeUInt16LE(encoding, 0)
    body.writeUInt16LE(channels, 2)
    body.writeUInt32LE(sampleRate, 4)
    body.writeUInt32LE((sampleRate * channels * bits) / 8, 8)
    body.writeUInt16LE((channels * bits) / 8, 12)
    body.writeUInt16LE(bits, 14)
    return body
}

/**
 * Build a WAV file from chunks.
 *
 * @param {Buffer[]} chunks Chunks after the WAVE marker.
 * @returns {Buffer} Complete file.
 */
function wavFile(chunks) {
    const body = Buffer.concat([Buffer.from('WAVE', 'ascii'), ...chunks])
    const header = Buffer.alloc(8)
    header.write('RIFF', 0, 'ascii')
    header.writeUInt32LE(body.length, 4)
    return Buffer.concat([header, body])
}

/**
 * The bench tools find the repository from their own location, whatever the working directory is.
 */
test('repository root holds the package manifest', () => {
    assert.ok(fs.existsSync(path.join(resolveRepoRoot(), 'package.json')))
    assert.ok(fs.existsSync(path.join(resolveRepoRoot(), 'firmware', 'platformio.ini')))
})

/**
 * BENCH_OUT moves the output of the bench tools out of the checkout.
 */
test('bench output directory follows BENCH_OUT and is created on demand', (t) => {
    const target = path.join(temporaryDirectory(t), 'nested', 'out')

    assert.equal(benchOutputDir({ BENCH_OUT: target }), target)
    assert.ok(fs.statSync(target).isDirectory())
})

/**
 * Signals are saved as 16-bit mono WAV files that decodeWav() reads back.
 */
test('WAV files round-trip through encodeWav and decodeWav', () => {
    const samples = [0, 0.5, -0.5, 1, -1, 2, -2]
    const file = encodeWav(samples, 44100)

    assert.equal(file.toString('ascii', 0, 4), 'RIFF')
    assert.equal(file.readUInt32LE(4), file.length - 8)
    assert.equal(file.readUInt16LE(22), 1)
    assert.equal(file.readUInt32LE(24), 44100)
    assert.equal(file.readUInt32LE(40), samples.length * 2)

    const decoded = decodeWav(file)
    assert.equal(decoded.sampleRate, 44100)
    assert.equal(decoded.samples.length, samples.length)
    // Values outside the range are clamped.
    const expected = [0, 0.5, -0.5, 1, -1, 1, -1]
    decoded.samples.forEach((sample, index) => {
        assert.ok(Math.abs(sample - expected[index]) < 1 / 32000, `sample ${index}`)
    })
})

/**
 * Files from other tools may be stereo and carry extra chunks.
 */
test('decodeWav takes the first channel and skips chunks it does not know', () => {
    const data = Buffer.alloc(8)
    data.writeInt16LE(32767, 0)
    data.writeInt16LE(-1000, 2)
    data.writeInt16LE(-32767, 4)
    data.writeInt16LE(1000, 6)
    // The LIST chunk has an odd length and therefore a padding byte.
    const file = wavFile([
        chunk('LIST', Buffer.from('abc')),
        chunk('fmt ', formatBody({ channels: 2, sampleRate: 22050 })),
        chunk('data', data)
    ])

    const decoded = decodeWav(file)
    assert.equal(decoded.sampleRate, 22050)
    assert.deepEqual([...decoded.samples], [1, -1])
})

/**
 * Anything but 16-bit PCM is refused instead of being played as noise.
 */
test('decodeWav rejects files it cannot read', () => {
    assert.throws(() => decodeWav(Buffer.from('not a wav file at all')), /not a WAV file/)
    assert.throws(() => decodeWav(wavFile([chunk('fmt ', formatBody({ bits: 8 })), chunk('data', Buffer.alloc(4))])), /16-bit PCM/)
    assert.throws(() => decodeWav(wavFile([chunk('fmt ', formatBody({ encoding: 3 })), chunk('data', Buffer.alloc(4))])), /16-bit PCM/)
    assert.throws(() => decodeWav(wavFile([chunk('data', Buffer.alloc(4))])), /16-bit PCM/)
    assert.throws(() => decodeWav(wavFile([chunk('fmt ', formatBody())])), /no data chunk/)
})

/**
 * Signals are assembled from parts and stretches of silence.
 */
test('joinSamples and silence assemble a signal', () => {
    const joined = joinSamples([0.25, -0.25], silence(0.001), Float32Array.of(1))

    assert.equal(silence(0.5).length, SAMPLE_RATE / 2)
    assert.equal(silence(0.5, 8000).length, 4000)
    assert.equal(joined.length, 2 + 48 + 1)
    assert.deepEqual([joined[0], joined[1], joined[2], joined[49], joined[50]], [0.25, -0.25, 0, 0, 1])
    assert.equal(joinSamples().length, 0)
})

/**
 * All bench tools share one small option parser.
 */
test('parseOptions reads strings, numbers, lists and switches', () => {
    const schema = { name: 'string', count: 'number', levels: 'list', plot: 'boolean' }
    const parsed = parseOptions(['idle', '--name', 'first run', '--count', '8', '--levels', '0.1,0.3,1', '--plot', 'extra'], schema)

    assert.deepEqual(parsed.options, { name: 'first run', count: 8, levels: [0.1, 0.3, 1], plot: true })
    assert.deepEqual(parsed.positional, ['idle', 'extra'])
    assert.deepEqual(parseOptions([], schema), { options: {}, positional: [] })
    // Negative numbers are values, not options.
    assert.deepEqual(parseOptions(['--count', '-3'], schema).options, { count: -3 })
})

/**
 * Typing mistakes on the command line are reported instead of being ignored.
 */
test('parseOptions reports unknown options and bad values', () => {
    const schema = { count: 'number', levels: 'list', name: 'string' }

    assert.throws(() => parseOptions(['--cuont', '3'], schema), /unknown option --cuont; known options: --count, --levels, --name/)
    assert.throws(() => parseOptions(['--count'], schema), /--count needs a value/)
    assert.throws(() => parseOptions(['--count', 'many'], schema), /--count needs a number, got "many"/)
    assert.throws(() => parseOptions(['--count', ''], schema), /--count needs a number/)
    assert.throws(() => parseOptions(['--levels', '1,x'], schema), /--levels needs a number, got "x"/)
})

/**
 * The first and last milliseconds of a playback can get lost in the audio device, so every signal is padded.
 */
test('playSamples pads the signal with silence and can keep a WAV copy', async (t) => {
    const wav = path.join(temporaryDirectory(t), 'signal.wav')
    const calls = []
    /**
     * Stand-in for the audio output.
     *
     * @param {Buffer} buffer PCM data that would be played.
     * @param {{sampleRate: number}} options Playback options.
     * @returns {Promise<void>} Resolves at once.
     */
    const play = async (buffer, options) => {
        calls.push({ buffer, options })
    }

    await playSamples([1, -1, 0.5], { paddingSeconds: 0.01, wavFile: wav, play })

    assert.equal(calls.length, 1)
    assert.deepEqual(calls[0].options, { sampleRate: SAMPLE_RATE })
    const padding = 480
    assert.equal(calls[0].buffer.length, (padding + 3 + padding) * 2)
    assert.equal(calls[0].buffer.readInt16LE(0), 0)
    assert.equal(calls[0].buffer.readInt16LE((padding - 1) * 2), 0)
    assert.equal(calls[0].buffer.readInt16LE(padding * 2), 32767)
    assert.equal(calls[0].buffer.readInt16LE((padding + 1) * 2), -32767)
    assert.equal(calls[0].buffer.readInt16LE((padding + 3) * 2), 0)
    // The WAV copy holds exactly what was played.
    assert.deepEqual(fs.readFileSync(wav).subarray(44), calls[0].buffer)

    await playSamples([0.5], { sampleRate: 8000, paddingSeconds: 0, play })
    assert.deepEqual(calls[1].options, { sampleRate: 8000 })
    assert.equal(calls[1].buffer.length, 2)
})

/**
 * The bench sequences wait between their steps.
 */
test('sleep resolves after the delay', async () => {
    const start = Date.now()
    await sleep(30)
    assert.ok(Date.now() - start >= 25)
})
