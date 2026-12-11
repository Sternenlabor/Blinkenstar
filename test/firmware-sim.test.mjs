import test from 'node:test'
import assert from 'node:assert/strict'

import {
    ADC_IDLE_LEVEL,
    BoardSimulator,
    CPU_HZ,
    EEPROM_BYTES,
    FLASH_BYTES,
    parseIntelHex,
    sharesBetween
} from '../scripts/lib/firmware-sim.mjs'

/*
 * The board model is checked with programs of a few instructions whose behaviour on the chip follows
 * directly from the datasheet: timer periods, the sleep modes, the ADC timing. The complete firmware
 * runs through the model in power-simulation.test.mjs.
 */

/** Instructions without operands. */
const SEI = 0x9478
const SLEEP = 0x9588
const RETI = 0x9518

/** Word address of the main program, right behind the 20 interrupt vectors of the ATtiny88. */
const MAIN_ADDRESS = 20

/** Registers in the data space, see avr/iotn88.h. */
const SMCR_IO = 0x33
const PORTC_IO = 0x08
const DDRA_IO = 0x0d
const PORTA_IO = 0x0e
const PCICR = 0x68
const PCMSK1 = 0x6c
const TIMSK1 = 0x6f
const ADCL = 0x78
const ADCH = 0x79
const ADCSRA = 0x7a
const ADMUX = 0x7c
const TCCR1B = 0x81
const OCR1AL = 0x88
const OCR1AH = 0x89

/** Interrupt vector numbers. */
const VECTOR_PCINT1 = 4
const VECTOR_TIMER1_COMPA = 9
const VECTOR_ADC = 16

/**
 * LDI: load a constant into one of the registers r16 to r31.
 *
 * @param {number} register Register number.
 * @param {number} value Constant.
 * @returns {number} Opcode.
 */
function ldi(register, value) {
    return 0xe000 | ((value & 0xf0) << 4) | ((register - 16) << 4) | (value & 0x0f)
}

/**
 * OUT: write a register to an I/O address below 0x40.
 *
 * @param {number} io I/O address, the data address minus 0x20.
 * @param {number} register Register number.
 * @returns {number} Opcode.
 */
function out(io, register) {
    return 0xb800 | ((io & 0x30) << 5) | (register << 4) | (io & 0x0f)
}

/**
 * STS: write a register to a data address.
 *
 * @param {number} address Data address.
 * @param {number} register Register number.
 * @returns {number[]} The two words of the instruction.
 */
function sts(address, register) {
    return [0x9200 | (register << 4), address]
}

/**
 * LDS: read a data address into a register.
 *
 * @param {number} register Register number.
 * @param {number} address Data address.
 * @returns {number[]} The two words of the instruction.
 */
function lds(register, address) {
    return [0x9000 | (register << 4), address]
}

/**
 * INC: add one to a register.
 *
 * @param {number} register Register number.
 * @returns {number} Opcode.
 */
function inc(register) {
    return 0x9403 | (register << 4)
}

/**
 * MOV: copy a register.
 *
 * @param {number} to Destination register.
 * @param {number} from Source register.
 * @returns {number} Opcode.
 */
function mov(to, from) {
    return 0x2c00 | ((from & 0x10) << 5) | (to << 4) | (from & 0x0f)
}

/**
 * RJMP: jump relative to the instruction that follows.
 *
 * @param {number} offset Words to jump; -1 is a jump to itself.
 * @returns {number} Opcode.
 */
function rjmp(offset) {
    return 0xc000 | (offset & 0x0fff)
}

/**
 * Build a flash image from a main program and interrupt handlers.
 *
 * @param {Array<number|number[]>} main Instructions of the main program.
 * @param {Record<number, Array<number|number[]>>} [handlers={}] Instructions of the interrupt handlers by vector number.
 * @returns {Uint8Array} Flash image; vectors without a handler return at once.
 */
function program(main, handlers = {}) {
    const words = new Uint16Array(FLASH_BYTES / 2).fill(0xffff)
    let address = MAIN_ADDRESS

    words.fill(RETI, 1, MAIN_ADDRESS)
    words[0] = rjmp(MAIN_ADDRESS - 1)
    for (const [vector, instructions] of [[null, main], ...Object.entries(handlers)]) {
        const code = instructions.flat()
        if (vector !== null) {
            words[Number(vector)] = rjmp(address - Number(vector) - 1)
        }
        words.set(code, address)
        address += code.length
    }

    // The flash is little-endian, like the hosts this runs on.
    return new Uint8Array(words.buffer)
}

/** Timer 1 in CTC mode with a compare match every 2048 cycles, as the display refresh uses it. */
const TIMER1_SETUP = [
    ldi(16, 0x07),
    sts(OCR1AH, 16),
    ldi(16, 0xff),
    sts(OCR1AL, 16),
    ldi(16, 0x02),
    sts(TIMSK1, 16),
    ldi(16, 0x09),
    sts(TCCR1B, 16)
]

/**
 * The HEX loader fills what the file leaves out with the value of erased flash.
 */
test('Intel HEX files are decoded into a flash image', () => {
    const flash = parseIntelHex([':020000040000FA', ':0400000001020304F2', ':02001000AABB89', ':00000001FF', ''].join('\r\n'))

    assert.equal(flash.length, FLASH_BYTES)
    assert.deepEqual([...flash.subarray(0, 5)], [1, 2, 3, 4, 0xff])
    assert.deepEqual([...flash.subarray(0x10, 0x12)], [0xaa, 0xbb])
})

/**
 * A damaged or cut-off image must not be run as if it were complete.
 */
test('damaged Intel HEX files are refused', () => {
    assert.throws(() => parseIntelHex(':0400000001020304F3\n:00000001FF'), /line 1: checksum is wrong/)
    assert.throws(() => parseIntelHex(':0400000001020304F2'), /no end record/)
    assert.throws(() => parseIntelHex(':041FFE0001020304D5\n:00000001FF'), /line 1: data beyond the end of the flash/)
    assert.throws(() => parseIntelHex('firmware\n:00000001FF'), /line 1: not a record/)
    assert.throws(() => parseIntelHex(':00000001FF\n:0400000001020304F2'), /line 2: data after the end record/)
})

/**
 * Images of the wrong size belong to another chip or another EEPROM.
 */
test('the board only takes images of its own flash and EEPROM size', () => {
    assert.throws(() => new BoardSimulator(new Uint8Array(4096)), /8192 bytes/)
    assert.throws(() => new BoardSimulator(program([rjmp(-1)]), { eeprom: new Uint8Array(1024) }), /8192 bytes/)
    assert.equal(new BoardSimulator(program([rjmp(-1)])).eeprom.memory.length, EEPROM_BYTES)
})

/**
 * OCR1A = 2047 in CTC mode gives one compare match every 2048 CPU cycles: the 256 us of a display column.
 */
test('timer 1 in CTC mode interrupts once per period', () => {
    const board = new BoardSimulator(program([...TIMER1_SETUP, SEI, rjmp(-1)], { [VECTOR_TIMER1_COMPA]: [inc(20), RETI] }))

    board.run(0.1)

    const interrupts = board.statistics().interrupts[VECTOR_TIMER1_COMPA]
    // 800000 cycles hold 390 periods of 2048; the timer starts a few cycles after the reset.
    assert.equal(interrupts, 390)
    assert.equal(board.cpu.data[20], interrupts & 0xff)
    assert.equal(board.statistics().awake, 1)
})

/**
 * In idle mode only the interrupt handler and the way back to SLEEP cost CPU time.
 */
test('idle sleep stops the CPU between timer interrupts', () => {
    const board = new BoardSimulator(
        program([...TIMER1_SETUP, ldi(16, 0x01), out(SMCR_IO, 16), SEI, SLEEP, rjmp(-2)], { [VECTOR_TIMER1_COMPA]: [inc(20), RETI] })
    )

    board.run(0.1)

    const statistics = board.statistics()
    assert.equal(statistics.interrupts[VECTOR_TIMER1_COMPA], 390)
    assert.ok(Math.abs(statistics.sleeps.idle - 390) <= 1, `${statistics.sleeps.idle} sleeps`)
    // Per period: 4 cycles to wake up, 4 to enter the handler, INC, RETI, RJMP and SLEEP.
    assert.ok(statistics.awake > 0.005 && statistics.awake < 0.012, `awake ${statistics.awake}`)
    assert.ok(Math.abs(statistics.awake + statistics.idle - 1) < 1e-9)
    assert.equal(statistics.powerDown, 0)
})

/**
 * The firmware relies on this for its race-free sleep: an interrupt that already waits is not taken
 * between SEI and the instruction behind it.
 */
test('the instruction after SEI runs before a waiting interrupt', () => {
    const board = new BoardSimulator(
        program(
            [
                ...TIMER1_SETUP,
                // 1024 rounds of SBIW and BRNE take 4096 cycles: the compare flag is set when SEI comes.
                ldi(24, 0x00),
                ldi(25, 0x04),
                0x9701,
                0xf7f1,
                SEI,
                inc(21),
                rjmp(-1)
            ],
            // The handler runs once: it switches its interrupt off and keeps what r21 was when it started.
            { [VECTOR_TIMER1_COMPA]: [ldi(17, 0x00), sts(TIMSK1, 17), mov(22, 21), RETI] }
        )
    )

    board.run(0.01)

    assert.equal(board.statistics().interrupts[VECTOR_TIMER1_COMPA], 1)
    assert.equal(board.cpu.data[22], 1)
})

/**
 * Power-down stops the clock. Only the pin change of a button brings the MCU back.
 */
test('power-down lasts until a button changes its pin', () => {
    const board = new BoardSimulator(
        program([
            ldi(16, 0x88),
            // Pull-ups on the two buttons, PC3 and PC7, and their pin-change interrupt.
            out(PORTC_IO, 16),
            sts(PCMSK1, 16),
            ldi(16, 0x02),
            sts(PCICR, 16),
            // Power-down with the sleep enable bit.
            ldi(16, 0x05),
            out(SMCR_IO, 16),
            SEI,
            SLEEP,
            inc(20),
            rjmp(-1)
        ])
    )

    board.run(0.5)
    assert.equal(board.clockState, 'power-down')
    assert.equal(board.cpu.data[20], 0)
    assert.ok(board.statistics().powerDown > 0.999)
    assert.ok(Math.abs(board.seconds - 0.5) < 1e-6)
    assert.equal(board.powerDowns.length, 1)
    assert.equal(board.powerDowns[0].registers.SMCR, 0x05)
    assert.equal(board.powerDowns[0].registers.PCMSK1, 0x88)

    board.setButton('next', true)
    board.run(0.001)
    assert.equal(board.clockState, 'running')
    assert.equal(board.cpu.data[20], 1)
    assert.equal(board.statistics().interrupts[VECTOR_PCINT1], 1)
    assert.throws(() => board.setButton('middle', true), /unknown button/)
})

/**
 * The receiver's ADC setting: free running with prescaler 32, one conversion every 13 ADC clocks.
 */
test('the free-running ADC converts the audio input every 416 cycles', () => {
    const handlers = { [VECTOR_ADC]: [lds(17, ADCL), lds(18, ADCH), inc(20), RETI] }
    const adcSetup = [ldi(16, 0x46), sts(ADMUX, 16), ldi(16, 0xed), sts(ADCSRA, 16), SEI, rjmp(-1)]
    const board = new BoardSimulator(program([ldi(16, 0x08), out(DDRA_IO, 16), out(PORTA_IO, 16), ...adcSetup], handlers))
    /**
     * The reading the interrupt handler fetched last.
     *
     * @param {BoardSimulator} simulator Board to look at.
     * @returns {number} 10-bit reading.
     */
    const lastReading = (simulator) => simulator.cpu.data[17] | (simulator.cpu.data[18] << 8)

    board.run(0.1)
    const statistics = board.statistics()
    // The first conversion takes 25 ADC clocks of 32 cycles, every later one 13.
    assert.equal(statistics.conversions, 1 + Math.floor((0.1 * CPU_HZ - 25 * 32 - 20) / (13 * 32)))
    assert.equal(statistics.interrupts[VECTOR_ADC], statistics.conversions)
    assert.equal(lastReading(board), ADC_IDLE_LEVEL)
    assert.ok(statistics.adc > 0.999 && statistics.bias > 0.999)
    // Nothing switched the analog comparator off.
    assert.equal(statistics.comparator, 1)

    // A signal replaces the idle level for as long as it lasts: 200 readings are 10.4 ms.
    const seconds = board.playSignal(new Uint16Array(200).fill(300))
    assert.ok(Math.abs(seconds - (200 * 13 * 32) / CPU_HZ) < 1e-12)
    board.run(0.005)
    assert.equal(lastReading(board), 300)
    board.run(0.02)
    assert.equal(lastReading(board), ADC_IDLE_LEVEL)

    // Without the bias divider the coupling capacitor leaves the input at ground.
    const unbiased = new BoardSimulator(program(adcSetup, handlers))
    unbiased.run(0.01)
    assert.equal(lastReading(unbiased), 0)
    assert.equal(unbiased.statistics().bias, 0)
})

/**
 * A stretch of a run is the difference of two counter readings.
 */
test('shares of a stretch come from the counters at its ends', () => {
    const board = new BoardSimulator(
        program([...TIMER1_SETUP, ldi(16, 0x01), out(SMCR_IO, 16), SEI, SLEEP, rjmp(-2)], { [VECTOR_TIMER1_COMPA]: [inc(20), RETI] })
    )

    board.run(0.05)
    const start = board.counters()
    board.run(0.05)
    const shares = sharesBetween(start, board.counters())

    assert.ok(Math.abs(shares.seconds - 0.05) < 1e-6)
    assert.ok(shares.idle > 0.98 && shares.awake < 0.02)
    assert.equal(shares.powerDown, 0)
    assert.equal(shares.refreshes, 0)
    assert.equal(shares.eepromRead, 0)
    assert.deepEqual(sharesBetween(start, start), {
        seconds: 0,
        awake: 0,
        idle: 0,
        powerDown: 0,
        adc: 0,
        bias: 0,
        comparator: 0,
        litLeds: 0,
        refreshes: 0,
        conversions: 0,
        eepromRead: 0,
        eepromWrites: 0
    })
})
