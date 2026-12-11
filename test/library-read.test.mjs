import test from 'node:test'
import assert from 'node:assert/strict'

import { expectedCompatiblePages, expectedFastPages, expectedIndexBytes } from '../scripts/lib/eeprom-check.mjs'
import { PAGE_BYTES, buildStorageImage, crc16, encodeFastEntries } from '../scripts/lib/fast-transfer.mjs'
import { ENTRY_HEAD_BYTES, describeEntry, identifyProtocol, parseEntry, parseIndex, readLibrary } from '../scripts/lib/library-read.mjs'
import { createTransferTestPattern } from '../scripts/lib/transfer-tone.mjs'

/**
 * Create a stand-in for the board: reads come out of a storage image and are recorded.
 *
 * @param {ArrayLike<number>[]} entries Stored bytes of every library entry.
 * @returns {{read: (startPage: number, length: number, options: object) => Promise<Uint8Array>, reads: Array<{startPage: number, length: number, flash: boolean|undefined}>}} Reader for readLibrary() and its recorded calls.
 */
function fakeBoard(entries) {
    const eeprom = new Uint8Array(256 * PAGE_BYTES)
    for (const [page, data] of buildStorageImage(entries)) {
        eeprom.set(data, page * PAGE_BYTES)
    }
    const reads = []

    return {
        reads,
        /**
         * Return bytes of the pretended EEPROM.
         *
         * @param {number} startPage Page the bytes start at.
         * @param {number} length Number of bytes.
         * @param {{flash?: boolean}} options Options readLibrary() passed on.
         * @returns {Promise<Uint8Array>} The bytes.
         */
        read: async (startPage, length, options) => {
            reads.push({ startPage, length, flash: options.flash })
            return eeprom.slice(startPage * PAGE_BYTES, startPage * PAGE_BYTES + length)
        }
    }
}

/**
 * Create an animation entry: frame header, two metadata bytes and eight bytes per frame.
 *
 * @param {number} frames Number of frames.
 * @returns {Uint8Array} Stored bytes.
 */
function animationEntry(frames) {
    const length = frames * 8
    return Uint8Array.from([0x20 | (length >> 8), length & 0xff, 0x0a, 0x13, ...Array.from({ length }, (_, index) => index & 0xff)])
}

/**
 * The index holds the entry count and one start page per entry, relative to the first data page.
 */
test('index is decoded into absolute start pages', () => {
    assert.deepEqual(parseIndex(Uint8Array.from([3, 0, 2, 3, 0, 0])), { count: 3, valid: true, startPages: [8, 10, 11], missing: 0 })
    assert.deepEqual(parseIndex(new Uint8Array(32)), { count: 0, valid: true, startPages: [], missing: 0 })
    // More entries than the bytes at hand cover.
    const partial = parseIndex(Uint8Array.from([40, ...Array.from({ length: 31 }, (_, index) => index)]))
    assert.equal(partial.startPages.length, 31)
    assert.equal(partial.missing, 9)
    // An erased EEPROM.
    assert.deepEqual(parseIndex(new Uint8Array(32).fill(0xff)), { count: 255, valid: false, startPages: [], missing: 0 })
})

/**
 * Entries start with the frame header and two metadata bytes whose layout depends on the type.
 */
test('entry heads are decoded for texts and animations', () => {
    const pattern = createTransferTestPattern({ token: 'ABC123' })
    const [stored] = encodeFastEntries([pattern])
    const text = parseEntry(stored)

    assert.equal(text.type, 'text')
    assert.equal(text.payloadLength, pattern.text.length)
    assert.deepEqual(text.settings, { speed: pattern.speed, delay: pattern.delay, direction: pattern.direction, repeat: pattern.repeat })
    assert.equal(Buffer.from(text.payload).toString('ascii'), pattern.text)
    assert.equal(text.complete, true)

    const head = parseEntry(stored.subarray(0, 8))
    assert.equal(head.payloadLength, pattern.text.length)
    assert.equal(head.payload.length, 4)
    assert.equal(head.complete, false)

    const animation = parseEntry(animationEntry(40))
    assert.equal(animation.type, 'animation')
    assert.equal(animation.payloadLength, 320)
    assert.deepEqual(animation.settings, { speed: 10, delay: 1, repeat: 3 })
    assert.equal(animation.complete, true)

    const unknown = parseEntry(Uint8Array.from([0x70, 0x02, 0xaa, 0xbb, 1, 2]))
    assert.equal(unknown.type, 'unknown type 7')
    assert.deepEqual(unknown.settings, { byte2: 0xaa, byte3: 0xbb })
})

/**
 * The listing shows one line per entry with what can be said from its first bytes.
 */
test('entries are described in one line', () => {
    // Text bytes are positions in the font: 9 is ü, 10 is ß, and 0xe4 has no glyph.
    const text = parseEntry(Uint8Array.from([0x10, 0x05, 0xe0, 0x00, 0x47, 0x72, 0x09, 0x0a, 0xe4]))
    assert.equal(describeEntry(1, 8, text), '  1  page   8  text          5 bytes  speed 14, delay 0, direction 0, repeat 0  "Grüß\uFFFD"')

    const truncated = parseEntry(Uint8Array.from([0x10, 0x40, 0xd2, 0x13, 0x41, 0x42]))
    assert.equal(
        describeEntry(12, 100, truncated),
        ' 12  page 100  text         64 bytes  speed 13, delay 1, direction 1, repeat 3  "AB..."'
    )

    const animation = parseEntry(animationEntry(3))
    assert.equal(
        describeEntry(2, 9, animation),
        '  2  page   9  animation    24 bytes  speed 10, delay 1, repeat 3  3 frames, starts 000102030405060708090a0b0c0d0e0f...'
    )
})

/**
 * A normal listing needs one read for the index and one per entry.
 */
test('library is listed from the index and the first page of every entry', async () => {
    const entries = [
        ...encodeFastEntries([createTransferTestPattern({ token: 'FIRST1' })]),
        animationEntry(40),
        ...encodeFastEntries([createTransferTestPattern({ token: 'LAST22' })])
    ]
    const board = fakeBoard(entries)

    const library = await readLibrary({ helperHex: 'eecheck.hex', read: board.read })

    assert.equal(library.count, 3)
    assert.equal(library.valid, true)
    assert.deepEqual(
        library.entries.map(({ startPage }) => startPage),
        [8, 9, 20]
    )
    assert.deepEqual(
        library.entries.map(({ entry }) => entry.type),
        ['text', 'animation', 'text']
    )
    assert.equal(Buffer.from(library.entries[0].entry.payload).toString('ascii'), 'TEST FIRST1')
    assert.equal(library.entries[1].entry.complete, false)
    assert.equal(library.entries[1].entry.payload.length, ENTRY_HEAD_BYTES - 4)
    // Only the first read flashes the helper firmware.
    assert.deepEqual(board.reads, [
        { startPage: 0, length: 32, flash: undefined },
        { startPage: 8, length: 32, flash: false },
        { startPage: 9, length: 32, flash: false },
        { startPage: 20, length: 32, flash: false }
    ])
})

/**
 * The full listing fetches the rest of entries that are longer than one page.
 */
test('full listing reads long entries completely', async () => {
    const board = fakeBoard([animationEntry(40), ...encodeFastEntries([createTransferTestPattern({ token: 'SHORT1' })])])

    const library = await readLibrary({ helperHex: 'eecheck.hex', full: true, read: board.read })

    assert.equal(library.entries[0].entry.complete, true)
    assert.deepEqual([...library.entries[0].entry.payload], [...animationEntry(40).subarray(4)])
    assert.equal(library.entries[1].entry.complete, true)
    assert.deepEqual(
        board.reads.map(({ startPage, length }) => [startPage, length]),
        [
            [0, 32],
            [8, 32],
            [8, 324],
            [19, 32]
        ]
    )
})

/**
 * An index with more than 31 entries continues behind the first page.
 */
test('long indexes are read to their end', async () => {
    const entries = Array.from({ length: 40 }, (_, index) => Uint8Array.from([0x10, 0x01, 0xd0, 0x00, 0x41 + (index % 26)]))
    const board = fakeBoard(entries)

    const library = await readLibrary({ helperHex: 'eecheck.hex', read: board.read })

    assert.equal(library.count, 40)
    assert.equal(library.entries.length, 40)
    assert.deepEqual(board.reads.slice(0, 2), [
        { startPage: 0, length: 32, flash: undefined },
        { startPage: 0, length: 41, flash: false }
    ])
    assert.equal(library.entries[39].startPage, 47)
    assert.equal(Buffer.from(library.entries[39].entry.payload).toString('ascii'), 'N')
})

/**
 * An empty or erased EEPROM is reported without reading any entry.
 */
test('empty and erased libraries need no entry reads', async () => {
    const empty = fakeBoard([])
    assert.deepEqual(await readLibrary({ helperHex: 'eecheck.hex', read: empty.read }), { count: 0, valid: true, entries: [] })
    assert.equal(empty.reads.length, 1)

    /**
     * Pretend to be a board with an erased EEPROM.
     *
     * @param {number} _startPage Page the bytes start at.
     * @param {number} length Number of bytes.
     * @returns {Promise<Uint8Array>} Erased bytes.
     */
    const erased = async (_startPage, length) => new Uint8Array(length).fill(0xff)
    assert.deepEqual(await readLibrary({ helperHex: 'eecheck.hex', read: erased }), { count: 255, valid: false, entries: [] })
})

/**
 * With every entry read completely, the padding of the pages tells which protocol stored them.
 */
test('protocol is identified from the padding of a completely read library', async () => {
    const entries = [
        ...encodeFastEntries([createTransferTestPattern({ token: 'FIRST1' })]),
        animationEntry(5),
        ...encodeFastEntries([createTransferTestPattern({ token: 'LAST22' })])
    ]
    const library = await readLibrary({ helperHex: 'eecheck.hex', full: true, read: fakeBoard(entries).read })
    const requests = []
    /**
     * Create a stand-in for the checksum read of a board that holds the given pages.
     *
     * @param {Map<number, Uint8Array>} pages Page contents by page number.
     * @returns {(wanted: number[], options: object) => Promise<{checksums: Map<number, number>, indexBytes: Uint8Array}>} Reader for identifyProtocol().
     */
    const boardWith = (pages) => async (wanted, options) => {
        requests.push({ wanted, flash: options.flash, indexLength: options.indexLength })
        return { checksums: new Map([...pages].map(([page, data]) => [page, crc16(data)])), indexBytes: expectedIndexBytes(entries) }
    }

    assert.equal(await identifyProtocol(library, { helperHex: 'eecheck.hex', readState: boardWith(expectedFastPages(entries)) }), 'fast')
    assert.equal(
        await identifyProtocol(library, { helperHex: 'eecheck.hex', readState: boardWith(expectedCompatiblePages(entries)) }),
        'compatible'
    )
    assert.equal(await identifyProtocol(library, { helperHex: 'eecheck.hex', readState: boardWith(new Map()) }), null)
    // The helper firmware is already on the board after the listing.
    // The entry count and one start page per entry are compared.
    assert.deepEqual(requests[0], { wanted: [0, 8, 9, 10, 11], flash: false, indexLength: 4 })

    const heads = await readLibrary({ helperHex: 'eecheck.hex', read: fakeBoard([animationEntry(40)]).read })
    await assert.rejects(() => identifyProtocol(heads, { helperHex: 'eecheck.hex', readState: boardWith(new Map()) }), /read completely/)
})
