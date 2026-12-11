# Development Guide

## Default Verification

The default verification gate is:

```bash
npm test
```

That suite covers:

- Node-side audio helpers
- transfer encoder behavior
- the fast transfer from the sender through a model of the audio input into the firmware's decoder, compiled for the host
- the bench tools, with a stand-in for the programmer
- the released firmware image in a model of the board: how long the CPU sleeps, what is on while the board is switched off, and that it shows and stores what firmware 1.1 did
- structural firmware regressions
- PlatformIO environment contract checks

The suite compiles firmware code for the host and needs a C++17 compiler; it uses `c++` unless `CXX` names another one.
Set `BLINKENSTAR_WEBEDIT_DIR` to a checkout of the web editor to include the test that compares the editor's fast transfer encoder with the one in this repository.

## Firmware Verification

When firmware code changes, also build the relevant environment:

```bash
cd firmware
pio run -e release
```

Other common builds:

```bash
pio run -e release-liion
pio run -e jp1debug
pio run -e hwdiag
```

## Current Build Status Notes

- `release` is the normal firmware verification target
- `release-liion` is the low-battery lockout target for unprotected Li-ion cells; it disables storage to fit flash
- `jp1debug` is the main receive-side debug target
- `hwdiag` is the low-risk hardware isolation target
- `debugwire` and the internal `diaglog` environment currently exist but do not fit within flash in the checked-in tree

## Transfer Changes

The transfer is shared with the web editor. The byte-level reference is [Transfer Protocol](./transfer-protocol.md); both repositories test their encoder against the same reference vector.
After a change to the modem, the receiver, the storage layout or a sender, follow the checklist at the end of [Transfer Bench](./transfer-bench.md): host tests, simulation sweep, and the checks on a real board.

## Power Changes

The released image has to keep the supply figures and the behaviour that [Power Consumption](./power.md) describes.
After a change to the main loop, the sleep modes or the shutdown path, follow the checklist at the end of that page: the board model with `npm run power:simulate`, then the checks on a real board.

## Font Changes

The characters of a text and their glyphs come from one table, [`firmware/lib/Display/font.json`](../firmware/lib/Display/font.json), which the editor copies. After a change to it, to the glyph lookup or to the built-in texts, follow [Character Set](./character-set.md): `npm run font:generate`, `npm test`, the size line of `release`, `npm run font:simulate` with the new image, and the copy of the table in the editor.

## Source Layout

- [`firmware/src/main.cpp`](../firmware/src/main.cpp)
  Firmware entry point.
- [`firmware/lib/`](../firmware/lib/)
  Private firmware modules.
- [`firmware/bench/`](../firmware/bench/)
  Helper firmware for the transfer bench and the reference images of firmware 1.0 and 1.1. Separate PlatformIO projects, not runtime environments.
- [`firmware/dist/`](../firmware/dist/)
  Flash helpers and the images new boards are flashed with.
- [`scripts/`](../scripts/)
  Thin CLI entry points.
- [`scripts/lib/`](../scripts/lib/)
  Reusable host-side helpers.
- [`test/`](../test/)
  Host-side tests and structural regressions.
- [`firmware/test/`](../firmware/test/)
  Firmware-oriented host probes and compile checks.

## Documentation Layout

- [`README.md`](../README.md)
  Main repo entry point.
- [`docs/`](./)
  User-facing and maintainer-facing project documentation.
- [`docs/superpowers/specs/`](./superpowers/specs/)
  Design notes.
- [`docs/superpowers/plans/`](./superpowers/plans/)
  Implementation records.

## Working Style

The repo favors:

- small focused firmware modules
- checked-in named PlatformIO environments instead of ad hoc flags
- host-side structural tests for firmware behavior when direct hardware tests are impractical
- comments around timing, multiplexing, FEC, thresholds, and storage semantics
