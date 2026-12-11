import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

/**
 * Recursively collect legacy `.js` files so the test can enforce the repo's `.mjs` convention.
 *
 * @param {string} rootDir Directory to scan.
 * @returns {string[]} Absolute paths to `.js` files.
 */
function listJsFiles(rootDir) {
    return fs.readdirSync(rootDir, { withFileTypes: true })
        .flatMap((entry) => {
            const fullPath = path.join(rootDir, entry.name)

            if (entry.isDirectory()) {
                return listJsFiles(fullPath)
            }

            return entry.name.endsWith('.js') ? [fullPath] : []
        })
}

/**
 * Verify that the bench scripts invoke the checked-in `.mjs` entry points.
 */
test('package scripts target .mjs entry points', () => {
    const packageJson = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'))

    assert.equal(packageJson.scripts['tone:test'], 'node scripts/play-sine.mjs')
    assert.equal(packageJson.scripts['transfer:test'], 'node scripts/play-transfer-once.mjs')
    assert.equal(packageJson.scripts['flash:auto'], 'node scripts/auto-flash.mjs')
    assert.equal(packageJson.scripts['transfer:verify'], 'node scripts/verify-transfer.mjs')
    assert.equal(packageJson.scripts['transfer:simulate'], 'node scripts/simulate-transfer.mjs')
    assert.equal(packageJson.scripts['power:simulate'], 'node scripts/simulate-power.mjs')
    assert.equal(packageJson.scripts['adc:capture'], 'node scripts/capture-adc.mjs')
    assert.equal(packageJson.scripts['matrix:shots'], 'node scripts/matrix-shots.mjs')
    assert.equal(packageJson.scripts['library:read'], 'node scripts/read-library.mjs')
})

/**
 * Verify that every entry point in scripts/ can be started through a package script.
 */
test('every script entry point has a package script', () => {
    const repoRoot = path.join(__dirname, '..')
    const packageJson = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'))
    const commands = new Set(Object.values(packageJson.scripts))

    for (const entry of fs.readdirSync(path.join(repoRoot, 'scripts'), { withFileTypes: true })) {
        if (entry.isFile()) {
            assert.ok(commands.has(`node scripts/${entry.name}`), `scripts/${entry.name}`)
        }
    }
})

/**
 * Verify that the transfer bench entry points explain themselves with --help and do nothing else then.
 */
test('transfer bench entry points print their usage with --help', () => {
    const repoRoot = path.join(__dirname, '..')
    const packageJson = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'))

    for (const name of ['transfer:test', 'transfer:verify', 'transfer:simulate', 'power:simulate', 'library:read', 'adc:capture', 'matrix:shots']) {
        const [, script] = packageJson.scripts[name].split(' ')
        // No programmer, phone or audio device may be needed to read the usage text.
        const result = spawnSync(process.execPath, [script, '--help'], {
            cwd: repoRoot,
            encoding: 'utf8',
            env: { ...process.env, AVRDUDE_BIN: 'false', ADB_BIN: 'false', FFMPEG_BIN: 'false' }
        })

        assert.equal(result.status, 0, `${name}: ${result.stderr}`)
        assert.ok(result.stdout.startsWith(`Usage: npm run ${name} --`), name)
    }
})

/**
 * Verify that first-party scripts and tests no longer keep CommonJS-style `.js` files around.
 */
test('first-party scripts and tests do not keep .js files', () => {
    const repoRoot = path.join(__dirname, '..')
    const jsFiles = [
        ...listJsFiles(path.join(repoRoot, 'scripts')),
        ...listJsFiles(path.join(repoRoot, 'test'))
    ]

    assert.deepEqual(jsFiles, [])
})
