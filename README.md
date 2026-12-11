# Blinkenstar

![Alt text](Blinkenstar.png?raw=true "Blinkenstar")

![Alt text](Blinkenstar_front.png?raw=true "Blinkenstar Front")

![Alt text](Blinkenstar_back.png?raw=true "Blinkenstar Back")

## Overview

This repository contains the Blinkenstar hardware design, AVR firmware, and Node-based bench tools used to validate audio transfer reception and stored playback on the board.

Texts and animations are made in the web editor ([Sternenlabor/Blinkenstar-Webedit](https://github.com/Sternenlabor/Blinkenstar-Webedit)) and reach the board through an audio cable.
Since firmware 1.1 the board also understands a fast transfer that needs about 32 seconds for a full library instead of three and a half minutes and works at a much lower volume.
The editor plays one signal for every firmware version, so older boards keep working without a setting; see [Transfer Protocol](./docs/transfer-protocol.md).
Firmware 1.2 does the same with less supply current, above all while the board is switched off; see [Power Consumption](./docs/power.md).
Since firmware 1.3 a text can contain special characters such as `ä`, `Ü`, `ß`, `é`, `ñ`, `€` and `♥`; see [Character Set](./docs/character-set.md).

## Docs

- [Docs Index](./docs/README.md)
- [Getting Started](./docs/getting-started.md)
- [Firmware Guide](./docs/firmware.md)
- [Board Usage](./docs/board-usage.md)
- [Bench And Debug](./docs/bench-and-debug.md)
- [Transfer Protocol](./docs/transfer-protocol.md)
- [Transfer Bench](./docs/transfer-bench.md)
- [Power Consumption](./docs/power.md)
- [Hardware Guide](./docs/hardware.md)
- [ECAD Forge](https://ecadforge.app/?url=https%3A%2F%2Fgithub.com%2FSternenlabor%2FBlinkenstar%2Ftree%2Fmain%2Fhardware%2FBlinkenstar): inspect the KiCad hardware design in a browser without cloning the repository.
- [Development Guide](./docs/development.md)

## Quick Start

Install dependencies and run the default checks:

```bash
npm install
npm test
```

Build the main firmware:

```bash
cd firmware
pio run -e release
```

## Firmware Environments

The public PlatformIO environments are:

- `release`: normal RX/store firmware for the board
- `debugwire`: the same RX/store firmware, built for debugWIRE
- `release-liion`: Li-ion low-battery lockout firmware with storage disabled to fit the ATtiny88 flash budget
- `jp1debug`: RX diagnostic firmware with TX-only JP1 serial logs
- `hwdiag`: button/display hardware diagnostic firmware

See [Firmware Guide](./docs/firmware.md) for the current behavior and caveats of each environment.

## Bench Commands

Continuous sine-wave audio path check:

```bash
npm run tone:test
```

One-shot transfer playback of a random test text, with the same signal the web editor plays:

```bash
npm run transfer:test
```

Transfer to the connected board and check through the programmer what its EEPROM holds afterwards:

```bash
npm run transfer:verify
```

List what a board has stored:

```bash
npm run library:read
```

Run the firmware in a model of the board, without hardware, to see where the supply current goes:

```bash
npm run power:simulate
```

Draw a text with the glyphs of the font, and check in the board model that a firmware image shows it that way:

```bash
npm run font:preview -- "Grüße ♥"
```

```bash
npm run font:simulate -- "Grüße ♥"
```

See [Bench And Debug](./docs/bench-and-debug.md) for JP1 wiring, diagnostic images, and recommended bring-up order,
[Transfer Bench](./docs/transfer-bench.md) for the transfer checks, the simulation, the ADC capture and the camera helper,
[Power Consumption](./docs/power.md) for the board model,
and [Character Set](./docs/character-set.md) for the font tools.

## License

Blinkenstar uses separate licenses for separate repository parts:

- Hardware design files in `hardware/Blinkenstar/`: CERN Open Hardware Licence Version 1.2 (`CERN-OHL-1.2`)
- Firmware in `firmware/`: GNU Lesser General Public License Version 3.0 (`LGPL-3.0-only`)
- Documentation, instructions, and Blinkenstar images: Creative Commons Attribution-ShareAlike 4.0 International (`CC-BY-SA-4.0`)
- Node bench utilities and host-side tests in `scripts/` and `test/`: MIT License

See [`LICENSE`](./LICENSE) for the full repository licensing overview and attribution notes.

## JP1 Wiring

JP1 serial wiring for `jp1debug`:

- Build: `PLATFORMIO_CORE_DIR=/tmp/pio-core ~/.platformio/penv/bin/pio run -e jp1debug`
- `JP1 pin 2` (`E1`, `PC0`) is debug TX
- `JP1 pin 4` is GND
- Connect a USB-UART adapter `RX` to `JP1 pin 2`
- Connect adapter `GND` to `JP1 pin 4`
