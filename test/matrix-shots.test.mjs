import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { buildTileFilter, captureContactSheet } from '../scripts/lib/matrix-shots.mjs'

/**
 * Write an executable stand-in for a command line tool.
 *
 * @param {string} directory Directory to put it in.
 * @param {string} name File name.
 * @param {string} body JavaScript body; `args` holds the arguments and `log` appends a line to calls.log.
 * @returns {string} Path of the stand-in.
 */
function fakeTool(directory, name, body) {
    const file = path.join(directory, `${name}.mjs`)
    const source = `#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
const args = process.argv.slice(2)
const log = (line) => fs.appendFileSync(path.join(path.dirname(process.argv[1]), 'calls.log'), line + '\\n')
${body}
`
    fs.writeFileSync(file, source, { mode: 0o755 })
    return file
}

/**
 * Frames are cropped to the matrix, scaled and laid out in a grid.
 */
test('tile filter crops, scales and tiles the frames', () => {
    assert.equal(buildTileFilter({ columns: 8, rows: 1 }), 'scale=260:-2,tile=8x1')
    assert.equal(
        buildTileFilter({ crop: '560:460:580:420', width: 200, columns: 4, rows: 3 }),
        'crop=560:460:580:420,scale=200:-2,tile=4x3'
    )
    assert.throws(() => buildTileFilter({ crop: '560x460', columns: 1, rows: 1 }), /width:height:x:y/)
    assert.throws(() => buildTileFilter({ crop: '1:2:3:4,drawtext=x', columns: 1, rows: 1 }), RangeError)
})

/**
 * The capture takes one screenshot per frame over adb and hands the series to ffmpeg.
 */
test('contact sheet is built from adb screenshots', async (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'blinkenstar-shots-test-'))
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }))

    const adbBin = fakeTool(directory, 'fake-adb', "log('adb ' + args.join(' '))\nprocess.stdout.write('PNG-FRAME')")
    const ffmpegBin = fakeTool(directory, 'fake-ffmpeg', "log('ffmpeg ' + JSON.stringify(args))\nfs.writeFileSync(args.at(-1), 'SHEET')")
    const outputDir = path.join(directory, 'out')
    fs.mkdirSync(outputDir)
    // Frames of an earlier capture with the same name must not end up in the new sheet.
    fs.mkdirSync(path.join(outputDir, 'shots-demo'))
    fs.writeFileSync(path.join(outputDir, 'shots-demo', 'frame-099.png'), 'OLD')

    const sheet = await captureContactSheet({
        name: 'demo',
        count: 5,
        intervalMs: 0,
        columns: 3,
        crop: '10:20:30:40',
        outputDir,
        adbBin,
        ffmpegBin
    })

    assert.equal(sheet, path.join(outputDir, 'demo-sheet.jpg'))
    assert.equal(fs.readFileSync(sheet, 'utf8'), 'SHEET')
    assert.deepEqual(fs.readdirSync(path.join(outputDir, 'shots-demo')).sort(), [
        'frame-000.png',
        'frame-001.png',
        'frame-002.png',
        'frame-003.png',
        'frame-004.png'
    ])
    assert.equal(fs.readFileSync(path.join(outputDir, 'shots-demo', 'frame-004.png'), 'utf8'), 'PNG-FRAME')

    const calls = fs.readFileSync(path.join(directory, 'calls.log'), 'utf8').trim().split('\n')
    assert.deepEqual(calls.slice(0, 5), new Array(5).fill('adb exec-out screencap -p'))
    const ffmpegArgs = JSON.parse(calls[5].slice('ffmpeg '.length))
    assert.equal(ffmpegArgs[ffmpegArgs.indexOf('-i') + 1], path.join(outputDir, 'shots-demo', 'frame-%03d.png'))
    // Five frames in three columns need two rows.
    assert.equal(ffmpegArgs[ffmpegArgs.indexOf('-vf') + 1], 'crop=10:20:30:40,scale=260:-2,tile=3x2')
    assert.equal(ffmpegArgs.at(-1), sheet)
})

/**
 * A failing ffmpeg run is reported with its own message.
 */
test('contact sheet reports an ffmpeg failure', async (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'blinkenstar-shots-test-'))
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }))

    const adbBin = fakeTool(directory, 'fake-adb', "process.stdout.write('PNG-FRAME')")
    const ffmpegBin = fakeTool(directory, 'fake-ffmpeg', "console.error('Invalid data found')\nprocess.exit(1)")

    await assert.rejects(
        () => captureContactSheet({ name: 'broken', count: 1, intervalMs: 0, outputDir: directory, adbBin, ffmpegBin, crop: null }),
        /ffmpeg failed: Invalid data found/
    )
})
