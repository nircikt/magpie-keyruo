// 运行时层真实测试 —— 直接 import createRelay / createCatalogReader（不是重抄表达式）
import { test } from "node:test"
import assert from "node:assert/strict"
import { createRelay } from "../src/relay.mjs"
import { createCatalogReader } from "../src/catalog.mjs"

const auth = { type: "api", key: "k-test" }
const mkRelay = (fetchImpl, extra = {}) => createRelay({
  fetchImpl,
  getAuth: async () => auth,
  tokenOf: (a) => a.key,
  getHeaders: () => ({ "user-agent": "magpie-test/1.0" }),
  ...extra,
})
const jsonRes = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { "content-type": "application/json" },
})

// ---- F3：HTTP 200 里的业务码，必须按"值"判断，不能直接当 error ----
test("F3 真实实现：200 + code:200/0/success 不误判错误", async () => {
  for (const code of [200, 0, "success", "OK", undefined]) {
    const payload = { data: { ok: true }, ...(code === undefined ? {} : { code }) }
    const relay = mkRelay(async () => jsonRes(payload))
    const out = await relay("https://api.example/v1/chat/completions", {
      method: "POST", body: JSON.stringify({ stream: false, messages: [] }),
    })
    assert.equal(out.status, 200, `code=${code} 被误判为非 200`)
    assert.deepEqual(await out.json(), payload)
  }
})

test("F3 真实实现：200 + 真业务错误码 → OpenAI 形状 404/429", async () => {
  const relay = mkRelay(async () => jsonRes({ code: "model_not_found", message: "no such model" }))
  const out = await relay("https://api.example/v1/chat/completions", {
    method: "POST", body: JSON.stringify({ stream: false }),
  })
  assert.equal(out.status, 404)
  const body = await out.json()
  assert.equal(body.error.code, "model_unavailable")
})

test("F3 真实实现：非 200 归一（模型级 403 → 404）", async () => {
  const relay = mkRelay(async () => jsonRes({ code: "not_entitled", message: "no entitlement" }, 403))
  const out = await relay("https://api.example/v1/chat/completions", { method: "POST", body: "{}" })
  assert.equal(out.status, 404)
})

// ---- 流式：200 SSE 不读 body，直接透传并能正常读出全部 chunk ----
test("流式 200：body 完整可读，且内容长度头被删", async () => {
  const chunks = ["data: {\"a\":1}\n\n", "data: {\"a\":2}\n\n", "data: [DONE]\n\n"]
  const relay = mkRelay(async () => new Response(new ReadableStream({
    start(c) { for (const ch of chunks) c.enqueue(new TextEncoder().encode(ch)); c.close() },
  }), { status: 200, headers: { "content-type": "text/event-stream", "content-length": "999" } }))
  const out = await relay("https://api.example/v1/chat/completions", {
    method: "POST", body: JSON.stringify({ stream: true }),
  })
  assert.equal(out.status, 200)
  assert.equal(out.headers.get("content-length"), null, "改写流式 body 必须删 content-length")
  const text = await out.text()
  for (const ch of chunks) assert.ok(text.includes(ch.trim()))
})

// ---- bodyToText 多类型：Uint8Array / ArrayBuffer 的 stream:true 都要识别 ----
test("复核回归：二进制 body 的 stream:true 也走流式路径", async () => {
  for (const body of [
    JSON.stringify({ stream: true }),
    new TextEncoder().encode(JSON.stringify({ stream: true })),
    new TextEncoder().encode(JSON.stringify({ stream: true })).buffer,
  ]) {
    let readCount = 0
    const relay = mkRelay(async () => new Response(new ReadableStream({
      start(c) { readCount++; c.enqueue(new TextEncoder().encode("data: {\"x\":1}\n\n")); c.close() },
    }), { status: 200, headers: { "content-type": "text/event-stream" } }))
    const out = await relay("https://api.example/v1/chat/completions", { method: "POST", body })
    assert.equal(out.status, 200)
    assert.equal(readCount, 1)
    await out.body.cancel() // This assertion-only consumer deliberately abandons the stream.
  }
})

// ---- TTFB 看门狗清理：fetch 先返回时 timer 不残留（用 unref 计数间接验证） ----
test("复核回归：fetch 先返回时 ttfb watchdog 不残留 timer", async (t) => {
  const origSetTimeout = globalThis.setTimeout
  const origClearTimeout = globalThis.clearTimeout
  let set = 0, cleared = 0
  globalThis.setTimeout = (...a) => { set++; return origSetTimeout(...a) }
  globalThis.clearTimeout = (id) => { cleared++; return origClearTimeout(id) }
  t.after(() => { globalThis.setTimeout = origSetTimeout; globalThis.clearTimeout = origClearTimeout })
  const relay = mkRelay(async () => jsonRes({ ok: true }))
  await relay("https://api.example/v1/chat/completions", { method: "POST", body: "{}" })
  // 一次 rawFetch：TTFB timer 1 个；成功路径必清；网络重试 300ms timer 不走（成功）
  assert.ok(cleared >= 1, `timer 未清理 set=${set} cleared=${cleared}`)
})

// ---- catalog：账号隔离 / 失败短 TTL / inflight 去重 / 静态兜底 ----
test("G9 真实实现：不同 token 的目录互不串号", async () => {
  const seen = []
  const reader = createCatalogReader({
    fetchImpl: async (url, init) => {
      const token = init.headers.authorization
      seen.push(token)
      return jsonRes({ data: [{ id: `${token}-only-model`, name: "X" }] })
    },
    endpoint: "https://api.example/v1/models",
    parse: (j) => Object.fromEntries(j.data.map((m) => [m.id, { id: m.id, name: m.name }])),
  })
  const a = await reader.read("tok-A")
  const b = await reader.read("tok-B")
  assert.ok(Object.keys(a).some((k) => k.includes("tok-A")), `A 账号目录串号: ${Object.keys(a)}`)
  assert.ok(Object.keys(b).some((k) => k.includes("tok-B")), `B 账号目录串号: ${Object.keys(b)}`)
  assert.ok(!Object.keys(a).some((k) => k.includes("tok-B")), "A 的目录里混进了 B 的私有模型")
  assert.equal(new Set(seen).size, 2)
})

test("catalog 真实实现：TTL 内命中缓存，不再打上游", async () => {
  let calls = 0
  const reader = createCatalogReader({
    fetchImpl: async () => { calls++; return jsonRes({ data: [{ id: "m1", name: "M1" }] }) },
    endpoint: "https://api.example/v1/models",
    parse: (j) => Object.fromEntries(j.data.map((m) => [m.id, m])),
  })
  await reader.read("tok-1")
  await reader.read("tok-1")
  assert.equal(calls, 1)
})

test("catalog 真实实现：失败回退静态兜底（非空）", async () => {
  const reader = createCatalogReader({
    fetchImpl: async () => new Response("boom", { status: 503 }),
    endpoint: "https://api.example/v1/models",
    parse: (j) => j,
  })
  const models = await reader.read("tok-fail")
  assert.ok(Object.keys(models).length > 0, "失败必须回退静态模型表")
})

test("catalog 真实实现：并发同 token 只打一次上游（inflight 去重）", async () => {
  let calls = 0
  const reader = createCatalogReader({
    fetchImpl: async () => {
      calls++
      await new Promise((r) => setTimeout(r, 30))
      return jsonRes({ data: [{ id: "m1", name: "M1" }] })
    },
    endpoint: "https://api.example/v1/models",
    parse: (j) => Object.fromEntries(j.data.map((m) => [m.id, m])),
  })
  await Promise.all([reader.read("tok-conc"), reader.read("tok-conc"), reader.read("tok-conc")])
  assert.equal(calls, 1)
})
