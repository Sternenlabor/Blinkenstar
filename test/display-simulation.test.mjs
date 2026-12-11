import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

import { resolveRepoRoot } from '../scripts/lib/bench-io.mjs'
import { encodeText, loadFont } from '../scripts/lib/charset.mjs'
import {
    FASTEST_SPEED,
    MATRIX_COLUMNS,
    compareTextDisplay,
    createTextImage,
    scrollPictures,
    showStoredText
} from '../scripts/lib/display-simulation.mjs'
import { INDEX_PAGES, PAGE_BYTES } from '../scripts/lib/fast-transfer.mjs'
import { EEPROM_BYTES } from '../scripts/lib/firmware-sim.mjs'
import { loadFirmware } from '../scripts/lib/power-simulation.mjs'

/*
 * What the released firmware puts on the LED matrix for every byte a text can have, checked in the model
 * of the board against the font table. Firmware 1.1 runs through the same check to show that it notices
 * an image without the special characters.
 */

const repoRoot = resolveRepoRoot()
const font = loadFont()
const releaseEn = loadFirmware(path.join(repoRoot, 'firmware', 'dist', 'release', 'firmware_en.hex'))
const releaseDe = loadFirmware(path.join(repoRoot, 'firmware', 'dist', 'release', 'firmware_de.hex'))
const firmware11 = loadFirmware(path.join(repoRoot, 'firmware', 'bench', 'reference', 'firmware_v1.1_en.hex'))

// Every byte that has a character: 1 to 135.
const allCharacters = font.glyphs.slice(1).map((glyph) => glyph.code)
const ascii = allCharacters.filter((code) => code >= 32 && code <= 126)
const special = allCharacters.filter((code) => code < 32 || code > 126)

/**
 * Describe a failed comparison for the assertion message.
 *
 * @param {{expected: string[], shown: string[], firstDifference: number}} comparison Result of compareTextDisplay().
 * @returns {string} Position and both pictures as hex.
 */
function describe(comparison) {
    const { expected, shown, firstDifference } = comparison
    return `picture ${firstDifference + 1} of ${expected.length}: table ${expected[firstDifference]}, image ${shown[firstDifference]}`
}

/**
 * The stored text is one entry on the first data page, with the bytes as given.
 */
test('text image holds one entry with the given bytes, speed and direction', () => {
    const bytes = [0x41, 0x07, 0x87, 0xff]
    const image = createTextImage(bytes)
    const entry = image.subarray(INDEX_PAGES * PAGE_BYTES, INDEX_PAGES * PAGE_BYTES + 8)

    assert.equal(image.length, EEPROM_BYTES)
    assert.deepEqual([image[0], image[1]], [1, 0])
    // Type 1 (text) and the length, then the speed in the upper half of the first metadata byte.
    assert.deepEqual([...entry.subarray(0, 2)], [0x10, bytes.length])
    assert.equal(entry[2] >> 4, FASTEST_SPEED)
    assert.deepEqual([...entry.subarray(4)], bytes)
    // The rest of the EEPROM stays erased.
    assert.ok(image.subarray((INDEX_PAGES + 1) * PAGE_BYTES).every((value) => value === 0xff))

    const reverse = createTextImage(bytes, { speed: 3, reverse: true })
    const reverseEntry = reverse.subarray(INDEX_PAGES * PAGE_BYTES, INDEX_PAGES * PAGE_BYTES + 4)
    assert.equal(reverseEntry[2] >> 4, 3)
    assert.notDeepEqual([...reverseEntry.subarray(2)], [...entry.subarray(2, 4)])

    assert.throws(() => createTextImage([]), /at least one byte/)
})

/**
 * The expected pictures follow the scrolling of the firmware: dark matrix, an empty column, the glyph.
 */
test('expected pictures move a text in from the right, one column per step', () => {
    // "A" is 3F 48 48 48 3F in the table.
    const pictures = scrollPictures(encodeText('A', font), font)

    assert.deepEqual(pictures.slice(0, 4), ['0000000000000000', '000000000000003f', '0000000000003f48', '00000000003f4848'])
    // The empty column in front of the glyph does not change the dark matrix and is no picture of its own.
    assert.equal(pictures.filter((picture) => picture === '0000000000000000').length, 1)
    // Six columns per round and the eight of the matrix: after 14 steps the text is around once.
    assert.equal(pictures.length, 6 + MATRIX_COLUMNS)
    assert.equal(pictures.at(-1), '003f4848483f003f')
    assert.ok(pictures.every((picture) => picture.length === MATRIX_COLUMNS * 2))

    assert.deepEqual(scrollPictures(encodeText('A', font), font, { count: 2 }), ['0000000000000000', '000000000000003f'])
})

/**
 * The other direction mirrors everything: last character and last column first, from the left edge.
 */
test('expected pictures of the reverse direction come in from the left, last column first', () => {
    // "L" is 7F 01 01 01 01, so the direction of the columns shows.
    const pictures = scrollPictures(encodeText('AL', font), font, { reverse: true })

    assert.deepEqual(pictures.slice(0, 4), ['0000000000000000', '0100000000000000', '0101000000000000', '0101010000000000'])
    // The "L" has moved on to the right and the last column of the "A" follows it.
    assert.equal(pictures[7], '3f007f0101010100')
    assert.equal(pictures[12], '003f4848483f007f')
    assert.notDeepEqual(pictures, scrollPictures(encodeText('AL', font), font))
})

/**
 * A byte without a glyph is drawn with the marker glyph at position 0, like the firmware does.
 */
test('expected pictures show the marker glyph for bytes the font does not have', () => {
    assert.deepEqual(scrollPictures([200], font), scrollPictures([0], font))
    assert.notDeepEqual(scrollPictures([200], font), scrollPictures(encodeText('%', font), font).slice(0, 1))
})

/**
 * The central check: every character of the table, in the image new boards are flashed with.
 */
test('released firmware draws every character as the font table defines it', () => {
    for (const [language, flash] of [
        ['en', releaseEn],
        ['de', releaseDe]
    ]) {
        const comparison = compareTextDisplay(flash, allCharacters, { font })

        assert.ok(comparison.ok, `${language}: ${describe(comparison)}`)
        // The whole text went through the matrix: more pictures than the font has columns.
        assert.ok(comparison.expected.length > 700)
        assert.equal(comparison.shown.length, comparison.expected.length)
    }
})

/**
 * The reverse direction reads the glyphs from their last column.
 */
test('released firmware draws the special characters in the reverse direction as well', () => {
    const comparison = compareTextDisplay(releaseEn, special, { font, reverse: true })

    assert.ok(comparison.ok, describe(comparison))
})

/**
 * Texts longer than 128 bytes are read from the EEPROM in two parts; the glyph lookup must not care.
 */
test('released firmware draws a text of special characters that is longer than one read buffer', () => {
    const bytes = Array.from({ length: 150 }, (_, index) => special[index % special.length])
    const comparison = compareTextDisplay(releaseEn, bytes, { font })

    assert.ok(comparison.ok, describe(comparison))
})

/**
 * Bytes behind the last glyph must not read past the font in flash.
 */
test('released firmware draws the marker glyph for bytes behind the font', () => {
    const comparison = compareTextDisplay(releaseEn, [0x41, font.glyphs.length, 200, 255, 0, 0x42], { font })

    assert.ok(comparison.ok, describe(comparison))
})

/**
 * The glyphs of ASCII did not change with the special characters, and the check is not blind: firmware
 * 1.1 passes it for ASCII and fails it for the special characters it has no glyphs for.
 */
test('firmware 1.1 draws ASCII like the font table and the special characters not', () => {
    const plain = compareTextDisplay(firmware11, ascii, { font })
    assert.ok(plain.ok, describe(plain))

    const umlauts = compareTextDisplay(firmware11, encodeText('Grüße', font), { font })
    assert.equal(umlauts.ok, false)
    // "G" and "r" are still right; the first difference is where the "ü" comes in.
    assert.ok(umlauts.firstDifference > 6)

    const behindAscii = compareTextDisplay(firmware11, encodeText('A€', font), { font })
    assert.equal(behindAscii.ok, false)
})

/**
 * The pictures come from the matrix of the model, not from the table.
 */
test('pictures of a stored text are read from the simulated matrix', () => {
    const shown = showStoredText(releaseEn, encodeText('Hi', font), { pictures: 12 })

    assert.ok(shown.length > 12)
    assert.equal(shown[0], '0000000000000000')
    assert.deepEqual(shown.slice(0, 12), scrollPictures(encodeText('Hi', font), font).slice(0, 12))
})

/**
 * The check is available as a repo script and reports the verdict in its exit status.
 */
test('font:simulate compares an image with the font table from the command line', () => {
    const packageJson = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'))
    assert.equal(packageJson.scripts['font:simulate'], 'node scripts/simulate-text.mjs')

    /**
     * Run the script with an image and a text.
     *
     * @param {string} image Path of the firmware image, relative to the repository.
     * @param {string[]} rest Further arguments.
     * @returns {import('node:child_process').SpawnSyncReturns<string>} Finished process.
     */
    const run = (image, ...rest) =>
        spawnSync(process.execPath, ['scripts/simulate-text.mjs', '--firmware', image, ...rest], { cwd: repoRoot, encoding: 'utf8' })

    const released = run('firmware/dist/release/firmware_en.hex', 'Grüße ♥')
    assert.equal(released.status, 0, released.stderr)
    assert.match(released.stdout, /firmware_en\.hex \(firmware 1\.3\)/)
    assert.match(released.stdout, /"Grüße ♥": 7 bytes/)
    assert.match(released.stdout, /Every picture on the matrix is the one the font table defines\./)

    const older = run('firmware/bench/reference/firmware_v1.1_en.hex', '--reverse', 'Grüße ♥')
    assert.equal(older.status, 1)
    assert.match(older.stdout, /\(firmware 1\.1\)/)
    assert.match(older.stdout, /Picture \d+ differs\./)

    const missing = run('firmware/dist/release/missing.hex', 'A')
    assert.equal(missing.status, 1)
    assert.match(missing.stderr, /Missing firmware image/)
})
