import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'

import { resolveRepoRoot } from '../scripts/lib/bench-io.mjs'
import { compareResults, formatComparison, loadFirmware, readVersion, runScenario, withVersion } from '../scripts/lib/power-simulation.mjs'

/*
 * The scenarios with a signal on the audio input and the built-in text, for the released firmware and
 * firmware 1.1. While a transfer runs, firmware 1.2 keeps its CPU awake, so the signal is received under
 * the conditions it was received under before; it sleeps again once the input is quiet.
 */

const repoRoot = resolveRepoRoot()
const release = loadFirmware(path.join(repoRoot, 'firmware', 'dist', 'release', 'firmware_en.hex'))
const original = loadFirmware(path.join(repoRoot, 'firmware', 'bench', 'reference', 'firmware_v1.1_en.hex'))
// Firmware 1.1 with the version number of the released firmware in its built-in text, see withVersion():
// the board is empty before a transfer and scrolls that text.
const reference = withVersion(original, readVersion(release).version)

/**
 * Find a stretch of a scenario result by name.
 *
 * @param {object} result Result of runScenario().
 * @param {string} name Name of the stretch.
 * @returns {object} Figures of the stretch.
 */
function phase(result, name) {
    const found = result.phases.find((candidate) => candidate.name === name)
    assert.ok(found, `expected a stretch called ${name}`)
    return found
}

/**
 * Run a transfer with both firmware images and check what they have in common.
 *
 * @param {'auto'|'fast'|'compatible'} mode Signal to play.
 * @param {'fast'|'compatible'} [storedBy=mode] Protocol that has to store the library.
 * @returns {{now: object, before: object}} Results of the released firmware and of firmware 1.1.
 */
function transferWithBoth(mode, storedBy = mode) {
    const options = { mode, seconds: 2 }
    const now = runScenario('transfer', release, options)
    const before = runScenario('transfer', reference, options)

    assert.equal(now.ok, true, JSON.stringify(now.checks))
    assert.equal(before.ok, true, JSON.stringify(before.checks))
    assert.equal(now.storedBy, storedBy)
    assert.equal(before.storedBy, storedBy)

    // The same bytes go to the same EEPROM addresses in the same order, and the matrix shows the same.
    const comparison = compareResults(now, before)
    assert.equal(comparison.ok, true, JSON.stringify(comparison))
    assert.ok(comparison.eeprom.count > 0)
    assert.equal(
        now.phases.reduce((sum, stretch) => sum + stretch.eepromWrites, 0),
        comparison.eeprom.count
    )

    // While a tone is on the input the CPU does not sleep, so the signal is received under the
    // conditions of firmware 1.1. In the silent parts of the playback it sleeps as it does without a signal.
    assert.ok(phase(now, 'signal').awake > 0.99, `awake ${phase(now, 'signal').awake} during the signal`)
    assert.equal(phase(before, 'signal').awake, 1)
    // Both hear the same signal; a stretch ends with the instruction that is running, a few cycles late.
    assert.ok(Math.abs(phase(now, 'signal').seconds - phase(before, 'signal').seconds) < 1e-5)
    for (const silence of now.phases.filter((stretch) => stretch.name === 'silence')) {
        assert.ok(silence.awake < 0.6, `awake ${silence.awake} in the silent parts`)
    }

    // Quiet input before and after the transfer: the CPU sleeps between its interrupts.
    assert.ok(phase(now, 'after').awake < 0.6, `awake ${phase(now, 'after').awake} after the transfer`)
    assert.equal(phase(before, 'after').awake, 1)
    return { now, before }
}

/**
 * The old protocol decides by the size of sample differences; it gets the CPU conditions of firmware 1.1.
 */
test('released firmware stays awake for a transfer with the old protocol and stores it like 1.1', () => {
    const { now } = transferWithBoth('compatible')

    // The playback starts with a second and a half of silence.
    assert.ok(phase(now, 'silence').seconds > 1 && phase(now, 'signal').seconds > 4)
})

/**
 * The fast protocol keeps the CPU awake as well: its signal is loud enough for the slow demodulator to
 * notice, and from the first accepted block on the transfer itself holds the CPU awake.
 */
test('released firmware stays awake for a fast transfer and stores it like 1.1', () => {
    const { now } = transferWithBoth('fast')

    // The fast signal has no silent part.
    assert.deepEqual(
        now.phases.map((stretch) => stretch.name),
        ['start', 'signal', 'storing', 'after']
    )
    assert.ok(phase(now, 'signal').seconds > 1.5)
})

/**
 * The signal of the web editor: the fast part, a pause, the old signals. The fast part is stored, and
 * the CPU stays awake for the tones that follow although nothing more is taken from them.
 */
test('released firmware takes the combined signal like 1.1', () => {
    const { now } = transferWithBoth('auto', 'fast')

    assert.deepEqual(
        now.phases.map((stretch) => stretch.name),
        ['start', 'signal', 'silence', 'storing', 'after']
    )
    assert.ok(phase(now, 'silence').seconds > 2 && phase(now, 'signal').seconds > 6)
})

/**
 * The text of an empty board runs once around, which takes it across the end of the text and back to
 * its start.
 */
test('released firmware scrolls the text of an empty board like 1.1 with the same version number', () => {
    const now = runScenario('empty', release)
    const before = runScenario('empty', reference)

    assert.equal(now.ok, true, JSON.stringify(now.checks))
    assert.equal(before.ok, true, JSON.stringify(before.checks))
    assert.ok(phase(now, 'scrolling').awake < 0.6)

    const comparison = compareResults(now, before)
    assert.equal(comparison.ok, true, JSON.stringify(comparison))
    assert.ok(comparison.display.count > 200, `${comparison.display.count} pictures`)
    assert.ok(comparison.display.largestShiftMs < 2.1, `${comparison.display.largestShiftMs} ms`)
    assert.match(
        formatComparison(comparison, 'old.hex'),
        /SAME behaviour as old\.hex: \d+ pictures on the matrix, the same, at most \d\.\d ms apart; no EEPROM writes/
    )

    // With its own number firmware 1.1 scrolls another text: the font is proportional, so the pictures
    // differ from the digit on. That is why the comparison writes the same number into both images.
    const unchanged = compareResults(now, runScenario('empty', original))
    assert.equal(unchanged.ok, false)
    assert.ok(unchanged.display.firstDifference > 0, `first difference at picture ${unchanged.display.firstDifference}`)
})
