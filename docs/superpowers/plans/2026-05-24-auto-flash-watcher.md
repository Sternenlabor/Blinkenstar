# Auto Flash Watcher Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add an npm-startable Node.js utility that detects an ATtiny88 PCB on the existing ISP flashing adapter, waits briefly, flashes a dist firmware artifact, and reports success or failure with colored console output and tones.

**Architecture:** Keep the CLI thin in `scripts/auto-flash.mjs` and put testable behavior in `scripts/lib/auto-flash.mjs`. Detection is an `avrdude` signature probe, flashing delegates to `firmware/dist/flash.sh` or `firmware/dist/flash.bat`, and the watcher state machine prevents reflashing the same still-connected board.

**Tech Stack:** Node.js ESM `.mjs`, `node:test`, existing `speaker` dependency through `scripts/lib/audio-output.mjs`, existing sine PCM helper in `scripts/lib/sine-wave.mjs`.

---

### Task 1: Lock CLI Registration And Command Construction

**Files:**
- Create: `test/auto-flash.test.mjs`
- Create: `scripts/lib/auto-flash.mjs`
- Modify: `package.json`
- Modify: `test/module-format.test.mjs`

- [ ] **Step 1: Write the failing tests**

Add `test/auto-flash.test.mjs` with tests that import `buildProbeCommand`, `buildFlashCommand`, and `parseAutoFlashArgs` from `scripts/lib/auto-flash.mjs`.

The initial test cases should assert:

```js
assert.equal(packageJson.scripts['flash:auto'], 'node scripts/auto-flash.mjs')
assert.deepEqual(buildProbeCommand({}).args, ['-p', 'attiny88', '-c', 'atmelice_isp', '-P', 'usb', '-n'])
assert.equal(buildProbeCommand({ avrdudeBin: 'custom-avrdude' }).command, 'custom-avrdude')
assert.match(buildFlashCommand({ repoRoot, envName: 'release', locale: 'en' }, 'darwin').command, /firmware\/dist\/flash\.sh$/)
assert.match(buildFlashCommand({ repoRoot, envName: 'release', locale: 'de' }, 'win32').command, /firmware\\dist\\flash\.bat$/)
assert.deepEqual(parseAutoFlashArgs(['--env', 'hwdiag', '--locale', 'de', '--dry-run']).envName, 'hwdiag')
```

Also update `test/module-format.test.mjs` to expect `flash:auto`.

- [ ] **Step 2: Run tests to verify they fail**

Run:

```bash
node --test test/auto-flash.test.mjs test/module-format.test.mjs
```

Expected: FAIL because `scripts/lib/auto-flash.mjs` and the npm script do not exist yet.

- [ ] **Step 3: Add minimal command-construction implementation**

Create `scripts/lib/auto-flash.mjs` with `DEFAULT_OPTIONS`, `parseAutoFlashArgs`, `buildProbeCommand`, and `buildFlashCommand`. Keep defaults aligned to the existing flash helper.

- [ ] **Step 4: Register the npm script**

Add this entry to `package.json`:

```json
"flash:auto": "node scripts/auto-flash.mjs"
```

Update `test/module-format.test.mjs` to assert that entry.

- [ ] **Step 5: Re-run focused tests**

Run:

```bash
node --test test/auto-flash.test.mjs test/module-format.test.mjs
```

Expected: PASS for command construction and package script registration.

### Task 2: Implement Watcher State Transitions

**Files:**
- Modify: `test/auto-flash.test.mjs`
- Modify: `scripts/lib/auto-flash.mjs`

- [ ] **Step 1: Write failing state-machine tests**

Add tests for `createInitialWatcherState` and `processProbeCycle`.

Required behaviors:

```js
await processProbeCycle(state, depsWithProbe(false), options)
assert.equal(flashCalls, 0)

await processProbeCycle(state, depsWithProbe(true, true), options)
assert.equal(flashCalls, 1)

await processProbeCycle(state, depsWithProbe(true), options)
assert.equal(flashCalls, 1)

await processProbeCycle(state, depsWithProbe(false), options)
await processProbeCycle(state, depsWithProbe(true, true), options)
assert.equal(flashCalls, 2)
```

Add a failure test where the flash runner returns `{ ok: false, code: 1, stderr: 'programmer failed' }` and assert that the failure tone is requested.

- [ ] **Step 2: Run tests to verify they fail**

Run:

```bash
node --test test/auto-flash.test.mjs
```

Expected: FAIL because watcher state functions are not implemented.

- [ ] **Step 3: Implement minimal state machine**

Add:

```js
export function createInitialWatcherState() {
    return { armed: true }
}
```

Add `processProbeCycle(state, deps, options)` to probe, settle, re-probe, flash or dry-run, play a status tone unless `noAudio` is set, and disarm until a later absent probe re-arms the watcher.

- [ ] **Step 4: Re-run focused tests**

Run:

```bash
node --test test/auto-flash.test.mjs
```

Expected: PASS for watcher state transitions.

### Task 3: Add Tone Buffers And Colored Formatting

**Files:**
- Modify: `test/auto-flash.test.mjs`
- Modify: `scripts/lib/auto-flash.mjs`

- [ ] **Step 1: Write failing output and tone tests**

Add tests for:

```js
const successTone = createFeedbackToneBuffer('success')
const failureTone = createFeedbackToneBuffer('failure')
assert.ok(successTone.length > 0)
assert.ok(failureTone.length > 0)
assert.notDeepEqual(successTone, failureTone)
assert.equal(assertPcm16InRange(successTone), true)
assert.match(formatStatusLine('Ready', 'green', new Date('2026-05-24T12:34:56Z')), /\x1b\[32m/)
```

- [ ] **Step 2: Run tests to verify they fail**

Run:

```bash
node --test test/auto-flash.test.mjs
```

Expected: FAIL because tone and format helpers are not implemented.

- [ ] **Step 3: Implement tone and formatting helpers**

Use `createSineBuffer` to concatenate two short tones with a small silence gap. Use ANSI escape codes directly for color formatting.

- [ ] **Step 4: Re-run focused tests**

Run:

```bash
node --test test/auto-flash.test.mjs
```

Expected: PASS for tone and formatting helpers.

### Task 4: Add The Runtime CLI

**Files:**
- Create: `scripts/auto-flash.mjs`
- Modify: `scripts/lib/auto-flash.mjs`
- Modify: `test/auto-flash.test.mjs`

- [ ] **Step 1: Write failing tests for side-effect boundaries**

Add tests that assert:

```js
await processProbeCycle(state, deps, { ...DEFAULT_OPTIONS, dryRun: true })
assert.equal(flashCalls, 0)

await processProbeCycle(state, deps, { ...DEFAULT_OPTIONS, noAudio: true })
assert.deepEqual(toneKinds, [])
```

- [ ] **Step 2: Run tests to verify they fail if behavior is missing**

Run:

```bash
node --test test/auto-flash.test.mjs
```

Expected: FAIL if dry-run or no-audio side effects are not yet suppressed.

- [ ] **Step 3: Implement runtime helpers**

Add `runCommand`, `probeTarget`, `flashTarget`, `sleep`, and `runAutoFlashWatcher` to the library. The watcher should loop until stopped by an `AbortSignal`, calling `processProbeCycle` and sleeping for `probeIntervalMs` between cycles.

- [ ] **Step 4: Implement `scripts/auto-flash.mjs`**

The CLI should parse `process.argv.slice(2)`, print startup settings, handle `SIGINT` and `SIGTERM` with an `AbortController`, and call `runAutoFlashWatcher`.

- [ ] **Step 5: Re-run focused tests**

Run:

```bash
node --test test/auto-flash.test.mjs test/module-format.test.mjs
```

Expected: PASS.

### Task 5: Final Verification

**Files:**
- All touched files

- [ ] **Step 1: Run full host-side tests**

Run:

```bash
npm test
```

Expected: PASS.

- [ ] **Step 2: Inspect the diff**

Run:

```bash
git diff -- package.json scripts/auto-flash.mjs scripts/lib/auto-flash.mjs test/auto-flash.test.mjs test/module-format.test.mjs docs/superpowers/plans/2026-05-24-auto-flash-watcher.md
```

Expected: only planned files changed.

- [ ] **Step 3: Do not run bench flashing automatically**

Do not run `npm run flash:auto` as an automated verification step because it can program attached hardware. Report the exact command for bench validation instead.
