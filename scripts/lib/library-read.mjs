import { judgeTransfer, pagesToJudge, readBoardState, readBytes } from './eeprom-check.mjs'
import { decodeText, loadFont } from './charset.mjs'
import { ENTRY_HEADER_BYTES, INDEX_PAGES, MAX_ENTRIES, PAGE_BYTES } from './fast-transfer.mjs'

/*
 * Lists what a board has stored: the index and the beginning of every entry, read through the helper
 * firmware in firmware/bench/eecheck. This is how the bench looks at the result of a transfer that was
 * not played by the bench itself, for example one from the web editor in a browser.
 */

/** Bytes of an entry that are read to list it: its first page. */
export const ENTRY_HEAD_BYTES = PAGE_BYTES

const TYPE_NAMES = { 1: 'text', 2: 'animation' }

/** The font turns stored text bytes back into characters, see charset.mjs. */
const FONT = loadFont()

/**
 * Decode the index at the start of the EEPROM.
 *
 * @param {Uint8Array} indexBytes Bytes from the start of page 0; at least the entry count.
 * @returns {{count: number, valid: boolean, startPages: number[], missing: number}} Entry count, whether it can be a real one, the data page of every entry that is covered by the bytes and how many start pages are still missing.
 */
export function parseIndex(indexBytes) {
    const count = indexBytes[0]
    // An erased EEPROM reads 0xff, which is no possible entry count.
    const valid = count <= MAX_ENTRIES
    const wanted = valid ? count : 0
    const available = Math.min(wanted, indexBytes.length - 1)

    return {
        count,
        valid,
        // Start pages are stored relative to the first data page.
        startPages: Array.from({ length: available }, (_, index) => INDEX_PAGES + indexBytes[1 + index]),
        missing: wanted - available
    }
}

/**
 * Decode the beginning of a stored entry.
 *
 * @param {Uint8Array} bytes Bytes from the start of the entry, at least the four header bytes.
 * @returns {{type: string, payloadLength: number, settings: Record<string, number>, payload: Uint8Array, complete: boolean, stored: Uint8Array}} Entry type, payload length, playback settings, the part of the payload that the bytes cover and the entry's stored bytes as far as they are covered.
 */
export function parseEntry(bytes) {
    const typeCode = bytes[0] >> 4
    const payloadLength = ((bytes[0] & 0x0f) << 8) | bytes[1]
    const type = TYPE_NAMES[typeCode] ?? `unknown type ${typeCode}`
    const payload = bytes.subarray(ENTRY_HEADER_BYTES, ENTRY_HEADER_BYTES + payloadLength)
    // The two metadata bytes are packed differently for texts and animations, see encodeAnimation() in the web editor.
    const settings =
        typeCode === 1
            ? { speed: bytes[2] >> 4, delay: (bytes[2] & 0x0f) / 2, direction: bytes[3] >> 4, repeat: bytes[3] & 0x0f }
            : typeCode === 2
              ? { speed: bytes[2], delay: bytes[3] >> 4, repeat: bytes[3] & 0x0f }
              : { byte2: bytes[2], byte3: bytes[3] }

    return {
        type,
        payloadLength,
        settings,
        payload,
        complete: payload.length === payloadLength,
        stored: bytes.subarray(0, ENTRY_HEADER_BYTES + payloadLength)
    }
}

/**
 * Describe an entry in one line.
 *
 * @param {number} position Position in the library, starting at 1.
 * @param {number} startPage EEPROM page the entry starts at.
 * @param {ReturnType<typeof parseEntry>} entry Decoded entry.
 * @returns {string} Line for the listing.
 */
export function describeEntry(position, startPage, entry) {
    const settings = Object.entries(entry.settings)
        .map(([name, value]) => `${name} ${value}`)
        .join(', ')
    const more = entry.complete ? '' : '...'
    const content =
        entry.type === 'text'
            ? // Text is stored as positions in the firmware's font; a byte without a character shows as U+FFFD.
              `"${decodeText(entry.payload, FONT)}${more}"`
            : `${Math.floor(entry.payloadLength / 8)} frames, starts ${Buffer.from(entry.payload.subarray(0, 16)).toString('hex')}${entry.payload.length > 16 || !entry.complete ? '...' : ''}`

    return `${String(position).padStart(3)}  page ${String(startPage).padStart(3)}  ${entry.type.padEnd(9)}  ${String(entry.payloadLength).padStart(4)} bytes  ${settings}  ${content}`
}

/**
 * Read the library a board holds.
 *
 * @param {{helperHex: string, full?: boolean, read?: typeof readBytes, settleMs?: number, avrdudeBin?: string, mcu?: string, programmer?: string, port?: string}} options Helper image and programmer options; `full` reads every entry completely instead of its first page, `read` replaces the board in tests.
 * @returns {Promise<{count: number, valid: boolean, entries: Array<{startPage: number, entry: ReturnType<typeof parseEntry>}>}>} Entry count and the decoded entries.
 */
export async function readLibrary({ full = false, read = readBytes, ...options }) {
    // The first read also puts the helper firmware on the board; the later ones find it there.
    let index = parseIndex(await read(0, PAGE_BYTES, options))

    if (index.missing > 0) {
        index = parseIndex(await read(0, 1 + index.count, { ...options, flash: false }))
    }

    const entries = []
    for (const startPage of index.startPages) {
        let bytes = await read(startPage, ENTRY_HEAD_BYTES, { ...options, flash: false })
        const length = ENTRY_HEADER_BYTES + parseEntry(bytes).payloadLength

        if (full && length > bytes.length) {
            bytes = await read(startPage, length, { ...options, flash: false })
        }
        entries.push({ startPage, entry: parseEntry(bytes) })
    }

    return { count: index.count, valid: index.valid, entries }
}

/**
 * Find out which protocol stored a library that was read completely.
 *
 * The two protocols pad the last page of an entry differently (see expectedCompatiblePages() in
 * eeprom-check.mjs). With the entries known, both results can be computed and compared with the board.
 * The comparison assumes the board was reset before the transfer, as it is after switching it on.
 *
 * @param {{entries: Array<{entry: ReturnType<typeof parseEntry>}>}} library Result of readLibrary() with `full`.
 * @param {{helperHex: string, readState?: typeof readBoardState, settleMs?: number, avrdudeBin?: string, mcu?: string, programmer?: string, port?: string}} options Helper image and programmer options; `readState` replaces the board in tests.
 * @returns {Promise<'fast'|'compatible'|'both'|null>} Protocol that left these bytes, 'both' when they cannot be told apart, null when the pages match neither.
 */
export async function identifyProtocol(library, { readState = readBoardState, ...options }) {
    if (library.entries.some(({ entry }) => !entry.complete)) {
        throw new RangeError('the library has to be read completely to identify the protocol')
    }

    const stored = library.entries.map(({ entry }) => entry.stored)
    // One start page per entry has to be compared, however many entries there are.
    const state = await readState(pagesToJudge(stored), { ...options, flash: false, indexLength: 1 + stored.length })
    return judgeTransfer(stored, stored, state.checksums, state.indexBytes).storedBy
}
