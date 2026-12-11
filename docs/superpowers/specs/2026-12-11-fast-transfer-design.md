# Fast Transfer Design

## Goal

Make the audio transfer from the web editor to the board faster and more robust, keep every board with older firmware working, and do not make the user choose a protocol.

The result is firmware 1.1 and editor 1.4.0. The byte-level reference of what was built is [Transfer Protocol](../../transfer-protocol.md); this note records the measurements and the reasons.

## Scope

- A second receive path in the `release` firmware, next to the existing one.
- The matching sender for the bench (`scripts/lib/`) and for the web editor.
- One combined signal that serves every firmware version.
- Bench tools that check the result on a real board, see [Transfer Bench](../../transfer-bench.md).

Out of scope:

- Hardware changes.
- The builds without storage (`release-liion`, `jp1debug`); they keep the original protocol.
- A back channel from the board to the editor. The board has no audio output.

## Starting Point

The original transfer (called version 2 in the editor) sends the library as a stream of bytes:

- Tone bursts of 1333 Hz and pauses alternate. A burst or pause of 1.5 ms is bit 0, one of 3 ms is bit 1.
- Two data bytes are followed by a parity byte, a Hamming(24,16) code. That leaves about 37 bytes per second; a full library of 7,936 bytes takes about three and a half minutes.
- The receiver adds up the change between consecutive ADC samples over eight samples (0.42 ms) and compares the sum with a fixed threshold. That needs a high signal level.
- The code corrects one wrong bit in 24, but there is no checksum. A bit that is lost or inserted shifts every byte behind it, and the bytes are written to the EEPROM as they arrive.
- A transfer that breaks off leaves the entries that had arrived until then.

The firmware filled the flash completely: `release` used 8190 of 8192 bytes and 374 of 512 bytes of RAM. `jp1debug`, `debugwire` and `diaglog` did not link.

## Measurements

All measurements were made on 2026-12-11 on one version 2 board on a 3.34 V supply, with a laptop headphone output at full volume as the audio source. The ADC was recorded on the board with the capture firmware in `firmware/bench/rxcapture/` (`npm run adc:capture`); the raw data is listed under [Material](#material).

Audio input, from the schematic: jack, 16 Ω in series, two antiparallel clamp diodes to ground, 10 µF coupling capacitor, then the ADC pin with its bias divider (8.2 kΩ from a port pin, 6.8 kΩ to ground) and 0.47 µF to ground. The ADC reference is the supply voltage.

| Quantity | Result |
| --- | --- |
| Idle level | 459 of 1023 counts |
| Idle noise | 3 counts peak to peak with the display off, 5 to 6 with any display pattern, all LEDs on included |
| Gain | linear, 405 counts amplitude per unit of digital amplitude: 3.8 counts at 0.01, 12.1 at 0.03, 40.9 at 0.1, 81 at 0.2, 121.5 at 0.3, 194.4 at 0.5; a repeat at the end of the work gave 41.1 at 0.1 and 122.2 at 0.3 |
| Limiting | the diodes limit a full-scale signal to 232 to 692 counts |
| Clock | a 1000 Hz tone measures as 990 Hz: the RC oscillator of this board runs 1 % fast |

The display noise was the main worry before measuring, because the ADC reference is the supply that also feeds the multiplexed LEDs. On this supply it is negligible. A board on coin cells has a softer supply; that case was not measured and is only covered by the display noise term of the simulation.

To find out how short an interval between two level changes may be, a random square wave built from intervals of one, two and four time units was played and the intervals were measured on the board the way a decoder would: a comparator at the middle of the signal's envelope with a hysteresis of one eighth of its swing.

| Unit at 48 kHz | ADC rate | One unit | Two units | Four units |
| --- | --- | --- | --- | --- |
| 10 samples (208 µs) | 38.5 kHz | 8 or 9 | 16 or 17 | 32 or 33 |
| 6 samples (125 µs) | 38.5 kHz | 4 or 5 | 9 or 10 | 19 or 20 |
| 5 samples (104 µs) | 38.5 kHz | 3 to 5 | 8 or 9 | 16 or 17 |
| 10 samples (208 µs) | 19.2 kHz | 4 or 5 | 8 or 9 | 16 or 17 |
| 8 samples (167 µs) | 19.2 kHz | 3 or 4 | 6 or 7 | 12 or 13 |
| 6 samples (125 µs) | 19.2 kHz | 2 or 3 | 4 or 5 | 9 or 10 |
| 5 samples (104 µs) | 19.2 kHz | 1 to 3 | 4 or 5 | 8 or 9 |
| 13 samples (271 µs), final | 19.2 kHz | 5 or 6 | 10 or 11 | 21 or 22 |

With the 10-sample unit at 38.5 kHz the picture stayed the same for amplitudes from 0.02 to 1.0 (28 to 488 counts peak to peak), with all LEDs on and with rounded edges: only a few intervals in several hundred were one sample short. The final unit gave the same histogram at amplitudes 0.8 and 0.06 and with all LEDs on.

Conclusion: the channel is clean. An interval is measured to within one ADC sample, whatever the level. What limits the speed is the sampling rate of the ADC, not the analog path.

## Design

### Signal

The fast signal is a two-level waveform in which only the time between two level changes carries information: a short interval is bit 0, one of twice the length is bit 1, one of four times the length starts a block.

- Polarity does not matter, so it makes no difference how a sound card or cable inverts the signal.
- The level does not matter either, as long as the comparator sees the changes. The comparator follows the envelope: every 256 samples (13 ms) it puts its two thresholds an eighth of the swing above and below the middle, with a minimum of two 8-bit steps to stay above the idle noise.
- Every interval ends with a level change, so the signal clocks itself and an oscillator error only has to be small compared to the ratio of two between the classes.
- A block starts with a length that occurs nowhere else. The receiver needs no preamble search and no bit synchronisation, and a damaged block cannot cost the next one.

### Time Unit And Sampling Rate

The firmware keeps the ADC rate of the original receiver, 19.23 kHz (8 MHz / 32 / 13), and feeds both demodulators with every sample.

The unit is 13 samples at 48 kHz, 5.2 ADC samples. It is the shortest length for which the classes stay apart under the worst case the design allows for:

| | Short | Long | Sync |
| --- | --- | --- | --- |
| Nominal length in ADC samples | 5.2 | 10.4 | 20.8 |
| With the oscillator 10 % off | 4.7 to 5.7 | 9.4 to 11.4 | 18.7 to 22.9 |
| As a count (rounded down or up) | 4 to 6 | 9 to 12 | 18 to 23 |
| Accepted by the decoder | 3 to 7 | 8 to 14 | 15 to 30 |

Every class has at least one sample of room on each side for a sample the interrupt serves late. With the 10-sample unit the counts for short and long would be 3 to 5 and 7 to 9, which leaves no room between them.

Sampling at 38.5 kHz with the 10-sample unit was implemented first; it would be about 30 % faster. It was dropped because of its cost: the time spent in the ADC interrupt would have risen from about 37 % of the CPU with the original firmware to about 68 %, which halves the speed of the main loop that the button timing counts on. At 19.23 kHz the interrupt takes about 40 %, practically what it took before.

The display interrupt delays the ADC interrupt. It used to call the display code through a function pointer, which made it save every register on each of its 3900 calls per second. It now is defined next to the display code and inlines it.

### Blocks Instead Of A Byte Stream

The editor does not send entries but the EEPROM image of the library, one 32-byte page per block, each with its page number, a session id and a CRC-16.

- A block stands for itself. Blocks may be lost, repeated or arrive in any order; nothing depends on having received everything before.
- A block with a wrong checksum is dropped. Nothing that was damaged on the way is ever written.
- The sender plays all blocks twice. The receiver notes in a bitmap of 32 bytes which pages it has, writes each page once and takes missing ones from the second pass. On the bench no block was lost at the normal level, so two passes are a reserve, not a necessity; more passes would only lengthen the signal.
- The page with the entry count (page 0) is the commit record: the firmware clears the count when the first block of a transfer arrives and accepts page 0 only when all other pages are stored. An interrupted transfer leaves an empty library, never a mix. The editor sends page 0 last.
- The session id tells the second pass of a transfer from a new transfer. Blocks of the transfer that was completed last are ignored, so the second pass does not start the transfer again.

The cost in the firmware is a 38-byte block buffer, the 32-byte bitmap and a page write in `Storage`. The 32-byte buffer for the page data is shared with the original receiver.

With random data a block takes 128 ms, which is 250 bytes per second net of all overhead, 6.8 times the original protocol.

### One Signal For Every Firmware

The first plan was a switch in the editor: fast by default, the original protocol selectable for older boards. It was replaced by a signal that needs no decision, because a user cannot be expected to know the firmware version of a board, and a wrong choice looks like a broken board.

The editor plays the fast signal, one second of silence and then the original signals as before. This works because of three properties, each checked on the board:

- Firmware 1.0 is not disturbed by the fast signal. It received the original signal correctly after 11 s and after 61 s of fast signal in front of it.
- Firmware 1.1 skips the copy. After a completed fast transfer it drops the bytes of the original demodulator until the input has been quiet for 3 s.
- Firmware 1.1 falls back. While a fast transfer runs, the original demodulator is only muted for 0.4 s after each valid block. If the fast signal ends without its commit block, the mute runs out during the silence and the original signal is received normally.

The price is a longer playback. The editor's dialog therefore shows the progress of the fast part on its own, and during the rest it says that a board which already shows the new content is done and offers a button that ends the playback.

### Flash And RAM

The firmware had two bytes of flash left, so room was made first:

- The signal statistics for the bring-up logs (`ActivitySlicer` and the counters around it) were compiled into every build and made the ADC interrupt 820 bytes long. They are now only part of the builds that print them (`MODEM_DIAGNOSTICS`).
- The display interrupt lost its function pointer (see above).
- The ring buffer of the original demodulator went from 64 to 16 bytes. The main loop empties it every pass and a byte takes at least 12 ms to arrive.

| Environment | Before | After |
| --- | --- | --- |
| `release` | 8190 bytes flash, 374 bytes RAM | 8108 bytes flash, 366 bytes RAM, with the fast receiver |
| `release-liion` | 7676 bytes flash, 262 bytes RAM | 6552 bytes flash, 162 bytes RAM |
| `jp1debug` | did not link, 694 bytes too large | 7976 bytes flash, 248 bytes RAM |
| `hwdiag` | 2568 bytes flash | 2450 bytes flash |
| `diaglog` | did not link, 468 bytes too large | does not link, 372 bytes too large |
| `debugwire` | did not link | does not link |

## Alternatives Considered

- Biphase mark coding at 2400 bit/s with a preamble. Similar speed, but it needs a preamble search and bit synchronisation; the interval code with its own sync length needs neither.
- Sampling at 38.5 kHz, see above.
- Keeping the byte stream and adding a checksum. That detects errors but does not repair them, and one slipped bit still loses the rest of the transfer.
- A protocol switch in the editor, see above.
- Blanking the display while receiving, to keep its supply noise away from the ADC. The measured noise does not justify it.

## Verification

Host tests (`npm test`): the sender's blocks against a reference vector shared with the editor, the firmware's decoder and session code compiled for the host, and complete transfers through a model of the audio input for 26 conditions that each have to succeed in a single pass: oscillator error up to ±10 %, levels from 6 % to three times the measured gain, source resistance up to 220 Ω, inverted polarity, noise, display noise and lost conversions. `npm run transfer:simulate -- --sweep` prints them, together with the conditions beyond the limits: the simulation gives up at 4 % of the measured gain and at 470 Ω source resistance.

On the board, with `npm run transfer:verify` reading the EEPROM back through the programmer:

| Case | Result |
| --- | --- |
| Complete signal to firmware 1.1 | stored by the fast protocol |
| Original signal only to firmware 1.1 | stored by the original protocol |
| Fast signal without its commit block | library empty, transmission error text on the display |
| The same, followed by the original signal | stored by the original protocol |
| Complete signal to firmware 1.0 | stored by the original protocol |
| 10 s of fast signal with a different library, then the original signal, to firmware 1.0 | only the library of the original signal is stored |
| Empty library, fast signal | board empty, boot text shown |
| Two transfers without a reset in between | the second library is stored |
| Full library of 248 data pages, fast signal | all pages stored |
| Signal produced by the editor's code, to firmware 1.1 and 1.0 | stored, by the fast and by the original protocol |
| Transfer from the editor in a browser, to firmware 1.1 and 1.0 | stored, by the fast and by the original protocol |
| The same, ended with the dialog's button during the part for older firmware | stored by the fast protocol |

Level, with the same tool (three entries in six pages; the level is relative to digital full scale):

| Signal | Arrives | Does not arrive |
| --- | --- | --- |
| Fast, normally played at 0.8 | 0.2, 0.1, 0.06, 0.05; 0.04 in two of three runs | 0.03, 0.02 |
| Original, normally played at 1.0 | 1.0, 0.5, 0.3, 0.25 | 0.2, 0.1 |

The fast signal works at a fifth of the level the original one needs and is played with a reserve of a factor of 16 instead of 4. The failed run at 0.04 left an empty library, as designed: one page was missing after both passes.

## Limits And Open Points

- One board, one audio source. Phones and tablets as senders were not tested with the fast signal; if their output distorts it too much, the original signal that follows still delivers the library.
- Supply noise on coin cells is modelled, not measured.
- `jp1debug` links again but was not run on a board.
- Resolved on 2026-12-11: the schematic and the layout disagreed about two net names at the microcontroller. The layout, the firmware and the built boards have the audio input on PA0 (ADC6, pin 19) and matrix column 8 on PD7 (pin 11); the schematic had carried the two labels the other way round since 2026-05-24. The labels are swapped back. The netlist of the schematic differs from the previous one in these two pins only, the electrical rules check reports the same as before, and KiCad's comparison of schematic and layout no longer lists the two pads. `test/hardware-audio-jack-routing.test.mjs` had pinned the swapped labels by their coordinates; it now finds the labels through the pins of the symbol and compares them with the pads of the layout. The schematic PDF was exported again. Nothing changes on the board, so Gerber files, production data and BOM stay as they are.

## Material

Images, all taken on 2026-12-11 with a phone camera above the board eight frames per row, a few tenths of a second apart:

- [Firmware 1.1 during the part for older firmware](./2026-12-11-fast-transfer-design/images/firmware-1.1-new-content-during-old-signal.jpg): the board already shows the transferred animation, a cross, and ignores the rest of the playback.
- [Firmware 1.0 at the end of the same playback](./2026-12-11-fast-transfer-design/images/firmware-1.0-content-switch-after-old-signal.jpg): the previous content, the receive animation, then the newly transferred animation, a frame.
- [Interrupted fast transfer](./2026-12-11-fast-transfer-design/images/interrupted-fast-transfer-error-text.jpg): the transmission error text scrolls after a fast signal without its commit block.
- [Example output of the camera helper](./2026-12-11-fast-transfer-design/images/matrix-shots-example.jpg): a scrolling test text.

Measurements, in [`2026-12-11-fast-transfer-design/measurements/`](./2026-12-11-fast-transfer-design/measurements/):

| File | Content | Made with |
| --- | --- | --- |
| `adc-idle.json` | idle level and noise for six display patterns, with the samples | `npm run adc:capture -- idle` |
| `adc-tone.json` | amplitude of a 1 kHz tone at 0.1 and 0.3 | `npm run adc:capture -- tone --amplitudes 0.1,0.3` |
| `adc-signal-fast.json` | the start of a fast transfer as the ADC sees it | `npm run adc:capture -- signal --transfer fast` |
| `adc-intervals-u13-*.json` | interval histograms of the final time unit at 0.8 and 0.06 and with all LEDs on, with the samples | `npm run adc:capture -- intervals --unit 13 --amplitude <a> --pattern <n>` |
| `design-interval-histograms.json` | interval histograms of the candidates in the table above | an earlier version of the same measurement |
| `level-series.txt` | the runs behind the level table | `npm run transfer:verify` with `--fast-amplitude` and `--compatible-level` |
