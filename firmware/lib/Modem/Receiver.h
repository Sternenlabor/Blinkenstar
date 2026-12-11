#pragma once

#include <Arduino.h>
#include "FECModem.h"
#if !defined(RX_NO_STORAGE)
#include "Storage.h"
#endif
#ifdef MODEM_FAST_RX
#include "FastSession.h"
#endif

// Parses legacy and alternate framed modem bytes into the same animation payload format used by Storage/display,
// and stores the pages of fast transfers (see FastSession.h).
class ModemReceiver
{
public:
    enum DiagEvent : uint8_t {
        DIAG_EVENT_START = 0x01,
        DIAG_EVENT_PATTERN1 = 0x02,
        DIAG_EVENT_PATTERN2 = 0x04,
        DIAG_EVENT_END = 0x08,
        DIAG_EVENT_FRAME = 0x10,
    };

    /**
     * Start the modem/FEC receive stack and reset parser state.
     */
    void begin();

    /**
     * Stop the modem/FEC receive stack.
     */
    void end();

    /**
     * Consume any available modem bytes and advance the receive state machine.
     */
    void process();

    /**
     * Report whether the receiver needs the main loop to run without pauses, as it did before the CPU
     * learned to sleep: a signal is on the audio input, a transfer is in progress or a block of the
     * fast protocol is waiting. The main loop asks before it lets the CPU sleep, with interrupts disabled.
     *
     * @returns `true` while the CPU has to stay awake for the receiver.
     */
    bool isBusy();

    /**
     * Report whether a complete frame has been received since the last query.
     *
     * @returns `true` once after a frame completes.
     */
    bool hasFrameComplete();

#ifdef MODEM_DIAGNOSTICS
    /**
     * Copy the most recent decoded bytes into an eight-byte buffer.
     *
     * @param out8 Destination buffer with space for eight bytes.
     */
    void getLastBytes(uint8_t *out8);

    /**
     * Copy the first observed start-marker bytes for diagnostics.
     *
     * @param out8 Destination buffer with space for eight bytes.
     * @param count Output count of captured start bytes.
     */
    void getStartBytes(uint8_t *out8, uint8_t &count);

    /**
     * Return and clear the accumulated diagnostic event flags.
     *
     * @returns Bitwise OR of `DiagEvent` values.
     */
    uint8_t consumeDiagEvents();

    /**
     * Return the most recently decoded payload length.
     *
     * @returns Payload length in bytes.
     */
    uint16_t getDiagLength() const;
#endif

    /**
     * Report whether diagnostics are currently showing a hex preview.
     *
     * @returns `true` when the receive indicator is showing hex bytes.
     */
    bool isShowingHex() const;

    /**
     * Report whether diagnostics are currently showing raw modem bytes.
     *
     * @returns `true` when raw modem bytes are being previewed.
     */
    bool isShowingRaw() const;
#if !defined(RX_NO_STORAGE)
    /**
     * Load and display a stored pattern from EEPROM.
     *
     * @param idx Stored pattern index.
     * @returns `true` if a pattern was loaded and shown.
     */
    bool showStoredPattern(uint8_t idx = 0);
#endif

private:
    static constexpr unsigned long FRAME_TIMEOUT_MS = 4000UL;
#ifdef MODEM_FAST_RX
    // Time after a finished fast transfer during which the slow protocol is ignored; every byte of the
    // slow copy that the editor sends afterwards restarts it (see process()).
    static constexpr unsigned long SLOW_HOLD_MS = 3000UL;
    // The same while a fast transfer is running. Blocks arrive every 0.1 s, so the hold ends soon after
    // the fast signal stops and an incomplete transfer can be finished by the slow copy.
    static constexpr unsigned long BLOCK_HOLD_MS = 400UL;
#endif

    enum TransmissionControl : uint8_t {
        BYTE_END = 0x84,
        // Legacy v2 markers
        BYTE_START1 = 0xa5,
        BYTE_START2 = 0x5a,
        BYTE_PATTERN1 = 0x0f,
        BYTE_PATTERN2 = 0xf0,
        // Alternate markers per MessageSpecification.md
        BYTE_START_ALT = 0x99,   // repeated twice
        BYTE_PATTERN_ALT = 0xa9, // repeated twice
    };

    enum RxExpect : uint8_t {
        START1,
        START2,
        NEXT_BLOCK,
        PATTERN1,
        PATTERN2,
        HEADER1,
        HEADER2,
        META1,
        META2,
        DATA_FIRSTBLOCK,
        DATA,
    };

    /**
     * Refresh the interrupted-transfer timeout deadline.
     *
     * @param now_ms Current `millis()` value.
     */
    void armFrameTimeout_(unsigned long now_ms);

    /**
     * Abort an interrupted transfer and restore the upstream timeout message.
     */
    void handleTimeout_();

    /**
     * Remember a framing event for the bring-up log; a no-op in builds without modem diagnostics.
     *
     * @param event One of the `DiagEvent` flags.
     */
    inline void noteEvent_(uint8_t event)
    {
#ifdef MODEM_DIAGNOSTICS
        diag_events_ |= event;
#else
        (void)event;
#endif
    }

#ifdef MODEM_FAST_RX
    /**
     * Take a finished block of the fast protocol from the modem and store its page.
     *
     * @param now_ms Current `millis()` value.
     */
    void processFastBlock_(unsigned long now_ms);

    FastSession<Storage> fast_session_;
    // Non-zero while the slow protocol is ignored because a fast transfer is running or just delivered the same data.
    unsigned long slow_hold_until_ms_ = 0;
#endif

    RxExpect state_ = START1;
    uint8_t rx_buf_[32];
    uint8_t rx_pos_ = 0;
    uint16_t remaining_ = 0;
    unsigned long frame_timeout_at_ms_ = 0;
    // Keep diagnostics intentionally small; the ATtiny88 only has 512 bytes of SRAM.
    bool frame_complete_ = false;
    bool frame_payload_complete_ = false;
#ifdef MODEM_DIAGNOSTICS
    uint8_t diag_last8_[8] = {0};
    uint8_t diag_idx_ = 0;
    uint8_t diag_start8_[8] = {0};
    uint8_t diag_start_count_ = 0;
    bool diag_start_capture_ = false;
    uint8_t diag_events_ = 0;
    uint16_t diag_length_ = 0;
#endif

#ifdef RX_BUFFERED_STORE
    // Buffered store: collect 32B pages in RAM, flush to EEPROM at END
    #ifndef STORE_MAX_PAGES
    #define STORE_MAX_PAGES 2
    #endif
    uint8_t store_pages_[STORE_MAX_PAGES][32];
    uint8_t store_pages_used_ = 0; // number of filled 32B pages
    uint8_t store_partial_len_ = 0; // bytes in current (incomplete) page
#endif
};

extern ModemReceiver modemReceiver;
