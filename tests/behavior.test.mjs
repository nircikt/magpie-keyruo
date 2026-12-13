// 运行时行为回归 —— 探针转正（每条对应一个实测发现的 bug，修复前失败/修复后通过）
// B1 POST 超时不重试 / B2 stream 收 JSON 错误信封 / B3 字符串成功码
// B5 token 不落日志 / B6 CREDIT 收窄 / B7 replay 闸 / B8 终局判定 / B9 output 语义 / B10 cost 形状
// B11 目录刷新不降级 / B12 usage 带 UA / KR 静态 key 无 refresh + 真实 /v1/usage 字段
import { test } from "node:test"
import assert from "node:assert/strict"
import { createRelay } from "../src/relay.mjs"
import { createCatalogReader } from "../src/catalog.mjs"
import { dedupeByToken, isTerminalExpiry } from "../src/auth.mjs"
import { asApiError } from "../src/errors.mjs"
import { modelEntry, MODEL_DEFS } from "../src/provider.mjs"
import { KeyRuoPlugin } from "../index.mjs"

const jsonRes = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { "content-type": "application/json" },
})
const mkRelay = (fetchImpl) => createRelay({
  fetchImpl,
  getAuth: async () => ({ type: "api", key: "k" }),
  tokenOf: (a) => a.key,
  getHeaders: () => ({ "user-agent": "test/1.0" }),
})
const mkHooks = (stub) => KeyRuoPlugin({ client: {} }, { fetch: stub })
const sseRes = () => new Response(new ReadableStream({
  start(c) { c.enqueue(new TextEncoder().encode("data: {\"x\":1}\n\n")); c.close() },
}), { status: 200, headers: { "content-type": "text/event-stream" } })

// ---- B1：POST 连接层失败绝不重试（重发 = 双倍计费）----
// A6 口径变更：连接失败过去裸 throw，宿主只消费 Response；统一改 errorResponse（503/504），
// 写请求「已提交/未提交」语义仍由上层工具/UI 负责，这里不新增字段。
test("B1/A6：POST 连接失败不重试，只调一次上游并返回 503 errorResponse", async () => {
  let calls = 0
  const relay = mkRelay(async () => { calls++; throw Object.assign(new Error("ECONNRESET"), { code: "ECONNRESET" }) })
  const out = await relay("https://x/v1/chat/completions", { method: "POST", body: "{}" })
  assert.equal(out.status, 503, "连接失败必须出口 503 Response，不得抛裸错")
  const body = await out.json()
  assert.equal(body.error.code, "upstream_error")
  assert.equal(calls, 1, `POST 失败重发了（调用 ${calls} 次）`)
})

test("B1/A6：超时类错误（name=TimeoutError，message 中性）即使 GET 也不重试，直接 504", async () => {
  let calls = 0
  const relay = mkRelay(async () => { calls++; throw Object.assign(new Error("connection dropped"), { name: "TimeoutError" }) })
  const out = await relay("https://x/v1/models", { method: "GET" })
  assert.equal(out.status, 504, "超时必须出口 504 Response（宿主可识别），不得抛裸错")
  assert.equal(calls, 1)
})

test("B1：GET 连接失败恰好重试一次", async () => {
  let calls = 0
  const relay = mkRelay(async () => {
    calls++
    if (calls === 1) throw Object.assign(new Error("ECONNREFUSED"), { code: "ECONNREFUSED" })
    return jsonRes({ data: [] })
  })
  const out = await relay("https://x/v1/models", { method: "GET" })
  assert.equal(out.status, 200)
  assert.equal(calls, 2)
})

// ---- B2：stream 请求收到 200 JSON 错误信封必须归一，不得当流透传 ----
test("B2：stream:true + 200 JSON 业务错误 → OpenAI 形状 404", async () => {
  const relay = mkRelay(async () => jsonRes({ code: "model_not_found", message: "no such model" }))
  const out = await relay("https://x/v1/chat/completions", {
    method: "POST", body: JSON.stringify({ stream: true }),
  })
  assert.equal(out.status, 404, `错误信封被当流透传（status=${out.status}）`)
  const body = await out.json()
  assert.equal(body.error.code, "model_unavailable")
})

test("B2：stream:true + 真 SSE 正常透传", async () => {
  const relay = mkRelay(async () => sseRes())
  const out = await relay("https://x/v1/chat/completions", {
    method: "POST", body: JSON.stringify({ stream: true }),
  })
  assert.equal(out.status, 200)
  const ct = out.headers.get("content-type")
  assert.ok(ct.includes("text/event-stream"), `SSE 被错误 sniff（ct=${ct}）`)
  const text = await out.text()
  assert.ok(text.includes("data:"))
})

test("B14：text/plain 承载的 JSON 错误信封也 sniff", async () => {
  const relay = mkRelay(async () => new Response('{"code":"model_not_found","message":"no"}', {
    status: 200, headers: { "content-type": "text/plain" },
  }))
  const out = await relay("https://x/v1/chat/completions", { method: "POST", body: "{}" })
  assert.equal(out.status, 404, `text/plain JSON 错误被当成功透传（status=${out.status}）`)
})

// ---- B3：字符串成功码归一 ----
test("B3：code='200'/'0'（字符串）不误判为业务错误", async () => {
  for (const code of ["200", "0"]) {
    const relay = mkRelay(async () => jsonRes({ code, data: { ok: true } }))
    const out = await relay("https://x/v1/chat/completions", { method: "POST", body: "{}" })
    assert.equal(out.status, 200, `字符串成功码 "${code}" 被判 502`)
    await out.text()
  }
})

// ---- B13：/models 错误路径保留上游诊断 ----
test("B13：/models 错误读 body 保留 code/message", async () => {
  const relay = mkRelay(async () => jsonRes({ code: "invalid_token", message: "real reason" }, 401))
  const out = await relay("https://x/v1/models", { method: "GET" })
  const body = await out.json()
  assert.equal(body.error.message, "real reason", "上游诊断信息被丢成『请求失败』")
})

// ---- B6：CREDIT 收窄（权限错误 ≠ 额度不足）----
test("B6：insufficient_scope/credit_check_passed 不再判 429 换号", () => {
  for (const code of ["insufficient_scope", "credit_check_passed"]) {
    const e = asApiError(403, { code, message: "denied" })
    assert.notEqual(e.status, 429, `${code} 被误判 429 → 宿主无限换号`)
  }
})

test("B6 补：真实额度码仍 429（model_requires_credits freepi 实测）", () => {
  for (const code of ["insufficient_balance", "model_requires_credits", "quota_exceeded"]) {
    const e = asApiError(403, { code, message: "需要积分" })
    assert.equal(e.status, 429, `${code} 应走 429 换号`)
  }
})

// ---- B7：replay 闸（顺序两次同 token 只执行一次）----
test("B7：dedupeByToken 顺序（非并发）两次调用走 60s replay，只执行一次", async () => {
  let calls = 0
  const tok = `r-${Math.random()}`
  const a = await dedupeByToken(tok, async () => { calls++; return "ok" })
  const b = await dedupeByToken(tok, async () => { calls++; return "ok2" })
  assert.equal(calls, 1, `一次性 token 被二次消费（执行 ${calls} 次）`)
  assert.equal(a, "ok")
  assert.equal(b, "ok", "replay 应返回首次结果")
})

// ---- B8：终局判定 ----
test("B8：嵌套 error 对象解包（不再 [object Object]）", () => {
  assert.equal(isTerminalExpiry({ code: "invalid_grant" }, 400), true, "真终局码漏判 → 死循环重试")
  assert.equal(isTerminalExpiry({ error: { code: "session_expired" } }, 400), true)
})

test("B8：模型级文案绝不判终局", () => {
  assert.equal(isTerminalExpiry("model_requires_premium", 401), false, "模型级错误标账号死")
  assert.equal(isTerminalExpiry("not_entitled_for_model", 403), false)
})

test("B8 回归：5xx 非终局不变", () => {
  assert.equal(isTerminalExpiry("", 503), false)
})

// ---- B9：def.output 不再污染 limit ----
test("B9：模态对象传给 output 不污染 limit.output（恒为数字）", () => {
  const m = modelEntry({ id: "x", output: { text: true, image: true } })
  assert.equal(typeof m.limit.output, "number", `limit.output 被污染: ${JSON.stringify(m.limit.output)}`)
  assert.equal(m.limit.output, 32000)
  assert.equal(m.capabilities.output.text, true, "模态应进 capabilities.output")
})

test("B9：数字 output 语义不变", () => {
  const m = modelEntry({ id: "x", output: 64000 })
  assert.equal(m.limit.output, 64000)
})

// ---- B10：cost 形状 ----
test("B10：free 模型 cost 是 {input,output} 对象而非标量 0", () => {
  const m = modelEntry({ id: "x", free: true })
  assert.deepEqual(m.cost, { input: 0, output: 0 })
  assert.equal(typeof m.cost, "object")
})

// ---- KR：KeyRuo 静态 API key，无 refresh 钩子；禁止伪 refresh/oauth token 请求 ----
test("KR：auth 无 refresh/refreshLead，且无 oauth/token 请求", async () => {
  let calls = 0
  const hooks = await KeyRuoPlugin({ client: {} }, { fetch: async (url) => { calls++; return jsonRes({}) } })
  assert.equal(hooks.auth.refresh, undefined)
  assert.equal(hooks.auth.refreshLead, undefined)
  assert.equal(calls, 0)
  assert.equal(hooks.auth.methods.some((m) => m.type === "oauth"), false)
})

// ---- usage：KeyRuo /v1/usage 真实形状（balance/remaining/unit/planName/isValid）----
test("KR usage：balance 窗口 aside:true 且无 used，无 signIn/error", async () => {
  const hooks = await KeyRuoPlugin({ client: {} }, { fetch: async () => jsonRes({ isValid: true, balance: 12.5, unit: "CNY", planName: "Pro", daily_usage: [{ requests: 3 }] }) })
  const u = await hooks.auth.usage(async () => ({ type: "api", key: "k" }), {}, {})
  assert.equal(u.signIn, undefined)
  assert.equal(u.error, undefined)
  assert.equal(u.plan, "Pro")
  const bal = u.windows.find((w) => w.name === "余额")
  assert.equal(bal.balance, 12.5)
  assert.equal(bal.aside, true)
  assert.equal(bal.unit, "CNY")
  assert.ok(!("used" in bal))
  // daily_usage 语义未确认：只给 aside display，绝不给 used
  const today = u.windows.find((w) => w.name === "今日请求")
  assert.equal(today.aside, true)
  assert.ok(!("used" in today))
  assert.match(today.display, /3/)
})

test("KR usage：空串/null/false 不得 Number 成 0", async () => {
  const hooks = await KeyRuoPlugin({ client: {} }, { fetch: async () => jsonRes({ isValid: true, balance: "", remaining: null, unit: 123 }) })
  const u = await hooks.auth.usage(async () => ({ type: "api", key: "k" }), {}, {})
  assert.deepEqual(u.windows, [])
  // false 也不能被 Number(false) 吞成 0
  const h2 = await KeyRuoPlugin({ client: {} }, { fetch: async () => jsonRes({ isValid: true, balance: false }) })
  assert.deepEqual((await h2.auth.usage(async () => ({ type: "api", key: "k" }), {}, {})).windows, [])
})

test("KR usage：可注入超时（opts.timeoutMs）不真等 15s，超时只给 error 不 expired", async () => {
  const hooks = await KeyRuoPlugin({ client: {} }, { fetch: () => new Promise(() => {}) })
  const t0 = Date.now()
  const u = await hooks.auth.usage(async () => ({ type: "api", key: "k" }), {}, { timeoutMs: 50 })
  assert.ok(Date.now() - t0 < 2_000, `usage 超时未走注入值（耗时 ${Date.now() - t0}ms）`)
  assert.equal(u.signIn, undefined)
  assert.match(u.error, /timeout/)
})

test("KR usage：403 kept / 401 API_KEY_REQUIRED expired / isValid:false expired", async () => {
  for (const [status, body, want] of [[403, {}, "kept"], [401, { code: "API_KEY_REQUIRED" }, "expired"]]) {
    const hooks = await KeyRuoPlugin({ client: {} }, { fetch: async () => jsonRes(body, status) })
    const u = await hooks.auth.usage(async () => ({ type: "api", key: "k" }), {}, {})
    assert.equal(u.signIn, want, `status=${status}`)
  }
  const h2 = await KeyRuoPlugin({ client: {} }, { fetch: async () => jsonRes({ isValid: false }) })
  assert.equal((await h2.auth.usage(async () => ({ type: "api", key: "k" }), {}, {})).signIn, "expired")
})

test("KR usage：带 UA + 宿主 signal 传导（保留旧 B12）", async () => {
  let seenUA = "", seenSignal
  const hooks = await KeyRuoPlugin({ client: {} }, { fetch: async (_url, init) => { seenUA = init?.headers?.["user-agent"] ?? ""; seenSignal = init?.signal; return jsonRes({ isValid: true, balance: 1 }) } })
  const ctrl = new AbortController()
  await hooks.auth.usage(async () => ({ type: "api", key: "k" }), {}, { signal: ctrl.signal })
  assert.match(seenUA, /magpie-keyruo/)
  assert.ok(seenSignal && !seenSignal.aborted)
  ctrl.abort()
  assert.equal(seenSignal.aborted, true)
})

// ---- B5：catalog 日志与 key 不泄 token ----
test("B5：catalog 失败日志只打 hash，绝不打原始 token", async () => {
  const logs = []
  const reader = createCatalogReader({
    fetchImpl: async () => new Response("boom", { status: 503 }),
    endpoint: "https://x/v1/models",
    parse: (j) => j,
    log: (m) => logs.push(m),
  })
  const secret = "sk-secret-token-abcdef1234567890"
  await reader.read(secret)
  const all = logs.join("\n")
  assert.ok(!all.includes(secret), `原始 token 泄漏进日志: ${all}`)
  assert.match(all, /[0-9a-f]{16}/, "日志应含 hash key")
})

test("P-d：大量不同 token 失败后 failures 有上限（不再无界增长）", async () => {
  const reader = createCatalogReader({
    fetchImpl: async () => new Response("boom", { status: 503 }),
    endpoint: "https://x/v1/models",
    parse: (j) => j,
  })
  for (let i = 0; i < 200; i++) await reader.read(`tok-${i}`)
  // 200 个失败 key > MAX_ENTRIES(64)：淘汰后最初 token 不再命中缓存，会重新打上游。
  let calls = 0
  const counted = createCatalogReader({
    fetchImpl: async () => { calls++; return new Response("boom", { status: 503 }) },
    endpoint: "https://x/v1/models",
    parse: (j) => j,
  })
  for (let i = 0; i < 200; i++) await counted.read(`tok-${i}`)
  await counted.read("tok-0")
  assert.ok(calls >= 201, `expected cache eviction to force refetch, calls=${calls}`)
})

// ---- B11：目录刷新不静默降级 ----
test("B11：动态目录 parse 合并静态元数据（多模态/ reasoning 不因刷新丢失）", async () => {
  const staticDef = MODEL_DEFS[0]
  // 构造：静态表声明 image 能力，上游 /models 只回 id/name
  const reader = createCatalogReader({
    fetchImpl: async () => jsonRes({ data: [{ id: staticDef.id, name: "Refreshed" }] }),
    endpoint: "https://x/v1/models",
    parse: (payload) => {
      const staticDefs = Object.fromEntries(MODEL_DEFS.map((d) => [d.id, d]))
      return Object.fromEntries((payload.data ?? []).map((m) => {
        const base = staticDefs[m.id] ?? {}
        return [m.id, modelEntry({ ...base, id: m.id, name: m.name ?? base.name, context: m.context ?? base.context, output: m.output ?? base.output }, { dynamic: true })]
      }))
    },
  })
  const models = await reader.read("tok-x")
  const m = models[staticDef.id]
  assert.ok(m, "刷新后模型消失")
  // 用 imageCaps 场景验证合并：给 def 加 inputCaps 的静态 def
  const reader2 = createCatalogReader({
    fetchImpl: async () => jsonRes({ data: [{ id: "m2" }] }),
    endpoint: "https://x/v1/models",
    parse: (payload) => {
      const staticDefs = { m2: { id: "m2", inputCaps: { text: true, image: true, audio: false, video: false, pdf: false }, reasoning: true } }
      return Object.fromEntries((payload.data ?? []).map((mm) => {
        const base = staticDefs[mm.id] ?? {}
        return [mm.id, modelEntry({ ...base, id: mm.id, name: mm.name ?? base.name }, { dynamic: true })]
      }))
    },
  })
  const m2 = (await reader2.read("tok-y"))["m2"]
  assert.equal(m2.capabilities.input.image, true, "静态多模态声明在目录刷新后丢失（静默降级）")
  assert.equal(m2.capabilities.reasoning, true, "静态 reasoning 声明在目录刷新后丢失")
})

test("B11 端到端：index 的 catalog parse 真实现同样不降级", async () => {
  // 直接断言 index.mjs 的 parse 逻辑：上游只回 id/name，静态 def 的 reasoning/toolcall 保留
  const hooks = await mkHooks(async (url) => {
    if (String(url).endsWith("/models")) return jsonRes({ data: [{ id: "gpt-6.1-sol", name: "Upstream Name" }] })
    throw new Error("unexpected")
  })
  const models = await hooks.provider.models({}, { auth: { type: "api", key: "k-live" } })
  const m = models["gpt-6.1-sol"]
  assert.ok(m, "动态目录丢失静态模型")
  assert.equal(m.name, "Upstream Name", "上游 name 应覆盖")
  assert.equal(m.toolcall, true, "动态形态顶层 toolcall")
  assert.equal(typeof m.limit.output, "number", "limit.output 被污染")
})

// ---- B2 补：sniff 不再 clone（重包后原响应可正常消费）----
test("P-a：非流式 JSON 正常响应内容与头完整（无业务错误时）", async () => {
  const payload = { code: 200, data: { choices: [{ message: { content: "hi" } }] } }
  const relay = mkRelay(async () => jsonRes(payload))
  const out = await relay("https://x/v1/chat/completions", { method: "POST", body: "{}" })
  assert.equal(out.status, 200)
  assert.deepEqual(await out.json(), payload)
  assert.equal(out.headers.get("content-type"), "application/json")
})
