// 第三轮审计：relay 新状态机复审回归（BOM 首帧 / 字符串 error 信封）。
import { test } from "node:test"
import assert from "node:assert/strict"
import { createRelay } from "../src/relay.mjs"

for (const k of ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "DUCKAI_PROXY"]) process.env[k] = ""

const enc = new TextEncoder()
const sseRes = (text, status = 200) => new Response(enc.encode(text), {
  status, headers: { "content-type": "text/event-stream" },
})
const jsonRes = (obj, status = 200) => new Response(JSON.stringify(obj), {
  status, headers: { "content-type": "application/json" },
})
const relayOf = (res) => createRelay({
  fetchImpl: async () => res,
  getAuth: async () => ({ key: "sk-" + "a".repeat(32) }),
  tokenOf: () => "sk-" + "a".repeat(32),
  ttfbMs: 5000, idleMs: 300,
})
const chatInit = { method: "POST", body: JSON.stringify({ model: "m", messages: [] }), headers: { "content-type": "application/json" } }
const URL_CHAT = "https://api.keyruo.example/v1/chat/completions"

test("SSE 首帧带 BOM：error 帧仍必须归一为非 200（不得假绿透传）", async () => {
  const frame = JSON.stringify({ error: { message: "invalid token", code: "INVALID_TOKEN" } })
  const relay = relayOf(sseRes("\uFEFFdata: " + frame + "\n\n"))
  const out = await relay(URL_CHAT, chatInit)
  assert.notEqual(out.status, 200, "BOM 首帧错误被当正常流透传 = 假绿")
  assert.equal(out.headers.get("x-magpie-error"), "1")
})

test("SSE 稳态错误帧（首帧正常、次帧到达）：注入 error-first 帧", async () => {
  const ok = JSON.stringify({ choices: [{ delta: { content: "hi" } }] })
  const bad = JSON.stringify({ error: { message: "quota exhausted", code: "INSUFFICIENT_CREDIT" } })
  const stream = new ReadableStream({
    start(c) { c.enqueue(enc.encode("data: " + ok + "\n\n")); c.enqueue(enc.encode("data: " + bad + "\n\n")); c.close() },
  })
  const relay = relayOf(new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }))
  const out = await relay(URL_CHAT, chatInit)
  assert.equal(out.status, 200)
  const text = await out.text()
  assert.match(text, /"type":"upstream_error"/, "稳态错误帧必须注入归一 error 帧")
  assert.match(text, /quota exhausted/)
})

test("200 JSON 字符串 error 信封：必须归一错误，不得当成功正文", async () => {
  const relay = relayOf(jsonRes({ error: "rate limit exceeded, retry later" }))
  const out = await relay(URL_CHAT, chatInit)
  assert.notEqual(out.status, 200, "字符串 error 信封被当成功 = 假绿")
  const body = await out.json()
  assert.match(JSON.stringify(body), /rate limit/)
})

test("200 JSON 字符串 error 信封：认证文案升格 401", async () => {
  const relay = relayOf(jsonRes({ error: "api key invalid" }))
  const out = await relay(URL_CHAT, chatInit)
  assert.equal(out.status, 401)
})

test("SSE 稳态字符串 error 帧：注入归一 error 帧", async () => {
  const ok = JSON.stringify({ choices: [{ delta: { content: "hi" } }] })
  const stream = new ReadableStream({
    start(c) { c.enqueue(enc.encode("data: " + ok + "\n\n")); c.enqueue(enc.encode("data: " + JSON.stringify({ error: "upstream exploded" }) + "\n\n")); c.close() },
  })
  const relay = relayOf(new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }))
  const out = await relay(URL_CHAT, chatInit)
  const text = await out.text()
  assert.match(text, /"type":"upstream_error"/)
  assert.match(text, /upstream exploded/)
})

test("SSE 首帧字符串 error：preflight 归一非 200", async () => {
  const relay = relayOf(sseRes("data: " + JSON.stringify({ error: "bad gateway" }) + "\n\n"))
  const out = await relay(URL_CHAT, chatInit)
  assert.notEqual(out.status, 200)
})

test("成功响应 error:null / error:\"\" 不受影响（无误杀）", async () => {
  const relay = relayOf(jsonRes({ id: "x", choices: [{ message: { content: "ok" } }], error: null }))
  const out = await relay(URL_CHAT, chatInit)
  assert.equal(out.status, 200)
  const relay2 = relayOf(jsonRes({ id: "x", error: "" }))
  const out2 = await relay2(URL_CHAT, chatInit)
  assert.equal(out2.status, 200)
})

test("SSE 正常流（含 BOM 首帧）内容完整透传且正常收尾", async () => {
  const ok = JSON.stringify({ choices: [{ delta: { content: "hello" } }] })
  const relay = relayOf(sseRes("\uFEFFdata: " + ok + "\n\ndata: [DONE]\n\n"))
  const out = await relay(URL_CHAT, chatInit)
  assert.equal(out.status, 200)
  const text = await out.text()
  assert.match(text, /hello/)
  assert.match(text, /\[DONE\]/)
})