// Sixth-round audit: the check-in launcher and the loopback service lifecycle.
// Covers the Bun argv quoting no-op, the unauthenticated GET launch surface, click storms,
// focus timers outliving close(), and hot reloads that used to strand the GUI on the old version.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  startRedeemUI, createCheckinLauncher, buildFocusCommand,
  pendingFocusCount, cancelPendingFocus, activeServiceCount, warnTokenMode,
} from '../src/redeem-ui.mjs'
import { KeyRuoPlugin } from '../index.mjs'
for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'DUCKAI_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'duckai_proxy']) delete process.env[k]

const TOOLS = { redeem_code: { execute: async () => ({ success: true }) }, redeem_history: { execute: async () => ({ success: true, items: [] }) } }

function fakeSpawn(calls) {
  return (file, args, options) => {
    calls.push({ file, args, options })
    return { once() {}, unref() {} }
  }
}

test('A6-L1 launcher fires one deep link and schedules one bounded focus worker', () => {
  cancelPendingFocus()
  const calls = []
  const timers = []
  let clock = 1_000_000
  const launch = createCheckinLauncher({
    spawnImpl: fakeSpawn(calls),
    platform: 'win32',
    nowImpl: () => clock,
    schedule: (fn, delay) => { const handle = { fn, delay, unref() {} }; timers.push(handle); return handle },
  })
  assert.equal(launch(), true)
  assert.equal(calls.length, 1, 'only the tg: deep link is fired, never the https URL too')
  assert.equal(calls[0].file, 'cmd.exe')
  assert.deepEqual(calls[0].args, ['/c', 'start', '', 'tg://resolve?domain=keyruobot'])
  assert.equal(calls[0].options.windowsHide, true)
  assert.deepEqual(timers.map((t) => t.delay), [900], 'one worker owns the whole wait budget')
  assert.equal(pendingFocusCount(), 1, 'focus timers must be tracked so close() can cancel them')
  for (const t of timers) t.fn()
  assert.equal(pendingFocusCount(), 0)
  assert.equal(calls.length, 2)
  const call = calls[1]
  assert.equal(call.file, 'powershell.exe')
  assert.ok(call.args.includes('-EncodedCommand'))
  assert.ok(!call.args.includes('-Command'))
  assert.equal(call.options.windowsHide, true)
  const script = Buffer.from(call.args[call.args.indexOf('-EncodedCommand') + 1], 'base64').toString('utf16le')
  assert.match(script, /\$Click=1000000/, 'the worker knows when the click happened')
  clock += 5000
  launch()
  assert.equal(calls.length, 3, 'a later click launches again')
  cancelPendingFocus()
})

test('A6-L2 rapid clicks are throttled to one launch', () => {
  cancelPendingFocus()
  const calls = []
  let clock = 5_000_000
  const launch = createCheckinLauncher({ spawnImpl: fakeSpawn(calls), platform: 'win32', nowImpl: () => clock, schedule: () => ({ unref() {} }) })
  for (let i = 0; i < 5; i++) { launch(); clock += 100 }
  assert.equal(calls.length, 1, 'five clicks inside the gap must not spawn five shells')
  clock += 1300
  launch()
  assert.equal(calls.length, 2)
  cancelPendingFocus()
})

test('A6-L3 non-Windows platforms fire the platform opener and never run PowerShell', () => {
  cancelPendingFocus()
  for (const [platform, file] of [['darwin', 'open'], ['linux', 'xdg-open']]) {
    const calls = []
    const timers = []
    const launch = createCheckinLauncher({ spawnImpl: fakeSpawn(calls), platform, nowImpl: () => Date.now(), schedule: (fn) => { timers.push(fn); return { unref() {} } } })
    launch()
    assert.equal(calls[0].file, file)
    assert.deepEqual(calls[0].args, ['tg://resolve?domain=keyruobot'])
    for (const fn of timers) fn()
    assert.equal(calls.length, 1, `no PowerShell focus step on ${platform}`)
  }
  cancelPendingFocus()
})

test('A6-L4 a spawn failure surfaces one warning instead of vanishing', async () => {
  cancelPendingFocus()
  const warnings = []
  const onWarning = (w) => { if (w.name === 'KeyRuoCheckinWarning') warnings.push(w.message) }
  process.on('warning', onWarning)
  try {
    const boom = () => { throw new Error('synthetic spawn failure') }
    const launch = createCheckinLauncher({ spawnImpl: boom, platform: 'win32', nowImpl: () => Date.now(), schedule: () => ({ unref() {} }) })
    assert.equal(launch(), true, 'a failed launch still reports success so the manual fallback stays visible')
    launch()
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(warnings.length, 1, 'warn once, not per click')
    assert.match(warnings[0], /synthetic spawn failure/)
    assert.match(warnings[0], /t\.me\/keyruobot/)
  } finally {
    process.off('warning', onWarning)
    cancelPendingFocus()
  }
})

test('A6-L5 focus script waits for a cold-start window, handles tray Telegram, and never steals focus', () => {
  const { args } = buildFocusCommand(1_700_000_000_000)
  const script = Buffer.from(args[args.indexOf('-EncodedCommand') + 1], 'base64').toString('utf16le')
  assert.match(script, /\$Click=1700000000000/)
  assert.match(script, /while\(\(Get-Date\) -lt \$deadline\)/, 'cold start must be waited out, not given up on')
  assert.match(script, /Start-Sleep -Milliseconds 400/)
  assert.match(script, /if\(\$any -and -not \$refired\)\{Start-Process 'tg:\/\/resolve\?domain=keyruobot';\$refired=\$true\}/)
  assert.match(script, /IsIconic/)
  assert.match(script, /-notmatch '\^magpie'/)
  assert.match(script, /\$started -lt \(\$Click-2000\)/, 'a Telegram this click started may be brought forward')
  assert.ok(!script.includes('keybd_event'), 'no global Alt injection')
})

async function freePort() {
  const probe = createServer()
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const port = probe.address().port
  await new Promise((resolve) => probe.close(resolve))
  return port
}

test('A6-L6 hot reload with a new version retires the in-process predecessor', { timeout: 20000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'keyruo-a6-lifecycle-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const port = await freePort()
  const old = await startRedeemUI({ port, storeDir: dir, tools: TOOLS, version: '9.9.8' })
  const before = await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.json())
  assert.equal(before.version, '9.9.8')
  // Before the registry this threw "端口已被其他服务或版本占用" and the GUI kept the old page.
  const next = await startRedeemUI({ port, storeDir: dir, tools: TOOLS, version: '9.9.9' })
  t.after(() => next.close())
  assert.equal(next.reused, false, 'the new instance must own the port, not follow the old one')
  const after = await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.json())
  assert.equal(after.version, '9.9.9')
  assert.equal(activeServiceCount(), 1, 'the retired instance must not stay registered')
  await old.close()
  assert.equal((await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.json())).version, '9.9.9', 'closing the retired handle must not kill the new owner')
  await next.close()
  assert.equal(activeServiceCount(), 0)
  await assert.rejects(fetch(`http://127.0.0.1:${port}/health`))
})

test('A6-L7 repeated same-version reloads never accumulate followers', { timeout: 20000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'keyruo-a6-reload-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const port = await freePort()
  let last
  for (let i = 0; i < 4; i++) {
    last = await startRedeemUI({ port, storeDir: dir, tools: TOOLS, version: '9.9.9', followerIntervalMs: 5 })
    assert.equal(last.reused, false)
    assert.equal(activeServiceCount(), 1, `reload ${i} left a stale service behind`)
  }
  t.after(() => last.close())
  await new Promise((r) => setTimeout(r, 60))
  assert.equal((await fetch(`http://127.0.0.1:${port}/health`)).status, 200)
  await last.close()
  assert.equal(activeServiceCount(), 0)
})

test('A6-L8 closing the last service cancels pending focus timers', { timeout: 20000 }, async (t) => {
  cancelPendingFocus()
  const dir = mkdtempSync(join(tmpdir(), 'keyruo-a6-focus-close-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const port = await freePort()
  const calls = []
  let clock = 1_000_000
  const launch = createCheckinLauncher({ spawnImpl: fakeSpawn(calls), platform: 'win32', nowImpl: () => clock, schedule: (fn, delay) => setTimeout(fn, delay) })
  const svc = await startRedeemUI({ port, storeDir: dir, tools: TOOLS, version: '9.9.9', openCheckin: launch })
  const html = await fetch(`http://127.0.0.1:${port}/`).then((r) => r.text())
  const token = /const TOKEN="([0-9a-f]{64})"/.exec(html)[1]
  const res = await fetch(`http://127.0.0.1:${port}/api/checkin`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-keyruo-ui-token': token, origin: `http://127.0.0.1:${port}` },
    body: '{}',
  })
  assert.equal(res.status, 200)
  assert.equal(pendingFocusCount(), 1)
  await svc.close()
  assert.equal(pendingFocusCount(), 0, 'close must cancel the delayed focus worker')
  const spawned = calls.length
  await new Promise((r) => setTimeout(r, 1200))
  assert.equal(calls.length, spawned, 'no PowerShell may spawn after the service closed')
})

test('A6-L9 the factory keeps a close handle for the loopback service', { timeout: 20000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'keyruo-a6-handle-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const port = await freePort()
  const plugin = await KeyRuoPlugin({ magpie: true, directory: dir }, { ui: true, uiPort: port, storeDir: dir })
  assert.equal(plugin._internal.uiError, '')
  assert.equal(typeof plugin._internal.closeUI, 'function')
  assert.equal((await fetch(`http://127.0.0.1:${port}/health`)).status, 200)
  await plugin._internal.closeUI()
  await assert.rejects(fetch(`http://127.0.0.1:${port}/health`))
  await plugin._internal.closeUI() // idempotent
})

test('A6-L11 the token-mode warning never fires on Windows (POSIX bits are synthesized)', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'keyruo-a6-tokenmode-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'keyruo-ui-token.json')
  writeFileSync(file, '{"token":"x"}', { mode: 0o666 })
  const warnings = []
  const onWarning = (w) => { if (w.name === 'KeyRuoUIWarning') warnings.push(w.message) }
  process.on('warning', onWarning)
  try {
    warnTokenMode(file, 'win32')
    warnTokenMode(file, 'linux')
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(warnings.length, 1, 'only the POSIX platform warns')
    assert.match(warnings[0], /keyruo-ui-token\.json/)
  } finally {
    process.off('warning', onWarning)
  }
})

test('A6-L10 catalog diagnostics reach the host log with credentials redacted', { timeout: 20000 }, async () => {
  // Assembled at runtime so no credential-shaped literal sits in the repository.
  const fakeKey = ['sk', 'live', 'abcdef1234567890'].join('-')
  const fakeBearer = 'abcdef' + '1234567890'
  const fakeAuth = ['sk', 'test', '0123456789abcdef'].join('-')
  const lines = []
  const plugin = await KeyRuoPlugin({}, {
    log: (...args) => lines.push(args.join(' ')),
    fetch: async () => { throw new Error(`synthetic catalog down Bearer ${fakeBearer} ${fakeKey}`) },
  })
  const models = await plugin.provider.models('keyruo', { auth: { type: 'api', key: fakeAuth } })
  assert.ok(models && typeof models === 'object', 'catalog failure still falls back to static models')
  assert.ok(lines.some((l) => l.includes('catalog failed')), `host log must receive the diagnostic, got: ${JSON.stringify(lines)}`)
  const joined = lines.join('\n')
  assert.ok(!joined.includes(fakeKey), 'API keys must never reach the log')
  assert.ok(!joined.includes(fakeBearer), 'bearer tokens must never reach the log')
  assert.ok(!joined.includes(fakeAuth), 'the auth key must never reach the log')
  assert.match(joined, /sk-\*\*\*/)
})