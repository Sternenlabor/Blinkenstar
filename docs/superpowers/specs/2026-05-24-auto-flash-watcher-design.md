# Auto Flash Watcher Design

## Goal

Add a Node.js bench utility that watches for a newly connected Blinkenstar PCB on the existing flashing adapter, waits briefly for the connection to settle, flashes a selected distributable firmware image, then reports the result with colored console output and a short success or failure tone.

## Scope

- Detect PCB connection by polling the Atmel-ICE ISP path with `avrdude` until the ATtiny88 signature can be read.
- Treat a transition from absent to present as a new board insertion event.
- After detection, wait a configurable settle delay before flashing.
- Reuse the maintained firmware artifact flashing helpers in `firmware/dist/`.
- Expose the utility through `package.json` so it can be started with `npm`.
- Keep the tool local-first and dependency-light.
- Add host-side tests for command construction, state transitions, npm script registration, and tone generation boundaries.

Out of scope:

- Building firmware artifacts before flashing.
- Detecting PCB insertion by USB device enumeration.
- Replacing the maintained `firmware/dist/flash.sh` and `firmware/dist/flash.bat` helpers.
- Hardware-specific pass/fail validation beyond the programmer and `avrdude` result.

## Detection Strategy

The PCB itself does not enumerate as a USB device. The flashing adapter remains connected, while the target MCU appears or disappears electrically on the ISP connector. The watcher will therefore poll the programmer with a lightweight `avrdude` command that reads the ATtiny88 signature without writing fuses or flash.

Default probe settings should mirror the maintained flash helper:

- MCU: `attiny88`
- programmer: `atmelice_isp`
- port: `usb`
- `avrdude` binary: `avrdude`, overridable with `AVRDUDE_BIN`

The watcher maintains simple state:

1. `absent`
2. `present candidate`
3. `settling`
4. `flashing`
5. `cooldown / waiting for removal`

Only an absent-to-present transition starts a flash. After a flash attempt, the watcher waits for the target to disappear before arming itself for the next PCB. This prevents repeated flashing of the same board while it remains connected.

## Flashing Strategy

The watcher should call the existing dist helper rather than duplicating fuse and flash commands:

- Unix-like hosts: `firmware/dist/flash.sh`
- Windows hosts: `firmware/dist/flash.bat`

Defaults:

- environment: `release`
- locale: `en`

The script should support CLI flags and matching environment variables for the main bench settings:

- firmware environment
- locale
- probe interval
- settle delay
- `avrdude` binary
- programmer
- port
- dry-run mode
- no-audio mode

Dry-run mode should exercise detection and command reporting without invoking the flash helper. It is useful for testing the watcher loop on a bench machine before programming boards.

## Console Output

The CLI should print concise, timestamped status lines. It should use ANSI colors directly instead of adding a dependency:

- muted or cyan for waiting and detection
- yellow for settling and flashing
- green for success
- red for failure

Failures should include the failing command's exit code and stderr when available.

## Audio Feedback

The utility should reuse `scripts/lib/audio-output.mjs` for playback and generate short PCM buffers using the existing sine-wave generator.

Recommended cues:

- success: two short rising tones
- failure: two lower descending tones

Audio playback should be best-effort by default. If the speaker cannot be opened, the script should print a warning and continue running unless audio is explicitly required later.

## Files

- Add `scripts/auto-flash.mjs` as the npm-facing CLI entry point.
- Add `scripts/lib/auto-flash.mjs` for argument parsing, command construction, target state handling, colored formatting, and tone-buffer generation.
- Update `package.json` with an npm script such as `flash:auto`.
- Add `test/auto-flash.test.mjs`.
- Update docs only if the implementation introduces user-facing options that are not clear from the npm script.

## Testing

Use TDD for implementation. Tests should cover:

- `package.json` exposes the npm entry point.
- probe command construction uses the expected MCU, programmer, port, and binary defaults.
- flash helper command construction chooses `flash.sh` or `flash.bat` based on platform.
- watcher state starts a flash only on absent-to-present transitions.
- the same still-connected board is not flashed repeatedly.
- success and failure tone buffers are non-empty and within signed 16-bit PCM bounds.
- no-audio and dry-run options suppress the side effects they are supposed to suppress.

Default verification after implementation:

```bash
npm test
```

Bench verification:

```bash
npm run flash:auto
```

The bench command requires an attached programmer, a target PCB, `avrdude`, and the expected firmware artifact under `firmware/dist/<env>/firmware_<locale>.hex`.
