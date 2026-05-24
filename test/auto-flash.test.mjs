import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
    buildFlashCommand,
    buildProbeCommand,
    createFeedbackToneBuffer,
    createInitialWatcherState,
    flashTarget,
    formatStatusLine,
    parseAutoFlashArgs,
    probeTarget,
    processProbeCycle
} from '../scripts/lib/auto-flash.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.join(__dirname, '..')
const cliPath = path.join(repoRoot, 'scripts', 'auto-flash.mjs')
const packageJson = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'))

/**
 * Create test doubles for one watcher probe cycle.
 *
 * @param {boolean[]} probeResults Probe results consumed in order.
 * @param {{ok: boolean, code?: number, stderr?: string}} [flashResult={ok: true}] Flash result to return.
 * @returns {{deps: object, calls: {flash: number, waits: number[], tones: string[], messages: string[]}}} Watcher dependencies and captured calls.
 */
function createCycleDeps(probeResults, flashResult = { ok: true }) {
    const calls = {
        flash: 0,
        waits: [],
        tones: [],
        messages: []
    }

    return {
        calls,
        deps: {
            probeTarget: async () => probeResults.shift() ?? false,
            flashTarget: async () => {
                calls.flash += 1
                return flashResult
            },
            wait: async (durationMs) => {
                calls.waits.push(durationMs)
            },
            playFeedbackTone: async (kind) => {
                calls.tones.push(kind)
            },
            log: (message) => {
                calls.messages.push(message)
            }
        }
    }
}

/**
 * Return whether every sample in a signed 16-bit PCM buffer is readable and in range.
 *
 * @param {Buffer} buffer PCM buffer to inspect.
 * @returns {boolean} `true` when all samples are valid signed 16-bit values.
 */
function assertPcm16InRange(buffer) {
    if (buffer.length === 0 || buffer.length % 2 !== 0) {
        return false
    }

    for (let offset = 0; offset < buffer.length; offset += 2) {
        const sample = buffer.readInt16LE(offset)
        if (sample < -32768 || sample > 32767) {
            return false
        }
    }

    return true
}

/**
 * Verify that the auto-flash watcher is exposed through npm.
 */
test('package exposes an auto-flash npm script', () => {
    assert.equal(packageJson.scripts['flash:auto'], 'node scripts/auto-flash.mjs')
})

/**
 * Verify that the npm script target is a real CLI entry point.
 */
test('auto-flash CLI entry point wires the watcher runtime', () => {
    const source = fs.readFileSync(cliPath, 'utf8')

    assert.match(source, /^#!\/usr\/bin\/env node/)
    assert.match(source, /parseAutoFlashArgs/)
    assert.match(source, /runAutoFlashWatcher/)
    assert.match(source, /AbortController/)
})

/**
 * Verify that the probe command mirrors the maintained Atmel-ICE ISP defaults.
 */
test('buildProbeCommand creates the default avrdude signature probe', () => {
    assert.deepEqual(buildProbeCommand({}), {
        command: 'avrdude',
        args: ['-p', 'attiny88', '-c', 'atmelice_isp', '-P', 'usb', '-n'],
        shell: false
    })
})

/**
 * Verify that the avrdude binary can be overridden for local toolchain paths.
 */
test('buildProbeCommand accepts a custom avrdude binary', () => {
    assert.equal(buildProbeCommand({ avrdudeBin: 'custom-avrdude' }).command, 'custom-avrdude')
})

/**
 * Verify that the flash command delegates to the maintained POSIX helper.
 */
test('buildFlashCommand selects flash.sh on POSIX platforms', () => {
    const command = buildFlashCommand({ repoRoot, envName: 'release', locale: 'en' }, 'darwin')

    assert.equal(command.command, path.join(repoRoot, 'firmware', 'dist', 'flash.sh'))
    assert.deepEqual(command.args, ['release', 'en'])
    assert.equal(command.shell, false)
})

/**
 * Verify that the flash command delegates to the maintained Windows helper.
 */
test('buildFlashCommand selects flash.bat on Windows', () => {
    const command = buildFlashCommand({ repoRoot, envName: 'release', locale: 'de' }, 'win32')

    assert.equal(command.command, path.join(repoRoot, 'firmware', 'dist', 'flash.bat'))
    assert.deepEqual(command.args, ['release', 'de'])
    assert.equal(command.shell, true)
})

/**
 * Verify that CLI arguments override the default watcher options.
 */
test('parseAutoFlashArgs applies CLI overrides', () => {
    const options = parseAutoFlashArgs([
        '--env',
        'hwdiag',
        '--locale',
        'de',
        '--interval-ms',
        '750',
        '--settle-ms',
        '1500',
        '--avrdude-bin',
        'custom-avrdude',
        '--programmer',
        'usbasp',
        '--port',
        'usb',
        '--dry-run'
    ])

    assert.equal(options.envName, 'hwdiag')
    assert.equal(options.locale, 'de')
    assert.equal(options.probeIntervalMs, 750)
    assert.equal(options.settleMs, 1500)
    assert.equal(options.avrdudeBin, 'custom-avrdude')
    assert.equal(options.programmer, 'usbasp')
    assert.equal(options.port, 'usb')
    assert.equal(options.dryRun, true)
})

/**
 * Verify that absent probes do not start a flash.
 */
test('processProbeCycle does nothing while the target is absent', async () => {
    const state = createInitialWatcherState()
    const { deps, calls } = createCycleDeps([false])

    const result = await processProbeCycle(state, deps, { settleMs: 1500 })

    assert.equal(result.action, 'absent')
    assert.equal(calls.flash, 0)
    assert.deepEqual(calls.tones, [])
    assert.equal(state.armed, true)
})

/**
 * Verify that an absent-to-present transition settles, flashes once, and plays a success tone.
 */
test('processProbeCycle flashes once after a settled target appears', async () => {
    const state = createInitialWatcherState()
    const { deps, calls } = createCycleDeps([true, true])

    const result = await processProbeCycle(state, deps, { settleMs: 1500 })

    assert.equal(result.action, 'flashed')
    assert.deepEqual(calls.waits, [1500])
    assert.equal(calls.flash, 1)
    assert.deepEqual(calls.tones, ['success'])
    assert.equal(state.armed, false)
})

/**
 * Verify that a still-connected target is not flashed repeatedly until it is removed.
 */
test('processProbeCycle waits for removal before arming the next flash', async () => {
    const state = createInitialWatcherState()
    const firstCycle = createCycleDeps([true, true])
    const connectedCycle = createCycleDeps([true])
    const removedCycle = createCycleDeps([false])
    const secondBoardCycle = createCycleDeps([true, true])

    await processProbeCycle(state, firstCycle.deps, { settleMs: 1500 })
    await processProbeCycle(state, connectedCycle.deps, { settleMs: 1500 })
    await processProbeCycle(state, removedCycle.deps, { settleMs: 1500 })
    await processProbeCycle(state, secondBoardCycle.deps, { settleMs: 1500 })

    assert.equal(firstCycle.calls.flash, 1)
    assert.equal(connectedCycle.calls.flash, 0)
    assert.equal(removedCycle.calls.flash, 0)
    assert.equal(secondBoardCycle.calls.flash, 1)
    assert.equal(state.armed, false)
})

/**
 * Verify that a disappearing target during the settle window does not get flashed.
 */
test('processProbeCycle abandons flashing when the target disappears during settle', async () => {
    const state = createInitialWatcherState()
    const { deps, calls } = createCycleDeps([true, false])

    const result = await processProbeCycle(state, deps, { settleMs: 1500 })

    assert.equal(result.action, 'lost-during-settle')
    assert.equal(calls.flash, 0)
    assert.deepEqual(calls.tones, [])
    assert.equal(state.armed, true)
})

/**
 * Verify that a failed flash reports failure and requests the failure tone.
 */
test('processProbeCycle reports a failed flash with a failure tone', async () => {
    const state = createInitialWatcherState()
    const { deps, calls } = createCycleDeps([true, true], {
        ok: false,
        code: 1,
        stderr: 'programmer failed'
    })

    const result = await processProbeCycle(state, deps, { settleMs: 1500 })

    assert.equal(result.action, 'failed')
    assert.equal(calls.flash, 1)
    assert.deepEqual(calls.tones, ['failure'])
    assert.equal(result.flashResult.stderr, 'programmer failed')
})

/**
 * Verify that success and failure cues produce distinct signed PCM buffers.
 */
test('createFeedbackToneBuffer creates distinct success and failure tones', () => {
    const successTone = createFeedbackToneBuffer('success')
    const failureTone = createFeedbackToneBuffer('failure')

    assert.ok(successTone.length > 0)
    assert.ok(failureTone.length > 0)
    assert.notDeepEqual(successTone, failureTone)
    assert.equal(assertPcm16InRange(successTone), true)
    assert.equal(assertPcm16InRange(failureTone), true)
})

/**
 * Verify that status lines include timestamps and direct ANSI color escapes.
 */
test('formatStatusLine adds timestamped ANSI color output', () => {
    const line = formatStatusLine('Ready', 'green', new Date(2026, 4, 24, 12, 34, 56))

    assert.match(line, /\x1b\[32m/)
    assert.match(line, /\[12:34:56\] Ready/)
    assert.match(line, /\x1b\[0m$/)
})

/**
 * Verify that dry-run mode exercises detection without invoking the flash helper.
 */
test('processProbeCycle dry-run skips the flash side effect', async () => {
    const state = createInitialWatcherState()
    const { deps, calls } = createCycleDeps([true, true])

    const result = await processProbeCycle(state, deps, {
        settleMs: 1500,
        dryRun: true
    })

    assert.equal(result.action, 'flashed')
    assert.equal(result.flashResult.dryRun, true)
    assert.equal(calls.flash, 0)
    assert.deepEqual(calls.tones, ['success'])
})

/**
 * Verify that no-audio mode suppresses audible feedback.
 */
test('processProbeCycle no-audio suppresses feedback tones', async () => {
    const state = createInitialWatcherState()
    const { deps, calls } = createCycleDeps([true, true])

    await processProbeCycle(state, deps, {
        settleMs: 1500,
        noAudio: true
    })

    assert.equal(calls.flash, 1)
    assert.deepEqual(calls.tones, [])
})

/**
 * Verify that the probe wrapper converts avrdude exit status into target presence.
 */
test('probeTarget returns target presence from the probe command result', async () => {
    const commands = []
    const present = await probeTarget({ avrdudeBin: 'probe-avrdude' }, async (command) => {
        commands.push(command)
        return { ok: true, code: 0, stdout: '', stderr: '' }
    })
    const absent = await probeTarget({}, async () => ({ ok: false, code: 1, stdout: '', stderr: 'no target' }))

    assert.equal(present, true)
    assert.equal(absent, false)
    assert.equal(commands[0].command, 'probe-avrdude')
    assert.deepEqual(commands[0].args, ['-p', 'attiny88', '-c', 'atmelice_isp', '-P', 'usb', '-n'])
})

/**
 * Verify that the flash wrapper delegates to the maintained dist helper command.
 */
test('flashTarget runs the maintained flash helper command', async () => {
    const commands = []
    const result = await flashTarget({ repoRoot, envName: 'hwdiag', locale: 'de' }, async (command) => {
        commands.push(command)
        return { ok: true, code: 0, stdout: 'done', stderr: '' }
    })

    assert.equal(result.ok, true)
    assert.equal(commands[0].command, path.join(repoRoot, 'firmware', 'dist', process.platform === 'win32' ? 'flash.bat' : 'flash.sh'))
    assert.deepEqual(commands[0].args, ['hwdiag', 'de'])
})
