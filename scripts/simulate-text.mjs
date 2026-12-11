#!/usr/bin/env node
import path from 'node:path'

import { parseOptions, resolveRepoRoot } from './lib/bench-io.mjs'
import { decodeText, drawColumns, encodeText, loadFont, toFontCharacters } from './lib/charset.mjs'
import { compareTextDisplay } from './lib/display-simulation.mjs'
import { loadFirmware, readVersion } from './lib/power-simulation.mjs'

const USAGE = `Usage: npm run font:simulate -- [options] [text]

Runs a firmware image in the model of the board with a text in its EEPROM and compares every picture on
the LED matrix with the glyphs of firmware/lib/Display/font.json. No hardware involved.
Without a text it takes every character the font has.

  --firmware <hex>   image to run (default firmware/.pio/build/release/firmware.hex)
  --reverse          let the text move from left to right
  --help             show this text`

const OPTION_SCHEMA = { firmware: 'string', reverse: 'boolean' }

/**
 * Draw one picture of the matrix for the terminal.
 *
 * @param {string|undefined} picture Eight column bytes as hex; undefined for a picture the board never showed.
 * @returns {string} Eight lines, the top row first.
 */
function draw(picture) {
    return picture === undefined ? '(no further picture)' : drawColumns([...Buffer.from(picture, 'hex')], { on: '█', off: '·' })
}

/**
 * Run the comparison the command line asks for and set the exit code.
 */
function main() {
    if (process.argv.includes('--help')) {
        console.log(USAGE)
        return
    }

    const { options, positional } = parseOptions(process.argv.slice(2), OPTION_SCHEMA)
    const font = loadFont()
    const typed = positional.length > 0 ? positional.join(' ') : font.glyphs.map((glyph) => glyph.char ?? '').join('')
    const text = toFontCharacters(typed, font)
    if (text !== typed.normalize('NFC')) {
        console.log(`The font lacks some of these characters; taking ${JSON.stringify(text)}.`)
    }
    const bytes = encodeText(text, font)
    if (bytes.length === 0) {
        throw new RangeError('the text has no character of the font')
    }

    const firmwareHex = path.resolve(
        options.firmware ?? path.join(resolveRepoRoot(), 'firmware', '.pio', 'build', 'release', 'firmware.hex')
    )
    const flash = loadFirmware(firmwareHex)
    const { ok, expected, shown, firstDifference } = compareTextDisplay(flash, bytes, { reverse: Boolean(options.reverse), font })

    console.log(`${path.basename(firmwareHex)} (firmware ${readVersion(flash)?.version ?? 'without a version text'})`)
    console.log(
        `${JSON.stringify(decodeText(bytes, font))}: ${bytes.length} bytes, ${expected.length} pictures until the text is around once`
    )
    if (ok) {
        console.log('Every picture on the matrix is the one the font table defines.')
    } else {
        console.log(
            `Picture ${firstDifference + 1} differs.\n\nThe font table:\n${draw(expected[firstDifference])}\n\nThe image:\n${draw(shown[firstDifference])}`
        )
    }
    process.exitCode = ok ? 0 : 1
}

try {
    main()
} catch (error) {
    console.error(`${error.message}\n\n${USAGE}`)
    process.exitCode = 1
}
