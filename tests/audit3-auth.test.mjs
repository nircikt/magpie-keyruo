// audit3 —— 凭据/存储层审计（src/auth.mjs + src/panel-store.mjs）。
// 全部合成 fetch + 临时目录 fixture，零真实网络。
// BUG 组：对 e993d21 原始代码必须红（先复现再修）；MATRIX 组：检查过判定非问题的行为固化。
import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync, readFileSync, statSync, existsSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { successOf, failedOf, mergedAuth, tokenOf, normalizeToken, dedupeByToken, isTerminalExpiry } from "../src/auth.mjs"
import { generationOf, storedSession, rotateStoredSession } from "../src/panel-store.mjs"
import { createKeyRuoTools } from "../src/tools.mjs"

// 收集本进程的 process.emitWarning（Windows 0600 告警走这个通道），避免默认 stderr 打印。
const emitted = []
process.on("warning", (w) => emitted.push(w))

const jsonRes = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
const okEnvelope = (data) => ({ code: 0, message: "success", data })

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "keyruo-audit3-"))
  const host = join(dir, "plugin-auth.json")
  const auth = {
    type: "api", key: "sk-" + "a".repeat(24), accountId: "u@example.com",
    metadata: {
      email: "u@example.com", panelToken: "old-token", panelRefresh: "old-rt",
      panelLoginAt: 1700000000000, panelUa: "audit-ua",
    },
  }
  const raw = JSON.stringify({ keyruo: auth }, null, 2)
  writeFileSync(host, raw, "utf8")
  return {
    dir, host, raw, side: join(dir, "keyruo-panel-sessions.json"), auth,
    generation: generationOf(auth),
    credential: { token: "old-token", refresh: "old-rt", expiresAt: null, ua: "audit-ua" },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}
const goodRefresh = async () => ({ ok: true, accessToken: "new-token", refreshToken: "new-rt", expiresAt: Date.now() + 3_600_000 })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ---- BUG 组（修复前必须红） ----

test("BUG A1：sidecar 空文件（0 字节）≠ 损坏 —— storedSession 回退原始凭据而非 STORE_CORRUPT", () => {
  const f = fixture()
  try {
    writeFileSync(f.side, "", "utf8")
    const cred = storedSession(f.host, "keyruo", f.generation, f.credential)
    assert.deepEqual(cred, f.credential, "空 sidecar 没有任何可丢数据，应视为无已存会话")
  } finally { f.cleanup() }
})

test("BUG A2：空 sidecar 不阻断刷新 —— redeem_history 走 401→刷新仍成功", async () => {
  const f = fixture()
  try {
    writeFileSync(f.side, "", "utf8")
    let refreshCalls = 0
    const fetchImpl = async (url, init = {}) => {
      if (String(url).endsWith("/refresh")) {
        refreshCalls++
        return jsonRes(okEnvelope({ access_token: "new-token", refresh_token: "new-rt", expires_in: 3600 }))
      }
      if (init.headers?.authorization === "Bearer old-token") return jsonRes({ code: "TOKEN_EXPIRED", message: "expired" }, 401)
      return jsonRes(okEnvelope({ items: [] }))
    }
    const out = await createKeyRuoTools({ storeDir: f.dir, timeoutMs: 500, fetchImpl }).redeem_history.execute({})
    assert.equal(out.success, true, `空 sidecar 被判损坏：${out.code}`)
    assert.equal(refreshCalls, 1)
  } finally { f.cleanup() }
})

test("BUG A3：带 UTF-8 BOM 的 sidecar（Windows 记事本重写）不判损坏", () => {
  const f = fixture()
  try {
    const record = { version: 1, accounts: { keyruo: { generation: f.generation, token: "rotated", refresh: "rotated-rt", expiresAt: 123, ua: "audit-ua" } } }
    writeFileSync(f.side, "\uFEFF" + JSON.stringify(record), "utf8")
    const cred = storedSession(f.host, "keyruo", f.generation, f.credential)
    assert.equal(cred.token, "rotated", "BOM 头不应把合法 JSON 判成损坏（宿主文件读取层已剥 BOM，sidecar 应一致）")
    assert.equal(cred.refresh, "rotated-rt")
  } finally { f.cleanup() }
})

test("BUG B1：successOf(null/undefined) 不抛 TypeError（畸形输入不崩）", () => {
  assert.deepEqual(successOf(null), { type: "success" })
  assert.deepEqual(successOf(undefined), { type: "success" })
})

test("BUG C1：0600 未生效（权限位实际泄露）时必须如实告警一次，绝不假装已保护", async () => {
  const f = fixture()
  try {
    const out = await rotateStoredSession({ hostFile: f.host, account: "keyruo", generation: f.generation, credential: f.credential, timeoutMs: 5000, refresh: goodRefresh })
    assert.equal(out.ok, true)
    assert.equal(out.persisted, true)
    await new Promise((r) => setImmediate(r)) // emitWarning 下一 tick 才派发
    const leaked = (statSync(f.side).mode & 0o077) !== 0
    const mine = emitted.filter((w) => w.name === "KeyRuoPanelStoreWarning" && w.message.includes(f.side))
    if (leaked) assert.equal(mine.length, 1, "本平台 0600 不生效、其他用户可读，却没有任何如实告警")
    else assert.equal(mine.length, 0, "权限位真实生效时不应谎报")
  } finally { f.cleanup() }
})

// ---- MATRIX 组（检查过、判定非问题的行为；修复前后都必须绿） ----

test("MATRIX：dedupeByToken 检查与登记之间无 await —— 50 并发只执行一次", async () => {
  let calls = 0
  const key = `audit3-conc-${Math.random()}`
  const fn = async () => { calls++; await sleep(15); return "ok" }
  const results = await Promise.all(Array.from({ length: 50 }, () => dedupeByToken(key, fn)))
  assert.equal(calls, 1)
  assert.ok(results.every((r) => r === "ok"))
})

test("MATRIX：dedupeByToken 失败（拒绝）不进 60s replay —— 后来者重新执行且可成功", async () => {
  const key = `audit3-fail-${Math.random()}`
  let calls = 0
  await assert.rejects(dedupeByToken(key, async () => { calls++; throw new Error("boom") }), /boom/)
  const out = await dedupeByToken(key, async () => { calls++; return "recovered" })
  assert.equal(calls, 2, "失败结果被长期共享缓存毒化后来者")
  assert.equal(out, "recovered")
})

test("MATRIX：dedupeByToken 并发搭车共享同一次失败，但失败后新调用重新执行", async () => {
  const key = `audit3-ride-${Math.random()}`
  let calls = 0
  const fn = async () => { calls++; await sleep(15); throw new Error("shared-boom") }
  const settled = await Promise.allSettled([dedupeByToken(key, fn), dedupeByToken(key, fn), dedupeByToken(key, fn)])
  assert.equal(calls, 1)
  assert.ok(settled.every((s) => s.status === "rejected"))
  const out = await dedupeByToken(key, async () => { calls++; return "fresh" })
  assert.equal(calls, 2)
  assert.equal(out, "fresh")
})

test("MATRIX：rotateStoredSession 世代守卫 —— 宿主已重登时拒绝旧代际，零刷新且释放锁", async () => {
  const f = fixture()
  try {
    let calls = 0
    const stale = generationOf({ ...f.auth, metadata: { ...f.auth.metadata, panelLoginAt: 999 } })
    const out = await rotateStoredSession({ hostFile: f.host, account: "keyruo", generation: stale, credential: f.credential, timeoutMs: 5000, refresh: async () => { calls++; return goodRefresh() } })
    assert.equal(out.ok, false)
    assert.equal(out.failure.code, "PANEL_LOGIN_CHANGED")
    assert.equal(out.failure.retryable, false)
    assert.equal(calls, 0)
    assert.equal(existsSync(f.side + ".lock"), false, "失败路径泄漏锁")
    assert.equal(readFileSync(f.host, "utf8"), f.raw, "宿主文件被改动")
  } finally { f.cleanup() }
})

test("MATRIX：rotateStoredSession 损坏 sidecar（非空坏 JSON）→ STORE_CORRUPT，零刷新、不覆盖、释放锁", async () => {
  const f = fixture()
  try {
    writeFileSync(f.side, "broken-not-json", "utf8")
    let calls = 0
    const out = await rotateStoredSession({ hostFile: f.host, account: "keyruo", generation: f.generation, credential: f.credential, timeoutMs: 5000, refresh: async () => { calls++; return goodRefresh() } })
    assert.equal(out.ok, false)
    assert.equal(out.failure.code, "PANEL_SESSION_STORE_CORRUPT")
    assert.equal(calls, 0)
    assert.equal(readFileSync(f.side, "utf8"), "broken-not-json")
    assert.equal(existsSync(f.side + ".lock"), false)
  } finally { f.cleanup() }
})

test("MATRIX：rotateStoredSession 采纳更新的 sidecar 记录 —— 零刷新、不带 type 字段", async () => {
  const f = fixture()
  try {
    const record = { version: 1, accounts: { keyruo: { generation: f.generation, token: "adopted-token", refresh: "adopted-rt", expiresAt: 1700003600000, ua: "audit-ua" } } }
    writeFileSync(f.side, JSON.stringify(record), "utf8")
    let calls = 0
    const out = await rotateStoredSession({ hostFile: f.host, account: "keyruo", generation: f.generation, credential: f.credential, timeoutMs: 5000, refresh: async () => { calls++; return goodRefresh() } })
    assert.equal(out.ok, true)
    assert.equal(out.adopted, true)
    assert.equal(out.accessToken, "adopted-token")
    assert.equal(out.refreshToken, "adopted-rt")
    assert.equal(out.persisted, true)
    assert.equal(calls, 0)
    assert.ok(!("type" in out), "刷新返回值绝不允许带 type:\"success\"")
    assert.equal(existsSync(f.side + ".lock"), false)
  } finally { f.cleanup() }
})

test("MATRIX：rotateStoredSession 成功 —— 无 type 字段、expiresAt 毫秒、宿主字节不变、sidecar 记录完整、锁释放", async () => {
  const f = fixture()
  try {
    const expiresAt = Date.now() + 3_600_000
    const out = await rotateStoredSession({ hostFile: f.host, account: "keyruo", generation: f.generation, credential: f.credential, timeoutMs: 5000, refresh: async () => ({ ok: true, accessToken: "new-token", refreshToken: "new-rt", expiresAt }) })
    assert.equal(out.ok, true)
    assert.ok(!("type" in out))
    assert.equal(out.expiresAt, expiresAt)
    assert.equal(out.persisted, true)
    assert.equal(readFileSync(f.host, "utf8"), f.raw)
    const saved = JSON.parse(readFileSync(f.side, "utf8"))
    assert.equal(saved.accounts.keyruo.token, "new-token")
    assert.equal(saved.accounts.keyruo.refresh, "new-rt")
    assert.equal(saved.accounts.keyruo.generation, f.generation)
    assert.equal(saved.accounts.keyruo.expiresAt, expiresAt)
    assert.equal(existsSync(f.side + ".lock"), false)
  } finally { f.cleanup() }
})

test("MATRIX：rotateStoredSession 刷新失败原样透传（网络/5xx 保持可重试语义），零落盘、释放锁", async () => {
  const f = fixture()
  try {
    const failure = { ok: false, message: "面板网络错误", failure: { code: "NETWORK_ERROR", error_category: "NETWORK", retryable: true } }
    const out = await rotateStoredSession({ hostFile: f.host, account: "keyruo", generation: f.generation, credential: f.credential, timeoutMs: 5000, refresh: async () => failure })
    assert.equal(out, failure, "失败结果必须原样返回，不得改写分类")
    assert.equal(existsSync(f.side), false)
    assert.equal(existsSync(f.side + ".lock"), false)
  } finally { f.cleanup() }
})

test("MATRIX：rotateStoredSession 等锁期间取消 —— aborted、零刷新、绝不删他人的锁", async () => {
  const f = fixture()
  try {
    mkdirSync(f.side + ".lock")
    let calls = 0
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 30)
    const out = await rotateStoredSession({ hostFile: f.host, account: "keyruo", generation: f.generation, credential: f.credential, signal: ctrl.signal, timeoutMs: 5000, refresh: async () => { calls++; return goodRefresh() } })
    clearTimeout(timer)
    assert.equal(out.ok, false)
    assert.equal(out.aborted, true)
    assert.equal(calls, 0)
    assert.equal(existsSync(f.side + ".lock"), true, "非持有者删了别人的锁（无 TTL/无偷锁语义被破坏）")
  } finally { f.cleanup() }
})

test("MATRIX：rotateStoredSession 写回失败（备份被拒）→ persisted:false，旧 sidecar 字节不变", async () => {
  const f = fixture()
  try {
    // 同代际且 token/refresh 与凭据一致 → 不采纳，走刷新；随后 save 的备份步骤被故障注入拒绝。
    const record = { version: 1, accounts: { keyruo: { generation: f.generation, token: "old-token", refresh: "old-rt", expiresAt: null, ua: "audit-ua" } } }
    const before = JSON.stringify(record, null, 2)
    writeFileSync(f.side, before, "utf8")
    const fs = await import("node:fs")
    const { syncBuiltinESMExports } = await import("node:module")
    const originalCopy = fs.default.copyFileSync
    fs.default.copyFileSync = () => { throw new Error("backup denied") }
    syncBuiltinESMExports()
    let out
    try {
      out = await rotateStoredSession({ hostFile: f.host, account: "keyruo", generation: f.generation, credential: f.credential, timeoutMs: 5000, refresh: goodRefresh })
    } finally { fs.default.copyFileSync = originalCopy; syncBuiltinESMExports() }
    assert.equal(out.ok, true)
    assert.equal(out.persisted, false, "写回失败必须如实降级 persisted:false")
    assert.equal(readFileSync(f.side, "utf8"), before)
    assert.equal(existsSync(f.side + ".lock"), false)
  } finally { f.cleanup() }
})

test("MATRIX：storedSession 代际不匹配回退原始凭据；generationOf 对 null 安全且 0 有语义", () => {
  const f = fixture()
  try {
    const record = { version: 1, accounts: { keyruo: { generation: "other-gen", token: "x", refresh: "y", expiresAt: 1, ua: "u" } } }
    writeFileSync(f.side, JSON.stringify(record), "utf8")
    assert.deepEqual(storedSession(f.host, "keyruo", f.generation, f.credential), f.credential)
    assert.equal(typeof generationOf(null), "string")
    assert.equal(typeof generationOf(undefined), "string")
    const zero = generationOf({ metadata: { panelLoginAt: 0 } })
    const absent = generationOf({ metadata: {} })
    assert.notEqual(zero, absent, "panelLoginAt=0 被 || 吞成缺省")
  } finally { f.cleanup() }
})

test("MATRIX：isTerminalExpiry —— 终局码才终局；5xx/网络/模型级/429+认证文案一律保持", () => {
  assert.equal(isTerminalExpiry("invalid_grant", 400), true)
  assert.equal(isTerminalExpiry("session_expired", 400), true)
  assert.equal(isTerminalExpiry("token_expired", 400), true)
  assert.equal(isTerminalExpiry("authorization_revoked", 400), true)
  assert.equal(isTerminalExpiry("", 401), true)
  assert.equal(isTerminalExpiry({ code: "invalid_grant" }, 400), true)
  assert.equal(isTerminalExpiry({ error: { code: "session_expired" } }, 400), true)
  assert.equal(isTerminalExpiry("invalid_grant", 503), false, "5xx 抖动不得标账号死")
  assert.equal(isTerminalExpiry("", 500), false)
  assert.equal(isTerminalExpiry("model_requires_premium", 401), false, "模型级文案不得判终局")
  assert.equal(isTerminalExpiry("not_entitled_for_model", 403), false)
  assert.equal(isTerminalExpiry("AUTH_UNAUTHORIZED", 429), false, "429 以状态码为准保持")
  assert.equal(isTerminalExpiry("temporarily_unavailable", 200), false)
  assert.equal(isTerminalExpiry(null, undefined), false)
})

test("MATRIX：tokenOf/normalizeToken/mergedAuth/failedOf 畸形输入不崩；空 key 不挡 access", () => {
  assert.equal(tokenOf(null), "")
  assert.equal(tokenOf(undefined), "")
  assert.equal(tokenOf({ key: "", access: "a" }), "a")
  assert.equal(tokenOf({ key: "k", access: "a" }), "k")
  assert.equal(normalizeToken(null), "")
  assert.equal(normalizeToken("  Bearer abc  "), "abc")
  assert.deepEqual(mergedAuth(null, { access: "a" }), { access: "a" })
  assert.deepEqual(mergedAuth({ refresh: "r" }, { access: "a" }), { refresh: "r", access: "a" })
  assert.equal(failedOf(null).type, "failed")
  assert.equal(failedOf(undefined).type, "failed")
})