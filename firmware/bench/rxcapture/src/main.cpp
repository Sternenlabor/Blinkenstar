/*
 * Bench helper: record what the audio input looks like to the ADC.
 *
 * The board has no data path back to the host except the ISP connector. This image therefore captures
 * bursts of ADC samples into RAM and copies them into its own flash, where avrdude can read them. It can
 * drive the LED matrix with a fixed pattern meanwhile, to show how much of the display's supply noise
 * reaches the audio input.
 *
 * The host (scripts/lib/adc-capture.mjs, `npm run adc:capture`) writes the settings to the internal EEPROM
 * and reads the result. Every avrdude run resets the MCU, which starts the next capture.
 *
 * Writing flash from the application needs the SELFPRGEN fuse: efuse 0xfe instead of the usual 0xff.
 * Restore the normal fuses when the normal firmware goes back on the board.
 *
 * Internal EEPROM layout:
 *   0x00..0x0e  settings, see struct Config
 *   0x20        number of bursts written to flash so far
 *   0x21..0x22  idle level: mean of 1024 samples before the capture, in ADC counts
 *   0x23        state: STATE_ARMED while waiting or capturing, STATE_DONE when all bursts are in flash
 *   0x24..0x25  smallest of those 1024 samples
 *   0x26..0x27  largest of those 1024 samples
 *
 * Flash layout: burst n occupies BURST_BYTES bytes from CAPTURE_BASE + n * BURST_BYTES. The image itself
 * has to stay below CAPTURE_BASE.
 */
#include <avr/io.h>
#include <avr/interrupt.h>
#include <avr/eeprom.h>
#include <avr/boot.h>
#include <util/delay.h>

#define CAPTURE_BASE 0x0800u
// Six flash pages of 64 bytes; 384 samples are 20 ms at the firmware's 19.2 kHz.
#define BURST_BYTES 384u
#define MAX_BURSTS 16u

#define CONFIG_MAGIC 0xC5
#define STATE_ARMED 0x11
#define STATE_DONE 0xA5

/**
 * Capture settings as the host writes them to the start of the internal EEPROM.
 */
struct Config
{
    uint8_t magic;     ///< CONFIG_MAGIC when the settings are valid.
    uint8_t adps;      ///< ADC prescaler bits; 5 is the firmware's setting (19.2 kHz), 4 doubles the rate.
    uint8_t format;    ///< 0 stores sample >> 2, 1 stores sample - offset + 128, clamped to a byte.
    uint8_t pattern;   ///< Display pattern, see setPattern().
    uint8_t trigger;   ///< 0 starts after the delay, 1 waits until a signal exceeds the threshold first.
    uint8_t threshold; ///< Trigger threshold in ADC counts around the idle level.
    uint16_t delay16;  ///< Delay before the first burst in units of 16 ADC samples.
    uint8_t bursts;    ///< Number of bursts.
    uint16_t gap16;    ///< Gap between bursts in units of 16 ADC samples.
    uint8_t bias;      ///< 1 drives PA3 high like the firmware does to bias the audio front end.
    uint8_t decim;     ///< Keep every n-th sample.
    uint16_t offset;   ///< Offset for format 1; 0xFFFF uses the measured idle level.
};

static Config cfg;
static uint8_t buf[BURST_BYTES];
static volatile uint16_t pos;
static volatile uint8_t capturing;
static volatile uint16_t ticks; // counts ADC samples; the only time base of this image
static volatile uint16_t last_sample;
static uint8_t decim_cnt;
static uint16_t zoom_offset;
static uint8_t disp[8];
static uint8_t col;

/**
 * Multiplex the LED matrix: one column every 256 us, like the firmware's display interrupt.
 */
ISR(TIMER1_COMPA_vect)
{
    PORTB = 0x00;
    PORTD = disp[col];
    PORTB = (uint8_t)(1 << col);
    col = (col + 1) & 7;
}

/**
 * Take one ADC sample and, during a burst, store it in the burst buffer.
 */
ISR(ADC_vect)
{
    uint16_t s = ADC;
    last_sample = s;
    ticks++;
    if (!capturing)
        return;
    if (++decim_cnt < cfg.decim)
        return;
    decim_cnt = 0;
    uint8_t v;
    if (cfg.format == 0)
    {
        v = (uint8_t)(s >> 2);
    }
    else
    {
        // Zoomed format: full 10-bit resolution around the idle level for small signals.
        int16_t d = (int16_t)s - (int16_t)zoom_offset + 128;
        if (d < 0)
            d = 0;
        if (d > 255)
            d = 255;
        v = (uint8_t)d;
    }
    buf[pos++] = v;
    if (pos >= BURST_BYTES)
        capturing = 0;
}

/**
 * Erase one flash page and write new contents to it.
 *
 * @param addr Byte address of the page.
 * @param data SPM_PAGESIZE bytes to write.
 */
static void flashWritePage(uint16_t addr, const uint8_t *data)
{
    uint8_t sreg = SREG;
    // The SPM sequence is timed; neither interrupt may come in between.
    cli();
    boot_page_erase(addr);
    boot_spm_busy_wait();
    for (uint8_t i = 0; i < SPM_PAGESIZE; i += 2)
    {
        uint16_t w = data[i] | ((uint16_t)data[i + 1] << 8);
        boot_page_fill(addr + i, w);
    }
    boot_page_write(addr);
    boot_spm_busy_wait();
    SREG = sreg;
}

/**
 * Read the ADC sample counter without tearing.
 *
 * @returns Number of samples taken so far, wrapping at 65536.
 */
static uint16_t readTicks()
{
    cli();
    uint16_t t = ticks;
    sei();
    return t;
}

/**
 * Read the latest ADC sample without tearing.
 *
 * @returns Latest 10-bit sample.
 */
static uint16_t readSample()
{
    cli();
    uint16_t s = last_sample;
    sei();
    return s;
}

/**
 * Wait for a multiple of 16 ADC samples.
 *
 * @param n16 Number of 16-sample units to wait.
 */
static void wait16(uint16_t n16)
{
    while (n16--)
    {
        uint16_t start = readTicks();
        while ((uint16_t)(readTicks() - start) < 16)
        {
        }
    }
}

/**
 * Fill the display buffer with one of the fixed test patterns. The rows are active low.
 *
 * @param pattern 0 off, 1 all on, 2 checkerboard, 3 one pixel, 4 left half on, 5 every other column on,
 *                6 a frame like the firmware's transfer cue.
 */
static void setPattern(uint8_t pattern)
{
    for (uint8_t i = 0; i < 8; ++i)
    {
        uint8_t v = 0xFF;
        switch (pattern)
        {
        case 1: v = 0x00; break;
        case 2: v = (i & 1) ? 0xAA : 0x55; break;
        case 3: v = (i == 3) ? (uint8_t)~0x08 : 0xFF; break;
        case 4: v = (i < 4) ? 0x00 : 0xFF; break;
        case 5: v = (i & 1) ? 0xFF : 0x00; break;
        case 6: v = (i == 2) ? (uint8_t)~0x07 : (i == 3) ? (uint8_t)~0x33 : (i == 4) ? (uint8_t)~0x55 : (i == 5) ? (uint8_t)~0x98 : 0xFF; break;
        default: break;
        }
        disp[i] = v;
    }
}

/**
 * Run one capture as the settings describe, store it in flash and then idle.
 *
 * @returns Never.
 */
int main()
{
    eeprom_read_block(&cfg, (const void *)0, sizeof(cfg));
    if (cfg.magic != CONFIG_MAGIC)
    {
        // No settings yet: one immediate burst with all LEDs on.
        cfg.adps = 5; cfg.format = 0; cfg.pattern = 1; cfg.trigger = 0; cfg.threshold = 40;
        cfg.delay16 = 1200; cfg.bursts = 1; cfg.gap16 = 0; cfg.bias = 1; cfg.decim = 1; cfg.offset = 0xFFFF;
    }
    if (cfg.decim == 0)
        cfg.decim = 1;
    if (cfg.bursts > MAX_BURSTS)
        cfg.bursts = MAX_BURSTS;

    if (cfg.pattern != 0)
    {
        DDRB = 0xFF;
        DDRD = 0xFF;
        setPattern(cfg.pattern);
        TCCR1A = 0;
        TCCR1B = _BV(WGM12) | _BV(CS10);
        OCR1A = 2047; // 256 us at 8 MHz
        TIMSK1 = _BV(OCIE1A);
    }

    if (cfg.bias)
    {
        DDRA |= _BV(PA3);
        PORTA |= _BV(PA3);
    }
    // Same input and reference as the firmware's modem: ADC6 against AVCC, free running.
    ADMUX = _BV(REFS0) | 6;
    DIDR0 |= _BV(ADC6D);
    ADCSRA = _BV(ADEN) | _BV(ADIE) | _BV(ADATE) | (cfg.adps & 7);
    ADCSRA |= _BV(ADSC);
    sei();

    // Let the bias settle, then measure the idle level and its spread.
    wait16(600);
    uint32_t sum = 0;
    uint16_t mn = 1023, mx = 0;
    uint16_t t0 = readTicks();
    for (uint16_t i = 0; i < 1024; ++i)
    {
        while (readTicks() == t0)
        {
        }
        t0 = readTicks();
        uint16_t s = readSample();
        sum += s;
        if (s < mn) mn = s;
        if (s > mx) mx = s;
    }
    uint16_t mid = (uint16_t)(sum >> 10);
    zoom_offset = (cfg.offset == 0xFFFF) ? mid : cfg.offset;
    eeprom_update_word((uint16_t *)0x21, mid);
    eeprom_update_word((uint16_t *)0x24, mn);
    eeprom_update_word((uint16_t *)0x26, mx);
    eeprom_update_byte((uint8_t *)0x20, 0);
    eeprom_update_byte((uint8_t *)0x23, STATE_ARMED);

    if (cfg.trigger == 1)
    {
        for (;;)
        {
            int16_t d = (int16_t)readSample() - (int16_t)mid;
            if (d < 0) d = -d;
            if (d > cfg.threshold)
                break;
        }
    }
    wait16(cfg.delay16);

    for (uint8_t b = 0; b < cfg.bursts; ++b)
    {
        cli();
        pos = 0;
        decim_cnt = 0;
        capturing = 1;
        sei();
        while (capturing)
        {
        }
        // Flash writes stop the CPU for a few milliseconds, so they happen between the bursts.
        uint16_t base = CAPTURE_BASE + (uint16_t)b * BURST_BYTES;
        for (uint16_t off = 0; off < BURST_BYTES; off += SPM_PAGESIZE)
        {
            flashWritePage(base + off, buf + off);
        }
        eeprom_update_byte((uint8_t *)0x20, b + 1);
        wait16(cfg.gap16);
    }
    eeprom_update_byte((uint8_t *)0x23, STATE_DONE);

    // A single centre pixel shows that the capture has finished.
    setPattern(3);
    for (;;)
    {
    }
}
