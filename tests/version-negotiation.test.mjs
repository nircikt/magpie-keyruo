// 客户端版本动态协商回归（2026-12-14 上游门禁抬到「最新官方客户端」）：
// 实测 codex_cli_rs/0.150.0、0.160.0 → 403 client_not_allowed；0.170.0 起 200。
// 覆盖：版本比较、协商取 max(基线, 远端)、畸形/失败回退、TTL/inflight、取消不毒化、relay UA 落地。
import { test, beforeEach } from "node:test"
import assert from "node:assert/strict"
import { createRelay } from "../src/relay.mjs"
import {
  CODEX_VERSION_BASELINE, CODEX_REGISTRY_URL, RESPONSES_CLIENT_HEADERS,
  responsesClientHeaders, compareVersions, negotiateCodexVersion, resetCodexVersionCache,
} from "../src/responses.mjs"

for (const k of ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "DUCKAI_PROXY",
  "https_proxy", "http_proxy", "all_proxy", "duckai_proxy"]) process.env[k] = ""

beforeEach(() => resetCodexVersionCache())

const jsonRes = (obj, status = 200) => Response.json(obj, { status })
const sseRes = (text) => new Response(text, { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } })
const sse = (events) => events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("")
const textEvents = (text = "好") => [
  { type: "response.created", response: { id: "resp_1", model: "gpt-6.1-sol" } },
  { type: "response.output_text.delta", delta: text },
  { type: "response.completed", response: { id: "resp_1", status: "completed", usage: { input_tokens: 1, output_tokens: 1 } } },
]

test("V1 compareVersions 数值三段比较", () => {
  assert.equal(compareVersions("0.170.0", "0.160.0"), 1)
  assert.equal(compareVersions("0.150.0", "0.177.4"), -1)
  assert.equal(compareVersions("1.0.0", "1.0.0"), 0)
  assert.equal(compareVersions("0.9.0", "0.10.0"), -1, "按数值不是字典序")
})

test("V2 基线不低于实测门禁下限，headers 形状稳定", () => {
  assert.equal(compareVersions(CODEX_VERSION_BASELINE, "0.170.0") >= 0, true)
  assert.match(RESPONSES_CLIENT_HEADERS["user-agent"], /^codex_cli_rs\/\d+\.\d+\.\d+ /)
  assert.equal(RESPONSES_CLIENT_HEADERS.originator, "codex_cli_rs")
  assert.ok(RESPONSES_CLIENT_HEADERS.session_id)
  assert.equal(responsesClientHeaders("9.9.9")["user-agent"], "codex_cli_rs/9.9.9 (Windows 11; x86_64) codex-cli")
  assert.equal(responsesClientHeaders("垃圾")["user-agent"], RESPONSES_CLIENT_HEADERS["user-agent"], "畸形版本回退基线")
  assert.equal(responsesClientHeaders(undefined)["user-agent"], RESPONSES_CLIENT_HEADERS["user-agent"])
})

test("V3 协商取 max(基线, 远端最新)；远端更旧/畸形/非200/拒绝一律基线", async () => {
  const newer = await negotiateCodexVersion(async () => jsonRes({ version: "0.200.1" }))
  assert.equal(newer, "0.200.1")
  resetCodexVersionCache()
  const older = await negotiateCodexVersion(async () => jsonRes({ version: "0.1.0" }))
  assert.equal(older, CODEX_VERSION_BASELINE)
  resetCodexVersionCache()
  const bad = await negotiateCodexVersion(async () => jsonRes({ version: "latest" }))
  assert.equal(bad, CODEX_VERSION_BASELINE)
  resetCodexVersionCache()
  const notOk = await negotiateCodexVersion(async () => jsonRes({}, 500))
  assert.equal(notOk, CODEX_VERSION_BASELINE)
  resetCodexVersionCache()
  const boom = await negotiateCodexVersion(async () => { throw new Error("network down") })
  assert.equal(boom, CODEX_VERSION_BASELINE)
})

test("V4 成功 TTL 内不重复打 registry；失败短 TTL 节流；inflight 去重", async () => {
  let hits = 0
  const fetchImpl = async () => { hits++; return jsonRes({ version: "0.201.0" }) }
  let clock = 1_000_000
  const now = () => clock
  assert.equal(await negotiateCodexVersion(fetchImpl, { now }), "0.201.0")
  assert.equal(await negotiateCodexVersion(fetchImpl, { now }), "0.201.0")
  assert.equal(hits, 1, "TTL 内缓存命中")
  clock += 600_001
  assert.equal(await negotiateCodexVersion(fetchImpl, { now }), "0.201.0")
  assert.equal(hits, 2, "TTL 过期回源")

  resetCodexVersionCache()
  let failHits = 0
  const failFetch = async () => { failHits++; throw new Error("down") }
  assert.equal(await negotiateCodexVersion(failFetch, { now }), CODEX_VERSION_BASELINE)
  assert.equal(await negotiateCodexVersion(failFetch, { now }), CODEX_VERSION_BASELINE)
  assert.equal(failHits, 1, "失败 30s 内节流")
  clock += 30_001
  await negotiateCodexVersion(failFetch, { now })
  assert.equal(failHits, 2)

  resetCodexVersionCache()
  let concurrent = 0
  let release
  const gate = new Promise((r) => { release = r })
  const slowFetch = async () => { concurrent++; await gate; return jsonRes({ version: "0.202.0" }) }
  const p1 = negotiateCodexVersion(slowFetch)
  const p2 = negotiateCodexVersion(slowFetch)
  release()
  assert.deepEqual(await Promise.all([p1, p2]), ["0.202.0", "0.202.0"])
  assert.equal(concurrent, 1, "并发共享同一 inflight")
})

test("V5 协商超时回退基线（自带 deadline，不挂死）", async () => {
  const hang = () => new Promise(() => {})
  const v = await negotiateCodexVersion(hang, { timeoutMs: 30 })
  assert.equal(v, CODEX_VERSION_BASELINE)
})

const mkRelay = (fetchImpl, opts = {}) => createRelay({
  fetchImpl,
  getAuth: async () => ({ key: "sk-test" }),
  tokenOf: (a) => a.key,
  resolveRoute: async () => ({ token: "sk-test", platform: "openai" }),
  getHeaders: () => ({ "user-agent": "negotiation-test/1.0" }),
  ttfbMs: 5000, idleMs: 1000, ...opts,
})
const CHAT = "https://api.keyruo.invalid/v1/chat/completions"
const chatBody = JSON.stringify({ model: "gpt-6.1-sol", stream: true, messages: [{ role: "user", content: "hi" }] })

test("V6 relay 桥接 UA 带协商版本，originator/session_id 保持", async () => {
  const seen = []
  const relay = mkRelay(async (url, init) => {
    if (String(url) === CODEX_REGISTRY_URL) return jsonRes({ version: "0.203.0" })
    seen.push({ url: String(url), ua: init.headers.get("user-agent"), originator: init.headers.get("originator"), session: init.headers.get("session_id") })
    return sseRes(sse(textEvents()))
  })
  const res = await relay(CHAT, { method: "POST", headers: { "content-type": "application/json" }, body: chatBody })
  assert.equal(res.status, 200)
  assert.equal(seen.length, 1)
  assert.match(seen[0].url, /\/v1\/responses$/)
  assert.equal(seen[0].ua, "codex_cli_rs/0.203.0 (Windows 11; x86_64) codex-cli")
  assert.equal(seen[0].originator, "codex_cli_rs")
  assert.equal(seen[0].session, RESPONSES_CLIENT_HEADERS.session_id)
})

test("V7 registry 不可达时 relay 仍用基线 UA 桥接（不阻断聊天）", async () => {
  const seen = []
  const relay = mkRelay(async (url, init) => {
    if (String(url) === CODEX_REGISTRY_URL) throw new Error("registry unreachable")
    seen.push(init.headers.get("user-agent"))
    return sseRes(sse(textEvents()))
  })
  const res = await relay(CHAT, { method: "POST", headers: { "content-type": "application/json" }, body: chatBody })
  assert.equal(res.status, 200)
  assert.equal(seen[0], RESPONSES_CLIENT_HEADERS["user-agent"])
})

test("V8 协商期间调用方取消 → 499，共享缓存不被毒化", async () => {
  let registryHits = 0
  let release
  const gate = new Promise((r) => { release = r })
  const relay = mkRelay(async (url) => {
    if (String(url) === CODEX_REGISTRY_URL) { registryHits++; await gate; return jsonRes({ version: "0.204.0" }) }
    return sseRes(sse(textEvents()))
  })
  const ctrl = new AbortController()
  const p = relay(CHAT, { method: "POST", headers: { "content-type": "application/json" }, body: chatBody, signal: ctrl.signal })
  setTimeout(() => ctrl.abort(), 10)
  const res = await p
  assert.equal(res.status, 499)
  release()
  await new Promise((r) => setTimeout(r, 20))
  const res2 = await relay(CHAT, { method: "POST", headers: { "content-type": "application/json" }, body: chatBody })
  assert.equal(res2.status, 200, "取消方不毒化共享协商，后续请求正常")
  assert.equal(registryHits, 1)
})

test("V9 预取消请求零上游包（含 registry）", async () => {
  let hits = 0
  const relay = mkRelay(async () => { hits++; return sseRes(sse(textEvents())) })
  const ctrl = new AbortController()
  ctrl.abort()
  const res = await relay(CHAT, { method: "POST", headers: { "content-type": "application/json" }, body: chatBody, signal: ctrl.signal })
  assert.equal(res.status, 499)
  assert.equal(hits, 0)
})