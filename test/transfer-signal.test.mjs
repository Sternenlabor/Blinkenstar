import test from 'node:test'
import assert from 'node:assert/strict'

import { createFastTransferSamples } from '../scripts/lib/fast-transfer.mjs'
import {
    FALLBACK_PAUSE_SECONDS,
    SAMPLE_RATE,
    createTransferSignal,
    createTransferSignalPcmBuffer,
    parseTransferMode
} from '../scripts/lib/transfer-signal.mjs'
import { createTransferSamples, createTransferTestPattern } from '../scripts/lib/transfer-tone.mjs'

const pattern = createTransferTestPattern({ token: 'ABC123' })

/**
 * Verify that the default signal is the fast transfer, a pause and then the unchanged slow transfer.
 */
test('transfer signal plays the fast transfer first and the slow transfer after a pause', () => {
    const fast = createFastTransferSamples([pattern], { sessionId: 0x1234 })
    const slow = createTransferSamples([pattern])
    const pause = Math.round(FALLBACK_PAUSE_SECONDS * SAMPLE_RATE)
    const signal = createTransferSignal([pattern], { sessionId: 0x1234 })

    assert.equal(signal.length, fast.length + pause + slow.length)
    assert.deepEqual(signal.subarray(0, fast.length), fast)
    assert.ok(signal.subarray(fast.length, fast.length + pause).every((sample) => sample === 0))
    assert.deepEqual(signal.subarray(fast.length + pause), slow)
})

/**
 * Verify that the pause is longer than the firmware's hold time after the last fast block.
 */
test('pause before the slow transfer outlasts the firmware hold after a fast block', () => {
    assert.ok(FALLBACK_PAUSE_SECONDS > 0.4)
})

/**
 * Verify that bench work can play each signal on its own.
 */
test('transfer signal can be limited to one protocol', () => {
    assert.deepEqual(
        createTransferSignal([pattern], { mode: 'fast', sessionId: 7 }),
        createFastTransferSamples([pattern], { sessionId: 7 })
    )
    assert.deepEqual(createTransferSignal([pattern], { mode: 'compatible' }), createTransferSamples([pattern]))
    assert.throws(() => createTransferSignal([pattern], { mode: 'turbo' }), /mode must be one of/)
})

/**
 * Verify that the PCM conversion keeps the sample count and stays inside the 16-bit range.
 */
test('transfer signal converts to 16-bit PCM', () => {
    const signal = createTransferSignal([pattern], { sessionId: 9 })
    const pcm = createTransferSignalPcmBuffer([pattern], { sessionId: 9 })

    assert.equal(pcm.length, signal.length * 2)
    for (let offset = 0; offset < pcm.length; offset += 2) {
        const value = pcm.readInt16LE(offset)
        assert.ok(value >= -32767 && value <= 32767)
    }
})

/**
 * Verify the command line options of the bench script.
 */
test('bench script options select the transfer mode', () => {
    assert.equal(parseTransferMode([]), 'auto')
    assert.equal(parseTransferMode(['--fast']), 'fast')
    assert.equal(parseTransferMode(['--compatible']), 'compatible')
    assert.throws(() => parseTransferMode(['--fast', '--compatible']), /either --fast or --compatible/)
    assert.throws(() => parseTransferMode(['--loud']), /unknown option --loud/)
})
