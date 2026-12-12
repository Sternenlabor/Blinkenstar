# Power Consumption

What draws current on the board, what the firmware does about it since version 1.2, and how both are checked.

Version 1.2 changes nothing a user can see: the same pictures at the same moments, the same button timing, the same transfers.
That is the rule for every later change to this subject as well. `npm run power:simulate` is the tool that checks it without hardware.

## Where The Current Goes

| Consumer | Current at 3.3 V | On |
| --- | --- | --- |
| LED matrix | several times everything below; depends on the picture | while the board shows something |
| CPU awake | about 3.1 mA | while it executes instructions |
| CPU in idle sleep | about 0.55 mA | between interrupts, since firmware 1.2 |
| CPU in power-down | about 0.2 µA | while the board is switched off |
| ADC | about 0.2 mA | while it is enabled |
| Analog comparator | about 0.065 mA | while it is enabled; nothing on the board uses it |
| Bias divider of the audio input | 0.22 mA | while PA3 is high: 8.2 kΩ and 6.8 kΩ in series across the supply |

These are estimates, not measurements of a board:

- CPU: the typical values of the ATtiny48/88 datasheet for 4 MHz at 3 V (1.4 mA active, 0.25 mA idle), scaled linearly to 8 MHz and 3.3 V; power-down is the typical value at 3 V with the watchdog off.
- ADC and comparator: read off the datasheet's charts of their current over the supply voltage.
- Bias divider: Ohm's law on the schematic.

The matrix shows one column at a time. A scrolling text has about two LEDs lit on average, and they draw far more than the MCU, so the saving in operation is small in relation to the whole.
For scale: in one trial a board ran about three and a half hours on a rechargeable LIR2032H of nominally 70 mAh, an average of about 20 mA.
The saving that matters is the one in the off state.

## What Firmware 1.2 Does

### The CPU Sleeps Between Its Interrupts

The main loop of `release` ends with `System::idle_()`, described in the [Firmware Guide](./firmware.md#idle-sleep).
The CPU sleeps in idle mode and is woken by every interrupt, but the loop only makes a pass when there is something to do: every 2 ms after a refresh of the matrix, while a button is down, and while the receiver is busy.

In the board model the CPU is awake 53 % of the time while a text scrolls, instead of 100 %.
It does not get lower because the receiver has to hear a transfer at any moment: the ADC converts 19231 times a second, and every conversion wakes the CPU for its interrupt handler.

### Nothing Stays On That Nothing Uses

`disableUnusedHardware()` runs once at start-up:

- the analog comparator, enabled after every reset, is switched off
- the ADC, which the Arduino core enables, is switched off until the receiver starts one second later; from then on the receiver owns it
- the clock of the SPI module is stopped
- PA1, PA2 and PC0 to PC2, which nothing on the board is connected to, get their pull-ups, so no input floats

### Off Means Off

Holding both buttons puts the MCU into power-down. Up to version 1.1 the receiver was left running there: it could not hear anything without a clock, but the ADC, the comparator and the bias divider of the audio input stayed powered.
Version 1.2 stops the receiver before the MCU stops and starts it again after wake-up.

| Switched off | ADC | Comparator | Bias divider | MCU and audio input |
| --- | --- | --- | --- | --- |
| Firmware 1.1 | on | on | on | about 0.49 mA |
| Firmware 1.2 | off | off | off | about 0.2 µA |

At 0.49 mA a CR2032 of 220 mAh is empty after less than three weeks and a rechargeable LIR2032H of about 70 mAh after six days, although the board looks switched off.
What remains with version 1.2 is the MCU in power-down and the standby current of the EEPROM, which the estimate does not include. Together they should stay around a microampere, a drain that a coin cell carries for years.

### What Was Left Alone, And Why

- **The CPU stays awake while a signal is on the audio input and while a transfer is in progress.** The ADC measures against the supply, and a CPU that sleeps and wakes 19231 times a second changes its supply current at exactly the sampling rate. The old protocol decides by the size of the differences between samples, and it has no checksum and no repeats: its Hamming code corrects a flipped bit, not one that is lost or added. Staying awake gives the receiver the conditions of firmware 1.1; a transfer takes seconds, so nothing is lost.
- **The ADC keeps its sampling rate while the board is on.** That is what keeps the CPU awake half of the time. Sampling more slowly while the input is quiet would need a second receive mode that notices a signal and switches over in time: a change to the receiver, not a power setting, and more code than the 32 bytes of flash that are left.
- **Brightness and refresh rate of the matrix** are what the board is for.
- **While the receiver is not running the loop does not sleep.** That is the first second after power-up and the moment after a finished transfer, when the next pass starts the receiver again at once, as it did before.
- **`release-liion` and `jp1debug` keep the busy loop.** `jp1debug` fetches the ADC samples from the main loop, and `release-liion` times the supply check of its low-battery lockout in loop passes. They do get the other two savings; `release-liion` was run through the off state in the model. `hwdiag` has a main loop of its own and is unchanged.

## The Board Model

```bash
npm run power:simulate
```

runs a firmware image in a model of the whole board and reports where the supply current goes. No hardware is involved, and a run takes a few seconds.

The model executes the image instruction by instruction with `avr8js`, an AVR instruction set simulator, and adds what the firmware needs around the CPU ([`scripts/lib/firmware-sim.mjs`](../scripts/lib/firmware-sim.mjs)):

- timer 0 and timer 1 with their interrupts, the sleep modes with their wake-up times, the pin-change interrupt of the buttons
- the ADC in free-running mode, fed with the same model of the audio input that [`transfer:simulate`](./transfer-bench.md#simulating-a-transfer) uses, and with the bias divider: without PA3 high the input reads zero
- the EEPROM on the TWI bus, including the 5 ms it does not answer after a page write
- the LED matrix: every picture that a full scan of the eight columns showed

The scenarios are everyday use ([`scripts/lib/power-simulation.mjs`](../scripts/lib/power-simulation.mjs)):

| Scenario | What happens |
| --- | --- |
| `playback` | a board with a stored library plays its first entry |
| `empty` | a board without a library scrolls its version text, once around |
| `transfer` | a library is transferred through the model of the audio input and stored |
| `buttons` | the buttons step forward twice and back once through a stored library |
| `shutdown` | both buttons switch the board off and, after a while, on again |

Every scenario is cut into stretches, and every stretch gets one line:

```text
shutdown: firmware_en.hex
  stretch            time    awake     idle  stopped      ADC     bias  compar.  LEDs lit  MCU and input
  start            2.50 s   72.1 %   27.9 %    0.0 %   59.4 %   59.4 %    0.0 %      2.25  2.64 mA
  switching off    3.00 s   36.8 %    0.0 %   63.2 %   36.8 %   36.8 %    0.0 %      0.32  1.30 mA
  off              5.00 s    0.0 %    0.0 %  100.0 %    0.0 %    0.0 %    0.0 %      0.00  0.2 µA
  switching on     0.80 s   76.5 %   23.5 %    0.0 %   49.7 %   49.7 %    0.0 %      1.04  2.71 mA
  on again         2.00 s   52.7 %   47.3 %    0.0 %  100.0 %  100.0 %    0.0 %      2.75  2.31 mA
  OK   the MCU stops its clock (clock state: power-down)
  OK   the matrix is dark while the board is off (0 refreshes)
  OK   the board shows its text again (977 refreshes)
```

- `awake`, `idle`, `stopped`: share of the time the CPU executed instructions, slept in idle mode and was in power-down
- `ADC`, `bias`, `compar.`: share of the time the ADC, the bias divider and the analog comparator were on
- `LEDs lit`: average number of LEDs that were on at a time
- `MCU and input`: the shares multiplied by the currents of the table at the top; the LEDs are not included
- the lines below the table are the scenario's own checks, for example that the board really switched off

The `transfer` scenario measures the playback in two stretches that are not in a row: `signal` adds up every 10 ms of it with a tone, `silence` the rest, such as the pause between the fast signal and the old ones.
The CPU has to be awake for all of `signal`.

### Comparing Two Images

```bash
npm run power:simulate -- --against firmware/bench/reference/firmware_v1.1_en.hex
```

runs both images through every scenario and compares what the board did: every picture on the matrix and every write to the EEPROM, in order and in time.
Each scenario ends with one line:

```text
  SAME behaviour as firmware_v1.1_en.hex: 214 pictures on the matrix, the same, at most 0.0 ms apart (14 and 14 pictures of a single refresh left out); 8 EEPROM writes, the same, at most 0.1 ms apart
```

The supply figures are expected to differ and are not part of the verdict. The exit code is 1 when a check of the image under test fails or the behaviour differs.

Two things are taken out of the comparison, and the report names both:

- **The version number.** An empty board scrolls a text that starts with the firmware version, and the font is proportional, so with two different numbers every picture behind the number differs. The image to compare against therefore runs with the number of the image under test written into its text. Only the bytes of the number change.
- **Pictures of a single refresh.** When the firmware changes its picture while the columns are being scanned, one scan of 2 ms shows columns of the old and of the new picture. Which column the scan has reached at that moment is a matter of microseconds and differs from build to build, with any firmware version. Pictures that are replaced within 3 ms are left out on both sides.

Pictures and writes may be up to 25 ms apart (`--tolerance`). Version 1.2 stays within 2.1 ms, one refresh of the matrix.

### Options

| Option | Meaning |
| --- | --- |
| `--firmware <hex>` | image to run, default `firmware/.pio/build/release/firmware.hex` |
| `--against <hex>` | second image to compare with |
| `--scenario <name>` | one scenario instead of all |
| `--seconds <s>` | length of the measured stretch of the scenario |
| `--pages <n>` | size of the stored or transferred library in data pages, default 6 |
| `--fast`, `--compatible` | signal of the transfer scenario; default is the combined signal of the web editor |
| `--seed <n>` | seed of the library and of the noise on the audio input |
| `--tolerance <ms>` | allowed time shift between the two images |
| `--json` | the figures as JSON instead of tables |

### What The Model Cannot Tell

- The currents are shares of time multiplied by typical values. A change shows reliably in the shares; the milliamperes are as good as the table at the top.
- The LED current is not modelled, only how many LEDs are lit.
- The audio input is modelled as a signal with noise. What the CPU's own supply current does to the ADC readings on a real board is not in the model, which is why the firmware stays awake during reception and why a change here also has to pass on the bench.

## Tests

`npm test` runs the released image through the model as well, so `firmware/dist/release/` has to hold the firmware the tests describe:

| File | Checks |
| --- | --- |
| [`test/firmware-sim.test.mjs`](../test/firmware-sim.test.mjs) | the building blocks of the model against small hand-assembled programs: timer, sleep and wake-up, pin change, ADC |
| [`test/power-simulation.test.mjs`](../test/power-simulation.test.mjs) | estimate, comparison and report; the released image against firmware 1.1 in `playback`, `buttons` and `shutdown` |
| [`test/power-simulation-transfer.test.mjs`](../test/power-simulation-transfer.test.mjs) | the released image against firmware 1.1 in `transfer` with every signal, and in `empty` |
| [`test/power-saving-firmware.test.mjs`](../test/power-saving-firmware.test.mjs) | the structure of the firmware source: when the loop may sleep, what the shutdown path switches off |

## On The Board

The model cannot replace three checks:

1. Transfers, with the firmware under test and firmware 1.1 in turn: `npm run transfer:verify -- --against firmware/bench/reference/firmware_v1.1_en.hex`, and the other calls of [Transfer Bench](./transfer-bench.md#checking-a-transfer-on-the-board).
2. Off and on by hand: hold both buttons until the animation has run and the matrix is dark; a single button must not wake the board; holding both brings back what was shown before.
3. The supply current with a multimeter in series with the cell: about 0.5 mA with firmware 1.1 and around 1 µA with firmware 1.2 while the board is switched off, too little for the milliampere range of most multimeters. This measurement has not been made yet; the figures on this page come from the datasheet and the schematic.

## After A Change

For a change to the main loop, the sleep modes, the shutdown path or anything else that decides when the CPU, the ADC or the audio input are on:

1. `npm test`
2. `cd firmware && pio run -e release`, then `npm run power:simulate -- --against firmware/bench/reference/firmware_v1.1_en.hex`: every scenario reports `SAME behaviour`, the CPU is awake for all of `signal`, and `off` shows nothing switched on
3. build `release-liion` and `jp1debug`, which share the code, and run `npm run power:simulate -- --firmware firmware/.pio/build/release-liion/firmware.hex --scenario shutdown`: its three checks pass and `off` shows nothing switched on. This build is not compared with firmware 1.1, because it does not load a stored library
4. on the board: the three checks above, with the computer left alone while a transfer plays
5. refresh `firmware/dist/release/` as described in the [Firmware Guide](./firmware.md#refreshing-the-dist-artifacts) and run `npm test` again

## Results For Version 1.2

Board model, 2026-12-11, `firmware/dist/release/firmware_en.hex` against `firmware/bench/reference/firmware_v1.1_en.hex`:

| State | Firmware 1.1 | Firmware 1.2 |
| --- | --- | --- |
| Playing a text: CPU awake | 100 % | 52.7 % |
| Playing a text: MCU and audio input | 3.58 mA | 2.32 mA |
| A tone on the audio input: CPU awake | 100 % | 99.9 % |
| Switched off: MCU and audio input | 0.49 mA | 0.2 µA |
| Behaviour in all five scenarios | reference | the same |

The three checks on the board:

| Check | State |
| --- | --- |
| Transfers | run on 2026-12-11: every call of the bench table passed, and in turns with firmware 1.1 both images passed three runs of three |
| Off and on by hand | works, tried on 2026-12-12 with the released image of firmware 1.3, which has the same code for sleeping, switching off and waking |
| Supply current | not measured |

The measurements on the board and the reasons behind the design are in the [design note](./superpowers/specs/2026-12-11-power-saving-design.md).
