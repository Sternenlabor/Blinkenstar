import { DEFAULT_PASSES, createFastTransferSamples, randomSessionId, samplesToPcmBuffer } from './fast-transfer.mjs'
import { SAMPLE_RATE, createTransferSamples } from './transfer-tone.mjs'

/*
 * The complete transfer signal as the web editor plays it. The board cannot answer, so the sender cannot
 * ask which protocols its firmware understands. Instead it plays the fast signal first and the slow one
 * after it:
 *
 * - Firmware 1.1 and later stores the fast signal and skips the slow copy that follows.
 * - Older firmware hears noise during the fast signal and then receives the slow one as before.
 * - If the fast signal is damaged beyond what its repeated pass repairs, firmware 1.1 falls back to the
 *   slow copy as well.
 */

/**
 * Silence between the fast signal and the slow one in seconds. The firmware only lets the slow protocol
 * take over an unfinished fast transfer after 0.4 s without a valid block (BLOCK_HOLD_MS in Receiver.h),
 * and the slow demodulator of every firmware version needs a moment of silence to start over. One second
 * is the value the combined signal was validated with on the board, with firmware 1.0 and 1.1.
 */
export const FALLBACK_PAUSE_SECONDS = 1

/** What to play: both signals, or only one of them for bench work. */
export const TRANSFER_MODES = ['auto', 'fast', 'compatible']

/**
 * Create the transfer waveform for a list of patterns.
 *
 * @param {Array<{type: string, text: string, speed: number, delay: number, direction: number, repeat: number}>} patterns Patterns to encode.
 * @param {{mode?: string, sessionId?: number, passes?: number, amplitude?: number}} [options={}] Signal selection and fast transfer settings.
 * @returns {Float32Array} Normalized mono samples at 48 kHz.
 */
export function createTransferSignal(patterns, { mode = 'auto', sessionId = randomSessionId(), passes = DEFAULT_PASSES, amplitude } = {}) {
    if (!TRANSFER_MODES.includes(mode)) {
        throw new RangeError(`mode must be one of ${TRANSFER_MODES.join(', ')}`)
    }

    if (mode === 'compatible') {
        return createTransferSamples(patterns)
    }

    const fast = createFastTransferSamples(patterns, { sessionId, passes, amplitude })
    if (mode === 'fast') {
        return fast
    }

    const slow = createTransferSamples(patterns)
    const pause = Math.round(FALLBACK_PAUSE_SECONDS * SAMPLE_RATE)
    const signal = new Float32Array(fast.length + pause + slow.length)
    signal.set(fast, 0)
    signal.set(slow, fast.length + pause)
    return signal
}

/**
 * Create the transfer waveform for a list of patterns as signed 16-bit PCM.
 *
 * @param {Array<{type: string, text: string, speed: number, delay: number, direction: number, repeat: number}>} patterns Patterns to encode.
 * @param {{mode?: string, sessionId?: number, passes?: number, amplitude?: number}} [options={}] Signal selection and fast transfer settings.
 * @returns {Buffer} Little-endian signed 16-bit PCM buffer.
 */
export function createTransferSignalPcmBuffer(patterns, options = {}) {
    return samplesToPcmBuffer(createTransferSignal(patterns, options))
}

/**
 * Pick the transfer mode from command line arguments.
 *
 * @param {string[]} argv Arguments after the script name.
 * @returns {string} One of TRANSFER_MODES.
 */
export function parseTransferMode(argv) {
    const fast = argv.includes('--fast')
    const compatible = argv.includes('--compatible')
    const unknown = argv.filter((argument) => argument !== '--fast' && argument !== '--compatible')

    if (unknown.length > 0) {
        throw new RangeError(`unknown option ${unknown[0]}; use --fast or --compatible`)
    }
    if (fast && compatible) {
        throw new RangeError('use either --fast or --compatible, or neither to play both signals')
    }

    return fast ? 'fast' : compatible ? 'compatible' : 'auto'
}

export { SAMPLE_RATE }
