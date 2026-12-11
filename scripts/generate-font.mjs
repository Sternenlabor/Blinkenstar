#!/usr/bin/env node

import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

import { FONT_JSON_PATH, loadFont, renderFontHeader } from './lib/charset.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const HEADER_PATH = path.join(__dirname, '..', 'firmware', 'lib', 'Display', 'font.h')

const USAGE = `Usage: npm run font:generate [-- --check]

Writes firmware/lib/Display/font.h from firmware/lib/Display/font.json, the table of all
characters the Blinkenstar can show. Change a glyph or add a character in the JSON file,
run this, rebuild the firmware and copy the JSON file to the web editor (src/font.json).

  --check   write nothing; exit with status 1 when the header is out of date
  --help    show this text`

/**
 * Generate the font header, or check that the checked-in one is current.
 *
 * @param {string[]} argv Command line arguments without the node and script names.
 * @returns {number} Process exit status.
 */
function main(argv) {
    if (argv.includes('--help')) {
        console.log(USAGE)
        return 0
    }

    const font = loadFont(FONT_JSON_PATH)
    const header = renderFontHeader(font)
    const bytes = font.glyphs.reduce((sum, glyph) => sum + 1 + glyph.columns.length, 0)

    if (argv.includes('--check')) {
        const current = fs.existsSync(HEADER_PATH) ? fs.readFileSync(HEADER_PATH, 'utf8') : ''
        if (current !== header) {
            console.error('firmware/lib/Display/font.h does not match font.json; run `npm run font:generate`.')
            return 1
        }
        console.log(`font.h is current: ${font.glyphs.length} glyphs, ${bytes} bytes of flash.`)
        return 0
    }

    fs.writeFileSync(HEADER_PATH, header)
    console.log(`Wrote firmware/lib/Display/font.h: ${font.glyphs.length} glyphs, ${bytes} bytes of flash.`)
    return 0
}

process.exitCode = main(process.argv.slice(2))
