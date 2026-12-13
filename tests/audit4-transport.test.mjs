// Round-4 transport audit: MIME essence vs parameter substring, hostile JSON
// code/message coercion, framing/hop-by-hop header smuggling, TTFB/abort late
// body cleanup, Request/init merge, large-body losslessness. Real source imports,
// injected fetch, synthetic creds, bounded guards, zero real network.
// Runs directly on HEAD 97bcf90 as red evidence (no new helper imports).
import { test } from "node:test"
import assert from "node:assert/strict"
import { createRelay } from "../src/relay.mjs"
import { isAuthCode, isCreditCode, isModelCode, asApiError, messageTextOf, retryAfterSeconds } from "../src/errors.mjs"
import { isAbortError, raceAbort, abortError } from "../src/abort.mjs"

for (const k of ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "DUCKAI_PROXY"]) process.env[k] = ""

const enc = new TextEncoder()
const URL_CHAT = "https://api.keyruo.invalid/v1/chat/completions"
const chatInit = { method: "POST", body: JSON.stringify({ model: "fixture", messages: [] }), headers: { "content-type": "application/json" } }
const ADV = JSON.parse('{"toString":null,"valueOf":null}') // JSON.parse can produce this; String() throws TypeError

const mkRelay = (fetchImpl, opts = {}) => createRelay({
  fetchImpl,
  getAuth: async () => ({ key: "sk-" + "a".repeat(32) }),
  tokenOf: (a) => a.key,
  getHeaders: () => ({ "user-agent": "audit4/1.0" }),
  idleMs: 300, ttfbMs: 2000, ...opts,
})
const resOf = (body, headers = {}, status = 200) => new Response(body, { status, headers })
const jsonRes = (obj, headers = {}, status = 200) => resOf(JSON.stringify(obj), { "content-type": "application/json", ...headers }, status)
const sseRes = (text, headers = {}) => resOf(enc.encode(text), { "content-type": "text/event-stream", ...headers })
const bounded = async (p, ms = 1500) => {
  let t
  try { return await Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error("HUNG: test deadline")), ms) })]) }
  finally { clearTimeout(t) }
}
const tick = () => new Promise((r) => setImmediate(r))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const stallStream = (onCancel) => new ReadableStream({ start() { /* idle */ }, cancel() { onCancel?.() } })

// ---- D1/D2/D3: MIME essence, not parameter substring -------------------------
test("D1 binary misroute: application/json; profile=image error envelope must NOT pass as binary 200", async () => {
  const relay = mkRelay(async () => jsonRes({ code: "invalid_api_key", message: "api key invalid" }, { "content-type": 'application/json; profile="image/png"' }))
  const out = await bounded(relay(URL_CHAT, chatInit))
  assert.equal(out.status, 401, "parameter substring 'image' routed a JSON auth error to binary passthrough")
})

test("D2 SSE misroute: text/plain; note=text/event-stream JSON error must NOT pass as SSE 200", async () => {
  const relay = mkRelay(async () => resOf(JSON.stringify({ error: "bad gateway" }), { "content-type": 'text/plain; note="text/event-stream"' }))
  const out = await bounded(relay(URL_CHAT, chatInit))
  assert.notEqual(out.status, 200, "parameter substring 'text/event-stream' routed a JSON error to SSE passthrough")
})

test("D3 HTML false positive: text/plain; x=text/html success body must stay 200 lossless", async () => {
  const relay = mkRelay(async () => resOf("hello world", { "content-type": 'text/plain; x-note="text/html"' }))
  const out = await bounded(relay(URL_CHAT, chatInit))
  assert.equal(out.status, 200, "parameter substring 'text/html' turned a plain success into a 502 shell-page error")
  assert.equal(await out.text(), "hello world")
})

// ---- D4/D5/D6/D14: hostile JSON code/message coercion -----------------------
test("D4a hostile code object in 200 JSON (no message): fail-closed error, not 200 escape", async () => {
  const relay = mkRelay(async () => jsonRes({ code: ADV }))
  const out = await bounded(relay(URL_CHAT, chatInit))
  assert.notEqual(out.status, 200, "String(code) TypeError was swallowed and the error envelope escaped as 200")
  assert.equal((await out.json()).error.code, "upstream_error")
})

test("D4b hostile code object in 200 JSON with auth message: still升格 401", async () => {
  const relay = mkRelay(async () => jsonRes({ code: ADV, message: "api key invalid" }))
  const out = await bounded(relay(URL_CHAT, chatInit))
  assert.equal(out.status, 401)
})

test("D5 hostile message object in SSE first frame with valid auth code: 401, not TypeError 502", async () => {
  const frame = JSON.stringify({ code: "invalid_api_key", message: ADV })
  const relay = mkRelay(async () => sseRes("data: " + frame + "\n\n"))
  const out = await bounded(relay(URL_CHAT, chatInit))
  assert.equal(out.status, 401, "adversarial message object crashed classification into a 502 TypeError")
  assert.equal(out.headers.get("x-magpie-error"), "1")
})

test("D6 hostile code object alone in SSE first frame: clean 502 upstream_error, no internal leak", async () => {
  const frame = JSON.stringify({ code: ADV })
  const relay = mkRelay(async () => sseRes("data: " + frame + "\n\n"))
  const out = await bounded(relay(URL_CHAT, chatInit))
  assert.equal(out.status, 502)
  const body = await out.json()
  assert.equal(body.error.code, "upstream_error")
  assert.doesNotMatch(JSON.stringify(body), /Cannot convert|primitive value/, "internal TypeError text leaked to the client")
})

test("D14 hostile message object in SSE steady-state frame: clean injected error, no TypeError text", async () => {
  const ok = JSON.stringify({ choices: [{ delta: { content: "hi" } }] })
  const bad = JSON.stringify({ code: "invalid_api_key", message: ADV })
  const stream = new ReadableStream({ start(c) { c.enqueue(enc.encode("data: " + ok + "\n\n")); c.enqueue(enc.encode("data: " + bad + "\n\n")); c.close() } })
  const relay = mkRelay(async () => resOf(stream, { "content-type": "text/event-stream" }))
  const out = await bounded(relay(URL_CHAT, chatInit))
  assert.equal(out.status, 200)
  const text = await bounded(out.text())
  assert.match(text, /"type":"upstream_error"/)
  assert.doesNotMatch(text, /Cannot convert|primitive value/)
})

// ---- D12/D13: errors.mjs public classifiers are hostile-input safe ----------
test("D12 isAuthCode/isCreditCode/isModelCode tolerate hostile message objects (index usage path)", () => {
  assert.equal(isAuthCode("invalid_api_key", ADV), true)
  assert.equal(isCreditCode("insufficient_balance", ADV), true)
  assert.equal(isModelCode("model_not_found", ADV), true)
  assert.equal(isAuthCode("", ADV), false)
  assert.equal(isCreditCode("", ADV), false)
})

test("D13 deeply nested code object does not overflow normCode recursion", () => {
  let deep = "x"
  for (let i = 0; i < 30000; i++) deep = { code: deep }
  let r
  assert.doesNotThrow(() => { r = isAuthCode(deep, "") })
  assert.equal(r, false)
})

// ---- D7/D8: framing / hop-by-hop header smuggling on responses --------------
test("D7 SSE response strips transfer-encoding/connection/keep-alive (relay re-frames)", async () => {
  const relay = mkRelay(async () => sseRes('data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n', {
    "transfer-encoding": "chunked", connection: "keep-alive", "keep-alive": "timeout=5",
  }))
  const out = await bounded(relay(URL_CHAT, chatInit))
  assert.equal(out.status, 200)
  assert.equal(out.headers.get("transfer-encoding"), null)
  assert.equal(out.headers.get("connection"), null)
  assert.equal(out.headers.get("keep-alive"), null)
  await bounded(out.text())
})

test("D8 repacked JSON success strips hop-by-hop headers (connection/te/trailer/upgrade)", async () => {
  const relay = mkRelay(async () => jsonRes({ code: 0, data: { ok: true } }, {
    connection: "keep-alive", "keep-alive": "timeout=5", te: "trailers", trailer: "X-foo", upgrade: "h2c",
  }))
  const out = await bounded(relay(URL_CHAT, chatInit))
  assert.equal(out.status, 200)
  for (const h of ["connection", "keep-alive", "te", "trailer", "upgrade"]) assert.equal(out.headers.get(h), null, h)
  assert.deepEqual(await out.json(), { code: 0, data: { ok: true } })
})

// ---- D11: inbound framing headers must not be forwarded upstream ------------
test("D11 outbound request strips lying content-length / transfer-encoding / connection", async () => {
  let seen
  const relay = mkRelay(async (url, init) => { seen = new Headers(init.headers); return jsonRes({ code: 0, ok: true }) })
  const out = await bounded(relay(URL_CHAT, {
    method: "POST", body: JSON.stringify({ model: "fixture", messages: [] }),
    headers: { "content-type": "application/json", "content-length": "999", "transfer-encoding": "chunked", connection: "keep-alive" },
  }))
  assert.equal(out.status, 200)
  assert.equal(seen.get("content-length"), null, "stale content-length forwarded after body re-framing")
  assert.equal(seen.get("transfer-encoding"), null)
  assert.equal(seen.get("connection"), null)
  assert.equal(seen.get("content-type"), "application/json")
})

// ---- D9/D10: TTFB / outer-abort late response body cleanup ------------------
test("D9 TTFB timeout cancels a late response body from a signal-swallowing fetchImpl", async () => {
  let cancelled = 0
  const relay = mkRelay(() => sleep(80).then(() => resOf(stallStream(() => { cancelled++ }), { "content-type": "application/json" })), { ttfbMs: 30 })
  const out = await bounded(relay(URL_CHAT, chatInit))
  assert.equal(out.status, 504)
  await sleep(120)
  assert.equal(cancelled, 1, "late upstream response body was never cancelled (continued billing / connection leak)")
})

test("D10 outer abort cancels a late response body from a signal-swallowing fetchImpl", async () => {
  let cancelled = 0
  const relay = mkRelay(() => sleep(80).then(() => resOf(stallStream(() => { cancelled++ }), { "content-type": "application/json" })), { ttfbMs: 2000 })
  const ctrl = new AbortController()
  const p = relay(URL_CHAT, { ...chatInit, signal: ctrl.signal })
  await tick(); ctrl.abort()
  const out = await bounded(p)
  assert.equal(out.status, 499)
  await sleep(120)
  assert.equal(cancelled, 1, "late upstream response body was never cancelled after caller abort")
})

// ---- Non-issue matrix: must stay green on HEAD and after the fix ------------
test("N1 binary essence positive: image/png 200 passes through untouched", async () => {
  const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])
  const relay = mkRelay(async () => resOf(bytes, { "content-type": "image/png" }))
  const out = await bounded(relay(URL_CHAT, chatInit))
  assert.equal(out.status, 200)
  assert.equal(out.headers.get("content-type"), "image/png")
  assert.deepEqual(new Uint8Array(await out.arrayBuffer()), bytes)
})

test("N2 octet-stream essence with charset param still binary passthrough", async () => {
  const relay = mkRelay(async () => resOf(new Uint8Array([9, 8, 7]), { "content-type": "application/octet-stream; charset=utf-8" }))
  const out = await bounded(relay(URL_CHAT, chatInit))
  assert.equal(out.status, 200)
  assert.deepEqual(new Uint8Array(await out.arrayBuffer()), new Uint8Array([9, 8, 7]))
})

test("N3 SSE essence with charset param still streams", async () => {
  const relay = mkRelay(async () => sseRes('data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n', { "content-type": "text/event-stream; charset=utf-8" }))
  const out = await bounded(relay(URL_CHAT, chatInit))
  assert.equal(out.status, 200)
  const text = await bounded(out.text())
  assert.match(text, /hi/); assert.match(text, /\[DONE\]/)
})

test("N4 Request/init merge: POST Request input + init headers override preserves body/method", async () => {
  let seenBody, seenMethod, seenHeader
  const relay = mkRelay(async (url, init) => { seenBody = init.body; seenMethod = init.method; seenHeader = new Headers(init.headers).get("x-extra"); return jsonRes({ code: 0 }) })
  const input = new Request(URL_CHAT, { method: "POST", body: JSON.stringify({ model: "fixture", messages: [] }), headers: { "content-type": "application/json" } })
  const out = await bounded(relay(input, { headers: { "content-type": "application/json", "x-extra": "yes" } }))
  assert.equal(out.status, 200)
  assert.equal(seenMethod, "POST")
  assert.equal(JSON.parse(seenBody).model, "fixture")
  assert.equal(seenHeader, "yes")
})

test("N5 pre-aborted init.signal returns 499 before any upstream call", async () => {
  let calls = 0
  const relay = mkRelay(async () => { calls++; return jsonRes({ code: 0 }) })
  const ctrl = new AbortController(); ctrl.abort()
  const out = await bounded(relay(URL_CHAT, { ...chatInit, signal: ctrl.signal }))
  assert.equal(out.status, 499)
  assert.equal(calls, 0)
})

test("N6 GET with a body is a 400 invalid request, not a crash", async () => {
  const relay = mkRelay(async () => jsonRes({ code: 0 }))
  const out = await bounded(relay(URL_CHAT, { method: "GET", body: "x" }))
  assert.equal(out.status, 400)
})

test("N7 large success JSON body (~300KB) repacked lossless, compression headers gone", async () => {
  const payload = { code: 0, data: { blob: "x".repeat(300 * 1024) } }
  const relay = mkRelay(async () => jsonRes(payload, { "content-encoding": "gzip", "content-length": "999" }))
  const out = await bounded(relay(URL_CHAT, chatInit), 4000)
  assert.equal(out.status, 200)
  assert.equal(out.headers.get("content-encoding"), null)
  assert.equal(out.headers.get("content-length"), null)
  assert.deepEqual(await out.json(), payload)
})

test("N8 large SSE success (>2MiB complete frames) byte-identical through essence routing", async () => {
  const frame = 'data: {"choices":[{"delta":{"content":"ok"}}]}\n\n'
  const text = frame.repeat(40000) + "data: [DONE]\n\n"
  const relay = mkRelay(async () => sseRes(text))
  const out = await bounded(relay(URL_CHAT, chatInit), 5000)
  assert.equal(out.status, 200)
  assert.equal(await bounded(out.text(), 5000), text)
})

test("N9 numeric/string success codes stay 200", async () => {
  for (const code of [0, 200, "0", "200", "ok", "success"]) {
    const relay = mkRelay(async () => jsonRes({ code, data: { ok: true } }))
    const out = await bounded(relay(URL_CHAT, chatInit))
    assert.equal(out.status, 200, String(code))
  }
})

test("N10 string error envelope still normalized (round3 lock)", async () => {
  const relay = mkRelay(async () => jsonRes({ error: "api key invalid" }))
  assert.equal((await bounded(relay(URL_CHAT, chatInit))).status, 401)
})

test("N11 cross-chunk and EOF error-first still work after essence routing", async () => {
  const bad = '{"error":{"code":"API_KEY_REQUIRED","message":"expired"}}'
  for (const chunks of [["data: " + bad.slice(0, 10), bad.slice(10) + "\n\n"], ["data: " + bad]]) {
    const stream = new ReadableStream({ start(c) { for (const ch of chunks) c.enqueue(enc.encode(ch)); c.close() } })
    const relay = mkRelay(async () => resOf(stream, { "content-type": "text/event-stream" }))
    assert.equal((await bounded(relay(URL_CHAT, chatInit))).status, 401)
  }
})

test("N12 retryAfterSeconds clamp/default unchanged", () => {
  assert.equal(retryAfterSeconds("12"), 12)
  assert.equal(retryAfterSeconds("120"), 60)
  assert.equal(retryAfterSeconds("0"), 60)
  assert.equal(retryAfterSeconds("-3"), 60)
  assert.equal(retryAfterSeconds(null), 60)
})

test("N13 messageTextOf nested extraction unchanged", () => {
  assert.equal(messageTextOf({ text: "upstream busy" }), "upstream busy")
  const zh = String.fromCharCode(0x4f59, 0x989d, 0x4e0d, 0x8db3); assert.equal(messageTextOf({ zh }), zh)
  assert.equal(messageTextOf({}), "")
  assert.equal(asApiError(503, { message: {}, error: { message: "real reason" } }).message, "real reason")
})

test("N14 abort semantics: raceAbort caller cancel does not poison shared work; isAbortError name/code only", async () => {
  let done = false
  const shared = sleep(30).then(() => { done = true; return "ok" })
  const ctrl = new AbortController()
  const raced = raceAbort(shared, ctrl.signal)
  ctrl.abort()
  await assert.rejects(raced, { name: "AbortError" })
  await sleep(50)
  assert.equal(done, true, "shared inflight was poisoned by one caller's cancel")
  assert.equal(isAbortError(abortError()), true)
  assert.equal(isAbortError({ code: "ABORT_ERR" }), true)
  assert.equal(isAbortError(new Error("request cancelled")), false)
  assert.equal(isAbortError({ name: "AbortError", message: "" }), true)
})
