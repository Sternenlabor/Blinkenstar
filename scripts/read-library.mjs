#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'

import { parseOptions, resolveRepoRoot } from './lib/bench-io.mjs'
import { flashFirmware, programmerOptionsFromEnv, restoreFirmware } from './lib/eeprom-check.mjs'
import { describeEntry, identifyProtocol, readLibrary } from './lib/library-read.mjs'

const USAGE = `Usage: npm run library:read -- [options]

Lists the texts and animations a board has stored, read through the ISP programmer. Use it to see
what a transfer left behind when the bench did not play it itself, for example one from the web
editor in a browser. Needs the programmer, avrdude and two builds: "pio run -e release" in firmware/
and "pio run" in firmware/bench/eecheck/. The board's firmware is replaced by --restore afterwards.

  --full             read every entry completely instead of its first 28 payload bytes (slow) and
                     say which protocol stored the library
  --restore <hex>    firmware to flash afterwards (default firmware/.pio/build/release/firmware.hex)
  --helper <hex>     read-back helper (default firmware/bench/eecheck/.pio/build/eecheck/firmware.hex)
  --keep-helper      leave the helper firmware on the board

Programmer settings come from AVRDUDE_BIN, PROGRAMMER, PORT and MCU like in firmware/dist/flash.sh.`

const PROTOCOL_NAMES = {
    fast: 'the fast protocol',
    compatible: 'the old protocol',
    both: 'either protocol (every entry ends on a page boundary, so the result is identical)',
    null: 'unknown (the pages match neither a fast transfer nor one with the old protocol after a reset)'
}

/**
 * Print the library of the connected board.
 *
 * @returns {Promise<void>} Resolves when the listing is printed and the firmware is restored.
 */
async function main() {
    if (process.argv.includes('--help')) {
        console.log(USAGE)
        return
    }

    const repoRoot = resolveRepoRoot()
    const { options } = parseOptions(process.argv.slice(2), {
        full: 'boolean',
        restore: 'string',
        helper: 'string',
        'keep-helper': 'boolean'
    })
    const programmer = programmerOptionsFromEnv()
    const helperHex = path.resolve(
        options.helper ?? path.join(repoRoot, 'firmware', 'bench', 'eecheck', '.pio', 'build', 'eecheck', 'firmware.hex')
    )
    const restoreHex = path.resolve(options.restore ?? path.join(repoRoot, 'firmware', '.pio', 'build', 'release', 'firmware.hex'))

    for (const [name, file, needed] of [
        ['helper firmware', helperHex, true],
        ['firmware to restore', restoreHex, !options['keep-helper']]
    ]) {
        if (needed && !fs.existsSync(file)) {
            throw new Error(
                `Missing ${name} ${file}. Build it first: "pio run -e release" in firmware/ and "pio run" in firmware/bench/eecheck/.`
            )
        }
    }

    try {
        const library = await readLibrary({ helperHex, full: Boolean(options.full), ...programmer })

        if (!library.valid) {
            console.log(
                `The index holds no valid entry count (0x${library.count.toString(16)}); the EEPROM looks erased or was never written.`
            )
        } else {
            console.log(`Library on the board: ${library.count} ${library.count === 1 ? 'entry' : 'entries'}`)
            library.entries.forEach(({ startPage, entry }, index) => console.log(describeEntry(index + 1, startPage, entry)))

            if (options.full && library.count > 0) {
                const storedBy = await identifyProtocol(library, { helperHex, ...programmer })
                console.log(`Stored by: ${PROTOCOL_NAMES[storedBy]}`)
            }
        }
    } finally {
        if (!options['keep-helper']) {
            console.log(`Restoring ${path.basename(restoreHex)}`)
            await restoreFirmware(restoreHex, (hexPath) => flashFirmware(hexPath, { writeFuses: true, ...programmer }))
        }
    }
}

main().catch((error) => {
    console.error(`Reading the library failed: ${error.message}`)
    process.exitCode = 1
})
