# Power Saving Design

## Goal

Lower the supply current of the board as far as the firmware can, without changing anything the board does.

The result is firmware 1.2. What it does and how to check it is described in [Power Consumption](../../power.md); this note records the starting point, the reasons, what was tried and dropped, and the measurements.

## Scope

- The `release` firmware: start-up, main loop and shutdown path.
- A model of the board that runs firmware images, with scenarios of everyday use: `npm run power:simulate`.
- A comparison of two firmware images on the bench: `npm run transfer:verify -- --against <hex>`.

Out of scope:

- Hardware changes.
- Brightness and refresh rate of the matrix, the transfer protocols, button timing: everything a user can notice.
- The low-battery lockout of `release-liion`, whose timing is counted in loop passes.

## Starting Point

Firmware 1.1, read from the source and confirmed by running its image in the board model:

- The main loop never sleeps. The CPU executes instructions all the time, about 3.1 mA at 3.3 V.
- The analog comparator is enabled after reset and nothing switches it off, about 0.065 mA.
- In the off state the MCU is in power-down, but the receiver is left as it was: the ADC stays enabled (about 0.2 mA) and PA3 keeps driving the bias divider of the audio input, 8.2 kΩ and 6.8 kΩ across the supply (0.22 mA). Together with the comparator that is about 0.49 mA while the board looks switched off.
- The clock of the SPI module runs, and five pins that nothing is connected to (PA1, PA2, PC0 to PC2) float as inputs.

The firmware guide had recorded the missing idle sleep as an intentional difference from upstream, to be revisited once timer and modem wake-ups, receive stability and the size of the saving could be checked. The board model and the bench comparison are those checks.

`release` used 8108 of 8192 bytes of flash.

## Design

### Sleep Rule Of The Main Loop

`System::idle_()` sleeps in idle mode at the end of every loop pass and lets the loop make its next pass when

- the display has finished a refresh, every 2.048 ms: animations, `millis()` and every timeout advance at this pace, so nothing the loop does can become due earlier,
- a button is down, or
- the receiver is busy.

It is entered with `cli()`, the conditions are checked, and `sleep_cpu()` follows `sei()` directly. An interrupt that arrives after the check is still pending when the CPU goes to sleep and wakes it at once.

Two states do not sleep at all:

- A button is involved, from the first low level until the press has been acted on and its lock has run out. The hold that switches the board off is counted in loop passes (2048 of them); a loop that makes a pass every 2 ms would stretch it from a fraction of a second to four seconds.
- The receiver is not running: the first second after power-up and the pass after a finished transfer, which starts the receiver again at once.

In the model the CPU is awake 52.7 % of the time while a text scrolls. The rest of that time goes into the 19231 ADC interrupts per second, each with its wake-up, its handler and the check that sends the CPU back to sleep.

### Awake While Receiving

The first build of 1.2 slept between ADC interrupts during a transfer as well, as long as no block was waiting. In the model it received every transfer. On the bench, the full library with the old protocol (192 s) failed in two of three runs.

That result is not clean: firmware 1.1 failed two of six runs of the same transfer on the same day, and the computer that played the signal was busy with simulations during two of the four failures. But the suspicion has a mechanism behind it. The ADC measures against the supply. A CPU that sleeps and wakes with every conversion steps its supply current by about 2.5 mA at exactly the sampling rate, and the old protocol decides by the size of the differences between consecutive samples, with a fixed threshold, without checksum and without repeats; its Hamming code corrects a flipped bit, not one that is lost or added.

The question was not worth answering by statistics. `ModemReceiver::isBusy()` now keeps the loop awake

- while the slow demodulator sees a signal: from the first window of eight samples with a tone until the input has been quiet for 25 windows (10 ms),
- while a slow frame or a fast transfer is in progress (the frame deadline is armed), and
- while a finished fast block waits to be taken.

A transfer is then received under the conditions of firmware 1.1 by construction, and it costs nothing that matters: a transfer takes seconds. The released image passed four of four runs of the long transfer.

### Off State

`System::shutdown()` ends the receiver before it enters power-down: ADC off, PA3 released. After wake-up, when the buttons are released and debounced, it starts the receiver again if it was running. In the model, nothing is switched on while the board is off, and the registers at the moment the clock stops are checked by a test.

### Start-Up

`disableUnusedHardware()` switches the comparator off, switches the ADC off until the receiver starts, stops the SPI clock (not in debug builds, debugWIRE needs it) and gives the five unconnected pins their pull-ups.

### Flash

The sleep rule and `isBusy()` filled the flash to 8188 bytes. The step to the next character of the built-in text used a modulo, the only division in the image; a comparison does the same and saves 28 bytes. `release` now uses 8160 bytes (English) and 8162 (German) of 8192, and 367 of 512 bytes of RAM.

## Alternatives Considered

- **Sleeping through a transfer**, see above.
- **ADC noise reduction mode instead of idle mode.** It stops the I/O clock and with it timer 1, which scans the matrix.
- **Sampling more slowly while the input is quiet.** This would remove most of the remaining wake-ups, about another milliampere. It needs a second receive mode that notices a signal and switches over in time, which changes the receiver, and there are 32 bytes of flash left.
- **A lower CPU clock.** Every timing in the firmware would change.
- **Brown-out detector and watchdog.** Both are already off: the fuses of the flash helper disable the detector, and the firmware disables the watchdog at start-up.
- **Sleeping during the first second after power-up.** One second per power-up, and another condition in the sleep rule.

## Verification

Board model, `firmware/dist/release/firmware_en.hex` against `firmware/bench/reference/firmware_v1.1_en.hex`, output in [`power-simulate-1.2-against-1.1.txt`](./2026-12-11-power-saving-design/measurements/power-simulate-1.2-against-1.1.txt):

| Scenario | Firmware 1.1 | Firmware 1.2 | Behaviour |
| --- | --- | --- | --- |
| `playback`, playing | awake 100 %, 3.58 mA | awake 52.7 %, 2.32 mA | 88 pictures, the same |
| `empty`, scrolling | awake 100 %, 3.58 mA | awake 52.7 %, 2.31 mA | 279 pictures, the same |
| `transfer`, tone on the input | awake 100 %, 3.58 mA | awake 99.9 %, 3.52 mA | 214 pictures and 8 EEPROM writes, the same |
| `transfer`, silent parts and afterwards | awake 100 %, 3.58 mA | awake 52.8 %, 2.32 mA | |
| `buttons`, after a press | awake 100 %, 3.58 mA | awake 57.9 %, 2.45 mA | 87 pictures, the same |
| `shutdown`, off | 0.49 mA | 0.2 µA | 70 pictures, the same |

The currents are for the MCU and the audio input, without the LEDs, and are estimates from typical datasheet values; see [Power Consumption](../../power.md#where-the-current-goes).
Pictures are at most 2.1 ms apart between the two versions, one refresh of the matrix, and EEPROM writes at most 0.1 ms.
The transfer was also run with the fast signal alone and with the old signals alone, with the same result; those runs are part of `npm test`.

Host tests: `npm test`, 246 tests, with the comparison against the encoder of web editor 1.4.0 included (`BLINKENSTAR_WEBEDIT_DIR`).
Simulation sweep: `npm run transfer:simulate -- --sweep`, 26 of 26 required conditions.
Builds: `release` in both languages, `release-liion`, `jp1debug`, `hwdiag` and the two helper images. `debugwire` and `diaglog` do not fit the flash, as before.

On the board, 2026-12-11: one version 2 board on a 3.34 V supply, a laptop headphone output at full volume, the EEPROM read back through the programmer after every transfer. The final images, log in [`bench-table-1.2.txt`](./2026-12-11-power-saving-design/measurements/bench-table-1.2.txt):

| Call of `npm run transfer:verify --` | Result with firmware 1.2 |
| --- | --- |
| no option: both signals, like the web editor | stored by the fast protocol |
| `--fast` | stored by the fast protocol |
| `--compatible` | stored by the old protocol |
| `--fast --drop-commit` | library empty, as it has to be |
| `--drop-commit` | stored by the old protocol |
| `--fast --pages 248` | all 252 pages stored |
| `--transfers 2` | second library stored |
| `--editor`, with the sources of web editor 1.4.0 | stored by the fast protocol |
| `--fast --fast-amplitude 0.06` | stored |
| `--runs 10` | 10 of 10 |
| `--against firmware/bench/reference/firmware_v1.1_en.hex --runs 3` | firmware 1.2: 3 of 3, firmware 1.1: 3 of 3 |
| German image, no option | stored by the fast protocol |
| `--fast --pages 0` | board empty |

The two calls with firmware 1.0 of the same table passed as well; they check the sender, not this firmware.
The `--editor` call first stopped before it played anything: the web editor checkout it was pointed at was in the middle of an unrelated change, with an import that the bench tool does not compile. Pointed at the sources of the released editor it passed.

The full library with the old protocol, every run of the day in order, log in [`long-transfer-runs.txt`](./2026-12-11-power-saving-design/measurements/long-transfer-runs.txt):

| Firmware | Runs | Passed |
| --- | --- | --- |
| 1.1 | 6 | 4 |
| 1.2, first build, sleeping during a transfer | 3 | 1 |
| 1.2 as released, awake during a transfer | 4 | 4 |

One more run with the first build, the first of the day, has no verdict: the bench tool then read only the first 60 bytes of the index, too few for a library of this size, and reported a failure although every data page was stored. The tool has read the whole index since.

## Limits And Open Points

- No current was measured. The milliamperes come from the datasheet and the schematic; the shares of time come from the model. A multimeter in series with the cell would settle the off state: about 0.5 mA with firmware 1.1, about 1 µA with firmware 1.2.
- Off and on with both buttons was run in the model. By hand it was tried after the release, on 2026-12-12, on the bench board, and works. That board had been read out the evening before and carried the released image of firmware 1.3, which differs from firmware 1.2 in the font, the glyph lookup and the built-in texts; the code that sleeps, switches off and wakes is the same.
- The transfers were measured on one board, with one audio source, on one day.
- The long transfer with the old protocol is marginal on this bench with every firmware version. Boards with firmware 1.1 or later do not depend on it: they take the fast signal, which carries a checksum and is sent twice.
- While the board is on, the LEDs draw several times what the MCU draws. The saving of about 1.3 mA is a few percent of the whole; the saving in the off state is what changes how long a cell lasts.
- `release-liion` gets the off state and the start-up changes but not the sleeping main loop.
- The schematic contains a phototransistor (CR1, TEPT5700) with a 10 kΩ pull-up (R7), placed outside the sheet frame. Neither part is in the layout or in the production files, so nothing draws current there.

## Material

In [`2026-12-11-power-saving-design/measurements/`](./2026-12-11-power-saving-design/measurements/), all of 2026-12-11:

| File | Content | Made with |
| --- | --- | --- |
| `power-simulate-1.2-against-1.1.txt` | every scenario of the board model with both images | `npm run power:simulate -- --firmware firmware/dist/release/firmware_en.hex --against firmware/bench/reference/firmware_v1.1_en.hex` |
| `bench-table-1.2.txt` | the transfer checks on the board with the final images | the calls of [Transfer Bench](../../transfer-bench.md#checking-a-transfer-on-the-board) |
| `long-transfer-runs.txt` | every run of the full library with the old protocol, with time, firmware and result | `npm run transfer:verify -- --compatible --pages 248`: two single calls, a script that alternated the images, then one call with `--against` and `--runs 3` |
