#!/usr/bin/env node

import process from 'node:process'

import { decodeText, drawColumns, encodeText, loadFont, textColumns, toFallbackText, toFontCharacters } from './lib/charset.mjs'

const USAGE = `Usage: npm run font:preview -- [options] [text]

Draws a text the way the Blinkenstar scrolls it, with the glyphs of firmware/lib/Display/font.json.
Without a text it draws every character the font has.

  --special    draw only the characters outside ASCII
  --fallback   draw what firmware before 1.3 shows instead (Gruesse for Grüße)
  --width <n>  columns per line (default 96)
  --help       show this text`

/**
 * Split the command line into options and the text.
 *
 * @param {string[]} argv Command line arguments without the node and script names.
 * @returns {{ help: boolean, special: boolean, fallback: boolean, width: number, text: string | null }} Parsed arguments.
 */
function parseArguments(argv) {
    const options = { help: false, special: false, fallback: false, width: 96, text: null }
    const words = []
    for (let index = 0; index < argv.length; index += 1) {
        const argument = argv[index]
        if (argument === '--help') {
            options.help = true
        } else if (argument === '--special') {
            options.special = true
        } else if (argument === '--fallback') {
            options.fallback = true
        } else if (argument === '--width') {
            index += 1
            options.width = Number(argv[index])
            if (!Number.isInteger(options.width) || options.width < 8) {
                throw new Error('--width needs a whole number of at least 8')
            }
        } else if (argument.startsWith('--')) {
            throw new Error(`unknown option ${argument}`)
        } else {
            words.push(argument)
        }
    }
    if (words.length > 0) {
        options.text = words.join(' ')
    }
    return options
}

/**
 * Draw a text in lines of a fixed number of columns.
 *
 * @param {string[]} argv Command line arguments without the node and script names.
 * @returns {number} Process exit status.
 */
function main(argv) {
    let options
    try {
        options = parseArguments(argv)
    } catch (error) {
        console.error(`${error.message}\n\n${USAGE}`)
        return 1
    }
    if (options.help) {
        console.log(USAGE)
        return 0
    }

    const font = loadFont()
    let text = options.text
    if (text === null) {
        const typable = font.glyphs.filter((glyph) => glyph.char !== null && (!options.special || glyph.char.charCodeAt(0) >= 0x80))
        text = typable.map((glyph) => glyph.char).join('')
    }

    const shown = toFontCharacters(text, font)
    if (shown !== text.normalize('NFC')) {
        console.log(`The font lacks some of these characters; drawing ${JSON.stringify(shown)}.`)
    }
    const bytes = encodeText(options.fallback ? toFallbackText(shown, font) : shown, font)
    console.log(`${JSON.stringify(decodeText(bytes, font))}: ${bytes.length} bytes on the board\n`)

    const columns = textColumns(bytes, font)
    for (let start = 0; start < columns.length; start += options.width) {
        console.log(`${drawColumns(columns.slice(start, start + options.width), { on: '█', off: '·' })}\n`)
    }
    return 0
}

process.exitCode = main(process.argv.slice(2))
