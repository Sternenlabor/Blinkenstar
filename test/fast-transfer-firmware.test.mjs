import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { ADC_RATE } from '../scripts/lib/adc-channel.mjs'
import { BLOCK_BYTES, LONG_SAMPLES, PAGE_BYTES, SAMPLE_RATE, SHORT_SAMPLES, SYNC_SAMPLES } from '../scripts/lib/fast-transfer.mjs'
import { FALLBACK_PAUSE_SECONDS } from '../scripts/lib/transfer-signal.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.join(__dirname, '..')

/**
 * Read a firmware source file.
 *
 * @param {...string} segments Path below `firmware/lib`.
 * @returns {string} File contents.
 */
function readFirmware(...segments) {
    return fs.readFileSync(path.join(repoRoot, 'firmware', 'lib', ...segments), 'utf8')
}

/**
 * Read a numeric `static constexpr` constant from a firmware header.
 *
 * @param {string} source Header contents.
 * @param {string} name Constant name.
 * @returns {number} Value of the constant.
 */
function readConstant(source, name) {
    const match = source.match(new RegExp(`static constexpr [a-z0-9_ ]+ ${name} = (\\d+)(?:UL)?;`))
    assert.ok(match, `expected constant ${name}`)
    return Number(match[1])
}

/**
 * Smallest and largest count the firmware can measure for an interval, for a given oscillator error.
 *
 * @param {number} samples Interval length in sender samples.
 * @param {number} clockError Relative error of the board's oscillator.
 * @returns {{min: number, max: number}} Counts in ADC samples.
 */
function countRange(samples, clockError) {
    const exact = (samples / SAMPLE_RATE) * ADC_RATE * (1 + clockError)
    // A count is the true length rounded down or up, depending on where the sampling instants fall.
    return { min: Math.floor(exact), max: Math.ceil(exact) }
}

/**
 * The sender's interval lengths have to fall into the decoder's classes with room for oscillator error and one late sample.
 */
test('sender intervals fit the decoder classes across the oscillator tolerance', () => {
    const decoder = readFirmware('Modem', 'FastDecoder.h')
    const shortMin = readConstant(decoder, 'SHORT_MIN')
    const shortMax = readConstant(decoder, 'SHORT_MAX')
    const longMax = readConstant(decoder, 'LONG_MAX')
    const syncMax = readConstant(decoder, 'SYNC_MAX')

    for (const clockError of [-0.1, 0, 0.1]) {
        const short = countRange(SHORT_SAMPLES, clockError)
        const long = countRange(LONG_SAMPLES, clockError)
        const sync = countRange(SYNC_SAMPLES, clockError)

        // One sample of margin on every side covers a conversion that the interrupt served late.
        assert.ok(short.min - 1 >= shortMin && short.max + 1 <= shortMax, `short interval at ${clockError}`)
        assert.ok(long.min - 1 > shortMax && long.max + 1 <= longMax, `long interval at ${clockError}`)
        assert.ok(sync.min - 1 > longMax && sync.max + 1 <= syncMax, `sync interval at ${clockError}`)
    }
})

/**
 * The block geometry is defined twice, once per side of the link.
 */
test('decoder and encoder agree on the block geometry', () => {
    const decoder = readFirmware('Modem', 'FastDecoder.h')

    assert.equal(readConstant(decoder, 'HEADER_BYTES') + readConstant(decoder, 'DATA_BYTES') + 2, BLOCK_BYTES)
    assert.equal(readConstant(decoder, 'DATA_BYTES'), PAGE_BYTES)
    assert.match(decoder, /BLOCK_BYTES = HEADER_BYTES \+ DATA_BYTES \+ 2;/)
})

/**
 * The fast decoder shares the original sampling setup: same ADC rate, every sample goes to both demodulators.
 */
test('modem feeds both demodulators from the unchanged 19.2 kHz ADC interrupt', () => {
    const header = readFirmware('Modem', 'Modem.h')
    const source = readFirmware('Modem', 'Modem.cpp')

    assert.match(
        header,
        /#if !defined\(RX_POLLING\) && !defined\(RX_SLOW_ADC\) && !defined\(MODEM_SINGLE_SHOT_ADC\) && !defined\(RX_NO_STORAGE\)\s*#define MODEM_FAST_RX 1/
    )
    assert.match(source, /fast_\.onSample\(\(uint8_t\)\(sample >> 2\)\);\s*#endif\s*processSample_\(sample\);/)
    // Prescaler 32 only: a faster ADC clock would double the interrupt load of the always-on receiver.
    assert.doesNotMatch(source, /ADCSRA = _BV\(ADEN\) \| _BV\(ADIE\) \| _BV\(ADPS2\) \| _BV\(ADATE\);/)
    assert.match(source, /ADCSRA = _BV\(ADEN\) \| _BV\(ADIE\) \| _BV\(ADPS2\) \| _BV\(ADPS0\) \| _BV\(ADATE\);/)
})

/**
 * Bring-up statistics must stay out of the release interrupt handler.
 */
test('modem diagnostics are compiled only into the builds that print them', () => {
    const header = readFirmware('Modem', 'Modem.h')
    const source = readFirmware('Modem', 'Modem.cpp')

    assert.match(
        header,
        /#if defined\(DIAG_RX\) \|\| defined\(JP1_DEBUG_TONE_DIAG\) \|\| \(defined\(JP1_DEBUG_SERIAL\) && !defined\(JP1_DEBUG_NO_HEARTBEAT\)\)\s*#define MODEM_DIAGNOSTICS 1/
    )
    assert.match(source, /#ifdef MODEM_DIAGNOSTICS\s*last_activity_ = activity;[\s\S]*?slicer_\.update\(activity\);\s*#endif/)
})

/**
 * The receiver has to keep the two protocols apart: a fast block voids a slow frame, and the slow copy
 * that follows a fast transfer is skipped unless the fast transfer stayed incomplete.
 */
test('receiver arbitrates between the fast and the slow protocol', () => {
    const header = readFirmware('Modem', 'Receiver.h')
    const source = readFirmware('Modem', 'Receiver.cpp')
    const blockHoldMs = readConstant(header, 'BLOCK_HOLD_MS')
    const slowHoldMs = readConstant(header, 'SLOW_HOLD_MS')

    // The sender's pause has to outlast the hold after the last block, or the fallback would miss the slow START.
    assert.ok(blockHoldMs < FALLBACK_PAUSE_SECONDS * 1000)
    assert.ok(slowHoldMs > FALLBACK_PAUSE_SECONDS * 1000)

    assert.match(source, /if \(!FastDecoder::crcValid\(block\)\)\s*\{\s*decoder\.release\(\);\s*return;\s*\}/)
    assert.match(
        source,
        /decoder\.release\(\);\s*\/\/ rx_buf_ is shared[^\n]*\s*state_ = START1;\s*frame_timeout_at_ms_ = 0;\s*fecModem\.clear\(\);/
    )
    assert.match(source, /if \(!fast_session_\.active\(\)\)\s*\{\s*slow_hold_until_ms_ = now_ms \+ SLOW_HOLD_MS;\s*\}/)
    // A slow frame start and the transfer timeout both end an unfinished fast transfer.
    assert.match(source, /noteEvent_\(DIAG_EVENT_START\);[\s\S]*?fast_session_\.abort\(\);[\s\S]*?storage\.reset\(\);/)
    assert.match(source, /void ModemReceiver::handleTimeout_\(\)[\s\S]*?fast_session_\.abort\(\);[\s\S]*?showTimeoutPattern\(\);/)
})

/**
 * A finished fast transfer has to be remembered across the receiver restart that follows every completed frame.
 */
test('receiver restart keeps the finished fast session and the hold on the slow copy', () => {
    const source = readFirmware('Modem', 'Receiver.cpp')
    const begin = source.slice(source.indexOf('void ModemReceiver::begin()'), source.indexOf('void ModemReceiver::end()'))

    assert.doesNotMatch(begin, /fast_session_|slow_hold_until_ms_/)
})

/**
 * Fast transfers write whole EEPROM pages by absolute page number, index pages included.
 */
test('storage writes single pages by absolute page number', () => {
    const header = readFirmware('Storage', 'Storage.h')
    const source = readFirmware('Storage', 'Storage.cpp')

    assert.match(header, /void writePage\(uint8_t page, uint8_t \*data\);/)
    assert.match(
        source,
        /void Storage::writePage\(uint8_t page, uint8_t \*data\)\s*\{[^}]*twiBus\.write\(I2C_EEPROM_ADDR, page \/ 8, \(page % 8\) \* 32, 32, data\);/
    )
})

/**
 * The session layer clears the library before it overwrites pages and commits with page 0.
 */
test('fast session empties the library first and commits with page 0', () => {
    const session = readFirmware('Modem', 'FastSession.h')

    assert.match(session, /store\.reset\(\);\s*store\.sync\(\);/)
    assert.match(session, /if \(page == 0\)\s*\{[\s\S]*?if \(stored_ != pages_\)[\s\S]*?store\.writePage\(0, data\);/)
    assert.match(session, /if \(session == done_session_\)\s*\{\s*return IGNORED;/)
})

/**
 * The multiplex interrupt must not go through a function pointer: that made it save every register 3900 times a second.
 */
test('display defines the multiplex timer interrupt itself', () => {
    const display = readFirmware('Display', 'Display.cpp')
    const timerHeader = readFirmware('Timer', 'Timer.h')
    const timerSource = readFirmware('Timer', 'Timer.cpp')

    assert.match(display, /ISR\(TIMER1_COMPA_vect\)\s*\{\s*display\.multiplex\(\);\s*\}/)
    assert.doesNotMatch(timerHeader, /attachInterrupt\(|\(\*callback\)/)
    assert.doesNotMatch(timerSource, /ISR\(/)
})

/**
 * The firmware identifies itself in the boot text. 1.1 brought the fast protocol, 1.2 the lower current draw
 * and 1.3 the special characters in texts; the receiver is the same in all three.
 */
test('firmware version is 1.3', () => {
    const display = readFirmware('Display', 'Display.h')

    assert.match(display, /#define FW_REV_MAJOR 1\s/)
    assert.match(display, /#define FW_REV_MINOR 3\s/)
})
