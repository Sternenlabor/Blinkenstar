import { randomBytes } from 'node:crypto'

import { SAMPLE_RATE, encodePatternBytes } from './transfer-tone.mjs'

const INT16_MAX = 32767

/** EEPROM geometry of the board: 256 pages of 32 bytes, the first eight hold the library index. */
export const PAGE_BYTES = 32
export const INDEX_PAGES = 8
export const TOTAL_PAGES = 256
export const DATA_PAGES = TOTAL_PAGES - INDEX_PAGES
/** The firmware treats an entry count of 255 as an unprogrammed EEPROM. */
export const MAX_ENTRIES = 254

/** Every stored entry starts with two frame header bytes and two metadata bytes. */
export const ENTRY_HEADER_BYTES = 4

/** Block layout shared with firmware/lib/Modem/FastDecoder.h. */
export const BLOCK_HEADER_BYTES = 4
export const BLOCK_BYTES = BLOCK_HEADER_BYTES + PAGE_BYTES + 2

/** Interval lengths in samples at 48 kHz: bit 0 (271 us), bit 1 (542 us) and the block sync (1083 us). */
export const SHORT_SAMPLES = 13
export const LONG_SAMPLES = 26
export const SYNC_SAMPLES = 52

/** Short intervals played before the first block so the output stage and the receiver can settle (0.5 s). */
export const LEAD_IN_INTERVALS = 1846
/** Short intervals in front of every block; they give the receiver time to hand the previous block over. */
export const GAP_INTERVALS = 12
/** Short intervals after the last block, so its final bit is closed by a level change. */
export const TAIL_INTERVALS = 24
/** Passes over all blocks. A block lost in one pass is picked up from the next. */
export const DEFAULT_PASSES = 2
/** Peak level of the square wave; below full scale so resampling overshoot cannot clip. */
export const DEFAULT_AMPLITUDE = 0.8

/**
 * Compute the CRC-16/CCITT-FALSE checksum used by the fast transfer blocks.
 *
 * @param {ArrayLike<number>} bytes Bytes to protect.
 * @returns {number} 16-bit checksum.
 */
export function crc16(bytes) {
    let crc = 0xffff
    for (let index = 0; index < bytes.length; index += 1) {
        crc ^= bytes[index] << 8
        for (let bit = 0; bit < 8; bit += 1) {
            crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff
        }
    }
    return crc
}

/**
 * Pick a session id for one transfer. The firmware ignores blocks of the session it completed last,
 * so every transfer needs a fresh id; 0 is reserved.
 *
 * @returns {number} Random id between 1 and 65535.
 */
export function randomSessionId() {
    const id = randomBytes(2).readUInt16LE(0)
    return id === 0 ? 1 : id
}

/**
 * Lay out library entries as the firmware expects them on the EEPROM: page 0..7 hold the entry count and
 * one start page per entry, every entry begins on its own page behind them.
 *
 * @param {Array<ArrayLike<number>>} entries Stored bytes of each entry: two header bytes, two metadata bytes, payload.
 * @returns {Map<number, Uint8Array>} Pages that differ from an empty EEPROM image, keyed by page number; page 0 is always present.
 */
export function buildStorageImage(entries) {
    if (entries.length > MAX_ENTRIES) {
        throw new RangeError(`the library holds at most ${MAX_ENTRIES} entries`)
    }

    const index = new Uint8Array(INDEX_PAGES * PAGE_BYTES)
    const pages = new Map()
    let nextPage = 0

    index[0] = entries.length
    entries.forEach((entry, entryIndex) => {
        if (entry.length <= ENTRY_HEADER_BYTES) {
            throw new RangeError('an entry needs its four header bytes and at least one payload byte')
        }

        const pageCount = Math.ceil(entry.length / PAGE_BYTES)
        if (nextPage + pageCount > DATA_PAGES) {
            throw new RangeError(`the library needs more than the ${DATA_PAGES} data pages of the EEPROM`)
        }

        // The index stores the start page relative to the first data page.
        index[1 + entryIndex] = nextPage
        for (let page = 0; page < pageCount; page += 1) {
            const data = new Uint8Array(PAGE_BYTES)
            data.set(Array.prototype.slice.call(entry, page * PAGE_BYTES, (page + 1) * PAGE_BYTES))
            pages.set(INDEX_PAGES + nextPage + page, data)
        }
        nextPage += pageCount
    })

    // Only index pages that actually hold start pages have to travel; page 0 carries the entry count.
    const usedIndexPages = Math.max(1, Math.ceil((1 + entries.length) / PAGE_BYTES))
    for (let page = 0; page < usedIndexPages; page += 1) {
        pages.set(page, index.slice(page * PAGE_BYTES, (page + 1) * PAGE_BYTES))
    }

    return pages
}

/**
 * Turn a storage image into the blocks of one pass. Page 0 goes last: the firmware only accepts it once
 * all other pages are stored, which makes it the commit record of the transfer.
 *
 * @param {Map<number, Uint8Array>} image Pages keyed by page number, as returned by buildStorageImage().
 * @param {number} sessionId Session id of the transfer, 1..65535.
 * @returns {Uint8Array[]} Blocks in sending order, BLOCK_BYTES each.
 */
export function encodeFastBlocks(image, sessionId) {
    if (!Number.isInteger(sessionId) || sessionId < 1 || sessionId > 0xffff) {
        throw new RangeError('sessionId must be an integer between 1 and 65535')
    }
    if (!image.has(0)) {
        throw new RangeError('the image needs page 0')
    }

    const otherPages = [...image.keys()].filter((page) => page !== 0).sort((a, b) => a - b)
    return [...otherPages, 0].map((page) => {
        const data = image.get(page)
        if (!Number.isInteger(page) || page < 0 || page >= TOTAL_PAGES || data.length !== PAGE_BYTES) {
            throw new RangeError(`invalid page ${page}`)
        }

        const block = new Uint8Array(BLOCK_BYTES)
        block[0] = page
        block[1] = otherPages.length
        block[2] = sessionId & 0xff
        block[3] = sessionId >> 8
        block.set(data, BLOCK_HEADER_BYTES)
        const crc = crc16(block.subarray(0, BLOCK_BYTES - 2))
        block[BLOCK_BYTES - 2] = crc >> 8
        block[BLOCK_BYTES - 1] = crc & 0xff
        return block
    })
}

/**
 * Translate blocks into the sequence of interval lengths the sender plays.
 *
 * @param {Uint8Array[]} blocks Blocks of one pass.
 * @param {{passes?: number, leadIn?: number, gap?: number, tail?: number}} [options={}] Number of passes and filler lengths in short intervals.
 * @returns {number[]} Interval lengths in samples at 48 kHz.
 */
export function createFastIntervals(
    blocks,
    { passes = DEFAULT_PASSES, leadIn = LEAD_IN_INTERVALS, gap = GAP_INTERVALS, tail = TAIL_INTERVALS } = {}
) {
    if (!Number.isInteger(passes) || passes < 1) {
        throw new RangeError('passes must be a positive integer')
    }

    const intervals = Array(leadIn).fill(SHORT_SAMPLES)
    for (let pass = 0; pass < passes; pass += 1) {
        for (const block of blocks) {
            for (let index = 0; index < gap; index += 1) {
                intervals.push(SHORT_SAMPLES)
            }
            intervals.push(SYNC_SAMPLES)
            for (const byte of block) {
                // Least significant bit first, like the slow protocol.
                for (let bit = 0; bit < 8; bit += 1) {
                    intervals.push((byte >> bit) & 1 ? LONG_SAMPLES : SHORT_SAMPLES)
                }
            }
        }
    }
    for (let index = 0; index < tail; index += 1) {
        intervals.push(SHORT_SAMPLES)
    }

    return intervals
}

/**
 * Render interval lengths as a square wave that changes its level at the end of every interval.
 *
 * @param {number[]} intervals Interval lengths in samples.
 * @param {number} [amplitude=DEFAULT_AMPLITUDE] Peak level between 0 and 1.
 * @returns {Float32Array} Normalized mono samples at 48 kHz.
 */
export function renderIntervals(intervals, amplitude = DEFAULT_AMPLITUDE) {
    if (!(amplitude > 0 && amplitude <= 1)) {
        throw new RangeError('amplitude must be greater than 0 and at most 1')
    }

    const total = intervals.reduce((sum, length) => sum + length, 0)
    const samples = new Float32Array(total)
    let level = amplitude
    let position = 0
    for (const length of intervals) {
        samples.fill(level, position, position + length)
        position += length
        level = -level
    }

    return samples
}

/**
 * Collect the stored bytes of bench patterns for the fast transfer.
 *
 * @param {Array<{type: string, text: string, speed: number, delay: number, direction: number, repeat: number}>} patterns Patterns to encode.
 * @returns {Uint8Array[]} One byte array per library entry.
 */
export function encodeFastEntries(patterns) {
    return patterns.map((pattern) => Uint8Array.from(encodePatternBytes(pattern)))
}

/**
 * Create the complete fast transfer waveform for a list of patterns.
 *
 * @param {Array<{type: string, text: string, speed: number, delay: number, direction: number, repeat: number}>} patterns Patterns to encode.
 * @param {{sessionId?: number, passes?: number, amplitude?: number}} [options={}] Session id, number of passes and level.
 * @returns {Float32Array} Normalized mono samples at 48 kHz.
 */
export function createFastTransferSamples(
    patterns,
    { sessionId = randomSessionId(), passes = DEFAULT_PASSES, amplitude = DEFAULT_AMPLITUDE } = {}
) {
    const blocks = encodeFastBlocks(buildStorageImage(encodeFastEntries(patterns)), sessionId)
    return renderIntervals(createFastIntervals(blocks, { passes }), amplitude)
}

/**
 * Convert normalized samples into signed 16-bit PCM.
 *
 * @param {Float32Array} samples Normalized samples.
 * @returns {Buffer} Little-endian signed 16-bit PCM buffer.
 */
export function samplesToPcmBuffer(samples) {
    const buffer = Buffer.alloc(samples.length * 2)
    for (let index = 0; index < samples.length; index += 1) {
        const clamped = Math.max(-1, Math.min(1, samples[index]))
        buffer.writeInt16LE(Math.round(clamped * INT16_MAX), index * 2)
    }
    return buffer
}

/**
 * Create the fast transfer waveform for a list of patterns as signed 16-bit PCM.
 *
 * @param {Array<{type: string, text: string, speed: number, delay: number, direction: number, repeat: number}>} patterns Patterns to encode.
 * @param {{sessionId?: number, passes?: number, amplitude?: number}} [options={}] Session id, number of passes and level.
 * @returns {Buffer} Little-endian signed 16-bit PCM buffer.
 */
export function createFastTransferPcmBuffer(patterns, options = {}) {
    return samplesToPcmBuffer(createFastTransferSamples(patterns, options))
}

export { SAMPLE_RATE }
