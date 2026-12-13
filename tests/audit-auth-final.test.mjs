import test from 'node:test'
import assert from 'node:assert/strict'
import { panelRequest, fetchRedeemHistory, failureOf, pickApiKeys, panelSignIn } from '../src/panel.mjs'
import { createCatalogReader } from '../src/catalog.mjs'
import { createKeyRuoTools } from '../src/tools.mjs'
import { KeyRuoPlugin } from '../index.mjs'

const within = (p, ms = 200) => Promise.race([p, new Promise((_, reject) => { const t = setTimeout(() => reject(new Error('operation hung')), ms); t.unref() })])

test('panel deadline settles even when injected fetch ignores abort', async () => {
  const result = await within(panelRequest({ path: '/read', timeoutMs: 10, fetchImpl: () => new Promise(() => {}) }))
  assert.equal(result.timedOut, true)
})

test('catalog cached models cannot be mutated through nested returned metadata', async () => {
  let calls = 0
  const reader = createCatalogReader({ endpoint: 'https://fixture/models', fetchImpl: async () => { calls++; return Response.json({}) }, parse: () => ({ fixture: { capabilities: { input: { image: false } } } }) })
  const first = await reader.read('fixture-key')
  first.fixture.capabilities.input.image = true
  const second = await reader.readMany([{ key: 'fixture-key' }])
  assert.equal(second.models.fixture.capabilities.input.image, false)
  second.models.fixture.capabilities.input.image = true
  assert.equal((await reader.read('fixture-key')).fixture.capabilities.input.image, false)
  assert.equal(calls, 1)
})

test('empty history bare list is authoritative success', async () => {
  const out = await fetchRedeemHistory({ token: 'fixture', fetchImpl: async () => Response.json({ code: 0, data: [] }) })
  assert.equal(out.ok, true)
  assert.deepEqual(out.items, [])
})

test('history malformed non-list data is not a successful empty history', async () => {
  const out = await fetchRedeemHistory({ token: 'fixture', fetchImpl: async () => Response.json({ code: 0, data: { unexpected: 1 } }) })
  assert.equal(out.ok, false)
})

test('usage timeout cancels a body whose reader ignores fetch abort', async () => {
  let cancelled = false
  const plugin = await KeyRuoPlugin({}, { usageTimeoutMs: 10, fetch: async () => new Response(new ReadableStream({ pull() { return new Promise(() => {}) }, cancel() { cancelled = true } })) })
  const out = await within(plugin.auth.usage(async () => ({ key: 'fixture-key' })))
  assert.match(out.error, /timeout/)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(cancelled, true)
})

// ---- 超时旋钮溢出：setTimeout > 2^31-1 会被 Node 夹成 1ms，健康请求被误判超时 ----
test('panel timeout above 2^31-1 must not collapse to an immediate timeout', async () => {
  const out = await within(panelRequest({ path: '/read', timeoutMs: 2 ** 32, fetchImpl: () => new Promise(resolve => setTimeout(() => resolve(Response.json({ code: 0, data: { x: 1 } })), 20)) }), 1000)
  assert.equal(out.timedOut, false)
  assert.equal(out.httpStatus, 200)
})

test('usage timeout above 2^31-1 must not collapse to an immediate timeout', async () => {
  const plugin = await KeyRuoPlugin({}, { usageTimeoutMs: 2 ** 32, fetch: () => new Promise(resolve => setTimeout(() => resolve(Response.json({ balance: 7, unit: 'USD' })), 20)) })
  const out = await within(plugin.auth.usage(async () => ({ key: 'fixture-key' })), 1000)
  assert.equal(out.windows.length, 1)
  assert.equal(out.windows[0].balance, 7)
})

// ---- 取消穿透：fetch 忽略 signal 时调用方取消仍须即时定性 ----
test('panel external cancel settles even when fetch ignores abort', async () => {
  const ctrl = new AbortController()
  const p = panelRequest({ path: '/read', signal: ctrl.signal, fetchImpl: () => new Promise(() => {}) })
  setTimeout(() => ctrl.abort(), 10)
  const out = await within(p)
  assert.equal(out.aborted, true)
})

test('panel body hang is bounded by the deadline and the stream is cancelled', async () => {
  let cancelled = false
  const out = await within(panelRequest({
    path: '/read', timeoutMs: 15,
    fetchImpl: async () => new Response(new ReadableStream({ pull() { return new Promise(() => {}) }, cancel() { cancelled = true } })),
  }))
  assert.equal(out.timedOut, true)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(cancelled, true)
})

test('usage external cancel returns cancelled and stops the body reader', async () => {
  let cancelled = false
  const plugin = await KeyRuoPlugin({}, { fetch: async () => new Response(new ReadableStream({ pull() { return new Promise(() => {}) }, cancel() { cancelled = true } })) })
  const ctrl = new AbortController()
  const p = plugin.auth.usage(async () => ({ key: 'fixture-key' }), null, { signal: ctrl.signal })
  setTimeout(() => ctrl.abort(), 10)
  const out = await within(p)
  assert.equal(out.cancelled, true)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(cancelled, true)
})

// ---- 错误信封：200 + success:false 不得把余额伪装成可用卡片 ----
test('usage 200 failure envelope never renders a balance window', async () => {
  const plugin = await KeyRuoPlugin({}, { fetch: async () => Response.json({ code: 0, success: false, message: '维护中', balance: 99 }) })
  const out = await plugin.auth.usage(async () => ({ key: 'fixture-key' }))
  assert.deepEqual(out.windows, [])
  assert.equal(out.signIn, 'kept')
  assert.match(out.error, /维护中/)
})

test('usage 200 auth envelope marks the account expired', async () => {
  const plugin = await KeyRuoPlugin({}, { fetch: async () => Response.json({ code: 'INVALID_TOKEN', message: '会话无效' }) })
  const out = await plugin.auth.usage(async () => ({ key: 'fixture-key' }))
  assert.equal(out.signIn, 'expired')
})

// ---- 目录缓存：调用方取消不得毒化共享 inflight / 写失败缓存 ----
test('catalog caller cancel neither poisons the shared fetch nor caches a failure', async () => {
  let calls = 0
  let release
  const gate = new Promise(resolve => { release = resolve })
  const reader = createCatalogReader({
    endpoint: 'https://fixture/models',
    fetchImpl: async () => { calls++; await gate; return Response.json({}) },
    parse: () => ({ fixture: { id: 'fixture' } }),
  })
  const ctrl = new AbortController()
  const cancelled = reader.read('shared-key', { signal: ctrl.signal })
  const waiter = reader.read('shared-key')
  ctrl.abort()
  await assert.rejects(cancelled, error => error.name === 'AbortError')
  release()
  const models = await waiter
  assert.ok(models.fixture)
  assert.equal(calls, 1)
  assert.ok((await reader.read('shared-key')).fixture, 'cancel wrote a failure cache')
})

test('catalog mutation by one account cannot leak into another account', async () => {
  const reader = createCatalogReader({
    endpoint: 'https://fixture/models',
    fetchImpl: async () => Response.json({}),
    parse: () => ({ shared: { capabilities: { input: { image: false } } } }),
  })
  const a = await reader.readMany([{ key: 'account-a' }])
  a.models.shared.capabilities.input.image = true
  const b = await reader.readMany([{ key: 'account-b' }])
  assert.equal(b.models.shared.capabilities.input.image, false)
})

// ---- 历史列表形状与工具参数 ----
test('history wrapped empty list is authoritative success', async () => {
  const out = await fetchRedeemHistory({ token: 'fixture', fetchImpl: async () => Response.json({ code: 0, data: { items: [] } }) })
  assert.equal(out.ok, true)
  assert.deepEqual(out.items, [])
})

test('history tool surfaces a malformed list envelope instead of an empty success', async () => {
  const tools = createKeyRuoTools({
    fetchImpl: async () => Response.json({ code: 0, data: { unexpected: 1 } }),
    readStore: () => ({ keyruo: { key: 'sk-fixture', metadata: { panelToken: 'fixture-jwt' } } }),
  })
  const out = await tools.redeem_history.execute({})
  assert.equal(out.success, false)
  assert.deepEqual(out.items, [])
})

test('history tool limit ignores hostile objects and keeps the default', async () => {
  const seen = []
  const tools = createKeyRuoTools({
    fetchImpl: async (url) => { seen.push(String(url)); return Response.json({ code: 0, data: [] }) },
    readStore: () => ({ keyruo: { key: 'sk-fixture', metadata: { panelToken: 'fixture-jwt' } } }),
  })
  const out = await tools.redeem_history.execute({ limit: JSON.parse('{"toString":null,"valueOf":null}') })
  assert.equal(out.success, true)
  assert.equal(out.limit, 10)
  assert.match(seen[0], /page_size=10/)
})

test('panel envelope with a hostile code object never crashes the classifier', () => {
  const failure = failureOf({ httpStatus: 200, json: { code: JSON.parse('{"toString":null,"valueOf":null}'), data: { x: 1 } } })
  assert.equal(failure.code, 'MALFORMED_ENVELOPE')
})

// ---- 敌意 JSON：String() 对 {toString:null,valueOf:null} 抛 TypeError，绝不崩调用方 ----
const HOSTILE = () => JSON.parse('{"toString":null,"valueOf":null}')

test('pickApiKeys survives a hostile status object and keeps the usable key', () => {
  const keys = pickApiKeys([{ key: 'sk-fixture-key-0123456789', status: HOSTILE() }])
  assert.equal(keys.length, 1)
  assert.equal(keys[0].key, 'sk-fixture-key-0123456789')
})

test('panelSignIn survives hostile user fields without throwing', async () => {
  const out = await panelSignIn({
    inputs: { email: 'fx@example.test', password: 'pw' },
    fetchImpl: async (url) => String(url).endsWith('/auth/login')
      ? Response.json({ code: 0, data: { access_token: 'jwt', refresh_token: 'rt', user: { id: HOSTILE(), name: HOSTILE() } } })
      : Response.json({ code: 0, data: [{ key: 'sk-fixture-key-0123456789' }] }),
  })
  assert.equal(out.type, 'success')
  assert.equal(out.key, 'sk-fixture-key-0123456789')
})

test('tool account matching survives a hostile metadata.email without throwing', async () => {
  const tools = createKeyRuoTools({
    fetchImpl: async () => Response.json({ code: 0, data: [] }),
    readStore: () => ({ keyruo: { key: 'sk-fixture', metadata: { panelToken: 'jwt', email: HOSTILE() } } }),
  })
  const out = await tools.redeem_history.execute({ account: 'fx@example.test' })
  assert.equal(out.success, false)
  assert.equal(out.code, 'PANEL_SIGN_IN_REQUIRED')
})


