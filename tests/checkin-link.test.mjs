// The check-in entry links the panel to the KeyRuo Telegram bot; the host iframe may
// be sandboxed without allow-popups, so a blocked window.open must fall back to
// navigating the panel instead of silently doing nothing.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { Script } from 'node:vm'
import { startRedeemUI } from '../src/redeem-ui.mjs'
for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'DUCKAI_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'duckai_proxy']) delete process.env[k]

const CHECKIN_URL = 'https://t.me/keyruobot'
const entryHTML = readFileSync(new URL('../ui/redeem.html', import.meta.url), 'utf8')
const entryJS = readFileSync(new URL('../ui/redeem.js', import.meta.url), 'utf8')

function anchorOf(html) {
  const match = /<a[^>]*id="checkin"[^>]*>/.exec(html)
  return match ? match[0] : ''
}

test('entry page carries the Telegram check-in link', () => {
  const anchor = anchorOf(entryHTML)
  assert.match(anchor, new RegExp(`href="${CHECKIN_URL}"`))
  assert.match(anchor, /target="_blank"/)
  assert.match(anchor, /rel="noopener noreferrer"/)
  assert.match(entryHTML, />每日签到</)
})

test('served redeem page carries the same check-in link and stays out of busy controls', { timeout: 10000 }, async (t) => {
  const tools = { redeem_code: { execute: async () => ({ success: true }) }, redeem_history: { execute: async () => ({ success: true, items: [] }) } }
  const svc = await startRedeemUI({ port: 0, readStore: () => ({}), tools })
  t.after(() => svc.close())
  const html = await fetch(`http://127.0.0.1:${svc.port}/`).then((r) => r.text())
  const anchor = anchorOf(html)
  assert.match(anchor, new RegExp(`href="${CHECKIN_URL}"`))
  assert.match(anchor, /rel="noopener noreferrer"/)
  // controls() disables busy widgets; the external link must not be part of that set.
  const controls = /function controls\(\)\{([\s\S]*?)\}\n/.exec(html)[1]
  assert.ok(!controls.includes("checkin"), 'check-in link must not be disabled while busy')
})

function entryHarness(openResult) {
  const listeners = {}
  const element = (id) => ({
    id,
    textContent: '',
    disabled: false,
    addEventListener(type, fn) { listeners[`${id}:${type}`] = fn },
  })
  const elements = { checkin: element('checkin'), checkinHint: element('checkinHint'), open: element('open'), status: element('status') }
  const location = { href: '', replace() {} }
  new Script(entryJS).runInNewContext({
    document: { getElementById: (id) => elements[id] || null },
    window: { open: () => openResult },
    location,
    parent: { postMessage() {} },
    magpie: { ready: Promise.resolve(), context: { provider: { id: 'keyruo' } }, options: { get: async () => ({}) } },
    URL,
  })
  return { listeners, elements, location }
}

test('entry check-in click navigates the panel when a popup is blocked', () => {
  const { listeners, elements, location } = entryHarness(null)
  listeners['checkin:click']({ preventDefault() {} })
  assert.equal(location.href, CHECKIN_URL)
  assert.match(elements.checkinHint.textContent, /t\.me\/keyruobot/)
})

test('entry check-in click leaves the panel alone when a popup opens', () => {
  const { listeners, location } = entryHarness({})
  listeners['checkin:click']({ preventDefault() {} })
  assert.equal(location.href, '')
})

async function serviceHarness(openResult) {
  const tools = { redeem_code: { execute: async () => ({ success: true }) }, redeem_history: { execute: async () => ({ success: true, items: [] }) } }
  const svc = await startRedeemUI({ port: 0, readStore: () => ({}), tools })
  const html = await fetch(`http://127.0.0.1:${svc.port}/`).then((r) => r.text())
  const listeners = {}
  const ids = ['account', 'code', 'redeem', 'lookup', 'reload', 'status', 'history', 'hint', 'checkin']
  const elements = Object.fromEntries(ids.map((id) => [id, {
    id, value: '', disabled: false, textContent: '', replaceChildren() {}, append() {},
    addEventListener(type, fn) { listeners[`${id}:${type}`] = fn },
  }]))
  const location = { href: `http://localhost:${svc.port}/`, reload() {} }
  const sandbox = {
    document: { getElementById: (id) => elements[id] || null, createElement: () => ({}), body: { getBoundingClientRect: () => ({ height: 200 }) } },
    parent: { postMessage() {} },
    ResizeObserver: class { observe() {} },
    URL,
    window: { open: () => openResult },
    location,
    fetch: async (url) => String(url).endsWith('/accounts')
      ? { ok: true, json: async () => ({ accounts: [] }) }
      : { ok: true, json: async () => ({ success: true, items: [] }) },
  }
  new Script(/<script>([\s\S]*?)<\/script>/.exec(html)[1]).runInNewContext(sandbox)
  await new Promise((r) => setTimeout(r, 10))
  return { svc, listeners, elements, location }
}

test('served page check-in click falls back to navigation when the popup is blocked', { timeout: 10000 }, async (t) => {
  const { svc, listeners, location, elements } = await serviceHarness(null)
  t.after(() => svc.close())
  listeners['checkin:click']({ preventDefault() {} })
  assert.equal(location.href, CHECKIN_URL)
  assert.match(elements.status.textContent, /t\.me\/keyruobot/)
})

test('served page check-in click does not navigate when the popup opens', { timeout: 10000 }, async (t) => {
  const { svc, listeners, location } = await serviceHarness({})
  t.after(() => svc.close())
  const before = location.href
  listeners['checkin:click']({ preventDefault() {} })
  assert.equal(location.href, before)
})
