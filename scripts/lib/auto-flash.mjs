import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { playBufferOnce } from './audio-output.mjs'
import { createSineBuffer } from './sine-wave.mjs'

const ANSI_COLORS = Object.freeze({
    muted: '\x1b[2m',
    cyan: '\x1b[36m',
    yellow: '\x1b[33m',
    green: '\x1b[32m',
    red: '\x1b[31m'
})
const ANSI_RESET = '\x1b[0m'
const TONE_SAMPLE_RATE = 48000
const TONE_AMPLITUDE = 0.18
const TONE_DURATION_MS = 120
const TONE_GAP_MS = 40

export const DEFAULT_OPTIONS = Object.freeze({
    envName: 'release',
    locale: 'en',
    probeIntervalMs: 1000,
    settleMs: 1500,
    avrdudeBin: 'avrdude',
    mcu: 'attiny88',
    programmer: 'atmelice_isp',
    port: 'usb',
    dryRun: false,
    noAudio: false
})

/**
 * Convert a duration in milliseconds into a PCM sample count.
 *
 * @param {number} sampleRate Sample rate in hertz.
 * @param {number} durationMs Duration in milliseconds.
 * @returns {number} Positive sample count.
 */
function sampleCountForDuration(sampleRate, durationMs) {
    return Math.max(1, Math.round((sampleRate * durationMs) / 1000))
}

/**
 * Create a silent signed 16-bit PCM buffer.
 *
 * @param {number} sampleRate Sample rate in hertz.
 * @param {number} durationMs Duration in milliseconds.
 * @returns {Buffer} Silent PCM buffer.
 */
function createSilenceBuffer(sampleRate, durationMs) {
    return Buffer.alloc(sampleCountForDuration(sampleRate, durationMs) * 2)
}

/**
 * Create one signed 16-bit PCM sine tone segment.
 *
 * @param {number} frequencyHz Tone frequency in hertz.
 * @param {{sampleRate?: number, durationMs?: number, amplitude?: number}} [options={}] Tone options.
 * @returns {Buffer} PCM tone buffer.
 */
function createToneSegment(frequencyHz, {
    sampleRate = TONE_SAMPLE_RATE,
    durationMs = TONE_DURATION_MS,
    amplitude = TONE_AMPLITUDE
} = {}) {
    return createSineBuffer({
        sampleRate,
        frequencyHz,
        amplitude,
        sampleCount: sampleCountForDuration(sampleRate, durationMs)
    }).buffer
}

/**
 * Format a timestamp as local `HH:MM:SS`.
 *
 * @param {Date} date Timestamp to format.
 * @returns {string} Time string.
 */
function formatTime(date) {
    return [date.getHours(), date.getMinutes(), date.getSeconds()]
        .map((part) => String(part).padStart(2, '0'))
        .join(':')
}

/**
 * Create the short audible cue used for a flash outcome.
 *
 * @param {'success'|'failure'} kind Outcome kind.
 * @param {{sampleRate?: number, toneMs?: number, gapMs?: number, amplitude?: number}} [options={}] Tone options.
 * @returns {Buffer} Signed 16-bit mono PCM buffer.
 */
export function createFeedbackToneBuffer(kind, {
    sampleRate = TONE_SAMPLE_RATE,
    toneMs = TONE_DURATION_MS,
    gapMs = TONE_GAP_MS,
    amplitude = TONE_AMPLITUDE
} = {}) {
    const frequencies = kind === 'success' ? [880, 1174] : [392, 294]
    const gap = createSilenceBuffer(sampleRate, gapMs)

    return Buffer.concat([
        createToneSegment(frequencies[0], { sampleRate, durationMs: toneMs, amplitude }),
        gap,
        createToneSegment(frequencies[1], { sampleRate, durationMs: toneMs, amplitude })
    ])
}

/**
 * Format a colored status line for console output.
 *
 * @param {string} message Status message.
 * @param {string} [color='muted'] Color name.
 * @param {Date} [date=new Date()] Timestamp source.
 * @param {boolean} [colorsEnabled=true] Whether ANSI escapes should be included.
 * @returns {string} Formatted status line.
 */
export function formatStatusLine(message, color = 'muted', date = new Date(), colorsEnabled = true) {
    const line = `[${formatTime(date)}] ${message}`

    if (!colorsEnabled) {
        return line
    }

    return `${ANSI_COLORS[color] ?? ANSI_COLORS.muted}${line}${ANSI_RESET}`
}

/**
 * Resolve the repository root from this library module location.
 *
 * @returns {string} Absolute repository root path.
 */
export function resolveRepoRoot() {
    return fileURLToPath(new URL('../..', import.meta.url))
}

/**
 * Read a positive integer option from an environment value.
 *
 * @param {string|undefined} value Candidate value.
 * @param {number} fallback Default value when the candidate is empty.
 * @param {string} name Human-readable option name for errors.
 * @returns {number} Parsed positive integer.
 */
function parsePositiveInteger(value, fallback, name) {
    if (value === undefined || value === '') {
        return fallback
    }

    const parsed = Number(value)
    if (!Number.isInteger(parsed) || parsed <= 0) {
        throw new RangeError(`${name} must be a positive integer`)
    }

    return parsed
}

/**
 * Return whether an environment flag is enabled.
 *
 * @param {string|undefined} value Environment value.
 * @returns {boolean} `true` when the value requests an enabled flag.
 */
function parseBooleanEnv(value) {
    return value === '1' || value === 'true' || value === 'yes'
}

/**
 * Apply one CLI option to the mutable parsed options object.
 *
 * @param {Record<string, unknown>} options Mutable options object.
 * @param {string[]} argv CLI argument array.
 * @param {number} index Current argument index.
 * @returns {number} Next argument index to read.
 */
function applyCliOption(options, argv, index) {
    const option = argv[index]
    const value = argv[index + 1]

    switch (option) {
        case '--env':
            options.envName = value
            return index + 2
        case '--locale':
            options.locale = value
            return index + 2
        case '--interval-ms':
            options.probeIntervalMs = parsePositiveInteger(value, options.probeIntervalMs, '--interval-ms')
            return index + 2
        case '--settle-ms':
            options.settleMs = parsePositiveInteger(value, options.settleMs, '--settle-ms')
            return index + 2
        case '--avrdude-bin':
            options.avrdudeBin = value
            return index + 2
        case '--programmer':
            options.programmer = value
            return index + 2
        case '--port':
            options.port = value
            return index + 2
        case '--dry-run':
            options.dryRun = true
            return index + 1
        case '--no-audio':
            options.noAudio = true
            return index + 1
        default:
            throw new Error(`Unknown option: ${option}`)
    }
}

/**
 * Parse auto-flash CLI arguments and environment defaults.
 *
 * @param {string[]} [argv=[]] CLI arguments without `node` or script path.
 * @param {NodeJS.ProcessEnv} [env=process.env] Environment values.
 * @returns {{envName: string, locale: string, probeIntervalMs: number, settleMs: number, avrdudeBin: string, mcu: string, programmer: string, port: string, dryRun: boolean, noAudio: boolean, repoRoot: string}} Parsed options.
 */
export function parseAutoFlashArgs(argv = [], env = process.env) {
    const options = {
        ...DEFAULT_OPTIONS,
        repoRoot: resolveRepoRoot(),
        envName: env.AUTO_FLASH_ENV || DEFAULT_OPTIONS.envName,
        locale: env.AUTO_FLASH_LOCALE || DEFAULT_OPTIONS.locale,
        probeIntervalMs: parsePositiveInteger(env.AUTO_FLASH_INTERVAL_MS, DEFAULT_OPTIONS.probeIntervalMs, 'AUTO_FLASH_INTERVAL_MS'),
        settleMs: parsePositiveInteger(env.AUTO_FLASH_SETTLE_MS, DEFAULT_OPTIONS.settleMs, 'AUTO_FLASH_SETTLE_MS'),
        avrdudeBin: env.AVRDUDE_BIN || DEFAULT_OPTIONS.avrdudeBin,
        programmer: env.PROGRAMMER || DEFAULT_OPTIONS.programmer,
        port: env.PORT || DEFAULT_OPTIONS.port,
        dryRun: parseBooleanEnv(env.AUTO_FLASH_DRY_RUN),
        noAudio: parseBooleanEnv(env.AUTO_FLASH_NO_AUDIO)
    }

    let index = 0
    while (index < argv.length) {
        index = applyCliOption(options, argv, index)
    }

    return options
}

/**
 * Build the non-writing avrdude command used to detect a connected target MCU.
 *
 * @param {{avrdudeBin?: string, mcu?: string, programmer?: string, port?: string}} options Probe options.
 * @returns {{command: string, args: string[], shell: boolean}} Command specification.
 */
export function buildProbeCommand(options = {}) {
    const merged = { ...DEFAULT_OPTIONS, ...options }

    return {
        command: merged.avrdudeBin,
        args: ['-p', merged.mcu, '-c', merged.programmer, '-P', merged.port, '-n'],
        shell: false
    }
}

/**
 * Build the maintained dist flash-helper command for the current host platform.
 *
 * @param {{repoRoot?: string, envName?: string, locale?: string}} options Flash options.
 * @param {NodeJS.Platform} [platform=process.platform] Host platform.
 * @returns {{command: string, args: string[], shell: boolean}} Command specification.
 */
export function buildFlashCommand(options = {}, platform = process.platform) {
    const merged = {
        ...DEFAULT_OPTIONS,
        repoRoot: resolveRepoRoot(),
        ...options
    }
    const scriptName = platform === 'win32' ? 'flash.bat' : 'flash.sh'

    return {
        command: path.join(merged.repoRoot, 'firmware', 'dist', scriptName),
        args: [merged.envName, merged.locale],
        shell: platform === 'win32'
    }
}

/**
 * Run a command and capture its stdout, stderr, and exit status.
 *
 * @param {{command: string, args?: string[], shell?: boolean}} commandSpec Command specification.
 * @param {{spawnImpl?: typeof spawn, cwd?: string, env?: NodeJS.ProcessEnv}} [options={}] Runtime options.
 * @returns {Promise<{ok: boolean, code: number|null, stdout: string, stderr: string}>} Command result.
 */
export function runCommand(commandSpec, {
    spawnImpl = spawn,
    cwd = undefined,
    env = process.env
} = {}) {
    return new Promise((resolve) => {
        let child
        let stdout = ''
        let stderr = ''
        let settled = false

        /**
         * Resolve the command result once.
         *
         * @param {{ok: boolean, code: number|null, stdout: string, stderr: string}} result Captured result.
         */
        const finish = (result) => {
            if (!settled) {
                settled = true
                resolve(result)
            }
        }

        try {
            child = spawnImpl(commandSpec.command, commandSpec.args ?? [], {
                cwd,
                env,
                shell: commandSpec.shell ?? false
            })
        } catch (error) {
            finish({
                ok: false,
                code: null,
                stdout,
                stderr: error.message
            })
            return
        }

        if (child.stdout) {
            child.stdout.setEncoding('utf8')
            child.stdout.on('data', (chunk) => {
                stdout += chunk
            })
        }

        if (child.stderr) {
            child.stderr.setEncoding('utf8')
            child.stderr.on('data', (chunk) => {
                stderr += chunk
            })
        }

        child.once('error', (error) => {
            finish({
                ok: false,
                code: null,
                stdout,
                stderr: stderr ? `${stderr}\n${error.message}` : error.message
            })
        })

        child.once('close', (code) => {
            finish({
                ok: code === 0,
                code,
                stdout,
                stderr
            })
        })
    })
}

/**
 * Wait for a duration, resolving early when the optional signal aborts.
 *
 * @param {number} durationMs Delay in milliseconds.
 * @param {AbortSignal} [signal] Optional abort signal.
 * @returns {Promise<void>} Resolves after the delay or abort.
 */
export function sleep(durationMs, signal = undefined) {
    return new Promise((resolve) => {
        let settled = false

        /**
         * Resolve the delay once and clean up the abort listener.
         */
        const finish = () => {
            if (settled) {
                return
            }

            settled = true
            clearTimeout(timer)
            signal?.removeEventListener('abort', finish)
            resolve()
        }

        const timer = setTimeout(finish, durationMs)

        if (signal?.aborted) {
            finish()
            return
        }

        signal?.addEventListener('abort', finish, { once: true })
    })
}

/**
 * Probe whether the target MCU is currently reachable through avrdude.
 *
 * @param {Partial<typeof DEFAULT_OPTIONS>} [options={}] Probe options.
 * @param {(commandSpec: {command: string, args: string[], shell: boolean}) => Promise<{ok: boolean}>} [commandRunner=runCommand] Command runner.
 * @returns {Promise<boolean>} `true` when the target probe succeeds.
 */
export async function probeTarget(options = {}, commandRunner = runCommand) {
    const result = await commandRunner(buildProbeCommand(options))
    return result.ok
}

/**
 * Flash the target with the maintained dist helper.
 *
 * @param {Partial<typeof DEFAULT_OPTIONS> & {repoRoot?: string}} [options={}] Flash options.
 * @param {(commandSpec: {command: string, args: string[], shell: boolean}) => Promise<{ok: boolean, code?: number|null, stdout?: string, stderr?: string}>} [commandRunner=runCommand] Command runner.
 * @returns {Promise<{ok: boolean, code?: number|null, stdout?: string, stderr?: string}>} Flash command result.
 */
export async function flashTarget(options = {}, commandRunner = runCommand) {
    return commandRunner(buildFlashCommand(options))
}

/**
 * Play one success or failure feedback tone.
 *
 * @param {'success'|'failure'} kind Tone kind.
 * @param {{sampleRate?: number, SpeakerClass?: object}} [options={}] Playback options.
 * @returns {Promise<void>} Resolves after playback completes.
 */
export async function playFeedbackTone(kind, options = {}) {
    const sampleRate = options.sampleRate ?? TONE_SAMPLE_RATE

    await playBufferOnce(createFeedbackToneBuffer(kind, { sampleRate }), {
        sampleRate,
        SpeakerClass: options.SpeakerClass
    })
}

/**
 * Run the continuous auto-flash watcher loop until the optional signal aborts.
 *
 * @param {Partial<typeof DEFAULT_OPTIONS> & {repoRoot?: string, signal?: AbortSignal}} [options={}] Watcher options.
 * @param {{state?: {armed: boolean}, commandRunner?: typeof runCommand, probeTarget?: () => Promise<boolean>, flashTarget?: () => Promise<{ok: boolean, code?: number|null, stdout?: string, stderr?: string}>, wait?: (durationMs: number, signal?: AbortSignal) => Promise<void>, playFeedbackTone?: (kind: 'success'|'failure') => Promise<void>, log?: (message: string, color?: string) => void}} [deps={}] Runtime dependencies.
 * @returns {Promise<{armed: boolean}>} Final watcher state.
 */
export async function runAutoFlashWatcher(options = {}, deps = {}) {
    const merged = {
        ...DEFAULT_OPTIONS,
        repoRoot: resolveRepoRoot(),
        ...options
    }
    const state = deps.state ?? createInitialWatcherState()
    const commandRunner = deps.commandRunner ?? runCommand
    const wait = deps.wait ?? sleep
    const log = deps.log ?? ((message, color) => {
        console.log(formatStatusLine(message, color))
    })
    const cycleDeps = {
        probeTarget: deps.probeTarget ?? (() => probeTarget(merged, commandRunner)),
        flashTarget: deps.flashTarget ?? (() => flashTarget(merged, commandRunner)),
        wait: (durationMs) => wait(durationMs, merged.signal),
        log,
        playFeedbackTone: deps.playFeedbackTone ?? (async (kind) => {
            try {
                await playFeedbackTone(kind, merged)
            } catch (error) {
                log(`Unable to play ${kind} tone: ${error.message}`, 'yellow')
            }
        })
    }

    log(`Waiting for ${merged.mcu} on ${merged.programmer}:${merged.port}.`, 'cyan')

    while (!merged.signal?.aborted) {
        await processProbeCycle(state, cycleDeps, merged)

        if (!merged.signal?.aborted) {
            await wait(merged.probeIntervalMs, merged.signal)
        }
    }

    return state
}

/**
 * Create the mutable watcher state used to prevent repeated flashes of one connected board.
 *
 * @returns {{armed: boolean}} Initial watcher state.
 */
export function createInitialWatcherState() {
    return { armed: true }
}

/**
 * Emit a status message when a logger dependency is available.
 *
 * @param {{log?: (message: string, color?: string) => void}} deps Watcher dependencies.
 * @param {string} message Message to log.
 * @param {string} color Color hint.
 */
function logStatus(deps, message, color) {
    if (typeof deps.log === 'function') {
        deps.log(message, color)
    }
}

/**
 * Run one probe-settle-flash cycle and update watcher state.
 *
 * @param {{armed: boolean}} state Mutable watcher state.
 * @param {{probeTarget: () => Promise<boolean>, flashTarget: () => Promise<{ok: boolean, code?: number|null, stdout?: string, stderr?: string}>, wait: (durationMs: number) => Promise<void>, playFeedbackTone?: (kind: 'success'|'failure') => Promise<void>, log?: (message: string, color?: string) => void}} deps Runtime dependencies.
 * @param {Partial<typeof DEFAULT_OPTIONS>} [options={}] Watcher options.
 * @returns {Promise<{action: string, flashResult?: {ok: boolean, code?: number|null, stdout?: string, stderr?: string, dryRun?: boolean}}>} Cycle result.
 */
export async function processProbeCycle(state, deps, options = {}) {
    const merged = { ...DEFAULT_OPTIONS, ...options }
    const present = await deps.probeTarget()

    if (!present) {
        const action = state.armed ? 'absent' : 'removed'
        state.armed = true

        if (action === 'removed') {
            logStatus(deps, 'Target removed; watcher armed for the next PCB.', 'cyan')
        }

        return { action }
    }

    if (!state.armed) {
        return { action: 'waiting-removal' }
    }

    logStatus(deps, `Target detected; settling for ${merged.settleMs} ms.`, 'cyan')
    await deps.wait(merged.settleMs)

    if (!(await deps.probeTarget())) {
        state.armed = true
        logStatus(deps, 'Target disappeared during settle; waiting for the next insertion.', 'yellow')
        return { action: 'lost-during-settle' }
    }

    state.armed = false
    logStatus(deps, merged.dryRun ? 'Dry run: flash helper would run now.' : 'Flashing firmware.', 'yellow')

    const flashResult = merged.dryRun
        ? { ok: true, code: 0, stdout: '', stderr: '', dryRun: true }
        : await deps.flashTarget()
    const toneKind = flashResult.ok ? 'success' : 'failure'

    logStatus(
        deps,
        flashResult.ok ? 'Firmware flash completed successfully.' : `Firmware flash failed${flashResult.code === undefined ? '.' : ` with exit code ${flashResult.code}.`}`,
        flashResult.ok ? 'green' : 'red'
    )

    if (!merged.noAudio && typeof deps.playFeedbackTone === 'function') {
        await deps.playFeedbackTone(toneKind)
    }

    return {
        action: flashResult.ok ? 'flashed' : 'failed',
        flashResult
    }
}
