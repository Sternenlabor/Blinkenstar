import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.join(__dirname, '..')
const systemHeaderPath = path.join(repoRoot, 'firmware', 'lib', 'System', 'System.h')
const systemPath = path.join(repoRoot, 'firmware', 'lib', 'System', 'System.cpp')
const displayHeaderPath = path.join(repoRoot, 'firmware', 'lib', 'Display', 'Display.h')
const staticPatternsPath = path.join(repoRoot, 'firmware', 'lib', 'System', 'static_patterns.h')

/**
 * Verify that shutdown/wake preserves the pre-sleep display state around the temporary power-down animation.
 */
test('shutdown wake path preserves the active display state across the temporary power-down animation', () => {
    const systemSource = fs.readFileSync(systemPath, 'utf8')
    const displayHeader = fs.readFileSync(displayHeaderPath, 'utf8')

    assert.match(displayHeader, /struct DisplayState/)
    assert.match(displayHeader, /void snapshotState\(DisplayState &state\) const;/)
    assert.match(displayHeader, /void restoreState\(const DisplayState &state\);/)

    const snapshotCall = 'display.snapshotState(preShutdownDisplayState);'
    const freezeCall = 'display.freezeState(preShutdownDisplayState);'
    const showCall = 'playShutdownAnimation();'
    const enableCall = 'display.enable();'
    const restoreCall = 'display.restoreState(preShutdownDisplayState);'

    const snapshotIndex = systemSource.indexOf(snapshotCall)
    const freezeIndex = systemSource.indexOf(freezeCall)
    const showIndex = systemSource.indexOf(showCall)
    const enableIndex = systemSource.indexOf(enableCall)
    const restoreIndex = systemSource.indexOf(restoreCall)

    assert.notEqual(snapshotIndex, -1, 'expected shutdown() to snapshot the active display state')
    assert.notEqual(freezeIndex, -1, 'expected shutdown() to freeze the saved frame before the manual shutdown animation')
    assert.notEqual(showIndex, -1, 'expected shutdown animation to be shown')
    assert.ok(snapshotIndex < freezeIndex, 'expected display state snapshot before freezing the display')
    assert.ok(freezeIndex < showIndex, 'expected frozen saved frame before shutdown animation starts')

    assert.notEqual(enableIndex, -1, 'expected wake path to re-enable the display')
    assert.notEqual(restoreIndex, -1, 'expected wake path to restore the pre-shutdown display state')
    assert.ok(enableIndex < restoreIndex, 'expected display state restore after display hardware is re-enabled')
})

/**
 * Verify that a single-button pin-change wake does not restore the display.
 */
test('shutdown wake path requires both buttons before restoring the display', () => {
    const systemSource = fs.readFileSync(systemPath, 'utf8')
    const shutdownSource = systemSource.slice(systemSource.indexOf('void System::shutdown()'), systemSource.indexOf('/**\n * Wake the MCU'))

    const wakeLoopIndex = shutdownSource.indexOf('while (!wake_requested)')
    const stableWakeIndex = shutdownSource.indexOf('wake_requested = button1_is_low() && button2_is_low();')
    const enableIndex = shutdownSource.indexOf('display.enable();')
    const restoreIndex = shutdownSource.indexOf('display.restoreState(preShutdownDisplayState);')

    assert.notEqual(wakeLoopIndex, -1, 'expected wakeup to retry sleep until the two-button wake chord is detected')
    assert.match(shutdownSource, /bool wake_requested = false;/)
    assert.match(shutdownSource, /while \(!wake_requested\)\s*\{[\s\S]*sleep_cpu\(\);[\s\S]*if \(button1_is_low\(\) && button2_is_low\(\)\)\s*\{\s*delay\(25\);\s*wake_requested = button1_is_low\(\) && button2_is_low\(\);\s*\}/)
    assert.ok(wakeLoopIndex < stableWakeIndex, 'expected the two-button wake check inside the sleep retry loop')
    assert.ok(stableWakeIndex < enableIndex, 'expected display hardware to stay off until the wake chord is accepted')
    assert.ok(enableIndex < restoreIndex, 'expected saved display state restore after display hardware is re-enabled')
})

/**
 * Verify that the board selects power-down for the time it is switched off and returns to the main loop's mode.
 */
test('shutdown sleeps in power-down and restores the sleep mode of the main loop', () => {
    const systemSource = fs.readFileSync(systemPath, 'utf8')
    const shutdownSource = systemSource.slice(systemSource.indexOf('void System::shutdown()'), systemSource.indexOf('/**\n * Wake the MCU'))

    const powerDownIndex = shutdownSource.indexOf('SMCR = _BV(SM1) | _BV(SE);')
    const wakeLoopIndex = shutdownSource.indexOf('while (!wake_requested)')
    const restoreIndex = shutdownSource.indexOf('SMCR = kMainLoopSleepControl;')
    const enableIndex = shutdownSource.indexOf('display.enable();')

    assert.notEqual(powerDownIndex, -1, 'expected shutdown() to select power-down')
    assert.notEqual(restoreIndex, -1, 'expected the wake path to restore the sleep mode of the main loop')
    assert.ok(powerDownIndex < wakeLoopIndex, 'expected power-down to be selected before the sleep loop')
    assert.ok(wakeLoopIndex < restoreIndex, 'expected the sleep mode to be restored after the sleep loop')
    assert.ok(restoreIndex < enableIndex, 'expected the main-loop sleep mode before the display runs again')
    // The interrupt is only there to wake the CPU; an empty vector keeps it to a single RETI.
    assert.match(systemSource, /EMPTY_INTERRUPT\(PCINT1_vect\);/)
})

/**
 * Verify that the receiver, with its input bias and the ADC, is off while the board is switched off.
 */
test('shutdown stops the receiver before power-down and restarts it after wake', () => {
    const systemSource = fs.readFileSync(systemPath, 'utf8')
    const shutdownSource = systemSource.slice(systemSource.indexOf('void System::shutdown()'), systemSource.indexOf('/**\n * Wake the MCU'))

    const displayOffIndex = shutdownSource.indexOf('display.disable();')
    const receiverEndIndex = shutdownSource.indexOf('modemReceiver.end();')
    const wakeLoopIndex = shutdownSource.indexOf('while (!wake_requested)')
    const restartIndex = shutdownSource.indexOf('modemReceiver.begin();')
    const wakeLogIndex = shutdownSource.indexOf('debuglog::println("WAKE");')

    assert.notEqual(receiverEndIndex, -1, 'expected shutdown() to stop the receiver')
    assert.ok(displayOffIndex < receiverEndIndex, 'expected the receiver to stop once the display is off')
    assert.ok(receiverEndIndex < wakeLoopIndex, 'expected the receiver to be stopped before the CPU sleeps')
    // Gating the ADC clock while the ADC stays enabled keeps its analog part powered.
    assert.doesNotMatch(shutdownSource, /power_adc_disable\(\)|power_adc_enable\(\)/)
    assert.match(shutdownSource, /#ifdef ENABLE_MODEM\s*(?:\/\/[^\n]*\s*)?if \(modem_enabled\)\s*\{\s*modemReceiver\.begin\(\);\s*\}\s*#endif\s*debuglog::println\("WAKE"\);/s)
    assert.ok(wakeLoopIndex < restartIndex, 'expected the receiver to restart after the wake chord')
    assert.ok(restartIndex < wakeLogIndex, 'expected wake logging after the modem is ready again')
})

/**
 * Verify that the shutdown animation is streamed directly from PROGMEM instead of reserving SRAM.
 */
test('shutdown animation is streamed from PROGMEM instead of reserving a 64-byte SRAM buffer', () => {
    const systemSource = fs.readFileSync(systemPath, 'utf8')

    assert.doesNotMatch(systemSource, /static uint8_t animationBuffer\[64\];/)
    assert.match(systemSource, /playShutdownAnimation\(\);/)
    assert.match(systemSource, /pgm_read_byte\(shutdownPattern \+ 4 \+ data_offset \+ col\)/)
})

/**
 * Verify that shutdown timing still uses the upstream display cadence even if boot text speed changes.
 */
test('shutdown animation timing matches the upstream cadence independently of the boot text speed', () => {
    const systemSource = fs.readFileSync(systemPath, 'utf8')
    const staticPatterns = fs.readFileSync(staticPatternsPath, 'utf8')

    assert.match(systemSource, /static const uint16_t PROGMEM frame_delay_ms_by_nibble\[] = \{\s*512, 479, 446, 414, 381, 348, 315, 283, 250, 217, 184, 152, 119, 86, 53, 20\s*\};/s)
    assert.match(systemSource, /pgm_read_word\(frame_delay_ms_by_nibble \+ \(p2 & 0x0F\)\)/)
    assert.match(staticPatterns, /const uint8_t PROGMEM shutdownPattern\[\] = \{\s*0x20, 0x40,\s*0x0E, 0x0F,/s)
})

/**
 * Verify that the low-battery monitor reads VCC through the internal bandgap instead of an external divider.
 */
test('low-battery monitor measures VCC through the internal bandgap ADC channel', () => {
    const systemHeader = fs.readFileSync(systemHeaderPath, 'utf8')
    const systemSource = fs.readFileSync(systemPath, 'utf8')

    assert.match(systemHeader, /#define LOW_BATTERY_BANDGAP_ADC_CHANNEL 0x0E/)
    assert.match(systemHeader, /#define LOW_BATTERY_BANDGAP_MV 1100UL/)
    assert.match(systemHeader, /#define LOW_BATTERY_SLEEP_ADC \(\(LOW_BATTERY_BANDGAP_MV \* 1024UL \+ \(LOW_BATTERY_SLEEP_MV - 1UL\)\) \/ LOW_BATTERY_SLEEP_MV\)/)
    assert.match(systemHeader, /#define LOW_BATTERY_WAKE_ADC \(\(LOW_BATTERY_BANDGAP_MV \* 1024UL\) \/ LOW_BATTERY_WAKE_MV\)/)
    assert.match(systemHeader, /uint16_t readBandgapAdc_\(\);/)
    assert.match(systemSource, /ADMUX = _BV\(REFS0\) \| \(LOW_BATTERY_BANDGAP_ADC_CHANNEL & 0x0F\);/)
    assert.match(systemSource, /uint16_t System::readBandgapAdc_\(\)/)
    assert.match(systemSource, /return adc;/)
})

/**
 * Verify that low-battery lockout disables high-current subsystems and only exits above the wake threshold.
 */
test('low-battery lockout sleeps until the configured recovery voltage is measured', () => {
    const systemHeader = fs.readFileSync(systemHeaderPath, 'utf8')
    const systemSource = fs.readFileSync(systemPath, 'utf8')

    assert.match(systemHeader, /#if LOW_BATTERY_WAKE_MV <= LOW_BATTERY_SLEEP_MV\s*#error LOW_BATTERY_WAKE_MV must be greater than LOW_BATTERY_SLEEP_MV\s*#endif/)
    assert.match(systemHeader, /void checkLowBattery_\(\);/)
    assert.match(systemHeader, /void lowBatteryShutdown_\(\);/)
    assert.match(systemSource, /checkLowBattery_\(\);/)
    assert.match(systemSource, /if \(bandgap_adc >= LOW_BATTERY_SLEEP_ADC\)/)
    assert.match(systemSource, /if \(\+\+low_battery_low_samples_ >= LOW_BATTERY_CONFIRMATION_SAMPLES\)\s*\{[\s\S]*lowBatteryShutdown_\(\);/s)

    const shutdownSource = systemSource.slice(systemSource.indexOf('void System::lowBatteryShutdown_()'), systemSource.indexOf('/**\n * Advance to the next stored pattern'))
    assert.match(shutdownSource, /modemReceiver\.end\(\);/)
    assert.match(shutdownSource, /display\.disable\(\);/)
    assert.match(shutdownSource, /PRR \|= _BV\(PRADC\) \| _BV\(PRSPI\) \| _BV\(PRTIM1\) \| _BV\(PRTWI\);/)
    assert.match(shutdownSource, /while \(readBandgapAdc_\(\) > LOW_BATTERY_WAKE_ADC\)\s*\{[\s\S]*set_sleep_mode\(SLEEP_MODE_PWR_DOWN\);[\s\S]*sleep_cpu\(\);/s)
    assert.match(shutdownSource, /display\.enable\(\);\s*display\.restoreState\(preLowBatteryDisplayState\);/)
})

/**
 * Verify that a low-voltage wake attempt briefly shows an empty battery icon before returning to sleep.
 */
test('low-battery lockout flashes an empty battery icon after a failed wake attempt', () => {
    const systemHeader = fs.readFileSync(systemHeaderPath, 'utf8')
    const systemSource = fs.readFileSync(systemPath, 'utf8')

    assert.match(systemHeader, /#define LOW_BATTERY_ICON_FLASH_MS 700U/)
    assert.match(systemHeader, /void flashLowBatteryIcon_\(\);/)
    assert.match(systemSource, /static const uint8_t PROGMEM lowBatteryIconColumns_\[\] = \{\s*0xFF, 0x81, 0xBD, 0xBD, 0xBD, 0x81, 0xE7, 0xFF\s*\};/s)

    const iconSource = systemSource.slice(systemSource.indexOf('void System::flashLowBatteryIcon_()'), systemSource.indexOf('/**\n * Power down board subsystems'))
    assert.match(iconSource, /display\.enable\(\);/)
    assert.match(iconSource, /display\.clearColumns\(\);/)
    assert.match(iconSource, /display\.setColumn\(col, pgm_read_byte\(lowBatteryIconColumns_ \+ col\)\);/)
    assert.match(iconSource, /delay\(LOW_BATTERY_ICON_FLASH_MS\);/)
    assert.match(iconSource, /display\.disable\(\);/)

    const shutdownSource = systemSource.slice(systemSource.indexOf('void System::lowBatteryShutdown_()'), systemSource.indexOf('/**\n * Advance to the next stored pattern'))
    assert.match(shutdownSource, /sleep_cpu\(\);\s*sleep_disable\(\);\s*if \(readBandgapAdc_\(\) > LOW_BATTERY_WAKE_ADC\)\s*\{\s*flashLowBatteryIcon_\(\);\s*\}/)
})
