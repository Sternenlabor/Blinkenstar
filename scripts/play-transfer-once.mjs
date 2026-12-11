#!/usr/bin/env node
import { playBufferOnce } from './lib/audio-output.mjs'
import { SAMPLE_RATE, createTransferSignalPcmBuffer, parseTransferMode } from './lib/transfer-signal.mjs'
import { createTransferTestPattern, randomToken } from './lib/transfer-tone.mjs'

const USAGE = `Usage: npm run transfer:test -- [--fast | --compatible]

Plays one transfer of a random test text through the default audio output, with the signal the web
editor plays: the fast signal for firmware 1.1 and later, then the slow one for older firmware.
The board shows the text when it has arrived; npm run library:read lists what it stored.

  --fast          play only the fast signal
  --compatible    play only the slow signal`

const MODE_DESCRIPTIONS = {
    auto: 'fast signal, then the slow one for older firmware',
    fast: 'fast signal only (firmware 1.1 and later)',
    compatible: 'slow signal only'
}

/**
 * Play one transfer of a random test text. Options: --fast or --compatible play only one of the two signals,
 * --help prints the usage text instead.
 *
 * @returns {Promise<void>} Resolves when playback has finished.
 */
async function main() {
    const argv = process.argv.slice(2)
    if (argv.includes('--help')) {
        console.log(USAGE)
        return
    }

    const mode = parseTransferMode(argv)
    const token = randomToken(6)
    const pattern = createTransferTestPattern({ token })
    const pcmBuffer = createTransferSignalPcmBuffer([pattern], { mode })
    const seconds = pcmBuffer.length / 2 / SAMPLE_RATE

    console.log(`Sending transfer test pattern once: "${pattern.text}"`)
    console.log(`Signal: ${MODE_DESCRIPTIONS[mode]}, ${seconds.toFixed(1)} s`)

    await playBufferOnce(pcmBuffer, { sampleRate: SAMPLE_RATE })
}

main().catch((error) => {
    console.error(`Transfer playback failed: ${error.message}`)
    process.exitCode = 1
})
