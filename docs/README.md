# Blinkenstar Docs

This directory collects the practical project documentation that sits next to the source tree.
The design and implementation records in [`docs/superpowers/`](./superpowers/) remain the historical change log for scoped work.

## Guides

- [Getting Started](./getting-started.md)
  Setup, install, build, and first-run commands.
- [Firmware Guide](./firmware.md)
  PlatformIO environments, runtime architecture, and firmware-specific caveats.
- [Board Usage](./board-usage.md)
  What the board does on power-up, during transfer, during browse, during shutdown, and during factory reset.
- [Bench And Debug](./bench-and-debug.md)
  Audio test scripts, JP1 logging, and hardware diagnostics.
- [Transfer Protocol](./transfer-protocol.md)
  How texts and animations travel through the audio cable: the fast protocol of firmware 1.1, the older ones, and how one signal serves every firmware version.
- [Transfer Bench](./transfer-bench.md)
  Tools that check a transfer on a real board, simulate it without hardware, measure the audio input, and photograph the display.
- [Character Set](./character-set.md)
  Which characters a text can have since firmware 1.3, the font table behind them, and what older firmware gets instead.
- [Power Consumption](./power.md)
  What draws current, what firmware 1.2 does about it, and the board model that shows where the supply current goes.
- [Hardware Guide](./hardware.md)
  KiCad source files, generated artifacts, and manufacturing outputs.
- [Development Guide](./development.md)
  Test strategy, repo layout, and recommended edit/build workflows.

## Quick Start

```bash
npm install
npm test
cd firmware
pio run -e release
```

For normal board usage, start with the [Board Usage](./board-usage.md) guide.
For bench bring-up, start with [Bench And Debug](./bench-and-debug.md).
For work on the transfer itself, start with [Transfer Protocol](./transfer-protocol.md) and [Transfer Bench](./transfer-bench.md).
For work on the supply current, start with [Power Consumption](./power.md).
