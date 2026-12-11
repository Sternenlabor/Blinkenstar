/*
 * Bench helper: report the contents of the external EEPROM through the MCU's internal EEPROM.
 *
 * The external I2C EEPROM that holds the stored texts and animations is not reachable from the ISP
 * connector, but the internal EEPROM of the ATtiny88 is. This image reads a request from the internal
 * EEPROM, reads the requested part of the external EEPROM once, writes the answer back to the internal
 * EEPROM and then idles. The host (scripts/lib/eeprom-check.mjs) writes the request and reads the answer
 * with avrdude; every avrdude run resets the MCU, which starts the next request.
 *
 * Internal EEPROM layout:
 *   byte 0       first 32-byte page of the external EEPROM to report (0..255)
 *   byte 1       request: REQUEST_CHECKSUMS or REQUEST_RAW; replaced by RESULT_READY when the answer is valid
 *   byte 2..61   answer: the CRC-16/CCITT-FALSE of 30 consecutive pages, low byte first,
 *                or the first 60 bytes starting at the page
 */
#include <Arduino.h>
#include <avr/eeprom.h>
#include "TwiBus.h"

// Same device address and page size as firmware/lib/Storage.
static const uint8_t EEPROM_ADDRESS = 0x50;
static const uint8_t PAGE_BYTES = 32;
static const uint8_t PAGES_PER_RUN = 30;

static const uint8_t REQUEST_CHECKSUMS = 0x00;
static const uint8_t REQUEST_RAW = 0x01;
static const uint8_t RESULT_READY = 0xA5;

/**
 * Add one byte to a CRC-16/CCITT-FALSE checksum (polynomial 0x1021, most significant bit first).
 *
 * @param crc Checksum so far.
 * @param data Byte to add.
 * @returns Updated checksum.
 */
static uint16_t crcUpdate(uint16_t crc, uint8_t data)
{
    crc ^= (uint16_t)data << 8;
    for (uint8_t bit = 0; bit < 8; ++bit)
    {
        crc = (crc & 0x8000) ? (uint16_t)((crc << 1) ^ 0x1021) : (uint16_t)(crc << 1);
    }
    return crc;
}

/**
 * Read one 32-byte page of the external EEPROM.
 *
 * @param page Page number; eight pages share one value of the high address byte.
 * @param data Destination for the 32 bytes.
 */
static void readPage(uint8_t page, uint8_t *data)
{
    twiBus.read(EEPROM_ADDRESS, page / 8, (page % 8) * PAGE_BYTES, PAGE_BYTES, data);
}

/**
 * Answer the request found in the internal EEPROM once.
 */
void setup()
{
    const uint8_t start = eeprom_read_byte((const uint8_t *)0);
    const uint8_t request = eeprom_read_byte((const uint8_t *)1);
    uint8_t data[PAGE_BYTES];

    twiBus.enable();

    if (request == REQUEST_RAW)
    {
        // Two pages cover the 60 answer bytes; the page number wraps like the EEPROM address does.
        for (uint8_t i = 0; i < 2 * PAGES_PER_RUN; ++i)
        {
            if (i % PAGE_BYTES == 0)
            {
                readPage((uint8_t)(start + i / PAGE_BYTES), data);
            }
            eeprom_update_byte((uint8_t *)(2 + i), data[i % PAGE_BYTES]);
        }
    }
    else if (request == REQUEST_CHECKSUMS)
    {
        for (uint8_t i = 0; i < PAGES_PER_RUN; ++i)
        {
            readPage((uint8_t)(start + i), data);
            uint16_t crc = 0xFFFF;
            for (uint8_t k = 0; k < PAGE_BYTES; ++k)
            {
                crc = crcUpdate(crc, data[k]);
            }
            eeprom_update_word((uint16_t *)(2 + 2 * i), crc);
        }
    }
    else
    {
        // An erased internal EEPROM or an answer that was already given: nothing to do.
        return;
    }

    eeprom_update_byte((uint8_t *)1, RESULT_READY);
}

/**
 * Nothing left to do after the one request; the next avrdude run resets the MCU.
 */
void loop() {}
