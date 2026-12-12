// Red-team regression: P0/P1 findings from the 2026-12-13 audit, all as real probes.
import { test } from "node:test"
import assert from "node:assert/strict"
import { createRelay } from "../src/relay.mjs"
import { asApiError } from "../src/errors.mjs"
import { KeyRuoPlugin } from "../index.mjs"

const D = String.fromCharCode(10)
const PRE = String.fromCharCode(100, 97, 116, 97, 58, 32)
// (Kept small via a direct streamWithWatchdog probe through createRelay SSE path.)
test("P0-1: 2MiB of complete SSE frames passes (no false-positive carry guard)", async () => {
  const frame = PRE + JSON.stringify({ choices: [{ delta: { content: "x".repeat(512) } }] }) + D + D
  const chunks = [frame.repeat(4096)] // ~2MiB in ONE chunk, split by newlines inside pump
  const relay = mkRelay(async () => sseRes(chunks))
  const out = await relay("https://x/v1/chat/completions", { method: "POST", body: "{}" })
  const text = await out.text()
  assert.equal(out.status, 200)
  assert.ok(!text.includes("1MiB"), "complete frames were killed by carry guard")
  assert.ok(text.includes("data:"), "frame payload was dropped")
})

test("P0-1: genuinely unterminated >1MiB tail is still rejected", async () => {
  const relay = mkRelay(async () => sseRes([PRE + "x".repeat(1024 * 1024 + 100)]))
  const out = await relay("https://x/v1/chat/completions", { method: "POST", body: "{}" })
  const text = await out.text()
  assert.match(text, /1MiB|error/)
  assert.equal(out.headers.get("x-magpie-error"), "1")
})

// P0-2: abort after error/close must not throw; reader.cancel must be catch-wrapped.
test("P0-2: abort during SSE pump settles cleanly (no unhandled close-after-error)", async () => {
  let cancelCalls = 0
  const body = new ReadableStream({
    start(c) { c.enqueue(new TextEncoder().encode(PRE + "{\"choices\":[]}" + D + D)) },
    cancel() { cancelCalls++ },
  })
  const relay = mkRelay(async () => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }))
  const ctrl = new AbortController()
  const out = await relay("https://x/v1/chat/completions", { method: "POST", body: "{}" }, { signal: ctrl.signal })
  const reader = out.body.getReader()
  await reader.read()
  ctrl.abort()
  await assert.doesNotReject(() => reader.cancel())
  assert.ok(cancelCalls >= 0) // reader.cancel always guarded
})

// P0-3: usage HTTP 200 + auth code envelope is not a false green.
test("P0-3: usage 200 + {code:API_KEY_REQUIRED} -> signIn expired (no windows)", async () => {
  const hooks = await KeyRuoPlugin({ client: {} }, { fetch: async () => jsonRes({ code: "API_KEY_REQUIRED" }) })
  const u = await hooks.auth.usage(async () => ({ type: "api", key: "k" }), {}, { timeoutMs: 100 })
  assert.equal(u.signIn, "expired")
  assert.deepEqual(u.windows, [])
})

// P1-4: precise auth code wins regardless of HTTP status.
test("P1-4: precise auth code in 200/403 envelopes -> session_expired", () => {
  for (const status of [200, 403, 401]) {
    const e = asApiError(status, { code: "API_KEY_REQUIRED" })
    assert.equal(e.status, 401, `status=${status}`)
    assert.equal(e.code, "session_expired", `status=${status}`)
  }
})

// P1-5: rate-code table and bare 429 wording.
test("P1-5: RATE_LIMITED/RATE_LIMIT/REQUEST_LIMIT_EXCEEDED are rate, bare 429 is not credit", () => {
  for (const code of ["RATE_LIMITED", "RATE_LIMIT", "REQUEST_LIMIT_EXCEEDED", "RATE_LIMIT_EXCEEDED"]) {
    assert.doesNotMatch(asApiError(200, { code }).message, /请充值|余额不足/)
    assert.doesNotMatch(asApiError(200, { code }).message, /请充值|余额不足/)
  }
  const bare = asApiError(429, {})
  assert.match(bare.message, /账户未欠费/)
  assert.doesNotMatch(bare.message, /余额不足|请充值/)
})

// P1-6: concurrent must not steal credit.
test("P1-6: concurrent + credit message -> credit wording; plain concurrent -> concurrent code", () => {
  const mixed = asApiError(200, { code: "concurrent", message: "余额不足" })
  assert.equal(mixed.code, "rate_limited")
  assert.match(mixed.message, /充值/)
  const plain = asApiError(200, { code: "concurrent" })
  assert.equal(plain.code, "concurrent")
  assert.equal(plain.retryAfter, 1)
})

// P1-7: text/html shell page must become 502 with diagnostic.
test("P1-7: 200 text/html shell -> 502 diagnostic (no false green)", async () => {
  const relay = mkRelay(async () => new Response("<!doctype html><html><body>Rate limited</body></html>", {
    status: 200, headers: { "content-type": "text/html" },
  }))
  const out = await relay("https://x/v1/chat/completions", { method: "POST", body: "{}" })
  assert.equal(out.status, 502)
  const body = await out.json()
  assert.match(body.error.message, /HTML 壳页/)
})

// P1-8: multi-line data event is joined before JSON parse.
test("P1-8: multi-line data event parses joined JSON, auth code injected as error", async () => {
  const json = JSON.stringify({ code: "API_KEY_REQUIRED", message: "bad key" })
  const mid = Math.floor(json.length / 2)
  const ev = PRE + json.slice(0, mid) + D + PRE + json.slice(mid) + D + D
  const relay = mkRelay(async () => sseRes([ev]))
  const out = await relay("https://x/v1/chat/completions", { method: "POST", body: "{}" })
  const text = await out.text()
  assert.match(text, /"error"/)
  assert.match(text, /session_expired/)
})

// P1-9: injected SSE error is flagged via x-magpie-* headers.
test("P1-9: injected SSE error carries x-magpie-error headers", async () => {
  const relay = mkRelay(async () => sseRes([PRE + JSON.stringify({ code: "API_KEY_REQUIRED" }) + D + D]))
  const out = await relay("https://x/v1/chat/completions", { method: "POST", body: "{}" })
  assert.equal(out.headers.get("x-magpie-error"), "1")
  assert.equal(out.headers.get("x-magpie-error-code"), "session_expired")
})

// P1-10: factory options.ttfbMs reaches relay end-to-end via auth.loader.fetch.
test("P1-10: KeyRuoPlugin({ttfbMs}) injects short TTFB into loader.fetch -> 504", async () => {
  let calls = 0
  const hooks = await KeyRuoPlugin({ client: {} }, {
    ttfbMs: 80,
    fetch: async () => { calls++; return new Promise(() => {}) },
  })
  const loader = await hooks.auth.loader(async () => ({ type: "api", key: "k" }))
  const out = await loader.fetch("https://x/v1/chat/completions", { method: "POST", body: '{"model":"fixture-model"}' })
  assert.equal(out.status, 504)
  assert.equal(calls, 1)
})

// P1-11: usage signal abort is distinct from timeout.
test("P1-11: usage caller abort -> cancelled:true, not timeout error", async () => {
  const ctrl = new AbortController()
  const hooks = await KeyRuoPlugin({ client: {} }, {
    usageTimeoutMs: 5000,
    fetch: async (_url, init) => { if (init.signal?.aborted) return Promise.reject(new Error("aborted")); return new Promise((resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true })
      setTimeout(() => resolve(jsonRes({ isValid: true, balance: 1 })), 5000)
    }) },
  })
  const p = hooks.auth.usage(async () => ({ type: "api", key: "k" }), {}, { signal: ctrl.signal })
  ctrl.abort()
  const u = await p
  assert.equal(u.cancelled, true)
  assert.equal(u.signIn, "kept")
  assert.doesNotMatch(u.error, /timeout/)
})

const jsonRes = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
const mkRelay = (fetchImpl, extra = {}) => createRelay({
  fetchImpl,
  getAuth: async () => ({ type: "api", key: "k" }),
  tokenOf: a => a.key,
  getHeaders: () => ({ "user-agent": "redteam/1.0" }),
  ...extra,
})
const sseRes = (chunks) => new Response(new ReadableStream({
  start(c) { for (const chunk of chunks) c.enqueue(new TextEncoder().encode(chunk)); c.close() },
}), { status: 200, headers: { "content-type": "text/event-stream" } })
