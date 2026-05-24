#!/usr/bin/env node
import {
    formatStatusLine,
    parseAutoFlashArgs,
    runAutoFlashWatcher
} from './lib/auto-flash.mjs'

/**
 * Print a formatted watcher status line.
 *
 * @param {string} message Status message.
 * @param {string} [color='muted'] Color hint.
 */
function writeStatus(message, color = 'muted') {
    console.log(formatStatusLine(message, color))
}

/**
 * Print the startup settings that materially affect bench behavior.
 *
 * @param {{envName: string, locale: string, probeIntervalMs: number, settleMs: number, programmer: string, port: string, dryRun: boolean, noAudio: boolean}} options Parsed CLI options.
 */
function printStartup(options) {
    writeStatus(`Auto flash watcher started for ${options.envName}/${options.locale}.`, 'cyan')
    writeStatus(`Probe ${options.programmer}:${options.port} every ${options.probeIntervalMs} ms; settle ${options.settleMs} ms.`, 'muted')

    if (options.dryRun) {
        writeStatus('Dry run enabled; detected boards will not be flashed.', 'yellow')
    }

    if (options.noAudio) {
        writeStatus('Audio feedback disabled.', 'yellow')
    }
}

/**
 * Install process signal handlers that stop the watcher loop.
 *
 * @param {AbortController} controller Abort controller for the watcher loop.
 */
function installShutdownHandlers(controller) {
    /**
     * Stop the watcher after one operating-system signal.
     *
     * @param {string} signalName Signal that requested shutdown.
     */
    const shutdown = (signalName) => {
        writeStatus(`Received ${signalName}; stopping watcher.`, 'yellow')
        controller.abort()
    }

    process.once('SIGINT', () => shutdown('SIGINT'))
    process.once('SIGTERM', () => shutdown('SIGTERM'))
}

/**
 * Run the auto-flash CLI.
 */
async function main() {
    const options = parseAutoFlashArgs(process.argv.slice(2))
    const controller = new AbortController()

    installShutdownHandlers(controller)
    printStartup(options)

    await runAutoFlashWatcher(
        {
            ...options,
            signal: controller.signal
        },
        {
            log: writeStatus
        }
    )

    writeStatus('Auto flash watcher stopped.', 'muted')
}

main().catch((error) => {
    console.error(formatStatusLine(`Auto flash watcher failed: ${error.message}`, 'red'))
    process.exitCode = 1
})
