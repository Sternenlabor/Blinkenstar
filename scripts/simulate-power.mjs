#!/usr/bin/env node
import path from 'node:path'

import { parseOptions, resolveRepoRoot } from './lib/bench-io.mjs'
import { DEFAULT_TOLERANCE_MS, SCENARIOS, TYPICAL_CURRENT_MA, runPowerSimulation } from './lib/power-simulation.mjs'

const USAGE = `Usage: npm run power:simulate -- [options]

Runs a firmware image in a model of the board (MCU, LED matrix, buttons, audio input, EEPROM) and
reports how long the CPU is awake and which consumers are switched on. No hardware involved.

  --firmware <hex>         image to run (default firmware/.pio/build/release/firmware.hex)
  --against <hex>          run this image through the same scenarios as well and compare what the board
                           does: the pictures on the matrix and the EEPROM writes have to be the same.
                           It runs with the version number of the image under test in its built-in
                           text, so that an empty board scrolls the same text with both
  --scenario <name>        one of the scenarios below (default: all of them)
  --seconds <s>            length of the measured stretch of the scenario
  --pages <n>              size of the stored or transferred library in data pages (default 6)
  --fast | --compatible    signal of the transfer scenario (default: both, like the web editor)
  --seed <n>               seed of the library and of the channel noise (default 3)
  --tolerance <ms>         time shift between the two images that still counts as the same
                           behaviour (default ${DEFAULT_TOLERANCE_MS})
  --json                   print the figures as JSON instead of tables

Scenarios
${Object.entries(SCENARIOS)
    .map(([name, { description }]) => `  ${name.padEnd(10)} ${description}`)
    .join('\n')}

The current is an estimate from typical datasheet values at 3.3 V (CPU awake ${TYPICAL_CURRENT_MA.active} mA, idle ${TYPICAL_CURRENT_MA.idle} mA,
ADC ${TYPICAL_CURRENT_MA.adc} mA, comparator ${TYPICAL_CURRENT_MA.comparator} mA, bias divider ${TYPICAL_CURRENT_MA.bias} mA). It leaves out the LEDs; "LEDs lit" is the
average number of LEDs that are on at a time.`

const OPTION_SCHEMA = {
    firmware: 'string',
    against: 'string',
    scenario: 'string',
    seconds: 'number',
    pages: 'number',
    fast: 'boolean',
    compatible: 'boolean',
    seed: 'number',
    tolerance: 'number',
    json: 'boolean'
}

/**
 * Keep the figures of a result and leave out the long lists of pictures and EEPROM writes.
 *
 * @param {object|null} result Result of a scenario, see runScenario().
 * @returns {object|null} Stretches, checks and counts.
 */
function summarize(result) {
    if (!result) {
        return null
    }
    const { frames, writes, ...figures } = result
    return { ...figures, pictures: frames.length, eepromWrites: writes.length }
}

/**
 * Run the simulation the command line asks for and set the exit code.
 */
function main() {
    if (process.argv.includes('--help')) {
        console.log(USAGE)
        return
    }

    const { options, positional } = parseOptions(process.argv.slice(2), OPTION_SCHEMA)
    if (positional.length > 0) {
        throw new RangeError(`unexpected argument ${positional[0]}`)
    }
    if (options.fast && options.compatible) {
        throw new RangeError('use either --fast or --compatible, or neither to play both signals')
    }

    const firmwareHex = path.resolve(
        options.firmware ?? path.join(resolveRepoRoot(), 'firmware', '.pio', 'build', 'release', 'firmware.hex')
    )
    const againstHex = options.against ? path.resolve(options.against) : null
    const { ok, versions, runs, lines } = runPowerSimulation({
        firmwareHex,
        againstHex,
        scenarios: options.scenario ? [options.scenario] : Object.keys(SCENARIOS),
        options: {
            pages: options.pages,
            seed: options.seed,
            seconds: options.seconds,
            mode: options.fast ? 'fast' : options.compatible ? 'compatible' : undefined
        },
        toleranceMs: options.tolerance ?? DEFAULT_TOLERANCE_MS
    })

    if (options.json) {
        const scenarios = runs.map(({ scenario, result, reference, comparison }) => ({
            scenario,
            result: summarize(result),
            reference: summarize(reference),
            comparison
        }))
        console.log(JSON.stringify({ firmware: firmwareHex, against: againstHex, versions, ok, scenarios }, null, 2))
    } else {
        console.log(lines.join('\n'))
        console.log(ok ? 'All scenarios passed.' : 'At least one scenario failed or differs.')
    }
    process.exitCode = ok ? 0 : 1
}

try {
    main()
} catch (error) {
    console.error(`Simulation failed: ${error.message}`)
    process.exitCode = 1
}
