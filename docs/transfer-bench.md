# Transfer Bench

These tools check the audio transfer on a real board, without any hardware, and on the analog side.
They were written for the fast transfer of firmware 1.1 (see [Transfer Protocol](./transfer-protocol.md)) and are kept so the same checks can be repeated after every change to the modem, the receiver or the editor's sender.
A change that touches when the CPU sleeps or what is switched on has checks of its own, see [Power Consumption](./power.md).

| Command | Purpose | Needs |
| --- | --- | --- |
| `npm run transfer:test` | play one transfer of a random test text | audio cable |
| `npm run transfer:verify` | play a transfer and check through the programmer what the EEPROM holds | audio cable, programmer |
| `npm run library:read` | list what a board has stored, for example after a transfer from a browser | programmer |
| `npm run transfer:simulate` | run the sender through a model of the audio input into the firmware's decoder | C++ compiler |
| `npm run power:simulate` | run a firmware image in a model of the whole board and compare it with another image, see [Power Consumption](./power.md) | nothing |
| `npm run font:simulate` | let a firmware image scroll a text in the same model and compare the matrix with the font table, see [Character Set](./character-set.md) | nothing |
| `npm run adc:capture` | record what the audio input looks like to the ADC | audio cable, programmer |
| `npm run matrix:shots` | photograph the LED matrix through an Android phone | phone, `adb`, `ffmpeg` |

Every command prints its options with `--help`, for example `npm run transfer:verify -- --help`.

## Setup

Hardware:

- the board, powered
- an ISP programmer on the board's ISP header (Atmel-ICE by default)
- an audio cable from the computer's headphone output to the board, volume at maximum
- the headphone output selected as the system's default output; the tools play through it

Software:

- `npm install` in the repository root; it also fetches `avr8js`, the AVR instruction set simulator behind `power:simulate`
- PlatformIO for the firmware builds, `avrdude` for the programmer
- a C++17 compiler (`c++`) for the simulation and the host tests
- `adb` and `ffmpeg` only for `matrix:shots`

Builds the tools expect:

```bash
cd firmware && pio run -e release
```

```bash
cd firmware/bench/eecheck && pio run
```

```bash
cd firmware/bench/rxcapture && pio run
```

Settings come from the environment, so no machine-specific value has to be written into a file:

| Variable | Used by | Meaning |
| --- | --- | --- |
| `AVRDUDE_BIN`, `PROGRAMMER`, `PORT`, `MCU` | everything that talks to the programmer | same meaning and defaults as in `firmware/dist/flash.sh` |
| `BENCH_OUT` | `adc:capture`, `matrix:shots` | output directory, default `bench-out/` (ignored by Git) |
| `ANDROID_SERIAL` | `matrix:shots` | which phone `adb` uses when several devices are attached |
| `MATRIX_CROP` | `matrix:shots` | part of the phone screen to keep, as `width:height:x:y` |
| `ADB_BIN`, `FFMPEG_BIN` | `matrix:shots`, `adc:capture outputs` | paths of the two programs |
| `CXX` | `transfer:simulate`, `npm test` | C++ compiler, default `c++` |
| `BLINKENSTAR_WEBEDIT_DIR` | `npm test` | checkout of the web editor; enables the test that compares both encoders |

`transfer:verify`, `library:read` and `adc:capture` replace the firmware on the board while they work, and `transfer:verify` overwrites the stored library.
They flash a normal image with the standard fuses again when they are done; `adc:capture` only does so with `--restore`.

If a run breaks off while a helper firmware is on the board, for example because the programmer was unplugged, the board does not show its library any more.
The tools say so when they cannot put the firmware back. Nothing is lost: connect the programmer and flash the firmware again with `firmware/dist/flash.sh release`, or run `npm run library:read`, which restores the release build when it is done.

## Checking A Transfer On The Board

```bash
npm run transfer:verify
```

The tool flashes the firmware under test, waits for it to boot, plays a transfer of a random test library, flashes the helper firmware `eecheck`, reads the index and the checksum of every page back through the programmer and flashes the firmware under test again.
It ends with `PASS` or `FAIL` and one sentence, and with exit code 0 or 1.

The external EEPROM cannot be reached from the ISP header.
`eecheck` therefore reads it on the board and leaves either page checksums or raw bytes in the MCU's internal EEPROM, where `avrdude` finds them.

The verdict names the protocol that stored the library.
This works because the test library never ends an entry on a page boundary: the fast protocol pads the last page of an entry with zeros, the old receiver leaves bytes of the page before in its buffer.

| Call | Signal | Passes when |
| --- | --- | --- |
| `npm run transfer:verify` | both, like the web editor | the library is stored, by either protocol |
| `-- --fast` | fast signal only | stored by the fast protocol |
| `-- --compatible` | old signals only | stored by the old protocol |
| `-- --fast --drop-commit` | fast signal without its last block | the library is empty: an interrupted fast transfer must not leave half a library |
| `-- --drop-commit` | the same, followed by the old signals | stored by the old protocol: the fallback works |
| `-- --firmware firmware/bench/reference/firmware_v1.0_en.hex` | both, to firmware 1.0 | stored (by the old protocol) |
| `-- --fast-pages 40 --firmware firmware/bench/reference/firmware_v1.0_en.hex --expect compatible` | 10 s of fast signal with a different library, then the old signals | firmware 1.0 stored the library of the old signal and nothing else |
| `-- --fast --pages 248` | a full library, 60 s of fast signal | all 252 pages are stored: 248 data pages and the four index pages the test library needs |
| `-- --compatible --pages 248` | a full library with the old signals, 192 s | stored by the old protocol; see [Comparing Two Firmware Images](#comparing-two-firmware-images) before reading a failure as a fault of the firmware |
| `-- --fast --pages 0` | an empty library | the board is empty |
| `-- --transfers 2` | two transfers without a reset in between | the second library is stored |
| `-- --editor ../Blinkenstar-Webedit` | the signal the web editor's own code produces, texts and animations | the library is stored |
| `-- --fast --fast-amplitude 0.06` | fast signal at 6 % of full scale instead of 80 % | stored: the level margin is still there |
| `-- --runs 10` | repeats the whole check | all runs pass |
| `-- --against firmware/bench/reference/firmware_v1.1_en.hex` | every run twice: first to firmware 1.1, then to the firmware under test | the firmware under test passes; the result of firmware 1.1 is printed next to it |

Further options: `--passes`, `--compatible-level`, `--expect`, `--helper`, `--wav <file>` (keep the played signal), `--shots <name>` (camera contact sheet after the transfer) and `--keep-helper`.

A failed run names the pages that differ from what the expected protocol stores, neighbours joined into ranges. `175-255` after a transfer with the old protocol means that it broke off at page 175 and nothing arrived after that.

`--editor` compiles the transfer code of a checkout of the web editor with the editor's own Babel setup and plays what it produces, so the check covers the real sender and not a copy of it. The checkout needs its dependencies installed.

`firmware/bench/reference/firmware_v1.0_en.hex` is the image that was read from a board on 2026-12-11 before the fast transfer existed. It reports version 1.0 and stands in for the boards that are in use with older firmware.

`firmware/bench/reference/firmware_v1.1_en.hex` is the English release image of firmware 1.1 as it was published in `firmware/dist/release/` (commit `b7ae690`). It is the last version whose CPU never sleeps and the yardstick for the power-saving changes of version 1.2: what the board does has to stay what this image does.

## Comparing Two Firmware Images

A transfer can fail for reasons that have nothing to do with the firmware under test: the cable, the volume, a playback that stutters.
`--against <hex>` plays every run to a second image as well, first to that one and then to the firmware under test, so both meet the same conditions within minutes of each other:

```bash
npm run transfer:verify -- --compatible --pages 248 --runs 3 --against firmware/bench/reference/firmware_v1.1_en.hex
```

```text
PASS [firmware_v1.1_en.hex]: The library was stored correctly by the old protocol.
PASS [firmware.hex]: The library was stored correctly by the old protocol.
FAIL [firmware_v1.1_en.hex]: The EEPROM does not hold the transferred library. The index page does not list the entries. Pages that differ from a transfer with the old protocol: 76-255.
PASS [firmware.hex]: The library was stored correctly by the old protocol.
PASS [firmware_v1.1_en.hex]: The library was stored correctly by the old protocol.
PASS [firmware.hex]: The library was stored correctly by the old protocol.
firmware.hex (under test): 3 of 3 runs passed
firmware_v1.1_en.hex (comparison): 2 of 3 runs passed
```

Only the firmware under test decides the exit code. Every run plays a new random library, so the two images get the same kind of transfer, not the same bytes. The firmware under test is on the board when the tool ends.

The output above is that of the run of 2026-12-11 with firmware 1.2, with the file name of the image under test replaced by the default one, and it shows why the comparison exists.
A full library with the old signals plays for 192 seconds, and the old protocol has neither a checksum nor a repeat. Its Hamming code corrects a flipped bit; one bit that is lost or added shifts everything behind it.
On this bench that transfer fails now and then with firmware 1.1 as well, in 2 of 6 runs that day, so a single failure says nothing about the firmware under test.
The fast transfer of the same library takes 60 seconds with its repeat and did not fail.

While a transfer plays, leave the computer alone. Simulations that ran on the machine that plays the signal coincided with two of the failures of that day; builds and test runs load it in the same way.
The runs of that day are listed in the [material of the power-saving design note](./superpowers/specs/2026-12-11-power-saving-design/measurements/long-transfer-runs.txt).

## Looking At What A Board Has Stored

```bash
npm run library:read
```

Lists the entries on the board, read through `eecheck`. This is the output of `npm run library:read -- --full` after `npm run transfer:verify -- --editor ../Blinkenstar-Webedit`, whose test library mixes random texts and animations:

```text
Library on the board: 3 entries
  1  page   8  text         42 bytes  speed 13, delay 0, direction 0, repeat 0  "TXB3T3JJI2W05P4J1PR294QHLTEENBN074G0R8HX1D"
  2  page  10  animation    24 bytes  speed 10, delay 0, repeat 0  3 frames, starts efffe6e40fadb8db14e7ea4eb495df40...
  3  page  11  text         82 bytes  speed 13, delay 0, direction 0, repeat 0  "T QTUU  O9PCJ64HZLXDYF4K9F1HARJ8XZNYV0G96LWD BAHLWP7M2T5LXZG6REI30NIPZP2CEKMBKKMAV"
Stored by: the fast protocol
```

Without options only the first page of every entry is read, which is enough to recognize it.
`--full` reads every entry completely and adds the `Stored by` line. That verdict assumes the board was reset or switched on before the transfer.
`--restore <hex>` chooses the firmware that is flashed afterwards (default: the release build), `--keep-helper` leaves `eecheck` on the board.

This is the way to check a transfer the bench did not play itself:

1. Flash the firmware you want to test, for example with `firmware/dist/flash.sh`.
2. Open the web editor, connect the audio cable and transfer a library.
3. Run `npm run library:read -- --full --restore <the same firmware>` and compare the listing with the editor.

## Simulating A Transfer

```bash
npm run transfer:simulate -- --sweep
```

Runs a fast transfer without hardware: the sender's samples go through a model of the audio input (`scripts/lib/adc-channel.mjs`) into the firmware's real decoder and session code, compiled for the host from `firmware/test/FastTransferHost.cpp`.
The model contains the reconstruction filter of the sound card, the source resistance against the input capacitor, the clamp diodes, the ADC's sampling instant and resolution, white noise, noise in step with the display multiplexing, lost conversions and an oscillator error. Its numbers are bench measurements of a version 2 board.

`--sweep` runs the list of conditions a transfer has to survive in a single pass (oscillator ±10 %, levels from 6 % to three times the measured one, source resistance up to 220 Ω, inverted polarity, noise, lost samples) and then, for information, the conditions at and beyond the design limits.
Without `--sweep` one condition is run, set with `--clock-error`, `--gain`, `--source-resistance`, `--noise`, `--display-noise`, `--drop-every` and `--invert`.
`--pages`, `--passes`, `--amplitude`, `--latency` and `--seed` shape the transfer.

```text
{"clockError":-0.1}        OK   sent 41 blocks in 5.3 s, received 41, CRC errors 0, pages stored 40
...
At and beyond the design limits (for information):
{"gain":16}                FAIL sent 41 blocks in 5.3 s, received 40, CRC errors 2, pages stored 37
```

The required conditions of the sweep are also part of `npm test`.

## Measuring The Audio Input

```bash
npm run adc:capture -- idle --restore firmware/.pio/build/release/firmware.hex
```

`adc:capture` flashes the capture firmware `rxcapture`, which records bursts of 384 ADC samples (20 ms at the firmware's 19.23 kHz) into its own flash, where `avrdude` reads them. It can show a fixed pattern on the LED matrix meanwhile, to see how much of the display's supply noise reaches the input.

| Measurement | Result |
| --- | --- |
| `idle` | idle level and noise for six display patterns |
| `tone` | amplitude of a test tone at the ADC for several output levels: the gain of the whole path |
| `signal` | the first samples of a transfer signal or of a WAV file (`--wav`), triggered by its start |
| `intervals` | histogram of the time between level changes of a test square wave, measured like the fast decoder does |
| `outputs` | which audio output reaches the board (macOS, needs `ffmpeg`): plays a quiet tone on each device in turn |

Common options: `--pattern` (display pattern), `--adps` (ADC prescaler: 5 is the firmware's 19.23 kHz, 4 gives 38.5 kHz), `--format 1` (full 10-bit resolution around the idle level for small signals), `--plot` (text plot of the first samples) and `--restore <hex>`.
Results are written to `bench-out/` as JSON, including the raw samples.

The capture firmware writes its own flash and needs the `SELFPRGEN` fuse for that (`efuse 0xfe`).
Always end a measurement session with `--restore <hex>`, or flash a normal image with `firmware/dist/flash.sh`; both set the fuses back to `lfuse 0xee`, `hfuse 0xdf`, `efuse 0xff`.

Values of the reference board on 2026-12-11 (MacBook headphone output at full volume, board on 3.34 V), to compare a new measurement with:

| Measurement | Value |
| --- | --- |
| idle level | 459 of 1023 counts |
| idle noise, display off | 3 counts peak to peak |
| idle noise, any display pattern | 5 to 6 counts peak to peak |
| tone 1 kHz at 0.1 of full scale | 41 counts amplitude, found at 990 Hz: the board's clock ran 1 % fast |
| tone 1 kHz at 0.3 of full scale | 122 counts amplitude |
| fast signal at its normal level of 0.8 | 488 counts peak to peak, limited by the clamp diodes |
| intervals of the fast signal | only 5 or 6, 10 or 11 and 21 or 22 samples occur, at levels 0.8 and 0.06 and with all LEDs on |

The raw data of these measurements is kept next to the [design note](./superpowers/specs/2026-12-11-fast-transfer-design.md).

## Watching The Display

```bash
npm run matrix:shots -- --name after-transfer --count 8
```

Takes screenshots of an Android phone over `adb` and tiles them into one image in `bench-out/`.
Put the phone on a stand above the board, open its camera app and enable USB debugging; the screenshots then show what the camera sees.
A screenshot takes about 0.3 s, so the sheet shows what the display did, not smooth motion.

Options: `--name`, `--count`, `--interval <ms>`, `--columns`, `--width <px>` and `--crop <w:h:x:y>` to cut the matrix out of the phone screen. Take one uncropped frame first (`--count 1 --columns 1 --width 800`) to find the crop.

![Eight frames of a scrolling test text](./superpowers/specs/2026-12-11-fast-transfer-design/images/matrix-shots-example.jpg)

_Example output: eight frames of a scrolling test text. Source: `npm run matrix:shots -- --count 8 --crop 560:460:580:420`, phone camera above the board, 2026-12-11._

## Helper Firmware

The helper images live in `firmware/bench/` as small PlatformIO projects of their own, so they do not touch the environments in `firmware/platformio.ini`. They are bench tools, not runtime images.

### eecheck

Reads the external EEPROM once per reset and answers through the internal EEPROM:

| Internal EEPROM | Content |
| --- | --- |
| byte 0 | first page to report |
| byte 1 | request: `0x00` page checksums, `0x01` raw bytes; replaced by `0xA5` when the answer is valid |
| bytes 2 to 61 | CRC-16/CCITT-FALSE of 30 consecutive pages, low byte first, or the first 60 bytes from the start of the page |

The host side is `scripts/lib/eeprom-check.mjs`. Every `avrdude` run resets the MCU, which starts the next request.

### rxcapture

Reads its settings from the internal EEPROM, captures, writes the bursts to flash from address `0x0800` and reports its state:

| Internal EEPROM | Content |
| --- | --- |
| bytes 0 to 14 | settings: marker `0xC5`, ADC prescaler, sample format, display pattern, trigger, threshold, delay, number of bursts, gap, bias switch, decimation, zoom offset |
| byte `0x20` | bursts written so far |
| bytes `0x21`, `0x22` | idle level before the capture |
| byte `0x23` | `0x11` while armed or capturing, `0xA5` when done |
| bytes `0x24` to `0x27` | smallest and largest idle sample |

The host side is `scripts/lib/adc-capture.mjs`. When a capture has finished, the matrix shows a single pixel.

## After A Change To The Transfer

1. `npm test`, with `BLINKENSTAR_WEBEDIT_DIR` set if the editor's sender changed as well
2. `npm run transfer:simulate -- --sweep`
3. build `release` and the two helper images
4. on the board: the calls of the table in [Checking A Transfer On The Board](#checking-a-transfer-on-the-board); the full library with the old signals as a comparison, see [Comparing Two Firmware Images](#comparing-two-firmware-images)
5. for a change to the editor: a transfer from the browser to firmware 1.1 and to `firmware_v1.0_en.hex`, each checked with `npm run library:read -- --full`. A text with special characters has to arrive with them on the current firmware and in its ASCII spelling on `firmware_v1.0_en.hex`, see [Character Set](./character-set.md)
