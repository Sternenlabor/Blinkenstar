import { loadFont, textColumns } from './charset.mjs'
import { PAGE_BYTES, buildStorageImage, encodeFastEntries } from './fast-transfer.mjs'
import { BoardSimulator, CPU_HZ, EEPROM_BYTES } from './firmware-sim.mjs'
import { stablePictures } from './power-simulation.mjs'

/*
 * Checks what a firmware image puts on the LED matrix for the bytes of a text: the image runs in the
 * model of the board with the text in its EEPROM, and every picture on the matrix is compared with the
 * glyphs of firmware/lib/Display/font.json. This is the check that the font in the image, its glyph
 * lookup and the scrolling agree with the table the editor draws its preview from.
 */

/** Number of columns of the LED matrix. */
export const MATRIX_COLUMNS = 8

/** Fastest scroll speed a text can have; one step then takes ten refreshes of the matrix. */
export const FASTEST_SPEED = 15

/** Longest time one scroll step takes at the fastest speed, in seconds, with room to spare. */
const STEP_SECONDS = 0.03

/** Time the firmware takes from reset to the first step of a stored text, in seconds, with room to spare. */
const START_SECONDS = 0.2

/**
 * Build the EEPROM contents of a board that has one text stored.
 *
 * The text is given as bytes, so that bytes without a glyph can be stored as well.
 *
 * @param {ArrayLike<number>} bytes Text bytes, positions in the font.
 * @param {{speed?: number, reverse?: boolean}} [options={}] Scroll speed, 0 to 15, and true for a text that moves from left to right.
 * @returns {Uint8Array} EEPROM image; everything the text does not use is erased.
 */
export function createTextImage(bytes, { speed = FASTEST_SPEED, reverse = false } = {}) {
    if (bytes.length === 0) {
        throw new RangeError('a stored text has at least one byte')
    }

    // The bench encoder builds the header for a text of this length; its characters are replaced below.
    const pattern = { type: 'text', text: 'x'.repeat(bytes.length), speed, delay: 0, direction: reverse ? 1 : 0, repeat: 0 }
    const [entry] = encodeFastEntries([pattern])
    entry.set(bytes, entry.length - bytes.length)

    const image = new Uint8Array(EEPROM_BYTES).fill(0xff)
    for (const [page, data] of buildStorageImage([entry])) {
        image.set(data, page * PAGE_BYTES)
    }
    return image
}

/**
 * The pictures the matrix shows while a text scrolls through it, as the font table defines them.
 *
 * The firmware starts with a dark matrix and moves the text in one column per step: an empty column in
 * front of every glyph, then the columns of the glyph. After the last character the text starts again
 * without a pause. A text with the reverse direction moves from left to right instead: it comes in at the
 * left edge, last character and last column first.
 * Steps that do not change the picture, such as an empty column moving into a dark matrix, are left out,
 * because nothing can be seen of them.
 *
 * @param {ArrayLike<number>} bytes Text bytes.
 * @param {import('./charset.mjs').Font} font The font.
 * @param {{reverse?: boolean, count?: number}} [options={}] Direction and the number of steps; the default is once through the text and until its start is back on the matrix.
 * @returns {string[]} Pictures in order, each as eight column bytes in hex, left column first.
 */
export function scrollPictures(bytes, font, { reverse = false, count } = {}) {
    // textColumns() puts the empty column behind each glyph; the firmware sends it ahead.
    const forward = Array.from(bytes).flatMap((byte) => [0x00, ...textColumns([byte], font).slice(0, -1)])
    const stream = reverse
        ? Array.from(bytes)
              .reverse()
              .flatMap((byte) => [0x00, ...textColumns([byte], font).slice(0, -1).reverse()])
        : forward
    const steps = count ?? stream.length + MATRIX_COLUMNS
    const matrix = new Array(MATRIX_COLUMNS).fill(0x00)
    const pictures = [Buffer.from(matrix).toString('hex')]

    for (let step = 0; step < steps; step += 1) {
        const column = stream[step % stream.length]
        if (reverse) {
            matrix.pop()
            matrix.unshift(column)
        } else {
            matrix.shift()
            matrix.push(column)
        }
        const picture = Buffer.from(matrix).toString('hex')
        if (picture !== pictures.at(-1)) {
            pictures.push(picture)
        }
    }
    return pictures
}

/**
 * Run a firmware image with a stored text and collect what the matrix shows.
 *
 * @param {Uint8Array} flash Firmware image, see parseIntelHex().
 * @param {ArrayLike<number>} bytes Text bytes.
 * @param {{reverse?: boolean, pictures?: number}} [options={}] Direction and the number of pictures to wait for.
 * @returns {string[]} Pictures in order, each as eight column bytes in hex; pictures that lasted for a single refresh are left out, see stablePictures().
 */
export function showStoredText(flash, bytes, { reverse = false, pictures: wanted = 0 } = {}) {
    const board = new BoardSimulator(flash, { eeprom: createTextImage(bytes, { reverse }) })
    // One picture per step at most; a board that shows nothing is given up on after that time.
    const limit = START_SECONDS + (wanted + 1) * STEP_SECONDS
    let pictures = []

    for (let seconds = 0; seconds < limit; seconds += 0.5) {
        board.run(Math.min(0.5, limit - seconds))
        pictures = stablePictures(board.frames.map(({ cycle, frame }) => ({ seconds: cycle / CPU_HZ, frame })))
        // The last picture may still be replaced within one refresh, so one more than wanted has to be there.
        if (pictures.length > wanted) {
            break
        }
    }
    return pictures.map((picture) => picture.frame)
}

/**
 * Compare what a firmware image shows for a text with the font table.
 *
 * @param {Uint8Array} flash Firmware image.
 * @param {ArrayLike<number>} bytes Text bytes.
 * @param {{reverse?: boolean, font?: import('./charset.mjs').Font}} [options={}] Direction and the font; the table of the repository when left out.
 * @returns {{ok: boolean, expected: string[], shown: string[], firstDifference: number}} Verdict, the pictures of the table and of the image, and the position of the first picture that differs or is missing (-1 when all are the same).
 */
export function compareTextDisplay(flash, bytes, { reverse = false, font = loadFont() } = {}) {
    const expected = scrollPictures(bytes, font, { reverse })
    const shown = showStoredText(flash, bytes, { reverse, pictures: expected.length }).slice(0, expected.length)
    const firstDifference = expected.findIndex((picture, index) => shown[index] !== picture)

    return { ok: firstDifference === -1, expected, shown, firstDifference }
}
