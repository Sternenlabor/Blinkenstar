#!/usr/bin/env node
import { playBufferOnce } from './lib/audio-output.mjs'
import { SAMPLE_RATE, createTransferSignalPcmBuffer, parseTransferMode } from './lib/transfer-signal.mjs'
import { loadFont, toFallbackText, toFontCharacters } from './lib/charset.mjs'
import { createTransferTestPattern, randomToken } from './lib/transfer-tone.mjs'

const USAGE = `Usage: npm run transfer:test -- [--fast | --compatible] [--text <text>]

Plays one transfer of a random test text through the default audio output, with the signal the web
editor plays: the fast signal for firmware 1.1 and later, then the slow one for older firmware.
The board shows the text when it has arrived; npm run library:read lists what it stored.

  --fast          play only the fast signal
  --compatible    play only the slow signal
  --text <text>   send this text instead of the random one, for example "Grüße ♥". Firmware 1.3
                  shows special characters; the slow signal carries their ASCII spelling for
                  older firmware. npm run font:preview draws a text without a board.`

const MODE_DESCRIPTIONS = {
    auto: 'fast signal, then the slow one for older firmware',
    fast: 'fast signal only (firmware 1.1 and later)',
    compatible: 'slow signal only'
}

/**
 * Take `--text <text>` out of the command line.
 *
 * @param {string[]} argv Arguments after the script name.
 * @returns {{text: string | null, rest: string[]}} The text, if one was given, and the other arguments.
 */
function takeTextOption(argv) {
    const index = argv.indexOf('--text')
    if (index === -1) {
        return { text: null, rest: argv }
    }
    if (index + 1 >= argv.length) {
        throw new RangeError('--text needs a text')
    }
    return { text: argv[index + 1], rest: [...argv.slice(0, index), ...argv.slice(index + 2)] }
}

/**
 * Play one transfer of a test text. Options: --fast or --compatible play only one of the two signals,
 * --text sends a given text instead of the random one, --help prints the usage text instead.
 *
 * @returns {Promise<void>} Resolves when playback has finished.
 */
async function main() {
    const argv = process.argv.slice(2)
    if (argv.includes('--help')) {
        console.log(USAGE)
        return
    }

    const { text, rest } = takeTextOption(argv)
    const mode = parseTransferMode(rest)
    const pattern = createTransferTestPattern({ token: randomToken(6) })
    const font = loadFont()
    if (text !== null) {
        // Only characters of the font can be sent; say so instead of sending something else silently.
        pattern.text = toFontCharacters(text, font)
        if (pattern.text === '') {
            throw new Error('the font has none of the characters of this text')
        }
        if (pattern.text !== text.normalize('NFC')) {
            console.log(`The font lacks some characters of "${text}".`)
        }
    }
    const pcmBuffer = createTransferSignalPcmBuffer([pattern], { mode })
    const seconds = pcmBuffer.length / 2 / SAMPLE_RATE

    console.log(`Sending transfer test pattern once: "${pattern.text}"`)
    const fallback = toFallbackText(pattern.text, font)
    if (fallback !== pattern.text && mode !== 'fast') {
        console.log(`The slow signal carries "${fallback}" for firmware before 1.3.`)
    }
    console.log(`Signal: ${MODE_DESCRIPTIONS[mode]}, ${seconds.toFixed(1)} s`)

    await playBufferOnce(pcmBuffer, { sampleRate: SAMPLE_RATE })
}

main().catch((error) => {
    console.error(`Transfer playback failed: ${error.message}`)
    process.exitCode = 1
})
