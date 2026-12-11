import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import {
    FONT_JSON_PATH,
    UNKNOWN_CHARACTER,
    characterCodes,
    decodeText,
    drawColumns,
    encodeText,
    formatFontJson,
    loadFont,
    parseColumns,
    parseFont,
    renderFontHeader,
    textColumns,
    toFallbackText,
    toFontCharacters
} from '../scripts/lib/charset.mjs'
import { encodePatternBytes, toCompatiblePattern } from '../scripts/lib/transfer-tone.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.join(__dirname, '..')
const headerPath = path.join(repoRoot, 'firmware', 'lib', 'Display', 'font.h')
const displaySourcePath = path.join(repoRoot, 'firmware', 'lib', 'Display', 'Display.cpp')
const staticPatternsPath = path.join(repoRoot, 'firmware', 'lib', 'System', 'static_patterns.h')

const font = loadFont()

/**
 * Build a small font for tests of the table checks.
 *
 * @param {(glyphs: object[]) => void} [change] Edits the glyph list before it is parsed.
 * @returns {{glyphs: object[]}} Raw font table with the codes 0 to 126.
 */
function rawFont(change = () => {}) {
    const glyphs = [{ code: 0, char: null, name: 'marker', columns: '7F' }]
    for (let code = 1; code < 0x20; code += 1) {
        glyphs.push({ code, char: String.fromCharCode(0xc0 + code), columns: '01', fallback: '?' })
    }
    for (let code = 0x20; code <= 0x7e; code += 1) {
        glyphs.push({ code, char: String.fromCharCode(code), columns: '01 02' })
    }
    change(glyphs)
    return { glyphs }
}

/**
 * The table is the contract between firmware, bench tools and web editor: ASCII stays where it is.
 */
test('font table keeps ASCII at its codes and gives every code up to the last one a glyph', () => {
    assert.equal(font.glyphs[0].char, null)
    for (let code = 0x20; code <= 0x7e; code += 1) {
        assert.equal(font.glyphs[code].char, String.fromCharCode(code), `code ${code}`)
        assert.equal(font.glyphs[code].fallback, undefined, `ASCII needs no fallback, code ${code}`)
    }
    font.glyphs.forEach((glyph, index) => {
        assert.equal(glyph.code, index)
        assert.ok(glyph.columns.length >= 1 && glyph.columns.length <= 8, `width of code ${index}`)
    })
})

/**
 * The reason for the table: texts with the characters people type on a European keyboard.
 */
test('font table has the special characters of the common European languages', () => {
    const codes = characterCodes(font)
    for (const character of 'ÄÖÜäöüßàáâåæçèéêëìíîïñòóôøùúûÉÅÆØ¿¡€°♥☺☹') {
        assert.ok(codes.has(character), `${character} is missing`)
    }
    // The codes are stored on boards and in the web editor's copy; they must never move.
    assert.deepEqual(
        Array.from('☺☹♥ÄÖÜäöüß', (character) => codes.get(character)),
        [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
    )
    assert.equal(codes.get('û'), 127)
    assert.equal(codes.get('°'), 135)
})

/**
 * A special character differs from its base letter, or the display would not show the difference.
 */
test('special characters are drawn differently from every other character', () => {
    const seen = new Map()
    for (const glyph of font.glyphs.filter((entry) => entry.char !== null && entry.char.charCodeAt(0) >= 0x80)) {
        const key = glyph.columns.join(',')
        assert.equal(seen.get(key), undefined, `${glyph.char} looks like ${seen.get(key)}`)
        seen.set(key, glyph.char)
    }
    for (const glyph of font.glyphs.filter((entry) => entry.char !== null && entry.char.charCodeAt(0) < 0x80)) {
        assert.equal(seen.get(glyph.columns.join(',')), undefined, `${glyph.char} looks like a special character`)
    }
})

/**
 * Marks of lowercase letters keep one row of distance, so they read as marks and not as part of the letter.
 */
test('lowercase letters with marks keep the row above the letter free', () => {
    for (const character of 'äöüàáâèéêëìíîïñòóôùúû') {
        const glyph = font.glyphs[characterCodes(font).get(character)]
        assert.ok(
            glyph.columns.every((column) => (column & 0x20) === 0),
            `${character} uses the row between letter and mark`
        )
        assert.ok(
            glyph.columns.some((column) => (column & 0xc0) !== 0),
            `${character} has no mark`
        )
    }
})

/**
 * The checks of the table catch the mistakes that would shift every following character on the board.
 */
test('font table checks reject holes, moved ASCII, wide glyphs and missing fallbacks', () => {
    assert.equal(parseFont(rawFont()).glyphs.length, 127)
    assert.throws(() => parseFont(rawFont((glyphs) => glyphs.splice(5, 1))), /does not match its position/)
    assert.throws(() => parseFont(rawFont((glyphs) => (glyphs[65].char = 'B'))), /twice|ASCII/)
    assert.throws(() => parseFont(rawFont((glyphs) => (glyphs[4].char = 'x'))), /ASCII/)
    assert.throws(() => parseFont(rawFont((glyphs) => (glyphs[40].columns = '01 02 03 04 05 06 07 08 09'))), /at most 8/)
    assert.throws(() => parseFont(rawFont((glyphs) => delete glyphs[4].fallback)), /needs a fallback/)
    assert.throws(() => parseFont(rawFont((glyphs) => (glyphs[4].fallback = 'ä'))), /printable ASCII/)
    assert.throws(() => parseFont(rawFont((glyphs) => (glyphs[4].char = '\u{1F600}'))), /one UTF-16 unit/)
    assert.throws(() => parseFont(rawFont((glyphs) => (glyphs[4].columns = '1 2'))), /hex bytes/)
    assert.throws(() => parseFont({ glyphs: [] }), /list of glyphs/)
    assert.deepEqual(parseColumns('3F 48 ff'), [0x3f, 0x48, 0xff])
})

/**
 * font.json is written one glyph per line; the formatter reproduces the checked-in file.
 */
test('font table file is in the layout the formatter writes', () => {
    assert.equal(formatFontJson(font), fs.readFileSync(FONT_JSON_PATH, 'utf8'))
})

/**
 * The firmware compiles font.h, so a changed table without a regenerated header would change nothing.
 */
test('font header is generated from the font table', () => {
    assert.equal(fs.readFileSync(headerPath, 'utf8'), renderFontHeader(font), 'run `npm run font:generate`')
})

/**
 * The firmware's own lookup, compiled for the host, finds every glyph of the table.
 */
test('firmware glyph lookup returns the glyphs of the font table', () => {
    const source = path.join(repoRoot, 'firmware', 'test', 'FontHost.cpp')
    const output = path.join(os.tmpdir(), `blinkenstar-font-host-${process.pid}`)
    const compile = spawnSync(process.env.CXX || 'c++', ['-std=c++17', '-O2', '-Wall', '-Wextra', '-Werror', source, '-o', output], {
        cwd: repoRoot,
        encoding: 'utf8'
    })
    assert.equal(compile.status, 0, compile.stderr || compile.stdout)

    const run = spawnSync(output, [], { cwd: repoRoot, encoding: 'utf8' })
    fs.rmSync(output, { force: true })
    assert.equal(run.status, 0, run.stderr || run.stdout)

    const report = JSON.parse(run.stdout)
    assert.equal(report.count, font.glyphs.length)
    assert.equal(report.glyphs.length, 256)
    for (let code = 0; code < 256; code += 1) {
        // A byte beyond the font shows the marker glyph instead of whatever follows the font in flash.
        const expected = (font.glyphs[code] ?? font.glyphs[0]).columns
        assert.deepEqual(report.glyphs[code], expected, `glyph of byte ${code}`)
    }
})

/**
 * The display code reaches the font only through the lookup; a table of addresses would cost the flash back.
 */
test('display reads glyphs through the font lookup', () => {
    const displaySource = fs.readFileSync(displaySourcePath, 'utf8')

    assert.match(displaySource, /fontGlyph\(pgm_read_byte\(emptyPattern \+ 4 \+ str_pos\)\)/)
    assert.match(displaySource, /fontGlyph\(current_anim->data\[chunk_offset\]\)/)
    assert.doesNotMatch(displaySource, /pgm_read_ptr\(&font/)
    assert.doesNotMatch(fs.readFileSync(headerPath, 'utf8'), /glyph_t|chr_\d{3}/)
})

/**
 * The built-in texts are text bytes like any other and use the codes of the table.
 */
test('built-in texts use codes of the font table', () => {
    const staticPatterns = fs.readFileSync(staticPatternsPath, 'utf8')
    const codes = characterCodes(font)

    const define = staticPatterns.match(/#define FONT_CODE_UE (\d+)/)
    assert.ok(define, 'FONT_CODE_UE is defined')
    assert.equal(Number(define[1]), codes.get('Ü'))
    assert.match(staticPatterns, /' ', ' ', ' ', FONT_CODE_UE, 'b', 'e', 'r', 't', 'r', 'a', 'g', 'u', 'n', 'g',\s*'s', 'f', 'e', 'h', 'l', 'e', 'r'/)

    // Up to firmware 1.2 the bytes 1 and 2 in these texts were drawn as spaces. They are the smileys now,
    // and the texts are meant to look as before: no array may hold a bare 1 or 2 as a text byte.
    assert.equal(codes.get('☺'), 1)
    assert.equal(codes.get('☹'), 2)
    for (const name of ['emptyPattern', 'timeoutPattern']) {
        const bodies = [...staticPatterns.matchAll(new RegExp(`${name}\\[\\] = \\{([^}]*)\\}`, 'g'))].map((match) => match[1])
        assert.equal(bodies.length, 2, `${name} exists in both languages`)
        for (const body of bodies) {
            // The four header bytes are hex numbers; text bytes are character literals or named codes.
            assert.doesNotMatch(body, /(^|,)\s*\d+\s*(,|$)/, name)
        }
    }
})

/**
 * Text and bytes convert both ways; what the font lacks is reduced to its base letter or dropped.
 */
test('texts are converted to font bytes and back', () => {
    assert.deepEqual(encodeText('Grüße', font), [0x47, 0x72, 9, 10, 0x65])
    assert.equal(decodeText([0x47, 0x72, 9, 10, 0x65], font), 'Grüße')
    assert.equal(decodeText(encodeText('André ♥ Ü', font), font), 'André ♥ Ü')
    assert.equal(decodeText([0x41, 0, 200], font), `A${UNKNOWN_CHARACTER}${UNKNOWN_CHARACTER}`)
    assert.throws(() => encodeText('Č', font), /no glyph/)

    assert.equal(toFontCharacters('Čeština, Łódź, 東京!', font), 'Cestina, ódz, !')
    // A decomposed character from another system is the same character.
    assert.equal(toFontCharacters('é', font), 'é')
    assert.equal(toFontCharacters('Grüße ♥', font), 'Grüße ♥')
})

/**
 * Firmware before 1.3 has ASCII glyphs only and gets the usual spelling without special characters.
 */
test('fallback spelling for older firmware is plain ASCII', () => {
    assert.equal(toFallbackText('Grüße aus Plauen ♥', font), 'Gruesse aus Plauen <3')
    assert.equal(toFallbackText('ÄÖÜ André ¿Qué? 5 € 20 °C ☺', font), 'AeOeUe Andre ?Que? 5 EUR 20 C :)')
    for (const glyph of font.glyphs.filter((entry) => entry.char !== null)) {
        assert.match(toFallbackText(glyph.char, font), /^[\x20-\x7e]*$/, `fallback of ${glyph.char}`)
    }
})

/**
 * The fast transfer stores special characters; the slow signals carry the ASCII spelling.
 */
test('transfer patterns carry special characters in the fast signal and their fallback in the slow ones', () => {
    const pattern = { type: 'text', text: 'Süß', speed: 14, delay: 0, direction: 0, repeat: 0 }

    assert.deepEqual(encodePatternBytes(pattern), [0x10, 0x03, 0xe0, 0x00, 0x53, 9, 10])
    assert.equal(toCompatiblePattern(pattern).text, 'Suess')
    assert.deepEqual(encodePatternBytes(toCompatiblePattern(pattern)), [0x10, 0x05, 0xe0, 0x00, 0x53, 0x75, 0x65, 0x73, 0x73])
    assert.equal(pattern.text, 'Süß')
})

/**
 * The layout helper mirrors the firmware: glyph columns, then one empty column.
 */
test('text layout puts one empty column behind every glyph', () => {
    assert.deepEqual(textColumns([0x49, 9], font), [0x7f, 0x00, 0x1e, 0x41, 0x01, 0x41, 0x1e, 0x00])
    assert.deepEqual(textColumns([250], font), [...font.glyphs[0].columns, 0x00])
    assert.equal(drawColumns([0x81, 0x7e]), ['#.', '.#', '.#', '.#', '.#', '.#', '.#', '#.'].join('\n'))
})

/**
 * The page that documents the bytes for the editor side lists every special character.
 */
test('character set documentation lists every special character with its byte', () => {
    const page = fs.readFileSync(path.join(repoRoot, 'docs', 'character-set.md'), 'utf8')

    for (const glyph of font.glyphs.filter((entry) => entry.char !== null && entry.char.charCodeAt(0) >= 0x80)) {
        const hex = glyph.code.toString(16).toUpperCase().padStart(2, '0')
        const fallback = glyph.fallback === '' ? '(dropped)' : `\`${glyph.fallback}\``
        assert.ok(
            page.includes(`| ${glyph.code} | \`0x${hex}\` | ${glyph.char} | ${glyph.name} | ${fallback} |`),
            `docs/character-set.md has no current row for ${glyph.char}`
        )
    }
    assert.ok(page.includes(`| 127 to ${font.glyphs.length - 1} | more special characters |`))
    assert.ok(page.includes(`| ${font.glyphs.length} to 255 | not used`))
})

/**
 * The font tools are reachable as npm scripts.
 */
test('package scripts expose the font tools', () => {
    const packageJson = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'))

    assert.equal(packageJson.scripts['font:generate'], 'node scripts/generate-font.mjs')
    assert.equal(packageJson.scripts['font:preview'], 'node scripts/preview-text.mjs')

    const check = spawnSync(process.execPath, ['scripts/generate-font.mjs', '--check'], { cwd: repoRoot, encoding: 'utf8' })
    assert.equal(check.status, 0, check.stderr || check.stdout)

    const preview = spawnSync(process.execPath, ['scripts/preview-text.mjs', '--width', '40', 'Ü'], { cwd: repoRoot, encoding: 'utf8' })
    assert.equal(preview.status, 0, preview.stderr || preview.stdout)
    assert.match(preview.stdout, /"Ü": 1 bytes on the board/)
    assert.match(preview.stdout, /█···█·\n······\n█···█·/)
})
