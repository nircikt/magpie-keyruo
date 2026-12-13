// 第五轮审计（audit5-store-auth）：存储 / 凭据 / 面板信封对抗回归。
// 全部注入 fetch，零真实网络、零真实兑换；磁盘夹具用 audit5-store-auth- 前缀临时目录，finally 即删。
// 红证口径：本文件只 import HEAD（f01259b）已有导出，可直接在纯净 HEAD worktree 直跑作红证。
// 缺陷类（红→绿）：A5-S1 慢持有者锁误回收 / A5-S2 时钟回拨瘫痪 / A5-B1/B2/B3 响应体限时限量 /
//   A5-N1 敌意 timeoutMs/deadlineMs / A5-N2 敌意 httpStatus/retryAfter / A5-N3 bool/敌意 limit / A5-N4 非串 tokenOf。
// 非问题矩阵（HEAD 即绿，固化正确行为）：A5-G1..G9。
import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { rotateStoredSession, generationOf } from "../src/panel-store.mjs"
import { panelRequest, failureOf, classifyPanelError, expiresAtOf, fetchRedeemHistory, PANEL_UA, MAX_BODY_BYTES } from "../src/panel.mjs"
import { createKeyRuoTools, readAuthStore, credentialOf } from "../src/tools.mjs"
import { tokenOf, dedupeByToken } from "../src/auth.mjs"
import { maskCode, scrubCode, scrubValue } from "../src/mask.mjs"

for (const k of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "DUCKAI_PROXY", "http_proxy", "https_proxy", "all_proxy", "duckai_proxy"]) delete process.env[k]

const hostile = { toString: null, valueOf: null }
const jsonRes = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
const ok = (data, message = "success") => ({ code: 0, message, data })

const kindOf = (url, init = {}) => {
  const u = String(url)
  if (u.endsWith("/api/v1/auth/refresh")) return "refresh"
  if (u.endsWith("/api/v1/auth/me")) return "me"
  if (u.includes("/history")) return "history"
  if (String(init.method ?? "GET").toUpperCase() === "POST") return "redeem"
  return "other"
}

const waitFor = async (fn, ms = 4000) => {
  const end = Date.now() + ms
  for (;;) {
    if (fn()) return true
    if (Date.now() > end) return false
    await new Promise((r) => setTimeout(r, 20))
  }
}

const deadPid = () => {
  for (let i = 0; i < 5; i++) {
    const child = spawnSync(process.execPath, ["-e", ""], { timeout: 10_000 })
    const pid = child.pid
    if (!Number.isInteger(pid) || pid <= 0) continue
    try { process.kill(pid, 0) } catch { return pid }
  }
  throw new Error("无法取得已退出子进程 pid")
}

const setupDir = (rt = "rt-once-" + Math.random().toString(36).slice(2)) => {
  const dir = mkdtempSync(join(tmpdir(), "audit5-store-auth-"))
  const rec = { type: "api", key: "sk-" + "a".repeat(24), metadata: { panelToken: "old", panelRefresh: rt, panelExpiresAt: Date.now() + 3_600_000, panelUa: PANEL_UA, panelLoginAt: 1 } }
  writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ keyruo: rec }), "utf8")
  return dir
}
const sideOf = (dir) => join(dir, "keyruo-panel-sessions.json")
const lockOf = (dir) => sideOf(dir) + ".lock"
const hostOf = (dir) => join(dir, "plugin-auth.json")
const credOf = (dir) => {
  const rec = JSON.parse(readFileSync(hostOf(dir), "utf8")).keyruo
  return { generation: generationOf(rec), credential: { token: rec.metadata.panelToken, refresh: rec.metadata.panelRefresh, ua: PANEL_UA } }
}

// ---------- A5-S 存储锁：慢持有者 / 时钟跳变 ----------

test("A5-S1 慢持有者（刷新 hop > 30s）不被误回收：第二调用方采纳而非双刷", { timeout: 15_000 }, async () => {
  const dir = setupDir("rt-s1")
  let release
  try {
    const { generation, credential } = credOf(dir)
    const lock = lockOf(dir)
    let refreshCalls = 0
    const gate = new Promise((r) => { release = r })
    const holderRefresh = async () => { refreshCalls++; await gate; return { ok: true, accessToken: "newA", refreshToken: "rotA", expiresAt: Date.now() + 3_600_000 } }
    const holder = rotateStoredSession({ hostFile: hostOf(dir), account: "keyruo", generation, credential, timeoutMs: 45_000, refresh: holderRefresh })
    assert.ok(await waitFor(() => existsSync(join(lock, "owner.json"))), "持有者未拿到锁")
    const ownerRaw = JSON.parse(readFileSync(join(lock, "owner.json"), "utf8"))
    // 模拟 31s 流逝（持有者仍在刷新）：回拨 owner.ts，保留 pid/token/leaseMs。
    writeFileSync(join(lock, "owner.json"), JSON.stringify({ ...ownerRaw, ts: Date.now() - 31_000 }))
    const secondRefresh = async () => { refreshCalls++; return { ok: true, accessToken: "newB", refreshToken: "rotB", expiresAt: Date.now() + 3_600_000 } }
    const second = rotateStoredSession({ hostFile: hostOf(dir), account: "keyruo", generation, credential, timeoutMs: 45_000, refresh: secondRefresh })
    await new Promise((r) => setTimeout(r, 250))
    release()
    const [a, b] = await Promise.all([holder, second])
    assert.equal(refreshCalls, 1, `锁被误回收导致双刷（refreshCalls=${refreshCalls}）`)
    assert.equal(a.ok, true)
    assert.equal(b.ok, true)
    assert.equal(b.adopted, true, "第二调用方应采纳已落盘轮换而非再刷")
    assert.equal(existsSync(lock), false, "锁未释放")
  } finally { release?.(); rmSync(dir, { recursive: true, force: true }) }
})

test("A5-S2 时钟回拨/未来 ts + 死 pid：锁不永久瘫痪，仍被回收", { timeout: 15_000 }, async () => {
  const dir = setupDir("rt-s2")
  try {
    const { generation, credential } = credOf(dir)
    const lock = lockOf(dir)
    mkdirSync(lock)
    writeFileSync(join(lock, "owner.json"), JSON.stringify({ pid: deadPid(), ts: Date.now() + 60_000, token: "future" }))
    const past = (Date.now() - 10_000) / 1000
    utimesSync(lock, past, past)
    let calls = 0
    const out = await rotateStoredSession({ hostFile: hostOf(dir), account: "keyruo", generation, credential, timeoutMs: 4_000, refresh: async () => { calls++; return { ok: true, accessToken: "new", refreshToken: "rot", expiresAt: Date.now() + 3_600_000 } } })
    assert.equal(out.ok, true, `未来 ts + 死 pid 锁瘫痪：${out.failure?.code}`)
    assert.equal(calls, 1)
    assert.equal(existsSync(lock), false)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("A5-G8 活持有者 + 未来 ts 不被误回收（时钟异常保护活锁）", { timeout: 8_000 }, async () => {
  const dir = setupDir("rt-g8")
  try {
    const { generation, credential } = credOf(dir)
    const lock = lockOf(dir)
    mkdirSync(lock)
    writeFileSync(join(lock, "owner.json"), JSON.stringify({ pid: process.pid, ts: Date.now() + 60_000, token: "live" }))
    let calls = 0
    const out = await rotateStoredSession({ hostFile: hostOf(dir), account: "keyruo", generation, credential, timeoutMs: 2_500, refresh: async () => { calls++; return { ok: true, accessToken: "new", refreshToken: "rot" } } })
    assert.equal(out.ok, false)
    assert.equal(out.failure?.code, "PANEL_SESSION_LOCK_TIMEOUT")
    assert.equal(calls, 0, "活锁被误回收")
    assert.equal(existsSync(lock), true)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

// ---------- A5-B 面板响应体限时限量 ----------

test("A5-B1 响应体挂死（reader 路径）：panelRequest 在 timeoutMs 内 timedOut", { timeout: 8_000 }, async () => {
  let stallTimer
  const stallRes = {
    status: 200,
    headers: { get: () => "application/json" },
    body: { getReader: () => ({ read: () => new Promise((r) => { stallTimer = setTimeout(() => r({ done: true }), 1_200) }), cancel: async () => { clearTimeout(stallTimer) } }) },
  }
  const t0 = Date.now()
  const out = await panelRequest({ path: "/x", timeoutMs: 200, fetchImpl: async () => stallRes })
  const elapsed = Date.now() - t0
  assert.equal(out.timedOut, true, `body 挂死未超时：${JSON.stringify(out).slice(0, 80)}`)
  assert.ok(elapsed < 900, `超时未生效，等了 ${elapsed}ms`)
})

test("A5-B2 无 reader 回退挂死：同样限时，timedOut", { timeout: 8_000 }, async () => {
  const noReader = { status: 200, headers: { get: () => "application/json" }, text: () => new Promise((r) => setTimeout(() => r("x".repeat(100)), 1_200)) }
  const t0 = Date.now()
  const out = await panelRequest({ path: "/x", timeoutMs: 200, fetchImpl: async () => noReader })
  assert.equal(out.timedOut, true, `回退挂死未超时：${JSON.stringify(out).slice(0, 80)}`)
  assert.ok(Date.now() - t0 < 900)
})

test("A5-B3 无 reader 回退超量：截断并标 truncated", { timeout: 8_000 }, async () => {
  const big = { status: 200, headers: { get: () => "application/json" }, text: async () => "x".repeat(MAX_BODY_BYTES + 5_000) }
  const out = await panelRequest({ path: "/x", timeoutMs: 5_000, fetchImpl: async () => big })
  assert.equal(out.truncated, true, "超量回退未标 truncated")
})

// ---------- A5-N1 敌意 timeoutMs / deadlineMs ----------

test("A5-N1a panelRequest 敌意 timeoutMs 不崩，回退默认", { timeout: 8_000 }, async () => {
  const out = await panelRequest({ path: "/x", timeoutMs: hostile, fetchImpl: async () => jsonRes(ok({ x: 1 })) })
  assert.equal(out.httpStatus, 200)
  assert.equal(out.timedOut, false)
})

test("A5-N1b createKeyRuoTools 敌意 timeoutMs/deadlineMs 不崩", { timeout: 8_000 }, () => {
  assert.doesNotThrow(() => createKeyRuoTools({ timeoutMs: hostile, deadlineMs: hostile, readStore: () => ({}), fetchImpl: async () => jsonRes(ok({})) }))
})

// ---------- A5-N2 敌意 httpStatus / retryAfter ----------

test("A5-N2 failureOf/classifyPanelError 敌意 httpStatus/retryAfter 不崩", { timeout: 8_000 }, () => {
  let f
  assert.doesNotThrow(() => { f = failureOf({ httpStatus: hostile, json: { code: "REDEEM_CODE_USED", message: "x" } }) })
  assert.equal(typeof f.code, "string")
  let c
  assert.doesNotThrow(() => { c = classifyPanelError({ code: "REDEEM_CODE_USED", httpStatus: hostile }) })
  assert.ok(c && typeof c === "object")
  let r
  assert.doesNotThrow(() => { r = classifyPanelError({ code: "RATE_LIMITED", httpStatus: 429, retryAfter: hostile }) })
  assert.equal(r.retry_after_sec, 60, "敌意 retryAfter 应回退 60")
})

// ---------- A5-N3 bool / 敌意 limit ----------

test("A5-N3a fetchRedeemHistory limit bool/敌意 → 默认 10，不崩", { timeout: 8_000 }, async () => {
  const urls = []
  const fetchImpl = async (url) => { urls.push(String(url)); return jsonRes(ok({ items: [] })) }
  await fetchRedeemHistory({ token: "t", limit: true, fetchImpl })
  assert.ok(urls[0].includes("page_size=10"), `bool limit 被收：${urls[0]}`)
  urls.length = 0
  await fetchRedeemHistory({ token: "t", limit: hostile, fetchImpl })
  assert.ok(urls[0].includes("page_size=10"), `敌意 limit 崩或误收：${urls[0]}`)
})

test("A5-N3b tools redeem_history limit bool/敌意 → 默认 10", { timeout: 8_000 }, async () => {
  const store = { keyruo: { type: "api", metadata: { panelToken: "t", panelRefresh: "r" } } }
  const tools = createKeyRuoTools({ readStore: () => store, fetchImpl: async () => jsonRes(ok({ items: [] })) })
  const a = await tools.redeem_history.execute({ limit: true })
  assert.equal(a.limit, 10, `bool limit 被收：${a.limit}`)
  const b = await tools.redeem_history.execute({ limit: hostile })
  assert.equal(b.limit, 10)
})

// ---------- A5-N4 非字符串 tokenOf ----------

test("A5-N4 tokenOf 非字符串 key/access → 空串（不返回对象/数字）", { timeout: 8_000 }, () => {
  assert.equal(tokenOf({ key: hostile }), "")
  assert.equal(tokenOf({ key: 123 }), "")
  assert.equal(tokenOf({ key: hostile, access: "A" }), "A")
  assert.equal(tokenOf({ key: 123, access: "A" }), "A")
  assert.equal(tokenOf({ key: "K", access: "A" }), "K")
  assert.equal(tokenOf({ key: "", access: "A" }), "A")
  assert.equal(tokenOf(null), "")
})

// ---------- 非问题矩阵（HEAD 即绿，固化正确行为） ----------

test("A5-G1 save rename 失败：persisted:false + degraded，不假装成功", { timeout: 10_000 }, async () => {
  const dir = setupDir("rt-g1")
  try {
    const fetchImpl = async (url, init) => {
      const kind = kindOf(url, init)
      if (kind === "refresh") return jsonRes(ok({ access_token: "new", refresh_token: "rot", expires_in: 3600 }))
      if (kind === "history") return init.headers.authorization === "Bearer new" ? jsonRes(ok({ items: [] })) : jsonRes({ code: "TOKEN_EXPIRED" }, 401)
      throw new Error("unexpected " + kind)
    }
    await createKeyRuoTools({ storeDir: dir, timeoutMs: 2000, fetchImpl }).redeem_history.execute({})
    const host = JSON.parse(readFileSync(hostOf(dir), "utf8"))
    host.keyruo.metadata.panelRefresh = "rt-relogin"
    host.keyruo.metadata.panelToken = "relogin"
    writeFileSync(hostOf(dir), JSON.stringify(host))
    const fs = await import("node:fs")
    const orig = fs.default.renameSync
    const { syncBuiltinESMExports } = await import("node:module")
    fs.default.renameSync = () => { throw Object.assign(new Error("EPERM"), { code: "EPERM" }) }
    syncBuiltinESMExports()
    let out
    try { out = await createKeyRuoTools({ storeDir: dir, timeoutMs: 2000, fetchImpl }).redeem_history.execute({}) }
    finally { fs.default.renameSync = orig; syncBuiltinESMExports() }
    assert.equal(out.success, true)
    assert.equal(out.degraded, true, "rename 失败未标 degraded")
    assert.match(out.errors.join(" "), /SESSION_PERSIST_FAILED/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("A5-G2 dedupeByToken 跨账号隔离 + 失败不缓存", { timeout: 8_000 }, async () => {
  let callsA = 0, callsB = 0
  const keyA = JSON.stringify(["keyruo-panel", "keyruo#a", "rtA-" + Math.random()])
  const keyB = JSON.stringify(["keyruo-panel", "keyruo#b", "rtB-" + Math.random()])
  const [a, b] = await Promise.all([
    dedupeByToken(keyA, async () => { callsA++; return "A" }),
    dedupeByToken(keyB, async () => { callsB++; return "B" }),
  ])
  assert.equal(a, "A"); assert.equal(b, "B"); assert.equal(callsA, 1); assert.equal(callsB, 1)
  const keyC = "rtC-" + Math.random()
  let callsC = 0
  await assert.rejects(dedupeByToken(keyC, async () => { callsC++; throw new Error("boom") }), /boom/)
  const c = await dedupeByToken(keyC, async () => { callsC++; return "recovered" })
  assert.equal(c, "recovered"); assert.equal(callsC, 2)
})

test("A5-G3 expiresAtOf 敌意/bool/缺失 → null；s/ms 边界", { timeout: 8_000 }, () => {
  assert.equal(expiresAtOf({ expires_in: hostile, expires_at: hostile }, 0), null)
  assert.equal(expiresAtOf({ expires_in: true }, 0), null)
  assert.equal(expiresAtOf({}, 0), null)
  assert.equal(expiresAtOf({ expires_in: "3600" }, 1000), 3_601_000)
  assert.equal(expiresAtOf({ expires_at: 1700000000 }, 0), 1700000000000)
  assert.equal(expiresAtOf({ expires_at: 1700000000000 }, 0), 1700000000000)
  assert.equal(expiresAtOf({ expires_at: "abc" }, 0), null)
})

test("A5-G4 credentialOf 敌意形状 → 安全默认", { timeout: 8_000 }, () => {
  const c = credentialOf({ metadata: { panelToken: hostile, panelRefresh: hostile, panelExpiresAt: hostile, panelUa: hostile } })
  assert.equal(c.token, ""); assert.equal(c.refresh, ""); assert.equal(c.expiresAt, null); assert.equal(c.ua, PANEL_UA)
  assert.deepEqual(credentialOf(null), { token: "", refresh: "", expiresAt: null, ua: PANEL_UA })
  assert.deepEqual(credentialOf({ metadata: null }), { token: "", refresh: "", expiresAt: null, ua: PANEL_UA })
})

test("A5-G5 宿主文件撕裂读：保守报损坏，BOM/空文件口径一致", { timeout: 8_000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), "audit5-store-auth-"))
  try {
    const file = join(dir, "plugin-auth.json")
    writeFileSync(file, '{"keyruo": {"type":"api", "meta')
    const r = readAuthStore(file)
    assert.equal(r.ok, false); assert.equal(r.corrupt, true)
    writeFileSync(file, "\uFEFF")
    assert.deepEqual(readAuthStore(file), { ok: true, exists: true, store: {} })
    writeFileSync(file, "\uFEFF" + JSON.stringify({ keyruo: { type: "api" } }))
    assert.equal(readAuthStore(file).ok, true)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("A5-G6 mask 边界：元字符/unicode/空/非串/循环/超长", { timeout: 8_000 }, () => {
  const meta = "KR.*+?^${}()|[]\\X"
  assert.ok(!scrubCode(`used ${meta} ok`, meta).includes(meta))
  const uni = "兑换码-ABCDEFGH-9999"
  assert.ok(!scrubCode(`x ${uni} y`, uni).includes(uni))
  assert.equal(scrubCode("abc", ""), "abc")
  assert.equal(scrubCode("abc", null), "abc")
  assert.equal(maskCode(null), "")
  assert.equal(maskCode(123), "")
  assert.equal(maskCode(""), "")
  const cyclic = { note: "code KR-ABCD-1234 here" }; cyclic.self = cyclic
  let out
  assert.doesNotThrow(() => { out = scrubValue(cyclic, "KR-ABCD-1234") })
  assert.ok(!out.note.includes("KR-ABCD-1234"))
  const long = "KR-" + "A".repeat(300)
  assert.ok(!scrubCode(`x ${long} y`, long).includes(long))
})

test("A5-G7 success/ok 拒绝旗标矩阵：0/'0' 不误拒，false/'FALSE' 必拒", { timeout: 8_000 }, () => {
  const f = (json) => failureOf({ httpStatus: 200, json })
  assert.equal(f({ code: 0, success: 0, data: { x: 1 } }), null)
  assert.equal(f({ code: 0, success: "0", data: { x: 1 } }), null)
  assert.ok(f({ code: 0, success: false, data: { x: 1 } }))
  assert.ok(f({ code: 0, success: "false", data: { x: 1 } }))
  assert.ok(f({ code: 0, success: "FALSE", data: { x: 1 } }))
  assert.ok(f({ code: 0, ok: false, data: { x: 1 } }))
})

test("A5-G9 rotateStoredSession 宿主文件撕裂：保守失败不崩", { timeout: 8_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "audit5-store-auth-"))
  try {
    writeFileSync(hostOf(dir), '{"keyruo":')
    const out = await rotateStoredSession({ hostFile: hostOf(dir), account: "keyruo", generation: "gen", credential: { token: "old", refresh: "rt", ua: PANEL_UA }, timeoutMs: 3_000, refresh: async () => ({ ok: true, accessToken: "n", refreshToken: "r" }) })
    assert.equal(out.ok, false)
    assert.ok(out.failure)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})