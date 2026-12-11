import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { sleep } from './bench-io.mjs'
import { INDEX_PAGES, PAGE_BYTES, buildStorageImage, crc16 } from './fast-transfer.mjs'

/*
 * Reads back what a transfer stored on the board.
 *
 * The external EEPROM is not reachable from the ISP connector. The helper firmware in
 * firmware/bench/eecheck reads it on the board and leaves either page checksums or raw bytes in the MCU's
 * internal EEPROM, which avrdude can read. This module drives that exchange and knows what the EEPROM has
 * to hold after a transfer with either protocol.
 */

/** Pages the helper firmware checks per request. */
export const PAGES_PER_REQUEST = 30

/** Raw bytes the helper firmware returns per request. */
export const RAW_BYTES_PER_REQUEST = 60

/** Request codes and the marker of a finished answer, see firmware/bench/eecheck/src/main.cpp. */
export const REQUEST_CHECKSUMS = 0x00
export const REQUEST_RAW = 0x01
export const RESULT_READY = 0xa5

/** Fuse values of the Blinkenstar, the same ones firmware/dist/flash.sh writes. */
export const FUSE_OPERATIONS = Object.freeze(['lfuse:w:0xee:m', 'hfuse:w:0xdf:m', 'efuse:w:0xff:m'])

/** Same programmer defaults as firmware/dist/flash.sh. */
export const DEFAULT_PROGRAMMER_OPTIONS = Object.freeze({
    avrdudeBin: 'avrdude',
    mcu: 'attiny88',
    programmer: 'atmelice_isp',
    port: 'usb'
})

/**
 * Read the programmer settings from the environment variables the flash helpers use.
 *
 * @param {NodeJS.ProcessEnv} [env=process.env] Environment values.
 * @returns {{avrdudeBin: string, mcu: string, programmer: string, port: string}} Programmer options.
 */
export function programmerOptionsFromEnv(env = process.env) {
    return {
        avrdudeBin: env.AVRDUDE_BIN || DEFAULT_PROGRAMMER_OPTIONS.avrdudeBin,
        mcu: env.MCU || DEFAULT_PROGRAMMER_OPTIONS.mcu,
        programmer: env.PROGRAMMER || DEFAULT_PROGRAMMER_OPTIONS.programmer,
        port: env.PORT || DEFAULT_PROGRAMMER_OPTIONS.port
    }
}

/**
 * Build the avrdude arguments for a list of memory operations.
 *
 * @param {{mcu?: string, programmer?: string, port?: string}} options Programmer options.
 * @param {string[]} operations Memory operations in avrdude's `-U` syntax.
 * @returns {string[]} Argument list.
 */
export function buildAvrdudeArgs(options, operations) {
    const merged = { ...DEFAULT_PROGRAMMER_OPTIONS, ...options }

    // -V skips the read-back after writing, like the maintained flash helpers do.
    return [
        '-p',
        merged.mcu,
        '-c',
        merged.programmer,
        '-P',
        merged.port,
        '-V',
        '-q',
        '-q',
        ...operations.flatMap((operation) => ['-U', operation])
    ]
}

/**
 * Build the avrdude operation that writes a firmware image.
 *
 * @param {string} hexPath Path to an Intel HEX file.
 * @returns {string} Operation in avrdude's `-U` syntax.
 */
export function flashOperation(hexPath) {
    const resolved = path.resolve(hexPath)

    // avrdude splits the operation at colons, so a path that contains one cannot be passed.
    if (resolved.includes(':')) {
        throw new RangeError(`avrdude cannot read a firmware path that contains a colon: ${resolved}`)
    }

    return `flash:w:${resolved}:i`
}

/**
 * Choose the first pages of the requests that cover a set of pages.
 *
 * @param {Iterable<number>} pages Pages to check.
 * @returns {number[]} First page of every request, ascending.
 */
export function planRequests(pages) {
    const starts = []

    for (const page of [...new Set(pages)].sort((a, b) => a - b)) {
        if (!Number.isInteger(page) || page < 0 || page > 255) {
            throw new RangeError('pages must be integers between 0 and 255')
        }
        if (starts.length === 0 || page >= starts[starts.length - 1] + PAGES_PER_REQUEST) {
            starts.push(page)
        }
    }

    return starts
}

/**
 * Encode a request for the helper firmware as the first bytes of the internal EEPROM.
 *
 * @param {number} startPage First page to report.
 * @param {number} [request=REQUEST_CHECKSUMS] REQUEST_CHECKSUMS or REQUEST_RAW.
 * @returns {Buffer} Two request bytes.
 */
export function encodeRequest(startPage, request = REQUEST_CHECKSUMS) {
    if (!Number.isInteger(startPage) || startPage < 0 || startPage > 255) {
        throw new RangeError('startPage must be an integer between 0 and 255')
    }
    if (request !== REQUEST_CHECKSUMS && request !== REQUEST_RAW) {
        throw new RangeError('request must be REQUEST_CHECKSUMS or REQUEST_RAW')
    }

    return Buffer.from([startPage, request])
}

/**
 * Check that the internal EEPROM holds a finished answer for the expected request.
 *
 * @param {Uint8Array} eeprom Internal EEPROM contents.
 * @param {number} startPage First page that was requested.
 */
function assertAnswer(eeprom, startPage) {
    if (eeprom.length < 2 + RAW_BYTES_PER_REQUEST) {
        throw new RangeError('internal EEPROM dump is too short')
    }
    if (eeprom[0] !== startPage || eeprom[1] !== RESULT_READY) {
        throw new Error(
            `helper firmware has no answer for page ${startPage} (EEPROM starts with ${Buffer.from(eeprom.subarray(0, 2)).toString('hex')})`
        )
    }
}

/**
 * Decode the page checksums the helper firmware left in the internal EEPROM.
 *
 * @param {Uint8Array} eeprom Internal EEPROM contents.
 * @param {number} startPage First page that was requested.
 * @returns {Map<number, number>} CRC-16 by page number.
 */
export function parseChecksums(eeprom, startPage) {
    assertAnswer(eeprom, startPage)

    const checksums = new Map()
    for (let index = 0; index < PAGES_PER_REQUEST; index += 1) {
        // The page number wraps at 256 like the helper's 8-bit counter.
        checksums.set((startPage + index) & 0xff, eeprom[2 + 2 * index] | (eeprom[3 + 2 * index] << 8))
    }
    return checksums
}

/**
 * Decode the raw bytes the helper firmware left in the internal EEPROM.
 *
 * @param {Uint8Array} eeprom Internal EEPROM contents.
 * @param {number} startPage Page the bytes start at.
 * @returns {Uint8Array} The first 60 bytes from the start of the page.
 */
export function parseRawBytes(eeprom, startPage) {
    assertAnswer(eeprom, startPage)
    return Uint8Array.from(eeprom.subarray(2, 2 + RAW_BYTES_PER_REQUEST))
}

/**
 * Pages after a fast transfer: the sender's image, whole pages with zero padding.
 *
 * @param {ArrayLike<number>[]} entries Stored bytes of every library entry.
 * @returns {Map<number, Uint8Array>} Page contents by page number.
 */
export function expectedFastPages(entries) {
    return buildStorageImage(entries)
}

/**
 * Data pages after a transfer with the old protocol.
 *
 * The receiver writes its 32-byte buffer as it is whenever a page is complete or the entry ends, so the
 * unused end of an entry's last page keeps the bytes the buffer held before. The index is not part of the
 * result: the old protocol only writes the entry count and one start page per entry and leaves the rest of
 * the index pages alone, see expectedIndexBytes().
 *
 * @param {ArrayLike<number>[]} entries Stored bytes of every library entry.
 * @param {ArrayLike<number>} [receiveBuffer] Buffer contents before the transfer; all zero after a reset.
 * @returns {Map<number, Uint8Array>} Page contents by page number.
 */
export function expectedCompatiblePages(entries, receiveBuffer = new Uint8Array(PAGE_BYTES)) {
    const buffer = Uint8Array.from(receiveBuffer)
    const pages = new Map()
    let nextPage = INDEX_PAGES

    for (const entry of entries) {
        for (let offset = 0; offset < entry.length; offset += PAGE_BYTES) {
            buffer.set(Array.prototype.slice.call(entry, offset, offset + PAGE_BYTES))
            pages.set(nextPage, Uint8Array.from(buffer))
            nextPage += 1
        }
    }

    return pages
}

/**
 * The index bytes both protocols have to produce: the entry count and the start page of every entry.
 *
 * @param {ArrayLike<number>[]} entries Stored bytes of every library entry.
 * @returns {Uint8Array} Leading bytes of index page 0.
 */
export function expectedIndexBytes(entries) {
    const index = new Uint8Array(1 + entries.length)
    let nextPage = 0

    index[0] = entries.length
    entries.forEach((entry, position) => {
        index[1 + position] = nextPage
        nextPage += Math.ceil(entry.length / PAGE_BYTES)
    })

    return index
}

/**
 * List the pages whose checksum differs from the expected contents.
 *
 * @param {Map<number, Uint8Array>} expected Page contents by page number.
 * @param {Map<number, number>} checksums CRC-16 by page number as read from the board.
 * @returns {number[]} Pages that differ or were not read, ascending.
 */
export function findMismatches(expected, checksums) {
    return [...expected]
        .filter(([page, data]) => checksums.get(page) !== crc16(data))
        .map(([page]) => page)
        .sort((a, b) => a - b)
}

/**
 * Pages that have to be read from the board to judge a transfer.
 *
 * @param {ArrayLike<number>[]} fastEntries Library the fast signal carried.
 * @param {ArrayLike<number>[]} [compatibleEntries=fastEntries] Library the old signal carried.
 * @returns {number[]} Page numbers, ascending.
 */
export function pagesToJudge(fastEntries, compatibleEntries = fastEntries) {
    const pages = new Set([...expectedFastPages(fastEntries).keys(), ...expectedCompatiblePages(compatibleEntries).keys()])
    return [...pages].sort((a, b) => a - b)
}

/**
 * Decide which protocol stored a library, from what the board reports.
 *
 * The two signals of one transfer normally carry the same library. A bench run may give them different
 * ones to see which signal a firmware version acted on.
 *
 * @param {ArrayLike<number>[]} fastEntries Library the fast signal carried.
 * @param {ArrayLike<number>[]} compatibleEntries Library the old signal carried.
 * @param {Map<number, number>} checksums CRC-16 by page number as read from the board.
 * @param {Uint8Array} indexBytes Raw bytes from the start of index page 0; they have to cover expectedIndexBytes(compatibleEntries).
 * @returns {{storedBy: 'fast'|'compatible'|'both'|null, empty: boolean, indexOk: boolean, fastMismatches: number[], compatibleMismatches: number[]}} Verdict and details.
 */
export function judgeTransfer(fastEntries, compatibleEntries, checksums, indexBytes) {
    const index = expectedIndexBytes(compatibleEntries)
    const indexOk = index.every((value, position) => indexBytes[position] === value)
    const fastMismatches = findMismatches(expectedFastPages(fastEntries), checksums)
    const compatibleMismatches = findMismatches(expectedCompatiblePages(compatibleEntries), checksums)
    const fast = fastMismatches.length === 0
    const compatible = indexOk && compatibleMismatches.length === 0

    return {
        // Both protocols leave the same bytes when every entry ends exactly on a page boundary.
        storedBy: fast && compatible ? 'both' : fast ? 'fast' : compatible ? 'compatible' : null,
        // An entry count of zero is what an interrupted fast transfer leaves behind.
        empty: indexBytes[0] === 0,
        indexOk,
        fastMismatches,
        compatibleMismatches
    }
}

/**
 * Run avrdude, retrying because the programmer occasionally fails to enter programming mode.
 *
 * @param {string[]} operations Memory operations in avrdude's `-U` syntax.
 * @param {{avrdudeBin?: string, mcu?: string, programmer?: string, port?: string, attempts?: number}} [options={}] Programmer options.
 * @returns {Promise<void>} Resolves when avrdude succeeded.
 */
export async function runAvrdude(operations, options = {}) {
    const merged = { ...DEFAULT_PROGRAMMER_OPTIONS, attempts: 3, ...options }
    const args = buildAvrdudeArgs(merged, operations)
    let lastError = ''

    for (let attempt = 0; attempt < merged.attempts; attempt += 1) {
        const result = await new Promise((resolve) => {
            let stderr = ''
            const child = spawn(merged.avrdudeBin, args, { stdio: ['ignore', 'ignore', 'pipe'] })
            child.stderr.on('data', (chunk) => {
                stderr += chunk
            })
            child.on('error', (error) => resolve({ code: -1, stderr: error.message }))
            child.on('close', (code) => resolve({ code, stderr }))
        })

        if (result.code === 0) {
            return
        }
        lastError = result.stderr.trim().split('\n').slice(-6).join('\n')
    }

    throw new Error(`avrdude failed:\n${lastError}`)
}

/**
 * Flash a firmware image.
 *
 * @param {string} hexPath Path to an Intel HEX file.
 * @param {{writeFuses?: boolean, avrdudeBin?: string, mcu?: string, programmer?: string, port?: string}} [options={}] Programmer options; writeFuses also sets the standard fuse values.
 * @returns {Promise<void>} Resolves when the image is written.
 */
export function flashFirmware(hexPath, { writeFuses = false, ...programmer } = {}) {
    return runAvrdude([...(writeFuses ? FUSE_OPERATIONS : []), flashOperation(hexPath)], programmer)
}

/**
 * Put the board's own firmware back after a helper firmware was used, and say what state the board
 * is in when that fails. Without the hint a board that stays dark after a broken-off run is a riddle.
 *
 * @param {string} hexPath Firmware image to put back.
 * @param {(hexPath: string) => Promise<void>} flash Step that flashes an image with the standard fuses.
 * @returns {Promise<void>} Resolves when the firmware is back on the board.
 */
export async function restoreFirmware(hexPath, flash) {
    try {
        await flash(hexPath)
    } catch (error) {
        throw new Error(
            `${error.message}\n` +
                `${path.basename(hexPath)} could not be put back. The board may still hold the helper firmware instead of its own and then does not show its library. ` +
                'Connect the programmer and flash it again, for example with firmware/dist/flash.sh release, which also sets the standard fuses.',
            { cause: error }
        )
    }
}

/**
 * Ask the helper firmware for a series of answers. Leaves the helper firmware on the board.
 *
 * @param {Array<{startPage: number, request: number}>} requests Requests in the order to run them.
 * @param {{helperHex: string, flash?: boolean, settleMs?: number, avrdudeBin?: string, mcu?: string, programmer?: string, port?: string}} options Helper image and programmer options; `flash: false` skips flashing when the helper is already on the board.
 * @returns {Promise<Buffer[]>} Internal EEPROM contents after every request.
 */
export async function queryHelper(requests, { helperHex, flash = true, settleMs = 700, ...programmer }) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'blinkenstar-eecheck-'))
    const requestFile = path.join(directory, 'request.bin')
    const answerFile = path.join(directory, 'answer.bin')
    const answers = []

    try {
        /**
         * Write the request file for one request.
         *
         * @param {{startPage: number, request: number}} request Request to encode.
         * @returns {string} avrdude operation that writes it to the internal EEPROM.
         */
        const requestOperation = (request) => {
            fs.writeFileSync(requestFile, encodeRequest(request.startPage, request.request))
            return `eeprom:w:${requestFile}:r`
        }

        // Flashing erases the internal EEPROM, so the first request goes out in the same avrdude run.
        await runAvrdude([...(flash ? [flashOperation(helperHex)] : []), requestOperation(requests[0])], programmer)

        for (let index = 0; index < requests.length; index += 1) {
            // The helper needs about 0.3 s for the reads and the EEPROM writes after avrdude releases reset.
            await sleep(settleMs)
            const operations = [`eeprom:r:${answerFile}:r`]
            if (index + 1 < requests.length) {
                operations.push(requestOperation(requests[index + 1]))
            }
            await runAvrdude(operations, programmer)
            answers.push(fs.readFileSync(answerFile))
        }
    } finally {
        fs.rmSync(directory, { recursive: true, force: true })
    }

    return answers
}

/**
 * Plan the raw requests that cover consecutive bytes from a page boundary on.
 *
 * @param {number} startPage Page the bytes start at.
 * @param {number} length Number of bytes that are needed.
 * @returns {Array<{startPage: number, request: number}>} Requests for the helper firmware, in order.
 */
function planRawRequests(startPage, length) {
    // An answer holds 60 bytes from a page start, so each further request adds one page of 32 new bytes.
    const requestCount = length <= RAW_BYTES_PER_REQUEST ? 1 : 1 + Math.ceil((length - RAW_BYTES_PER_REQUEST) / PAGE_BYTES)

    return Array.from({ length: requestCount }, (_, index) => ({ startPage: (startPage + index) & 0xff, request: REQUEST_RAW }))
}

/**
 * Stitch the overlapping answers to the requests of planRawRequests() together.
 *
 * @param {Array<{startPage: number}>} requests Requests as planned.
 * @param {Uint8Array[]} answers Internal EEPROM contents after each request.
 * @returns {Uint8Array} All bytes the answers cover, from the first request's page start on.
 */
function joinRawAnswers(requests, answers) {
    const bytes = new Uint8Array(RAW_BYTES_PER_REQUEST + (requests.length - 1) * PAGE_BYTES)

    requests.forEach((request, index) => {
        bytes.set(parseRawBytes(answers[index], request.startPage), index * PAGE_BYTES)
    })

    return bytes
}

/**
 * Read consecutive bytes of the external EEPROM, starting at a page boundary.
 *
 * @param {number} startPage Page the bytes start at.
 * @param {number} length Number of bytes to read.
 * @param {{helperHex: string, flash?: boolean, settleMs?: number, avrdudeBin?: string, mcu?: string, programmer?: string, port?: string}} options Helper image and programmer options.
 * @returns {Promise<Uint8Array>} The bytes.
 */
export async function readBytes(startPage, length, options) {
    const requests = planRawRequests(startPage, length)
    const answers = await queryHelper(requests, options)

    return joinRawAnswers(requests, answers).subarray(0, length)
}

/**
 * Read the checksums of a set of pages and the start of the index from the board.
 *
 * The index is read as raw bytes because the old protocol leaves the unused part of the index pages as
 * it was, so their checksums say nothing. One request covers the entry count and 59 start pages; a
 * library with more entries needs `indexLength`, see expectedIndexBytes().
 *
 * @param {Iterable<number>} pages Pages to check.
 * @param {{helperHex: string, indexLength?: number, settleMs?: number, avrdudeBin?: string, mcu?: string, programmer?: string, port?: string}} options Helper image and programmer options; `indexLength` is the number of index bytes that are needed (default 60).
 * @returns {Promise<{checksums: Map<number, number>, indexBytes: Uint8Array}>} Page checksums and the bytes from the start of page 0, at least `indexLength` of them.
 */
export async function readBoardState(pages, { indexLength = RAW_BYTES_PER_REQUEST, ...options }) {
    const indexRequests = planRawRequests(0, indexLength)
    const requests = [...indexRequests, ...planRequests(pages).map((startPage) => ({ startPage, request: REQUEST_CHECKSUMS }))]
    const answers = await queryHelper(requests, options)
    const checksums = new Map()

    for (let index = indexRequests.length; index < requests.length; index += 1) {
        for (const [page, checksum] of parseChecksums(answers[index], requests[index].startPage)) {
            checksums.set(page, checksum)
        }
    }

    return { checksums, indexBytes: joinRawAnswers(indexRequests, answers) }
}
