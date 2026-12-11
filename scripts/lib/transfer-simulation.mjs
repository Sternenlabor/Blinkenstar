import { spawnSync } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'

import { simulateAdc, toEightBit } from './adc-channel.mjs'
import { resolveRepoRoot } from './bench-io.mjs'
import { buildStorageImage, createFastIntervals, encodeFastBlocks, renderIntervals } from './fast-transfer.mjs'

/*
 * Runs a fast transfer without hardware: the sender's samples go through the model of the audio input
 * (adc-channel.mjs) into the firmware's real decoder and session code, compiled for the host
 * (firmware/test/FastTransferHost.cpp).
 */

let hostProbePath = null

/**
 * Channel conditions a fast transfer has to survive in a single pass. Each entry overrides the defaults
 * of simulateAdc(): oscillator error, level, source resistance, polarity, noise and lost samples, alone
 * and in the combinations that were tight during the design. Run them after every change to the signal
 * or to the decoder.
 */
export const SWEEP_CASES = Object.freeze([
    ...[-0.1, -0.05, 0, 0.01, 0.05, 0.1].map((clockError) => ({ clockError })),
    ...[24, 40, 100, 405, 1200].map((gain) => ({ gain })),
    ...[1, 32, 100, 220].map((sourceResistance) => ({ sourceResistance })),
    { invert: true },
    { sinc: false },
    { noise: 2 },
    { noise: 4, gain: 100 },
    { displayNoise: 8, gain: 100 },
    { displayNoise: 8, gain: 40 },
    { displayNoise: 16, gain: 405 },
    { dropEvery: 50 },
    { dropEvery: 13 },
    { clockError: 0.1, dropEvery: 50, sourceResistance: 100 },
    { clockError: -0.1, dropEvery: 50, sourceResistance: 100 }
])

/**
 * Conditions at or beyond what the design promises: a level below about 6 % of the measured headphone
 * output and a source resistance that rounds the edges too much. They show where the margin ends and are
 * allowed to fail.
 */
export const LIMIT_CASES = Object.freeze([
    { gain: 16 },
    { gain: 12 },
    { gain: 8 },
    { sourceResistance: 470 },
    { clockError: 0.1, gain: 16, noise: 1 },
    { clockError: -0.1, gain: 16, noise: 1 }
])

/**
 * Compile the firmware's fast transfer receiver for the host once per process.
 *
 * @param {{compiler?: string}} [options={}] C++ compiler; defaults to CXX or `c++`.
 * @returns {string} Path of the compiled probe.
 */
export function compileHostProbe({ compiler = process.env.CXX || 'c++' } = {}) {
    if (hostProbePath === null) {
        const repoRoot = resolveRepoRoot()
        const source = path.join(repoRoot, 'firmware', 'test', 'FastTransferHost.cpp')
        const output = path.join(os.tmpdir(), `blinkenstar-fast-transfer-host-${process.pid}`)
        const compile = spawnSync(compiler, ['-std=c++17', '-O2', '-Wall', '-Wextra', '-Werror', source, '-o', output], {
            cwd: repoRoot,
            encoding: 'utf8'
        })

        if (compile.status !== 0) {
            throw new Error(`could not compile ${source}: ${compile.stderr || compile.stdout || compile.error?.message}`)
        }
        hostProbePath = output
    }

    return hostProbePath
}

/**
 * Feed 8-bit ADC samples to the firmware receiver and return its report.
 *
 * @param {Uint8Array} adcSamples Samples as the ADC interrupt would see them.
 * @param {number} [latency=0] Samples the main loop needs before it takes a finished block.
 * @returns {object} Parsed report of the probe: blocks, CRC errors, session events and the pages written.
 */
export function runHostProbe(adcSamples, latency = 0) {
    const run = spawnSync(compileHostProbe(), [String(latency)], { input: Buffer.from(adcSamples), encoding: 'utf8', maxBuffer: 1 << 26 })

    if (run.status !== 0) {
        throw new Error(`host probe failed: ${run.stderr || run.error?.message}`)
    }
    return JSON.parse(run.stdout)
}

/**
 * Send a library through the modelled audio input into the firmware receiver.
 *
 * @param {ArrayLike<number>[]} entries Stored bytes of every library entry.
 * @param {{channel?: object, passes?: number, latency?: number, amplitude?: number, sessionId?: number}} [options={}] Options for simulateAdc(), the sender and the receiver.
 * @returns {{ok: boolean, blocks: number, seconds: number, report: object}} Whether exactly the image arrived, blocks per pass, signal length and the receiver's report.
 */
export function simulateTransfer(entries, { channel = {}, passes = 1, latency = 0, amplitude, sessionId = 0x4242 } = {}) {
    const image = buildStorageImage(entries)
    const blocks = encodeFastBlocks(image, sessionId)
    const samples = renderIntervals(createFastIntervals(blocks, { passes }), amplitude)
    const report = runHostProbe(toEightBit(simulateAdc(samples, channel)), latency)
    const stored = [...image].every(([page, data]) => report.pages[page]?.data === Buffer.from(data).toString('hex'))

    return { ok: report.completed === 1 && stored, blocks: blocks.length, seconds: samples.length / 48000, report }
}
