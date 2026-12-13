// 0.3.10's focus helper gave up immediately when Telegram had no main window yet (cold start),
// and its inline -Command script depended on runtime-specific argv quoting. 0.3.11 uses one
// bounded worker (wait for the window, re-fire for tray Telegram) carried as -EncodedCommand.
import test from 'node:test'
import assert from 'node:assert/strict'
import { buildFocusCommand, checkinLaunchAllowed } from '../src/redeem-ui.mjs'
for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'DUCKAI_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'duckai_proxy']) delete process.env[k]

test('focus command travels as base64 -EncodedCommand, never as -Command', () => {
  const { file, args } = buildFocusCommand()
  assert.equal(file, 'powershell.exe')
  assert.ok(args.includes('-EncodedCommand'))
  assert.ok(!args.includes('-Command'))
  assert.ok(args.includes('-NoProfile'))
  assert.ok(args.includes('-NonInteractive'))
})

test('every focus argv token is quote-free and backslash-free', () => {
  const { args } = buildFocusCommand()
  for (const arg of args) {
    assert.match(arg, /^[-A-Za-z0-9+/=]+$/, `unsafe argv token: ${arg}`)
  }
})

test('encoded payload decodes to the real focus script', () => {
  const { args } = buildFocusCommand()
  const encoded = args[args.indexOf('-EncodedCommand') + 1]
  const script = Buffer.from(encoded, 'base64').toString('utf16le')
  assert.ok(!script.includes('\\"'), 'script must not carry escaped quotes')
  assert.match(script, /\[DllImport\("user32\.dll"\)\]/)
  assert.match(script, /SwitchToThisWindow/)
  assert.match(script, /BringWindowToTop/)
  assert.match(script, /ShowWindow\(\$h,9\)/)
  assert.match(script, /Get-Process Telegram/)
})

test('focus script only acts when Telegram is minimized or the panel still has focus', () => {
  const { args } = buildFocusCommand()
  const script = Buffer.from(args[args.indexOf('-EncodedCommand') + 1], 'base64').toString('utf16le')
  assert.match(script, /IsIconic/)
  assert.match(script, /GetWindowThreadProcessId/)
  assert.match(script, /-notmatch '\^magpie'/)
  assert.match(script, /\$started -lt \(\$Click-2000\)/)
  assert.match(script, /while\(\(Get-Date\) -lt \$deadline\)/)
  assert.match(script, /exit 0/)
})

test('launch throttle blocks rapid repeats but never wedges', () => {
  assert.equal(checkinLaunchAllowed(10_000, 0), true)
  assert.equal(checkinLaunchAllowed(10_000, NaN), true)
  assert.equal(checkinLaunchAllowed(10_000, 9_500), false)
  assert.equal(checkinLaunchAllowed(10_000, 8_800), true)
  assert.equal(checkinLaunchAllowed(10_000, 8_801), false)
  assert.equal(checkinLaunchAllowed(5_000, 9_000), true, 'backwards clock must not block forever')
  assert.equal(checkinLaunchAllowed(NaN, 9_000), true)
  assert.equal(checkinLaunchAllowed(10_000, 9_999, 0), true, 'gap 0 disables the throttle')
})