import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/*
 * The character set and the font of the Blinkenstar.
 *
 * A text is stored with one byte per character. The byte is the position of the glyph in the font, so
 * the list in `firmware/lib/Display/font.json` is the character set and the font at once. The codes 32
 * to 126 are ASCII. The codes below and above them carry the special characters that firmware 1.3 added.
 * The web editor (Sternenlabor/Blinkenstar-Webedit) holds a copy of that file; `docs/character-set.md`
 * describes the format.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url))

/** Path of the font table this module reads by default. */
export const FONT_JSON_PATH = path.join(__dirname, '..', '..', 'firmware', 'lib', 'Display', 'font.json')

/** Number of rows of the matrix; a glyph column is one byte with bit 0 as the bottom row. */
export const MATRIX_ROWS = 8

/** Widest glyph the firmware scrolls correctly: its column counter is a signed byte, and a text needs gaps. */
export const MAX_GLYPH_COLUMNS = 8

/** Character shown for a byte that has no glyph. */
export const UNKNOWN_CHARACTER = '�'

/**
 * @typedef {object} Glyph
 * @property {number} code Byte that stands for the character in a stored text.
 * @property {string | null} char The character, one UTF-16 unit, or null for a glyph that cannot be typed.
 * @property {string} [name] Description for characters that are hard to tell apart in a listing.
 * @property {number[]} columns Column bytes from left to right.
 * @property {string} [fallback] ASCII text an older firmware gets instead of the character.
 */

/**
 * @typedef {object} Font
 * @property {string} description What the table is.
 * @property {Glyph[]} glyphs Glyphs in the order of their codes.
 */

/**
 * Parse the column notation of the font table.
 *
 * @param {string} text Hex bytes separated by spaces, for example `3F 48 48 48 3F`.
 * @returns {number[]} Column bytes.
 */
export function parseColumns(text) {
    if (typeof text !== 'string' || !/^[0-9A-Fa-f]{2}( [0-9A-Fa-f]{2})*$/.test(text)) {
        throw new Error(`columns must be hex bytes separated by single spaces, got ${JSON.stringify(text)}`)
    }
    return text.split(' ').map((byte) => parseInt(byte, 16))
}

/**
 * Write column bytes in the notation of the font table.
 *
 * @param {number[]} columns Column bytes.
 * @returns {string} Hex bytes separated by spaces.
 */
export function formatColumns(columns) {
    return columns.map((column) => column.toString(16).toUpperCase().padStart(2, '0')).join(' ')
}

/**
 * Check a font table and turn its column notation into bytes.
 *
 * @param {{ description?: string, glyphs: Array<{ code: number, char: string | null, name?: string, columns: string, fallback?: string }> }} raw
 * Parsed content of `font.json`.
 * @returns {Font} The font with numeric columns.
 */
export function parseFont(raw) {
    if (!raw || !Array.isArray(raw.glyphs) || raw.glyphs.length === 0) {
        throw new Error('the font table needs a list of glyphs')
    }
    if (raw.glyphs.length > 256) {
        throw new Error(`a text byte can name 256 glyphs, the table has ${raw.glyphs.length}`)
    }

    const seen = new Set()
    const glyphs = raw.glyphs.map((entry, index) => {
        const where = `glyph ${index}`
        // The firmware finds a glyph by counting from the start of the list, so the list has no holes.
        if (entry.code !== index) {
            throw new Error(`${where}: code ${entry.code} does not match its position in the list`)
        }
        const columns = parseColumns(entry.columns)
        if (columns.length > MAX_GLYPH_COLUMNS) {
            throw new Error(`${where}: ${columns.length} columns, at most ${MAX_GLYPH_COLUMNS} fit`)
        }
        if (entry.char !== null) {
            // One UTF-16 unit per character keeps "length of the text" and "bytes on the board" the same number.
            if (typeof entry.char !== 'string' || entry.char.length !== 1) {
                throw new Error(`${where}: char must be one UTF-16 unit or null`)
            }
            if (seen.has(entry.char)) {
                throw new Error(`${where}: ${entry.char} is in the table twice`)
            }
            seen.add(entry.char)
            const ascii = entry.char.charCodeAt(0) < 0x80
            if (ascii !== (index >= 0x20 && index <= 0x7e) || (ascii && entry.char.charCodeAt(0) !== index)) {
                throw new Error(`${where}: the codes 32 to 126 are ASCII and nothing else is`)
            }
        } else if (index >= 0x20 && index <= 0x7e) {
            throw new Error(`${where}: the codes 32 to 126 are ASCII`)
        }
        if (entry.fallback !== undefined && !/^[\x20-\x7e]*$/.test(entry.fallback)) {
            throw new Error(`${where}: the fallback must be printable ASCII`)
        }
        if (entry.char !== null && entry.char.charCodeAt(0) >= 0x80 && entry.fallback === undefined) {
            throw new Error(`${where}: a special character needs a fallback for older firmware`)
        }

        /** @type {Glyph} */
        const glyph = { code: index, char: entry.char, columns }
        if (entry.name !== undefined) {
            glyph.name = entry.name
        }
        if (entry.fallback !== undefined) {
            glyph.fallback = entry.fallback
        }
        return glyph
    })

    return { description: raw.description ?? '', glyphs }
}

/**
 * Read and check a font table.
 *
 * @param {string} [filePath] Path of the JSON file.
 * @returns {Font} The font.
 */
export function loadFont(filePath = FONT_JSON_PATH) {
    return parseFont(JSON.parse(fs.readFileSync(filePath, 'utf8')))
}

/**
 * Write a font in the layout of `font.json`: one glyph per line, so a changed glyph is one changed line.
 *
 * @param {Font} font The font.
 * @returns {string} File content.
 */
export function formatFontJson(font) {
    const lines = font.glyphs.map((glyph) => {
        const fields = [`"code": ${glyph.code}`, `"char": ${JSON.stringify(glyph.char)}`]
        if (glyph.name !== undefined) {
            fields.push(`"name": ${JSON.stringify(glyph.name)}`)
        }
        fields.push(`"columns": ${JSON.stringify(formatColumns(glyph.columns))}`)
        if (glyph.fallback !== undefined) {
            fields.push(`"fallback": ${JSON.stringify(glyph.fallback)}`)
        }
        return `        { ${fields.join(', ')} }`
    })
    return `{\n    "description": ${JSON.stringify(font.description)},\n    "glyphs": [\n${lines.join(',\n')}\n    ]\n}\n`
}

/**
 * Look up the code of every character the font can show.
 *
 * @param {Font} font The font.
 * @returns {Map<string, number>} Character to code.
 */
export function characterCodes(font) {
    const codes = new Map()
    for (const glyph of font.glyphs) {
        if (glyph.char !== null) {
            codes.set(glyph.char, glyph.code)
        }
    }
    return codes
}

/**
 * Bring a text into the characters of the font.
 *
 * Characters the font has stay. A letter with a mark the font lacks loses the mark (`č` becomes `c`).
 * Everything else is dropped. Both the bench tools and the documentation use this as the plain rule;
 * the web editor additionally knows typographic variants and emoji.
 *
 * @param {string} text Any text.
 * @param {Font} font The font.
 * @returns {string} Text made of characters of the font only.
 */
export function toFontCharacters(text, font) {
    const codes = characterCodes(font)
    let result = ''
    // Composed form first: a decomposed "e" + acute from another system is the same character as "é".
    for (const character of String(text).normalize('NFC')) {
        if (codes.has(character)) {
            result += character
            continue
        }
        const base = character.normalize('NFD').replace(/\p{M}/gu, '')
        for (const part of base) {
            if (codes.has(part)) {
                result += part
            }
        }
    }
    return result
}

/**
 * Turn a text into the bytes the Blinkenstar stores.
 *
 * @param {string} text Text made of characters of the font, see `toFontCharacters`.
 * @param {Font} font The font.
 * @returns {number[]} One byte per character.
 */
export function encodeText(text, font) {
    const codes = characterCodes(font)
    return Array.from(String(text), (character) => {
        const code = codes.get(character)
        if (code === undefined) {
            throw new Error(`the Blinkenstar font has no glyph for ${JSON.stringify(character)}`)
        }
        return code
    })
}

/**
 * Turn stored text bytes back into a text.
 *
 * @param {Iterable<number>} bytes Text bytes as stored on the board.
 * @param {Font} font The font.
 * @returns {string} The text; a byte without a typable glyph becomes U+FFFD.
 */
export function decodeText(bytes, font) {
    return Array.from(bytes, (byte) => font.glyphs[byte]?.char ?? UNKNOWN_CHARACTER).join('')
}

/**
 * Rewrite a text for firmware before 1.3, which has glyphs for ASCII only.
 *
 * @param {string} text Text made of characters of the font.
 * @param {Font} font The font.
 * @returns {string} ASCII text, for example `Gruesse` for `Grüße`.
 */
export function toFallbackText(text, font) {
    const codes = characterCodes(font)
    return Array.from(String(text), (character) => {
        const code = codes.get(character)
        if (code === undefined) {
            return ''
        }
        return font.glyphs[code].fallback ?? character
    }).join('')
}

/**
 * Lay out a text the way the firmware scrolls it: the columns of each glyph followed by one empty column.
 *
 * @param {Iterable<number>} bytes Text bytes.
 * @param {Font} font The font.
 * @returns {number[]} Column bytes from left to right.
 */
export function textColumns(bytes, font) {
    const columns = []
    for (const byte of bytes) {
        // Like the firmware: a byte without a glyph shows the marker glyph at position 0.
        const glyph = font.glyphs[byte] ?? font.glyphs[0]
        columns.push(...glyph.columns, 0x00)
    }
    return columns
}

/**
 * Draw columns as text, one line per matrix row, for a terminal or a test failure message.
 *
 * @param {number[]} columns Column bytes from left to right.
 * @param {{ on?: string, off?: string }} [options] Characters for a lit and a dark LED.
 * @returns {string} Eight lines, the top row first.
 */
export function drawColumns(columns, { on = '#', off = '.' } = {}) {
    const lines = []
    for (let row = MATRIX_ROWS - 1; row >= 0; row -= 1) {
        lines.push(columns.map((column) => ((column >> row) & 1 ? on : off)).join(''))
    }
    return lines.join('\n')
}

/**
 * Render the C header the firmware compiles.
 *
 * The glyphs are stored back to back, each as its width followed by its columns. There is no table of
 * addresses: the firmware reaches a glyph by skipping the ones before it, which is what makes room for
 * the special characters in the 8 KiB of flash. The header carries that lookup as well, so the host
 * probe in `firmware/test/FontHost.cpp` runs the same code as the board.
 *
 * @param {Font} font The font.
 * @returns {string} Content of `firmware/lib/Display/font.h`.
 */
export function renderFontHeader(font) {
    const hex = (value) => `0x${value.toString(16).toUpperCase().padStart(2, '0')}`
    const rows = font.glyphs.map((glyph) => {
        const bytes = [glyph.columns.length, ...glyph.columns].map(hex).join(', ')
        const label = glyph.char === null ? glyph.name : glyph.name ? `${glyph.char}  ${glyph.name}` : glyph.char
        return `    ${bytes}, // ${String(glyph.code).padStart(3)} ${label}`
    })
    const total = font.glyphs.reduce((sum, glyph) => sum + 1 + glyph.columns.length, 0)

    return `#ifndef FONT_H_
#define FONT_H_

/*
 * Generated from font.json by \`npm run font:generate\`. Change the glyphs there, not here.
 *
 * Font face is based on "Pixel Operator 8" which is licensed under the
 * SIL Open Font License 1.1 (compatible to GPL). The glyphs with codes below 32
 * and above 126 were drawn for the Blinkenstar.
 *
 * A text byte is the position of its glyph in this list. Each glyph is its width
 * followed by one byte per column, left to right, bit 0 = bottom row. The glyphs
 * lie back to back without a table of addresses, see fontGlyph().
 */

#include <stdint.h>

#ifdef __AVR__
#include <avr/pgmspace.h>
#else
// The host probe in firmware/test reads the font from ordinary memory.
#define PROGMEM
#define pgm_read_byte(address) (*(const uint8_t *)(address))
#endif

/** Number of glyphs. A text byte at or above it has no glyph. */
#define FONT_GLYPH_COUNT ${font.glyphs.length}

/** The glyphs, ${total} bytes. */
const uint8_t PROGMEM font[] = {
${rows.join('\n')}
};

/**
 * Find the glyph of a text byte.
 *
 * A table of addresses would take two bytes of flash per character. Instead every glyph is led by
 * its width, and the glyph of a byte is reached by skipping that many glyphs. That takes about 0.2 ms
 * for the last glyph at 8 MHz, once per scroll step and outside every interrupt.
 *
 * @param code Text byte, the position of the glyph in the font.
 * @returns Address of the glyph in flash: its width, followed by its columns.
 */
static inline const uint8_t *fontGlyph(uint8_t code)
{
    // A byte beyond the font would walk into the code behind it. Show the marker glyph 0 instead.
    if (code >= FONT_GLYPH_COUNT)
    {
        code = 0;
    }

    const uint8_t *glyph = font;
    while (code--)
    {
        glyph += pgm_read_byte(glyph) + 1;
    }
    return glyph;
}

#endif /* FONT_H_ */
`
}
