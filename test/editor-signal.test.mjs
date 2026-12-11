import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createRandom } from '../scripts/lib/adc-channel.mjs'
import { createEditorLibrary, createEditorTransfer, loadEditor, quietly } from '../scripts/lib/editor-signal.mjs'
import { PAGE_BYTES, buildStorageImage, encodeFastBlocks } from '../scripts/lib/fast-transfer.mjs'
import { planEntryPages } from '../scripts/lib/transfer-verify.mjs'

/**
 * Minimal stand-ins for the two Immutable collections the editor's transfer code is given.
 */
const fakeImmutable = {
    /**
     * Create a keyed collection.
     *
     * @param {Array<[string, object]>} pairs Key and value pairs.
     * @returns {Map<string, object>} Collection with a values() iterator.
     */
    Map: (pairs) => new Map(pairs),
    /**
     * Create a list.
     *
     * @param {number[]} values List contents.
     * @returns {number[]} The same values.
     */
    List: (values) => values
}

/**
 * Encode an animation the way the editor stores it: two header bytes, two metadata bytes, payload. The
 * stand-in marks the spelling for older firmware by writing texts in lower case.
 *
 * @param {object} animation Animation in the shape of the editor's store.
 * @param {boolean} [compatible=false] True for the spelling older firmware receives.
 * @returns {number[]} Stored bytes.
 */
function encodeAnimation(animation, compatible = false) {
    const text = compatible ? String(animation.text).toLowerCase() : animation.text
    const payload = animation.type === 'text' ? [...text].map((character) => character.charCodeAt(0)) : [...animation.animation.data]
    return [((animation.type === 'text' ? 1 : 2) << 4) | (payload.length >> 8), payload.length & 0xff, 0, 0, ...payload]
}

/**
 * Create a stand-in for the loaded editor modules whose signal marks its three parts with 1, 0 and 2.
 *
 * @returns {object} Object in the shape loadEditor() returns.
 */
function fakeEditor() {
    return {
        Modem: { prototype: { encodeAnimation } },
        signal: {
            FALLBACK_PAUSE_SECONDS: 0.001,
            /**
             * Build a marked signal: 100 samples "fast", 48 samples pause, 200 samples "old protocol".
             *
             * @returns {{samples: Float32Array, fastSamples: number}} Signal and the length of its fast part.
             */
            createTransferSignal: () => {
                console.log('the editor modems are chatty')
                const samples = new Float32Array(348)
                samples.fill(1, 0, 100)
                samples.fill(2, 148)
                return { samples, fastSamples: 100 }
            }
        },
        immutable: fakeImmutable
    }
}

/**
 * The editor's modems log every animation; the bench output stays readable without that.
 */
test('quietly silences console.log and restores it afterwards', () => {
    const original = console.log

    assert.equal(
        quietly(() => {
            console.log('this must not show up in the test output')
            return 42
        }),
        42
    )
    assert.equal(console.log, original)
    assert.throws(() =>
        quietly(() => {
            throw new Error('boom')
        })
    )
    assert.equal(console.log, original)
})

/**
 * The editor library mixes texts and pixel animations and fills exactly the requested pages.
 */
test('editor library alternates texts and animations that fill the planned pages', () => {
    const library = createEditorLibrary(40, fakeImmutable, createRandom(5))
    const animations = [...library.values()]
    const plan = planEntryPages(40)

    assert.equal(animations.length, plan.length)
    animations.forEach((animation, index) => {
        assert.equal(animation.sortOrder, index)
        assert.equal(animation.type, index % 2 === 0 ? 'text' : 'pixel')
        const stored = encodeAnimation(animation)
        assert.equal(Math.ceil(stored.length / PAGE_BYTES), plan[index], `entry ${index}`)
        // No entry ends on a page boundary, see createTextLibrary().
        assert.notEqual(stored.length % PAGE_BYTES, 0)
        if (animation.type === 'pixel') {
            assert.equal(animation.animation.data.length, animation.animation.frames * 8)
            assert.equal(animation.animation.length, animation.animation.frames)
        }
    })
    assert.deepEqual(
        [...library.keys()],
        animations.map((animation) => animation.id)
    )
})

/**
 * The bench can play the editor's complete signal or one of its parts.
 */
test('editor transfer exposes the complete signal and its parts', () => {
    const editor = fakeEditor()
    const auto = createEditorTransfer(editor, { mode: 'auto', pages: 6 }, createRandom(1))
    const fast = createEditorTransfer(editor, { mode: 'fast', pages: 6 }, createRandom(1))
    const compatible = createEditorTransfer(editor, { mode: 'compatible', pages: 6 }, createRandom(1))

    assert.equal(auto.samples.length, 348)
    assert.equal(auto.fastSeconds, 100 / 48000)
    assert.ok(fast.samples.length === 100 && fast.samples.every((sample) => sample === 1))
    assert.ok(compatible.samples.length === 200 && compatible.samples.every((sample) => sample === 2))
    assert.equal(compatible.fastSeconds, 0)

    // Both parts of the editor's signal carry the same library, in sort order, each in its own spelling.
    assert.equal(auto.fastEntries.length, auto.compatibleEntries.length)
    assert.equal(String.fromCharCode(...auto.fastEntries[0].subarray(4, 5)), 'T')
    assert.equal(String.fromCharCode(...auto.compatibleEntries[0].subarray(4, 5)), 't')
    assert.deepEqual(auto.fastEntries[1], auto.compatibleEntries[1])
    assert.deepEqual(
        auto.fastEntries.map((entry) => Math.ceil(entry.length / PAGE_BYTES)),
        [2, 1, 3]
    )
    assert.ok(auto.fastEntries.every((entry) => entry instanceof Uint8Array))
    assert.deepEqual(auto.fastEntries, fast.fastEntries)
})

/**
 * A wrong path is reported before Babel is started.
 */
test('loading the editor refuses a directory without its transfer code', (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'blinkenstar-editor-test-'))
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }))

    assert.throws(() => loadEditor(directory), /is not a web editor checkout with the fast transfer/)
    assert.deepEqual(fs.readdirSync(directory), [])
})

/**
 * With a checkout of the web editor at hand, its encoder is compared with the bench encoder. Set
 * BLINKENSTAR_WEBEDIT_DIR to the checkout (with its dependencies installed) to run this.
 */
test(
    'web editor and bench encoder produce the same blocks',
    { skip: process.env.BLINKENSTAR_WEBEDIT_DIR ? false : 'BLINKENSTAR_WEBEDIT_DIR is not set' },
    () => {
        const editorDir = path.resolve(process.env.BLINKENSTAR_WEBEDIT_DIR)
        const editor = loadEditor(editorDir)
        const transfer = createEditorTransfer(editor, { mode: 'auto', pages: 40 }, createRandom(8))

        // Loading leaves nothing behind in the checkout.
        assert.deepEqual(
            fs.readdirSync(editorDir).filter((name) => name.startsWith('.tmp-blinken-bench-')),
            []
        )

        const editorImage = editor.fast.buildStorageImage(transfer.fastEntries.map((entry) => [...entry]))
        const benchImage = buildStorageImage(transfer.fastEntries)
        assert.deepEqual([...editorImage.keys()], [...benchImage.keys()])
        for (const [page, data] of benchImage) {
            assert.deepEqual([...editorImage.get(page)], [...data], `page ${page}`)
        }

        const editorBlocks = editor.fast.encodeBlocks(editorImage, 0x2468).map((block) => Buffer.from(block).toString('hex'))
        const benchBlocks = encodeFastBlocks(benchImage, 0x2468).map((block) => Buffer.from(block).toString('hex'))
        assert.deepEqual(editorBlocks, benchBlocks)

        assert.equal(editor.signal.FALLBACK_PAUSE_SECONDS, 1)
        assert.ok(transfer.fastSeconds > 5 && transfer.fastSeconds < 15)
    }
)
