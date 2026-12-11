# Fast Transfer Implementation Record

**Goal:** Transfer a library from the web editor to the board about seven times faster and with a checksum, repeat and commit, while boards with older firmware keep working without a setting.

**Architecture:** The editor sends the EEPROM image page by page as CRC-protected blocks in an interval-coded signal, then the original signal for older firmware. The firmware decodes the intervals in the ADC interrupt next to the original demodulator (`FastDecoder.h`), stores pages through a small session state machine (`FastSession.h`) and lets `Receiver` decide which protocol is in charge. Decoder and session code have no AVR dependencies, so the host tests run the same source.

**Tech Stack:** C++ for the ATtiny88 (PlatformIO, Arduino core), Node.js ESM `.mjs` with `node:test`, a C++17 host compiler for the firmware probes, `avrdude` with an ISP programmer for the bench, TypeScript in the web editor.

Design and measurements: [Fast Transfer Design](../specs/2026-12-11-fast-transfer-design.md). Protocol reference: [Transfer Protocol](../../transfer-protocol.md). Tools: [Transfer Bench](../../transfer-bench.md).

---

### Task 1: Measure The Audio Input

**Files:**
- Create: `firmware/bench/rxcapture/` (capture firmware)
- Create: `scripts/capture-adc.mjs`, `scripts/lib/adc-capture.mjs`, `test/adc-capture.test.mjs`

- [x] Record idle level and noise for several display patterns.
- [x] Measure the gain of the path from the sound card to the ADC and where the clamp diodes limit.
- [x] Measure interval histograms of test square waves for candidate time units at 19.2 and 38.5 kHz.

### Task 2: Model The Channel And Simulate

**Files:**
- Create: `scripts/lib/adc-channel.mjs`, `scripts/lib/transfer-simulation.mjs`, `scripts/simulate-transfer.mjs`
- Create: `firmware/test/FastTransferHost.cpp`, `test/transfer-simulation.test.mjs`

- [x] Model reconstruction filter, source resistance, clamp diodes, input capacitor, ADC sampling, noise, display noise, lost conversions and oscillator error with the measured numbers.
- [x] Compile the firmware's decoder and session code for the host and feed it with simulated ADC samples.
- [x] Fix the list of conditions a transfer has to survive in one pass and make it part of `npm test`.

### Task 3: Make Room In The Firmware

**Files:**
- Modify: `firmware/lib/Modem/Modem.h`, `firmware/lib/Modem/Modem.cpp`, `firmware/lib/Modem/Receiver.h`, `firmware/lib/Modem/Receiver.cpp`
- Modify: `firmware/lib/Timer/Timer.h`, `firmware/lib/Timer/Timer.cpp`, `firmware/lib/Display/Display.cpp`

- [x] Compile the bring-up statistics only into the builds that print them (`MODEM_DIAGNOSTICS`).
- [x] Define the Timer1 interrupt next to `Display::multiplex()` instead of calling through a function pointer.
- [x] Shrink the ring buffer of the original demodulator from 64 to 16 bytes.

### Task 4: Fast Receiver

**Files:**
- Create: `firmware/lib/Modem/FastDecoder.h`, `firmware/lib/Modem/FastSession.h`
- Modify: `firmware/lib/Modem/Modem.h`, `firmware/lib/Modem/Modem.cpp`, `firmware/lib/Modem/Receiver.h`, `firmware/lib/Modem/Receiver.cpp`
- Modify: `firmware/lib/Storage/Storage.h`, `firmware/lib/Storage/Storage.cpp`, `firmware/lib/Display/Display.h`
- Create: `test/fast-transfer-firmware.test.mjs`; modify `test/upstream-firmware-parity.test.mjs`

- [x] Decode intervals in the ADC interrupt and hand complete blocks to the main loop.
- [x] Check the CRC, run the session logic and write pages with `Storage::writePage()`.
- [x] Mute the original protocol for 0.4 s after each valid block and for 3 s of quiet after a completed transfer; let the original protocol take over an unfinished one.
- [x] Cover an open fast transfer with the existing four-second timeout.
- [x] Set the firmware version to 1.1.

### Task 5: Sender For The Bench

**Files:**
- Create: `scripts/lib/fast-transfer.mjs`, `scripts/lib/transfer-signal.mjs`
- Modify: `scripts/play-transfer-once.mjs`, `scripts/lib/transfer-tone.mjs`, `package.json`
- Create: `test/fast-transfer.test.mjs`, `test/transfer-signal.test.mjs`

- [x] Build the EEPROM image, the blocks and the interval signal.
- [x] Play the fast signal, one second of silence and the original signals by default; `--fast` and `--compatible` select one.
- [x] Pin the blocks of a reference transfer in a test that the web editor repeats.

### Task 6: Web Editor

In `Sternenlabor/Blinkenstar-Webedit`, released as 1.4.0:

- [x] `src/Services/modemFast.ts`: the same image, blocks and signal.
- [x] `src/Services/transferSignal.ts`: the combined signal; `src/Services/flash.ts`: playback in two phases and `stopTransfer()`.
- [x] Transfer dialog: progress per phase, a hint for boards that already show the new content and a `Done` button; texts in English and German.

### Task 7: Bench Tools

**Files:**
- Create: `firmware/bench/eecheck/`, `firmware/bench/reference/firmware_v1.0_en.hex`
- Create: `scripts/verify-transfer.mjs`, `scripts/read-library.mjs`, `scripts/matrix-shots.mjs`
- Create: `scripts/lib/bench-io.mjs`, `scripts/lib/eeprom-check.mjs`, `scripts/lib/transfer-verify.mjs`, `scripts/lib/editor-signal.mjs`, `scripts/lib/library-read.mjs`, `scripts/lib/matrix-shots.mjs`
- Create: `test/bench-io.test.mjs`, `test/eeprom-check.test.mjs`, `test/transfer-verify.test.mjs`, `test/editor-signal.test.mjs`, `test/library-read.test.mjs`, `test/matrix-shots.test.mjs`
- Modify: `test/module-format.test.mjs`, `.gitignore`

- [x] Read the external EEPROM through the programmer with a helper firmware that leaves checksums or raw bytes in the MCU's internal EEPROM.
- [x] `transfer:verify`: flash, play, read back, judge, restore; with the signal of this repository or of a checkout of the web editor.
- [x] `library:read`: list what a board has stored and which protocol stored it.
- [x] `matrix:shots`: contact sheets of the display through an Android phone.

### Task 8: Documentation And Release Artifacts

- [x] `docs/transfer-protocol.md`, `docs/transfer-bench.md`, the design note with its images and measurement data, updates to the existing guides and to `AGENTS.md`.
- [x] `firmware/dist/release/`: firmware 1.1 in English and German.

---

## Verification On 2026-12-11

Host:

```bash
npm test
```

```bash
BLINKENSTAR_WEBEDIT_DIR=../Blinkenstar-Webedit npm test
```

```bash
npm run transfer:simulate -- --sweep
```

Builds: `release` (8108 bytes flash, 366 bytes RAM; German texts 8110 bytes), `release-liion`, `jp1debug`, `hwdiag`, `firmware/bench/eecheck` (790 bytes), `firmware/bench/rxcapture` (1314 bytes). `debugwire` and `diaglog` did not fit into flash before this work and still do not.

Board (version 2 hardware, Atmel-ICE, laptop headphone output at full volume). Every line passed:

```text
npm run transfer:verify
npm run transfer:verify -- --fast
npm run transfer:verify -- --compatible
npm run transfer:verify -- --fast --drop-commit
npm run transfer:verify -- --drop-commit
npm run transfer:verify -- --firmware firmware/bench/reference/firmware_v1.0_en.hex
npm run transfer:verify -- --fast-pages 40 --firmware firmware/bench/reference/firmware_v1.0_en.hex --expect compatible
npm run transfer:verify -- --fast --pages 0
npm run transfer:verify -- --fast --pages 248
npm run transfer:verify -- --transfers 2
npm run transfer:verify -- --editor ../Blinkenstar-Webedit
npm run transfer:verify -- --editor ../Blinkenstar-Webedit --compatible
npm run transfer:verify -- --editor ../Blinkenstar-Webedit --firmware firmware/bench/reference/firmware_v1.0_en.hex     (three times)
npm run transfer:test, then npm run library:read
npm run transfer:test -- --compatible, then npm run library:read
```

The level series is in the design note: the fast signal arrived down to 5 % of full scale, the original signal down to 25 %.

Browser (web editor dev server, the same audio path): a complete transfer to firmware 1.1 was stored by the fast protocol; a transfer ended with `Done` during the part for older firmware left the complete new library on the board; a complete transfer to firmware 1.0 was stored by the original protocol. Each result was read back with `npm run library:read -- --full`.

## Not Verified

- `npm run transfer:verify -- --shots <name>` end to end; the camera helper behind it was run on its own.
- `npm run adc:capture -- outputs`.
- `jp1debug` on a board; it links again but was only built.
- Phones and tablets as audio sources, and boards on coin cells.

## Follow-Ups

- Done on 2026-12-11: the two swapped net labels at the microcontroller in the schematic (audio input and matrix column 8) are corrected and the schematic PDF is exported again, see the design note. The layout and the fabrication outputs are unchanged.
- Trim `debugwire` and `diaglog` if they are still needed, or remove them.
