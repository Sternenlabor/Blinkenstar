import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'

import { resolveRepoRoot } from '../scripts/lib/bench-io.mjs'
import { INDEX_PAGES, PAGE_BYTES } from '../scripts/lib/fast-transfer.mjs'
import { EEPROM_BYTES, FLASH_BYTES } from '../scripts/lib/firmware-sim.mjs'
import {
    DEFAULT_TOLERANCE_MS,
    SCENARIOS,
    TRANSITION_SECONDS,
    TYPICAL_CURRENT_MA,
    compareEvents,
    compareResults,
    createLibraryImage,
    estimateCurrent,
    formatComparison,
    formatCurrent,
    formatResult,
    loadFirmware,
    readVersion,
    resolveOptions,
    runPowerSimulation,
    runScenario,
    stablePictures,
    withVersion
} from '../scripts/lib/power-simulation.mjs'

/*
 * The released firmware and firmware 1.1 run through the same everyday scenarios in the board model.
 * The power-saving changes of 1.2 have to show in the figures, and nothing else may change: the matrix
 * shows the same pictures and the EEPROM gets the same writes. The transfer scenarios are in
 * power-simulation-transfer.test.mjs so the two files run side by side.
 */

const repoRoot = resolveRepoRoot()
const releaseHex = path.join(repoRoot, 'firmware', 'dist', 'release', 'firmware_en.hex')
const referenceHex = path.join(repoRoot, 'firmware', 'bench', 'reference', 'firmware_v1.1_en.hex')
const releaseFlash = loadFirmware(releaseHex)
// Firmware 1.1 with the version number of the released firmware in its built-in text, see withVersion().
const referenceFlash = withVersion(loadFirmware(referenceHex), readVersion(releaseFlash).version)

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
 * The estimate weighs every consumer with the share of the time it was on.
 */
test('current estimate adds up the consumers by their share of the time', () => {
    const off = { awake: 0, idle: 0, powerDown: 1, adc: 0, bias: 0, comparator: 0 }
    const busy = { awake: 1, idle: 0, powerDown: 0, adc: 1, bias: 1, comparator: 1 }
    const halfAsleep = { awake: 0.5, idle: 0.5, powerDown: 0, adc: 1, bias: 1, comparator: 0 }
    const { active, idle, powerDown, adc, bias, comparator } = TYPICAL_CURRENT_MA

    assert.equal(estimateCurrent(off), powerDown)
    assert.ok(Math.abs(estimateCurrent(busy) - (active + adc + bias + comparator)) < 1e-12)
    assert.ok(Math.abs(estimateCurrent(halfAsleep) - ((active + idle) / 2 + adc + bias)) < 1e-12)
    assert.equal(estimateCurrent(busy, { active: 1, idle: 0, powerDown: 0, adc: 0, comparator: 0, bias: 0 }), 1)

    assert.equal(formatCurrent(2.014), '2.01 mA')
    assert.equal(formatCurrent(0.0002), '0.2 µA')
})

/**
 * Scenario options are completed and checked before a simulation starts.
 */
test('scenario options get defaults and are checked', () => {
    assert.deepEqual(resolveOptions('playback'), { pages: 6, seed: 3, seconds: SCENARIOS.playback.seconds, mode: 'auto' })
    assert.deepEqual(resolveOptions('transfer', { pages: 3, seed: 9, seconds: 1, mode: 'fast' }), {
        pages: 3,
        seed: 9,
        seconds: 1,
        mode: 'fast'
    })
    assert.throws(() => resolveOptions('nap'), /unknown scenario nap; known scenarios: playback, empty, transfer, buttons, shutdown/)
    assert.throws(() => resolveOptions('playback', { pages: 0 }), /between 1 and 248 pages/)
    assert.throws(() => resolveOptions('playback', { seconds: 0 }), /length above zero/)
    assert.throws(() => resolveOptions('transfer', { mode: 'slow' }), /auto, fast or compatible/)
    assert.throws(() => loadFirmware(path.join(repoRoot, 'no-such-image.hex')), /Missing firmware image/)
})

/**
 * A stored library is laid out as the firmware expects it; the rest of the EEPROM stays erased.
 */
test('library image holds the index, the entries and erased pages', () => {
    const image = createLibraryImage(6, 3)

    assert.equal(image.length, EEPROM_BYTES)
    // Six pages are three entries of two, one and three pages, see ENTRY_PAGE_PATTERN.
    assert.deepEqual([...image.subarray(0, 5)], [3, 0, 2, 3, 0])
    // Every entry is a text: type 1 in the upper half of its first byte.
    for (const startPage of [0, 2, 3]) {
        assert.equal(image[(INDEX_PAGES + startPage) * PAGE_BYTES] >> 4, 1)
    }
    assert.ok(image.subarray((INDEX_PAGES + 6) * PAGE_BYTES).every((byte) => byte === 0xff))
    assert.deepEqual(createLibraryImage(6, 3), image)
    assert.notDeepEqual(createLibraryImage(6, 4), image)
})

/**
 * Two runs behave the same when the same things happen in the same order at about the same time.
 */
test('event lists are compared by content, order and time', () => {
    const limits = { seconds: 10, referenceSeconds: 10, toleranceMs: 25 }
    /**
     * What has to be equal in the test events.
     *
     * @param {{frame: string}} event Event.
     * @returns {string} Its content.
     */
    const key = (event) => event.frame
    const reference = [
        { seconds: 1, frame: 'a' },
        { seconds: 2, frame: 'b' },
        { seconds: 3, frame: 'c' }
    ]
    /**
     * Copy the reference events with a time shift.
     *
     * @param {number} shift Shift in seconds.
     * @returns {Array<{seconds: number, frame: string}>} Shifted events.
     */
    const shifted = (shift) => reference.map((event) => ({ ...event, seconds: event.seconds + shift }))

    assert.deepEqual(compareEvents(reference, reference, key, limits), { count: 3, same: true, firstDifference: null, largestShiftMs: 0 })

    const late = compareEvents(shifted(0.01), reference, key, limits)
    assert.equal(late.same, true)
    assert.ok(Math.abs(late.largestShiftMs - 10) < 1e-6)
    assert.equal(compareEvents(shifted(0.03), reference, key, limits).same, false)

    const changed = compareEvents([reference[0], { seconds: 2, frame: 'x' }, reference[2]], reference, key, limits)
    assert.deepEqual([changed.same, changed.firstDifference], [false, 1])

    // An event the other run had no time left for is not a difference; a missing one in the middle is.
    const atTheEnd = [...reference, { seconds: 9.99, frame: 'd' }]
    assert.equal(compareEvents(atTheEnd, reference, key, limits).same, true)
    assert.equal(compareEvents(reference, atTheEnd, key, limits).same, true)
    const earlier = compareEvents([...reference, { seconds: 5, frame: 'd' }], reference, key, limits)
    assert.deepEqual([earlier.same, earlier.firstDifference], [false, 3])
    assert.equal(compareEvents([...atTheEnd, { seconds: 9.995, frame: 'e' }], reference, key, limits).same, false)
    assert.deepEqual(compareEvents([], [], key, limits), { count: 0, same: true, firstDifference: null, largestShiftMs: 0 })
})

/**
 * The firmware changes its picture while the matrix is being scanned, so one scan can show columns of
 * two pictures. Where that happens differs from build to build and is not part of the comparison.
 */
test('pictures of a single refresh are left out of a comparison', () => {
    const frames = [
        { seconds: 1, frame: 'aa' },
        { seconds: 1.086, frame: 'ab' },
        { seconds: 1.088, frame: 'bb' },
        { seconds: 1.174, frame: 'bc' },
        { seconds: 1.176, frame: 'bb' },
        { seconds: 1.26, frame: 'cc' },
        { seconds: 1.261, frame: 'dd' }
    ]

    // The torn pictures go, the picture that came back after one stays once, the last picture stays.
    assert.deepEqual(
        stablePictures(frames).map(({ seconds, frame }) => `${seconds} ${frame}`),
        ['1 aa', '1.088 bb', '1.261 dd']
    )
    assert.deepEqual(stablePictures([]), [])
    // One refresh of the matrix takes 2.05 ms; a picture that stays for two is a picture.
    assert.ok(TRANSITION_SECONDS > 0.00205 && TRANSITION_SECONDS < 0.0041)

    const torn = { seconds: 5, frames, writes: [] }
    const clean = { seconds: 5, frames: stablePictures(frames), writes: [] }
    const comparison = compareResults(torn, clean)
    assert.deepEqual([comparison.ok, comparison.display.count, comparison.display.transitions], [true, 3, [4, 0]])
    assert.match(
        formatComparison(comparison, 'old.hex'),
        /3 pictures on the matrix, the same, at most 0\.0 ms apart \(4 and 0 pictures of a single refresh left out\); no EEPROM writes/
    )
})

/**
 * Two versions scroll different texts on an empty board. The comparison gives both the same number.
 */
test('the version number is read from the built-in text and can be replaced', () => {
    const reference = loadFirmware(referenceHex)

    assert.equal(readVersion(releaseFlash).version, '1.3')
    assert.equal(readVersion(reference).version, '1.1')
    assert.equal(
        String.fromCharCode(...reference.subarray(readVersion(reference).offset - 1, readVersion(reference).offset + 17)),
        'v1.1 - Blinkenstar'
    )

    // One byte of the text changes, nothing else.
    assert.equal(readVersion(referenceFlash).version, '1.3')
    assert.equal(referenceFlash.length, reference.length)
    assert.equal(referenceFlash.filter((byte, index) => byte !== reference[index]).length, 1)
    assert.equal(readVersion(loadFirmware(referenceHex)).version, '1.1')

    // A number of another length would move the rest of the text; an image without the text has no version.
    assert.equal(withVersion(reference, '1.10'), null)
    assert.equal(withVersion(reference, 'x.y'), null)
    assert.equal(readVersion(new Uint8Array(FLASH_BYTES)), null)
    assert.equal(withVersion(new Uint8Array(FLASH_BYTES), '1.2'), null)
})

/**
 * The comparison looks at the matrix, the EEPROM and the protocol that stored a transfer.
 */
test('results are compared by pictures, EEPROM writes and storing protocol', () => {
    const result = {
        seconds: 5,
        frames: [{ seconds: 1, frame: '00ff' }],
        writes: [{ seconds: 2, address: 256, data: [1, 2] }],
        storedBy: 'fast'
    }

    const same = compareResults(result, result)
    assert.equal(same.ok, true)
    assert.match(
        formatComparison(same, 'old.hex'),
        /^ {2}SAME behaviour as old\.hex: 1 pictures on the matrix, the same, at most 0\.0 ms apart; 1 EEPROM writes, the same/
    )

    const otherData = compareResults(result, { ...result, writes: [{ seconds: 2, address: 256, data: [1, 3] }] })
    assert.deepEqual([otherData.ok, otherData.display.same, otherData.eeprom.same], [false, true, false])
    assert.match(formatComparison(otherData, 'old.hex'), /DIFFERENT behaviour as old\.hex: .*EEPROM writes differ from number 1 on/)

    const otherProtocol = compareResults(result, { ...result, storedBy: 'compatible' })
    assert.equal(otherProtocol.ok, false)
    assert.match(formatComparison(otherProtocol, 'old.hex'), /stored by a different protocol/)

    const quiet = compareResults({ ...result, writes: [] }, { ...result, writes: [] }, DEFAULT_TOLERANCE_MS)
    assert.match(formatComparison(quiet, 'old.hex'), /no EEPROM writes/)

    // The same pictures too far apart in time are a difference as well.
    const late = compareResults(result, { ...result, frames: [{ seconds: 1.03, frame: '00ff' }] })
    assert.deepEqual([late.ok, late.display.firstDifference], [false, null])
    assert.match(
        formatComparison(late, 'old.hex'),
        /DIFFERENT behaviour as old\.hex: 1 pictures on the matrix, the same, but up to 30\.0 ms apart;/
    )
    assert.equal(compareResults(result, { ...result, frames: [{ seconds: 1.03, frame: '00ff' }] }, 50).ok, true)
})

/**
 * Everyday operation: the CPU of firmware 1.2 sleeps between its interrupts, and the matrix shows the
 * same pictures at the same moments as with firmware 1.1.
 */
test('released firmware sleeps while it plays and shows what firmware 1.1 showed', () => {
    const options = { seconds: 3 }
    const release = runScenario('playback', releaseFlash, options)
    const reference = runScenario('playback', referenceFlash, options)
    const playing = phase(release, 'playing')
    const before = phase(reference, 'playing')

    assert.equal(release.ok, true, JSON.stringify(release.checks))
    assert.equal(reference.ok, true, JSON.stringify(reference.checks))

    // Firmware 1.1 never sleeps and leaves the analog comparator on.
    assert.equal(before.awake, 1)
    assert.equal(before.comparator, 1)
    assert.ok(playing.awake > 0.3 && playing.awake < 0.6, `awake ${playing.awake}`)
    assert.ok(Math.abs(playing.awake + playing.idle - 1) < 1e-9)
    assert.equal(playing.comparator, 0)
    // The receiver keeps listening in both: ADC and bias divider stay on.
    for (const figures of [playing, before]) {
        assert.ok(figures.adc > 0.999 && figures.bias > 0.999)
        assert.equal(figures.powerDown, 0)
    }
    assert.ok(Math.abs(playing.conversions - before.conversions) <= 1)
    assert.ok(before.current - playing.current > 0.8, `${before.current} mA before, ${playing.current} mA now`)

    const comparison = compareResults(release, reference)
    assert.equal(comparison.ok, true, JSON.stringify(comparison))
    assert.ok(comparison.display.count > 20)
    // A picture changes with the display refresh it is prepared for, in both versions.
    assert.ok(comparison.display.largestShiftMs < 2.1, `${comparison.display.largestShiftMs} ms`)
    assert.ok(Math.abs(playing.refreshes - before.refreshes) <= 1)
    assert.ok(Math.abs(playing.litLeds - before.litLeds) < 0.01)

    const lines = formatResult(release, 'firmware_en.hex')
    assert.equal(lines[0], 'playback: firmware_en.hex')
    assert.match(lines[1], /stretch +time +awake +idle +stopped +ADC +bias +compar\. +LEDs lit +MCU and input/)
    assert.match(lines[3], /^ {2}playing +3\.00 s +\d+\.\d % +\d+\.\d % +0\.0 % +100\.0 % +100\.0 % +0\.0 % +\d\.\d\d +\d\.\d\d mA$/)
    assert.match(lines.at(-1), /^ {2}OK {3}the matrix shows the stored text \(\d+ pictures\)$/)
})

/**
 * Switched off, firmware 1.1 kept the ADC, the comparator and the bias divider of the audio input
 * powered. Firmware 1.2 stops them, and comes back exactly as before.
 */
test('released firmware powers the audio input down while the board is off', () => {
    const options = { seconds: 2 }
    const release = runScenario('shutdown', releaseFlash, options)
    const reference = runScenario('shutdown', referenceFlash, options)
    const off = phase(release, 'off')
    const before = phase(reference, 'off')

    assert.equal(release.ok, true, JSON.stringify(release.checks))
    assert.equal(reference.ok, true, JSON.stringify(reference.checks))

    for (const figures of [off, before]) {
        assert.ok(figures.powerDown > 0.9999, `stopped ${figures.powerDown}`)
        assert.equal(figures.refreshes, 0)
        assert.equal(figures.conversions, 0)
    }
    assert.deepEqual([before.adc, before.bias, before.comparator], [1, 1, 1])
    assert.deepEqual([off.adc, off.bias, off.comparator], [0, 0, 0])
    assert.ok(before.current > 0.4, `${before.current} mA`)
    assert.ok(off.current < 0.001, `${off.current} mA`)

    // The registers at the moment the clock stopped: ADC disabled, comparator disabled, PA3 released.
    const { ADCSRA, ACSR, DDRA, PORTA, SMCR, PCMSK1 } = release.registers
    assert.equal(ADCSRA & 0x80, 0)
    assert.equal(ACSR & 0x80, 0x80)
    assert.equal((DDRA | PORTA) & 0x08, 0)
    assert.equal(SMCR, 0x05)
    assert.equal(PCMSK1 & 0x88, 0x88)

    // After waking up the receiver listens again and the CPU is back to its sleeping rhythm.
    const awake = phase(release, 'on again')
    assert.ok(awake.adc > 0.999 && awake.bias > 0.999)
    assert.ok(awake.awake < 0.6, `awake ${awake.awake}`)

    const comparison = compareResults(release, reference)
    assert.equal(comparison.ok, true, JSON.stringify(comparison))
})

/**
 * The buttons are timed in passes of the main loop, which must not stretch because the loop now sleeps.
 */
test('released firmware answers the buttons like firmware 1.1', () => {
    const release = runScenario('buttons', releaseFlash)
    const reference = runScenario('buttons', referenceFlash)

    assert.equal(release.ok, true, JSON.stringify(release.checks))
    assert.equal(reference.ok, true, JSON.stringify(reference.checks))
    assert.deepEqual(
        release.checks.map((check) => check.name),
        ['"next" loads an entry', '"next again" loads an entry', '"previous" loads an entry']
    )
    for (const name of ['next', 'next again', 'previous']) {
        assert.equal(phase(release, name).eepromRead, phase(reference, name).eepromRead)
    }

    const comparison = compareResults(release, reference)
    assert.equal(comparison.ok, true, JSON.stringify(comparison))
})

/**
 * The entry point of the tool: run scenarios, compare, report.
 */
test('simulation runs scenarios against a second image and reports both', () => {
    const { ok, versions, runs, lines } = runPowerSimulation({
        firmwareHex: releaseHex,
        againstHex: referenceHex,
        scenarios: ['playback'],
        options: { seconds: 0.5 }
    })

    assert.equal(ok, true, lines.join('\n'))
    // The image to compare against gets the version number of the image under test, and the report says so.
    assert.deepEqual(versions, { firmware: '1.3', against: '1.1', aligned: true })
    assert.match(
        lines.slice(0, 2).join(' '),
        /^firmware_v1\.1_en\.hex runs with the version number in its built-in text changed from 1\.1 to 1\.3, so that both images scroll the same text/
    )
    assert.equal(runs.length, 1)
    assert.equal(runs[0].scenario, 'playback')
    assert.equal(runs[0].comparison.ok, true)
    assert.equal(lines.filter((line) => /^playback: /.test(line)).join('|'), 'playback: firmware_v1.1_en.hex|playback: firmware_en.hex')
    assert.match(lines.at(-2), /^ {2}SAME behaviour as firmware_v1\.1_en\.hex: \d+ pictures on the matrix, the same/)
    assert.equal(lines.at(-1), '')

    const alone = runPowerSimulation({ firmwareHex: releaseHex, scenarios: ['playback'], options: { seconds: 0.5 } })
    assert.equal(alone.ok, true)
    assert.deepEqual(alone.versions, { firmware: '1.3', against: null, aligned: false })
    assert.equal(alone.lines[0], 'playback: firmware_en.hex')
    assert.equal(alone.runs[0].reference, null)
    assert.equal(alone.runs[0].comparison, null)

    // The same image twice needs no changed number.
    const twice = runPowerSimulation({
        firmwareHex: releaseHex,
        againstHex: releaseHex,
        scenarios: ['playback'],
        options: { seconds: 0.5 }
    })
    assert.deepEqual([twice.ok, twice.versions.aligned, twice.lines[0]], [true, false, 'playback: firmware_en.hex'])
})
