// KeyRuo 专项回归：SSE error-first（1MiB carry 护栏同源）+ TTFB 可注入 / 超时 504
import { test } from "node:test"
import assert from "node:assert/strict"
import { createRelay } from "../src/relay.mjs"

const mkRelay = (fetchImpl, extra = {}) => createRelay({
  fetchImpl,
  getAuth: async () => ({ type: "api", key: "k" }),
  tokenOf: (a) => a.key,
  getHeaders: () => ({ "user-agent": "test/1.0" }),
  ...extra,
})

const sseRes = (chunks) => new Response(new ReadableStream({
  start(c) {
    for (const chunk of chunks) c.enqueue(new TextEncoder().encode(chunk))
    c.close()
  },
}), { status: 200, headers: { "content-type": "text/event-stream" } })

// ---- SSE error-first：即使带 choices:[] 也必须注入 OpenAI 形状错误帧 ----
test("KR SSE：data 帧里的认证码 → 注入 error 帧并收尾（choices:[] 不豁免）", async () => {
  const body = JSON.stringify({ choices: [], code: "API_KEY_REQUIRED", message: "key required" })
  const relay = mkRelay(async () => sseRes([`data: ${body}\n\n`]))
  const out = await relay("https://x/v1/chat/completions", { method: "POST", body: "{}" })
  const text = await out.text()
  assert.match(text, /"error"/)
  assert.match(text, /session_expired|API_KEY_REQUIRED/)
  assert.equal(out.status, 401)
})

// ---- SSE error-first：跨 chunk 半行不误判，拼接后正常放行 ----
test("KR SSE：跨 chunk 半行拼接后仍能识别错误码", async () => {
  const relay = mkRelay(async () => sseRes(['data: {"code":"INSUFFI', 'CIENT_BALANCE","message":"no credit"}\n\n']))
  const out = await relay("https://x/v1/chat/completions", { method: "POST", body: "{}" })
  const text = await out.text()
  assert.match(text, /"error"/)
  assert.match(text, /余额不足/)
})

// ---- SSE 正常帧不得被动过 ----
test("KR SSE：正常帧原样透传，不注入 error", async () => {
  const relay = mkRelay(async () => sseRes(['data: {"choices":[{"delta":{"content":"hi"}}]}\n\n', "data: [DONE]\n\n"]))
  const out = await relay("https://x/v1/chat/completions", { method: "POST", body: "{}" })
  const text = await out.text()
  assert.doesNotMatch(text, /"error"/)
  assert.match(text, /"hi"/)
})

// ---- carry 护栏：超 1MiB 未终止行 → 注入错误帧并结束，不无限膨胀 ----
test("KR SSE：未终止行超 1MiB → 注入 upstream 错误帧", async () => {
  const big = "data: " + "x".repeat(1024 * 1024 + 16)
  const relay = mkRelay(async () => sseRes([big, big]))
  const out = await relay("https://x/v1/chat/completions", { method: "POST", body: "{}" })
  const text = await out.text()
  assert.match(text, /"error"/)
  assert.match(text, /1MiB|upstream_error/)
})

// ---- TTFB 可注入 + 超时返 504 且 POST 不重试 ----
test("KR TTFB：ttfbMs 注入生效，超时返 504 且 POST 只调一次", async () => {
  let calls = 0
  const relay = mkRelay(async () => { calls++; return new Promise(() => {}) }, { ttfbMs: 100 })
  const out = await relay("https://x/v1/chat/completions", { method: "POST", body: "{}" })
  assert.equal(out.status, 504)
  assert.equal(calls, 1)
})

// ---- TTFB 非法值回退默认（不因 0/负/NaN 变成禁用或 1ms）----
test("KR TTFB：0 / 负数 / NaN 一律回退默认而非常开", async () => {
  for (const bad of [0, -1, NaN, "abc"]) {
    let calls = 0
    const relay = mkRelay(async () => { calls++; return new Response("{}", { headers: { "content-type": "application/json" } }) }, { ttfbMs: bad })
    const out = await relay("https://x/v1/models", { method: "GET" })
    assert.equal(out.status, 200, `bad=${String(bad)}`)
    assert.equal(calls, 1)
  }
})
