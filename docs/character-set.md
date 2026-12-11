# Character Set

This page describes which characters a text on the Blinkenstar can have and how they are stored.
It is the reference for both sides: the firmware in this repository and the editor in
[Sternenlabor/Blinkenstar-Webedit](https://github.com/Sternenlabor/Blinkenstar-Webedit).

Since firmware 1.3 and editor 1.5.0 a text can contain the special characters of the common European languages,
for example `ä`, `Ü`, `ß`, `é`, `ñ`, `ø`, `€` and `♥`.
Firmware up to 1.2 has glyphs for ASCII only.

## One Byte Per Character

A text is stored with one byte per character. The byte is the position of the character's glyph in the font.

| Bytes | Characters |
| --- | --- |
| 0 | no character: the glyph the display shows for a byte it has no glyph for, drawn like `%` |
| 1 to 31 | special characters |
| 32 to 126 | ASCII, as in every firmware version |
| 127 to 135 | more special characters |
| 136 to 255 | not used; firmware 1.3 shows glyph 0 for them |

The special characters:

| Byte | Hex | Character | Name | Older firmware gets |
| --- | --- | --- | --- | --- |
| 1 | `0x01` | ☺ | happy smiley | `:)` |
| 2 | `0x02` | ☹ | sad smiley | `:(` |
| 3 | `0x03` | ♥ | heart | `<3` |
| 4 | `0x04` | Ä | A with diaeresis | `Ae` |
| 5 | `0x05` | Ö | O with diaeresis | `Oe` |
| 6 | `0x06` | Ü | U with diaeresis | `Ue` |
| 7 | `0x07` | ä | a with diaeresis | `ae` |
| 8 | `0x08` | ö | o with diaeresis | `oe` |
| 9 | `0x09` | ü | u with diaeresis | `ue` |
| 10 | `0x0A` | ß | sharp s | `ss` |
| 11 | `0x0B` | à | a with grave | `a` |
| 12 | `0x0C` | á | a with acute | `a` |
| 13 | `0x0D` | â | a with circumflex | `a` |
| 14 | `0x0E` | å | a with ring | `a` |
| 15 | `0x0F` | æ | ae ligature | `ae` |
| 16 | `0x10` | ç | c with cedilla | `c` |
| 17 | `0x11` | è | e with grave | `e` |
| 18 | `0x12` | é | e with acute | `e` |
| 19 | `0x13` | ê | e with circumflex | `e` |
| 20 | `0x14` | ë | e with diaeresis | `e` |
| 21 | `0x15` | ì | i with grave | `i` |
| 22 | `0x16` | í | i with acute | `i` |
| 23 | `0x17` | î | i with circumflex | `i` |
| 24 | `0x18` | ï | i with diaeresis | `i` |
| 25 | `0x19` | ñ | n with tilde | `n` |
| 26 | `0x1A` | ò | o with grave | `o` |
| 27 | `0x1B` | ó | o with acute | `o` |
| 28 | `0x1C` | ô | o with circumflex | `o` |
| 29 | `0x1D` | ø | o with stroke | `o` |
| 30 | `0x1E` | ù | u with grave | `u` |
| 31 | `0x1F` | ú | u with acute | `u` |
| 127 | `0x7F` | û | u with circumflex | `u` |
| 128 | `0x80` | É | E with acute | `E` |
| 129 | `0x81` | Å | A with ring | `A` |
| 130 | `0x82` | Æ | AE ligature | `AE` |
| 131 | `0x83` | Ø | O with stroke | `O` |
| 132 | `0x84` | ¿ | inverted question mark | `?` |
| 133 | `0x85` | ¡ | inverted exclamation mark | `!` |
| 134 | `0x86` | € | euro sign | `EUR` |
| 135 | `0x87` | ° | degree sign | (dropped) |

Not in the font are all other letters with marks and all other symbols.
A sender reduces such a letter to the one without the mark (`č` becomes `c`, `Ñ` becomes `N`) and drops what is left.

The bytes are a contract: they are stored on boards, in the editor's library and in exported files.
A character never moves to another byte. New characters are added behind the last one.

## The Font Table

[`firmware/lib/Display/font.json`](../firmware/lib/Display/font.json) is the one source for all of this.
It lists every glyph in the order of the bytes:

```json
{ "code": 9, "char": "ü", "name": "u with diaeresis", "columns": "1E 41 01 41 1E", "fallback": "ue" }
```

- `code` is the byte and has to be the position in the list.
- `char` is the character, a single UTF-16 unit, so the length of a text in the editor is its number of bytes on the board.
- `columns` are the columns of the glyph from left to right, one hex byte each. Bit 0 is the bottom row of the matrix and bit 7 the top row.
- `fallback` is the ASCII spelling for firmware before 1.3, see below. Every character outside ASCII has one; it can be empty.

Two files are made from the table:

- [`firmware/lib/Display/font.h`](../firmware/lib/Display/font.h), the header the firmware compiles. `npm run font:generate` writes it, and `npm test` fails when it is out of date.
- `src/font.json` in the editor repository, a plain copy. The editor draws its preview with it, turns the typed text into bytes and builds the spelling for older firmware.

How the glyphs are drawn:

- ASCII uses the lower seven rows. Capital letters are seven rows high, lowercase letters five. The font has no descenders; `g`, `p` and `ç` are squeezed into the rows above the bottom row.
- A lowercase letter keeps its shape and carries its mark in the two top rows, with one empty row between letter and mark.
- A capital letter with a mark is one row lower than usual (`Ä`, `Ö`, `Ü`) or as high as a lowercase letter (`É`), so that the mark fits above it.
- The firmware puts one empty column behind every glyph. A glyph is at most eight columns wide.

`npm run font:preview` draws a text with these glyphs in the terminal, without a board:

```bash
npm run font:preview -- "Grüße ♥"
npm run font:preview -- --special
npm run font:preview -- --fallback "Grüße ♥"
```

## In The Firmware

Up to firmware 1.2 the font was a table of 127 addresses, two bytes each, with a glyph behind every address.
The bytes 1 to 31 all pointed to the space, and a byte above 126 read past the end of the table.

Firmware 1.3 stores the glyphs back to back, each as its width followed by its columns, and has no table of addresses.
`fontGlyph()` in `font.h` finds the glyph of a byte by skipping the glyphs before it.
That takes about 0.2 ms for the last glyph, once per scroll step, in the main loop.
The 254 bytes the table needed now hold the 40 new glyphs, so the `release` image did not grow: 8156 bytes, after 8160 for version 1.2.

The built-in texts use the same bytes and look as they did before.
The boot text and the error text used to hold the bytes 1 and 2, which the old font drew as spaces; they spell these spaces out now, because 1 and 2 are the smileys.
The one visible change is the German error text, which is spelled `Übertragungsfehler` instead of `Uebertragungsfehler`.

[`firmware/test/FontHost.cpp`](../firmware/test/FontHost.cpp) compiles the lookup for the host.
`npm test` runs it for all 256 bytes and compares the result with the table.

## Checking An Image

`npm run font:simulate` runs a firmware image in the model of the board (see [Power Consumption](./power.md)) with a text in its EEPROM
and compares every picture on the LED matrix with the glyphs of the table. Without a text it takes every character the font has:

```bash
npm run font:simulate -- --firmware firmware/dist/release/firmware_en.hex
```

```text
firmware_en.hex (firmware 1.3)
"☺☹♥ÄÖÜäöüßàáâåæçèéêëìíîïñòóôøùú !\"#$%&'()*+,-./0123456789:;<=>?@ABCDEFGHIJKLMNOPQRSTUVWXYZ[\\]^_`abcdefghijklmnopqrstuvwxyz{|}~ûÉÅÆØ¿¡€°": 135 bytes, 758 pictures until the text is around once
Every picture on the matrix is the one the font table defines.
```

For an image that draws something else it shows the first picture that differs, here firmware 1.1 at the `ü` of `Grüße`, and ends with status 1:

```bash
npm run font:simulate -- --firmware firmware/bench/reference/firmware_v1.1_en.hex "Grüße"
```

```text
firmware_v1.1_en.hex (firmware 1.1)
"Grüße": 5 bytes, 38 pictures until the text is around once
Picture 14 differs.

The font table:
········
········
········
·█··██·█
·█·█···█
·██····█
·█·····█
·█······

The image:
········
········
········
·█··██··
·█·█····
·██·····
·█······
·█······
```

`--reverse` lets the text move from left to right, the direction in which the firmware reads a glyph from its last column.

`npm test` runs the same comparison for the two images in `firmware/dist/release/` ([`test/display-simulation.test.mjs`](../test/display-simulation.test.mjs)):
every character in both directions, a text longer than the 128 bytes the firmware reads at a time, and bytes behind the last glyph.
Its power simulation tests compare the same images with firmware 1.1 picture by picture, for stored ASCII texts and for the built-in text.
The code is in [`scripts/lib/display-simulation.mjs`](../scripts/lib/display-simulation.mjs).

## Older Firmware

A board with firmware before 1.3 shows a blank for the bytes 1 to 31 and something random for the bytes above 126.
The editor therefore sends two spellings in its one transfer signal (see [Transfer Protocol](./transfer-protocol.md)):

| Part of the signal | Text | Received by |
| --- | --- | --- |
| Fast signal | the bytes of the table, `Grüße` is 5 bytes | firmware 1.1 and later |
| Old signals | the `fallback` spelling, `Gruesse` is 7 bytes | firmware 1.0 and older, and newer firmware when the fast signal failed |

What a board shows:

- Firmware 1.3: the special characters. If the fast signal could not be received and the old one took over, the ASCII spelling.
- Firmware 1.0 and older: the ASCII spelling, as before editor 1.5.0.
- Firmware 1.1 and 1.2: blanks or random columns in place of special characters, because they receive the fast signal but lack the glyphs. They need the update to 1.3.

The two spellings can differ in length, so the editor checks the memory of the board with the longer one.

The bench tools follow the same rule: `scripts/lib/transfer-tone.mjs` encodes the fast signal with the bytes of the table and the slow signals with the fallback spelling.
`npm run transfer:test -- --text "Grüße ♥"` sends a text of your choice, and `npm run library:read` lists stored texts with their special characters.

## Adding A Character

1. Add the glyph at the end of `glyphs` in `font.json`, with the next free `code` and a `fallback`.
2. Run `npm run font:generate` and look at the result with `npm run font:preview -- "<text>"`.
3. Build `release` and check the size line. A glyph costs its number of columns plus one byte of flash, and the image has little room left, see the [Firmware Guide](./firmware.md).
4. Run `npm run font:simulate` with the new image, refresh `firmware/dist/release/` as the Firmware Guide describes, and run `npm test`.
5. Copy `font.json` to `src/font.json` in the editor repository and run its tests. Its text input accepts every character of the table.
6. Add the character to the table on this page.

Do not insert a glyph in the middle and do not remove one: every byte behind it would show another character on boards that already hold texts.
