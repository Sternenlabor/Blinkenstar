#include "System.h"
#include "DiagLog.h"
#include "Display.h"
#include "DebugSerial.h"
#include "static_patterns.h"
#include <Arduino.h>
#include <avr/interrupt.h>
#include <avr/power.h>
#include <avr/sleep.h>
#include <avr/wdt.h>
#include <avr/io.h>
#ifdef ENABLE_MODEM
#include "Receiver.h"
#include "Modem.h"
#endif

System blinkenstar;

// Buttons are wired to Port C pins: PC3 (pin 26) and PC7 (pin 20)
// Use direct port access to avoid any Arduino pin mapping ambiguity
/**
 * Return whether button 1 is currently pressed.
 *
 * @returns `true` when PC3 reads low.
 */
static inline bool button1_is_low() { return (PINC & _BV(PC3)) == 0; }

/**
 * Return whether button 2 is currently pressed.
 *
 * @returns `true` when PC7 reads low.
 */
static inline bool button2_is_low() { return (PINC & _BV(PC7)) == 0; }

#ifdef SYSTEM_IDLE_SLEEP
/**
 * Return whether at least one button is currently pressed.
 *
 * One port read for both pins: the sleeping main loop asks this after every interrupt.
 *
 * @returns `true` when PC3 or PC7 reads low.
 */
static inline bool any_button_is_low()
{
    const uint8_t buttons = _BV(PC3) | _BV(PC7);

    return (PINC & buttons) != buttons;
}

// Sleep control for the main loop: idle mode with the sleep enable bit left set,
// so that idle_() only needs the SLEEP instruction.
static constexpr uint8_t kMainLoopSleepControl = _BV(SE);
#else
// The busy main loop never sleeps.
static constexpr uint8_t kMainLoopSleepControl = 0;
#endif

#if defined(ENABLE_MODEM) && !defined(RX_NO_STORAGE)
/**
 * Restart the empty-storage boot text when no stored payload can be selected.
 */
static void showEmptyStorageMessage()
{
    display.showBootMessage();
}
#endif

#if defined(ENABLE_MODEM) && !defined(RX_NO_STORAGE) && !defined(NO_STORED_PATTERN_BOOT_RESTORE)
/**
 * Return whether both front buttons are intentionally held during cold boot.
 *
 * @returns `true` when the two-button factory-reset chord survives debounce.
 */
static bool factoryResetRequested()
{
    if (!button1_is_low() || !button2_is_low())
    {
        return false;
    }

    // A short settle delay avoids treating pull-up ramp noise as a real reset request.
    delay(25);
    return button1_is_low() && button2_is_low();
}

/**
 * Clear persisted storage when the user holds the factory-reset chord at boot.
 *
 * @returns `true` when the stored-pattern metadata was erased.
 */
static bool resetStorageIfRequested()
{
    if (!factoryResetRequested())
    {
        return false;
    }

    storage.enable();
    storage.reset();
    storage.sync();
    return true;
}
#endif

/**
 * Return the number of frames stored inside the shutdown animation pattern.
 *
 * @returns Shutdown frame count.
 */
static uint8_t shutdownFrameCount()
{
    const uint8_t hdr0 = pgm_read_byte(shutdownPattern);
    const uint8_t hdr1 = pgm_read_byte(shutdownPattern + 1);
    const uint16_t data_length = ((hdr0 & 0x0F) << 8) | hdr1;

    return data_length / 8;
}

/**
 * Convert the shutdown pattern speed nibble into a real frame delay in milliseconds.
 *
 * @returns Delay between shutdown frames in milliseconds.
 */
static uint16_t shutdownFrameDelayMs()
{
    const uint8_t p2 = pgm_read_byte(shutdownPattern + 2);
    static const uint16_t PROGMEM frame_delay_ms_by_nibble[] = {
        512, 479, 446, 414, 381, 348, 315, 283, 250, 217, 184, 152, 119, 86, 53, 20
    };

    // The shutdown pattern exposes only 16 speed-nibble values, so a lookup
    // table keeps the upstream timing without dragging 32-bit division helpers
    // into the always-on release image.
    return pgm_read_word(frame_delay_ms_by_nibble + (p2 & 0x0F));
}

/**
 * Draw one shutdown animation frame directly from PROGMEM.
 *
 * @param frame Zero-based frame index.
 */
static void showShutdownFrame(uint8_t frame)
{
    const uint16_t data_offset = (uint16_t)frame * 8U;

    for (uint8_t col = 0; col < 8; ++col)
    {
        display.setColumn(col, (uint8_t)~pgm_read_byte(shutdownPattern + 4 + data_offset + col));
    }
}

/**
 * Play the full shutdown animation sequence once.
 */
static void playShutdownAnimation()
{
    const uint8_t frame_count = shutdownFrameCount();
    const uint16_t frame_delay_ms = shutdownFrameDelayMs();

    for (uint8_t frame = 0; frame < frame_count; ++frame)
    {
        showShutdownFrame(frame);
        delay(frame_delay_ms);
    }
}

#ifdef ENABLE_LOW_BATTERY_LOCKOUT
static const uint8_t PROGMEM lowBatteryIconColumns_[] = {
    0xFF, 0x81, 0xBD, 0xBD, 0xBD, 0x81, 0xE7, 0xFF
};
#endif

#if defined(ENABLE_MODEM) && defined(RX_ALWAYS_ON) && defined(NO_BOOT_MESSAGE) && !defined(DIAG_RX)
/**
 * Show the lightweight RX standby border used by low-RAM debug builds.
 */
static void showRxStandbyCue()
{
    // Keep a visible standby pattern in low-RAM RX builds that suppress
    // the scrolling boot text. Receiver/display.show() will replace this
    // once a real frame arrives.
    display.clearColumns();
    display.setColumn(0, 0x00);
    display.setColumn(1, 0x7E);
    display.setColumn(2, 0x7E);
    display.setColumn(3, 0x7E);
    display.setColumn(4, 0x7E);
    display.setColumn(5, 0x7E);
    display.setColumn(6, 0x7E);
    display.setColumn(7, 0x00);
}
#endif

#if defined(JP1_DEBUG_SERIAL) && defined(ENABLE_MODEM) && defined(JP1_DEBUG_TONE_DIAG)
/**
 * Print the idle modem heartbeat summary over the JP1 debug logger.
 */
static void printIdleHeartbeat()
{
    debuglog::print("HB L=0x");
    debuglog::printHex16(g_modem.getActivity());
    debuglog::print(" A=0x");
    debuglog::printHex16(g_modem.getActivityAvg());
    debuglog::print(" T=");
    debuglog::println(g_modem.isTonePresent() ? "1" : "0");
}

/**
 * Print a compact summary of the most recent receive burst for JP1 capture.
 */
static void printToneSummary()
{
    // Summarize the most recent burst in a compact JP1 log line for UART capture during bench bring-up.
    debuglog::print("RX P=0x");
    debuglog::printHex16(g_modem.consumeActivityPeak());
    debuglog::print(" X=0x");
    debuglog::printHex8(g_modem.consumeTransitionCount());
    debuglog::print(" D=");
    uint8_t recent_bytes[8];
    modemReceiver.getLastBytes(recent_bytes);
    for (uint8_t i = 0; i < 8; ++i)
    {
        debuglog::printHex8(recent_bytes[i]);
    }
    debuglog::print(" S=");
    uint8_t start_bytes[8];
    uint8_t start_count = 0;
    modemReceiver.getStartBytes(start_bytes, start_count);
    debuglog::printHex8(start_count);
    debuglog::print(":");
    for (uint8_t i = 0; i < 8; ++i)
    {
        debuglog::printHex8(start_bytes[i]);
    }
    debuglog::print(" E=");
    const uint8_t events = modemReceiver.consumeDiagEvents();
    if (events == 0)
    {
        debuglog::write('-');
    }
    else
    {
        if (events & ModemReceiver::DIAG_EVENT_START)
        {
            debuglog::write('S');
        }
        if (events & ModemReceiver::DIAG_EVENT_PATTERN1)
        {
            debuglog::write('1');
        }
        if (events & ModemReceiver::DIAG_EVENT_PATTERN2)
        {
            debuglog::write('2');
        }
        if (events & ModemReceiver::DIAG_EVENT_END)
        {
            debuglog::write('E');
        }
        if (events & ModemReceiver::DIAG_EVENT_FRAME)
        {
            debuglog::write('F');
        }
    }
    const uint16_t diag_length = modemReceiver.getDiagLength();
    if (diag_length != 0)
    {
        debuglog::print(" N=0x");
        debuglog::printHex16(diag_length);
    }
    debuglog::write('\r');
    debuglog::write('\n');
}
#endif

/**
 * Switch off what the board never uses, so it does not draw supply current for nothing.
 */
static inline void disableUnusedHardware()
{
    // Nothing on the board is connected to PA1, PA2 and PC0..PC2 (pad TRIG1 and the headers JP1 and JP2).
    // A floating input draws current through its input stage; the pull-ups give these pins a level.
    PORTA |= _BV(PA1) | _BV(PA2);
    PORTC |= _BV(PC0) | _BV(PC1) | _BV(PC2);

    // The analog comparator is enabled after reset and draws current although nothing reads it.
    ACSR = _BV(ACD);

    // The Arduino core switches the ADC on. Only the receiver and the supply check use it,
    // and both switch it on themselves for as long as they need it.
    ADCSRA = 0;

#ifndef __PLATFORMIO_BUILD_DEBUG__
    // Stop the clock of the SPI module, which nothing uses. The debug builds leave it running:
    // debugWIRE must not lose it.
    PRR = _BV(PRSPI);
#endif
}

void System::initialize()
{
    const uint8_t reset_cause = MCUSR;
    MCUSR = 0;

    // Disable watchdog via Arduino API
    wdt_disable();

    // Configure button pins with internal pull-ups on Port C (PC3, PC7)
    DDRC &= ~( _BV(PC3) | _BV(PC7) );   // inputs
    PORTC |= _BV(PC3) | _BV(PC7);       // enable pull-ups

    disableUnusedHardware();
    SMCR = kMainLoopSleepControl;

    debuglog::begin();
    debuglog::println("BOOT");
    debuglog::print("MCUSR=0x");
    debuglog::printlnHex8(reset_cause);
    diaglog::reset(reset_cause);
#if defined(ENABLE_MODEM) && !defined(RX_NO_STORAGE) && !defined(NO_STORED_PATTERN_BOOT_RESTORE)
    const bool factory_reset_requested = resetStorageIfRequested();
#endif
#ifdef JP1_DEBUG_SKIP_MODEM
    debuglog::println("MODEM SKIP");
#endif

    // Initialize display
    display.enable();
#if defined(ENABLE_MODEM) && !defined(RX_NO_STORAGE) && !defined(DIAG_RX) && !defined(NO_STORED_PATTERN_BOOT_RESTORE)
    if (!factory_reset_requested)
    {
        current_pattern_index_ = 0;
        modemReceiver.showStoredPattern(current_pattern_index_);
    }
#endif
#if defined(ENABLE_MODEM) && defined(RX_ALWAYS_ON) && defined(NO_BOOT_MESSAGE) && !defined(DIAG_RX)
    showRxStandbyCue();
#endif
#ifdef JP1_DEBUG_HEADLESS_RX
    // Diagnostic mode: blank the matrix refresh entirely so receive bring-up
    // is not masked by LED-matrix current draw on marginal power sources.
    display.disable();
#endif
#ifdef ENABLE_MODEM
#ifdef RX_ALWAYS_ON
  #ifdef DIAG_RX
    // Diagnostic: show reset cause + heartbeat first; start modem after delay
    uint8_t mcusr = reset_cause;
    diag_reset_cause = mcusr;
    diag_boot_phase = true;
    diag_boot_end_ms = millis() + 1500;
    // Build small reset cause text
    static uint8_t rst_text[12];
    uint8_t n = 0;
    rst_text[n++] = 'R'; rst_text[n++] = 'S'; rst_text[n++] = 'T'; rst_text[n++] = ':'; rst_text[n++] = ' ';
    if (mcusr & _BV(WDRF)) { rst_text[n++] = 'W'; rst_text[n++] = 'D'; rst_text[n++] = 'T'; }
    else if (mcusr & _BV(BORF)) { rst_text[n++] = 'B'; rst_text[n++] = 'O'; rst_text[n++] = 'R'; }
    else if (mcusr & _BV(EXTRF)) { rst_text[n++] = 'E'; rst_text[n++] = 'X'; rst_text[n++] = 'T'; }
    else if (mcusr & _BV(PORF)) { rst_text[n++] = 'P'; rst_text[n++] = 'O'; rst_text[n++] = 'R'; }
    else { rst_text[n++] = 'O'; rst_text[n++] = 'K'; }
    animation_t a; a.type = AnimationType::TEXT; a.length = n; a.speed = 10; a.delay = 0; a.direction = 0; a.repeat = 0; a.data = rst_text;
    display.show(&a);
  #else
    // Store env: defer modem start slightly to let display stabilize
    modem_enabled = false;
    modem_boot_delay = 500; // number of loop ticks before enabling
  #endif
#endif
#endif

    // Enable interrupts globally
    interrupts();
}

void System::loop()
{
#if (defined(ENABLE_MODEM) && !defined(RX_NO_STORAGE)) || (defined(JP1_DEBUG_SERIAL) && !defined(JP1_DEBUG_NO_HEARTBEAT))
    const unsigned long loop_now = millis();
#endif

#ifdef ENABLE_LOW_BATTERY_LOCKOUT
    checkLowBattery_();
#endif

#if defined(JP1_DEBUG_SERIAL) && !defined(JP1_DEBUG_NO_HEARTBEAT)
#if defined(ENABLE_MODEM) && defined(JP1_DEBUG_TONE_DIAG)
    const bool tone_present = g_modem.isTonePresent();
    if (tone_present)
    {
        debug_tone_active_ = true;
    }
    else if (debug_tone_active_)
    {
        debug_tone_active_ = false;
        debug_tone_report_pending_ = true;
    }
#endif
    if (debug_heartbeat_at_ms == 0)
    {
        debug_heartbeat_at_ms = loop_now + 1000;
    }
    else if ((long)(loop_now - debug_heartbeat_at_ms) >= 0)
    {
#ifdef ENABLE_MODEM
#ifdef JP1_DEBUG_TONE_DIAG
        if (debug_tone_report_pending_)
        {
            printToneSummary();
            debug_tone_report_pending_ = false;
        }
        else if (!tone_present)
        {
            printIdleHeartbeat();
        }
#else
        printIdleHeartbeat();
#endif
#else
        debuglog::heartbeat();
#endif
        debug_heartbeat_at_ms = loop_now + 1000;
    }
#endif

    // Optional: receive-mode toggle + processing
#ifdef ENABLE_MODEM
#ifndef RX_ALWAYS_ON
    // Toggle modem/receiver on long-press of Button2 (PC7)
    if (button2_is_low())
    {
        if (btn2_hold < RECEIVE_HOLD_TICKS)
            btn2_hold++;
        else if (!btn2_latched)
        {
            // Toggle state once per long hold
            modem_enabled = !modem_enabled;
            if (modem_enabled)
            {
                modemReceiver.begin();
                display.setIndicator(7, 0, 20); // enabled
            }
            else
            {
                modemReceiver.end();
                display.setIndicator(7, 7, 20); // disabled
            }
            btn2_latched = true;
#ifndef RX_NO_STORAGE
            // A receive-mode toggle is not also a browse action on release.
            button_mask_ = BUTTON_NONE;
            button_debounce_until_ms_ = loop_now + BUTTON_BROWSE_COOLDOWN_MS;
#endif
        }
    }
    else
    {
        btn2_hold = 0;
        btn2_latched = false;
    }
#endif

    // For RX_ALWAYS_ON, enable modem after a short boot delay
#ifdef RX_ALWAYS_ON
  #ifndef DIAG_RX
    // Give the display and analog front-end a short quiet period before enabling receive mode.
#ifndef JP1_DEBUG_SKIP_MODEM
    if (!modem_enabled)
    {
        unsigned long now = millis();
        if (modem_enable_at_ms == 0)
        {
            modem_enable_at_ms = now + MODEM_BOOT_DELAY_MS;
        }
        if ((long)(now - modem_enable_at_ms) >= 0)
        {
            modem_enabled = true;
            modemReceiver.begin();
            debuglog::println("MODEM ON");
        }
    }
#endif
  #else
    // DIAG_RX: show reset text; start modem after delay, no heartbeat
    unsigned long now = millis();
    if (diag_boot_phase)
    {
        if (now >= diag_boot_end_ms)
        {
            diag_boot_phase = false;
            modem_enabled = true;
            modemReceiver.begin();
        }
    }
  #endif
#endif

#if defined(ENABLE_MODEM) && !defined(RX_NO_STORAGE)
    if (button_mask_ == BUTTON_BROWSE_LOCKED)
    {
        /*
         * Require one full clean release cycle before the next browse action
         * can arm. This blocks contact bounce from turning a single press
         * into a second next/previous step once the cooldown expires.
         */
        if (!button1_is_low() && !button2_is_low() && (long)(loop_now - button_debounce_until_ms_) >= 0)
        {
            button_mask_ = BUTTON_NONE;
        }
    }
    else
    {
        if (button1_is_low())
        {
            // PC3 rewinds through stored patterns.
            button_mask_ |= BUTTON_PREVIOUS;
        }
        if (button2_is_low())
        {
            // PC7 advances through stored patterns.
            button_mask_ |= BUTTON_NEXT;
        }

        /*
         * Only browse stored patterns once the buttons are released. This
         * preserves the upstream behavior and avoids accidental flips when the
         * user actually intended a dual-button shutdown press.
         */
        if (!button1_is_low() && !button2_is_low())
        {
            if (button_mask_ == BUTTON_NEXT)
            {
                /*
                 * Only touch the EEPROM bus when a real browse action was
                 * released. Long stored animations now stream later chunks
                 * from the main-loop display update path, so unconditional
                 * idle I2C reads here can corrupt the chunk fetch exactly at
                 * the 128-byte boundary.
                 */
                storage.enable();
                if (storage.hasData())
                {
                    const uint8_t pattern_count = storage.numPatterns();
                    ++current_pattern_index_;
                    if (current_pattern_index_ >= pattern_count)
                    {
                        current_pattern_index_ = 0;
                    }
                    modemReceiver.showStoredPattern(current_pattern_index_);
                }
                else
                {
                    current_pattern_index_ = 0;
                    showEmptyStorageMessage();
                }
                button_debounce_until_ms_ = loop_now + BUTTON_BROWSE_COOLDOWN_MS;
                button_mask_ = BUTTON_BROWSE_LOCKED;
            }
            else if (button_mask_ == BUTTON_PREVIOUS)
            {
                // Mirror the upstream browse flow without continuous idle bus traffic.
                storage.enable();
                if (storage.hasData())
                {
                    if (current_pattern_index_ == 0)
                    {
                        current_pattern_index_ = storage.numPatterns() - 1;
                    }
                    else
                    {
                        current_pattern_index_--;
                    }
                    modemReceiver.showStoredPattern(current_pattern_index_);
                }
                else
                {
                    current_pattern_index_ = 0;
                    showEmptyStorageMessage();
                }
                button_debounce_until_ms_ = loop_now + BUTTON_BROWSE_COOLDOWN_MS;
                button_mask_ = BUTTON_BROWSE_LOCKED;
            }
            else
            {
                button_mask_ = BUTTON_NONE;
            }
        }
    }
#endif

    if (modem_enabled)
    {
        // Process first; if a frame completed, leave receive mode and keep the shown pattern
        modemReceiver.process();
        if (modemReceiver.hasFrameComplete())
        {
#if defined(JP1_DEBUG_SERIAL) && !defined(JP1_DEBUG_NO_HEARTBEAT) && defined(JP1_DEBUG_TONE_DIAG)
            printToneSummary();
            debug_tone_report_pending_ = false;
            debug_tone_active_ = false;
#endif
            // Drop back out of receive mode once one transfer has been fully decoded and displayed.
            modem_enabled = false;
#ifndef RX_NO_STORAGE
            current_pattern_index_ = 0;
#endif
            modemReceiver.end();
            debuglog::println("FRAME DONE");
            display.setIndicator(7, 7, 20); // disabled
        }
        else
        {
            // In rxdiag, suppress live inspector to avoid bright lines; rely on RW/HX text only
            // No additional drawing here.
        }
    }
#endif

    // Check if both buttons are pressed (active-low) for a shutdown request
    bool both_low = button1_is_low() && button2_is_low();

    if (both_low)
    {
        // Require a short stable period with both buttons low
        if (both_pressed_stable < BOTH_STABLE_THRESHOLD)
        {
            both_pressed_stable++;
            display.update();
            return; // don't start counting toward shutdown yet
        }

        /*
         * Naptime!
         * (After BOTH_STABLE_THRESHOLD stable polls, count at
         * SHUTDOWN_THRESHOLD * poll-period)
         */
        if (want_shutdown < SHUTDOWN_THRESHOLD)
        {
            want_shutdown++;
        }
        else
        {
            shutdown();
            want_shutdown = 0;
            both_pressed_stable = 0;
        }
    }
    else
    {
        // Any release or mismatch resets the detection
        both_pressed_stable = 0;
        want_shutdown = 0;
    }

    /*
     * Match the upstream execution model: the timer ISR only requests an
     * update, while the main loop advances animation state and performs any
     * EEPROM chunk loads outside interrupt context.
     */
    display.update();
#if defined(ENABLE_MODEM) && !defined(RX_NO_STORAGE)
    if (display.consumeAnimationRepeatRequest())
    {
        handleAnimationRepeat();
    }
#endif

#ifdef SYSTEM_IDLE_SLEEP
    idle_();
#endif
}

#ifdef SYSTEM_IDLE_SLEEP
/**
 * Sleep in idle mode until an interrupt has left work for the main loop.
 *
 * Idle mode stops the CPU clock only. The timers, the ADC and their interrupts carry on, so the display
 * does not notice. The ADC interrupt alone wakes the CPU 19231 times a second, and nearly all of those
 * wake-ups leave nothing for the main loop to do. It goes straight back to sleep unless
 * - the display has finished a full refresh: that is the moment the animation may have to move on, and
 *   the pace (2048 us) at which millis() and with it every timeout advances,
 * - the receiver is busy: a signal is on the audio input or a transfer is in progress. The loop then
 *   runs without pauses, so a transfer is received exactly as it was before the CPU slept, or
 * - a button is down.
 * While a button is involved, or the receiver is about to be started, the loop does not sleep at all:
 * the button timing is counted in passes of the busy loop and must not stretch.
 */
void System::idle_()
{
#ifdef ENABLE_MODEM
#ifndef RX_NO_STORAGE
    // A press that still has to be acted on, and the lock after a browse step, count as "button involved".
    if (button_mask_ != BUTTON_NONE)
    {
        return;
    }
#endif
    // Read once: only the main loop switches the receiver, never an interrupt.
    const bool receiver_running = modem_enabled;
#ifdef RX_ALWAYS_ON
    // The next pass switches the receiver on, after boot or after a finished transfer.
    if (!receiver_running)
    {
        return;
    }
#endif
#endif

    for (;;)
    {
        // Look with interrupts off, so that no reason to stay awake can arrive between the look and SLEEP.
        cli();
        if (display.takeRefreshTick() || any_button_is_low())
        {
            break;
        }
#ifdef ENABLE_MODEM
        if (receiver_running && modemReceiver.isBusy())
        {
            break;
        }
#endif
        // SEI only takes effect after the instruction that follows it, so an interrupt that is already
        // waiting wakes the CPU again at once instead of being slept through.
        sei();
        sleep_cpu();
    }
    sei();
}
#endif

#ifdef ENABLE_LOW_BATTERY_LOCKOUT
/**
 * Measure the internal bandgap with AVCC as ADC reference.
 *
 * @returns Raw ADC count for the bandgap channel, or zero when no valid ADC sample was captured.
 */
uint16_t System::readBandgapAdc_()
{
    const uint8_t saved_sreg = SREG;
    const uint8_t saved_admux = ADMUX;
    const uint8_t saved_adcsra = ADCSRA;
    const uint8_t saved_adcsrb = ADCSRB;
    const uint8_t saved_prr = PRR;

    cli();
    power_adc_enable();
    ADCSRA = 0;
    ADCSRB = 0;
    ADMUX = _BV(REFS0) | (LOW_BATTERY_BANDGAP_ADC_CHANNEL & 0x0F);
    ADCSRA = _BV(ADEN) | _BV(ADPS2) | _BV(ADPS1) | _BV(ADPS0);
    ADCSRA |= _BV(ADIF);

    ADCSRA |= _BV(ADSC);
    while (ADCSRA & _BV(ADSC))
    {
    }
    (void)ADC;

    ADCSRA |= _BV(ADIF);
    ADCSRA |= _BV(ADSC);
    while (ADCSRA & _BV(ADSC))
    {
    }
    const uint16_t adc = ADC;
    ADCSRA |= _BV(ADIF);

    ADMUX = saved_admux;
    ADCSRB = saved_adcsrb;
    ADCSRA = saved_adcsra;
    PRR = saved_prr;
    SREG = saved_sreg;

    return adc;
}

/**
 * Check the supply voltage on a slow cadence and enter lockout after repeated low samples.
 */
void System::checkLowBattery_()
{
    if (++low_battery_check_divider_ != 0)
    {
        return;
    }

    const uint16_t bandgap_adc = readBandgapAdc_();
    if (bandgap_adc == 0)
    {
        low_battery_low_samples_ = 0;
        return;
    }

    if (bandgap_adc >= LOW_BATTERY_SLEEP_ADC)
    {
        if (++low_battery_low_samples_ >= LOW_BATTERY_CONFIRMATION_SAMPLES)
        {
            low_battery_low_samples_ = 0;
            lowBatteryShutdown_();
            low_battery_check_divider_ = LOW_BATTERY_CHECK_LOOP_DIVIDER;
        }
        return;
    }

    low_battery_low_samples_ = 0;
}

/**
 * Briefly show the empty-battery icon after a wake attempt below the recovery threshold.
 */
void System::flashLowBatteryIcon_()
{
    PRR &= (uint8_t)~_BV(PRTIM1);
    display.enable();
    display.clearColumns();
    for (uint8_t col = 0; col < 8; ++col)
    {
        display.setColumn(col, pgm_read_byte(lowBatteryIconColumns_ + col));
    }
    delay(LOW_BATTERY_ICON_FLASH_MS);
    display.disable();
    PORTB = 0x00;
    PORTD = 0x00;
    PRR |= _BV(PRADC) | _BV(PRSPI) | _BV(PRTIM1) | _BV(PRTWI);
}

/**
 * Power down board subsystems and sleep between recovery-threshold checks.
 */
void System::lowBatteryShutdown_()
{
    const uint8_t saved_prr = PRR;
    DisplayState preLowBatteryDisplayState;

    display.snapshotState(preLowBatteryDisplayState);
#ifdef ENABLE_MODEM
    if (modem_enabled)
    {
        modemReceiver.end();
        modem_enabled = false;
    }
    modem_enable_at_ms = 0;
#endif

    display.disable();
    PORTB = 0x00;
    PORTD = 0x00;

    PRR |= _BV(PRADC) | _BV(PRSPI) | _BV(PRTIM1) | _BV(PRTWI);

    PCMSK1 |= _BV(3) | _BV(7);
    PCICR |= _BV(PCIE1);

    while (readBandgapAdc_() > LOW_BATTERY_WAKE_ADC)
    {
        PRR |= _BV(PRADC) | _BV(PRSPI) | _BV(PRTIM1) | _BV(PRTWI);
        set_sleep_mode(SLEEP_MODE_PWR_DOWN);
        sleep_enable();
        cli();
#if defined(BODS) && defined(BODSE)
        sleep_bod_disable();
#endif
        interrupts();
        sleep_cpu();
        sleep_disable();
        if (readBandgapAdc_() > LOW_BATTERY_WAKE_ADC)
        {
            flashLowBatteryIcon_();
        }
    }

    PCMSK1 &= ~( _BV(3) | _BV(7) );
    PRR = saved_prr;
    power_adc_enable();

    display.enable();
    display.restoreState(preLowBatteryDisplayState);

    low_battery_low_samples_ = 0;
    low_battery_check_divider_ = LOW_BATTERY_CHECK_LOOP_DIVIDER;
}
#endif

/**
 * Advance to the next stored pattern after a finite repeat cycle completes.
 */
void System::handleAnimationRepeat()
{
#if defined(ENABLE_MODEM) && !defined(RX_NO_STORAGE)
    storage.enable();
    if (!storage.hasData())
    {
        current_pattern_index_ = 0;
        showEmptyStorageMessage();
        return;
    }

    const uint8_t pattern_count = storage.numPatterns();
    ++current_pattern_index_;
    if (current_pattern_index_ >= pattern_count)
    {
        current_pattern_index_ = 0;
    }
    modemReceiver.showStoredPattern(current_pattern_index_);
#endif
}

void System::shutdown()
{
    uint8_t i;
    DisplayState preShutdownDisplayState;

    debuglog::println("SHUTDOWN");

    display.snapshotState(preShutdownDisplayState);
    // Freeze the active image as a static frame so the timer ISR no longer
    // mutates the display while the manual shutdown animation is playing.
    display.freezeState(preShutdownDisplayState);
    playShutdownAnimation();

    // Wait until buttons are released
    while (button1_is_low() || button2_is_low())
    {
        display.update();
        delay(1);
    }

    // Debounce the buttons after the animation has completed.
    for (i = 0; i < 100; i++)
    {
        display.update();
        delay(1);
    }

    // Turn off display
    display.disable();

#ifdef ENABLE_MODEM
    /*
     * Stop the receiver. It cannot hear anything while the CPU is in power-down, but left running it keeps
     * the bias divider of the audio input (15 kOhm across the battery) and the ADC powered: together about
     * 0.4 mA, which empties a coin cell within weeks although the board looks switched off.
     */
    modemReceiver.end();
#endif

    // Enable pin-change interrupts on button pins for wakeup
    // Map: PC3 (A3) -> PCINT11 -> PCMSK1 bit 3, PC7 (A7) -> PCINT15 -> PCMSK1 bit 7
    PCMSK1 |= _BV(3) | _BV(7);
    PCICR |= _BV(PCIE1);

    // Power-down stops the oscillator. Only a pin change on a button gets the CPU out of it.
    SMCR = _BV(SM1) | _BV(SE);

    bool wake_requested = false;
    while (!wake_requested)
    {
        // Any enabled pin change can wake the MCU, but only the stable two-button
        // chord should leave shutdown and restore the display.
        interrupts();
        sleep_cpu();

        if (button1_is_low() && button2_is_low())
        {
            delay(25);
            wake_requested = button1_is_low() && button2_is_low();
        }
    }

    // Back to the sleep mode of the main loop.
    SMCR = kMainLoopSleepControl;

    // After wakeup, disable pin-change interrupts
    PCMSK1 &= ~( _BV(3) | _BV(7) );

    // Re-enable display
    display.enable();
    display.restoreState(preShutdownDisplayState);

    // Wait for buttons release post-wakeup
    while (button1_is_low() || button2_is_low())
    {
        display.update();
        delay(1);
    }

    // Debounce again
    for (i = 0; i < 100; i++)
    {
        display.update();
        delay(1);
    }

#ifdef ENABLE_MODEM
    // Restart the receiver that was stopped for the power-down.
    if (modem_enabled)
    {
        modemReceiver.begin();
    }
#endif

    debuglog::println("WAKE");
}

/**
 * Wake the MCU from button-triggered pin-change interrupts.
 *
 * The interrupt only has to end the power-down; the vector returns at once.
 */
EMPTY_INTERRUPT(PCINT1_vect);
