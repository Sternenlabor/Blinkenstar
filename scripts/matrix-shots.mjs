#!/usr/bin/env node
import { parseOptions } from './lib/bench-io.mjs'
import { captureContactSheet } from './lib/matrix-shots.mjs'

const USAGE = `Usage: npm run matrix:shots -- [options]

Takes screenshots of an Android phone whose camera app looks at the LED matrix and tiles them
into one contact sheet in bench-out/. Needs adb and ffmpeg.

  --name <name>       name of the sheet (default "matrix")
  --count <n>         number of frames (default 8)
  --interval <ms>     pause between two frames (default 100; a screenshot itself takes about 0.3 s)
  --columns <n>       frames per row (default 8)
  --crop <w:h:x:y>    part of the phone screen to keep, in pixels (default: MATRIX_CROP or everything)
  --width <px>        width of one tile (default 260)

Set ANDROID_SERIAL when more than one device is attached.`

/**
 * Take one contact sheet with the options from the command line.
 *
 * @returns {Promise<void>} Resolves when the sheet is written.
 */
async function main() {
    if (process.argv.includes('--help')) {
        console.log(USAGE)
        return
    }

    const { options } = parseOptions(process.argv.slice(2), {
        name: 'string',
        count: 'number',
        interval: 'number',
        columns: 'number',
        crop: 'string',
        width: 'number'
    })
    const sheet = await captureContactSheet({
        name: options.name,
        count: options.count,
        intervalMs: options.interval,
        columns: options.columns,
        crop: options.crop ?? (process.env.MATRIX_CROP || null),
        width: options.width
    })
    console.log(sheet)
}

main().catch((error) => {
    console.error(`Matrix capture failed: ${error.message}`)
    process.exitCode = 1
})
