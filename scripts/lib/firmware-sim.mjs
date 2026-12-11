import { AVRTWI, CPU, avrInstruction, avrInterrupt } from 'avr8js'

/*
 * Runs a firmware image of the Blinkenstar in a model of the board: the ATtiny88 with its timers, ADC,
 * sleep modes and pin-change interrupts, the LED matrix, the two buttons, the audio input and the EEPROM.
 *
 * The bench cannot look inside the MCU. This model can: it shows how long the CPU is awake, when the ADC
 * and the bias divider of the audio input are on, what the board looks like when it is switched off, and
 * what the matrix shows refresh by refresh. Two firmware versions can be run through the same scenario
 * and compared.
 *
 * The instruction set comes from avr8js. That library models an ATmega328P, so everything that differs on
 * the ATtiny88 or that it does not model is done here: the interrupt vectors, port A, the pin-change
 * interrupts, the timers (computed from the cycle count instead of stepped), the free-running ADC and the
 * SLEEP instruction.
 */

/** CPU clock of the board: the internal RC oscillator without the divide-by-eight fuse. */
export const CPU_HZ = 8e6

/** Flash size of the ATtiny88 in bytes. */
export const FLASH_BYTES = 8192

/** SRAM size of the ATtiny88 in bytes. */
const SRAM_BYTES = 512

/**
 * The program counter of the ATtiny88 has twelve bits. Relative jumps and calls wrap around the end of
 * the flash, and the compiler uses that to reach all of it with the short instructions.
 */
const PC_MASK = FLASH_BYTES / 2 - 1

/** Size of the external EEPROM in bytes and of one of its write pages. */
export const EEPROM_BYTES = 8192
const EEPROM_PAGE_BYTES = 32

/** 7-bit bus address of the EEPROM. */
const EEPROM_ADDRESS = 0x50

/** Time the EEPROM takes to store a page after the STOP condition; it does not answer while it does. */
const EEPROM_WRITE_SECONDS = 0.005

/** ADC reading of the audio input without a signal while the bias divider is on, see adc-channel.mjs. */
export const ADC_IDLE_LEVEL = 459

/** ADC channel of the audio input (PA0) and of the internal 1.1 V reference. */
const ADC_CHANNEL_AUDIO = 6
const ADC_CHANNEL_BANDGAP = 14

/** Register addresses in the data space, from avr/iotn88.h. */
const REG = Object.freeze({
    PINB: 0x23,
    DDRB: 0x24,
    PORTB: 0x25,
    PINC: 0x26,
    DDRC: 0x27,
    PORTC: 0x28,
    PIND: 0x29,
    DDRD: 0x2a,
    PORTD: 0x2b,
    PINA: 0x2c,
    DDRA: 0x2d,
    PORTA: 0x2e,
    TIFR0: 0x35,
    TIFR1: 0x36,
    PCIFR: 0x3b,
    TCCR0A: 0x45,
    TCNT0: 0x46,
    OCR0A: 0x47,
    ACSR: 0x50,
    SMCR: 0x53,
    SREG: 0x5f,
    PRR: 0x64,
    PCICR: 0x68,
    PCMSK3: 0x6a,
    PCMSK0: 0x6b,
    PCMSK1: 0x6c,
    PCMSK2: 0x6d,
    TIMSK0: 0x6e,
    TIMSK1: 0x6f,
    ADCL: 0x78,
    ADCH: 0x79,
    ADCSRA: 0x7a,
    ADCSRB: 0x7b,
    ADMUX: 0x7c,
    TCCR1A: 0x80,
    TCCR1B: 0x81,
    TCNT1: 0x84,
    OCR1A: 0x88,
    TWBR: 0xb8,
    TWSR: 0xb9,
    TWAR: 0xba,
    TWDR: 0xbb,
    TWCR: 0xbc,
    TWAMR: 0xbd
})

/**
 * Interrupt vector numbers. A vector is one word (RJMP) on the ATtiny88, so the number is also the
 * program address and, as on the chip, the lower number wins when several interrupts wait.
 */
const VECTOR = Object.freeze({
    PCINT0: 3,
    PCINT1: 4,
    PCINT2: 5,
    PCINT3: 6,
    TIMER1_COMPA: 9,
    TIMER1_OVF: 11,
    TIMER0_COMPA: 12,
    TIMER0_OVF: 14,
    ADC: 16,
    TWI: 19
})

const SREG_I = 0x80
const OPCODE_SLEEP = 0x9588

const SMCR_SE = 0x01
const SLEEP_IDLE = 0
const SLEEP_POWER_DOWN = 2

const PRR_PRADC = 0x01

const ADCSRA_ADEN = 0x80
const ADCSRA_ADSC = 0x40
const ADCSRA_ADATE = 0x20
const ADCSRA_ADIF = 0x10
const ADCSRA_ADIE = 0x08

const ACSR_ACD = 0x80

/** Bias output of the audio input (PA3) and the two buttons (PC3, PC7). */
const BIAS_PIN = 3
export const BUTTON_PINS = Object.freeze({ previous: 3, next: 7 })

/** CPU cycles the chip needs before it answers an interrupt, and the extra ones when it was asleep. */
const INTERRUPT_RESPONSE_CYCLES = 4
const WAKE_UP_CYCLES = 4

/** Clock cycles the oscillator needs after a power-down with the board's fuses (start-up time 6 CK). */
const POWER_DOWN_START_UP_CYCLES = 6

/** States of the CPU clock. */
const RUNNING = 0
const IDLE = 1
const POWER_DOWN = 2

/**
 * Count the set bits of a byte.
 *
 * @param {number} value Byte.
 * @returns {number} Number of ones.
 */
function popcount(value) {
    let count = 0
    for (let bits = value & 0xff; bits; bits >>= 1) {
        count += bits & 1
    }
    return count
}

/**
 * Decode an Intel HEX file into a flash image.
 *
 * @param {string} text Contents of the HEX file.
 * @param {number} [size=FLASH_BYTES] Size of the flash in bytes.
 * @returns {Uint8Array} Flash contents; bytes the file does not set are 0xff like erased flash.
 */
export function parseIntelHex(text, size = FLASH_BYTES) {
    const flash = new Uint8Array(size).fill(0xff)
    let base = 0
    let finished = false

    for (const [index, rawLine] of text.split(/\r?\n/).entries()) {
        const line = rawLine.trim()
        if (line === '') {
            continue
        }
        if (finished) {
            throw new RangeError(`HEX line ${index + 1}: data after the end record`)
        }
        if (!/^:([0-9a-fA-F]{2}){5,}$/.test(line)) {
            throw new RangeError(`HEX line ${index + 1}: not a record`)
        }

        const bytes = Uint8Array.from(line.slice(1).match(/../g), (pair) => Number.parseInt(pair, 16))
        const [count, high, low, type] = bytes
        if (bytes.length !== count + 5) {
            throw new RangeError(`HEX line ${index + 1}: length does not match`)
        }
        if (bytes.reduce((sum, byte) => (sum + byte) & 0xff, 0) !== 0) {
            throw new RangeError(`HEX line ${index + 1}: checksum is wrong`)
        }

        const data = bytes.subarray(4, 4 + count)
        if (type === 0x00) {
            const address = base + ((high << 8) | low)
            if (address + count > size) {
                throw new RangeError(`HEX line ${index + 1}: data beyond the end of the flash`)
            }
            flash.set(data, address)
        } else if (type === 0x01) {
            finished = true
        } else if (type === 0x02) {
            base = ((data[0] << 8) | data[1]) << 4
        } else if (type === 0x04) {
            base = ((data[0] << 8) | data[1]) * 0x10000
        }
        // Start address records (03, 05) carry nothing the flash needs.
    }

    if (!finished) {
        throw new RangeError('HEX file has no end record')
    }
    return flash
}

/**
 * One I/O port with its pin-change interrupt.
 *
 * A pin reads what the MCU drives if it is an output, else what the board drives, else the pull-up.
 * A pin nothing drives reads low; the firmware under test must not depend on such a pin.
 */
class Port {
    /**
     * @param {CPU} cpu CPU the port belongs to.
     * @param {{PIN: number, DDR: number, PORT: number, PCMSK: number, pcie: number, vector: number}} config Register addresses, bit number in PCICR and PCIFR, and the interrupt vector.
     */
    constructor(cpu, config) {
        this.cpu = cpu
        this.config = config
        this.external = 0
        this.externalMask = 0
        this.levels = 0
        // Called before the registers change, and after the pin levels have been worked out again.
        this.before = []
        this.listeners = []
        this.interrupt = {
            address: config.vector,
            flagRegister: REG.PCIFR,
            flagMask: 1 << config.pcie,
            enableRegister: REG.PCICR,
            enableMask: 1 << config.pcie
        }

        /**
         * Store a new direction or output value and work out the pin levels again.
         *
         * @param {number} value Value written.
         * @param {number} _oldValue Previous value.
         * @param {number} address Register address.
         * @returns {boolean} True: the write is complete.
         */
        const store = (value, _oldValue, address) => {
            this.announce()
            cpu.data[address] = value
            this.update()
            return true
        }
        cpu.writeHooks[config.DDR] = store
        cpu.writeHooks[config.PORT] = store
        /**
         * Writing ones to the input register toggles the output bits.
         *
         * @param {number} value Value written.
         * @param {number} _oldValue Previous value.
         * @param {number} _address Register address.
         * @param {number} mask Bits the instruction addresses.
         * @returns {boolean} True: the write is complete.
         */
        cpu.writeHooks[config.PIN] = (value, _oldValue, _address, mask) => {
            this.announce()
            cpu.data[config.PORT] ^= value & mask
            this.update()
            return true
        }
    }

    /**
     * Tell the listeners that the port is about to change, so they can close their books on the old state.
     */
    announce() {
        for (const listener of this.before) {
            listener()
        }
    }

    /**
     * Drive a pin from the board, or stop driving it.
     *
     * @param {number} pin Pin number, 0 to 7.
     * @param {boolean|null} level Level the board drives, or null when nothing drives the pin.
     */
    setExternal(pin, level) {
        const mask = 1 << pin
        this.announce()
        this.externalMask = level === null ? this.externalMask & ~mask : this.externalMask | mask
        this.external = level ? this.external | mask : this.external & ~mask
        this.update()
    }

    /**
     * Report whether the MCU drives a pin high.
     *
     * @param {number} pin Pin number, 0 to 7.
     * @returns {boolean} True for an output that is high.
     */
    drivesHigh(pin) {
        const mask = 1 << pin
        return (this.cpu.data[this.config.DDR] & this.cpu.data[this.config.PORT] & mask) !== 0
    }

    /**
     * Work out the pin levels, set the input register and raise the pin-change interrupt.
     */
    update() {
        const { cpu, config } = this
        const ddr = cpu.data[config.DDR]
        const port = cpu.data[config.PORT]
        const levels = (ddr & port) | (~ddr & ((this.externalMask & this.external) | (~this.externalMask & port)) & 0xff)
        const changed = levels ^ this.levels

        this.levels = levels
        cpu.data[config.PIN] = levels
        if (changed & cpu.data[config.PCMSK]) {
            cpu.setInterruptFlag(this.interrupt)
        }
        for (const listener of this.listeners) {
            listener()
        }
    }
}

/**
 * Timer 0 or timer 1 in the two modes the firmware and the Arduino core use with interrupts: counting to
 * the maximum, or to OCRnA (CTC). The counter is not stepped. Its value follows from the cycle count, and
 * one clock event waits for the next overflow or compare match, so a sleeping CPU costs no time here.
 *
 * Not modelled: compare channel B, input capture, the PWM modes and an external clock. The model stops
 * the run when the firmware enables an interrupt it cannot deliver.
 */
class Timer {
    /**
     * @param {CPU} cpu CPU the timer belongs to.
     * @param {{name: string, bits: number, TCNT: number, OCRA: number, TIFR: number, TIMSK: number, controlRegisters: number[], decode: (data: Uint8Array) => {clockSelect: number, ctc: boolean, supported: boolean}, vectors: {overflow: number, compareA: number}}} config Register addresses, the decoder of the control registers and the vectors.
     */
    constructor(cpu, config) {
        this.cpu = cpu
        this.config = config
        this.max = config.bits === 16 ? 0xffff : 0xff
        this.divider = 0
        this.ctc = false
        this.supported = true
        this.ocrA = 0
        // Counter value at the timer clock edge number baseTick; edges are counted from reset.
        this.count = 0
        this.baseTick = 0
        this.nextEdges = 0
        // High byte waiting for its low byte, as the 16-bit registers are written.
        this.temp = 0

        this.overflow = {
            address: config.vectors.overflow,
            flagRegister: config.TIFR,
            flagMask: 0x01,
            enableRegister: config.TIMSK,
            enableMask: 0x01
        }
        this.compareA = {
            address: config.vectors.compareA,
            flagRegister: config.TIFR,
            flagMask: 0x02,
            enableRegister: config.TIMSK,
            enableMask: 0x02
        }

        /**
         * Clock event: the counter has reached the next overflow or compare match.
         */
        this.onEvent = () => {
            const size = this.max + 1
            const edges = this.nextEdges
            const compare = edges === this.edgesToCompare()
            const wrap = edges === size - this.count
            let count = this.count + edges

            // The compare flag is set one timer clock after the match; in CTC mode the counter restarts there.
            if (compare) {
                cpu.setInterruptFlag(this.compareA)
                if (this.ctc) {
                    count = 0
                }
            }
            if (wrap) {
                count = 0
                cpu.setInterruptFlag(this.overflow)
            }
            this.baseTick += edges
            this.count = count
            this.plan()
        }

        for (const address of config.controlRegisters) {
            /**
             * A control register changes the clock or the mode.
             *
             * @param {number} value Value written.
             * @returns {boolean} True: the write is complete.
             */
            cpu.writeHooks[address] = (value) => {
                this.settle()
                cpu.data[address] = value
                const { clockSelect, ctc, supported } = config.decode(cpu.data)
                this.divider = [0, 1, 8, 64, 256, 1024, 0, 0][clockSelect]
                this.ctc = ctc
                this.supported = supported && clockSelect < 6
                this.baseTick = this.divider ? Math.floor(cpu.cycles / this.divider) : 0
                this.check()
                this.plan()
                return true
            }
        }

        /**
         * Reading the counter; the low byte of a 16-bit counter latches the high byte.
         *
         * @returns {number} Low byte of the counter.
         */
        cpu.readHooks[config.TCNT] = () => {
            const value = this.current()
            if (config.bits === 16) {
                cpu.data[config.TCNT + 1] = value >> 8
            }
            return (cpu.data[config.TCNT] = value & 0xff)
        }
        /**
         * Writing the counter.
         *
         * @param {number} value Low byte written.
         * @returns {boolean} True: the write is complete.
         */
        cpu.writeHooks[config.TCNT] = (value) => {
            this.settle()
            this.count = config.bits === 16 ? (this.temp << 8) | value : value
            this.plan()
            return true
        }
        /**
         * Writing the compare value, which takes effect at once in the modes modelled here.
         *
         * @param {number} value Low byte written.
         * @returns {boolean} True: the write is complete.
         */
        cpu.writeHooks[config.OCRA] = (value) => {
            this.settle()
            this.ocrA = config.bits === 16 ? (this.temp << 8) | value : value
            cpu.data[config.OCRA] = value
            this.plan()
            return true
        }
        if (config.bits === 16) {
            /**
             * The high byte of a 16-bit register waits in a temporary register for the low byte.
             *
             * @param {number} value High byte written.
             * @param {number} _oldValue Previous value.
             * @param {number} address Register address.
             * @returns {boolean} True: the write is complete.
             */
            const latch = (value, _oldValue, address) => {
                this.temp = value
                cpu.data[address] = value
                return true
            }
            cpu.writeHooks[config.TCNT + 1] = latch
            cpu.writeHooks[config.OCRA + 1] = latch
        }

        /**
         * Writing a one to an interrupt flag clears it.
         *
         * @param {number} value Value written.
         * @param {number} _oldValue Previous value.
         * @param {number} _address Register address.
         * @param {number} mask Bits the instruction addresses.
         * @returns {boolean} True: the write is complete.
         */
        cpu.writeHooks[config.TIFR] = (value, _oldValue, _address, mask) => {
            cpu.clearInterruptByFlag(this.overflow, value & mask)
            cpu.clearInterruptByFlag(this.compareA, value & mask)
            return true
        }
        /**
         * Enabling or disabling the interrupts.
         *
         * @param {number} value Value written.
         * @returns {boolean} True: the write is complete.
         */
        cpu.writeHooks[config.TIMSK] = (value) => {
            cpu.data[config.TIMSK] = value
            cpu.updateInterruptEnable(this.overflow, value)
            cpu.updateInterruptEnable(this.compareA, value)
            this.check()
            return true
        }
    }

    /**
     * Stop the run if the firmware relies on something this model does not deliver.
     */
    check() {
        const enabled = this.cpu.data[this.config.TIMSK]
        if (enabled & ~0x03) {
            throw new Error(`${this.config.name}: only the overflow and compare A interrupts are modelled`)
        }
        if (enabled && this.divider && !this.supported) {
            throw new Error(`${this.config.name}: interrupts are only modelled in normal and CTC mode with the internal clock`)
        }
    }

    /**
     * Timer clock edges since the counter value was last settled.
     *
     * @returns {number} Number of edges.
     */
    edgesSinceBase() {
        return this.divider ? Math.floor(this.cpu.cycles / this.divider) - this.baseTick : 0
    }

    /**
     * Counter value now. Every overflow and compare match up to now has already been handled as an event.
     *
     * @returns {number} Counter value.
     */
    current() {
        return (this.count + this.edgesSinceBase()) & this.max
    }

    /**
     * Make the present moment the base of the counter value, before a register changes.
     */
    settle() {
        this.count = this.current()
        this.baseTick += this.edgesSinceBase()
    }

    /**
     * Timer clock edges from the base until the compare flag is set.
     *
     * @returns {number} Number of edges, at least one.
     */
    edgesToCompare() {
        const size = this.max + 1
        return ((this.ocrA - this.count + size) % size) + 1
    }

    /**
     * Schedule the clock event for the next overflow or compare match.
     */
    plan() {
        const { cpu } = this
        cpu.clearClockEvent(this.onEvent)
        if (!this.divider) {
            return
        }
        this.nextEdges = Math.min(this.edgesToCompare(), this.max + 1 - this.count)
        cpu.addClockEvent(this.onEvent, (this.baseTick + this.nextEdges) * this.divider - cpu.cycles)
    }
}

/**
 * The ADC as the receiver uses it: single conversions and the free-running mode. A conversion takes 13
 * ADC clocks, the first one after switching the ADC on 25, and samples its input 1.5 clocks after its
 * start.
 */
class Adc {
    /**
     * @param {CPU} cpu CPU the ADC belongs to.
     * @param {(channel: number, cycle: number) => number} source Returns the 10-bit reading of a channel at a cycle count.
     */
    constructor(cpu, source) {
        this.cpu = cpu
        this.source = source
        this.converting = false
        this.first = true
        this.conversions = 0
        // Cycle at which the running conversion is complete. Clock events run between two instructions,
        // a few cycles late; the ADC itself keeps its own time, so everything is counted from here.
        this.completeAt = 0
        this.interrupt = {
            address: VECTOR.ADC,
            flagRegister: REG.ADCSRA,
            flagMask: ADCSRA_ADIF,
            enableRegister: REG.ADCSRA,
            enableMask: ADCSRA_ADIE
        }

        /**
         * Clock event: a conversion is complete.
         */
        this.onComplete = () => {
            const { data } = cpu
            const admux = data[REG.ADMUX]
            const reading = this.source(admux & 0x0f, this.completeAt - 11.5 * this.prescaler()) & 0x3ff
            // ADLAR moves the result to the upper bits of the register pair.
            const result = admux & 0x20 ? reading << 6 : reading

            data[REG.ADCL] = result & 0xff
            data[REG.ADCH] = result >> 8
            this.conversions += 1
            this.converting = false
            cpu.setInterruptFlag(this.interrupt)

            // Free running: ADATE with trigger source 0 starts the next conversion at once, that is at
            // the moment this one was complete and not when the CPU model got round to it.
            if (data[REG.ADCSRA] & ADCSRA_ADATE && (data[REG.ADCSRB] & 0x07) === 0) {
                this.start(this.completeAt)
            } else {
                data[REG.ADCSRA] &= ~ADCSRA_ADSC
            }
        }

        /**
         * Control register: enable, start, interrupt flag and enable, prescaler.
         *
         * @param {number} value Value written.
         * @returns {boolean} True: the write is complete.
         */
        cpu.writeHooks[REG.ADCSRA] = (value) => {
            const { data } = cpu
            // Writing a one to the flag clears it; the stored bit is the flag itself.
            cpu.clearInterruptByFlag(this.interrupt, value)
            const flag = data[REG.ADCSRA] & ADCSRA_ADIF
            const wasEnabled = (data[REG.ADCSRA] & ADCSRA_ADEN) !== 0

            if (!(value & ADCSRA_ADEN)) {
                // Switching the ADC off ends a conversion that is running.
                this.converting = false
                this.first = true
                cpu.clearClockEvent(this.onComplete)
                data[REG.ADCSRA] = (value & ~(ADCSRA_ADSC | ADCSRA_ADIF)) | flag
            } else {
                if (!wasEnabled) {
                    this.first = true
                }
                // The start bit reads one for as long as a conversion runs.
                const start = (value & ADCSRA_ADSC) !== 0 || this.converting
                data[REG.ADCSRA] = (value & ~(ADCSRA_ADSC | ADCSRA_ADIF)) | flag | (start ? ADCSRA_ADSC : 0)
                if (start && !this.converting) {
                    this.start()
                }
            }
            cpu.updateInterruptEnable(this.interrupt, data[REG.ADCSRA])
            return true
        }
    }

    /**
     * CPU cycles per ADC clock.
     *
     * @returns {number} Prescaler setting.
     */
    prescaler() {
        return [2, 2, 4, 8, 16, 32, 64, 128][this.cpu.data[REG.ADCSRA] & 0x07]
    }

    /**
     * Start a conversion unless the clock of the ADC is stopped.
     *
     * @param {number} [from] Cycle at which the conversion starts; now when left out.
     */
    start(from = this.cpu.cycles) {
        const { cpu } = this
        if (cpu.data[REG.PRR] & PRR_PRADC) {
            return
        }
        this.converting = true
        this.completeAt = from + (this.first ? 25 : 13) * this.prescaler()
        cpu.addClockEvent(this.onComplete, Math.max(1, this.completeAt - cpu.cycles))
        this.first = false
    }

    /**
     * The power reduction register stopped or released the clock of the ADC.
     *
     * @param {boolean} stopped True when the clock is stopped.
     */
    setClockStopped(stopped) {
        const { cpu } = this
        if (stopped) {
            this.converting = false
            cpu.clearClockEvent(this.onComplete)
        } else if (cpu.data[REG.ADCSRA] & ADCSRA_ADEN && cpu.data[REG.ADCSRA] & ADCSRA_ADSC && !this.converting) {
            this.start()
        }
    }
}

/**
 * The EEPROM on the TWI bus: 8192 bytes, two address bytes, 32-byte pages. After a write it stores the
 * page for 5 ms and does not answer its address during that time, which is what the firmware's retry
 * loop waits for.
 */
class Eeprom {
    /**
     * @param {AVRTWI} twi Bus interface of the MCU.
     * @param {CPU} cpu CPU, for the timing of the bus.
     * @param {() => number} now Returns the time in CPU cycles, including the time the CPU clock was stopped.
     * @param {Uint8Array} memory Contents.
     */
    constructor(twi, cpu, now, memory) {
        this.twi = twi
        this.cpu = cpu
        this.now = now
        this.memory = memory
        this.pointer = 0
        this.addressBytes = 0
        this.page = []
        this.busyUntil = 0
        this.selected = false
        /** @type {Array<{cycle: number, address: number, data: number[]}>} */
        this.writes = []
        // Bytes the MCU has read, to see that the firmware fetched something.
        this.bytesRead = 0
    }

    /**
     * CPU cycles one bit takes on the bus.
     *
     * @returns {number} Cycles per bit.
     */
    bitCycles() {
        return Math.round(CPU_HZ / this.twi.sclFrequency)
    }

    /**
     * Run a bus step after the time it takes on the wire.
     *
     * @param {number} bits Length of the step in bit times.
     * @param {() => void} done Completes the step.
     */
    after(bits, done) {
        this.cpu.addClockEvent(done, bits * this.bitCycles())
    }

    /**
     * START condition. A repeated START after data bytes discards them: only a STOP starts the write.
     */
    start() {
        this.page = []
        this.after(1, () => this.twi.completeStart())
    }

    /**
     * STOP condition: store what was written. The bus is free at once, so that a START that follows
     * directly is not lost.
     */
    stop() {
        if (this.selected && this.addressBytes === 2 && this.page.length > 0) {
            const base = this.pointer & ~(EEPROM_PAGE_BYTES - 1)
            this.page.forEach((byte, index) => {
                // A write that runs past the end of the page wraps to its start, as in the real part.
                this.memory[base + ((this.pointer + index) % EEPROM_PAGE_BYTES)] = byte
            })
            this.writes.push({ cycle: this.now(), address: this.pointer, data: [...this.page] })
            this.busyUntil = this.now() + EEPROM_WRITE_SECONDS * CPU_HZ
        }
        this.page = []
        this.selected = false
        this.twi.completeStop()
    }

    /**
     * Address byte: answer unless a page is still being stored.
     *
     * @param {number} address 7-bit address on the bus.
     * @param {boolean} write True for a write transfer.
     */
    connectToSlave(address, write) {
        const ack = address === EEPROM_ADDRESS && this.now() >= this.busyUntil
        this.selected = ack
        if (ack && write) {
            this.addressBytes = 0
        }
        this.after(9, () => this.twi.completeConnect(ack))
    }

    /**
     * Data byte from the MCU: two address bytes, then the bytes of the page.
     *
     * @param {number} value Byte on the bus.
     */
    writeByte(value) {
        if (this.addressBytes === 0) {
            this.pointer = ((value << 8) | (this.pointer & 0xff)) % EEPROM_BYTES
            this.addressBytes = 1
        } else if (this.addressBytes === 1) {
            this.pointer = (this.pointer & 0xff00) | value
            this.addressBytes = 2
        } else {
            this.page.push(value)
        }
        this.after(9, () => this.twi.completeWrite(true))
    }

    /**
     * Data byte to the MCU; the address counts on and wraps at the end of the memory.
     */
    readByte() {
        const value = this.memory[this.pointer]
        this.pointer = (this.pointer + 1) % EEPROM_BYTES
        this.bytesRead += 1
        this.after(9, () => this.twi.completeRead(value))
    }
}

/**
 * A Blinkenstar board running one firmware image.
 */
export class BoardSimulator {
    /**
     * @param {Uint8Array} flash Flash image, see parseIntelHex().
     * @param {{eeprom?: Uint8Array}} [options={}] Contents of the external EEPROM; erased when left out.
     */
    constructor(flash, { eeprom } = {}) {
        if (flash.length !== FLASH_BYTES) {
            throw new RangeError(`the flash image has to be ${FLASH_BYTES} bytes`)
        }
        if (eeprom && eeprom.length !== EEPROM_BYTES) {
            throw new RangeError(`the EEPROM image has to be ${EEPROM_BYTES} bytes`)
        }

        const cpu = new CPU(new Uint16Array(flash.buffer.slice(flash.byteOffset, flash.byteOffset + FLASH_BYTES)), SRAM_BYTES)
        this.cpu = cpu
        this.state = RUNNING
        // Set by an instruction that enabled the interrupts: the next instruction runs before any interrupt.
        this.holdInterrupts = false
        // Time the CPU clock stood still in power-down, in clock cycles.
        this.stoppedCycles = 0
        this.idleCycles = 0
        this.sleeps = { idle: 0, powerDown: 0 }
        this.interrupts = new Array(20).fill(0)
        /** @type {Array<{cycle: number, registers: Record<string, number>}>} */
        this.powerDowns = []

        this.ports = {
            a: new Port(cpu, { PIN: REG.PINA, DDR: REG.DDRA, PORT: REG.PORTA, PCMSK: REG.PCMSK3, pcie: 3, vector: VECTOR.PCINT3 }),
            b: new Port(cpu, { PIN: REG.PINB, DDR: REG.DDRB, PORT: REG.PORTB, PCMSK: REG.PCMSK0, pcie: 0, vector: VECTOR.PCINT0 }),
            c: new Port(cpu, { PIN: REG.PINC, DDR: REG.DDRC, PORT: REG.PORTC, PCMSK: REG.PCMSK1, pcie: 1, vector: VECTOR.PCINT1 }),
            d: new Port(cpu, { PIN: REG.PIND, DDR: REG.DDRD, PORT: REG.PORTD, PCMSK: REG.PCMSK2, pcie: 2, vector: VECTOR.PCINT2 })
        }
        const ports = Object.values(this.ports)
        /**
         * Enabling or disabling the pin-change interrupts.
         *
         * @param {number} value Value written.
         * @returns {boolean} True: the write is complete.
         */
        cpu.writeHooks[REG.PCICR] = (value) => {
            cpu.data[REG.PCICR] = value
            for (const port of ports) {
                cpu.updateInterruptEnable(port.interrupt, value)
            }
            return true
        }
        /**
         * Writing a one to a pin-change flag clears it.
         *
         * @param {number} value Value written.
         * @param {number} _oldValue Previous value.
         * @param {number} _address Register address.
         * @param {number} mask Bits the instruction addresses.
         * @returns {boolean} True: the write is complete.
         */
        cpu.writeHooks[REG.PCIFR] = (value, _oldValue, _address, mask) => {
            for (const port of ports) {
                cpu.clearInterruptByFlag(port.interrupt, value & mask)
            }
            return true
        }

        this.timer0 = new Timer(cpu, {
            name: 'timer 0',
            bits: 8,
            TCNT: REG.TCNT0,
            OCRA: REG.OCR0A,
            TIFR: REG.TIFR0,
            TIMSK: REG.TIMSK0,
            controlRegisters: [REG.TCCR0A],
            /**
             * The ATtiny88 has one control register for timer 0: CTC0 and the clock select bits.
             *
             * @param {Uint8Array} data Data space.
             * @returns {{clockSelect: number, ctc: boolean, supported: boolean}} Decoded setting.
             */
            decode: (data) => ({ clockSelect: data[REG.TCCR0A] & 0x07, ctc: (data[REG.TCCR0A] & 0x08) !== 0, supported: true }),
            vectors: { overflow: VECTOR.TIMER0_OVF, compareA: VECTOR.TIMER0_COMPA }
        })
        this.timer1 = new Timer(cpu, {
            name: 'timer 1',
            bits: 16,
            TCNT: REG.TCNT1,
            OCRA: REG.OCR1A,
            TIFR: REG.TIFR1,
            TIMSK: REG.TIMSK1,
            controlRegisters: [REG.TCCR1A, REG.TCCR1B],
            /**
             * Waveform generation mode 0 is normal counting, 4 is CTC with OCR1A as the top value.
             *
             * @param {Uint8Array} data Data space.
             * @returns {{clockSelect: number, ctc: boolean, supported: boolean}} Decoded setting.
             */
            decode: (data) => {
                const mode = ((data[REG.TCCR1B] & 0x18) >> 1) | (data[REG.TCCR1A] & 0x03)
                return { clockSelect: data[REG.TCCR1B] & 0x07, ctc: mode === 4, supported: mode === 0 || mode === 4 }
            },
            vectors: { overflow: VECTOR.TIMER1_OVF, compareA: VECTOR.TIMER1_COMPA }
        })

        // The audio input: a list of ADC readings that starts at a point in time, idle level around it.
        this.signal = null
        this.signalStart = 0
        this.adc = new Adc(cpu, (channel, cycle) => this.readAdc(channel, cycle + this.stoppedCycles))
        /**
         * Power reduction register: only the clock of the ADC matters to this model.
         *
         * @param {number} value Value written.
         * @returns {boolean} True: the write is complete.
         */
        cpu.writeHooks[REG.PRR] = (value) => {
            this.account()
            cpu.data[REG.PRR] = value
            this.adc.setClockStopped((value & PRR_PRADC) !== 0)
            return true
        }
        const adcControl = cpu.writeHooks[REG.ADCSRA]
        /**
         * Keep the on-time of the ADC up to date around every change of its control register.
         *
         * @param {number} value Value written.
         * @param {number} oldValue Previous value.
         * @param {number} address Register address.
         * @param {number} mask Bits the instruction addresses.
         * @returns {boolean} True: the write is complete.
         */
        cpu.writeHooks[REG.ADCSRA] = (value, oldValue, address, mask) => {
            this.account()
            return adcControl(value, oldValue, address, mask)
        }
        /**
         * Analog comparator control: only kept to know whether the comparator is on.
         *
         * @param {number} value Value written.
         * @returns {boolean} True: the write is complete.
         */
        cpu.writeHooks[REG.ACSR] = (value) => {
            this.account()
            cpu.data[REG.ACSR] = value & ~0x20
            return true
        }

        this.twi = new AVRTWI(
            cpu,
            { twiInterrupt: VECTOR.TWI, TWBR: REG.TWBR, TWSR: REG.TWSR, TWAR: REG.TWAR, TWDR: REG.TWDR, TWCR: REG.TWCR, TWAMR: REG.TWAMR },
            CPU_HZ
        )
        this.eeprom = new Eeprom(
            this.twi,
            cpu,
            () => this.cycle,
            eeprom ? Uint8Array.from(eeprom) : new Uint8Array(EEPROM_BYTES).fill(0xff)
        )
        this.twi.eventHandler = this.eeprom

        // Time-weighted totals: for how many cycles each consumer was on.
        this.accountedAt = 0
        this.onCycles = { adc: 0, bias: 0, comparator: 0, leds: 0 }

        // The matrix: one byte of lit rows per column, collected over one refresh.
        this.columns = new Uint8Array(8)
        this.refreshes = 0
        this.lastFrame = ''
        /** @type {Array<{refresh: number, cycle: number, frame: string}>} */
        this.frames = []
        // The on-times are brought up to date before a port changes: the time up to the change belongs
        // to the old state of the bias output and of the LEDs.
        for (const port of [this.ports.a, this.ports.b, this.ports.d]) {
            port.before.push(() => this.account())
        }
        this.ports.b.listeners.push(() => this.onColumnSelect())

        // Released buttons: the pull-ups hold the pins high, the board drives nothing.
        this.buttons = { previous: false, next: false }
        for (const port of ports) {
            port.update()
        }
    }

    /**
     * Time since reset in CPU clock cycles, including the time the clock stood still in power-down.
     *
     * @returns {number} Cycle count.
     */
    get cycle() {
        return this.cpu.cycles + this.stoppedCycles
    }

    /**
     * Time since reset in seconds.
     *
     * @returns {number} Seconds.
     */
    get seconds() {
        return this.cycle / CPU_HZ
    }

    /**
     * Report what state the CPU clock is in.
     *
     * @returns {'running'|'idle'|'power-down'} State.
     */
    get clockState() {
        return ['running', 'idle', 'power-down'][this.state]
    }

    /**
     * Add the time since the last change to the on-time of every consumer that was on.
     */
    account() {
        const { data } = this.cpu
        const elapsed = this.cycle - this.accountedAt
        if (elapsed <= 0) {
            return
        }
        this.accountedAt = this.cycle

        if (data[REG.ADCSRA] & ADCSRA_ADEN) {
            this.onCycles.adc += elapsed
        }
        if (this.ports.a.drivesHigh(BIAS_PIN)) {
            this.onCycles.bias += elapsed
        }
        if (!(data[REG.ACSR] & ACSR_ACD)) {
            this.onCycles.comparator += elapsed
        }
        this.onCycles.leds += elapsed * this.litLeds
    }

    /**
     * Number of LEDs that are lit right now: selected columns times rows that are driven low.
     *
     * @returns {number} LED count.
     */
    get litLeds() {
        const { data } = this.cpu
        const columns = data[REG.PORTB] & data[REG.DDRB]
        const rows = ~data[REG.PORTD] & data[REG.DDRD]
        return popcount(columns) * popcount(rows)
    }

    /**
     * Port B changed: when it selects one column, note the rows that column shows.
     */
    onColumnSelect() {
        const { data } = this.cpu
        const selected = data[REG.PORTB] & data[REG.DDRB]

        // The multiplexer clears port B, sets the rows on port D and then selects the column.
        if (selected === 0 || selected & (selected - 1)) {
            return
        }
        const column = 31 - Math.clz32(selected)
        this.columns[column] = ~data[REG.PORTD] & data[REG.DDRD]
        if (column === 7) {
            const frame = Buffer.from(this.columns).toString('hex')
            if (frame !== this.lastFrame) {
                this.frames.push({ refresh: this.refreshes, cycle: this.cycle, frame })
                this.lastFrame = frame
            }
            this.refreshes += 1
        }
    }

    /**
     * Reading of an ADC channel at a point in time.
     *
     * @param {number} channel ADC channel.
     * @param {number} cycle Time in CPU cycles since reset.
     * @returns {number} 10-bit reading.
     */
    readAdc(channel, cycle) {
        if (channel === ADC_CHANNEL_BANDGAP) {
            // 1.1 V measured against a 3.3 V supply.
            return Math.round((1.1 / 3.3) * 1023)
        }
        if (channel !== ADC_CHANNEL_AUDIO) {
            return 0
        }
        // Without the bias divider the coupling capacitor leaves the input at ground.
        if (!this.ports.a.drivesHigh(BIAS_PIN)) {
            return 0
        }
        if (this.signal) {
            // The signal holds one reading per conversion of the free-running ADC: 13 ADC clocks of 32 cycles.
            const index = Math.round((cycle - this.signalStart) / (13 * 32))
            if (index >= 0 && index < this.signal.length) {
                return this.signal[index]
            }
        }
        return ADC_IDLE_LEVEL
    }

    /**
     * Put a signal on the audio input, starting now.
     *
     * @param {ArrayLike<number>} readings 10-bit ADC readings at the ADC's conversion rate, see simulateAdc().
     * @returns {number} Length of the signal in seconds.
     */
    playSignal(readings) {
        this.signal = readings
        this.signalStart = this.cycle
        return (readings.length * 13 * 32) / CPU_HZ
    }

    /**
     * Press or release a button.
     *
     * @param {'previous'|'next'} button Button name.
     * @param {boolean} pressed True to press it.
     */
    setButton(button, pressed) {
        if (!(button in BUTTON_PINS)) {
            throw new RangeError(`unknown button ${button}`)
        }
        this.buttons[button] = pressed
        // A pressed button pulls the pin to ground; a released one leaves it to the pull-up.
        this.ports.c.setExternal(BUTTON_PINS[button], pressed ? false : null)
    }

    /**
     * Run all clock events that are due.
     */
    runClockEvents() {
        const { cpu } = this
        for (let event = cpu.nextClockEvent; event && event.cycles <= cpu.cycles; event = cpu.nextClockEvent) {
            const { callback } = event

            // Take the event out of the queue before it runs: a callback that schedules itself again
            // first clears its old entry, and CPU.tick() would then lose the rest of the queue.
            cpu.nextClockEvent = event.next
            event.next = null
            if (cpu.clockEventPool.length < 10) {
                cpu.clockEventPool.push(event)
            }
            callback()
        }
    }

    /**
     * Report whether an interrupt is waiting and the interrupts are enabled.
     *
     * @returns {boolean} True when the CPU would answer an interrupt.
     */
    interruptReady() {
        return this.cpu.nextInterrupt >= 0 && (this.cpu.data[REG.SREG] & SREG_I) !== 0
    }

    /**
     * Enter the interrupt that waits with the lowest vector number.
     */
    enterInterrupt() {
        const { cpu } = this
        const interrupt = cpu.pendingInterrupts[cpu.nextInterrupt]

        // avrInterrupt() counts two cycles; the chip takes four.
        avrInterrupt(cpu, interrupt.address)
        cpu.cycles += INTERRUPT_RESPONSE_CYCLES - 2
        cpu.clearInterrupt(interrupt)
        this.interrupts[interrupt.address] += 1
    }

    /**
     * The SLEEP instruction was executed with sleep enabled.
     */
    enterSleep() {
        const mode = (this.cpu.data[REG.SMCR] >> 1) & 0x07

        if (mode === SLEEP_IDLE) {
            this.state = IDLE
            this.sleeps.idle += 1
        } else if (mode === SLEEP_POWER_DOWN) {
            this.account()
            this.state = POWER_DOWN
            this.sleeps.powerDown += 1
            this.powerDowns.push({ cycle: this.cycle, registers: this.snapshot() })
        } else {
            throw new Error(`sleep mode ${mode} is not modelled`)
        }
    }

    /**
     * The registers that decide what the board draws while the MCU sleeps.
     *
     * @returns {Record<string, number>} Register values by name.
     */
    snapshot() {
        const { data } = this.cpu
        const names = [
            'SMCR',
            'PRR',
            'ADCSRA',
            'ACSR',
            'DDRA',
            'PORTA',
            'DDRB',
            'PORTB',
            'DDRC',
            'PORTC',
            'DDRD',
            'PORTD',
            'PCICR',
            'PCMSK1',
            'TIMSK0',
            'TIMSK1'
        ]
        return Object.fromEntries(names.map((name) => [name, data[REG[name]]]))
    }

    /**
     * Run the board for a while.
     *
     * @param {number} seconds Time to run, in seconds of board time.
     */
    run(seconds) {
        const { cpu } = this
        const { data, progMem } = cpu
        const target = this.cycle + Math.round(seconds * CPU_HZ)

        while (this.cycle < target) {
            if (this.state === RUNNING) {
                if (!this.holdInterrupts && cpu.nextInterrupt >= 0 && data[REG.SREG] & SREG_I) {
                    this.enterInterrupt()
                } else {
                    const enabledBefore = data[REG.SREG] & SREG_I
                    const sleep = progMem[cpu.pc] === OPCODE_SLEEP

                    avrInstruction(cpu)
                    cpu.pc &= PC_MASK
                    // SEI, RETI and a write to SREG take effect after the instruction that follows them.
                    this.holdInterrupts = !enabledBefore && (data[REG.SREG] & SREG_I) !== 0
                    if (sleep && data[REG.SMCR] & SMCR_SE) {
                        this.enterSleep()
                    }
                }
                this.runClockEvents()
            } else if (this.interruptReady()) {
                // An interrupt ends the sleep. The clock of a powered-down chip has to start first.
                if (this.state === POWER_DOWN) {
                    this.stoppedCycles += POWER_DOWN_START_UP_CYCLES
                }
                cpu.cycles += WAKE_UP_CYCLES
                this.state = RUNNING
                this.holdInterrupts = false
                this.runClockEvents()
            } else if (this.state === IDLE) {
                // Nothing happens until the next clock event: a timer, the ADC or the bus.
                const limit = target - this.stoppedCycles
                const next = cpu.nextClockEvent ? Math.min(cpu.nextClockEvent.cycles, limit) : limit
                if (next > cpu.cycles) {
                    this.idleCycles += next - cpu.cycles
                    cpu.cycles = next
                }
                this.runClockEvents()
            } else {
                // Power-down: no clock, so only the board can change anything, and it does so between runs.
                this.stoppedCycles += target - this.cycle
            }
        }
        this.account()
    }

    /**
     * Running totals since reset. Two of them, taken before and after a stretch of the run, give the
     * figures of that stretch, see sharesBetween().
     *
     * @returns {{cycle: number, awake: number, idle: number, powerDown: number, adc: number, bias: number, comparator: number, leds: number, refreshes: number, conversions: number, eepromRead: number, eepromWrites: number}} Time in clock cycles, the cycles the CPU was awake, idle and powered down, the cycles the ADC, the bias divider and the comparator were on, lit LEDs times cycles, and event counts.
     */
    counters() {
        this.account()
        return {
            cycle: this.cycle,
            awake: this.cpu.cycles - this.idleCycles,
            idle: this.idleCycles,
            powerDown: this.stoppedCycles,
            adc: this.onCycles.adc,
            bias: this.onCycles.bias,
            comparator: this.onCycles.comparator,
            leds: this.onCycles.leds,
            refreshes: this.refreshes,
            conversions: this.adc.conversions,
            eepromRead: this.eeprom.bytesRead,
            eepromWrites: this.eeprom.writes.length
        }
    }

    /**
     * Totals since reset.
     *
     * @returns {{seconds: number, awake: number, idle: number, powerDown: number, adc: number, bias: number, comparator: number, litLeds: number, refreshes: number, conversions: number, eepromRead: number, eepromWrites: number, sleeps: {idle: number, powerDown: number}, interrupts: number[]}} The figures of sharesBetween() for the whole run, how often the CPU went to sleep and how often each interrupt vector was entered.
     */
    statistics() {
        const start = Object.fromEntries(Object.keys(this.counters()).map((key) => [key, 0]))

        return {
            ...sharesBetween(start, this.counters()),
            sleeps: { ...this.sleeps },
            interrupts: [...this.interrupts]
        }
    }
}

/**
 * What the board did between two readings of BoardSimulator.counters().
 *
 * @param {ReturnType<BoardSimulator['counters']>} start Counters at the beginning of the stretch.
 * @param {ReturnType<BoardSimulator['counters']>} end Counters at its end.
 * @returns {{seconds: number, awake: number, idle: number, powerDown: number, adc: number, bias: number, comparator: number, litLeds: number, refreshes: number, conversions: number, eepromRead: number, eepromWrites: number}} Length of the stretch, the share of it the CPU was awake, idle and powered down, the share the ADC, the bias divider and the comparator were on, the average number of LEDs that were lit at a time, and the display refreshes, ADC conversions, EEPROM bytes read and EEPROM writes that fell into it.
 */
export function sharesBetween(start, end) {
    const cycles = end.cycle - start.cycle
    /**
     * Share of the stretch one counter covers.
     *
     * @param {string} key Counter name.
     * @returns {number} Cycles of this counter per cycle of the stretch.
     */
    const share = (key) => (cycles > 0 ? (end[key] - start[key]) / cycles : 0)

    return {
        seconds: cycles / CPU_HZ,
        awake: share('awake'),
        idle: share('idle'),
        powerDown: share('powerDown'),
        adc: share('adc'),
        bias: share('bias'),
        comparator: share('comparator'),
        litLeds: share('leds'),
        refreshes: end.refreshes - start.refreshes,
        conversions: end.conversions - start.conversions,
        eepromRead: end.eepromRead - start.eepromRead,
        eepromWrites: end.eepromWrites - start.eepromWrites
    }
}
