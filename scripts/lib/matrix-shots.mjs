import { execFile, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

import { benchOutputDir, sleep } from './bench-io.mjs'

/*
 * Watches the LED matrix through an Android phone: the phone runs its camera app pointed at the board,
 * the host takes screenshots of the phone over adb and tiles them into one contact sheet. A screenshot
 * takes about 0.3 s, so this shows what the display did, not smooth motion.
 *
 * adb picks the phone on its own; with several devices attached set ANDROID_SERIAL.
 */

/**
 * Build the ffmpeg filter that crops, scales and tiles the frames.
 *
 * @param {{crop?: string|null, width?: number, columns: number, rows: number}} options Crop as `w:h:x:y` in screen pixels, width of one tile and the grid.
 * @returns {string} Value for ffmpeg's -vf option.
 */
export function buildTileFilter({ crop = null, width = 260, columns, rows }) {
    if (crop !== null && !/^\d+:\d+:\d+:\d+$/.test(crop)) {
        throw new RangeError('crop must look like width:height:x:y')
    }

    const steps = []
    if (crop) {
        steps.push(`crop=${crop}`)
    }
    // -2 keeps the aspect ratio and an even height, which the tile filter needs.
    steps.push(`scale=${width}:-2`, `tile=${columns}x${rows}`)
    return steps.join(',')
}

/**
 * Take a series of screenshots of the phone and tile them into one image.
 *
 * @param {{name?: string, count?: number, intervalMs?: number, columns?: number, crop?: string|null, width?: number, outputDir?: string, adbBin?: string, ffmpegBin?: string}} [options={}] Name of the sheet, number of frames, pause between them and layout.
 * @returns {Promise<string>} Path of the contact sheet.
 */
export async function captureContactSheet({
    name = 'matrix',
    count = 8,
    intervalMs = 100,
    columns = 8,
    crop = process.env.MATRIX_CROP || null,
    width = 260,
    outputDir = benchOutputDir(),
    adbBin = process.env.ADB_BIN || 'adb',
    ffmpegBin = process.env.FFMPEG_BIN || 'ffmpeg'
} = {}) {
    const frameDir = path.join(outputDir, `shots-${name}`)
    fs.rmSync(frameDir, { recursive: true, force: true })
    fs.mkdirSync(frameDir, { recursive: true })

    for (let index = 0; index < count; index += 1) {
        const png = execFileSync(adbBin, ['exec-out', 'screencap', '-p'], { maxBuffer: 1 << 26 })
        fs.writeFileSync(path.join(frameDir, `frame-${String(index).padStart(3, '0')}.png`), png)
        await sleep(intervalMs)
    }

    const sheet = path.join(outputDir, `${name}-sheet.jpg`)
    const filter = buildTileFilter({ crop, width, columns, rows: Math.ceil(count / columns) })
    await new Promise((resolve, reject) => {
        execFile(
            ffmpegBin,
            ['-y', '-loglevel', 'error', '-i', path.join(frameDir, 'frame-%03d.png'), '-vf', filter, '-frames:v', '1', '-q:v', '3', sheet],
            (error, _stdout, stderr) => {
                if (error) {
                    reject(new Error(`ffmpeg failed: ${stderr || error.message}`))
                } else {
                    resolve()
                }
            }
        )
    })

    return sheet
}
