// Host probe for the fast transfer receiver: runs the firmware's FastDecoder and FastSession against a
// stream of 8-bit ADC samples read from stdin and reports what would have ended up on the EEPROM.
//
// Usage: FastTransferHost [latency]
//   latency  Number of samples the main loop needs before it takes a finished block (default 0).
//
// Output: one JSON object on stdout.
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "../lib/Modem/FastDecoder.h"
#include "../lib/Modem/FastSession.h"

/**
 * Minimal stand-in for the firmware's Storage class backed by an in-memory EEPROM image.
 */
class FakeStore
{
public:
    /**
     * Start with an erased EEPROM.
     */
    FakeStore()
    {
        memset(pages_, 0xFF, sizeof(pages_));
        memset(writes_, 0, sizeof(writes_));
    }

    /**
     * Mirror Storage::reset(): the entry count kept in RAM drops to zero.
     */
    void reset() { count_ = 0; }

    /**
     * Mirror Storage::sync(): persist the entry count in byte 0.
     */
    void sync()
    {
        pages_[0][0] = count_;
        ++syncs_;
    }

    /**
     * Store one 32-byte page.
     *
     * @param page Page number.
     * @param data Page contents.
     */
    void writePage(uint8_t page, const uint8_t *data)
    {
        memcpy(pages_[page], data, 32);
        ++writes_[page];
    }

    uint8_t pages_[256][32];
    uint16_t writes_[256];
    uint8_t count_ = 0xFF;
    unsigned syncs_ = 0;
};

/**
 * Print one page as a JSON string of hex digits.
 *
 * @param data Page contents.
 */
static void printHex(const uint8_t *data)
{
    putchar('"');
    for (uint8_t i = 0; i < 32; ++i)
    {
        printf("%02x", data[i]);
    }
    putchar('"');
}

/**
 * Feed stdin through the receiver and print the result summary.
 *
 * @param argc Argument count.
 * @param argv Optional main-loop latency in samples.
 * @returns Zero on success.
 */
int main(int argc, char **argv)
{
    const long latency = argc > 1 ? strtol(argv[1], nullptr, 10) : 0;

    static FastDecoder decoder;
    static FastSession<FakeStore> session;
    static FakeStore store;
    decoder.reset();

    unsigned long sample_index = 0;
    unsigned long blocks = 0;
    unsigned long crc_errors = 0;
    unsigned long started = 0;
    unsigned long progress = 0;
    unsigned long ignored = 0;
    unsigned long completed = 0;
    long completed_at = -1;
    long ready_since = -1;

    int value;
    while ((value = getchar()) != EOF)
    {
        decoder.onSample((uint8_t)value);
        ++sample_index;

        if (!decoder.ready())
        {
            continue;
        }
        if (ready_since < 0)
        {
            ready_since = (long)sample_index;
        }
        // The firmware's main loop notices a finished block some time after the interrupt completed it.
        if ((long)sample_index - ready_since < latency)
        {
            continue;
        }
        ready_since = -1;

        ++blocks;
        uint8_t block[FastDecoder::BLOCK_BYTES];
        memcpy(block, decoder.block(), sizeof(block));
        decoder.release();

        if (!FastDecoder::crcValid(block))
        {
            ++crc_errors;
            continue;
        }

        const uint16_t session_id = (uint16_t)(block[2] | (block[3] << 8));
        switch (session.onBlock(block[0], block[1], session_id, block + FastDecoder::HEADER_BYTES, store))
        {
        case FastSession<FakeStore>::STARTED:
            ++started;
            break;
        case FastSession<FakeStore>::PROGRESS:
            ++progress;
            break;
        case FastSession<FakeStore>::COMPLETE:
            ++completed;
            if (completed_at < 0)
            {
                completed_at = (long)sample_index;
            }
            break;
        default:
            ++ignored;
            break;
        }
    }

    printf("{\"samples\":%lu,\"blocks\":%lu,\"crcErrors\":%lu,\"started\":%lu,\"progress\":%lu,\"ignored\":%lu,", sample_index, blocks, crc_errors,
           started, progress, ignored);
    printf("\"completed\":%lu,\"completedAt\":%ld,\"active\":%s,\"stored\":%u,\"syncs\":%u,\"pages\":{", completed, completed_at,
           session.active() ? "true" : "false", session.stored(), store.syncs_);
    bool first = true;
    for (unsigned page = 0; page < 256; ++page)
    {
        if (store.writes_[page] == 0 && !(page == 0 && store.syncs_ > 0))
        {
            continue;
        }
        printf("%s\"%u\":{\"writes\":%u,\"data\":", first ? "" : ",", page, store.writes_[page]);
        printHex(store.pages_[page]);
        putchar('}');
        first = false;
    }
    printf("}}\n");
    return 0;
}
