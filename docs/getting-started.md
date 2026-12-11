# Getting Started

## Purpose

Blinkenstar is a small AVR-based board with:

- an `8x8` LED matrix
- two front buttons
- an audio input path for transfer reception
- external EEPROM storage for received texts and animations

This repository contains the board hardware, the firmware, and Node-based bench helpers used to exercise the transfer path from a workstation.

## Prerequisites

- Node.js and npm
- a C++17 compiler (`c++`), used by `npm test` to run firmware code on the host
- PlatformIO CLI
- an AVR programmer for upload, typically an Atmel-ICE via ISP
- optional USB UART adapter for `jp1debug`
- optional audio output path for `tone:test`, `transfer:test` and the transfer bench
- optional `avrdude` on the path for the transfer bench and the flash helpers

## Install

Install the Node dependencies once at the repo root:

```bash
npm install
```

This fetches `speaker` for the audio playback and the development dependency `avr8js`, the AVR instruction set simulator behind `npm run power:simulate` and the power simulation tests of `npm test`.

## First Verification

Run the host-side tests:

```bash
npm test
```

Build the main firmware:

```bash
cd firmware
pio run -e release
```

## Common Commands

From the repo root:

```bash
npm test
npm run tone:test
npm run transfer:test
npm run transfer:verify
npm run library:read
npm run transfer:simulate -- --sweep
```

From [`firmware/`](../firmware/):

```bash
pio run -e release
pio run -e release-liion
pio run -e release -t upload
pio run -e jp1debug
pio run -e hwdiag
```

## Repository Layout

- [`firmware/src/`](../firmware/src/) contains the application entry point.
- [`firmware/lib/`](../firmware/lib/) contains the private firmware modules.
- [`firmware/platformio.ini`](../firmware/platformio.ini) defines the checked-in build environments.
- [`firmware/dist/`](../firmware/dist/) contains the flash helpers and the images new boards are flashed with.
- [`firmware/bench/`](../firmware/bench/) contains helper firmware for the transfer bench.
- [`scripts/`](../scripts/) contains thin Node entry points for bench playback and the transfer bench.
- [`scripts/lib/`](../scripts/lib/) contains reusable audio and transfer helpers.
- [`test/`](../test/) contains Node-based behavior and structural regressions.
- [`hardware/Blinkenstar/`](../hardware/Blinkenstar/) contains the KiCad project and hardware release assets.
- [`docs/superpowers/`](./superpowers/) contains design notes and implementation records for scoped changes.

## Where To Go Next

- Use [Firmware Guide](./firmware.md) for environment selection and architecture.
- Use [Board Usage](./board-usage.md) for runtime behavior and controls.
- Use [Bench And Debug](./bench-and-debug.md) for tone generation, transfer playback, and JP1 diagnostics.
- Use [Transfer Protocol](./transfer-protocol.md) and [Transfer Bench](./transfer-bench.md) for the audio transfer and the tools that check it.
