# Firmware Dist

This directory holds distributable firmware artifacts copied out of PlatformIO build outputs and the maintained flashing helpers.

The maintained flashing helpers are:

- [`./flash.sh`](./flash.sh)
- [`./flash.bat`](./flash.bat)

These helpers:

1. look for an existing locale-tagged `firmware_<locale>.hex` in `firmware/dist/<env>/`
2. stop with an error if the expected artifact is missing
3. program the board and write the expected fuse values

They do not build firmware or copy artifacts into `firmware/dist/`.

## Artifacts

| File | Content |
| --- | --- |
| `release/firmware_en.hex`, `release/firmware_en.elf` | `release` firmware 1.3 with English built-in texts |
| `release/firmware_de.hex`, `release/firmware_de.elf` | `release` firmware 1.3 with German built-in texts (`LANG_DE`) |

Since version 1.1 the firmware receives the fast transfer and the original one; version 1.2 draws less supply current, see [Power Consumption](../../docs/power.md); version 1.3 shows special characters in texts, see [Character Set](../../docs/character-set.md). How to refresh these files after a firmware change is described in the [Firmware Guide](../../docs/firmware.md#refreshing-the-dist-artifacts).

Example:

```bash
cd firmware
./dist/flash.sh release
./dist/flash.sh release de
```

On Windows from `firmware\`:

```bat
dist\flash.bat release
dist\flash.bat release de
```
