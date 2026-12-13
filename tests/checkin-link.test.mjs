// The provider panel is a sandbox iframe: window.open is blocked, and navigating it to
// t.me lands on a frame-banned blank page (the 0.3.6 "签到卡住" report). Check-in now goes
// through the loopback service, which launches Telegram via the OS shell.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { Script } from 'node:vm'
import { startRedeemUI } from '../src/redeem-ui.mjs'
for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'DUCKAI_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'duckai_proxy']) delete process.env[k]

const CHECKIN_URL = 'https://t.me/keyruobot'
const entryHTML = readFileSync(new URL('../ui/redeem.html', import.meta.url), 'utf8')
const entryJS = readFileSync(new URL('../ui/redeem.js', import.meta.url), 'utf8')
const TOOLS = { redeem_code: { execute: async () => ({ success: true }) }, redeem_history: { execute: async () => ({ success: true, items: [] }) } }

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
  const svc = await startRedeemUI({ port: 0, readStore: () => ({}), tools: TOOLS })
  t.after(() => svc.close())
  const html = await fetch(`http://127.0.0.1:${svc.port}/`).then((r) => r.text())
  const anchor = anchorOf(html)
  assert.match(anchor, new RegExp(`href="${CHECKIN_URL}"`))
  assert.match(anchor, /rel="noopener noreferrer"/)
  // controls() disables busy widgets; the check-in entry must not be part of that set.
  const controls = /function controls\(\)\{([\s\S]*?)\}\n/.exec(html)[1]
  assert.ok(!controls.includes('checkin'), 'check-in entry must not be disabled while busy')
})

function entryHarness(options = {}, { delayMs = 0 } = {}) {
  const listeners = {}
  const element = (id) => ({
    id,
    textContent: '',
    disabled: false,
    addEventListener(type, fn) { listeners[`${id}:${type}`] = fn },
  })
  const elements = { checkin: element('checkin'), checkinHint: element('checkinHint'), open: element('open'), status: element('status') }
  const navigations = []
  const location = { href: '', replace(url) { navigations.push(url) } }
  new Script(entryJS).runInNewContext({
    document: { getElementById: (id) => elements[id] || null },
    location,
    parent: { postMessage() {} },
    magpie: { ready: Promise.resolve(), context: { provider: { id: 'keyruo' } }, options: { get: async () => { if (delayMs) await new Promise((r) => setTimeout(r, delayMs)); return options } } },
    URL,
  })
  return { listeners, elements, location, navigations }
}

test('entry check-in click routes through the loopback check-in page, never to t.me', async () => {
  const { listeners, navigations } = entryHarness()
  await new Promise((r) => setTimeout(r, 10))
  listeners['checkin:click']({ preventDefault() {} })
  assert.deepEqual(navigations, ['http://localhost:3499/checkin'])
  assert.ok(!navigations.some((url) => url.includes('t.me')), 'the sandbox iframe must not navigate to a frame-banned page')
})

test('entry check-in click before options resolve never guesses a port', async () => {
  const { listeners, elements, navigations } = entryHarness({ uiPort: 4123 }, { delayMs: 40 })
  listeners['checkin:click']({ preventDefault() {} })
  assert.deepEqual(navigations, [], 'an early click must not navigate to the default port')
  assert.match(elements.checkinHint.textContent, /正在初始化/)
  await new Promise((r) => setTimeout(r, 80))
  listeners['checkin:click']({ preventDefault() {} })
  assert.deepEqual(navigations, ['http://localhost:4123/checkin'])
})

test('entry check-in with the service disabled or an invalid port offers the manual address', async () => {
  for (const options of [{ ui: false }, { uiPort: 'bad' }, { uiPort: 70000 }]) {
    const { listeners, elements, navigations } = entryHarness(options)
    await new Promise((r) => setTimeout(r, 10))
    listeners['checkin:click']({ preventDefault() {} })
    assert.deepEqual(navigations, [], `no dead-port navigation for ${JSON.stringify(options)}`)
    assert.match(elements.checkinHint.textContent, /https:\/\/t\.me\/keyruobot/)
  }
})

test('entry check-in click honours the configured uiPort', async () => {
  const { listeners, navigations } = entryHarness({ uiPort: 4123 })
  await new Promise((r) => setTimeout(r, 10))
  listeners['checkin:click']({ preventDefault() {} })
  assert.deepEqual(navigations, ['http://localhost:4123/checkin'])
})

test('GET /checkin serves a page only: an unauthenticated GET must never launch', { timeout: 10000 }, async (t) => {
  let launched = 0
  const svc = await startRedeemUI({ port: 0, readStore: () => ({}), tools: TOOLS, openCheckin: () => { launched += 1; return true } })
  t.after(() => svc.close())
  const res = await fetch(`http://127.0.0.1:${svc.port}/checkin`)
  const html = await res.text()
  assert.equal(res.status, 200)
  assert.equal(launched, 0, 'a side-effect-free GET is what stops <img>/no-cors CSRF')
  assert.match(html, /正在唤起 Telegram 机器人/)
  assert.match(html, new RegExp(CHECKIN_URL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  assert.match(html, /const TOKEN="[0-9a-f]{64}"/)
  assert.ok(!/location\.(replace|assign)|location\.href\s*=/.test(html), 'the check-in page must not navigate itself')
  // Repeated cross-site subresource-style GETs stay inert.
  for (let i = 0; i < 3; i++) {
    await fetch(`http://127.0.0.1:${svc.port}/checkin`, { headers: { origin: 'https://evil.example', 'sec-fetch-dest': 'image', 'sec-fetch-mode': 'no-cors' } })
  }
  assert.equal(launched, 0)
})

test('check-in page auto-posts with its own token and launches exactly once', { timeout: 10000 }, async (t) => {
  let launched = 0
  const svc = await startRedeemUI({ port: 0, readStore: () => ({}), tools: TOOLS, openCheckin: () => { launched += 1; return true } })
  t.after(() => svc.close())
  const html = await fetch(`http://127.0.0.1:${svc.port}/checkin`).then((r) => r.text())
  const msg = { textContent: '' }
  const origin = `http://127.0.0.1:${svc.port}`
  const sandbox = {
    document: { referrer: `${origin}/`, getElementById: () => msg, body: { getBoundingClientRect: () => ({ height: 200 }) } },
    parent: { postMessage() {} },
    ResizeObserver: class { observe() {} },
    URL,
    location: { href: `${origin}/checkin`, origin },
    fetch: (url, init) => fetch(url, { ...init, headers: { ...init.headers, origin } }),
  }
  new Script(/<script>([\s\S]*?)<\/script>/.exec(html)[1]).runInNewContext(sandbox)
  await new Promise((r) => setTimeout(r, 150))
  assert.equal(launched, 1)
  assert.match(msg.textContent, /已唤起 Telegram 机器人/)
})

test('check-in page refuses to launch when a foreign page navigated here', { timeout: 10000 }, async (t) => {
  let launched = 0
  const svc = await startRedeemUI({ port: 0, readStore: () => ({}), tools: TOOLS, openCheckin: () => { launched += 1; return true } })
  t.after(() => svc.close())
  const html = await fetch(`http://127.0.0.1:${svc.port}/checkin`).then((r) => r.text())
  const origin = `http://127.0.0.1:${svc.port}`
  for (const referrer of ['https://evil.example/attack', '', 'http://127.0.0.1:9/']) {
    const msg = { textContent: '' }
    const sandbox = {
      document: { referrer, getElementById: () => msg, body: { getBoundingClientRect: () => ({ height: 200 }) } },
      parent: { postMessage() {} },
      ResizeObserver: class { observe() {} },
      URL,
      location: { href: `${origin}/checkin`, origin },
      fetch: (url, init) => fetch(url, { ...init, headers: { ...init.headers, origin } }),
    }
    new Script(/<script>([\s\S]*?)<\/script>/.exec(html)[1]).runInNewContext(sandbox)
    await new Promise((r) => setTimeout(r, 100))
    assert.match(msg.textContent, /请从兑换页点击「每日签到」/, `referrer ${JSON.stringify(referrer)} must not launch`)
  }
  assert.equal(launched, 0, 'a top-level navigation from a remote page must not open Telegram')
})

test('POST /api/checkin is token-gated and launches the fixed bot only', { timeout: 10000 }, async (t) => {
  let launched = 0
  const svc = await startRedeemUI({ port: 0, readStore: () => ({}), tools: TOOLS, openCheckin: () => { launched += 1; return true } })
  t.after(() => svc.close())
  const page = await fetch(`http://127.0.0.1:${svc.port}/`).then((r) => r.text())
  const token = /const TOKEN="([0-9a-f]{64})"/.exec(page)[1]
  const denied = await fetch(`http://127.0.0.1:${svc.port}/api/checkin`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
  assert.equal(denied.status, 403)
  assert.equal(launched, 0)
  const ok = await fetch(`http://127.0.0.1:${svc.port}/api/checkin`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-keyruo-ui-token': token, origin: `http://127.0.0.1:${svc.port}` },
    body: JSON.stringify({ url: 'https://example.com/elsewhere' }),
  })
  assert.equal(ok.status, 200)
  assert.deepEqual(await ok.json(), { success: true, url: CHECKIN_URL })
  assert.equal(launched, 1, 'client-supplied URLs must not add launches')
})

async function serviceHarness() {
  const svc = await startRedeemUI({ port: 0, readStore: () => ({}), tools: TOOLS })
  const html = await fetch(`http://127.0.0.1:${svc.port}/`).then((r) => r.text())
  const listeners = {}
  const ids = ['account', 'code', 'redeem', 'lookup', 'reload', 'status', 'history', 'hint', 'checkin']
  const elements = Object.fromEntries(ids.map((id) => [id, {
    id, value: '', disabled: false, textContent: '', attrs: {},
    setAttribute(name, value) { this.attrs[name] = value },
    getAttribute(name) { return this.attrs[name] ?? null },
    removeAttribute(name) { delete this.attrs[name] },
    replaceChildren() {}, append() {},
    addEventListener(type, fn) { listeners[`${id}:${type}`] = fn },
  }]))
  const calls = []
  const location = { href: `http://localhost:${svc.port}/`, reload() {} }
  const sandbox = {
    document: { getElementById: (id) => elements[id] || null, createElement: () => ({}), body: { getBoundingClientRect: () => ({ height: 200 }) } },
    parent: { postMessage() {} },
    ResizeObserver: class { observe() {} },
    URL,
    location,
    fetch: async (url, init) => {
      calls.push({ url: String(url), init })
      if (String(url).endsWith('/accounts')) return { ok: true, json: async () => ({ accounts: [] }) }
      return { ok: true, json: async () => ({ success: true, items: [] }) }
    },
  }
  new Script(/<script>([\s\S]*?)<\/script>/.exec(html)[1]).runInNewContext(sandbox)
  await new Promise((r) => setTimeout(r, 10))
  return { svc, listeners, elements, location, calls }
}

test('served page check-in click posts to the service and keeps the page in place', { timeout: 10000 }, async (t) => {
  const { svc, listeners, elements, location, calls } = await serviceHarness()
  t.after(() => svc.close())
  const before = location.href
  await listeners['checkin:click']({ preventDefault() {} })
  assert.equal(location.href, before)
  const post = calls.find((c) => c.url.endsWith('/api/checkin'))
  assert.ok(post, 'the click must reach the service')
  assert.equal(post.init.method, 'POST')
  assert.equal(post.init.headers['x-keyruo-ui-token'].length, 64)
  assert.match(elements.status.textContent, /已唤起 Telegram 机器人/)
  assert.match(elements.status.textContent, /t\.me\/keyruobot/)
})
