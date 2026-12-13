// 第六轮审计回归：relay 传输错误只认 name/code、POST 统一 errorResponse、
// opaqueredirect 归一、check 门秘密扫描覆盖 .js。
// 口径：绝不靠 message 文案判超时/取消（AJ 铁律）；所有临时夹具写在系统 TEMP 并清理。
import { test } from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, copyFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { createRelay } from "../src/relay.mjs"

for (const k of ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "DUCKAI_PROXY",
  "https_proxy", "http_proxy", "all_proxy", "duckai_proxy"]) process.env[k] = ""

const CHAT = "https://api.keyruo.invalid/v1/chat/completions"
const MODELS = "https://api.keyruo.invalid/v1/models"
const mkRelay = (fetchImpl, opts = {}) => createRelay({
  fetchImpl,
  getAuth: async () => ({ key: "sk-audit6-fixture" }),
  tokenOf: (a) => a.key,
  getHeaders: () => ({ "user-agent": "audit6/1.0" }),
  ttfbMs: 5000, idleMs: 1000, ...opts,
})
const jsonRes = (obj, status = 200) => new Response(JSON.stringify(obj), {
  status, headers: { "content-type": "application/json" },
})
const tagged = (message, props) => Object.assign(new Error(message), props)
const errBody = async (res, status, code) => {
  assert.equal(res.status, status, `status=${res.status}`)
  const body = await res.json()
  assert.equal(body.error.code, code)
  assert.equal(body.error.status, status)
  assert.equal(body.error.type, "api_error")
  return body
}

// ---- 1. 超时/取消分类只认 name/code -----------------------------------------
test("A6-C1 undici 超时 code（message 中性）→ 504 且 GET 不重试", async () => {
  let calls = 0
  const relay = mkRelay(async () => { calls++; throw tagged("socket closed", { code: "UND_ERR_HEADERS_TIMEOUT" }) })
  const body = await errBody(await relay(MODELS, { method: "GET" }), 504, "upstream_error")
  assert.match(body.error.message, /超时/)
  assert.equal(calls, 1, "超时类错误不得重试")
})

test("A6-C2 TimeoutError name（message 中性）→ 504，POST 不重试", async () => {
  let calls = 0
  const relay = mkRelay(async () => { calls++; throw tagged("connection dropped", { name: "TimeoutError" }) })
  const body = await errBody(await relay(CHAT, { method: "POST", body: "{}" }), 504, "upstream_error")
  assert.match(body.error.message, /超时/)
  assert.equal(calls, 1)
})

test("A6-C3 message 含 timeout 但 name/code 无关 → 不再误判超时（GET 照常重试）", async () => {
  let calls = 0
  const relay = mkRelay(async () => {
    calls++
    if (calls === 1) throw new Error("upstream TTFB timeout") // 仅 message 命中，name/code 无关
    return jsonRes({ data: [] })
  })
  const out = await relay(MODELS, { method: "GET" })
  assert.equal(out.status, 200, "message 文案仍被当超时 → 分类没改成 name/code 口径")
  assert.equal(calls, 2, "这类连接错误应走一次 GET 重试")
})

test("A6-C4 UND_ERR_SOCKET → 网络不可达 503（POST 不重试）", async () => {
  let calls = 0
  const relay = mkRelay(async () => { calls++; throw tagged("read failed", { code: "UND_ERR_SOCKET" }) })
  const body = await errBody(await relay(CHAT, { method: "POST", body: "{}" }), 503, "upstream_error")
  assert.match(body.error.message, /连接失败/)
  assert.equal(calls, 1)
})

test("A6-C5 AbortError / ABORT_ERR 仍即时 499（取消语义不变）", async () => {
  for (const error of [tagged("whatever", { name: "AbortError" }), tagged("whatever", { code: "ABORT_ERR" })]) {
    let calls = 0
    const relay = mkRelay(async () => { calls++; throw error })
    await errBody(await relay(CHAT, { method: "POST", body: "{}" }), 499, "request_cancelled")
    assert.equal(calls, 1)
  }
})

// ---- 2. POST/GET 连接失败统一 errorResponse，不再裸 throw --------------------
test("A6-P1 POST 连接失败统一 503 errorResponse（不再裸 throw，零重试）", async () => {
  let calls = 0
  const relay = mkRelay(async () => { calls++; throw tagged("ECONNRESET", { code: "ECONNRESET" }) })
  // 口径变更：过去此处裸 throw，宿主只消费 Response；改为标准 errorResponse，
  // 不新增 submitted/ambiguous 字段（写请求「已提交/未提交」沿用上层既有约定）。
  const body = await errBody(await relay(CHAT, { method: "POST", body: JSON.stringify({ model: "m" }) }), 503, "upstream_error")
  assert.match(body.error.message, /连接失败/)
  assert.equal(calls, 1)
})

test("A6-P2 GET 网络错误重试一次后仍失败 → 503 errorResponse（不再裸 throw）", async () => {
  let calls = 0
  const relay = mkRelay(async () => { calls++; throw tagged("ECONNREFUSED", { code: "ECONNREFUSED" }) })
  await errBody(await relay(MODELS, { method: "GET" }), 503, "upstream_error")
  assert.equal(calls, 2)
})

test("A6-P3 一方取消不毒化并发调用，另一方照常 200", async () => {
  const relay = mkRelay(async (_url, init) => {
    await new Promise((r) => setTimeout(r, 30))
    if (init?.signal?.aborted) throw tagged("caller gone", { name: "AbortError" })
    return jsonRes({ code: 0, ok: true })
  }, { ttfbMs: 2000 })
  const ctrl = new AbortController()
  const pA = relay(CHAT, { method: "POST", body: "{}", signal: ctrl.signal })
  const pB = relay(CHAT, { method: "POST", body: "{}" })
  await new Promise((r) => setTimeout(r, 5))
  ctrl.abort()
  const [a, b] = await Promise.all([pA, pB])
  await errBody(a, 499, "request_cancelled")
  assert.equal(b.status, 200)
  await b.text()
})

// ---- 3. 真本地 302 + opaqueredirect 识别 ------------------------------------
async function withRedirectServer(t) {
  const server = http.createServer((_req, res) => {
    res.writeHead(302, { location: "/v1/after-login" })
    res.end("redirecting")
  })
  await new Promise((r) => server.listen(0, "127.0.0.1", r))
  t.after(async () => {
    server.closeAllConnections?.()
    await new Promise((r) => server.close(r))
  })
  return `http://127.0.0.1:${server.address().port}/v1/chat/completions`
}

test("A6-R1 真 fetch + 本地真 302：得到带 location 诊断的 502（不泛化）", async (t) => {
  const url = await withRedirectServer(t)
  const relay = mkRelay((u, init) => fetch(u, init)) // 真 fetch，不打桩
  const body = await errBody(await relay(url, { method: "GET" }), 502, "upstream_error")
  assert.match(body.error.message, /上游重定向 302/)
  assert.match(body.error.message, /已拦截，不跟随/)
  assert.match(body.error.message, /after-login/)
})

test("A6-R2 opaqueredirect（status 0/无头）也归一为重定向 502，不是泛化 502", async (t) => {
  const url = await withRedirectServer(t)
  const relay = mkRelay(async (u, init) => {
    const r = await fetch(u, init) // 真 fetch 打真 302
    assert.equal(r.status, 302, "夹具服务必须给真 302")
    // Node24 undici 的 manual 返回 basic 302；浏览器/部分宿主 fetchImpl 会映射成
    // opaqueredirect（status 0 + 隐藏头）。只改写这个运行时类型映射，网络仍是真 fetch。
    Object.defineProperties(r, {
      type: { value: "opaqueredirect", configurable: true },
      status: { value: 0, configurable: true },
      statusText: { value: "", configurable: true },
      headers: { value: new Headers(), configurable: true },
    })
    return r
  })
  const body = await errBody(await relay(url, { method: "GET" }), 502, "upstream_error")
  assert.match(body.error.message, /上游重定向/)
  assert.match(body.error.message, /已拦截，不跟随/)
})

// ---- 4. check.mjs 秘密扫描覆盖 .js -----------------------------------------
test("A6-G1 check.mjs 秘密扫描覆盖 .js（与编码扫描同口径）", { timeout: 15000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), "keyruo-a6-check-"))
  try {
    mkdirSync(join(dir, "scripts"))
    mkdirSync(join(dir, "src"))
    copyFileSync(fileURLToPath(new URL("../scripts/check.mjs", import.meta.url)), join(dir, "scripts", "check.mjs"))
    writeFileSync(join(dir, "package.json"), JSON.stringify({
      type: "module", name: "fixture", main: "./index.mjs", exports: "./index.mjs",
      magpie: { name: "fixture", providers: {} }, engines: { node: ">=18" }, files: [],
    }))
    // check.mjs 在扫描后还会硬读这三个源码文件做日志纪律检查，夹具补齐避免 ENOENT 早退。
    for (const f of ["panel.mjs", "tools.mjs", "mask.mjs"]) writeFileSync(join(dir, "src", f), "// fixture\n")
    writeFileSync(join(dir, "fixture.js"), `export const leaked = "sk-${"A".repeat(28)}"\n`)
    const proc = spawnSync(process.execPath, [join(dir, "scripts", "check.mjs")], {
      encoding: "utf8", timeout: 12000,
      env: { ...process.env, HTTPS_PROXY: "", HTTP_PROXY: "", ALL_PROXY: "", DUCKAI_PROXY: "",
        https_proxy: "", http_proxy: "", all_proxy: "", duckai_proxy: "" },
    })
    assert.match(proc.stdout ?? "", /fixture\.js 无 疑似真 API key/, "check.mjs 未把 .js 纳入秘密扫描")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
