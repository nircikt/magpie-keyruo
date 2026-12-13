// Round-5 transport audit (forwarding-layer adversarial). Real source imports only
// (HEAD-existing exports; no new helper imports) so this file runs directly on a
// pristine f01259b worktree as red evidence. Injected fetchImpl, synthetic creds,
// zero real network, zero real redemption. Every case carries {timeout}.
// Attack surfaces: SSE chunk-boundary CR/CRLF, null-body 204/205/304, redirect
// follow (SSRF/auth leak), request-body byte fidelity, 200 repack byte fidelity,
// error-body read failure status preservation + key leak, retry-after parsing,
// empty error-object exemption, numeric business-code promotion, hostile timeout
// options (normTtfb/idleMs Number() crash), round-4 regression re-checks.
import { test } from "node:test"
import assert from "node:assert/strict"
import { createRelay } from "../src/relay.mjs"
import { retryAfterSeconds, asApiError, CODES } from "../src/errors.mjs"
import { isAbortError } from "../src/abort.mjs"

for (const k of ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "DUCKAI_PROXY",
  "https_proxy", "http_proxy", "all_proxy", "duckai_proxy"]) process.env[k] = ""

const enc = new TextEncoder()
const dec = new TextDecoder()
const URL_CHAT = "https://api.keyruo.invalid/v1/chat/completions"
const URL_MODELS = "https://api.keyruo.invalid/v1/models"
const TOKEN = "sk-" + "a".repeat(32)
const chatInit = { method: "POST", body: JSON.stringify({ model: "fixture", messages: [] }), headers: { "content-type": "application/json" } }
// JSON.parse can produce an object whose toString/valueOf are null; bare Number()/String() throws TypeError.
const ADV = JSON.parse('{"toString":null,"valueOf":null}')

const mkRelay = (fetchImpl, opts = {}) => createRelay({
  fetchImpl,
  getAuth: async () => ({ key: TOKEN }),
  tokenOf: (a) => a.key,
  resolveToken: async () => TOKEN,
  getHeaders: () => ({ "user-agent": "audit5/1.0" }),
  idleMs: 400, ttfbMs: 2000, ...opts,
})
const resOf = (body, headers = {}, status = 200) => new Response(body, { status, headers })
const jsonRes = (obj, headers = {}, status = 200) => resOf(JSON.stringify(obj), { "content-type": "application/json", ...headers }, status)
const sseRes = (text, headers = {}) => resOf(enc.encode(text), { "content-type": "text/event-stream", ...headers })
const sseStream = (chunks, headers = {}) => resOf(new ReadableStream({
  start(c) { for (const ch of chunks) c.enqueue(enc.encode(ch)); c.close() },
}), { "content-type": "text/event-stream", ...headers })
const bounded = async (p, ms = 2500) => {
  let t
  try { return await Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error("HUNG: test deadline")), ms) })]) }
  finally { clearTimeout(t) }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const drain = async (res) => {
  const reader = res.body.getReader()
  const parts = []
  for (;;) { const { done, value } = await reader.read(); if (done) break; parts.push(value) }
  let n = 0; for (const p of parts) n += p.byteLength
  const out = new Uint8Array(n); let o = 0
  for (const p of parts) { out.set(p, o); o += p.byteLength }
  return dec.decode(out)
}
const bytesOf = async (res) => new Uint8Array(await res.arrayBuffer())
const concat = (...arrs) => {
  let n = 0; for (const a of arrs) n += a.length
  const out = new Uint8Array(n); let o = 0
  for (const a of arrs) { out.set(a, o); o += a.length }
  return out
}

// ==== A. SSE chunk-boundary CR/CRLF (candidate 1) ============================
test("A1 CRLF split across chunks: trailing CR + leading LF is ONE line end, no premature/double dispatch", { timeout: 6000 }, async () => {
  const frame = 'data: {"choices":[{"delta":{"content":"hi"}}]}'
  const relay = mkRelay(async () => sseStream([frame + "\r", "\n\n", "data: [DONE]\n\n"]))
  const out = await bounded(relay(URL_CHAT, chatInit))
  assert.equal(out.status, 200)
  const text = await bounded(drain(out))
  const events = text.split("\n\n").filter((s) => s.startsWith("data:") && !s.includes("[DONE]"))
  assert.equal(events.length, 1, "CRLF split produced a spurious extra event boundary")
  assert.ok(text.includes('"content":"hi"'))
})

test("A2 event blank-line separator split across chunks dispatches exactly once", { timeout: 6000 }, async () => {
  const relay = mkRelay(async () => sseStream(['data: {"choices":[{"delta":{"content":"a"}}]}\n', '\n', 'data: [DONE]\n\n']))
  const out = await bounded(relay(URL_CHAT, chatInit))
  const text = await bounded(drain(out))
  assert.ok(text.includes('"content":"a"'))
  assert.equal((text.match(/"content":"a"/g) || []).length, 1)
})

test("A3 multi-line data event split across chunks rejoins correctly", { timeout: 6000 }, async () => {
  const relay = mkRelay(async () => sseStream(['data: {"choices":[{"delta":', '{"content":"split"}}]}\n\n', "data: [DONE]\n\n"]))
  const out = await bounded(relay(URL_CHAT, chatInit))
  const text = await bounded(drain(out))
  assert.ok(text.includes('"content":"split"'), "multi-line data event lost across chunk boundary")
})

test("A4 CR-only line endings parse and dispatch", { timeout: 6000 }, async () => {
  const relay = mkRelay(async () => sseStream(['data: {"choices":[{"delta":{"content":"cr"}}]}\r\r', "data: [DONE]\r\r"]))
  const out = await bounded(relay(URL_CHAT, chatInit))
  const text = await bounded(drain(out))
  assert.ok(text.includes('"content":"cr"'))
})

test("A5 EOF carry: unterminated final error frame is still caught (no false green)", { timeout: 6000 }, async () => {
  const relay = mkRelay(async () => sseStream(['data: {"error":{"message":"boom","code":"upstream_error"}}']))
  const out = await bounded(relay(URL_CHAT, chatInit))
  assert.notEqual(out.status, 200, "EOF carry error frame escaped as success")
})

test("A6 CRCR across chunk boundary is two line ends (blank line), not one", { timeout: 6000 }, async () => {
  const relay = mkRelay(async () => sseStream(['data: {"choices":[{"delta":{"content":"x"}}]}\r', '\r', "data: [DONE]\n\n"]))
  const out = await bounded(relay(URL_CHAT, chatInit))
  const text = await bounded(drain(out))
  assert.equal((text.match(/"content":"x"/g) || []).length, 1)
})

// ==== B. null-body 204/205/304 (candidate 2) =================================
test("B1 204 null-body normalizes to error without TypeError", { timeout: 6000 }, async () => {
  const relay = mkRelay(async () => resOf(null, {}, 204))
  const out = await bounded(relay(URL_CHAT, chatInit))
  assert.ok(out.status >= 400, "204 null-body crashed or escaped as success")
  const j = await out.json()
  assert.ok(j.error && typeof j.error.message === "string")
})

test("B2 205 null-body normalizes to error without TypeError", { timeout: 6000 }, async () => {
  const relay = mkRelay(async () => resOf(null, {}, 205))
  const out = await bounded(relay(URL_CHAT, chatInit))
  assert.ok(out.status >= 400)
})

test("B3 304 null-body normalizes to error without TypeError (status not leaked as 304)", { timeout: 6000 }, async () => {
  const relay = mkRelay(async () => resOf(null, {}, 304))
  const out = await bounded(relay(URL_CHAT, chatInit))
  assert.ok(out.status >= 400)
  assert.notEqual(out.status, 304)
})

// ==== C. redirect follow (candidate 3) =======================================
test("C1 rawFetch must pass redirect:'manual' to fetchImpl (no cross-origin auth follow)", { timeout: 6000 }, async () => {
  let seen
  const relay = mkRelay(async (url, init) => { seen = init; return jsonRes({ code: "0" }) })
  await bounded(relay(URL_CHAT, chatInit))
  assert.equal(seen.redirect, "manual", "fetchImpl left at default 'follow': upstream 3xx would carry Bearer cross-origin")
})

test("C2 upstream 302 (manual) normalizes to 502 upstream_error with redirect diagnostic", { timeout: 6000 }, async () => {
  const relay = mkRelay(async () => resOf(null, { location: "https://evil.invalid/steal" }, 302))
  const out = await bounded(relay(URL_CHAT, chatInit))
  assert.equal(out.status, 502)
  const j = await out.json()
  assert.equal(j.error.code, CODES.upstream, "3xx not normalized as upstream redirect error")
  assert.ok(/redirect|重定向/i.test(j.error.message), "no redirect diagnostic in message")
})

test("C3 /models GET 302 normalizes to 502 upstream_error (not invalid_request)", { timeout: 6000 }, async () => {
  const relay = mkRelay(async () => resOf(null, { location: "https://evil.invalid/" }, 302), { resolveModels: undefined })
  const out = await bounded(relay(URL_MODELS, { method: "GET" }))
  assert.equal(out.status, 502)
  assert.equal((await out.json()).error.code, CODES.upstream)
})

// ==== D. request-body byte fidelity (candidate 4) ============================
test("D1 invalid UTF-8 request byte (0xFF) forwarded verbatim, not U+FFFD replacement", { timeout: 6000 }, async () => {
  const original = concat(enc.encode('{"model":"fixture","q":"'), new Uint8Array([0xFF]), enc.encode('"}'))
  let captured
  const relay = mkRelay(async (url, init) => { captured = init.body; return jsonRes({ code: "0" }) })
  await bounded(relay(URL_CHAT, { method: "POST", body: original, headers: { "content-type": "application/json" } }))
  const got = typeof captured === "string" ? enc.encode(captured) : new Uint8Array(captured)
  assert.deepEqual(Array.from(got), Array.from(original), "request body byte drift: invalid UTF-8 replaced/corrupted on re-frame")
})

test("D2 non-utf8 charset (gbk) request bytes forwarded verbatim", { timeout: 6000 }, async () => {
  // GBK bytes for two CJK chars inside a JSON string value; model field stays ASCII.
  const original = concat(enc.encode('{"model":"fixture","q":"'), new Uint8Array([0xD6, 0xD0, 0xCE, 0xC4]), enc.encode('"}'))
  let captured
  const relay = mkRelay(async (url, init) => { captured = init.body; return jsonRes({ code: "0" }) })
  await bounded(relay(URL_CHAT, { method: "POST", body: original, headers: { "content-type": "application/json; charset=gbk" } }))
  const got = typeof captured === "string" ? enc.encode(captured) : new Uint8Array(captured)
  assert.deepEqual(Array.from(got), Array.from(original), "charset=gbk body re-decoded as UTF-8 and corrupted")
})

test("D3 UTF-8 BOM request body preserved verbatim", { timeout: 6000 }, async () => {
  const original = concat(new Uint8Array([0xEF, 0xBB, 0xBF]), enc.encode('{"model":"fixture","messages":[]}'))
  let captured
  const relay = mkRelay(async (url, init) => { captured = init.body; return jsonRes({ code: "0" }) })
  await bounded(relay(URL_CHAT, { method: "POST", body: original, headers: { "content-type": "application/json" } }))
  const got = typeof captured === "string" ? enc.encode(captured) : new Uint8Array(captured)
  assert.deepEqual(Array.from(got), Array.from(original), "request BOM stripped on re-frame (byte drift)")
})

test("D4 model routing still works with byte-faithful body", { timeout: 6000 }, async () => {
  let seenModel
  const relay = mkRelay(async () => jsonRes({ code: "0" }), { resolveToken: async (auth, model) => { seenModel = model; return TOKEN } })
  const out = await bounded(relay(URL_CHAT, chatInit))
  assert.equal(out.status, 200)
  assert.equal(seenModel, "fixture")
})

// ==== E. 200 repack byte fidelity (candidate 5) ==============================
test("E1 200 JSON success with invalid UTF-8 byte repacked verbatim (no U+FFFD drift)", { timeout: 6000 }, async () => {
  const original = concat(enc.encode('{"code":"0","v":"'), new Uint8Array([0xFF]), enc.encode('"}'))
  const relay = mkRelay(async () => resOf(original, { "content-type": "application/json" }))
  const out = await bounded(relay(URL_CHAT, chatInit))
  assert.equal(out.status, 200)
  assert.deepEqual(Array.from(await bytesOf(out)), Array.from(original), "200 repack drifted invalid UTF-8 bytes")
})

test("E2 200 JSON success with BOM repacked verbatim (BOM preserved)", { timeout: 6000 }, async () => {
  const original = concat(new Uint8Array([0xEF, 0xBB, 0xBF]), enc.encode('{"code":"0","ok":true}'))
  const relay = mkRelay(async () => resOf(original, { "content-type": "application/json" }))
  const out = await bounded(relay(URL_CHAT, chatInit))
  assert.equal(out.status, 200)
  assert.deepEqual(Array.from(await bytesOf(out)), Array.from(original), "200 repack stripped BOM (byte drift)")
})

test("E3 200 repack preserves content-type (incl charset) and strips framing headers", { timeout: 6000 }, async () => {
  const relay = mkRelay(async () => resOf('{"code":"0"}', { "content-type": "application/json; charset=utf-8", "content-length": "999", "content-encoding": "gzip" }))
  const out = await bounded(relay(URL_CHAT, chatInit))
  assert.equal(out.headers.get("content-type"), "application/json; charset=utf-8")
  assert.equal(out.headers.get("content-length"), null)
  assert.equal(out.headers.get("content-encoding"), null)
})

// ==== F. error-body read failure / key leak (candidate 6) ====================
test("F1 503 with body stream erroring mid-read preserves upstream 503 (not swallowed to 502)", { timeout: 6000 }, async () => {
  const body = new ReadableStream({ start(c) { c.enqueue(enc.encode('{"code":')); c.error(new Error("net reset")) } })
  const relay = mkRelay(async () => resOf(body, { "content-type": "application/json" }, 503))
  const out = await bounded(relay(URL_CHAT, chatInit))
  assert.equal(out.status, 503, "diagnostic body read failure erased the known upstream status")
})

// A6 口径变更：此前 POST 连接失败裸 throw 原错，F2 断言 assert.rejects；宿主只消费 Response，
// 现统一返回 503 errorResponse，故改为断言形状。原「token 不泄漏」检查保留；
// 写请求「已提交/未提交」语义仍由上层工具/UI 负责，relay 不新增字段。
test("F2 POST connection failure returns 503 errorResponse without injecting token", { timeout: 6000 }, async () => {
  const relay = mkRelay(async () => { throw new Error("fetch failed") })
  const out = await bounded(relay(URL_CHAT, chatInit))
  assert.equal(out.status, 503, "连接失败必须出口 503 Response，不得抛裸错")
  const body = await out.json()
  assert.equal(body.error.code, CODES.upstream)
  assert.ok(!JSON.stringify(body).includes(TOKEN), "token leaked into connection-failure response")
})

test("F3 relay-constructed errors (504 timeout / 404 no-key) never contain the token", { timeout: 6000 }, async () => {
  const hang = mkRelay(() => new Promise(() => {}), { ttfbMs: 40 })
  const t = await bounded(hang(URL_CHAT, chatInit))
  assert.equal(t.status, 504)
  assert.ok(!(await t.text()).includes(TOKEN))
  const nokey = mkRelay(async () => jsonRes({ code: "0" }), { resolveToken: async () => "" })
  const n = await bounded(nokey(URL_CHAT, chatInit))
  assert.equal(n.status, 404)
  assert.ok(!(await n.text()).includes(TOKEN))
})

// ==== G. retry-after parsing + 429 retryability (candidate 7) ================
test("G1 retryAfterSeconds hostile/edge matrix", { timeout: 6000 }, () => {
  assert.equal(retryAfterSeconds("-3"), 60)
  assert.equal(retryAfterSeconds("999999999999"), 60)
  assert.equal(retryAfterSeconds("1.5"), 2)
  assert.equal(retryAfterSeconds("30, 60"), 60)
  assert.equal(retryAfterSeconds("abc"), 60)
  assert.equal(retryAfterSeconds("0"), 60)
  assert.equal(retryAfterSeconds(null), 60)
  assert.equal(retryAfterSeconds(undefined), 60)
  assert.equal(retryAfterSeconds(" 7 "), 7)
  assert.equal(retryAfterSeconds("7"), 7)
})

test("G2 upstream 429 + Retry-After:7 -> 429 retryable with retry-after 7 and rate (not credit) wording", { timeout: 6000 }, async () => {
  const relay = mkRelay(async () => jsonRes({ message: "slow down" }, { "retry-after": "7" }, 429))
  const out = await bounded(relay(URL_CHAT, chatInit))
  assert.equal(out.status, 429)
  assert.equal(out.headers.get("retry-after"), "7")
  const j = await out.json()
  assert.equal(j.error.code, CODES.rateLimited)
  assert.ok(!/余额不足/.test(j.error.message), "transient 429 mislabeled as credit exhaustion (whole-account cooldown)")
})

test("G3 429 without Retry-After still carries retry-after fallback 60", { timeout: 6000 }, async () => {
  const relay = mkRelay(async () => jsonRes({ message: "rate limited" }, {}, 429))
  const out = await bounded(relay(URL_CHAT, chatInit))
  assert.equal(out.status, 429)
  assert.equal(out.headers.get("retry-after"), "60")
})

test("G4 429 + precise credit code -> credit wording (intended account cooldown)", { timeout: 6000 }, async () => {
  const relay = mkRelay(async () => jsonRes({ code: "insufficient_balance", message: "no balance" }, {}, 429))
  const out = await bounded(relay(URL_CHAT, chatInit))
  assert.equal(out.status, 429)
  assert.ok(/余额不足|insufficient credit/.test((await out.json()).error.message))
})

// ==== H. empty error-object exemption (candidate 8) ==========================
test("H1 200 {error:{}} must NOT be exempted as success", { timeout: 6000 }, async () => {
  const relay = mkRelay(async () => jsonRes({ error: {} }))
  const out = await bounded(relay(URL_CHAT, chatInit))
  assert.notEqual(out.status, 200, "empty error object escaped as 200 success")
})

test("H2 200 {error:{type:'x'}} (no message/code) must NOT be exempted as success", { timeout: 6000 }, async () => {
  const relay = mkRelay(async () => jsonRes({ error: { type: "invalid_request_error" } }))
  const out = await bounded(relay(URL_CHAT, chatInit))
  assert.notEqual(out.status, 200, "type-only error object escaped as 200 success (sniff/SSE口径 diverge)")
})

test("H3 SSE first frame {error:{}} must error-first, not stream as success", { timeout: 6000 }, async () => {
  const relay = mkRelay(async () => sseRes('data: {"error":{}}\n\n'))
  const out = await bounded(relay(URL_CHAT, chatInit))
  assert.notEqual(out.status, 200, "SSE empty error object escaped as success")
})

test("H4 SSE first frame {error:{type:'x'}} errors (consistency with sniff after fix)", { timeout: 6000 }, async () => {
  const relay = mkRelay(async () => sseRes('data: {"error":{"type":"x"}}\n\n'))
  const out = await bounded(relay(URL_CHAT, chatInit))
  assert.notEqual(out.status, 200)
})

test("H5 200 {error:null,choices:[...]} success stays 200 (no false positive)", { timeout: 6000 }, async () => {
  const relay = mkRelay(async () => jsonRes({ error: null, choices: [{ message: { content: "hi" } }] }))
  const out = await bounded(relay(URL_CHAT, chatInit))
  assert.equal(out.status, 200)
})

test("H6 200 {error:''} success stays 200 (no false positive)", { timeout: 6000 }, async () => {
  const relay = mkRelay(async () => jsonRes({ error: "", choices: [{ message: { content: "hi" } }] }))
  const out = await bounded(relay(URL_CHAT, chatInit))
  assert.equal(out.status, 200)
})

// ==== I. numeric business-code promotion (candidate 9) =======================
test("I1 200 envelope {code:401} promotes to HTTP 401 (panel口径)", { timeout: 6000 }, async () => {
  const relay = mkRelay(async () => jsonRes({ code: 401, message: "unauthorized" }))
  const out = await bounded(relay(URL_CHAT, chatInit))
  assert.equal(out.status, 401, "numeric 401 business code not promoted (stuck at 502)")
})

test("I2 200 envelope {code:429} promotes to HTTP 429 + retry-after", { timeout: 6000 }, async () => {
  const relay = mkRelay(async () => jsonRes({ code: 429, message: "slow down" }))
  const out = await bounded(relay(URL_CHAT, chatInit))
  assert.equal(out.status, 429)
  assert.ok(out.headers.get("retry-after"))
})

test("I3 200 envelope {code:500} promotes to HTTP 500", { timeout: 6000 }, async () => {
  const relay = mkRelay(async () => jsonRes({ code: 500, message: "boom" }))
  const out = await bounded(relay(URL_CHAT, chatInit))
  assert.equal(out.status, 500)
})

test("I4 200 envelope {code:'401'} string numeric promotes to HTTP 401", { timeout: 6000 }, async () => {
  const relay = mkRelay(async () => jsonRes({ code: "401", message: "unauthorized" }))
  const out = await bounded(relay(URL_CHAT, chatInit))
  assert.equal(out.status, 401)
})

test("I5 SSE first frame {code:429} promotes to HTTP 429", { timeout: 6000 }, async () => {
  const relay = mkRelay(async () => sseRes('data: {"code":429,"message":"rate"}\n\n'))
  const out = await bounded(relay(URL_CHAT, chatInit))
  assert.equal(out.status, 429)
})

test("I6 SSE first frame {code:401} promotes to HTTP 401", { timeout: 6000 }, async () => {
  const relay = mkRelay(async () => sseRes('data: {"code":401,"message":"x"}\n\n'))
  const out = await bounded(relay(URL_CHAT, chatInit))
  assert.equal(out.status, 401)
})

test("I7 200 envelope {code:0} success stays 200 (no false promotion)", { timeout: 6000 }, async () => {
  const relay = mkRelay(async () => jsonRes({ code: 0, choices: [{ message: { content: "hi" } }] }))
  const out = await bounded(relay(URL_CHAT, chatInit))
  assert.equal(out.status, 200)
})

test("I8 200 envelope non-HTTP numeric {code:1001} clamps to 502 (no nonsense status)", { timeout: 6000 }, async () => {
  const relay = mkRelay(async () => jsonRes({ code: 1001, message: "biz error" }))
  const out = await bounded(relay(URL_CHAT, chatInit))
  assert.equal(out.status, 502)
})

// ==== J. hostile timeout options + abort reason (candidate 10 + lead) ========
test("J1 createRelay({ttfbMs: hostile object}) must not throw (fail-closed default)", { timeout: 6000 }, () => {
  assert.doesNotThrow(() => mkRelay(async () => jsonRes({ code: "0" }), { ttfbMs: ADV }),
    "Number(hostile ttfbMs) TypeError crashed createRelay -> whole plugin registration fails")
})

test("J2 createRelay({idleMs: hostile object}) must not throw (fail-closed default)", { timeout: 6000 }, () => {
  assert.doesNotThrow(() => mkRelay(async () => jsonRes({ code: "0" }), { idleMs: ADV }),
    "Number(hostile idleMs) TypeError crashed createRelay")
})

test("J3 ttfbMs:0 falls back to default (consistent口径), relay still serves", { timeout: 6000 }, async () => {
  const relay = mkRelay(async () => jsonRes({ code: "0" }), { ttfbMs: 0 })
  const out = await bounded(relay(URL_CHAT, chatInit))
  assert.equal(out.status, 200)
})

test("J4 idleMs:0 falls back to default (consistent口径), relay still serves", { timeout: 6000 }, async () => {
  const relay = mkRelay(async () => jsonRes({ code: "0" }), { idleMs: 0 })
  const out = await bounded(relay(URL_CHAT, chatInit))
  assert.equal(out.status, 200)
})

test("J5 non-Error abort reason still yields 499 (not a crash/502)", { timeout: 6000 }, async () => {
  const ctrl = new AbortController()
  const relay = mkRelay(() => new Promise(() => {}))
  const p = relay(URL_CHAT, { ...chatInit, signal: ctrl.signal })
  setTimeout(() => ctrl.abort("string reason"), 20)
  const out = await bounded(p)
  assert.equal(out.status, 499)
})

test("J6 ttfbMs numeric string '50' accepted (fail-closed only for non-numeric)", { timeout: 6000 }, async () => {
  const relay = mkRelay(() => new Promise(() => {}), { ttfbMs: "50" })
  const out = await bounded(relay(URL_CHAT, chatInit))
  assert.equal(out.status, 504)
})

// ==== K. round-4 regression re-checks (candidate 11) =========================
test("K1 SSE path preserves content-type text/event-stream", { timeout: 6000 }, async () => {
  const relay = mkRelay(async () => sseRes('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n'))
  const out = await bounded(relay(URL_CHAT, chatInit))
  assert.equal(out.headers.get("content-type"), "text/event-stream")
  await bounded(drain(out))
})

test("K2 late body after TTFB timeout is actively cancelled (no upstream leak)", { timeout: 6000 }, async () => {
  let cancelled = false
  const relay = mkRelay(() => sleep(80).then(() => resOf(new ReadableStream({ start() {}, cancel() { cancelled = true } }), { "content-type": "application/json" })), { ttfbMs: 30 })
  const out = await bounded(relay(URL_CHAT, chatInit))
  assert.equal(out.status, 504)
  await sleep(120)
  assert.ok(cancelled, "late Response body not cancelled after losing the TTFB race")
})

test("K3 success body is NOT cancelled by relay (owned by consumer)", { timeout: 6000 }, async () => {
  let cancelled = false
  const relay = mkRelay(async () => resOf(new ReadableStream({ start(c) { c.enqueue(enc.encode("x")); c.close() }, cancel() { cancelled = true } }), { "content-type": "image/png" }))
  const out = await bounded(relay(URL_CHAT, chatInit))
  assert.equal(out.status, 200)
  await bounded(drain(out))
  assert.ok(!cancelled, "relay cancelled a success body it handed to the consumer")
})

test("K4 mimeEssence: uppercase SSE routes to stream; missing content-type routes to sniff", { timeout: 6000 }, async () => {
  const up = mkRelay(async () => sseRes('data: {"choices":[{"delta":{"content":"u"}}]}\n\ndata: [DONE]\n\n', { "content-type": "TEXT/EVENT-STREAM; charset=utf-8" }))
  const o1 = await bounded(up(URL_CHAT, chatInit))
  assert.equal(o1.headers.get("x-magpie-sse"), "1", "uppercase SSE essence not recognized")
  await bounded(drain(o1))
  const noCt = mkRelay(async () => resOf('{"code":"0"}', {}))
  const o2 = await bounded(noCt(URL_CHAT, chatInit))
  assert.equal(o2.status, 200, "missing content-type success body misrouted")
})

test("K5 abortError/isAbortError single-source semantics intact", { timeout: 6000 }, () => {
  const e = Object.assign(new Error("x"), { name: "AbortError" })
  assert.ok(isAbortError(e))
  assert.ok(!isAbortError(new Error("timeout")))
  assert.ok(!isAbortError("AbortError"))
})