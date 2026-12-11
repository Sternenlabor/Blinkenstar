#!/usr/bin/env node
import { createRandom } from './lib/adc-channel.mjs'
import { parseOptions } from './lib/bench-io.mjs'
import { encodeFastEntries } from './lib/fast-transfer.mjs'
import { LIMIT_CASES, SWEEP_CASES, simulateTransfer } from './lib/transfer-simulation.mjs'
import { createTextLibrary } from './lib/transfer-verify.mjs'

const USAGE = `Usage: npm run transfer:simulate -- [options]

Sends a fast transfer through a model of the board's audio input into the firmware's decoder,
compiled for the host (needs a C++17 compiler). No hardware involved.

  --sweep                  run the predefined list of channel conditions instead of one; the conditions
                           beyond the design limits are listed for information and may fail
  --pages <n>              size of the library in data pages (default 40)
  --passes <n>             passes of the signal (default 1, so a single lost block shows)
  --amplitude <a>          level of the sender (default 0.8)
  --latency <samples>      ADC samples the main loop needs to take a finished block (default 0)
  --seed <n>               seed of the library and of the channel noise (default 3)

Channel, see scripts/lib/adc-channel.mjs
  --clock-error <e>        relative error of the board's oscillator, e.g. 0.05
  --gain <counts>          ADC counts per unit of digital amplitude (measured: about 405)
  --source-resistance <r>  output resistance of the audio source in ohms
  --noise <counts>         white noise at the ADC
  --display-noise <counts> noise in step with the display multiplexing
  --drop-every <n>         lose every n-th conversion
  --invert                 swap the polarity`

const OPTION_SCHEMA = {
    sweep: 'boolean',
    pages: 'number',
    passes: 'number',
    amplitude: 'number',
    latency: 'number',
    seed: 'number',
    'clock-error': 'number',
    gain: 'number',
    'source-resistance': 'number',
    noise: 'number',
    'display-noise': 'number',
    'drop-every': 'number',
    invert: 'boolean'
}

/**
 * Run the simulation the command line asks for and set the exit code.
 */
function main() {
    if (process.argv.includes('--help')) {
        console.log(USAGE)
        return
    }

    const { options } = parseOptions(process.argv.slice(2), OPTION_SCHEMA)
    const seed = options.seed ?? 3
    const entries = encodeFastEntries(createTextLibrary(options.pages ?? 40, createRandom(seed)))
    const channel = Object.fromEntries(
        [
            ['clockError', options['clock-error']],
            ['gain', options.gain],
            ['sourceResistance', options['source-resistance']],
            ['noise', options.noise],
            ['displayNoise', options['display-noise']],
            ['dropEvery', options['drop-every']],
            ['invert', options.invert]
        ].filter(([, value]) => value !== undefined)
    )
    const settings = { passes: options.passes ?? 1, latency: options.latency ?? 0, amplitude: options.amplitude }

    /**
     * Run one channel condition and print its result line.
     *
     * @param {object} sweepCase Channel options that differ from the defaults.
     * @returns {boolean} Whether the library arrived completely.
     */
    const run = (sweepCase) => {
        const result = simulateTransfer(entries, { channel: { seed, ...sweepCase }, ...settings })
        const { blocks, crcErrors, stored } = result.report
        console.log(
            `${JSON.stringify(sweepCase).padEnd(62)} ${result.ok ? 'OK  ' : 'FAIL'} sent ${result.blocks} blocks in ${result.seconds.toFixed(1)} s, received ${blocks}, CRC errors ${crcErrors}, pages stored ${stored}`
        )
        return result.ok
    }

    if (!options.sweep) {
        process.exitCode = run(channel) ? 0 : 1
        return
    }

    // Options from the command line apply to every case of the sweep.
    const failures = SWEEP_CASES.filter((sweepCase) => !run({ ...sweepCase, ...channel })).length
    console.log('\nAt and beyond the design limits (for information):')
    LIMIT_CASES.forEach((sweepCase) => run({ ...sweepCase, ...channel }))
    console.log(`\n${SWEEP_CASES.length - failures} of ${SWEEP_CASES.length} required conditions passed`)
    process.exitCode = failures === 0 ? 0 : 1
}

try {
    main()
} catch (error) {
    console.error(`Simulation failed: ${error.message}`)
    process.exitCode = 1
}
