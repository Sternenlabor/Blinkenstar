import test from 'node:test'
import assert from 'node:assert/strict'

import { createRandom } from '../scripts/lib/adc-channel.mjs'
import { encodeFastEntries } from '../scripts/lib/fast-transfer.mjs'
import { LIMIT_CASES, SWEEP_CASES, compileHostProbe, runHostProbe, simulateTransfer } from '../scripts/lib/transfer-simulation.mjs'
import { createTextLibrary } from '../scripts/lib/transfer-verify.mjs'

const entries = encodeFastEntries(createTextLibrary(12, createRandom(3)))

/**
 * The firmware's receiver code is compiled for the host once and reused.
 */
test('host probe is compiled once and reports what the receiver did', () => {
    assert.equal(compileHostProbe(), compileHostProbe())

    // Silence at the idle level: nothing is received and nothing is written.
    const report = runHostProbe(new Uint8Array(2000).fill(115))
    assert.equal(report.blocks, 0)
    assert.equal(report.started, 0)
    assert.equal(report.completed, 0)
    assert.deepEqual(report.pages, {})
})

/**
 * A transfer over the measured channel arrives completely in a single pass.
 */
test('simulated transfer over the measured channel stores the whole library', () => {
    const result = simulateTransfer(entries)

    assert.equal(result.ok, true)
    // Twelve data pages and index page 0.
    assert.equal(result.blocks, 13)
    assert.equal(result.report.blocks, 13)
    assert.equal(result.report.crcErrors, 0)
    assert.equal(result.report.completed, 1)
    assert.ok(result.seconds > 1 && result.seconds < 3)

    const twoPasses = simulateTransfer(entries, { passes: 2 })
    assert.equal(twoPasses.ok, true)
    assert.ok(twoPasses.seconds > result.seconds)
})

/**
 * A signal far below the decoder's sensitivity must be reported as a failure, not as an empty success.
 */
test('simulated transfer reports a library that did not arrive', () => {
    const result = simulateTransfer(entries, { channel: { gain: 4 } })

    assert.equal(result.ok, false)
    assert.equal(result.report.completed, 0)
    assert.equal(simulateTransfer(entries, { amplitude: 0.005 }).ok, false)
})

/**
 * The conditions the design promises to survive, with a single pass and therefore without any repair.
 */
test('every required channel condition of the sweep transfers the library', () => {
    for (const channel of SWEEP_CASES) {
        const result = simulateTransfer(entries, { channel: { seed: 3, ...channel } })
        assert.equal(result.ok, true, JSON.stringify(channel))
        assert.equal(result.report.crcErrors, 0, JSON.stringify(channel))
    }
})

/**
 * The limit cases document where the margin ends; they must stay outside the required set.
 */
test('limit cases are kept apart from the required conditions', () => {
    const required = new Set(SWEEP_CASES.map((channel) => JSON.stringify(channel)))

    assert.ok(LIMIT_CASES.length > 0)
    for (const channel of LIMIT_CASES) {
        assert.equal(required.has(JSON.stringify(channel)), false, JSON.stringify(channel))
    }
    // The nominal channel and both ends of the oscillator tolerance are always part of the sweep.
    for (const channel of [{ clockError: 0 }, { clockError: -0.1 }, { clockError: 0.1 }, { invert: true }]) {
        assert.ok(required.has(JSON.stringify(channel)), JSON.stringify(channel))
    }
})
