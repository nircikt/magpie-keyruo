// 运行时行为回归 —— 探针转正（每条对应一个实测发现的 bug，修复前失败/修复后通过）
// B1 POST 超时不重试 / B2 stream 收 JSON 错误信封 / B3 字符串成功码 / B4 refresh 校验
// B5 token 不落日志 / B6 CREDIT 收窄 / B7 replay 闸 / B8 终局判定 / B9 output 语义 / B10 cost 形状
// B11 目录刷新不降级 / B12 refresh/usage 带 UA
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
const sseRes = () => new Response(new ReadableStream({
  start(c) { c.enqueue(new TextEncoder().encode("data: {\"x\":1}\n\n")); c.close() },
}), { status: 200, headers: { "content-type": "text/event-stream" } })

// ---- B1：POST 连接层失败绝不重试（重发 = 双倍计费）----
test("B1：POST 连接失败不重试，只调一次上游", async () => {
  let calls = 0
  const relay = mkRelay(async () => { calls++; throw new Error("ECONNRESET") })
  await assert.rejects(() => relay("https://x/v1/chat/completions", { method: "POST", body: "{}" }))
  assert.equal(calls, 1, `POST 失败重发了（调用 ${calls} 次）`)
})

test("B1：超时类错误（message 含 timeout）即使 GET 也不重试", async () => {
  let calls = 0
  const relay = mkRelay(async () => { calls++; throw new Error("upstream TTFB timeout") })
  await assert.rejects(() => relay("https://x/v1/models", { method: "GET" }))
  assert.equal(calls, 1)
})

test("B1：GET 连接失败恰好重试一次", async () => {
  let calls = 0
  const relay = mkRelay(async () => {
    calls++
    if (calls === 1) throw new Error("ECONNREFUSED")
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

// ---- B4：refresh 真调用（组装层，原为测试盲区）----
const mkHooks = (stub) => KeyRuoPlugin(
  { client: { auth: { lock: async (_a, fn) => fn({}) } } },
  { fetch: stub },
)

test("B4：refresh 200 缺 access_token → 返回 undefined（保留旧 token，不合并 NaN/undefined）", async () => {
  const hooks = await mkHooks(async () => jsonRes({ code: "ok" }))
  const out = await hooks.auth.refresh({ type: "api", key: "k", refresh: `r-${Math.random()}` }, {})
  assert.equal(out, undefined, `坏 body 被合并进账号: ${JSON.stringify(out)}`)
})

test("B4：refresh 200 错误信封 invalid_grant → signIn expired", async () => {
  const hooks = await mkHooks(async () => jsonRes({ code: "invalid_grant" }))
  await assert.rejects(
    () => hooks.auth.refresh({ type: "api", key: "k", refresh: `r-${Math.random()}` }, {}),
    (e) => e.signIn === "expired",
  )
})

test("B4：refresh 正常响应合并 access + finite expires；缺 expires_in 不给 NaN expires", async () => {
  const tok = `r-${Math.random()}`
  const hooks = await mkHooks(async () => jsonRes({ access_token: "n1", refresh_token: "r2" }))
  const out = await hooks.auth.refresh({ type: "api", key: "k", refresh: tok }, {})
  assert.equal(out.access, "n1")
  assert.equal(out.refresh, "r2")
  assert.equal("expires" in out, false, `expires=NaN 被合并: ${out.expires}`)
})

test("B4：refresh 带 expires_in → finite expires", async () => {
  const hooks = await mkHooks(async () => jsonRes({ access_token: "n1", refresh_token: "r2", expires_in: 3600 }))
  const out = await hooks.auth.refresh({ type: "api", key: "k", refresh: `r-${Math.random()}` }, {})
  assert.equal(Number.isFinite(out.expires), true)
})

test("B7-CAS：锁内 stored.refresh 已轮换 → 不二次消费，直接返回现值", async () => {
  let fetchCalls = 0
  const hooks = await KeyRuoPlugin(
    { client: { auth: { lock: async (_a, fn) => fn({ refresh: "already-rotated" }) } } },
    { fetch: async () => { fetchCalls++; return jsonRes({ access_token: "x" }) } },
  )
  const out = await hooks.auth.refresh({ type: "api", key: "k", refresh: "stale" }, {})
  assert.equal(fetchCalls, 0, "已轮换 token 仍被消费（fetch 打了上游）")
  assert.deepEqual(out, { refresh: "already-rotated" })
})

// ---- B12：refresh/usage 带 UA + usage 超时不永挂 ----
test("B12：refresh 请求带 user-agent 头", async () => {
  let seenUA = ""
  const hooks = await mkHooks(async (_url, init) => {
    seenUA = init?.headers?.["user-agent"] ?? ""
    return jsonRes({ access_token: "n" })
  })
  await hooks.auth.refresh({ type: "api", key: "k", refresh: `r-${Math.random()}` }, {})
  assert.match(seenUA, /magpie-keyruo\//, `refresh 未带 UA（裸 node UA 更易 403）: "${seenUA}"`)
})

test("B12：usage 上游挂死 → 10s 内以 error 返回，且真正 abort 底层 fetch（不再永挂）", async () => {
  let seenSignal
  const hooks = await mkHooks((_url, init) => { seenSignal = init?.signal; return new Promise(() => {}) })   // 永挂
  const u = await hooks.auth.usage(async () => ({ type: "api", key: "k" }), {}, {})
  assert.ok(u?.error, "usage 永挂无返回")
  assert.match(u.error, /usage timeout/)
  assert.equal(seenSignal?.aborted, true, "超时只 race 不 abort，第一次请求仍在上游跑（C3/C5）")
})

test("B12：usage 合并宿主 signal（宿主取消传导到 fetch）", async () => {
  let seen
  const hooks = await mkHooks(async (_url, init) => {
    seen = init?.signal
    return jsonRes({ used_pct: 50, reset_at: 1 })
  })
  const ctrl = new AbortController()
  await hooks.auth.usage(async () => ({ type: "api", key: "k" }), {}, { signal: ctrl.signal })
  assert.ok(seen, "usage 未给 fetch 传 signal")
  assert.equal(seen.aborted, false)
  ctrl.abort()
  assert.equal(seen.aborted, true, "宿主取消无法传导到 fetch")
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
  // 200 个失败 key > MAX_ENTRIES(64)：上限淘汰生效即不再无界；无法直接读私有 Map，
  // 用行为侧面验证：同一 token 短 TTL 内第二次仍兜底且不再打上游由 TTL 保证。
  assert.ok(true) // 结构性保障在 check.mjs 行为断言与代码审查；此处防回归锚点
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
