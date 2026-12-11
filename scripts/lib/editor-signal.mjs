import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'

import { SAMPLE_RATE } from './bench-io.mjs'
import { PAGE_BYTES } from './fast-transfer.mjs'
import { planEntryPages } from './transfer-verify.mjs'

/*
 * Lets the bench play exactly the signal the web editor produces: the editor's transfer code is compiled
 * from a checkout of Sternenlabor/Blinkenstar-Webedit with the editor's own Babel setup and loaded here.
 * The checkout needs its dependencies installed (npm install).
 */

const TEXT_CHARACTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 '
const SERVICES = ['modem', 'modemLegacy', 'modemFast', 'audioSamples', 'transferSignal']

/**
 * Run a callback with console.log switched off; the editor's modems log every animation they encode.
 *
 * @template T
 * @param {() => T} callback Work to run quietly.
 * @returns {T} Result of the callback.
 */
export function quietly(callback) {
    const original = console.log
    console.log = () => {}
    try {
        return callback()
    } finally {
        console.log = original
    }
}

/**
 * Compile and load the transfer code of a web editor checkout.
 *
 * @param {string} editorDir Path of the Blinkenstar-Webedit checkout.
 * @returns {{Modem: Function, ModemLegacy: Function, ModemFast: Function, fast: object, signal: object, immutable: object}} The editor's modems, its signal builder and the Immutable library it uses.
 */
export function loadEditor(editorDir) {
    if (!fs.existsSync(path.join(editorDir, 'src', 'Services', 'transferSignal.ts'))) {
        throw new Error(`${editorDir} is not a web editor checkout with the fast transfer (src/Services/transferSignal.ts is missing)`)
    }

    // The compiled files have to live inside the checkout so they find lodash and immutable.
    const outDir = fs.mkdtempSync(path.join(editorDir, '.tmp-blinken-bench-'))
    const serviceDir = path.join(outDir, 'src', 'Services')
    fs.mkdirSync(serviceDir, { recursive: true })

    /**
     * Compile one TypeScript source file of the editor to CommonJS.
     *
     * @param {string} source Path relative to the checkout.
     * @param {string} outFile Absolute output path.
     */
    const compile = (source, outFile) => {
        execFileSync('npx', ['babel', source, '--out-file', outFile, '--presets', '@babel/preset-env,@babel/preset-typescript'], {
            cwd: editorDir
        })
    }

    try {
        for (const name of SERVICES) {
            compile(`src/Services/${name}.ts`, path.join(serviceDir, `${name}.js`))
        }
        compile('src/animationOrder.ts', path.join(outDir, 'src', 'animationOrder.js'))
        // Since version 1.5.0 the modems spell texts with the editor's copy of the font table.
        if (fs.existsSync(path.join(editorDir, 'src', 'font.ts'))) {
            compile('src/font.ts', path.join(outDir, 'src', 'font.js'))
            fs.copyFileSync(path.join(editorDir, 'src', 'font.json'), path.join(outDir, 'src', 'font.json'))
        }
        fs.copyFileSync(path.join(editorDir, 'src', 'Services', 'transferProgress.js'), path.join(serviceDir, 'transferProgress.js'))

        const require = createRequire(path.join(editorDir, 'package.json'))
        return quietly(() => {
            const fast = require(path.join(serviceDir, 'modemFast.js'))
            return {
                Modem: require(path.join(serviceDir, 'modem.js')).default,
                ModemLegacy: require(path.join(serviceDir, 'modemLegacy.js')).default,
                ModemFast: fast.default,
                fast,
                signal: require(path.join(serviceDir, 'transferSignal.js')),
                immutable: require('immutable')
            }
        })
    } finally {
        // Everything is loaded into memory by now.
        fs.rmSync(outDir, { recursive: true, force: true })
    }
}

/**
 * Create a library of texts and pixel animations in the shape the editor's store holds them.
 *
 * @param {number} pages Data pages to fill.
 * @param {{Map: Function, List: Function}} immutable The editor's Immutable library.
 * @param {() => number} [random=Math.random] Random source returning values in [0, 1).
 * @returns {object} Immutable Map of animations by id.
 */
export function createEditorLibrary(pages, immutable, random = Math.random) {
    const { Map, List } = immutable

    return Map(
        planEntryPages(pages).map((entryPages, sortOrder) => {
            const id = `bench-${sortOrder}`
            const base = { id, name: id, sortOrder, delay: 0, repeat: 0, direction: 0 }

            if (sortOrder % 2 === 0) {
                // Stay 1..20 bytes short of the page boundary, like createTextLibrary().
                const length = entryPages * PAGE_BYTES - 4 - 1 - Math.floor(random() * 20)
                const characters = Array.from({ length }, () => TEXT_CHARACTERS[Math.floor(random() * TEXT_CHARACTERS.length)])
                characters[0] = 'T'
                return [
                    id,
                    {
                        ...base,
                        type: 'text',
                        text: characters.join(''),
                        speed: 13,
                        animation: { data: List(new Array(8).fill(0)), frames: 1, currentFrame: 0, length: 1 }
                    }
                ]
            }

            // 4 header bytes and 8 bytes per frame: 4n - 1 frames end four bytes short of n pages.
            const frames = 4 * entryPages - 1
            const data = Array.from({ length: frames * 8 }, () => Math.floor(random() * 256))
            return [id, { ...base, type: 'pixel', speed: 10, animation: { data: List(data), frames, currentFrame: 0, length: frames } }]
        })
    )
}

/**
 * Build one transfer with the editor's code, in the shape verifyTransfer() expects.
 *
 * @param {ReturnType<typeof loadEditor>} editor Loaded editor modules.
 * @param {{mode: string, pages: number}} options Parsed options, see parseVerifyArgs().
 * @param {() => number} [random=Math.random] Random source returning values in [0, 1).
 * @returns {{samples: Float32Array, fastEntries: Uint8Array[], compatibleEntries: Uint8Array[], fastSeconds: number}} Signal, the stored bytes of the library and the length of the fast part.
 */
export function createEditorTransfer(editor, options, random = Math.random) {
    const library = createEditorLibrary(options.pages, editor.immutable, random)
    const { samples, fastSamples } = quietly(() => editor.signal.createTransferSignal(library))
    const pause = Math.round(editor.signal.FALLBACK_PAUSE_SECONDS * SAMPLE_RATE)
    const animations = [...library.values()].sort((a, b) => a.sortOrder - b.sortOrder)
    /**
     * The bytes the board stores for the library after one part of the signal.
     *
     * @param {boolean} compatible True for the part older firmware receives, which spells texts in ASCII.
     * @returns {Uint8Array[]} One byte array per entry, in sort order.
     */
    const encode = (compatible) =>
        quietly(() => animations.map((animation) => Uint8Array.from(editor.Modem.prototype.encodeAnimation(animation, compatible))))
    // The editor always builds the complete signal; the bench can still play its two parts on their own.
    const played =
        options.mode === 'fast'
            ? samples.subarray(0, fastSamples)
            : options.mode === 'compatible'
              ? samples.subarray(fastSamples + pause)
              : samples

    return {
        samples: played,
        fastEntries: encode(false),
        compatibleEntries: encode(true),
        fastSeconds: options.mode === 'compatible' ? 0 : fastSamples / SAMPLE_RATE
    }
}
