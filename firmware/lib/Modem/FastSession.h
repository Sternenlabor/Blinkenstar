#pragma once

#include <stdint.h>

/*
 * Fast transfer, link layer.
 *
 * The editor sends the EEPROM image of the library as independent blocks, one 32-byte page per block.
 * Every block names the page it belongs to, so blocks may arrive in any order and a lost block only has
 * to be picked up from a later pass; the sender repeats the whole sequence. Each block also carries a
 * session id (random per transfer, never 0, the same in every pass) and the number of pages the transfer
 * consists of besides page 0.
 *
 * Page 0 starts with the entry count that tells the firmware whether the EEPROM holds a library. It is
 * therefore handled as the commit record: the count is cleared when a transfer starts and page 0 is only
 * written once every other page of the transfer is stored. A transfer that breaks off leaves an empty
 * library behind, never a mix of old and new entries.
 *
 * The storage backend is a template parameter so the host tests can run this logic against a fake EEPROM.
 * It needs reset() and sync() (clear and persist the entry count) and writePage(page, data).
 */
template <typename StoreT> class FastSession
{
public:
    enum Result : uint8_t
    {
        /** The block belongs to the transfer that has already been completed (a later pass of it). */
        IGNORED,
        /** First block of a new transfer; the stored library has been invalidated. */
        STARTED,
        /** Block of the running transfer, either a new page or one that is already stored. */
        PROGRESS,
        /** Page 0 has been written: the transfer is complete. */
        COMPLETE,
    };

    /**
     * Take one block that passed its CRC check.
     *
     * @param page EEPROM page the data belongs to (page * 32 is its byte address).
     * @param pages Number of pages in this transfer besides page 0.
     * @param session Id of the transfer the block belongs to.
     * @param data The 32 bytes of the page.
     * @param store Storage backend.
     * @returns What the block did to the transfer.
     */
    Result onBlock(uint8_t page, uint8_t pages, uint16_t session, uint8_t *data, StoreT &store)
    {
        if (session == done_session_)
        {
            return IGNORED;
        }

        Result result = PROGRESS;
        if (!active_ || session != session_ || pages != pages_)
        {
            session_ = session;
            pages_ = pages;
            stored_ = 0;
            for (uint8_t i = 0; i < sizeof(seen_); ++i)
            {
                seen_[i] = 0;
            }
            active_ = true;
            // The pages of the old library are about to be overwritten one by one: mark it empty first.
            store.reset();
            store.sync();
            result = STARTED;
        }

        if (page == 0)
        {
            // Commit record: only valid once everything it refers to is on the EEPROM.
            if (stored_ != pages_)
            {
                return result;
            }
            store.writePage(0, data);
            active_ = false;
            done_session_ = session;
            return COMPLETE;
        }

        uint8_t &slot = seen_[page >> 3];
        const uint8_t mask = (uint8_t)(1 << (page & 0x07));
        if (!(slot & mask))
        {
            store.writePage(page, data);
            slot |= mask;
            ++stored_;
        }
        return result;
    }

    /**
     * Report whether a transfer has started but is not complete yet.
     *
     * @returns `true` while pages of a transfer are still missing.
     */
    bool active() const { return active_; }

    /**
     * Give up the running transfer, for example after a timeout. Its session may start over later.
     */
    void abort() { active_ = false; }

    /**
     * Report how many pages of the running transfer are stored.
     *
     * @returns Number of stored pages, not counting page 0.
     */
    uint8_t stored() const { return stored_; }

    /**
     * Report how many pages the running transfer consists of.
     *
     * @returns Number of pages besides page 0.
     */
    uint8_t pages() const { return pages_; }

private:
    uint16_t session_ = 0;
    // Session 0 is never sent, so nothing is ignored before the first transfer has completed.
    uint16_t done_session_ = 0;
    uint8_t pages_ = 0;
    uint8_t stored_ = 0;
    bool active_ = false;
    // One bit per EEPROM page that the running transfer has already stored.
    uint8_t seen_[32];
};
