#ifndef SYSTEM_H
#define SYSTEM_H

#include <Arduino.h>

#ifndef SHUTDOWN_THRESHOLD
#define SHUTDOWN_THRESHOLD 2048
#endif
// Number of consecutive polls with both buttons low required
// before starting to count toward shutdown threshold
#ifndef BOTH_STABLE_THRESHOLD
#define BOTH_STABLE_THRESHOLD 32
#endif
#ifndef MODEM_BOOT_DELAY_MS
#define MODEM_BOOT_DELAY_MS 1000UL
#endif
#ifndef BUTTON_BROWSE_COOLDOWN_MS
#define BUTTON_BROWSE_COOLDOWN_MS 75UL
#endif

/*
 * Between two passes of the main loop the CPU sleeps in idle mode (see System::idle_()). Three kinds of
 * builds keep the busy loop instead:
 * - RX_POLLING fetches the ADC samples from the main loop and would lose them while asleep,
 * - JP1_DEBUG_HEADLESS_RX runs without the display refresh that paces the sleeping loop,
 * - ENABLE_LOW_BATTERY_LOCKOUT times its supply checks in passes of the busy loop.
 */
#if !defined(RX_POLLING) && !defined(JP1_DEBUG_HEADLESS_RX) && !defined(ENABLE_LOW_BATTERY_LOCKOUT)
#define SYSTEM_IDLE_SLEEP 1
#endif
#ifdef ENABLE_LOW_BATTERY_LOCKOUT
#ifndef LOW_BATTERY_SLEEP_MV
#define LOW_BATTERY_SLEEP_MV 3200UL
#endif
#ifndef LOW_BATTERY_WAKE_MV
#define LOW_BATTERY_WAKE_MV 3450UL
#endif
#if LOW_BATTERY_WAKE_MV <= LOW_BATTERY_SLEEP_MV
#error LOW_BATTERY_WAKE_MV must be greater than LOW_BATTERY_SLEEP_MV
#endif
#ifndef LOW_BATTERY_CHECK_LOOP_DIVIDER
#define LOW_BATTERY_CHECK_LOOP_DIVIDER 0xFF
#endif
#ifndef LOW_BATTERY_CONFIRMATION_SAMPLES
#define LOW_BATTERY_CONFIRMATION_SAMPLES 3
#endif
#ifndef LOW_BATTERY_ICON_FLASH_MS
#define LOW_BATTERY_ICON_FLASH_MS 700U
#endif
#ifndef LOW_BATTERY_BANDGAP_ADC_CHANNEL
#define LOW_BATTERY_BANDGAP_ADC_CHANNEL 0x0E
#endif
#ifndef LOW_BATTERY_BANDGAP_MV
#define LOW_BATTERY_BANDGAP_MV 1100UL
#endif
#define LOW_BATTERY_SLEEP_ADC ((LOW_BATTERY_BANDGAP_MV * 1024UL + (LOW_BATTERY_SLEEP_MV - 1UL)) / LOW_BATTERY_SLEEP_MV)
#define LOW_BATTERY_WAKE_ADC ((LOW_BATTERY_BANDGAP_MV * 1024UL) / LOW_BATTERY_WAKE_MV)
#endif

class System
{
public:
    /**
     * Initialize display, buttons, diagnostics, and optional modem subsystems.
     */
    void initialize();

    /**
     * Run one iteration of the main firmware control loop.
     */
    void loop();

    /**
     * Play the shutdown animation, enter sleep, and restore state on wake.
     */
    void shutdown();

    /**
     * Advance to the next stored pattern after a finite repeat cycle completes.
     */
    void handleAnimationRepeat();

private:
    uint16_t want_shutdown = 0; // Track long-press duration
    uint16_t both_pressed_stable = 0; // Stability gate for simultaneous press
#ifdef ENABLE_LOW_BATTERY_LOCKOUT
    uint8_t low_battery_check_divider_ = LOW_BATTERY_CHECK_LOOP_DIVIDER;
    uint8_t low_battery_low_samples_ = 0;
#endif
#if defined(JP1_DEBUG_SERIAL) && !defined(JP1_DEBUG_NO_HEARTBEAT)
    uint32_t debug_heartbeat_at_ms = 0;
#if defined(ENABLE_MODEM) && defined(JP1_DEBUG_TONE_DIAG)
    bool debug_tone_active_ = false;
    bool debug_tone_report_pending_ = false;
#endif
#endif
#ifdef ENABLE_MODEM
    enum ButtonMask : uint8_t
    {
        BUTTON_NONE = 0,
        BUTTON_NEXT = 0x01,
        BUTTON_PREVIOUS = 0x02,
        BUTTON_BROWSE_LOCKED = 0x80
    };
    bool modem_enabled = false;
#ifndef RX_NO_STORAGE
    uint8_t current_pattern_index_ = 0;
    uint8_t button_mask_ = 0;
    uint32_t button_debounce_until_ms_ = 0;
#endif
    uint16_t btn2_hold = 0;
    #ifndef RECEIVE_HOLD_TICKS
    #define RECEIVE_HOLD_TICKS 200
    #endif
    bool btn2_latched = false; // prevents multiple toggles while held
    uint16_t modem_boot_delay = 0; // legacy tick-based delay (unused when time-based)
    uint32_t modem_enable_at_ms = 0; // time-based defer of modem start
#ifdef DIAG_RX
    bool diag_boot_phase = true;
    uint32_t diag_boot_end_ms = 0;
    uint8_t diag_reset_cause = 0;
#endif
#endif

#ifdef SYSTEM_IDLE_SLEEP
    /**
     * Sleep in idle mode until an interrupt has left work for the main loop.
     */
    void idle_();
#endif

#ifdef ENABLE_LOW_BATTERY_LOCKOUT
    /**
     * Measure the internal bandgap with AVCC as the ADC reference.
     *
     * @returns Raw ADC count for the internal bandgap channel, or zero when no valid sample was captured.
     */
    uint16_t readBandgapAdc_();

    /**
     * Periodically enter low-battery lockout after repeated low supply readings.
     */
    void checkLowBattery_();

    /**
     * Disable high-current subsystems and sleep between recovery-voltage checks.
     */
    void lowBatteryShutdown_();

    /**
     * Briefly show the empty-battery wake-failure indicator.
     */
    void flashLowBatteryIcon_();
#endif
};

extern System blinkenstar;

#endif
