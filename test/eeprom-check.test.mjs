import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { resolveRepoRoot } from '../scripts/lib/bench-io.mjs'
import {
    DEFAULT_PROGRAMMER_OPTIONS,
    FUSE_OPERATIONS,
    PAGES_PER_REQUEST,
    RAW_BYTES_PER_REQUEST,
    REQUEST_CHECKSUMS,
    REQUEST_RAW,
    RESULT_READY,
    buildAvrdudeArgs,
    encodeRequest,
    expectedCompatiblePages,
    expectedFastPages,
    expectedIndexBytes,
    findMismatches,
    flashFirmware,
    flashOperation,
    judgeTransfer,
    pagesToJudge,
    parseChecksums,
    parseRawBytes,
    planRequests,
    programmerOptionsFromEnv,
    readBoardState,
    readBytes,
    restoreFirmware,
    runAvrdude
} from '../scripts/lib/eeprom-check.mjs'
import { buildStorageImage, crc16 } from '../scripts/lib/fast-transfer.mjs'

const repoRoot = resolveRepoRoot()

/**
 * Contents of the pretended external EEPROM: every byte depends on its page and position.
 *
 * @param {number} page Page number.
 * @returns {Uint8Array} The 32 bytes of the page.
 */
function fakePage(page) {
    return Uint8Array.from({ length: 32 }, (_, index) => (page * 7 + index) & 0xff)
}

/**
 * Create a library entry filled with a recognizable value.
 *
 * @param {number} length Stored length in bytes.
 * @param {number} value Byte value.
 * @returns {Uint8Array} Entry bytes.
 */
function entry(length, value) {
    return new Uint8Array(length).fill(value)
}

/**
 * Compute the checksums a board reports for a set of pages.
 *
 * @param {Map<number, Uint8Array>} pages Page contents by page number.
 * @returns {Map<number, number>} CRC-16 by page number.
 */
function checksumsOf(pages) {
    return new Map([...pages].map(([page, data]) => [page, crc16(data)]))
}

/**
 * Install a stand-in for avrdude that behaves like a board running the helper firmware: it keeps an
 * internal EEPROM in a file, erases it when flash is written and answers the request found there after
 * every run, the way the helper does once avrdude releases reset.
 *
 * @param {import('node:test').TestContext} t Test context.
 * @returns {{bin: string, calls: () => string[][], failNext: (times: number) => void}} Path of the stand-in, its recorded argument lists and a switch that makes the next runs fail.
 */
function installFakeAvrdude(t) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'blinkenstar-fake-avrdude-'))
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }))

    const bin = path.join(directory, 'fake-avrdude.mjs')
    const source = `#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import { crc16 } from ${JSON.stringify(pathToFileURL(path.join(repoRoot, 'scripts', 'lib', 'fast-transfer.mjs')).href)}

const directory = path.dirname(process.argv[1])
const stateFile = path.join(directory, 'internal-eeprom.bin')
const failFile = path.join(directory, 'fail')
const args = process.argv.slice(2)
fs.appendFileSync(path.join(directory, 'calls.log'), JSON.stringify(args) + '\\n')

if (fs.existsSync(failFile)) {
    const left = Number(fs.readFileSync(failFile, 'utf8')) - 1
    if (left > 0) {
        fs.writeFileSync(failFile, String(left))
    } else {
        fs.rmSync(failFile)
    }
    console.error('avrdude: initialization failed, rc=-1')
    process.exit(1)
}

const page = (number) => Uint8Array.from({ length: 32 }, (_, index) => (number * 7 + index) & 0xff)
let eeprom = fs.existsSync(stateFile) ? fs.readFileSync(stateFile) : Buffer.alloc(64, 0xff)

for (const operation of args.filter((_, index) => args[index - 1] === '-U')) {
    const [memory, direction, file] = operation.split(':')
    if (memory === 'flash' && direction === 'w') {
        // A chip erase comes with every flash write and clears the internal EEPROM too.
        eeprom = Buffer.alloc(64, 0xff)
    } else if (memory === 'eeprom' && direction === 'r') {
        fs.writeFileSync(file, eeprom)
    } else if (memory === 'eeprom' && direction === 'w') {
        fs.readFileSync(file).copy(eeprom, 0)
    }
}

// avrdude releases reset and the helper firmware answers the request.
const start = eeprom[0]
if (eeprom[1] === 0x00) {
    for (let index = 0; index < 30; index += 1) {
        eeprom.writeUInt16LE(crc16(page((start + index) & 0xff)), 2 + 2 * index)
    }
    eeprom[1] = 0xa5
} else if (eeprom[1] === 0x01) {
    Buffer.concat([page(start), page((start + 1) & 0xff)]).copy(eeprom, 2, 0, 60)
    eeprom[1] = 0xa5
}
fs.writeFileSync(stateFile, eeprom)
`
    fs.writeFileSync(bin, source, { mode: 0o755 })

    return {
        bin,
        calls: () =>
            fs.existsSync(path.join(directory, 'calls.log'))
                ? fs
                      .readFileSync(path.join(directory, 'calls.log'), 'utf8')
                      .trim()
                      .split('\n')
                      .map((line) => JSON.parse(line))
                : [],
        failNext: (times) => fs.writeFileSync(path.join(directory, 'fail'), String(times))
    }
}

/**
 * The host and the helper firmware have to agree on the request protocol.
 */
test('request protocol matches the helper firmware source', () => {
    const source = fs.readFileSync(path.join(repoRoot, 'firmware', 'bench', 'eecheck', 'src', 'main.cpp'), 'utf8')

    assert.match(source, new RegExp(`PAGES_PER_RUN = ${PAGES_PER_REQUEST};`))
    assert.match(source, new RegExp(`REQUEST_CHECKSUMS = 0x0${REQUEST_CHECKSUMS};`))
    assert.match(source, new RegExp(`REQUEST_RAW = 0x0${REQUEST_RAW};`))
    assert.match(source, new RegExp(`RESULT_READY = 0x${RESULT_READY.toString(16)};`, 'i'))
    assert.equal(RAW_BYTES_PER_REQUEST, 2 * PAGES_PER_REQUEST)
    // The helper reads the same device and page size as the firmware's storage driver.
    assert.match(source, /EEPROM_ADDRESS = 0x50;/)
    assert.match(source, /PAGE_BYTES = 32;/)
    assert.match(
        fs.readFileSync(path.join(repoRoot, 'firmware', 'bench', 'eecheck', 'platformio.ini'), 'utf8'),
        /lib_extra_dirs = \.\.\/\.\.\/lib/
    )
})

/**
 * The bench tools talk to the programmer the same way the flash helpers do.
 */
test('programmer settings follow the flash helpers', () => {
    assert.deepEqual(programmerOptionsFromEnv({}), { ...DEFAULT_PROGRAMMER_OPTIONS })
    assert.deepEqual(programmerOptionsFromEnv({ AVRDUDE_BIN: '/opt/avrdude', MCU: 'attiny48', PROGRAMMER: 'usbasp', PORT: 'usb:01' }), {
        avrdudeBin: '/opt/avrdude',
        mcu: 'attiny48',
        programmer: 'usbasp',
        port: 'usb:01'
    })
    assert.deepEqual(buildAvrdudeArgs({}, ['eeprom:r:out.bin:r']), [
        '-p',
        'attiny88',
        '-c',
        'atmelice_isp',
        '-P',
        'usb',
        '-V',
        '-q',
        '-q',
        '-U',
        'eeprom:r:out.bin:r'
    ])
    assert.deepEqual(buildAvrdudeArgs({ programmer: 'usbasp' }, ['a', 'b']).slice(2), [
        '-c',
        'usbasp',
        '-P',
        'usb',
        '-V',
        '-q',
        '-q',
        '-U',
        'a',
        '-U',
        'b'
    ])

    const flashScript = fs.readFileSync(path.join(repoRoot, 'firmware', 'dist', 'flash.sh'), 'utf8')
    for (const operation of FUSE_OPERATIONS) {
        assert.ok(flashScript.includes(operation), `flash.sh writes ${operation}`)
    }
})

/**
 * avrdude splits its -U argument at colons, so such a path would be misread.
 */
test('flash operation uses an absolute path and refuses colons', () => {
    assert.equal(flashOperation('firmware.hex'), `flash:w:${path.resolve('firmware.hex')}:i`)
    assert.throws(() => flashOperation('/tmp/odd:name/firmware.hex'), /colon/)
})

/**
 * One request covers thirty consecutive pages.
 */
test('requests cover all wanted pages with as few runs as possible', () => {
    assert.deepEqual(planRequests([0, 8, 9, 29]), [0])
    assert.deepEqual(planRequests([9, 8, 0, 30, 37, 38, 67, 255, 8]), [0, 30, 67, 255])
    assert.deepEqual(planRequests([]), [])
    assert.throws(() => planRequests([256]), RangeError)
    assert.throws(() => planRequests([1.5]), RangeError)
})

/**
 * A request is two bytes at the start of the internal EEPROM.
 */
test('requests are encoded as start page and request code', () => {
    assert.deepEqual([...encodeRequest(8)], [8, REQUEST_CHECKSUMS])
    assert.deepEqual([...encodeRequest(0, REQUEST_RAW)], [0, REQUEST_RAW])
    assert.throws(() => encodeRequest(256), RangeError)
    assert.throws(() => encodeRequest(-1), RangeError)
    assert.throws(() => encodeRequest(0, 2), RangeError)
})

/**
 * Answers are only accepted when the helper marked them as finished for the page that was asked for.
 */
test('answers are decoded and stale answers are refused', () => {
    const eeprom = Buffer.alloc(64, 0xff)
    eeprom[0] = 250
    eeprom[1] = RESULT_READY
    for (let index = 0; index < PAGES_PER_REQUEST; index += 1) {
        eeprom.writeUInt16LE(0x1000 + index, 2 + 2 * index)
    }

    const checksums = parseChecksums(eeprom, 250)
    assert.equal(checksums.size, PAGES_PER_REQUEST)
    assert.equal(checksums.get(250), 0x1000)
    assert.equal(checksums.get(255), 0x1005)
    // The helper's page counter wraps like the EEPROM address.
    assert.equal(checksums.get(0), 0x1006)
    assert.equal(checksums.get(23), 0x101d)

    assert.deepEqual([...parseRawBytes(eeprom, 250)], [...eeprom.subarray(2, 62)])

    assert.throws(() => parseChecksums(eeprom, 8), /no answer for page 8/)
    eeprom[1] = REQUEST_CHECKSUMS
    assert.throws(() => parseChecksums(eeprom, 250), /no answer for page 250 \(EEPROM starts with fa00\)/)
    assert.throws(() => parseRawBytes(eeprom.subarray(0, 40), 250), /too short/)
})

/**
 * The fast protocol stores whole pages with zero padding, exactly the sender's image.
 */
test('pages after a fast transfer are the storage image', () => {
    const entries = [entry(36, 0x11), entry(5, 0x22)]

    assert.deepEqual(expectedFastPages(entries), buildStorageImage(entries))
    assert.deepEqual([...expectedFastPages(entries).get(9)], [0x11, 0x11, 0x11, 0x11, ...new Array(28).fill(0)])
})

/**
 * The old receiver writes its buffer as it is, so the end of an entry's last page repeats older bytes.
 */
test('pages after a transfer with the old protocol keep stale buffer bytes', () => {
    const pages = expectedCompatiblePages([entry(36, 0x11), entry(5, 0x22), entry(64, 0x33)])

    assert.deepEqual([...pages.keys()], [8, 9, 10, 11, 12])
    assert.deepEqual([...pages.get(8)], new Array(32).fill(0x11))
    // Four new bytes, the rest still from the first page of the entry.
    assert.deepEqual([...pages.get(9)], new Array(32).fill(0x11))
    assert.deepEqual([...pages.get(10)], [0x22, 0x22, 0x22, 0x22, 0x22, ...new Array(27).fill(0x11)])
    assert.deepEqual([...pages.get(11)], new Array(32).fill(0x33))
    assert.deepEqual([...pages.get(12)], new Array(32).fill(0x33))

    // After a reset the buffer is empty, so a short first entry is padded with zeros.
    assert.deepEqual([...expectedCompatiblePages([entry(3, 0x44)]).get(8)], [0x44, 0x44, 0x44, ...new Array(29).fill(0)])
    // Without a reset it still holds the end of the previous transfer.
    assert.deepEqual(
        [...expectedCompatiblePages([entry(3, 0x44)], new Uint8Array(32).fill(0x55)).get(8)],
        [0x44, 0x44, 0x44, ...new Array(29).fill(0x55)]
    )
    assert.equal(expectedCompatiblePages([]).size, 0)
})

/**
 * Both protocols produce the same entry count and start pages.
 */
test('index bytes list the entry count and every start page', () => {
    assert.deepEqual([...expectedIndexBytes([entry(36, 1), entry(5, 2), entry(70, 3)])], [3, 0, 2, 3])
    assert.deepEqual([...expectedIndexBytes([])], [0])
    assert.deepEqual([...expectedIndexBytes([entry(32, 1), entry(33, 2)])], [2, 0, 1])
})

/**
 * Pages that were not read count as different.
 */
test('mismatches list pages with a different or missing checksum', () => {
    const expected = new Map([
        [8, fakePage(8)],
        [9, fakePage(9)],
        [10, fakePage(10)]
    ])
    const checksums = checksumsOf(expected)

    assert.deepEqual(findMismatches(expected, checksums), [])
    checksums.set(9, checksums.get(9) ^ 1)
    checksums.delete(10)
    assert.deepEqual(findMismatches(expected, checksums), [9, 10])
})

/**
 * Index page 0 belongs to the fast image; a bench run may give the two signals different libraries.
 */
test('pages to judge cover both libraries', () => {
    assert.deepEqual(pagesToJudge([entry(36, 1)]), [0, 8, 9])
    assert.deepEqual(pagesToJudge([entry(5, 1)], [entry(70, 2)]), [0, 8, 9, 10])
    assert.deepEqual(pagesToJudge([]), [0])
})

/**
 * The padding of an entry's last page tells the two protocols apart.
 */
test('verdict names the protocol that stored the library', () => {
    const entries = [entry(36, 0x11), entry(5, 0x22), entry(70, 0x33)]
    const index = Uint8Array.from([...expectedIndexBytes(entries), ...new Array(56).fill(0)])

    const fast = judgeTransfer(entries, entries, checksumsOf(expectedFastPages(entries)), index)
    assert.equal(fast.storedBy, 'fast')
    assert.equal(fast.empty, false)
    assert.deepEqual(fast.fastMismatches, [])
    assert.deepEqual(fast.compatibleMismatches, [9, 10, 13])

    // The old protocol leaves the rest of the index page alone, here with what a previous library left.
    const staleIndex = Uint8Array.from([...expectedIndexBytes(entries), ...new Array(56).fill(0x77)])
    const compatible = judgeTransfer(entries, entries, checksumsOf(expectedCompatiblePages(entries)), staleIndex)
    assert.equal(compatible.storedBy, 'compatible')
    assert.equal(compatible.indexOk, true)
    assert.deepEqual(compatible.compatibleMismatches, [])
    assert.deepEqual(compatible.fastMismatches, [0, 9, 10, 13])

    const wrongIndex = judgeTransfer(entries, entries, checksumsOf(expectedCompatiblePages(entries)), Uint8Array.from([3, 0, 2, 4]))
    assert.equal(wrongIndex.storedBy, null)
    assert.equal(wrongIndex.indexOk, false)

    const nothing = judgeTransfer(entries, entries, new Map(), new Uint8Array(60))
    assert.equal(nothing.storedBy, null)
    assert.equal(nothing.empty, true)
    assert.deepEqual(nothing.fastMismatches, [0, 8, 9, 10, 11, 12, 13])
})

/**
 * Entries that end on a page boundary look the same after either protocol.
 */
test('verdict is "both" when the protocols leave identical bytes', () => {
    const entries = [entry(32, 0x11), entry(64, 0x22)]
    const verdict = judgeTransfer(entries, entries, checksumsOf(expectedFastPages(entries)), Uint8Array.from([2, 0, 1, 0]))

    assert.equal(verdict.storedBy, 'both')
})

/**
 * With different libraries in the two signals the verdict shows which signal the firmware acted on.
 */
test('verdict follows the library that was stored when the signals differ', () => {
    const fastEntries = [entry(100, 0x11)]
    const compatibleEntries = [entry(36, 0x22), entry(5, 0x33)]

    const storedFast = judgeTransfer(
        fastEntries,
        compatibleEntries,
        checksumsOf(expectedFastPages(fastEntries)),
        Uint8Array.from([1, 0, 0])
    )
    assert.equal(storedFast.storedBy, 'fast')

    const storedCompatible = judgeTransfer(
        fastEntries,
        compatibleEntries,
        checksumsOf(expectedCompatiblePages(compatibleEntries)),
        Uint8Array.from([2, 0, 2])
    )
    assert.equal(storedCompatible.storedBy, 'compatible')
})

/**
 * The programmer occasionally fails to enter programming mode; one retry usually fixes that.
 */
test('avrdude runs are retried and report the last error', async (t) => {
    const fake = installFakeAvrdude(t)

    fake.failNext(2)
    await runAvrdude(['eeprom:r:/dev/null:r'], { avrdudeBin: fake.bin })
    assert.equal(fake.calls().length, 3)

    fake.failNext(3)
    await assert.rejects(
        () => runAvrdude(['eeprom:r:/dev/null:r'], { avrdudeBin: fake.bin }),
        /avrdude failed:\navrdude: initialization failed/
    )
    assert.equal(fake.calls().length, 6)

    await assert.rejects(
        () => runAvrdude(['eeprom:r:/dev/null:r'], { avrdudeBin: path.join(os.tmpdir(), 'no-such-avrdude-binary'), attempts: 1 }),
        /avrdude failed/
    )
})

/**
 * The fuses are only written on request, before the image.
 */
test('flashing can restore the standard fuses', async (t) => {
    const fake = installFakeAvrdude(t)
    const hex = path.join(path.dirname(fake.bin), 'firmware.hex')

    await flashFirmware(hex, { avrdudeBin: fake.bin, programmer: 'usbasp' })
    await flashFirmware(hex, { avrdudeBin: fake.bin, writeFuses: true })

    const [plain, withFuses] = fake.calls()
    assert.deepEqual(plain, ['-p', 'attiny88', '-c', 'usbasp', '-P', 'usb', '-V', '-q', '-q', '-U', `flash:w:${hex}:i`])
    assert.deepEqual(withFuses.slice(9), ['-U', 'lfuse:w:0xee:m', '-U', 'hfuse:w:0xdf:m', '-U', 'efuse:w:0xff:m', '-U', `flash:w:${hex}:i`])
})

/**
 * A failed restore leaves the helper firmware on the board; the error has to say so and how to recover.
 */
test('a failed restore says what state the board is in', async () => {
    const hex = path.join(os.tmpdir(), 'build', 'firmware.hex')
    const failure = new Error('avrdude failed:\nError: no device found')
    const flashed = []

    /**
     * Pretend to flash an image.
     *
     * @param {string} hexPath Image that would be flashed.
     */
    const flash = async (hexPath) => {
        flashed.push(hexPath)
    }

    /**
     * Fail like avrdude does when the programmer is gone.
     */
    const failingFlash = async () => {
        throw failure
    }

    await restoreFirmware(hex, flash)
    assert.deepEqual(flashed, [hex])

    await assert.rejects(() => restoreFirmware(hex, failingFlash), {
        message:
            /^avrdude failed:\nError: no device found\nfirmware\.hex could not be put back\.[\s\S]*helper firmware[\s\S]*firmware\/dist\/flash\.sh release/,
        cause: failure
    })
})

/**
 * The whole exchange with the helper firmware: flash it with the first request, then read each answer
 * and hand over the next request in the same avrdude run.
 */
test('board state is read through the helper firmware', async (t) => {
    const fake = installFakeAvrdude(t)
    const helperHex = path.join(path.dirname(fake.bin), 'eecheck.hex')

    const state = await readBoardState([8, 9, 45, 0], { helperHex, avrdudeBin: fake.bin, settleMs: 0 })

    assert.deepEqual([...state.indexBytes], [...fakePage(0), ...fakePage(1).subarray(0, 28)])
    assert.equal(state.checksums.size, 60)
    for (const page of [0, 8, 9, 29, 45, 74]) {
        assert.equal(state.checksums.get(page), crc16(fakePage(page)), `page ${page}`)
    }
    assert.equal(state.checksums.has(30), false)

    const operations = fake
        .calls()
        .map((args) => args.filter((_, index) => args[index - 1] === '-U').map((operation) => operation.split(':').slice(0, 2).join(':')))
    assert.deepEqual(operations, [['flash:w', 'eeprom:w'], ['eeprom:r', 'eeprom:w'], ['eeprom:r', 'eeprom:w'], ['eeprom:r']])
    assert.equal(fake.calls()[0][10], `flash:w:${helperHex}:i`)
})

/**
 * A library with more than 59 entries has start pages beyond the first raw answer. The old protocol's
 * index can only be compared byte by byte, so the read has to reach as far as the caller says.
 */
test('board state covers as many index bytes as were asked for', async (t) => {
    const fake = installFakeAvrdude(t)
    const helperHex = path.join(path.dirname(fake.bin), 'eecheck.hex')

    const state = await readBoardState([8], { helperHex, avrdudeBin: fake.bin, settleMs: 0, indexLength: 100 })

    // Three overlapping raw answers: 60 bytes and two more pages.
    assert.deepEqual([...state.indexBytes], [...fakePage(0), ...fakePage(1), ...fakePage(2), ...fakePage(3).subarray(0, 28)])
    assert.equal(state.checksums.get(8), crc16(fakePage(8)))
    // One run with the helper and the first request, then one per answer: three for the index, one for the checksums.
    assert.equal(fake.calls().length, 5)

    const short = await readBoardState([8], { helperHex, avrdudeBin: fake.bin, settleMs: 0, indexLength: 60 })
    assert.equal(short.indexBytes.length, 60)
})

/**
 * Raw reads return 60 bytes per request; longer stretches are stitched together page by page.
 */
test('consecutive bytes are read with overlapping raw requests', async (t) => {
    const fake = installFakeAvrdude(t)
    const helperHex = path.join(path.dirname(fake.bin), 'eecheck.hex')
    const expected = [...fakePage(3), ...fakePage(4), ...fakePage(5), ...fakePage(6)]

    assert.deepEqual([...(await readBytes(3, 100, { helperHex, avrdudeBin: fake.bin, settleMs: 0 }))], expected.slice(0, 100))
    // One run flashes the helper with the first request, then one run per answer.
    assert.equal(fake.calls().length, 4)
    assert.ok(fake.calls()[0].includes(`flash:w:${helperHex}:i`))

    // With the helper already on the board nothing is flashed again.
    assert.deepEqual([...(await readBytes(5, 32, { helperHex, avrdudeBin: fake.bin, settleMs: 0, flash: false }))], [...fakePage(5)])
    assert.equal(fake.calls().length, 6)
    assert.ok(fake.calls()[4].every((argument) => !argument.startsWith('flash:')))

    // The page number wraps at the end of the EEPROM like the helper's counter.
    assert.deepEqual(
        [...(await readBytes(255, 61, { helperHex, avrdudeBin: fake.bin, settleMs: 0, flash: false }))],
        [...fakePage(255), ...fakePage(0).subarray(0, 29)]
    )
})
