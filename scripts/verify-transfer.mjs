#!/usr/bin/env node
import { playSamples, sleep } from './lib/bench-io.mjs'
import { createEditorTransfer, loadEditor } from './lib/editor-signal.mjs'
import { flashFirmware, readBoardState } from './lib/eeprom-check.mjs'
import { captureContactSheet } from './lib/matrix-shots.mjs'
import { parseVerifyArgs, verifyTransfer } from './lib/transfer-verify.mjs'

const USAGE = `Usage: npm run transfer:verify -- [options]

Plays a transfer of a random test library to the board and checks through the ISP programmer that
the EEPROM holds it. Needs the audio cable, the programmer, avrdude and two builds:
"pio run -e release" in firmware/ and "pio run" in firmware/bench/eecheck/.
The board's firmware is replaced by --firmware; its stored library is overwritten.

Signal
  --fast | --compatible    play only the fast or only the old signal (default: both, like the web editor)
  --pages <n>              size of the test library in data pages (default 6, 0 = empty, 248 = full)
  --fast-pages <n>         give the fast signal its own library of this size
  --passes <n>             passes of the fast signal (default 2)
  --fast-amplitude <a>     level of the fast signal, above 0 up to 1 (default 0.8)
  --compatible-level <s>   scale of the old signal, above 0 up to 1 (default 1)
  --drop-commit            leave out the commit block of the fast signal (an interrupted transfer)
  --editor <dir>           take the signal from a checkout of the web editor instead
  --transfers <n>          play this many transfers back to back without a reset, check the last one
  --wav <file>             also save the last played signal as a WAV file

Check
  --firmware <hex>         firmware to test (default firmware/.pio/build/release/firmware.hex)
  --helper <hex>           read-back helper (default firmware/bench/eecheck/.pio/build/eecheck/firmware.hex)
  --expect <protocol>      require fast, compatible or empty instead of the default expectation
  --runs <n>               repeat the whole check
  --shots <name>           camera contact sheet after the transfer, see npm run matrix:shots
  --keep-helper            leave the helper firmware on the board instead of restoring --firmware

Programmer settings come from AVRDUDE_BIN, PROGRAMMER, PORT and MCU like in firmware/dist/flash.sh.`

/**
 * Run the verification the command line asks for and set the exit code.
 *
 * @returns {Promise<void>} Resolves when all runs are done.
 */
async function main() {
    if (process.argv.includes('--help')) {
        console.log(USAGE)
        return
    }

    const options = parseVerifyArgs(process.argv.slice(2))
    const programmer = { avrdudeBin: options.avrdudeBin, mcu: options.mcu, programmer: options.programmer, port: options.port }
    const editor = options.editorDir ? loadEditor(options.editorDir) : null
    const board = {
        // Writing the fuses as well undoes the self-programming fuse the ADC capture firmware needs.
        flash: (hexPath) => flashFirmware(hexPath, { writeFuses: true, ...programmer }),
        play: (samples) => playSamples(samples, { wavFile: options.wavFile }),
        readBoardState: (pages, indexLength) => readBoardState(pages, { helperHex: options.helperHex, indexLength, ...programmer }),
        sleep,
        log: (message) => console.log(message),
        takeShots: (name) => captureContactSheet({ name }),
        ...(editor ? { createTransfer: (transferOptions) => createEditorTransfer(editor, transferOptions) } : {})
    }

    let passed = 0
    for (let run = 0; run < options.runs; run += 1) {
        // The firmware is restored once, after the last run; every run starts by flashing it anyway.
        const result = await verifyTransfer({ ...options, restore: options.restore && run === options.runs - 1 }, board)
        console.log(`${result.ok ? 'PASS' : 'FAIL'}: ${result.message}`)
        passed += result.ok ? 1 : 0
    }

    if (options.runs > 1) {
        console.log(`${passed} of ${options.runs} runs passed`)
    }
    process.exitCode = passed === options.runs ? 0 : 1
}

main().catch((error) => {
    console.error(`Transfer verification failed: ${error.message}`)
    process.exitCode = 1
})
