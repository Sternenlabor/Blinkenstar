import test from 'node:test'
import assert from 'node:assert/strict'

import { createRandom, simulateAdc, toEightBit } from '../scripts/lib/adc-channel.mjs'
import {
    BLOCK_BYTES,
    DATA_PAGES,
    GAP_INTERVALS,
    LEAD_IN_INTERVALS,
    LONG_SAMPLES,
    MAX_ENTRIES,
    SHORT_SAMPLES,
    SYNC_SAMPLES,
    TAIL_INTERVALS,
    buildStorageImage,
    crc16,
    createFastIntervals,
    createFastTransferPcmBuffer,
    createFastTransferSamples,
    encodeFastBlocks,
    encodeFastEntries,
    randomSessionId,
    renderIntervals
} from '../scripts/lib/fast-transfer.mjs'
import { runHostProbe } from '../scripts/lib/transfer-simulation.mjs'
import { createTransferSamples, createTransferTestPattern } from '../scripts/lib/transfer-tone.mjs'

/**
 * Feed 8-bit ADC samples to the firmware receiver and return its report.
 *
 * @param {Uint8Array} adcSamples Samples as the ADC interrupt would see them.
 * @param {number} [latency=0] Samples the main loop needs before it takes a finished block.
 * @returns {object} Parsed report of the probe.
 */
function receive(adcSamples, latency = 0) {
    return runHostProbe(adcSamples, latency)
}

/**
 * Build library entries with reproducible pseudo-random content.
 *
 * @param {number[]} lengths Payload length of each entry in bytes.
 * @param {number} [seed=1] Seed of the content generator.
 * @param {(index: number, random: () => number) => number} [fill] Returns one payload byte.
 * @returns {Uint8Array[]} Entries with a four-byte header in front of the payload.
 */
function createEntries(lengths, seed = 1, fill = (index, random) => Math.floor(random() * 256)) {
    const random = createRandom(seed)
    return lengths.map((length) => {
        const entry = new Uint8Array(4 + length)
        // Frame animation header: type 2 in the upper nibble, 12-bit payload length.
        entry[0] = 0x20 | (length >> 8)
        entry[1] = length & 0xff
        entry[2] = 0x0a
        entry[3] = 0x10
        for (let index = 0; index < length; index += 1) {
            entry[4 + index] = fill(index, random)
        }
        return entry
    })
}

/**
 * Format page contents the way the probe reports them.
 *
 * @param {Uint8Array} data Page contents.
 * @returns {string} Lower-case hex string.
 */
function hex(data) {
    return Buffer.from(data).toString('hex')
}

/**
 * Render blocks, run them through the modelled audio input and the firmware receiver.
 *
 * @param {Uint8Array[]} blocks Blocks of one pass.
 * @param {object} [options={}] Sender, channel and receiver settings.
 * @param {number} [options.passes=1] Passes over the blocks.
 * @param {number} [options.amplitude] Peak level of the sender.
 * @param {object} [options.channel] Options for simulateAdc().
 * @param {number} [options.latency] Main-loop latency of the receiver in samples.
 * @param {(samples: Float32Array) => void} [options.disturb] Modifies the rendered samples in place.
 * @returns {object} Report of the firmware receiver.
 */
function transmit(blocks, { passes = 1, amplitude, channel = {}, latency = 0, disturb } = {}) {
    const samples = renderIntervals(createFastIntervals(blocks, { passes }), amplitude)
    if (disturb) {
        disturb(samples)
    }
    return receive(toEightBit(simulateAdc(samples, channel)), latency)
}

/**
 * Assert that the receiver ended up with exactly the pages of the image, each written once.
 *
 * @param {object} report Report of the firmware receiver.
 * @param {Map<number, Uint8Array>} image Expected pages.
 */
function assertStored(report, image) {
    assert.equal(report.completed, 1)
    assert.equal(report.active, false)
    assert.deepEqual(
        Object.keys(report.pages)
            .map(Number)
            .sort((a, b) => a - b),
        [...image.keys()].sort((a, b) => a - b)
    )
    for (const [page, data] of image) {
        assert.equal(report.pages[page].data, hex(data), `page ${page}`)
        assert.equal(report.pages[page].writes, 1, `page ${page} written once`)
    }
}

/**
 * Silence a stretch of the signal, like a loose plug would.
 *
 * @param {number} firstBlock Index of the first block to hit.
 * @param {number} blockCount Number of blocks to hit.
 * @returns {(samples: Float32Array) => void} Disturbance for transmit().
 */
function dropout(firstBlock, blockCount) {
    return (samples) => {
        // Zero-payload blocks are the shortest ones, so this never reaches past the targeted blocks.
        const blockSamples = GAP_INTERVALS * SHORT_SAMPLES + SYNC_SAMPLES + BLOCK_BYTES * 8 * SHORT_SAMPLES
        const start = LEAD_IN_INTERVALS * SHORT_SAMPLES + firstBlock * blockSamples + 4 * SHORT_SAMPLES
        samples.fill(0, start, start + (blockCount - 1) * blockSamples + 40 * SHORT_SAMPLES)
    }
}

/**
 * Verify the checksum against the published CRC-16/CCITT-FALSE check value.
 */
test('fast transfer blocks use CRC-16/CCITT-FALSE', () => {
    assert.equal(crc16(Buffer.from('123456789', 'ascii')), 0x29b1)
    assert.equal(crc16([]), 0xffff)
})

/**
 * Verify that session ids stay inside the range the firmware accepts.
 */
test('session ids are never zero and fit into sixteen bits', () => {
    for (let index = 0; index < 200; index += 1) {
        const id = randomSessionId()
        assert.ok(Number.isInteger(id) && id >= 1 && id <= 0xffff)
    }
})

/**
 * Verify that entries are laid out like the firmware's storage expects them.
 */
test('storage image mirrors the EEPROM layout of the firmware', () => {
    const entries = createEntries([10, 60, 28])
    const image = buildStorageImage(entries)

    // Entry sizes including headers are 14, 64 and 32 bytes: one, two and one page.
    assert.deepEqual(
        [...image.keys()].sort((a, b) => a - b),
        [0, 8, 9, 10, 11]
    )
    const index = image.get(0)
    assert.deepEqual([...index.subarray(0, 4)], [3, 0, 1, 3])
    assert.ok(index.subarray(4).every((value) => value === 0))

    assert.deepEqual([...image.get(8).subarray(0, 14)], [...entries[0]])
    assert.ok(
        image
            .get(8)
            .subarray(14)
            .every((value) => value === 0)
    )
    assert.deepEqual([...image.get(9), ...image.get(10)], [...entries[1]])
    assert.deepEqual([...image.get(11)], [...entries[2]])
})

/**
 * Verify that more than 31 entries spill into further index pages and that those are sent.
 */
test('storage image includes every index page that holds start pages', () => {
    const image = buildStorageImage(createEntries(Array(40).fill(5)))

    assert.ok(image.has(1))
    assert.ok(!image.has(2))
    assert.equal(image.get(0)[0], 40)
    assert.equal(image.get(0)[31], 30)
    assert.equal(image.get(1)[0], 31)
    assert.equal(image.get(1)[8], 39)
})

/**
 * Verify that content the EEPROM cannot hold is rejected before anything is sent.
 */
test('storage image rejects libraries that do not fit', () => {
    assert.throws(() => buildStorageImage(createEntries(Array(MAX_ENTRIES + 1).fill(1))), /at most 254 entries/)
    assert.throws(() => buildStorageImage(createEntries(Array(DATA_PAGES / 4 + 1).fill(100))), /more than the 248 data pages/)
    assert.throws(() => buildStorageImage([new Uint8Array(4)]), /four header bytes/)
    assert.doesNotThrow(() => buildStorageImage(createEntries(Array(DATA_PAGES / 4).fill(124))))
})

/**
 * Verify header fields, checksum and the commit-last ordering of the blocks.
 */
test('blocks carry page, page count, session id and checksum, with page 0 last', () => {
    const image = buildStorageImage(createEntries([10, 60, 28]))
    const blocks = encodeFastBlocks(image, 0xbeef)

    assert.deepEqual(
        blocks.map((block) => block[0]),
        [8, 9, 10, 11, 0]
    )
    for (const block of blocks) {
        assert.equal(block.length, BLOCK_BYTES)
        assert.equal(block[1], 4)
        assert.equal(block[2], 0xef)
        assert.equal(block[3], 0xbe)
        assert.deepEqual([...block.subarray(4, 36)], [...image.get(block[0])])
        assert.equal((block[36] << 8) | block[37], crc16(block.subarray(0, 36)))
        // Running the checksum over the block including its CRC bytes leaves zero, which is what the firmware checks.
        assert.equal(crc16(block), 0)
    }

    assert.throws(() => encodeFastBlocks(image, 0), /sessionId/)
    assert.throws(() => encodeFastBlocks(image, 0x10000), /sessionId/)
    assert.throws(() => encodeFastBlocks(new Map([[8, new Uint8Array(32)]]), 1), /page 0/)
})

/**
 * Pin the block bytes for a fixed transfer. The web editor's encoder has a test for the same vector,
 * which keeps the two senders and the firmware on one format.
 */
test('blocks of the reference transfer match the vector shared with the web editor', () => {
    // Text "TEST ABC", speed 14, no delay, direction 0, no repeat; session id 0x1234.
    const entry = Uint8Array.from([0x10, 0x08, 0xe0, 0x00, ...Buffer.from('TEST ABC', 'ascii')])
    const blocks = encodeFastBlocks(buildStorageImage([entry]), 0x1234)

    assert.deepEqual(
        blocks.map((block) => hex(block)),
        [
            '080134121008e0005445535420414243000000000000000000000000000000000000000005ad',
            '0001341201000000000000000000000000000000000000000000000000000000000000004d4a'
        ]
    )
})

/**
 * Verify the interval sequence: lead-in, per block a gap, the sync interval and the bits, then the tail.
 */
test('interval sequence frames every block with filler and a sync interval', () => {
    const blocks = encodeFastBlocks(buildStorageImage(createEntries([10])), 0x0102)
    const intervals = createFastIntervals(blocks, { passes: 2 })
    const perBlock = GAP_INTERVALS + 1 + BLOCK_BYTES * 8

    assert.equal(intervals.length, LEAD_IN_INTERVALS + 2 * blocks.length * perBlock + TAIL_INTERVALS)
    assert.ok(intervals.slice(0, LEAD_IN_INTERVALS + GAP_INTERVALS).every((length) => length === SHORT_SAMPLES))
    assert.equal(intervals[LEAD_IN_INTERVALS + GAP_INTERVALS], SYNC_SAMPLES)

    // First byte of the first block is page 8 = 0b00001000, least significant bit first.
    const firstBits = intervals.slice(LEAD_IN_INTERVALS + GAP_INTERVALS + 1, LEAD_IN_INTERVALS + GAP_INTERVALS + 9)
    assert.deepEqual(firstBits, [
        SHORT_SAMPLES,
        SHORT_SAMPLES,
        SHORT_SAMPLES,
        LONG_SAMPLES,
        SHORT_SAMPLES,
        SHORT_SAMPLES,
        SHORT_SAMPLES,
        SHORT_SAMPLES
    ])

    // The second pass repeats the first one exactly.
    const passLength = blocks.length * perBlock
    assert.deepEqual(
        intervals.slice(LEAD_IN_INTERVALS, LEAD_IN_INTERVALS + passLength),
        intervals.slice(LEAD_IN_INTERVALS + passLength, LEAD_IN_INTERVALS + 2 * passLength)
    )
    assert.equal(intervals.filter((length) => length === SYNC_SAMPLES).length, 2 * blocks.length)
    assert.throws(() => createFastIntervals(blocks, { passes: 0 }), /passes/)
})

/**
 * Verify that the waveform changes its level exactly at the interval boundaries and respects the level limit.
 */
test('waveform toggles between two levels at the interval boundaries', () => {
    const samples = renderIntervals([3, 2, 4], 0.5)

    assert.deepEqual([...samples], [0.5, 0.5, 0.5, -0.5, -0.5, 0.5, 0.5, 0.5, 0.5])
    assert.throws(() => renderIntervals([3], 0), /amplitude/)
    assert.throws(() => renderIntervals([3], 1.5), /amplitude/)

    const pattern = createTransferTestPattern({ token: 'ABC123' })
    const pcm = createFastTransferPcmBuffer([pattern], { sessionId: 7 })
    const floats = createFastTransferSamples([pattern], { sessionId: 7 })
    assert.equal(pcm.length, floats.length * 2)
    for (let offset = 0; offset < pcm.length; offset += 2) {
        assert.equal(Math.abs(pcm.readInt16LE(offset)), 26214)
    }
})

/**
 * Verify that bench text patterns are stored with the same bytes the slow protocol transfers.
 */
test('bench patterns become library entries with header, metadata and text', () => {
    const pattern = createTransferTestPattern({ token: 'ABC123' })
    const [entry] = encodeFastEntries([pattern])

    assert.equal(entry[0] >> 4, 1)
    assert.equal(((entry[0] & 0x0f) << 8) | entry[1], pattern.text.length)
    assert.equal(Buffer.from(entry.subarray(4)).toString('ascii'), pattern.text)
})

/**
 * Run a transfer through the firmware receiver over a clean channel.
 */
test('firmware receiver stores a transfer page by page and commits it with page 0', () => {
    const image = buildStorageImage(createEntries([10, 60, 28, 300]))
    const report = transmit(encodeFastBlocks(image, 0x1234))

    assertStored(report, image)
    assert.equal(report.crcErrors, 0)
    assert.equal(report.started, 1)
    // The entry count on the EEPROM was cleared once at the start of the session.
    assert.equal(report.syncs, 1)
})

/**
 * Sweep the tolerances the receiver has to cope with: oscillator error, level, polarity, bandwidth and late samples.
 */
test('firmware receiver tolerates oscillator error, level, polarity, low-pass and late samples', () => {
    // Runs of 0xff and 0x00 produce the longest stretches of equal intervals, random bytes everything else.
    const entries = createEntries([200, 200, 90], 5, (index, random) =>
        index < 60 ? 0xff : index < 120 ? 0x00 : Math.floor(random() * 256)
    )
    const image = buildStorageImage(entries)
    const blocks = encodeFastBlocks(image, 0x7777)
    const channels = [
        { clockError: -0.1 },
        { clockError: -0.05 },
        { clockError: 0.05 },
        { clockError: 0.1 },
        // Weakest and strongest level: 26 counts peak to peak, and far into the clamp diodes.
        { gain: 16 },
        { gain: 40, noise: 2 },
        { gain: 1500 },
        { invert: true },
        { sinc: false },
        { sourceResistance: 100 },
        { sourceResistance: 220 },
        { displayNoise: 8, gain: 60 },
        { dropEvery: 13 },
        { clockError: 0.1, dropEvery: 50, sourceResistance: 100 },
        { clockError: -0.1, dropEvery: 50, sourceResistance: 100 }
    ]

    for (const channel of channels) {
        const report = transmit(blocks, { channel: { seed: 11, ...channel } })
        assert.equal(report.crcErrors, 0, JSON.stringify(channel))
        assertStored(report, image)
    }
})

/**
 * A block that is lost in the first pass has to come from the second one, and nothing is committed before.
 */
test('firmware receiver completes a transfer from the second pass after a dropout', () => {
    const image = buildStorageImage(createEntries([300], 3, () => 0))
    const blocks = encodeFastBlocks(image, 0x2222)

    const onePass = transmit(blocks, { passes: 1, disturb: dropout(3, 2) })
    assert.equal(onePass.completed, 0)
    assert.equal(onePass.active, true)
    assert.equal(onePass.stored, blocks.length - 3)
    // Page 0 still says "empty library": the old index must not point into half-written pages.
    assert.equal(onePass.pages[0].writes, 0)
    assert.equal(onePass.pages[0].data.slice(0, 2), '00')

    const twoPasses = transmit(blocks, { passes: 2, disturb: dropout(3, 2) })
    assertStored(twoPasses, image)
})

/**
 * Later passes of a finished transfer must not write to the EEPROM again.
 */
test('firmware receiver ignores repeated passes of a finished transfer', () => {
    const image = buildStorageImage(createEntries([100, 40]))
    const blocks = encodeFastBlocks(image, 0x3333)
    const report = transmit(blocks, { passes: 3 })

    assertStored(report, image)
    assert.equal(report.ignored, 2 * blocks.length)
    assert.equal(report.syncs, 1)
})

/**
 * A new session id restarts the receiver even if the previous transfer never finished.
 */
test('firmware receiver restarts on a new session id', () => {
    const first = encodeFastBlocks(buildStorageImage(createEntries([300], 1)), 0x4444)
    const secondImage = buildStorageImage(createEntries([50, 20], 2))
    const second = encodeFastBlocks(secondImage, 0x5555)

    // Send the first session without its commit block, then the second session completely.
    const samples = renderIntervals(createFastIntervals([...first.slice(0, -1), ...second], { passes: 1 }))
    const report = receive(toEightBit(simulateAdc(samples)))

    assert.equal(report.started, 2)
    assert.equal(report.syncs, 2)
    assert.equal(report.completed, 1)
    for (const [page, data] of secondImage) {
        assert.equal(report.pages[page].data, hex(data), `page ${page}`)
    }
})

/**
 * The main loop may be busy for a while before it collects a block; the filler in front of the next block covers that.
 */
test('firmware receiver survives a main loop that collects blocks late', () => {
    const image = buildStorageImage(createEntries([400], 9))
    const blocks = encodeFastBlocks(image, 0x6666)

    // 60 samples are 3 ms, the filler lasts 3.25 ms.
    assertStored(transmit(blocks, { latency: 60 }), image)

    // A main loop that is far too slow loses blocks but never stores anything wrong.
    const slow = transmit(blocks, { passes: 2, latency: 400 })
    assert.equal(slow.crcErrors, 0)
    for (const [page, entry] of Object.entries(slow.pages)) {
        if (entry.writes > 0) {
            assert.equal(entry.data, hex(image.get(Number(page))), `page ${page}`)
        }
    }
})

/**
 * Neither the slow protocol's signal nor noise may look like a fast transfer.
 */
test('firmware receiver finds no blocks in the slow protocol signal or in noise', () => {
    const slowSignal = createTransferSamples([createTransferTestPattern({ token: 'ABC123' })])
    const slowReport = receive(toEightBit(simulateAdc(slowSignal)))
    assert.equal(slowReport.started, 0)
    assert.equal(slowReport.blocks - slowReport.crcErrors, 0)

    const random = createRandom(42)
    const noise = Uint8Array.from({ length: 200000 }, () => 100 + Math.floor(random() * 60))
    const noiseReport = receive(noise)
    assert.equal(noiseReport.started, 0)
    assert.equal(noiseReport.blocks - noiseReport.crcErrors, 0)
})
