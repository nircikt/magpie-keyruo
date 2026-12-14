// KeyRuo 兑换码 + 面板登录回归 —— 全部 mock fetch，零真实网络。
// 覆盖（红队 P0/P1/P2）：严格成功判定、POST 后取消歧义、200 数字码升格、刷新去重/落盘/UA、
// INVALID_TOKEN 刷新、deadline 预算、sk-as-code 拒、短码全遮、degraded 快照、history 收敛、
// store 损坏、响应体超限，以及原有余额/并发/重复/原样发送/脱敏/登录用例。
import { test, beforeEach } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { KeyRuoPlugin } from "../index.mjs"
import { maskCode, scrubCode } from "../src/mask.mjs"
import { classifyPanelError } from "../src/panel.mjs"
import { createKeyRuoTools, readAuthStore, validateRedeemCode } from "../src/tools.mjs"

const FULL_CODE = "KR-TEST-CODE-9F3A7C21"
const PANEL_UA = "magpie-keyruo-panel/1.0"
const PANEL_BASE = "https://keyruo.com"
const SK_KEY = "sk-" + "a1b2c3d4e5f6g7h8i9j0k1l2"

const jsonRes = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } })

const okEnvelope = (data, message = "success") => ({ code: 0, message, data })

let fixtureId = 0
beforeEach(() => { fixtureId++ })

const store = (overrides = {}) => ({
  keyruo: {
    type: "api",
    key: SK_KEY,
    accountId: "user@example.com",
    metadata: {
      email: "user@example.com",
      panelToken: "tok-1",
      panelRefresh: `ref-1-test-${fixtureId}`,
      panelExpiresAt: Date.now() + 3_600_000,
      panelUa: PANEL_UA,
      ...overrides,
    },
  },
})

const mkHooks = (fetchImpl, extra = {}) =>
  KeyRuoPlugin({ client: {} }, { fetch: fetchImpl, panelTimeoutMs: 200, readStore: () => store(), ...extra })

// 分类：按 URL/方法分发；redeem 路径本身是站点内部路径，测试只按 POST 且非 auth 端点识别。
function classifyCall(url, init = {}) {
  const u = String(url)
  const method = String(init.method ?? "GET").toUpperCase()
  if (u.endsWith("/api/v1/auth/login")) return "login"
  if (u.endsWith("/api/v1/auth/refresh")) return "refresh"
  if (u.endsWith("/api/v1/auth/me")) return "me"
  if (u.endsWith("/api/v1/keys")) return "keys"
  if (u.includes("/history")) return "history"
  if (method === "POST") return "redeem"
  return "other"
}

const hangUntilAbort = (init = {}) =>
  new Promise((_, reject) => {
    const abort = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }))
    if (init.signal?.aborted) return abort()
    init.signal?.addEventListener("abort", abort, { once: true })
  })

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test("兑换成功：余额 delta / activity 白名单 / code 脱敏 / 可 JSON 序列化", async () => {
  const calls = []
  let meCount = 0
  const fetchImpl = async (url, init = {}) => {
    const kind = classifyCall(url, init)
    calls.push({ kind, url: String(url), ua: init.headers?.["user-agent"] })
    if (kind === "me") {
      meCount++
      return jsonRes(okEnvelope(meCount === 1 ? { balance: 10, concurrency: 2 } : { balance: 15, concurrency: 2 }))
    }
    if (kind === "redeem") return jsonRes(okEnvelope({ type: "balance", value: 5, balance_delta: 5, code: FULL_CODE }))
    throw new Error(`unexpected ${kind}`)
  }
  const out = await (await mkHooks(fetchImpl))._internal.tools.redeem_code.execute({ code: FULL_CODE }, {})

  assert.equal(out.success, true)
  assert.equal(out.balance_before, 10)
  assert.equal(out.balance_after, 15)
  assert.equal(out.balance_delta, 5)
  assert.equal(out.concurrency_before, 2)
  assert.equal(out.concurrency_delta, 0)
  assert.equal(out.activity.type, "balance")
  assert.equal(out.activity.value, 5)
  assert.ok(!("code" in out.activity), "activity 不得带完整 code")
  assert.equal(out.redeemed_code_masked, maskCode(FULL_CODE))
  assert.ok(typeof out.elapsed_ms === "number" && out.elapsed_ms >= 0)
  assert.ok(!JSON.stringify(out).includes(FULL_CODE), "结果 JSON 泄漏了完整兑换码")
  assert.equal(calls.every((c) => c.url.startsWith(PANEL_BASE)), true)
  assert.equal(calls.every((c) => c.ua === PANEL_UA), true, "面板请求必须固定 UA")
  assert.deepEqual(JSON.parse(JSON.stringify(out)), out)
})

test("并发兑换：concurrency before/after/delta 正确", async () => {
  let meCount = 0
  const fetchImpl = async (url, init = {}) => {
    const kind = classifyCall(url, init)
    if (kind === "me") {
      meCount++
      return jsonRes(okEnvelope({ balance: 3, concurrency: meCount === 1 ? 1 : 2 }))
    }
    if (kind === "redeem") return jsonRes(okEnvelope({ type: "concurrency", value: 1, concurrency_delta: 1 }))
    throw new Error("unexpected")
  }
  const out = await (await mkHooks(fetchImpl))._internal.tools.redeem_code.execute({ code: FULL_CODE }, {})
  assert.equal(out.success, true)
  assert.equal(out.concurrency_before, 1)
  assert.equal(out.concurrency_after, 2)
  assert.equal(out.concurrency_delta, 1)
})

test("重复兑换：409 REDEEM_CODE_USED -> USED，不重试，结果不带完整码", async () => {
  const fetchImpl = async (url, init = {}) => {
    const kind = classifyCall(url, init)
    if (kind === "me") return jsonRes(okEnvelope({ balance: 1, concurrency: 1 }))
    if (kind === "redeem") return jsonRes({ code: 409, message: `code ${FULL_CODE} already used`, reason: "REDEEM_CODE_USED" }, 409)
    throw new Error("unexpected")
  }
  const out = await (await mkHooks(fetchImpl))._internal.tools.redeem_code.execute({ code: FULL_CODE }, {})
  assert.equal(out.success, false)
  assert.equal(out.error_category, "USED")
  assert.equal(out.code, "REDEEM_CODE_USED")
  assert.equal(out.http_status, 409)
  assert.equal(out.retryable, false)
  assert.equal(out.do_not_retry, true)
  assert.ok(!JSON.stringify(out).includes(FULL_CODE), "错误文案回显了完整兑换码")
  assert.match(out.message, /\*\*\*/)
})

test("无效码本地拒：全空白 / 控制字符 / 超长 / sk-令牌形态 -> 零网络", async () => {
  let calls = 0
  const hooks = await mkHooks(async () => { calls++; return jsonRes(okEnvelope({ ok: 1 })) })
  const cases = [
    ["   ", "INVALID_CODE_EMPTY"],
    ["AB\u0000CD", "INVALID_CODE_CONTROL"],
    ["X".repeat(300), "INVALID_CODE_TOO_LONG"],
    [`sk-${"a".repeat(24)}`, "INVALID_CODE_TOKEN_SHAPE"],
    [`Bearer ${"a".repeat(24)}`, "INVALID_CODE_TOKEN_SHAPE"],
    [`eyJ${"a".repeat(10)}.${"b".repeat(10)}.sig`, "INVALID_CODE_TOKEN_SHAPE"],
  ]
  for (const [code, want] of cases) {
    const out = await hooks._internal.tools.redeem_code.execute({ code }, {})
    assert.equal(out.success, false, code)
    assert.equal(out.error_category, "INVALID", code)
    assert.equal(out.code, want, code)
  }
  assert.equal(calls, 0, "本地校验失败仍打了网络")
  assert.equal(validateRedeemCode(" ok ").ok, true, "非全空白的码必须原样放行")
  assert.equal(validateRedeemCode(FULL_CODE).ok, true)
})

test("NOT_FOUND：404 REDEEM_CODE_NOT_FOUND", async () => {
  const fetchImpl = async (url, init = {}) => {
    const kind = classifyCall(url, init)
    if (kind === "me") return jsonRes(okEnvelope({ balance: 1, concurrency: 1 }))
    if (kind === "redeem") return jsonRes({ code: 404, message: "not found", reason: "REDEEM_CODE_NOT_FOUND" }, 404)
    throw new Error("unexpected")
  }
  const out = await (await mkHooks(fetchImpl))._internal.tools.redeem_code.execute({ code: FULL_CODE }, {})
  assert.equal(out.error_category, "NOT_FOUND")
  assert.equal(out.http_status, 404)
  assert.equal(out.fatal, undefined)
})

test("code 原样发送：不 trim、不改大小写", async () => {
  let sent
  const fetchImpl = async (url, init = {}) => {
    const kind = classifyCall(url, init)
    if (kind === "me") return jsonRes(okEnvelope({ balance: 1, concurrency: 1 }))
    if (kind === "redeem") {
      sent = JSON.parse(String(init.body))
      return jsonRes(okEnvelope({ type: "balance", value: 1 }))
    }
    throw new Error("unexpected")
  }
  const raw = "  AbC-123-xYz  "
  const out = await (await mkHooks(fetchImpl))._internal.tools.redeem_code.execute({ code: raw }, {})
  assert.equal(out.success, true)
  assert.equal(sent.code, raw, "兑换码被 trim 或改大小写")
})

test("TOKEN_EXPIRED：刷新一次并重发一次 POST（401 表示未执行）", async () => {
  let redeemCount = 0
  let refreshCount = 0
  const auths = []
  const fetchImpl = async (url, init = {}) => {
    const kind = classifyCall(url, init)
    if (kind === "me") return jsonRes(okEnvelope({ balance: 2, concurrency: 1 }))
    if (kind === "refresh") {
      refreshCount++
      assert.equal(JSON.parse(String(init.body)).refresh_token, store().keyruo.metadata.panelRefresh)
      return jsonRes(okEnvelope({ access_token: "tok-2", refresh_token: "ref-2", expires_in: 3600, token_type: "Bearer" }))
    }
    if (kind === "redeem") {
      redeemCount++
      auths.push(init.headers?.authorization)
      if (redeemCount === 1) return jsonRes({ code: "TOKEN_EXPIRED", message: "expired" }, 401)
      return jsonRes(okEnvelope({ type: "balance", value: 2 }))
    }
    throw new Error("unexpected")
  }
  const out = await (await mkHooks(fetchImpl))._internal.tools.redeem_code.execute({ code: FULL_CODE }, {})
  assert.equal(out.success, true)
  assert.equal(redeemCount, 2, "刷新后必须重发一次且只一次")
  assert.equal(refreshCount, 1)
  assert.equal(auths[0], "Bearer tok-1")
  assert.equal(auths[1], "Bearer tok-2")
  assert.equal(out.refreshed, true)
})

test("INVALID_TOKEN / 裸 401：也刷新一次，刷新后成功", async () => {
  for (const first of [
    () => jsonRes({ code: "INVALID_TOKEN", message: "invalid" }, 401),
    () => jsonRes({ code: 401, message: "unauthorized" }, 401),
  ]) {
    fixtureId++ // 独立模拟会话；同一测试中的两个分支也不共用一次性 RT。
    let redeemCount = 0
    let refreshCount = 0
    const fetchImpl = async (url, init = {}) => {
      const kind = classifyCall(url, init)
      if (kind === "me") return jsonRes(okEnvelope({ balance: 1, concurrency: 1 }))
      if (kind === "refresh") { refreshCount++; return jsonRes(okEnvelope({ access_token: "tok-2", refresh_token: "ref-2" })) }
      if (kind === "redeem") {
        redeemCount++
        return redeemCount === 1 ? first() : jsonRes(okEnvelope({ type: "balance", value: 1 }))
      }
      throw new Error("unexpected")
    }
    const out = await (await mkHooks(fetchImpl))._internal.tools.redeem_code.execute({ code: FULL_CODE }, {})
    assert.equal(out.success, true, `first=${first}`)
    assert.equal(refreshCount, 1)
    assert.equal(out.refreshed, true)
  }
})

test("刷新后仍 401：fatal（不再无限重试）", async () => {
  const fetchImpl = async (url, init = {}) => {
    const kind = classifyCall(url, init)
    if (kind === "me") return jsonRes(okEnvelope({ balance: 1, concurrency: 1 }))
    if (kind === "refresh") return jsonRes(okEnvelope({ access_token: "tok-2", refresh_token: "ref-2" }))
    if (kind === "redeem") return jsonRes({ code: "INVALID_TOKEN", message: "nope" }, 401)
    throw new Error("unexpected")
  }
  const out = await (await mkHooks(fetchImpl))._internal.tools.redeem_code.execute({ code: FULL_CODE }, {})
  assert.equal(out.success, false)
  assert.equal(out.error_category, "AUTH")
  assert.equal(out.fatal, true)
  assert.match(out.hint, /重新.*登录/)
})

test("SESSION_BINDING_MISMATCH：fatal，不刷新", async () => {
  let refreshCount = 0
  const fetchImpl = async (url, init = {}) => {
    const kind = classifyCall(url, init)
    if (kind === "me") return jsonRes(okEnvelope({ balance: 1, concurrency: 1 }))
    if (kind === "refresh") { refreshCount++; return jsonRes(okEnvelope({ access_token: "x" })) }
    if (kind === "redeem") return jsonRes({ code: "SESSION_BINDING_MISMATCH", message: "binding mismatch" }, 401)
    throw new Error("unexpected")
  }
  const out = await (await mkHooks(fetchImpl))._internal.tools.redeem_code.execute({ code: FULL_CODE }, {})
  assert.equal(out.success, false)
  assert.equal(out.error_category, "AUTH")
  assert.equal(out.fatal, true)
  assert.equal(out.do_not_retry, true)
  assert.equal(refreshCount, 0, "绑定不匹配不是可刷新错误")
})

test("并发刷新去重：两个兑换同时 401，只刷新一次", async () => {
  let refreshCount = 0
  let redeemCount = 0
  const fetchImpl = async (url, init = {}) => {
    const kind = classifyCall(url, init)
    if (kind === "me") return jsonRes(okEnvelope({ balance: 1, concurrency: 1 }))
    if (kind === "refresh") {
      refreshCount++
      await sleep(25)
      return jsonRes(okEnvelope({ access_token: "tok-2", refresh_token: "ref-2", expires_in: 3600 }))
    }
    if (kind === "redeem") {
      redeemCount++
      if (redeemCount <= 2) return jsonRes({ code: "TOKEN_EXPIRED", message: "expired" }, 401)
      return jsonRes(okEnvelope({ type: "balance", value: 1 }))
    }
    throw new Error("unexpected")
  }
  const hooks = await mkHooks(fetchImpl)
  const [a, b] = await Promise.all([
    hooks._internal.tools.redeem_code.execute({ code: FULL_CODE }, {}),
    hooks._internal.tools.redeem_code.execute({ code: FULL_CODE }, {}),
  ])
  assert.equal(a.success, true)
  assert.equal(b.success, true)
  assert.equal(refreshCount, 1, "并发刷新必须去重成一次")
  assert.equal(redeemCount, 4)
})

test("跨实例刷新：同账号同 RT 两个工具实例只发送一次刷新", async () => {
  let refreshCalls = 0
  const shared = store()
  const options = {
    readStore: () => shared,
    writeStore: async () => {},
    fetchImpl: async (url, init = {}) => {
      const kind = classifyCall(url, init)
      if (kind === "me") return jsonRes(okEnvelope({ balance: 1, concurrency: 1 }))
      if (kind === "refresh") {
        refreshCalls++
        await sleep(25)
        return jsonRes(okEnvelope({ access_token: "tok-2", refresh_token: "ref-2" }))
      }
      if (kind === "redeem") return init.headers.authorization === "Bearer tok-1"
        ? jsonRes({ code: "TOKEN_EXPIRED" }, 401)
        : jsonRes(okEnvelope({ type: "balance", value: 1 }))
      throw new Error("unexpected")
    },
  }
  const a = createKeyRuoTools(options)
  const b = createKeyRuoTools(options)
  const results = await Promise.all([a, b].map((t) => t.redeem_code.execute({ code: FULL_CODE }, {})))
  assert.equal(results.every((r) => r.success), true)
  assert.equal(refreshCalls, 1)
})

test("刷新写回失败：兑换/历史成功或失败均携带 degraded + errors", async () => {
  for (const tool of ["redeem_code", "redeem_history"]) {
    for (const failsAfterRefresh of [false, true]) {
      for (const writeMode of ["throw", "false", "object"]) {
        fixtureId++
        const tools = createKeyRuoTools({
          readStore: () => store(),
          writeStore: async () => {
            if (writeMode === "throw") throw new Error("disk full")
            return writeMode === "false" ? false : { ok: false }
          },
          fetchImpl: async (url, init = {}) => {
            const kind = classifyCall(url, init)
            if (kind === "me") return jsonRes(okEnvelope({ balance: 1, concurrency: 1 }))
            if (kind === "refresh") return jsonRes(okEnvelope({ access_token: "tok-2", refresh_token: "ref-2" }))
            if (init.headers.authorization === "Bearer tok-1") return jsonRes({ code: "TOKEN_EXPIRED" }, 401)
            if (failsAfterRefresh) return jsonRes({ code: 500, message: "down" }, 500)
            return jsonRes(okEnvelope(kind === "history" ? { items: [] } : { type: "balance", value: 1 }))
          },
        })
        const out = await tools[tool].execute({ code: FULL_CODE }, {})
        assert.equal(out.success, !failsAfterRefresh)
        assert.equal(out.degraded, true, `${tool}/${writeMode}`)
        assert.ok(out.errors.some((e) => /会话已轮换.*持久化.*重新登录/.test(e)))
        assert.ok(!JSON.stringify(out).includes("tok-2"))
      }
    }
  }
})

test("POST 429/业务限流不建议重提，GET 保留 retryable", () => {
  for (const failure of [{ code: "429", httpStatus: 429 }, { code: "REDEEM_RATE_LIMITED", httpStatus: 200 }]) {
    const post = classifyPanelError(failure, { method: "POST" })
    assert.equal(post.retryable, false)
    assert.equal(post.do_not_retry, true)
    const get = classifyPanelError(failure, { method: "GET" })
    assert.equal(get.retryable, true)
    assert.equal(get.do_not_retry, undefined)
  }
})

test("带前导空白的 sk/Bearer/JWT 形态零网络", async () => {
  let calls = 0
  const hooks = await mkHooks(async () => { calls++; return jsonRes(okEnvelope({ ok: 1 })) })
  for (const code of ["  sk-" + "a".repeat(24), "  Bearer abc", "  eyJ" + "a".repeat(12) + ".payload.sig"]) {
    const out = await hooks._internal.tools.redeem_code.execute({ code }, {})
    assert.equal(out.code, "INVALID_CODE_TOKEN_SHAPE")
  }
  assert.equal(calls, 0)
})

test("刷新落盘：writeStore 收到轮换后的 panelToken/panelRefresh/panelExpiresAt", async () => {
  const patches = []
  const fetchImpl = async (url, init = {}) => {
    const kind = classifyCall(url, init)
    if (kind === "me") return jsonRes(okEnvelope({ balance: 1, concurrency: 1 }))
    if (kind === "refresh") return jsonRes(okEnvelope({ access_token: "tok-2", refresh_token: "ref-2", expires_in: 3600 }))
    if (kind === "redeem") {
      return init.headers?.authorization === "Bearer tok-1"
        ? jsonRes({ code: "TOKEN_EXPIRED", message: "expired" }, 401)
        : jsonRes(okEnvelope({ type: "balance", value: 1 }))
    }
    throw new Error("unexpected")
  }
  const tools = createKeyRuoTools({
    timeoutMs: 200,
    readStore: () => store(),
    writeStore: async (patch) => { patches.push(patch) },
    fetchImpl,
  })
  const out = await tools.redeem_code.execute({ code: FULL_CODE }, {})
  assert.equal(out.success, true)
  assert.equal(patches.length, 1)
  assert.equal(patches[0].panelToken, "tok-2")
  assert.equal(patches[0].panelRefresh, "ref-2")
  assert.ok(patches[0].panelExpiresAt > Date.now())
  assert.equal(patches[0].account, "keyruo")
})

test("刷新落盘（真实文件）：独立 sidecar 且宿主文件保持原值", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keyruo-"))
  try {
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify(store()), "utf8")
    const fetchImpl = async (url, init = {}) => {
      const kind = classifyCall(url, init)
      if (kind === "me") return jsonRes(okEnvelope({ balance: 1, concurrency: 1 }))
      if (kind === "refresh") return jsonRes(okEnvelope({ access_token: "tok-2", refresh_token: "ref-2", expires_in: 3600 }))
      if (kind === "redeem") {
        return init.headers?.authorization === "Bearer tok-1"
          ? jsonRes({ code: "TOKEN_EXPIRED", message: "expired" }, 401)
          : jsonRes(okEnvelope({ type: "balance", value: 1 }))
      }
      throw new Error("unexpected")
    }
    const tools = createKeyRuoTools({ storeDir: dir, timeoutMs: 200, fetchImpl })
    const out = await tools.redeem_code.execute({ code: FULL_CODE }, {})
    assert.equal(out.success, true)
    const saved = readAuthStore(join(dir, "plugin-auth.json"))
    assert.equal(saved.ok, true)
    assert.equal(saved.store.keyruo.metadata.panelToken, "tok-1")
    assert.equal(saved.store.keyruo.metadata.panelRefresh, store().keyruo.metadata.panelRefresh)
    const sidecar = readAuthStore(join(dir, "keyruo-panel-sessions.json"))
    assert.equal(sidecar.store.accounts.keyruo.token, "tok-2")
    assert.equal(sidecar.store.accounts.keyruo.refresh, "ref-2")
    // 其他账号/字段不能被写丢
    assert.equal(saved.store.keyruo.key, store().keyruo.key)
    assert.equal(saved.store.keyruo.metadata.email, "user@example.com")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("UA 一致：me / redeem / refresh 全用凭据里的 panelUa", async () => {
  const uas = []
  const customUa = "magpie-keyruo-panel/custom-9"
  const fetchImpl = async (url, init = {}) => {
    const kind = classifyCall(url, init)
    uas.push({ kind, ua: init.headers?.["user-agent"] })
    if (kind === "me") return jsonRes(okEnvelope({ balance: 1, concurrency: 1 }))
    if (kind === "refresh") return jsonRes(okEnvelope({ access_token: "tok-2", refresh_token: "ref-2" }))
    if (kind === "redeem") {
      return init.headers?.authorization === "Bearer tok-1"
        ? jsonRes({ code: "TOKEN_EXPIRED", message: "expired" }, 401)
        : jsonRes(okEnvelope({ type: "balance", value: 1 }))
    }
    throw new Error("unexpected")
  }
  const tools = createKeyRuoTools({
    timeoutMs: 200,
    readStore: () => store({ panelUa: customUa }),
    fetchImpl,
  })
  const out = await tools.redeem_code.execute({ code: FULL_CODE }, {})
  assert.equal(out.success, true)
  assert.ok(uas.length >= 4)
  assert.equal(uas.every((c) => c.ua === customUa), true, JSON.stringify(uas))
})

test("NETWORK 超时：ambiguous + do_not_retry + timed_out，绝不重发 POST", async () => {
  let redeemCount = 0
  const fetchImpl = async (url, init = {}) => {
    const kind = classifyCall(url, init)
    if (kind === "me") return jsonRes(okEnvelope({ balance: 1, concurrency: 1 }))
    if (kind === "redeem") { redeemCount++; return hangUntilAbort(init) }
    throw new Error("unexpected")
  }
  const out = await (await mkHooks(fetchImpl, { panelTimeoutMs: 60 }))._internal.tools.redeem_code.execute({ code: FULL_CODE }, {})
  assert.equal(out.success, false)
  assert.equal(out.error_category, "NETWORK")
  assert.equal(out.timed_out, true)
  assert.equal(out.ambiguous, true)
  assert.equal(out.do_not_retry, true)
  assert.equal(redeemCount, 1, "超时重发了非幂等 POST")
})

test("发出前 abort：cancelled，零网络", async () => {
  let calls = 0
  const hooks = await mkHooks(async () => { calls++; return jsonRes(okEnvelope({ ok: 1 })) })
  const ctrl = new AbortController()
  ctrl.abort()
  const out = await hooks._internal.tools.redeem_code.execute({ code: FULL_CODE }, { abort: ctrl.signal })
  assert.equal(out.success, false)
  assert.equal(out.cancelled, true)
  assert.equal(calls, 0)
})

test("POST 发出后 abort：ambiguous + do_not_retry + 提示查 redeem_history", async () => {
  const ctrl = new AbortController()
  const fetchImpl = async (url, init = {}) => {
    const kind = classifyCall(url, init)
    if (kind === "me") return jsonRes(okEnvelope({ balance: 1, concurrency: 1 }))
    if (kind === "redeem") {
      ctrl.abort()
      return hangUntilAbort(init)
    }
    throw new Error("unexpected")
  }
  const out = await (await mkHooks(fetchImpl))._internal.tools.redeem_code.execute({ code: FULL_CODE }, { abort: ctrl.signal })
  assert.equal(out.success, false)
  assert.equal(out.cancelled, undefined, "发出后取消不是安全取消")
  assert.equal(out.ambiguous, true)
  assert.equal(out.do_not_retry, true)
  assert.match(out.hint, /redeem_history/)
  assert.match(out.message, /未知/)
})

test("脱敏：服务端 message/notes 回显整码也换成 mask", async () => {
  const fetchImpl = async (url, init = {}) => {
    const kind = classifyCall(url, init)
    if (kind === "me") return jsonRes(okEnvelope({ balance: 1, concurrency: 1 }))
    if (kind === "redeem") {
      return jsonRes({
        code: 0,
        message: `兑换成功：${FULL_CODE}`,
        data: { type: "balance", value: 1, note: `已到账 ${FULL_CODE}`, code: FULL_CODE },
      })
    }
    throw new Error("unexpected")
  }
  const out = await (await mkHooks(fetchImpl))._internal.tools.redeem_code.execute({ code: FULL_CODE }, {})
  assert.equal(out.success, true)
  assert.ok(!JSON.stringify(out).includes(FULL_CODE))
  assert.match(out.message, /\*\*\*/)
  assert.match(out.activity.note, /\*\*\*/)
  assert.equal(scrubCode(`x ${FULL_CODE} y`, FULL_CODE), `x ${maskCode(FULL_CODE)} y`)
  // 分隔符弹性：服务端换成空格/去分隔符回显也要换掉
  assert.ok(!scrubCode(`code ${FULL_CODE.replace(/-/g, " ")}`, FULL_CODE).includes("9F3A7C21"))
  assert.ok(!scrubCode(`code ${FULL_CODE.replace(/-/g, "")}`, FULL_CODE).includes("9F3A7C21"))
})

test("短码全遮：<=8 字符不保留任何原字符", async () => {
  assert.equal(maskCode("ABC"), "******")
  assert.equal(maskCode("ABCDEFGH"), "******")
  const short = "AB12"
  const fetchImpl = async (url, init = {}) => {
    const kind = classifyCall(url, init)
    if (kind === "me") return jsonRes(okEnvelope({ balance: 1, concurrency: 1 }))
    if (kind === "redeem") return jsonRes(okEnvelope({ type: "balance", value: 1 }))
    throw new Error("unexpected")
  }
  const out = await (await mkHooks(fetchImpl))._internal.tools.redeem_code.execute({ code: short }, {})
  assert.equal(out.success, true)
  assert.equal(out.redeemed_code_masked, "******")
  assert.ok(!out.redeemed_code_masked.includes("A"))
})

test("HTML 壳页：SERVER + ambiguous（POST 不重提，retryable false）", async () => {
  const fetchImpl = async (url, init = {}) => {
    const kind = classifyCall(url, init)
    if (kind === "me") return jsonRes(okEnvelope({ balance: 1, concurrency: 1 }))
    if (kind === "redeem") {
      return new Response("<!doctype html><html><body>maintenance</body></html>", {
        status: 200, headers: { "content-type": "text/html" },
      })
    }
    throw new Error("unexpected")
  }
  const out = await (await mkHooks(fetchImpl))._internal.tools.redeem_code.execute({ code: FULL_CODE }, {})
  assert.equal(out.success, false)
  assert.equal(out.error_category, "SERVER")
  assert.equal(out.code, "PANEL_HTML_SHELL")
  assert.equal(out.ambiguous, true)
  assert.equal(out.do_not_retry, true)
  assert.equal(out.retryable, false)
})

test("LOCKED：ambiguous + do_not_retry + retry_after_sec=10，提示先查历史", async () => {
  const fetchImpl = async (url, init = {}) => {
    const kind = classifyCall(url, init)
    if (kind === "me") return jsonRes(okEnvelope({ balance: 1, concurrency: 1 }))
    if (kind === "redeem") return jsonRes({ code: 409, message: "locked", reason: "REDEEM_CODE_LOCKED" }, 409)
    throw new Error("unexpected")
  }
  const out = await (await mkHooks(fetchImpl))._internal.tools.redeem_code.execute({ code: FULL_CODE }, {})
  assert.equal(out.error_category, "RATE")
  assert.equal(out.retry_after_sec, 10)
  assert.equal(out.ambiguous, true)
  assert.equal(out.do_not_retry, true)
  assert.match(out.hint, /历史|history/i)
})

test("200 空 body：不得假成功（PANEL_BAD_BODY + POST 歧义）", async () => {
  const fetchImpl = async (url, init = {}) => {
    const kind = classifyCall(url, init)
    if (kind === "me") return jsonRes(okEnvelope({ balance: 1, concurrency: 1 }))
    if (kind === "redeem") return new Response("", { status: 200, headers: { "content-type": "application/json" } })
    throw new Error("unexpected")
  }
  const out = await (await mkHooks(fetchImpl))._internal.tools.redeem_code.execute({ code: FULL_CODE }, {})
  assert.equal(out.success, false)
  assert.equal(out.code, "PANEL_BAD_BODY")
  assert.equal(out.ambiguous, true)
  assert.equal(out.do_not_retry, true)
})

test("200 非 JSON text：不得假成功", async () => {
  const fetchImpl = async (url, init = {}) => {
    const kind = classifyCall(url, init)
    if (kind === "me") return jsonRes(okEnvelope({ balance: 1, concurrency: 1 }))
    if (kind === "redeem") return new Response("OK", { status: 200, headers: { "content-type": "text/plain" } })
    throw new Error("unexpected")
  }
  const out = await (await mkHooks(fetchImpl))._internal.tools.redeem_code.execute({ code: FULL_CODE }, {})
  assert.equal(out.success, false)
  assert.equal(out.error_category, "SERVER")
  assert.equal(out.code, "PANEL_BAD_BODY")
})

test("200 success:false：不得假成功（且明确拒绝不算歧义）", async () => {
  const fetchImpl = async (url, init = {}) => {
    const kind = classifyCall(url, init)
    if (kind === "me") return jsonRes(okEnvelope({ balance: 1, concurrency: 1 }))
    if (kind === "redeem") return jsonRes({ success: false, message: "rejected by risk control" })
    throw new Error("unexpected")
  }
  const out = await (await mkHooks(fetchImpl))._internal.tools.redeem_code.execute({ code: FULL_CODE }, {})
  assert.equal(out.success, false)
  assert.equal(out.code, "ENVELOPE_REJECTED")
  assert.equal(out.retryable, false)
  assert.equal(out.ambiguous, undefined)
})

test("200 数字业务码升格：500 -> SERVER 歧义，429 -> RATE，401 -> AUTH", async () => {
  const run = async (body) => {
    const fetchImpl = async (url, init = {}) => {
      const kind = classifyCall(url, init)
      if (kind === "me") return jsonRes(okEnvelope({ balance: 1, concurrency: 1 }))
      if (kind === "redeem") return jsonRes(body)
      throw new Error("unexpected")
    }
    return (await mkHooks(fetchImpl))._internal.tools.redeem_code.execute({ code: FULL_CODE }, {})
  }
  const s500 = await run({ code: 500, message: "boom" })
  assert.equal(s500.error_category, "SERVER")
  assert.equal(s500.http_status, 500)
  assert.equal(s500.ambiguous, true)
  assert.equal(s500.do_not_retry, true)
  assert.equal(s500.retryable, false)

  // reason 优先，但 200 信封里的数字码仍要升格（否则 5xx 会被当未知错误）
  const sReason = await run({ code: 500, reason: "SERVER_ERROR", message: "boom" })
  assert.equal(sReason.http_status, 500)
  assert.equal(sReason.ambiguous, true)
  assert.equal(sReason.retryable, false)

  const s429 = await run({ code: 429, message: "slow down" })
  assert.equal(s429.error_category, "RATE")
  assert.equal(s429.http_status, 429)
  assert.ok(s429.retry_after_sec >= 1)

  // 401 会触发刷新；store 里没有 refresh token 时直接 AUTH fatal
  const tools = createKeyRuoTools({
    timeoutMs: 200,
    readStore: () => store({ panelRefresh: "" }),
    fetchImpl: async (url, init = {}) => {
      const kind = classifyCall(url, init)
      if (kind === "me") return jsonRes(okEnvelope({ balance: 1, concurrency: 1 }))
      if (kind === "redeem") return jsonRes({ code: 401, message: "unauthorized" })
      throw new Error("unexpected")
    },
  })
  const s401 = await tools.redeem_code.execute({ code: FULL_CODE }, {})
  assert.equal(s401.error_category, "AUTH")
  assert.equal(s401.fatal, true)
})

test("响应体超限：PANEL_RESPONSE_TOO_LARGE（POST 歧义）", async () => {
  const huge = "x".repeat(1_100_000)
  const fetchImpl = async (url, init = {}) => {
    const kind = classifyCall(url, init)
    if (kind === "me") return jsonRes(okEnvelope({ balance: 1, concurrency: 1 }))
    if (kind === "redeem") return new Response(huge, { status: 200, headers: { "content-type": "application/json" } })
    throw new Error("unexpected")
  }
  const out = await (await mkHooks(fetchImpl))._internal.tools.redeem_code.execute({ code: FULL_CODE }, {})
  assert.equal(out.success, false)
  assert.equal(out.code, "PANEL_RESPONSE_TOO_LARGE")
  assert.equal(out.ambiguous, true)
  assert.equal(out.do_not_retry, true)
})

test("deadline：预算不足时零网络 + partial/timed_out；超出预算的跳按剩余时间超时", async () => {
  let calls = 0
  const idle = createKeyRuoTools({
    deadlineMs: 1_000,
    timeoutMs: 5_000,
    readStore: () => store(),
    fetchImpl: async () => { calls++; return jsonRes(okEnvelope({ balance: 1, concurrency: 1 })) },
  })
  const short = await idle.redeem_code.execute({ code: FULL_CODE }, {})
  assert.equal(short.success, false)
  assert.equal(short.code, "DEADLINE")
  assert.equal(short.timed_out, true)
  assert.equal(short.partial, true)
  assert.equal(short.ambiguous, undefined)
  assert.equal(calls, 0, "预算不足仍发了请求")

  const fetchImpl = async (url, init = {}) => {
    const kind = classifyCall(url, init)
    if (kind === "me") return jsonRes(okEnvelope({ balance: 1, concurrency: 1 }))
    if (kind === "redeem") return hangUntilAbort(init)
    throw new Error("unexpected")
  }
  const tools = createKeyRuoTools({ deadlineMs: 5_000, timeoutMs: 80, readStore: () => store(), fetchImpl })
  const startedAt = Date.now()
  const out = await tools.redeem_code.execute({ code: FULL_CODE }, {})
  assert.equal(out.success, false)
  assert.equal(out.timed_out, true)
  assert.equal(out.ambiguous, true)
  assert.ok(Date.now() - startedAt < 1_500, "每跳超时没生效")

  // 前置查询吃掉预算：remaining < 2s 时不再发 POST
  let redeemCalls = 0
  const slowMe = createKeyRuoTools({
    deadlineMs: 2_500,
    timeoutMs: 3_000,
    readStore: () => store(),
    fetchImpl: async (url, init = {}) => {
      const kind = classifyCall(url, init)
      if (kind === "me") { await sleep(750); return jsonRes(okEnvelope({ balance: 1, concurrency: 1 })) }
      if (kind === "redeem") { redeemCalls++; return jsonRes(okEnvelope({ type: "balance", value: 1 })) }
      throw new Error("unexpected")
    },
  })
  const partial = await slowMe.redeem_code.execute({ code: FULL_CODE }, {})
  assert.equal(partial.code, "DEADLINE")
  assert.equal(partial.partial, true)
  assert.equal(partial.timed_out, true)
  assert.equal(partial.ambiguous, undefined)
  assert.equal(redeemCalls, 0, "预算不足仍发出了 POST")
})

test("deadline：401 后预算不足则不再刷新，且可安全重试", async () => {
  let refreshCalls = 0
  const tools = createKeyRuoTools({
    deadlineMs: 3_000,
    timeoutMs: 4_000,
    readStore: () => store(),
    fetchImpl: async (url, init = {}) => {
      const kind = classifyCall(url, init)
      if (kind === "me") return jsonRes(okEnvelope({ balance: 1, concurrency: 1 }))
      if (kind === "refresh") { refreshCalls++; return jsonRes(okEnvelope({ access_token: "tok-2", refresh_token: "ref-2" })) }
      if (kind === "redeem") {
        await sleep(1_450)
        return jsonRes({ code: "TOKEN_EXPIRED", message: "expired" }, 401)
      }
      throw new Error("unexpected")
    },
  })
  const out = await tools.redeem_code.execute({ code: FULL_CODE }, {})
  assert.equal(out.success, false)
  assert.equal(out.code, "DEADLINE")
  assert.equal(out.timed_out, true)
  assert.equal(out.partial, true)
  assert.equal(out.ambiguous, undefined, "401 表示未执行，不该歧义")
  assert.equal(refreshCalls, 0, "预算不足仍去刷新")
})

test("degraded 快照：me 失败时余额为 null + degraded + errors，绝不为 0", async () => {
  const fetchImpl = async (url, init = {}) => {
    const kind = classifyCall(url, init)
    if (kind === "me") return jsonRes({ code: 500, message: "me down" })
    if (kind === "redeem") return jsonRes(okEnvelope({ type: "balance", value: 5 }))
    throw new Error("unexpected")
  }
  const out = await (await mkHooks(fetchImpl))._internal.tools.redeem_code.execute({ code: FULL_CODE }, {})
  assert.equal(out.success, true)
  assert.equal(out.balance_before, null)
  assert.equal(out.balance_after, null)
  assert.equal(out.balance_delta, null)
  assert.equal(out.degraded, true)
  assert.equal(out.errors.length, 2)
  assert.ok(!JSON.stringify(out).includes('"balance_before":0'))
})

test("不再注册 tool 钩子：兑换实现只在 _internal.tools，供回环面板调用", async () => {
  const hooks = await mkHooks(async () => jsonRes(okEnvelope({ ok: 1 })))
  assert.equal(hooks.tool, undefined, "hooks.tool 必须不存在")
  assert.equal("tool" in hooks, false, "不声明 tool 钩子，宿主就不会注入工具面")
  const tools = hooks._internal?.tools
  assert.ok(tools && typeof tools === "object", "兑换实现仍要在 _internal.tools 里给面板用")
  for (const name of ["redeem_code", "redeem_history"]) {
    assert.equal(typeof tools[name]?.execute, "function", `${name} 缺 execute`)
  }
  // 面板直接调 execute，schema 里的 args/description 不再影响任何注入面
  assert.deepEqual(tools.redeem_code.args.required, ["code"])
  assert.equal(tools.redeem_history.args.properties.limit.maximum, 20)
})

test("面板登录（password prompt 提交）：成功写 metadata.panelToken/Refresh/ExpiresAt/Ua，密码不落结果", async () => {
  const password = "pw-test-only"
  const fetchImpl = async (url, init = {}) => {
    const kind = classifyCall(url, init)
    if (kind === "login") {
      assert.equal(JSON.parse(String(init.body)).password, password)
      return jsonRes(okEnvelope({
        access_token: "panel-tok", refresh_token: "panel-ref", expires_in: 3600, token_type: "Bearer",
        user: { id: 42, email: "user@example.com", name: "User", balance: 7, concurrency: 3 },
      }))
    }
    if (kind === "keys") {
      return jsonRes(okEnvelope({ items: [
        { status: "disabled", key: "sk-" + "0".repeat(24) },
        { status: "active", key: SK_KEY, name: "main" },
      ] }))
    }
    throw new Error(`unexpected ${kind}`)
  }
  const hooks = await mkHooks(fetchImpl)
  const method = hooks.auth.methods.find((m) => m.label.includes("面板"))
  assert.ok(method, "缺少面板账号登录方式")
  assert.equal(method.type, "api")
  assert.ok(method.prompts.some((p) => p.type === "password"), "api 型 authorize 必须自带 password prompt")
  assert.ok(method.prompts.some((p) => p.key === "email" && p.type === "text"))

  const started = Date.now()
  const out = await method.authorize({ email: "user@example.com", password }, {})
  assert.ok(Date.now() - started < 2_000, "authorize 必须秒回（无轮询）")
  assert.equal(out.type, "success")
  assert.equal(out.key, SK_KEY)
  assert.equal(out.accountId, "user@example.com")
  assert.equal(out.metadata.panelToken, "panel-tok")
  assert.equal(out.metadata.panelRefresh, "panel-ref")
  assert.equal(out.metadata.panelUa, PANEL_UA)
  assert.ok(out.metadata.panelExpiresAt > Date.now())
  assert.ok(!JSON.stringify(out).includes(password), "密码泄漏进登录返回")
})

test("面板登录：没有可用 sk key / 只有脱敏 key -> failed 明确提示", async () => {
  for (const items of [[], [{ status: "active", key: "sk-****1234" }], [{ status: "active", key: "nope" }]]) {
    const fetchImpl = async (url, init = {}) => {
      const kind = classifyCall(url, init)
      if (kind === "login") return jsonRes(okEnvelope({ access_token: "panel-tok", refresh_token: "panel-ref", expires_in: 3600, user: { id: 1 } }))
      if (kind === "keys") return jsonRes(okEnvelope({ items }))
      throw new Error("unexpected")
    }
    const method = (await mkHooks(fetchImpl)).auth.methods.find((m) => m.label.includes("面板"))
    const out = await method.authorize({ email: "user@example.com", password: "pw" }, {})
    assert.equal(out.type, "failed")
    assert.match(out.error, /未找到可用的 sk API key/)
  }
})

test("无面板凭据：AUTH + 登录提示（sk key 不能兑换）", async () => {
  const hooks = await KeyRuoPlugin({ client: {} }, { fetch: async () => jsonRes(okEnvelope({ ok: 1 })), readStore: () => ({ keyruo: { type: "api", key: "sk-" + "z".repeat(24) } }) })
  const out = await hooks._internal.tools.redeem_code.execute({ code: FULL_CODE }, {})
  assert.equal(out.success, false)
  assert.equal(out.error_category, "AUTH")
  assert.equal(out.code, "PANEL_SIGN_IN_REQUIRED")
  assert.match(out.hint, /面板账号/)
  assert.match(out.hint, /sk API key/)
})

test("store 损坏 vs 空文件：损坏 -> STORE_CORRUPT，空 -> 未登录", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keyruo-"))
  try {
    writeFileSync(join(dir, "plugin-auth.json"), "{ not json", "utf8")
    const corrupted = readAuthStore(join(dir, "plugin-auth.json"))
    assert.equal(corrupted.ok, false)
    assert.equal(corrupted.corrupt, true)
    const tools = createKeyRuoTools({ timeoutMs: 200, storeDir: dir, fetchImpl: async () => jsonRes(okEnvelope({ ok: 1 })) })
    const out = await tools.redeem_code.execute({ code: FULL_CODE }, {})
    assert.equal(out.success, false)
    assert.equal(out.code, "STORE_CORRUPT")
    assert.equal(out.fatal, true)

    writeFileSync(join(dir, "plugin-auth.json"), "", "utf8")
    const empty = readAuthStore(join(dir, "plugin-auth.json"))
    assert.equal(empty.ok, true)
    const out2 = await tools.redeem_code.execute({ code: FULL_CODE }, {})
    assert.equal(out2.code, "PANEL_SIGN_IN_REQUIRED")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("redeem_history：脱敏 + limit 夹到 1..20 + null/空串回默认 10 + 收敛去重", async () => {
  const rawA = "HIST-AAAA-1111"
  const rawB = "HIST-BBBB-2222"
  const seenUrls = []
  const fetchImpl = async (url, init = {}) => {
    const kind = classifyCall(url, init)
    if (kind === "history") {
      seenUrls.push(String(url))
      return jsonRes(okEnvelope({
        items: [
          { code: rawA, type: "balance", value: 5, status: "used", used_at: "2026-12-12T10:00:00Z", group: "default" },
          { code: rawA, type: "balance", value: 5, status: "used", used_at: "2026-12-12T10:00:00Z", group: "default" },
          { code: rawB, type: "concurrency", value: { amount: 1 }, status: "expired", used_at: "2026-12-11T10:00:00Z", group: "vip" },
        ],
      }))
    }
    throw new Error("unexpected")
  }
  const hooks = await mkHooks(fetchImpl)
  const out = await hooks._internal.tools.redeem_history.execute({ limit: 99 }, {})
  assert.equal(out.success, true)
  assert.equal(out.limit, 20)
  assert.match(seenUrls[0], /page=1/)
  assert.match(seenUrls[0], /page_size=20/)
  assert.equal(out.count, 2, "同码同时间的重复行必须收敛")
  assert.equal(out.items[0].code_masked, maskCode(rawA))
  assert.ok(!JSON.stringify(out).includes(rawA))
  assert.ok(!JSON.stringify(out).includes(rawB))
  assert.equal(out.items[1].group, "vip")
  assert.equal(out.items[1].value, 1, "对象形态的 value 不能被 String() 成 [object Object]")
  assert.ok(!JSON.stringify(out).includes("[object Object]"))
  assert.deepEqual(JSON.parse(JSON.stringify(out)), out)

  await hooks._internal.tools.redeem_history.execute({ limit: null }, {})
  await hooks._internal.tools.redeem_history.execute({ limit: "" }, {})
  assert.match(seenUrls[1], /page_size=10/)
  assert.match(seenUrls[2], /page_size=10/)
})

test("redeem_history：TOKEN_EXPIRED 刷新一次后重查", async () => {
  let historyCount = 0
  let refreshCount = 0
  const fetchImpl = async (url, init = {}) => {
    const kind = classifyCall(url, init)
    if (kind === "refresh") { refreshCount++; return jsonRes(okEnvelope({ access_token: "tok-2", refresh_token: "ref-2" })) }
    if (kind === "history") {
      historyCount++
      if (historyCount === 1) return jsonRes({ code: "TOKEN_EXPIRED", message: "expired" }, 401)
      return jsonRes(okEnvelope({ items: [{ code: "HISTORY-CODE-1", type: "balance", value: 1, status: "used" }] }))
    }
    throw new Error("unexpected")
  }
  const out = await (await mkHooks(fetchImpl))._internal.tools.redeem_history.execute({ limit: 5 }, {})
  assert.equal(out.success, true)
  assert.equal(historyCount, 2)
  assert.equal(refreshCount, 1)
  assert.equal(out.refreshed, true)
  assert.ok(!JSON.stringify(out).includes("HISTORY-CODE-1"))
})

test("面板登录失败：服务端回显密码也被抹掉", async () => {
  const password = "pw-echo-me"
  const fetchImpl = async (url, init = {}) => {
    const kind = classifyCall(url, init)
    if (kind === "login") return jsonRes({ code: 401, message: `bad credentials: ${password}`, reason: "INVALID_CREDENTIALS" }, 401)
    throw new Error("unexpected")
  }
  const method = (await mkHooks(fetchImpl)).auth.methods.find((m) => m.label.includes("面板"))
  const out = await method.authorize({ email: "user@example.com", password }, {})
  assert.equal(out.type, "failed")
  assert.ok(!JSON.stringify(out).includes(password), "登录失败文案泄漏密码")
  assert.match(out.error, /\*\*\*/)
})

test("classifyPanelError：HTTP 200 业务信封也按 reason 分类", () => {
  const cls = classifyPanelError({ code: "REDEEM_CODE_INVALID", message: "bad", httpStatus: 200 }, { method: "POST" })
  assert.equal(cls.error_category, "INVALID")
  assert.equal(cls.http_status, 200)
  const mismatch = classifyPanelError({ code: "SESSION_BINDING_MISMATCH", httpStatus: 401 }, { method: "POST" })
  assert.equal(mismatch.fatal, true)
  const shell = classifyPanelError({ kind: "shell", httpStatus: 200 }, { method: "POST" })
  assert.equal(shell.ambiguous, true)
  assert.equal(shell.retryable, false)
  const empty = classifyPanelError({ code: "EMPTY_DATA", httpStatus: 200 }, { method: "POST" })
  assert.equal(empty.ambiguous, true)
})

test("createKeyRuoTools：注入 storeDir 读 plugin-auth.json（生产读取路径）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keyruo-"))
  try {
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify(store()), "utf8")
    let redeemCalls = 0
    const tools = createKeyRuoTools({
      storeDir: dir,
      timeoutMs: 200,
      fetchImpl: async (url, init = {}) => {
        const kind = classifyCall(url, init)
        if (kind === "me") return jsonRes(okEnvelope({ balance: 1, concurrency: 1 }))
        if (kind === "redeem") { redeemCalls++; return jsonRes(okEnvelope({ type: "balance", value: 1 })) }
        throw new Error("unexpected")
      },
    })
    const out = await tools.redeem_code.execute({ code: FULL_CODE, account: "user@example.com" }, {})
    assert.equal(out.success, true)
    assert.equal(out.account, "keyruo")
    assert.equal(redeemCalls, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
