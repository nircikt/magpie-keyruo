// OmniAI 视觉体系在 KeyRuo 上的回归锁：入口卡两行几何（宽输入 + 提交 / 次级动作）、
// zinc 令牌（同一 primary、8px 圆角、45% 禁用）、以及入口深链（?view=redeem&code=…）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { Script } from 'node:vm'
import { startRedeemUI } from '../src/redeem-ui.mjs'
for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'DUCKAI_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'duckai_proxy']) delete process.env[k]

const css = readFileSync(new URL('../ui/redeem.css', import.meta.url), 'utf8')
const entryHTML = readFileSync(new URL('../ui/redeem.html', import.meta.url), 'utf8')
const entryJS = readFileSync(new URL('../ui/redeem.js', import.meta.url), 'utf8')
const TOOLS = { redeem_code: { execute: async () => ({ success: true }) }, redeem_history: { execute: async () => ({ success: true, items: [] }) } }

test('入口卡采用 OmniAI 的两行几何：宽输入 + 提交，次级动作单独一行', () => {
  assert.match(entryHTML, /<body class="entry">/)
  assert.match(entryHTML, /<input id="code" type="password"[^>]*placeholder="输入兑换码">/)
  assert.match(entryHTML, /<button id="redeem" type="button" disabled>兑换<\/button>/)
  assert.match(entryHTML, /<div class="entry-actions">/)
  assert.match(entryHTML, /id="checkin"[^>]*class="linkbtn primary"/)
  assert.match(entryHTML, /<button id="open" type="button" class="ghost"/)
  // 两行网格与 omniai 同构：输入列可收缩、动作行跨列
  assert.match(css, /\.entry \.bar\{display:grid;grid-template-columns:minmax\(0,1fr\) auto/)
  assert.match(css, /\.entry \.entry-actions\{grid-column:1\/-1/)
})

test('样式沿用 OmniAI 的 zinc 令牌（同一 primary、8px 圆角、45% 禁用、暗色同族）', () => {
  assert.match(css, /--primary:#27272a/)
  assert.match(css, /--on-primary:#fafafa/)
  assert.match(css, /border-radius:8px/)
  assert.match(css, /button:disabled\{opacity:\.45/)
  assert.match(css, /@media\(prefers-color-scheme:dark\)/)
  assert.match(css, /--primary:#fafafa;--on-primary:#18181b/)
  // 旧的 27px/7px 圆角体系不得残留
  assert.doesNotMatch(css, /height:27px/)
  assert.doesNotMatch(css, /border-radius:7px/)
})

function entryHarness() {
  const make = (id) => ({ id, value: '', disabled: true, textContent: '', handlers: {}, addEventListener(type, fn) { this.handlers[type] = fn } })
  const elements = { code: make('code'), redeem: make('redeem'), checkin: make('checkin'), open: make('open'), status: make('status'), checkinHint: make('checkinHint') }
  const navigations = []
  new Script(entryJS).runInNewContext({
    document: { getElementById: (id) => elements[id] || null },
    location: { replace: (url) => navigations.push(url) },
    parent: { postMessage() {} },
    setTimeout,
    magpie: { ready: Promise.resolve(), context: { provider: { id: 'keyruo' } }, options: { get: async () => ({}) } },
    URL,
    encodeURIComponent,
  })
  return { elements, navigations }
}

test('入口「兑换」把兑换码带进面板深链，并从地址栏清走', async () => {
  const { elements, navigations } = entryHarness()
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(elements.redeem.disabled, true, '空输入时兑换不可点')
  elements.code.value = '  KR-TEST-1  '
  elements.code.oninput()
  assert.equal(elements.redeem.disabled, false)
  elements.redeem.onclick()
  assert.deepEqual(navigations, ['http://localhost:3499/?view=redeem&code=KR-TEST-1'])
})

test('入口空输入直接打开兑换视图，不猜端口也不带空 code', async () => {
  const { elements, navigations } = entryHarness()
  await new Promise((r) => setTimeout(r, 10))
  elements.redeem.disabled = false
  elements.redeem.onclick()
  assert.deepEqual(navigations, ['http://localhost:3499/?view=redeem'])
})

test('服务页承接深链：预填兑换码、聚焦，并把 code 从地址栏抹掉', { timeout: 10000 }, async (t) => {
  const svc = await startRedeemUI({ port: 0, readStore: () => ({}), tools: TOOLS })
  t.after(() => svc.close())
  const html = await fetch(`http://127.0.0.1:${svc.port}/?view=redeem&code=SEED-1234`).then((r) => r.text())
  const values = {}
  const replaced = []
  const el = (id) => (values[id] = values[id] || { id, value: '', disabled: false, textContent: '', focused: false, focus() { this.focused = true }, addEventListener() {} })
  const sandbox = {
    document: { getElementById: el, createElement: () => ({}), body: { getBoundingClientRect: () => ({ height: 300 }) } },
    parent: { postMessage() {} },
    ResizeObserver: class { observe() {} },
    URL,
    URLSearchParams,
    location: { href: `http://127.0.0.1:${svc.port}/?view=redeem&code=SEED-1234`, search: '?view=redeem&code=SEED-1234', pathname: '/', reload() {} },
    history: { replaceState: (_a, _b, url) => replaced.push(url) },
    fetch: async () => ({ ok: true, json: async () => ({ accounts: [] }) }),
  }
  new Script(/<script>([\s\S]*?)<\/script>/.exec(html)[1]).runInNewContext(sandbox)
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(values.code.value, 'SEED-1234', '兑换码必须预填')
  assert.equal(values.code.focused, true, '兑换视图要聚焦到兑换码')
  assert.deepEqual(replaced, ['/?view=redeem'], 'code 必须从地址栏抹掉，view 保留')
})
