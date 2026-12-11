# Firmware Guide

## Firmware Version

The current firmware is version 1.1. The version is part of the text an empty board scrolls after power-up (`v1.1 - Blinkenstar Storage is empty`) and is set by `FW_REV_MAJOR` and `FW_REV_MINOR` in [`Display.h`](../firmware/lib/Display/Display.h).

Version 1.1 added the fast transfer described in [Transfer Protocol](./transfer-protocol.md). It still receives everything version 1.0 did.

## Supported Environments

The checked-in public firmware environments are:

- `release`
  Normal receive/store firmware for the board, with the fast transfer receiver. `release-liion` and `jp1debug` are built without storage and keep the original protocol only.
- `debugwire`
  The same runtime with debugWIRE-oriented settings for bring-up.
- `release-liion`
  Li-ion low-battery lockout firmware. It extends the normal release receiver but disables EEPROM storage so the lockout code fits in the ATtiny88 flash budget.
- `jp1debug`
  RX diagnostic firmware with JP1 serial logging, reduced display/storage features to save SRAM, and extra modem threshold tuning for bench debugging.
- `hwdiag`
  Button and display hardware diagnostic image.

There is also an internal `diaglog` environment in [`platformio.ini`](../firmware/platformio.ini) for targeted bring-up work.
Treat it as temporary engineering tooling, not as a stable user-facing image.

## Build And Upload

Build:

```bash
cd firmware
pio run -e release
```

Upload with an Atmel-ICE:

```bash
cd firmware
pio run -e release -t upload
```

The checked-in `release` upload target mirrors the maintained flash helper fuse settings, so a successful upload also writes:

- `lfuse = 0xee`
- `hfuse = 0xdf`
- `efuse = 0xff`

## Maintained Flash Helpers

The maintained flashing helpers live at [`firmware/dist/flash.sh`](../firmware/dist/flash.sh) and [`firmware/dist/flash.bat`](../firmware/dist/flash.bat).

They replace the legacy helper path and do two things:

1. select an existing locale-tagged `.hex` from [`firmware/dist/<env>/`](../firmware/dist/)
2. flash it and write the expected ATtiny88 fuse values

They do not build firmware or copy artifacts into `firmware/dist/`.

Example:

```bash
cd firmware
./dist/flash.sh release
./dist/flash.sh release de
```

On Windows from `cmd.exe`:

```bat
cd firmware
dist\flash.bat release
dist\flash.bat release de
```

Defaults:

- environment: `release`
- locale: `en`
- MCU: `attiny88`
- programmer: `atmelice_isp`
- port: `usb`

You can override the programmer-related settings, or the `avrdude` binary path, with environment variables such as `AVRDUDE_BIN`, `PROGRAMMER`, `PORT`, or `MCU`.

Artifact selection:

- English artifacts should be present as `firmware_en.hex`
- German artifacts should be present as `firmware_de.hex`
- the helpers look under `firmware/dist/<env>/` and stop with an error if the expected file is missing

## Refreshing The Dist Artifacts

`firmware/dist/release/` holds the images new boards are flashed with. After a firmware change, build both languages and copy the results there; the German texts are selected with the `LANG_DE` define:

```bash
cd firmware
pio run -e release
cp .pio/build/release/firmware.hex dist/release/firmware_en.hex
cp .pio/build/release/firmware.elf dist/release/firmware_en.elf
PLATFORMIO_BUILD_DIR=.pio/build-de PLATFORMIO_BUILD_FLAGS="-DLANG_DE" pio run -e release
cp .pio/build-de/release/firmware.hex dist/release/firmware_de.hex
cp .pio/build-de/release/firmware.elf dist/release/firmware_de.elf
```

Check the size line of both builds: version 1.1 uses 8108 (English) and 8110 (German) of the 8192 bytes of flash.

## Fuse Note

The flash helper also writes the expected fuse values during programming:

- `lfuse = 0xee`
- `hfuse = 0xdf`
- `efuse = 0xff`

That note previously lived in the legacy `_old/README.md`; it is now maintained here with the current flashing workflow.

## Runtime Architecture

The firmware is split into small modules in [`firmware/lib/`](../firmware/lib/):

- `System`
  Owns startup, button policy, shutdown/wake, storage browsing, and factory-reset behavior.
- `Display`
  Owns LED matrix multiplexing, text scrolling, frame playback, end-of-animation pause/repeat handling, and display state restore.
- `Modem`
  Owns ADC sampling. One ADC interrupt at 19.2 kHz feeds two demodulators with every sample: the original one for tone bursts and pauses, and the interval decoder of the fast transfer in `FastDecoder.h`.
- `FECModem`
  Owns the FEC/Hamming-facing byte pipeline above the raw modem.
- `Receiver`
  Owns framed transfer parsing, storage writes, receive-time user feedback, and interrupted-transfer timeout recovery. It also takes the blocks of the fast transfer, runs them through the session logic in `FastSession.h`, and decides which of the two protocols is in charge.
- `Storage`
  Owns the EEPROM layout and pattern/page semantics, including the page write the fast transfer uses.
- `TwiBus`
  Owns the generic AVR TWI/I2C transaction layer shared by storage.
- `DebugSerial`
  Owns the optional JP1 debug logger.
- `DiagLog`
  Owns the internal EEPROM-backed receive diagnostics used during bring-up.
- `Timer`
  Owns the Timer1 setup for the display refresh. The interrupt handler itself is defined next to `Display::multiplex()`: it runs 3900 times a second and delays the audio sampling interrupt, so it must not go through a callback pointer.

## Important Runtime Behavior

In `release`:

- receive mode is always on
- the modem keeps the known-good consolidated release receive flags from the old working `release` build
- stored content is reloaded at boot when available
- the board shows the empty-storage boot message when EEPROM has no saved content
- a valid transfer start shows the upstream-style flashing receive animation
- a fast transfer is stored page by page; its first block marks the stored library as empty and its last block, the index page, makes the new library valid, so a transfer that breaks off leaves an empty board instead of a mix of old and new entries
- after a completed fast transfer the original protocol is ignored until the audio input has been quiet for three seconds, which skips the copy of the same library the editor plays for older firmware
- if a fast transfer stops before it is complete, the original protocol may take over after 0.4 seconds
- if a started transfer stalls for about four seconds, the receiver drops the partial frame and shows the built-in transmission-error text
- completed payload bytes are committed to external EEPROM before the trailing END markers are required
- a completed transfer is reloaded from external EEPROM, then shown on the matrix
- left and right buttons browse stored patterns
- finite-repeat stored animations now honor their encoded pause and repeat count before auto-advancing to the next stored pattern
- holding both buttons shuts the board down
- holding both buttons during power connection clears storage

In `release-liion`:

- receive mode is always on, with the original protocol only
- EEPROM storage and stored-pattern browsing are disabled to make room for the low-battery lockout code
- the low-battery thresholds are configured in [`platformio.ini`](../firmware/platformio.ini) as `LOW_BATTERY_SLEEP_MV` and `LOW_BATTERY_WAKE_MV`
- VCC is inferred by measuring the internal 1.1 V bandgap with AVCC as the ADC reference, so no external divider is required
- after repeated low readings, the firmware stops the modem, disables the display, powers down ADC/SPI/TWI/Timer1, and sleeps until a button pin-change wakes it for another voltage check
- when a wake attempt is still below the recovery threshold, the matrix briefly flashes an empty battery icon and then returns to low-power sleep

In `jp1debug`:

- boot text is suppressed to save RAM
- storage is disabled
- RX uses polling mode and the original protocol only
- debug output is sent through JP1 TX

## Intentional Upstream Difference

Upstream `blinkenrocket/firmware` puts the MCU into idle sleep between normal loop iterations so timer and modem interrupts wake it again immediately.

Blinkenstar does not currently do that during normal runtime. The checked-in firmware only enters deep sleep for the explicit shutdown path, and otherwise stays in the Arduino `loop()` model.

This is intentional for now:

- the board already has a deliberate modem boot delay to give the display and analog front-end a quiet startup window
- the current firmware goals have prioritized receive/display stability and predictable bring-up over active-idle power tuning

If this is revisited later, the likely implementation target is a bench-validated idle-sleep path in normal runtime only, gated by:

- confirming timer and modem wakeups still behave reliably on this board
- checking that receive stability is not degraded by the sleep/wake cadence
- measuring whether the power reduction is large enough to justify the added runtime complexity

## Current Caveats

`debugwire` is present in the config, but it currently does not fit within the ATtiny88 flash budget in the checked-in tree.
Use `release`, `jp1debug`, or `hwdiag` for normal work unless you are explicitly trimming the debug image.

`release` uses 8108 of 8192 bytes of flash and 366 of 512 bytes of RAM. New features need room made elsewhere first.

The helper images for transfer checks live outside these environments, in [`firmware/bench/`](../firmware/bench/); see [Transfer Bench](./transfer-bench.md).
