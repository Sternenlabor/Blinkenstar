# Board Usage

## Normal Power-Up

On normal power-up, the `release` firmware does one of two things:

- if storage is empty, it scrolls the built-in `Storage is empty` message, which starts with the firmware version, for example `v1.3`
- if storage contains saved content, it restores the first stored text or animation

## During Transfer

Connect the audio cable, set the volume of the sending device to maximum and start the transfer in the web editor.
The editor plays one signal for every firmware version: a fast part that firmware 1.1 and later understands, followed by the original signal for older firmware.

With firmware 1.1 and later:

- the board switches to the flashing receive animation as soon as the first block of the fast part arrives
- when the last block has arrived, the new content is stored and shown; a full library takes about half a minute
- the rest of the playback is ignored, so the cable can be unplugged or the editor's `Done` button pressed once the board shows the new content
- if the fast part is damaged but the playback continues, the original signal that follows delivers the same content
- if the playback stops before the transfer is complete, the board shows the transmission error message after about four seconds and has no stored content until the next complete transfer

With older firmware the board does not react to the fast part and receives the original signal as before. The rest of this section describes that case.

When a valid transfer starts:

- the board switches to the flashing receive animation used by the original upstream firmware
- transfer activity is still tracked internally through the receiver path
- when all payload bytes arrive, the new content is saved to EEPROM
- when the trailing frame markers arrive, the saved content is reloaded and shown

If a frame does not complete:

- after about four seconds without more framed data, the receiver abandons the active transfer
- the matrix shows the built-in transmission error message
- payloads that finished before the trailing markers were lost remain saved and restore on boot or browse

## Browsing Stored Content

With stored content present:

- press and release the left button to move forward through stored patterns
- press and release the right button to move backward through stored patterns
- browsing wraps around at the ends
- animations with a finite repeat count now pause and auto-advance after their encoded repeat limit is reached

The browse action happens on release, which avoids fighting the dual-button shutdown gesture.

## Shutdown And Wake

- hold both buttons to start the shutdown animation
- after shutdown, the matrix turns off and the MCU enters deep sleep
- hold both buttons again to wake the board; a single button does not wake it
- on wake, the display state is restored instead of returning to a blank frame

A board that is switched off does not listen for transfers. Since firmware 1.2 it also switches the audio input and its ADC off for that time, which takes the supply current of the MCU from about half a milliampere down to about a microampere; see [Power Consumption](./power.md).

## Factory Reset

To erase stored content:

1. disconnect power
2. hold both buttons
3. reconnect power while still holding both buttons
4. keep holding briefly so the startup debounce window can confirm the chord

This clears the EEPROM metadata and the board then boots as empty again.

## Hardware Diagnostic Image

With `hwdiag` flashed:

- idle leaves the display alone so boot-message behavior can be inspected
- left button lights the left outer column
- right button lights the right outer column
- both buttons light both outer columns and the two center pixels

Use this image when you need to separate display/button wiring issues from the normal modem and storage runtime.
