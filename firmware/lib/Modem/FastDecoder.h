#pragma once

#include <stdint.h>

/*
 * Fast transfer, physical layer ("interval code").
 *
 * The sender plays a two-level signal. Only the time between two level changes carries information,
 * so the decoder is independent of polarity and, within wide limits, of amplitude:
 *
 *   short interval (271 us, 13 samples at 48 kHz) -> bit 0
 *   long interval  (542 us, 26 samples at 48 kHz) -> bit 1
 *   sync interval (1083 us, 52 samples at 48 kHz) -> start of a block
 *
 * A block is the sync interval followed by BLOCK_BYTES bytes, least significant bit first. Short
 * intervals in front of the sync interval are filler and are ignored.
 *
 * The decoder is fed with 8-bit ADC samples at 19.23 kHz (8 MHz / 32 / 13), the sampling rate of the
 * original firmware, where the three interval lengths measure 5.2, 10.4 and 20.8 samples. It has no
 * AVR dependencies so the host tests can run the exact code of the interrupt handler against
 * simulated and recorded signals.
 */
class FastDecoder
{
public:
    /** Bytes in front of the page data: page number, page count, session id (low, high). */
    static constexpr uint8_t HEADER_BYTES = 4;
    /** Page data bytes per block; one block carries exactly one EEPROM page. */
    static constexpr uint8_t DATA_BYTES = 32;
    /** Header, page data and CRC-16. */
    static constexpr uint8_t BLOCK_BYTES = HEADER_BYTES + DATA_BYTES + 2;

    /*
     * Interval classes in ADC samples. A count is the true length rounded down or up, so the nominal
     * lengths read 5 or 6, 10 or 11 and 20 or 21. With an RC oscillator that is 10 % off they read
     * 4 to 6, 9 to 12 and 18 to 23. The limits leave at least one more sample of margin on every side
     * for a sample that the interrupt served late.
     */
    /** Shortest interval accepted as a bit; anything shorter is a glitch and aborts the block. */
    static constexpr uint8_t SHORT_MIN = 3;
    /** Longest interval decoded as bit 0. */
    static constexpr uint8_t SHORT_MAX = 7;
    /** Longest interval decoded as bit 1. */
    static constexpr uint8_t LONG_MAX = 14;
    /** Longest interval accepted as block sync; anything longer is a pause. */
    static constexpr uint8_t SYNC_MAX = 30;

    /** Smallest comparator hysteresis in 8-bit ADC steps, keeps idle noise from producing edges. */
    static constexpr uint8_t MIN_HYSTERESIS = 2;

    /**
     * Return the decoder to its idle state and forget the tracked signal envelope.
     */
    void reset()
    {
        win_max_ = 0;
        win_min_ = 0xFF;
        win_count_ = 0;
        // No edges until the first envelope window has been measured.
        thr_hi_ = 0xFF;
        thr_lo_ = 0;
        level_ = 0;
        interval_ = 0;
        byte_ = 0;
        pos_ = 0;
        receiving_ = false;
        ready_ = false;
    }

    /**
     * Consume one ADC sample. Runs in the ADC interrupt, once every 52 us.
     *
     * @param sample Upper eight bits of the ADC conversion.
     */
    inline __attribute__((always_inline)) void onSample(uint8_t sample)
    {
        // Track the envelope; the comparator thresholds follow it once per 256 samples (13 ms).
        if (sample > win_max_)
        {
            win_max_ = sample;
        }
        if (sample < win_min_)
        {
            win_min_ = sample;
        }
        if (++win_count_ == 0)
        {
            updateThresholds_();
        }

        uint8_t interval = interval_;
        if (interval != 0xFF)
        {
            ++interval;
        }

        // Comparator with hysteresis: the level only flips once the signal has crossed the far threshold.
        if (level_ ? (sample >= thr_lo_) : (sample <= thr_hi_))
        {
            interval_ = interval;
            return;
        }
        level_ ^= 1;
        interval_ = 0;
        onInterval_(interval);
    }

    /**
     * Report whether a complete block is waiting. The decoder keeps the block untouched, and ignores
     * new blocks, until release() is called.
     *
     * @returns `true` while a block is waiting for the main loop.
     */
    bool ready() const { return ready_; }

    /**
     * Access the waiting block: header, page data and CRC, BLOCK_BYTES in total.
     *
     * @returns Pointer to the block buffer; only valid while ready() is `true`.
     */
    const uint8_t *block() const { return buf_; }

    /**
     * Hand the block buffer back to the decoder so the next block can be received.
     */
    void release() { ready_ = false; }

    /**
     * Fold one byte into a CRC-16/CCITT-FALSE checksum (polynomial 0x1021, most significant bit first).
     *
     * @param crc Checksum so far; start with 0xFFFF.
     * @param data Next byte.
     * @returns Updated checksum.
     */
    static uint16_t crcUpdate(uint16_t crc, uint8_t data)
    {
        crc ^= (uint16_t)data << 8;
        for (uint8_t i = 0; i < 8; ++i)
        {
            crc = (crc & 0x8000) ? (uint16_t)((crc << 1) ^ 0x1021) : (uint16_t)(crc << 1);
        }
        return crc;
    }

    /**
     * Check the CRC of a complete block. The checksum covers header and page data and is sent high byte first.
     *
     * @param block Pointer to BLOCK_BYTES bytes.
     * @returns `true` when the block arrived intact.
     */
    static bool crcValid(const uint8_t *block)
    {
        uint16_t crc = 0xFFFF;
        for (uint8_t i = 0; i < BLOCK_BYTES; ++i)
        {
            crc = crcUpdate(crc, block[i]);
        }
        // Running the CRC over the data and its own checksum leaves zero for an intact block.
        return crc == 0;
    }

private:
    /**
     * Place the comparator thresholds around the middle of the envelope seen in the last window.
     */
    inline __attribute__((always_inline)) void updateThresholds_()
    {
        const uint8_t span = win_max_ - win_min_;
        const uint8_t mid = win_min_ + (span >> 1);
        // A quarter of the amplitude tolerates droop and ringing but still rejects display noise.
        uint8_t hysteresis = span >> 3;
        if (hysteresis < MIN_HYSTERESIS)
        {
            hysteresis = MIN_HYSTERESIS;
        }
        thr_hi_ = mid + hysteresis;
        thr_lo_ = mid - hysteresis;
        win_max_ = 0;
        win_min_ = 0xFF;
    }

    /**
     * Classify one measured interval and feed it into the block assembler.
     *
     * @param interval Samples between the previous and the current level change.
     */
    inline __attribute__((always_inline)) void onInterval_(uint8_t interval)
    {
        if (interval > LONG_MAX)
        {
            // A sync interval always restarts block assembly, so a damaged block never costs its successor.
            receiving_ = (interval <= SYNC_MAX) && !ready_;
            pos_ = 0;
            // The set top bit travels down while the eight bits of a byte are shifted in.
            byte_ = 0x80;
            return;
        }
        if (!receiving_)
        {
            return;
        }
        if (interval < SHORT_MIN)
        {
            receiving_ = false;
            return;
        }

        uint8_t byte = byte_;
        const bool complete = byte & 0x01;
        byte >>= 1;
        if (interval > SHORT_MAX)
        {
            byte |= 0x80;
        }
        if (!complete)
        {
            byte_ = byte;
            return;
        }

        byte_ = 0x80;
        buf_[pos_] = byte;
        if (++pos_ == BLOCK_BYTES)
        {
            receiving_ = false;
            ready_ = true;
        }
    }

    uint8_t win_max_ = 0;
    uint8_t win_min_ = 0xFF;
    uint8_t win_count_ = 0;
    uint8_t thr_hi_ = 0xFF;
    uint8_t thr_lo_ = 0;
    uint8_t level_ = 0;
    uint8_t interval_ = 0;
    uint8_t byte_ = 0;
    uint8_t pos_ = 0;
    bool receiving_ = false;
    volatile bool ready_ = false;
    uint8_t buf_[BLOCK_BYTES];
};
