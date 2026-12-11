#include "Receiver.h"
#include "DebugSerial.h"
#include "Display.h"
#include "DiagLog.h"
#include "static_patterns.h"

ModemReceiver modemReceiver;

static bool storage_ready = false;

/**
 * Copy a built-in payload from PROGMEM into RAM and display it.
 *
 * @param pattern PROGMEM pattern beginning with the four-byte header.
 * @param buffer Destination buffer with room for `length` bytes.
 * @param length Number of bytes to copy from PROGMEM.
 * @returns `true` when the payload was accepted for display.
 */
static bool showProgmemPayload(const uint8_t *pattern, uint8_t *buffer, uint8_t length);

#if defined(JP1_DEBUG_SERIAL) && defined(JP1_DEBUG_RX_EVENTS)
namespace
{
/**
 * Emit one compact JP1 receive event marker.
 *
 * @param event Short event string to print.
 */
inline void logRxEvent(const char *event)
{
    debuglog::println(event);
}

/**
 * Emit the decoded payload length in the JP1 debug stream.
 *
 * @param length Payload length in bytes.
 */
inline void logRxLength(uint16_t length)
{
    debuglog::print("L");
    debuglog::printHex16(length);
    debuglog::write('\r');
    debuglog::write('\n');
}
} // namespace
#endif

/**
 * Decode a stored payload buffer into a temporary animation descriptor and show it.
 *
 * @param payload Stored payload buffer beginning with the four-byte header.
 * @param storage_backed `true` when later payload chunks can be reloaded from EEPROM.
 * @returns `true` when the payload looks valid enough to display.
 */
static bool showPayloadBuffer(uint8_t *payload, bool storage_backed = false)
{
    animation_t anim;
    uint8_t hdr0 = payload[0];
    uint8_t hdr1 = payload[1];
    anim.type = static_cast<AnimationType>(hdr0 >> 4);
    if (anim.type != AnimationType::TEXT && anim.type != AnimationType::FRAMES)
    {
        return false;
    }

    anim.length = ((hdr0 & 0x0F) << 8) | hdr1;
    if (anim.length == 0)
    {
        return false;
    }

    uint8_t p2 = payload[2];
    uint8_t p3 = payload[3];
    if (anim.type == AnimationType::TEXT)
    {
        anim.speed = 250 - (p2 & 0xF0);
        anim.delay = (p2 & 0x0F);
        anim.direction = (p3 >> 4);
        anim.repeat = (p3 & 0x0F);
    }
    else
    {
        anim.speed = 250 - ((p2 & 0x0F) << 4);
        anim.delay = (p3 >> 4);
        anim.direction = 0;
        anim.repeat = (p3 & 0x0F);
    }
    anim.data = payload + 4;
    if (storage_backed)
    {
        display.showFromStorage(&anim);
    }
    else
    {
        display.show(&anim);
    }
    return true;
}

#if !defined(RX_NO_STORAGE)
static uint8_t display_payload_buf[132];

/**
 * Show the upstream receive-start flashing animation from PROGMEM.
 */
static void showTransferFlashPattern()
{
    // Reuse the existing display payload buffer so the receive cue does not permanently consume extra SRAM.
    for (uint8_t i = 0; i < sizeof(flashingPattern); ++i)
    {
        display_payload_buf[i] = pgm_read_byte(flashingPattern + i);
    }

    showPayloadBuffer(display_payload_buf);
}
#endif

#if defined(RX_NO_STORAGE)
static uint8_t timeout_payload_buf[sizeof(timeoutPattern)];
#endif

/**
 * Show the upstream interrupted-transfer timeout message.
 */
static void showTimeoutPattern()
{
#if defined(RX_NO_STORAGE)
    showProgmemPayload(timeoutPattern, timeout_payload_buf, sizeof(timeoutPattern));
#else
    showProgmemPayload(timeoutPattern, display_payload_buf, sizeof(timeoutPattern));
#endif
}

static bool showProgmemPayload(const uint8_t *pattern, uint8_t *buffer, uint8_t length)
{
    for (uint8_t i = 0; i < length; ++i)
    {
        buffer[i] = pgm_read_byte(pattern + i);
    }

    return showPayloadBuffer(buffer);
}

#ifdef DIAG_RX
static uint8_t diag_hex[40];
static uint8_t diag_hex_len = 0;
static uint8_t diag_capture_count = 0;
static bool diag_showing_hex = false;
static uint8_t diag_raw[24];
static uint8_t diag_raw_len = 0;
static bool diag_showing_raw = false;
#endif

void ModemReceiver::begin()
{
    // Defer storage.enable() until a real frame starts to avoid interfering with display pins at boot
    storage_ready = false;
    fecModem.begin();
    debuglog::println("RX BEGIN");
    state_ = START1;
    diaglog::setState(static_cast<uint8_t>(state_));
    rx_pos_ = 0;
    remaining_ = 0;
    frame_timeout_at_ms_ = 0;
    frame_complete_ = false;
    frame_payload_complete_ = false;
#ifdef MODEM_DIAGNOSTICS
    diag_start_count_ = 0;
    diag_start_capture_ = false;
    diag_events_ = 0;
    diag_length_ = 0;
#endif
#ifdef DIAG_RX
    diag_hex_len = 0;
    diag_capture_count = 0;
    diag_showing_hex = false;
    diag_raw_len = 0;
    diag_showing_raw = false;
#endif
#ifdef RX_BUFFERED_STORE
    store_pages_used_ = 0;
    store_partial_len_ = 0;
#endif
}

void ModemReceiver::end()
{
    fecModem.end();
    debuglog::println("RX END");
}

#if !defined(RX_NO_STORAGE)
bool ModemReceiver::showStoredPattern(uint8_t idx)
{
    storage.enable();
    if (!storage.hasData() || idx >= storage.numPatterns())
    {
        return false;
    }

    storage.load(idx, display_payload_buf);
    return showPayloadBuffer(display_payload_buf, true);
}
#endif

/**
 * Refresh the receive watchdog deadline after one more framed byte arrives.
 *
 * @param now_ms Current `millis()` value.
 */
void ModemReceiver::armFrameTimeout_(unsigned long now_ms)
{
    frame_timeout_at_ms_ = now_ms + FRAME_TIMEOUT_MS;
}

/**
 * Abort a stalled transfer and restore the upstream timeout message.
 */
void ModemReceiver::handleTimeout_()
{
    state_ = START1;
    diaglog::setState(static_cast<uint8_t>(state_));
    rx_pos_ = 0;
    remaining_ = 0;
    frame_timeout_at_ms_ = 0;
    frame_complete_ = false;
    frame_payload_complete_ = false;
    fecModem.clear();
#ifdef MODEM_DIAGNOSTICS
    diag_start_count_ = 0;
    diag_start_capture_ = false;
    diag_length_ = 0;
    g_modem.clearRecentRaw();
#endif
#ifdef MODEM_FAST_RX
    fast_session_.abort();
#endif
    showTimeoutPattern();
    debuglog::println("RX TIMEOUT");
#ifdef DIAG_RX
    diag_hex_len = 0;
    diag_capture_count = 0;
    diag_showing_hex = false;
    diag_raw_len = 0;
    diag_showing_raw = false;
#endif
#ifdef RX_BUFFERED_STORE
    store_pages_used_ = 0;
    store_partial_len_ = 0;
#endif
}

void ModemReceiver::process()
{
    // Only poll the ADC in explicit polling builds. In ISR builds this would
    // race the interrupt-driven demodulator and corrupt the receive state.
#ifdef RX_POLLING
    g_modem.poll(16);
#endif

    unsigned long now_ms = millis();
    // The deadline is only armed while a slow frame or a fast transfer is in progress.
    if (frame_timeout_at_ms_ != 0 && (long)(now_ms - frame_timeout_at_ms_) >= 0)
    {
        handleTimeout_();
        return;
    }

#ifdef MODEM_FAST_RX
    processFastBlock_(now_ms);
    if (slow_hold_until_ms_ != 0)
    {
        if ((long)(now_ms - slow_hold_until_ms_) >= 0)
        {
            slow_hold_until_ms_ = 0;
        }
        else
        {
            /*
             * The slow demodulator turns the fast signal into random bytes, and the editor follows the
             * fast signal with the slow one so that boards with older firmware receive the same data.
             * Neither may reach the slow parser while the fast transfer is running or has just finished.
             * After a finished transfer every byte keeps the hold alive, so it lasts until the editor is quiet.
             */
            if (fecModem.available())
            {
                fecModem.clear();
                if (!fast_session_.active())
                {
                    slow_hold_until_ms_ = now_ms + SLOW_HOLD_MS;
                }
            }
            return;
        }
    }
#endif

    uint8_t budget = 32;
    while (budget-- && fecModem.available())
    {
        uint8_t b = fecModem.read();
        now_ms = millis();
        if (state_ >= NEXT_BLOCK)
        {
            armFrameTimeout_(now_ms);
        }
        // Blink top-left pixel for 2 frames to indicate byte arrival
        display.setIndicator(0, 0, 2);
#ifdef MODEM_DIAGNOSTICS
        // Record last 8 decoded bytes for diagnostics
        diag_last8_[diag_idx_] = b;
        diag_idx_ = (uint8_t)((diag_idx_ + 1) & 0x07);
        if (diag_start_capture_ && diag_start_count_ < 8)
        {
            diag_start8_[diag_start_count_++] = b;
            if (diag_start_count_ >= 8)
            {
                diag_start_capture_ = false;
            }
        }
#endif

#ifdef DIAG_RX
        // Show RAW bytes (pre-FEC) after START: capture 4 and display
        if (!diag_showing_raw && state_ >= NEXT_BLOCK)
        {
            uint8_t tmp[8];
            uint8_t n = g_modem.getRecentRaw(tmp, 4);
            if (n >= 4)
            {
                auto to_hex = [](uint8_t n) -> uint8_t { n &= 0x0F; return (n < 10) ? (uint8_t)('0' + n) : (uint8_t)('A' + (n - 10)); };
                uint8_t len = 0;
                diag_raw[len++] = 'R'; diag_raw[len++] = 'W'; diag_raw[len++] = ':'; diag_raw[len++] = ' ';
                for (uint8_t i = 0; i < 4; ++i)
                {
                    diag_raw[len++] = to_hex(tmp[i] >> 4);
                    diag_raw[len++] = to_hex(tmp[i]);
                    diag_raw[len++] = ' ';
                }
                diag_raw_len = len;
                animation_t a; a.type = AnimationType::TEXT; a.length = diag_raw_len; a.speed = 10; a.delay = 0; a.direction = 0; a.repeat = 0; a.data = diag_raw;
                display.show(&a);
                diag_showing_raw = true;
            }
        }
#endif

        // Store bytes by default (header/meta/data), but only after PATTERN2
        if (state_ > PATTERN2)
        {
            rx_buf_[rx_pos_++] = b;
            if (state_ > META2)
            {
                if (remaining_)
                    remaining_--;
            }
        }

        switch (state_)
        {
        case START1:
            // Accept either 0xA5,0x5A (legacy v2) or 0x99,0x99 (alternate)
            if (b == BYTE_START1 || b == BYTE_START_ALT)
                state_ = START2;
            diaglog::setState(static_cast<uint8_t>(state_));
            break;
        case START2:
            if (b == BYTE_START2 || b == BYTE_START_ALT)
            {
                state_ = NEXT_BLOCK;
                diaglog::setState(static_cast<uint8_t>(state_));
                armFrameTimeout_(now_ms);
                frame_payload_complete_ = false;
                diaglog::markStart();
                noteEvent_(DIAG_EVENT_START);
#ifdef MODEM_DIAGNOSTICS
                diag_start_count_ = 0;
                diag_start_capture_ = true;
#endif
#ifdef MODEM_FAST_RX
                // A slow frame replaces whatever a fast transfer had stored so far.
                fast_session_.abort();
#endif
#if defined(JP1_DEBUG_SERIAL) && defined(JP1_DEBUG_RX_EVENTS)
                logRxEvent("S");
#endif
                // In diagnostics, no large buffering to conserve SRAM
#ifndef RX_NO_STORAGE
                if (!storage_ready)
                {
                    storage.enable();
                    storage_ready = true;
                }
                storage.reset();
                showTransferFlashPattern();
#endif
#ifdef RX_BUFFERED_STORE
                store_pages_used_ = 0;
                store_partial_len_ = 0;
#endif
#ifdef DIAG_RX
                diag_hex_len = 0;
                diag_capture_count = 0;
                diag_showing_hex = false;
#endif
            }
            else
            {
                state_ = (b == BYTE_START1) ? START2 : START1;
                diaglog::setState(static_cast<uint8_t>(state_));
            }
            break;
        case NEXT_BLOCK:
            // Accept either 0x0F,0xF0 or two times 0xA9 as PATTERN marker
            if (b == BYTE_PATTERN1 || b == BYTE_PATTERN_ALT)
            {
                state_ = PATTERN2;
                diaglog::setState(static_cast<uint8_t>(state_));
                diaglog::markPattern1();
                noteEvent_(DIAG_EVENT_PATTERN1);
#if defined(JP1_DEBUG_SERIAL) && defined(JP1_DEBUG_RX_EVENTS)
                logRxEvent("1");
#endif
            }
            else if (b == BYTE_END)
            {
                if (!frame_payload_complete_)
                {
                    state_ = START1;
                    diaglog::setState(static_cast<uint8_t>(state_));
                    rx_pos_ = 0;
                    remaining_ = 0;
                    frame_timeout_at_ms_ = 0;
                    fecModem.clear();
                    break;
                }
                diaglog::markEnd();
                noteEvent_(DIAG_EVENT_END);
#if defined(JP1_DEBUG_SERIAL) && defined(JP1_DEBUG_RX_EVENTS)
                logRxEvent("E");
#endif
                // End of frame: either store or show directly (diagnostic)
#if !defined(RX_NO_STORAGE) && !defined(RX_BUFFERED_STORE)
                storage.sync();
                state_ = START1;
                diaglog::setState(static_cast<uint8_t>(state_));
                frame_timeout_at_ms_ = 0;
                frame_payload_complete_ = false;
                fecModem.clear();
                frame_complete_ = true;
                diaglog::markFrame();
                noteEvent_(DIAG_EVENT_FRAME);
#if defined(JP1_DEBUG_SERIAL) && defined(JP1_DEBUG_RX_EVENTS)
                logRxEvent("F");
#endif

                // Reload the just-written payload so the user sees exactly what landed in EEPROM.
                storage.load(0, display_payload_buf);
                bool shown = showPayloadBuffer(display_payload_buf, true);
                diaglog::captureLoaded(display_payload_buf, storage.numPatterns(), shown);
#elif defined(RX_BUFFERED_STORE)
                // Flush buffered pages to EEPROM now
                if (!storage_ready)
                {
                    storage.enable();
                    storage_ready = true;
                }
                storage.reset();
                if (store_pages_used_ > 0)
                {
                    storage.save(store_pages_[0]);
                    for (uint8_t p = 1; p < store_pages_used_; ++p)
                    {
                        storage.append(store_pages_[p]);
                    }
                }
                storage.sync();
                state_ = START1;
                diaglog::setState(static_cast<uint8_t>(state_));
                frame_timeout_at_ms_ = 0;
                frame_payload_complete_ = false;
                fecModem.clear();
                frame_complete_ = true;
                diaglog::markFrame();
                noteEvent_(DIAG_EVENT_FRAME);
#if defined(JP1_DEBUG_SERIAL) && defined(JP1_DEBUG_RX_EVENTS)
                logRxEvent("F");
#endif

                // Reload the just-written payload so the display path matches the persisted bytes.
                storage.load(0, display_payload_buf);
                bool shown = showPayloadBuffer(display_payload_buf, true);
                diaglog::captureLoaded(display_payload_buf, storage.numPatterns(), shown);
                store_pages_used_ = 0;
                store_partial_len_ = 0;
#else
                state_ = START1;
                diaglog::setState(static_cast<uint8_t>(state_));
                frame_timeout_at_ms_ = 0;
                frame_payload_complete_ = false;
                fecModem.clear();
                frame_complete_ = true;
                diaglog::markFrame();
                noteEvent_(DIAG_EVENT_FRAME);
#if defined(JP1_DEBUG_SERIAL) && defined(JP1_DEBUG_RX_EVENTS)
                logRxEvent("F");
#endif
#ifdef DIAG_RX
                // If we captured some bytes but didn't reach 12 yet, show what we have
                if (!diag_showing_hex && diag_capture_count > 0)
                {
                    animation_t anim;
                    anim.type = AnimationType::TEXT;
                    anim.length = diag_hex_len;
                    anim.speed = 8;
                    anim.delay = 0;
                    anim.direction = 0;
                    anim.repeat = 0;
                    anim.data = diag_hex;
                    display.show(&anim);
                    diag_showing_hex = true;
                }
#endif
#endif
            }
            else
            {
                // Resynchronize fully after a broken post-start marker so the next real frame can reacquire START1.
                state_ = START1;
                diaglog::setState(static_cast<uint8_t>(state_));
                frame_timeout_at_ms_ = 0;
            }
            break;
        case PATTERN2:
            if (b == BYTE_PATTERN2 || b == BYTE_PATTERN_ALT)
            {
                state_ = HEADER1;
                diaglog::setState(static_cast<uint8_t>(state_));
                diaglog::markPattern2();
                rx_pos_ = 0;
                noteEvent_(DIAG_EVENT_PATTERN2);
#if defined(JP1_DEBUG_SERIAL) && defined(JP1_DEBUG_RX_EVENTS)
                logRxEvent("2");
#endif
            }
            else
            {
                // A broken PATTERN marker means we lost framing, so restart from START1 like the original firmware.
                state_ = START1;
                diaglog::setState(static_cast<uint8_t>(state_));
                frame_timeout_at_ms_ = 0;
            }
            break;
        case HEADER1:
            state_ = HEADER2;
            diaglog::setState(static_cast<uint8_t>(state_));
            // Header uses 12 bits of payload length split across the first two bytes.
            remaining_ = (b & 0x0F) << 8;
            break;
        case HEADER2:
            state_ = META1;
            diaglog::setState(static_cast<uint8_t>(state_));
            remaining_ += b;
#ifdef MODEM_DIAGNOSTICS
            diag_length_ = remaining_;
#endif
            diaglog::setLength(remaining_);
#if defined(JP1_DEBUG_SERIAL) && defined(JP1_DEBUG_RX_EVENTS)
            logRxLength(remaining_);
#endif
            break;
        case META1:
            state_ = META2;
            diaglog::setState(static_cast<uint8_t>(state_));
            break;
        case META2:
            state_ = DATA_FIRSTBLOCK;
            diaglog::setState(static_cast<uint8_t>(state_));
            if (remaining_ == 0)
            {
                state_ = NEXT_BLOCK;
                diaglog::setState(static_cast<uint8_t>(state_));
            }
            break;
        case DATA_FIRSTBLOCK:
            if (remaining_ == 0)
            {
                state_ = NEXT_BLOCK;
                diaglog::setState(static_cast<uint8_t>(state_));
                frame_payload_complete_ = true;
#if !defined(RX_NO_STORAGE) && !defined(RX_BUFFERED_STORE)
                diaglog::captureFirstPage(rx_buf_);
                diaglog::markSave();
                storage.save(rx_buf_);
                storage.sync();
                display.setIndicator(0, 0, 2);
                display.setIndicator(0, 7, 2);
#endif
#ifdef RX_BUFFERED_STORE
                if (rx_pos_)
                {
                    if (store_pages_used_ < STORE_MAX_PAGES)
                    {
                        // Pad the short terminal page so EEPROM writes stay aligned to 32-byte device pages.
                        for (uint8_t i = rx_pos_; i < 32; ++i) rx_buf_[i] = 0;
                        for (uint8_t i = 0; i < 32; ++i) store_pages_[store_pages_used_][i] = rx_buf_[i];
                        store_pages_used_++;
                        store_partial_len_ = 0;
                    }
                }
#endif
            }
            else if (rx_pos_ == 32)
            {
                state_ = DATA;
                diaglog::setState(static_cast<uint8_t>(state_));
                rx_pos_ = 0;
#if !defined(RX_NO_STORAGE) && !defined(RX_BUFFERED_STORE)
                diaglog::captureFirstPage(rx_buf_);
                diaglog::markSave();
                storage.save(rx_buf_);
                display.setIndicator(1, 0, 2);
                display.setIndicator(1, 7, 2);
#endif
#ifdef RX_BUFFERED_STORE
                if (store_pages_used_ < STORE_MAX_PAGES)
                {
                    for (uint8_t i = 0; i < 32; ++i) store_pages_[store_pages_used_][i] = rx_buf_[i];
                    store_pages_used_++;
                    store_partial_len_ = 0;
                }
#endif
            }
            break;
        case DATA:
            if (remaining_ == 0)
            {
                state_ = NEXT_BLOCK;
                diaglog::setState(static_cast<uint8_t>(state_));
                frame_payload_complete_ = true;
#if !defined(RX_NO_STORAGE) && !defined(RX_BUFFERED_STORE)
                diaglog::markAppend();
                storage.append(rx_buf_);
                storage.sync();
                display.setIndicator(2, 0, 2);
                display.setIndicator(2, 7, 2);
#endif
            }
            else if (rx_pos_ == 32)
            {
                rx_pos_ = 0;
#if !defined(RX_NO_STORAGE) && !defined(RX_BUFFERED_STORE)
                diaglog::markAppend();
                storage.append(rx_buf_);
                display.setIndicator(3, 0, 2);
                display.setIndicator(3, 7, 2);
#endif
#ifdef RX_BUFFERED_STORE
                if (store_pages_used_ < STORE_MAX_PAGES)
                {
                    for (uint8_t i = 0; i < 32; ++i) store_pages_[store_pages_used_][i] = rx_buf_[i];
                    store_pages_used_++;
                    store_partial_len_ = 0;
                }
#endif
            }
            break;
        default:
            state_ = START1;
            diaglog::setState(static_cast<uint8_t>(state_));
            frame_timeout_at_ms_ = 0;
            break;
        }
    }
}

bool ModemReceiver::isBusy()
{
#ifdef MODEM_FAST_RX
    // A finished block blocks the decoder until process() has taken it. This is the only way a fast
    // signal too weak for the slow demodulator keeps the CPU awake before its first block is accepted.
    if (g_modem.fast().ready())
    {
        return true;
    }
#endif
    // The deadline is armed while a slow frame or a fast transfer is in progress.
    return g_modem.signalPresent() || frame_timeout_at_ms_ != 0;
}

bool ModemReceiver::hasFrameComplete()
{
    bool v = frame_complete_;
    frame_complete_ = false;
    return v;
}

#ifdef MODEM_FAST_RX
void ModemReceiver::processFastBlock_(unsigned long now_ms)
{
    FastDecoder &decoder = g_modem.fast();
    if (!decoder.ready())
    {
        return;
    }

    const uint8_t *block = decoder.block();
    if (!FastDecoder::crcValid(block))
    {
        decoder.release();
        return;
    }

    const uint8_t page = block[0];
    const uint8_t pages = block[1];
    const uint16_t session = block[2] | ((uint16_t)block[3] << 8);
    // Copy the page out and hand the buffer back before the slow EEPROM write,
    // so the interrupt can already collect the next block.
    for (uint8_t i = 0; i < FastDecoder::DATA_BYTES; ++i)
    {
        rx_buf_[i] = block[FastDecoder::HEADER_BYTES + i];
    }
    decoder.release();

    // rx_buf_ is shared with the slow parser, so a slow frame that was in progress is void now.
    state_ = START1;
    frame_timeout_at_ms_ = 0;
    fecModem.clear();

    if (!storage_ready)
    {
        storage.enable();
        storage_ready = true;
    }

    switch (fast_session_.onBlock(page, pages, session, rx_buf_, storage))
    {
    case FastSession<Storage>::STARTED:
        showTransferFlashPattern();
        // fall through
    case FastSession<Storage>::PROGRESS:
        armFrameTimeout_(now_ms);
        display.setIndicator(0, 0, 2);
        // Short hold: if the fast signal stops before the transfer is complete, the slow copy may take over.
        slow_hold_until_ms_ = now_ms + BLOCK_HOLD_MS;
        break;
    case FastSession<Storage>::COMPLETE:
        frame_complete_ = true;
        // Show what actually landed on the EEPROM; an empty library falls back to the boot text.
        if (!showStoredPattern(0))
        {
            display.showBootMessage();
        }
        // fall through
    default:
        // Complete, or a later pass of a transfer that is already complete: skip the slow copy.
        slow_hold_until_ms_ = now_ms + SLOW_HOLD_MS;
        break;
    }
}
#endif

#ifdef MODEM_DIAGNOSTICS
uint8_t ModemReceiver::consumeDiagEvents()
{
    uint8_t events = diag_events_;
    diag_events_ = 0;
    return events;
}

uint16_t ModemReceiver::getDiagLength() const
{
    return diag_length_;
}
#endif

bool ModemReceiver::isShowingHex() const
{
#ifdef DIAG_RX
    return diag_showing_hex;
#else
    return false;
#endif
}

bool ModemReceiver::isShowingRaw() const
{
#ifdef DIAG_RX
    return diag_showing_raw;
#else
    return false;
#endif
}

#ifdef MODEM_DIAGNOSTICS
void ModemReceiver::getLastBytes(uint8_t *out8)
{
    // Return bytes in chronological order: oldest at column 0
    uint8_t idx = diag_idx_;
    for (uint8_t i = 0; i < 8; ++i)
    {
        out8[i] = diag_last8_[idx];
        idx = (uint8_t)((idx + 1) & 0x07);
    }
}

void ModemReceiver::getStartBytes(uint8_t *out8, uint8_t &count)
{
    count = diag_start_count_;
    for (uint8_t i = 0; i < 8; ++i)
    {
        out8[i] = diag_start8_[i];
    }
}
#endif
