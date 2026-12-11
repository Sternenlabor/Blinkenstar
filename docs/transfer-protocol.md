# Transfer Protocol

This page describes how texts and animations travel from the web editor to the board through the audio cable.
It is the reference for both sides: the firmware in this repository and the editor in
[Sternenlabor/Blinkenstar-Webedit](https://github.com/Sternenlabor/Blinkenstar-Webedit).

The board has no way to answer, so the sender cannot ask which firmware it is talking to.
Since firmware 1.1 and editor 1.4.0 the editor therefore always plays one combined signal that every firmware version understands:

| Part | Length | Understood by |
| --- | --- | --- |
| Fast signal, two passes | about 0.26 s per used EEPROM page, plus 0.5 s | firmware 1.1 and later |
| Silence | 1 s | |
| Old signal, version 2 | about 0.9 s per 32 bytes, plus 2 s | firmware built for the version 2 modem, including 1.0 and 1.1 |
| Old signal, version 1 | about 0.04 s per 32 bytes | the first Blinkenrocket firmware |

- Firmware 1.1 stores the fast signal, shows the new content and ignores everything that follows.
- Older firmware does not react to the fast signal and receives the old signal as before.
- If the fast signal is damaged beyond repair, firmware 1.1 falls back to the old signal as well.

Nobody has to choose a protocol. The editor's transfer dialog only tells the user that a board which already shows the new content is done, and offers a `Done` button that stops the rest of the playback.

A full library (248 data pages, 7,936 bytes) reaches firmware 1.1 in about half a minute; the second pass of the fast signal takes the same time again.
The old signal needs more than three minutes for it.
For the bench's test library of 248 pages of text the numbers are 30 s for the first pass, 60 s for the whole fast signal and 192 s for the old signals.

## What Is Transferred

Both protocols end with the same bytes on the external EEPROM (M24C64, 256 pages of 32 bytes):

- Pages 0 to 7 are the index. Byte 0 is the number of entries. Byte `1 + i` is the page where entry `i` starts, counted from page 8.
- Pages 8 to 255 hold the entries. Every entry starts on a page of its own.
- An entry is two header bytes, two metadata bytes and the payload:
  - header: type in the upper four bits of the first byte (`1` text, `2` animation), payload length in the remaining twelve bits
  - metadata of a text: `speed << 4 | delay * 2`, then `direction << 4 | repeat`
  - metadata of an animation: `speed`, then `delay << 4 | repeat`
  - payload: one byte per character of a text, or eight column bytes per animation frame

A text byte is the position of the character's glyph in the font: 32 to 126 are ASCII, the other bytes up to 135 are the special characters firmware 1.3 added, see [Character Set](./character-set.md).
The two parts of the combined signal spell such a text differently. The fast signal carries the bytes of the font (`Grüße` is 5 bytes). The old signals carry an ASCII spelling (`Gruesse`, 7 bytes), because the firmware that depends on them has glyphs for ASCII only. A sender has to check the size of the library for both spellings.

The two protocols differ in one detail that does not matter to the firmware but lets the bench tell them apart:
the fast protocol writes whole pages padded with zeros, the old receiver writes its 32-byte buffer as it is, so the unused end of an entry's last page repeats bytes of the page before.

## Fast Protocol

### Signal

The fast signal is a two-level waveform at 48 kHz with a peak level of 0.8 of full scale.
Only the time between two level changes carries information, so the receiver does not depend on polarity and, within wide limits, not on the level:

| Interval | Samples at 48 kHz | Duration | Meaning | ADC samples at the receiver |
| --- | --- | --- | --- | --- |
| short | 13 | 271 µs | bit 0, also filler | 3 to 7 |
| long | 26 | 542 µs | bit 1 | 8 to 14 |
| sync | 52 | 1083 µs | start of a block | 15 to 30 |

The firmware measures the intervals with the ADC interrupt at 19.23 kHz (8 MHz / 32 / 13), where the nominal lengths are 5.2, 10.4 and 20.8 samples.
The class limits leave room for an RC oscillator that is 10 % off and for a sample the interrupt served late.
Anything shorter than three samples aborts the block that is being received, anything longer than 30 samples is a pause.

The signal is built from intervals only:

1. 1846 short intervals (0.5 s) so the audio output and the receiver's comparator can settle
2. for every pass, for every block: 12 short intervals, one sync interval, then the 304 bits of the block, least significant bit of each byte first
3. 24 short intervals so the last bit is closed by a level change

All blocks are played twice (two passes). A block that was lost in the first pass is taken from the second one.

### Block

A block carries exactly one EEPROM page:

| Byte | Content |
| --- | --- |
| 0 | EEPROM page the data belongs to |
| 1 | number of pages of this transfer besides page 0 |
| 2, 3 | session id, low byte first; random per transfer, never 0, the same in both passes |
| 4 to 35 | the 32 bytes of the page |
| 36, 37 | CRC-16/CCITT-FALSE over bytes 0 to 35 (polynomial `0x1021`, start value `0xFFFF`), high byte first |

The sender transfers the image of the library page by page: all used data pages and index pages except page 0 in ascending order, then page 0.
Pages the library does not use are not sent.

Reference vector shared by the tests of both repositories (one text entry `10 08 e0 00 "TEST ABC"`, session id `0x1234`):

```text
080134121008e0005445535420414243000000000000000000000000000000000000000005ad
0001341201000000000000000000000000000000000000000000000000000000000000004d4a
```

### Session

The receiver keeps one transfer in mind, identified by the session id and the page count:

- The first block of a new session clears the entry count on the EEPROM. From then on the board holds no library until the transfer is complete.
- Every other page is written once; a block that repeats a stored page is ignored.
- Page 0 is the commit record. It is only written when all other pages of the session are stored, and writing it completes the transfer. The board then shows the first entry.
- Blocks of the session that was completed last are ignored, which is what happens in the second pass after a clean first one.
- If no valid block arrives for about four seconds while a session is open, the receiver gives up, shows the transmission error text and leaves the library empty.

A transfer that breaks off therefore never leaves a mix of old and new entries behind.

### Living Together With The Old Protocol

Firmware 1.1 runs both demodulators on every ADC sample. The receiver decides which one is in charge:

- After every valid fast block the bytes of the old demodulator are dropped for 0.4 s (`BLOCK_HOLD_MS`). The fast signal makes the old demodulator produce random bytes, which must not reach its parser.
- After a completed fast transfer they are dropped for 3 s (`SLOW_HOLD_MS`), and every further byte extends that time. This is how the copy of the same library in the old signal is skipped.
- If the fast signal ends without the commit block, the hold runs out during the 1 s of silence and the old signal is received normally. Its start marker ends the open fast session.

The silence between the two signals must stay longer than `BLOCK_HOLD_MS` and shorter than `SLOW_HOLD_MS`. The tests of this repository check both limits against the constants in `Receiver.h`, the editor's tests check the lower one.

## Old Protocols

The two older signals are unchanged. They carry the library as a stream of frames instead of an EEPROM image:

- Version 2 is an on-off keyed 1333 Hz tone protected by a Hamming(24,16) code, with the framing `A5 A5 A5 5A`, then `0F F0`, header, metadata and payload for every entry, then `84 84 84`. It transports about 37 bytes per second.
- Version 1 is a rectangular signal with the markers `99 99`, `A9 A9` and `84 84` for firmware that predates version 2.

The encoders are the reference for their details: `scripts/lib/transfer-tone.mjs` here, `src/Services/modem.ts` and `src/Services/modemLegacy.ts` in the editor.
The old signals need a high output level. On the reference board, with a laptop headphone output at full volume, they arrived when played at 25 % of full scale and failed at 20 %.
The fast signal is played at 80 % of full scale and still arrived at 5 %; 4 % worked in two of three attempts.

## Where It Lives

| Part | Firmware repository | Editor repository |
| --- | --- | --- |
| Interval decoder | `firmware/lib/Modem/FastDecoder.h` | |
| Session and commit logic | `firmware/lib/Modem/FastSession.h` | |
| Choice between the protocols | `firmware/lib/Modem/Receiver.cpp` | |
| Page write | `Storage::writePage()` in `firmware/lib/Storage/` | |
| Sender | `scripts/lib/fast-transfer.mjs` | `src/Services/modemFast.ts` |
| Combined signal | `scripts/lib/transfer-signal.mjs` | `src/Services/transferSignal.ts` |
| Host tests | `test/fast-transfer*.test.mjs`, `firmware/test/FastTransferHost.cpp` | `modemFast.test.js` |

The fast receiver is part of the normal interrupt-driven build with storage (`release`).
Builds without storage or with a polling receiver (`release-liion`, `jp1debug`) only understand the old signal.

The measurements and decisions behind these numbers are recorded in
[the design note](./superpowers/specs/2026-12-11-fast-transfer-design.md); the tools to check a board are described in [Transfer Bench](./transfer-bench.md).
