// Round-2 audit regressions: SSE preflight idle/abort, bounded error-body reads,
// abort-aware 200 JSON sniff. Real source imports, injected fetch, synthetic creds.
import { test } from "node:test"
import assert from "node:assert/strict"
import { createRelay } from "../src/relay.mjs"

const mkRelay = (fetchImpl, opts = {}) => createRelay({
  fetchImpl,
  getAuth: async () => ({ key: "k" }),
  tokenOf: (a) => a.key,
  getHeaders: () => ({ "user-agent": "test/1.0" }),
  idleMs: 60, ttfbMs: 2000, ...opts,
})
const post = (relay, signal) => relay("https://x/v1/chat/completions", {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ model: "fixture", messages: [] }), ...(signal ? { signal } : {}),
})
// A stream that never enqueues and never closes: models an upstream that stalls after headers.
const stallStream = () => new ReadableStream({ start() { /* intentionally idle */ } })
const sseStall = () => new Response(stallStream(), { status: 200, headers: { "content-type": "text/event-stream" } })
const jsonStall = (status) => new Response(stallStream(), { status, headers: { "content-type": "application/json" } })
const guard = async (p, ms = 1000) => {
  let timer
  try { return await Promise.race([p, new Promise((_, rej) => { timer = setTimeout(() => rej(new Error("HUNG: no response within guard")), ms) })]) }
  finally { clearTimeout(timer) }
}
const tick = () => new Promise((r) => setImmediate(r))

for (const [path, status] of [["chat/completions", 503], ["models", 401], ["chat/completions", 200]]) {
  test(`R2 ${path} ${status}: cancellation releases the upstream reader and returns 499`, async () => {
    let cancelled = 0
    const stream = new ReadableStream({ cancel() { cancelled++; return Promise.reject(new Error("cancel hook failed")) } })
    const relay = mkRelay(async () => new Response(stream, { status, headers: { "content-type": "application/json" } }))
    const ctrl = new AbortController()
    const p = relay(`https://x/v1/${path}`, { method: "GET", signal: ctrl.signal })
    await tick(); ctrl.abort()
    const res = await guard(p)
    assert.equal(res.status, 499)
    assert.equal(cancelled, 1)
    assert.equal(stream.locked, false)
  })
  test(`R2 ${path} ${status}: body timeout cancels the reader`, async () => {
    let cancelled = 0
    const stream = new ReadableStream({ cancel() { cancelled++ } })
    const relay = mkRelay(async () => new Response(stream, { status, headers: { "content-type": "application/json" } }))
    const res = await guard(relay(`https://x/v1/${path}`))
    assert.equal(res.status, status === 200 ? 504 : status)
    assert.equal(cancelled, 1)
    assert.equal(stream.locked, false)
  })
}

for (const flag of ["success", "ok"]) {
  test(`R2 JSON ${flag}:false is a real error, even without a business code`, async () => {
    const relay = mkRelay(async () => Response.json({ [flag]: false, message: "upstream operation failed" }))
    const res = await post(relay)
    assert.equal(res.status, 502)
    assert.equal((await res.json()).error.code, "upstream_error")
  })
}

test("R2 exact 64KiB error body stops without requesting a further byte", async () => {
  let cancelled = 0
  const stream = new ReadableStream({ start(c) { c.enqueue(new Uint8Array(65536).fill(97)) }, cancel() { cancelled++ } })
  const relay = mkRelay(async () => new Response(stream, { status: 502 }), { idleMs: 5000 })
  assert.equal((await guard(post(relay))).status, 502)
  assert.equal(cancelled, 1)
})

test("R2 successful JSON body idle budget renews on each chunk", async () => {
  let i = 0
  const pieces = ['{"data":', '"value"', '}']
  const stream = new ReadableStream({ async pull(c) {
    await new Promise(r => setTimeout(r, 30))
    if (i === pieces.length) c.close()
    else c.enqueue(new TextEncoder().encode(pieces[i++]))
  } })
  const res = await guard(post(mkRelay(async () => new Response(stream))))
  assert.equal(res.status, 200)
  assert.deepEqual(await res.json(), { data: "value" })
})

test("R2 GET retry backoff cancelled before next attempt sends zero extra requests", async () => {
  let calls = 0
  const ctrl = new AbortController()
  const relay = mkRelay(async () => { calls++; setTimeout(() => ctrl.abort(), 10); throw new Error("ECONNRESET") })
  const res = await guard(relay("https://x/v1/models", { signal: ctrl.signal }))
  assert.equal(res.status, 499)
  assert.equal(calls, 1)
})

test("R2 SSE preflight: upstream stalls after headers -> 504 within idle budget, not an infinite hang", async () => {
  const relay = mkRelay(async () => sseStall())
  const res = await guard(post(relay))
  assert.equal(res.status, 504)
  assert.equal(res.headers.get("x-magpie-error"), "1")
  assert.equal(res.headers.get("x-magpie-error-code"), "upstream_error")
})

test("R2 SSE preflight: host cancel during the stalled first event -> 499, not a hang or false green", async () => {
  const relay = mkRelay(async () => sseStall())
  const ctrl = new AbortController()
  const p = post(relay, ctrl.signal)
  await tick()
  ctrl.abort()
  const res = await guard(p)
  assert.equal(res.status, 499)
  assert.equal((await res.json()).error.code, "request_cancelled")
})

test("R2 SSE preflight: a healthy first event still streams through with the idle budget armed", async () => {
  const enc = new TextEncoder()
  const stream = new ReadableStream({
    start(c) {
      c.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n'))
      c.enqueue(enc.encode("data: [DONE]\n\n"))
      c.close()
    },
  })
  const relay = mkRelay(async () => new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }))
  const res = await guard(post(relay))
  assert.equal(res.status, 200)
  const text = await res.text()
  assert.ok(text.includes('"content":"hi"'))
  assert.ok(text.includes("[DONE]"))
})

test("R2 non-200 error body: upstream stalls the error body -> still returns the upstream status within idle budget", async () => {
  const relay = mkRelay(async () => jsonStall(503))
  const res = await guard(post(relay))
  assert.equal(res.status, 503)
  assert.equal((await res.json()).error.code, "upstream_error")
})

test("R2 non-200 error body: an oversized error body is truncated at 64KiB, not read without bound", async () => {
  const chunk = new Uint8Array(16 * 1024).fill(0x61)   // 'a'
  const stream = new ReadableStream({
    start(c) { for (let i = 0; i < 8; i++) c.enqueue(chunk) },   // 128KiB then stall (never close)
  })
  const relay = mkRelay(async () => new Response(stream, { status: 502, headers: { "content-type": "application/json" } }))
  const res = await guard(post(relay))
  assert.equal(res.status, 502)
  const body = await res.json()
  assert.ok(String(body.error.message).length <= 65536, "error message must be bounded by the 64KiB read cap")
})

test("R2 200 JSON sniff: host cancel while the success body stalls -> 499, not a partial 200", async () => {
  const relay = mkRelay(async () => jsonStall(200))
  const ctrl = new AbortController()
  const p = post(relay, ctrl.signal)
  await tick()
  ctrl.abort()
  const res = await guard(p)
  assert.equal(res.status, 499)
  assert.equal((await res.json()).error.code, "request_cancelled")
})

test("R2 200 JSON sniff: a complete success body is repacked intact (no compression headers)", async () => {
  const payload = { code: 0, data: { ok: true } }
  const relay = mkRelay(async () => new Response(JSON.stringify(payload), {
    status: 200, headers: { "content-type": "application/json", "content-encoding": "gzip", "content-length": "999" },
  }))
  const res = await guard(post(relay))
  assert.equal(res.status, 200)
  assert.equal(res.headers.get("content-encoding"), null)
  assert.equal(res.headers.get("content-length"), null)
  assert.deepEqual(await res.json(), payload)
})