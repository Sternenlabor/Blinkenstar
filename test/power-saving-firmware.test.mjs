import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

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
 * Cut one function body out of a source file.
 *
 * @param {string} source File contents.
 * @param {string} signature Text the function definition starts with.
 * @returns {string} The definition up to its closing brace in column one.
 */
function functionSource(source, signature) {
    const start = source.indexOf(signature)
    assert.notEqual(start, -1, `expected ${signature}`)
    const end = source.indexOf('\n}\n', start)
    assert.notEqual(end, -1, `expected the end of ${signature}`)
    return source.slice(start, end + 3)
}

/**
 * The main loop has nothing to do between two display refreshes, so it sleeps there, as its last step.
 */
test('main loop sleeps in idle mode at the end of every pass', () => {
    const system = readFirmware('System', 'System.cpp')
    const loop = functionSource(system, 'void System::loop()')

    assert.match(loop, /display\.update\(\);[\s\S]*#ifdef SYSTEM_IDLE_SLEEP\s*idle_\(\);\s*#endif\s*\}\s*$/)
    // Idle mode with the enable bit left set; power-down is only selected while the board is switched off.
    assert.match(system, /static constexpr uint8_t kMainLoopSleepControl = _BV\(SE\);/)
    assert.match(functionSource(system, 'void System::initialize()'), /SMCR = kMainLoopSleepControl;/)
})

/**
 * Between looking for work and SLEEP no interrupt may slip in, or its work would wait for the next wake-up.
 */
test('idle sleep checks for work with interrupts disabled and sleeps right after SEI', () => {
    const idle = functionSource(readFirmware('System', 'System.cpp'), 'void System::idle_()')

    assert.match(idle, /for \(;;\)\s*\{[^{}]*cli\(\);/)
    // SEI takes effect one instruction late, so nothing may stand between it and SLEEP.
    assert.match(idle, /sei\(\);\s*sleep_cpu\(\);\s*\}\s*sei\(\);\s*\}\s*$/)
    assert.equal(idle.match(/sleep_cpu\(\)/g).length, 1)
})

/**
 * A display refresh and a button end the sleep, and so does a receiver that has work: while a signal is
 * on the input or a transfer is in progress the loop does not sleep at all, so receiving runs as it did
 * with the busy loop.
 */
test('idle sleep ends for a display refresh, a button and a busy receiver', () => {
    const idle = functionSource(readFirmware('System', 'System.cpp'), 'void System::idle_()')
    const receiver = functionSource(readFirmware('Modem', 'Receiver.cpp'), 'bool ModemReceiver::isBusy()')
    const modemHeader = readFirmware('Modem', 'Modem.h')

    assert.match(idle, /if \(display\.takeRefreshTick\(\) \|\| any_button_is_low\(\)\)\s*\{\s*break;\s*\}/)
    assert.match(idle, /if \(receiver_running && modemReceiver\.isBusy\(\)\)\s*\{\s*break;\s*\}/)
    // A finished fast block blocks the decoder until it is taken.
    assert.match(receiver, /#ifdef MODEM_FAST_RX\s*(?:\/\/[^\n]*\s*)*if \(g_modem\.fast\(\)\.ready\(\)\)\s*\{\s*return true;\s*\}\s*#endif/)
    // A tone on the input, or the deadline of a frame or transfer that has started.
    assert.match(receiver, /return g_modem\.signalPresent\(\) \|\| frame_timeout_at_ms_ != 0;/)
    // The slow demodulator knows silence: it forgets the last tone after 25 quiet windows, which is 10 ms.
    assert.match(modemHeader, /bool signalPresent\(\) const \{ return prev_freq_ != FREQ_NONE; \}/)
    assert.match(
        readFirmware('Modem', 'Modem.cpp'),
        /\(activity < ACTIVITY_THRESHOLD\) && \(bitlen_ > \(BITLEN_THRESHOLD << 2\)\)\)\s*\{\s*prev_freq_ = FREQ_NONE;/
    )
})

/**
 * Button timing is counted in passes of the busy loop, and a stopped receiver is restarted by the next pass.
 */
test('idle sleep is skipped while a button is involved or the receiver is about to start', () => {
    const idle = functionSource(readFirmware('System', 'System.cpp'), 'void System::idle_()')
    const loopStart = idle.indexOf('for (;;)')

    const buttonGuard = idle.search(/if \(button_mask_ != BUTTON_NONE\)\s*\{\s*return;\s*\}/)
    const receiverGuard = idle.search(/#ifdef RX_ALWAYS_ON\s*(?:\/\/[^\n]*\s*)?if \(!receiver_running\)\s*\{\s*return;\s*\}\s*#endif/)

    assert.notEqual(buttonGuard, -1, 'expected the busy loop while a button press is being handled')
    assert.notEqual(receiverGuard, -1, 'expected the busy loop while the receiver is switched off')
    assert.ok(buttonGuard < loopStart && receiverGuard < loopStart, 'expected both guards in front of the sleep loop')
})

/**
 * The refresh mark is what paces the sleeping loop: one per full refresh, set by the multiplex interrupt.
 */
test('display multiplex interrupt marks every full refresh for the main loop', () => {
    const display = readFirmware('Display', 'Display.cpp')
    const displayHeader = readFirmware('Display', 'Display.h')

    assert.match(display, /if \(\+\+active_col == 8\)\s*\{\s*active_col = 0;\s*(?:\/\/[^\n]*\s*)?refresh_tick_ = true;/)
    assert.match(displayHeader, /volatile bool refresh_tick_;/)
    assert.match(
        displayHeader,
        /inline bool takeRefreshTick\(\)\s*\{\s*if \(!refresh_tick_\)\s*\{\s*return false;\s*\}\s*refresh_tick_ = false;\s*return true;\s*\}/
    )
})

/**
 * Builds whose main loop does the sampling, has no display refresh or counts its passes keep the busy loop.
 */
test('polling, headless and low-battery builds keep the busy main loop', () => {
    const systemHeader = readFirmware('System', 'System.h')

    assert.match(
        systemHeader,
        /#if !defined\(RX_POLLING\) && !defined\(JP1_DEBUG_HEADLESS_RX\) && !defined\(ENABLE_LOW_BATTERY_LOCKOUT\)\s*#define SYSTEM_IDLE_SLEEP 1\s*#endif/
    )
    assert.match(systemHeader, /#ifdef SYSTEM_IDLE_SLEEP\s*\/\*\*[\s\S]*?\*\/\s*void idle_\(\);\s*#endif/)
})

/**
 * Parts of the microcontroller that the board never uses are switched off once at start-up.
 */
test('unused comparator, SPI clock, ADC and floating pins are dealt with at start-up', () => {
    const system = readFirmware('System', 'System.cpp')
    const setup = functionSource(system, 'static inline void disableUnusedHardware()')

    // PA1, PA2 and PC0..PC2 have no connection on the board (see the netlist in docs/hardware.md).
    assert.match(setup, /PORTA \|= _BV\(PA1\) \| _BV\(PA2\);/)
    assert.match(setup, /PORTC \|= _BV\(PC0\) \| _BV\(PC1\) \| _BV\(PC2\);/)
    assert.match(setup, /ACSR = _BV\(ACD\);/)
    assert.match(setup, /ADCSRA = 0;/)
    // debugWIRE shares the SPI pins and must keep the module clocked, so the debug builds leave it on.
    assert.match(setup, /#ifndef __PLATFORMIO_BUILD_DEBUG__\s*(?:\/\/[^\n]*\s*)*PRR = _BV\(PRSPI\);\s*#endif/)
    // The timers, the ADC and the TWI are in use and must stay clocked.
    assert.doesNotMatch(setup, /PRTIM0|PRTIM1|PRADC|PRTWI/)
    assert.match(functionSource(system, 'void System::initialize()'), /disableUnusedHardware\(\);/)
})

/**
 * Stopping the modem is what switches off the input bias and the ADC, in shutdown and after a transfer.
 */
test('stopping the modem releases the input bias and disables the ADC', () => {
    const modemEnd = functionSource(readFirmware('Modem', 'Modem.cpp'), 'void Modem::end()')

    assert.match(modemEnd, /PORTA &= ~_BV\(PA3\);\s*DDRA &= ~_BV\(PA3\);/)
    assert.match(modemEnd, /ADCSRA &= ~_BV\(ADEN\);/)
})
