// 第四轮审计（audit4-tools-store）：tools / panel-store / mask 行为级回归。
// 全部注入 fetch，零真实网络；磁盘夹具用 audit4-tools-store- 前缀临时目录，finally 即删。
// 红证口径：本文件只 import HEAD 已有导出，可直接在原始 HEAD 树上跑（10 红 / 3 绿锁）。
import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createKeyRuoTools } from "../src/tools.mjs"
import { maskCode, scrubCode, scrubValue } from "../src/mask.mjs"

for (const k of ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "DUCKAI_PROXY"]) process.env[k] = ""

const jsonRes = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
const ok = (data, message = "success") => ({ code: 0, message, data })

const storeWith = (rt = "rt-once-" + Math.random().toString(36).slice(2)) => ({
  keyruo: {
    type: "api",
    key: "sk-" + "a".repeat(24),
    metadata: { panelToken: "old", panelRefresh: rt, panelExpiresAt: Date.now() + 3_600_000, panelUa: "magpie-keyruo-panel/1.0" },
  },
})

const setupDir = (records) => {
  const dir = mkdtempSync(join(tmpdir(), "audit4-tools-store-"))
  writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify(records ?? storeWith()), "utf8")
  return dir
}
const sideOf = (dir) => join(dir, "keyruo-panel-sessions.json")
const lockOf = (dir) => sideOf(dir) + ".lock"

const kindOf = (url, init = {}) => {
  const u = String(url)
  if (u.endsWith("/api/v1/auth/refresh")) return "refresh"
  if (u.endsWith("/api/v1/auth/me")) return "me"
  if (u.includes("/history")) return "history"
  if (String(init.method ?? "GET").toUpperCase() === "POST") return "redeem"
  return "other"
}

// 有界轮询：等后台落盘，绝不无限等。
const waitFor = async (fn, ms = 4000) => {
  const end = Date.now() + ms
  for (;;) {
    if (fn()) return true
    if (Date.now() > end) return false
    await new Promise((r) => setTimeout(r, 25))
  }
}

// 一个确定已退出的子进程 pid（Windows pid 复用极小概率兜底：重试至多 5 次）。
const deadPid = () => {
  for (let i = 0; i < 5; i++) {
    const child = spawnSync(process.execPath, ["-e", ""], { timeout: 10_000 })
    const pid = child.pid
    if (!Number.isInteger(pid) || pid <= 0) continue
    try { process.kill(pid, 0) } catch { return pid }
  }
  throw new Error("无法取得已退出子进程 pid")
}

// 刷新 POST：150ms 后给出轮换；尊重 init.signal（真实 fetch 语义），abort 即拒绝。
const slowRefresh = (state, accessToken = "new", refreshToken = "rot") => (init) => {
  state.refreshCalls++
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(jsonRes(ok({ access_token: accessToken, refresh_token: refreshToken, expires_in: 3600 }))), 150)
    const onAbort = () => { clearTimeout(timer); reject(Object.assign(new Error("aborted"), { name: "AbortError" })) }
    if (init.signal?.aborted) return onAbort()
    init.signal?.addEventListener("abort", onAbort, { once: true })
  })
}

// ---------- mask：脱敏泄漏 ----------

test("A4-M1 scrubCode：短码（无分隔符）小写/混合大小写回显也必须脱敏", { timeout: 5000 }, () => {
  for (const code of ["AB12", "ABC123", "AB#12"]) {
    for (const echo of [code.toLowerCase(), code[0] + code.slice(1).toLowerCase()]) {
      const out = scrubCode(`redeemed ${echo} ok`, code)
      assert.ok(!out.toLowerCase().includes(echo.toLowerCase()), `短码 ${code} 的回显 ${echo} 泄漏：${out}`)
      assert.ok(out.includes("******"), `未换成 mask：${out}`)
    }
  }
  // 长码既有行为不回归
  assert.ok(!scrubCode("x kr-test-code-9f3a7c21 y", "KR-TEST-CODE-9F3A7C21").includes("9f3a7c21"))
})

test("A4-M1b redeem_code：服务端小写回显短码，结果 JSON 不得含原码", { timeout: 8000 }, async () => {
  const code = "AB12"
  const tools = createKeyRuoTools({
    timeoutMs: 500,
    readStore: () => storeWith(),
    fetchImpl: async (url, init) => {
      const kind = kindOf(url, init)
      if (kind === "me") return jsonRes(ok({ balance: 1, concurrency: 1 }))
      if (kind === "redeem") return jsonRes({ code: 0, message: `ok ${code.toLowerCase()}`, data: { type: "balance", value: 1, note: `used ${code.toLowerCase()}` } })
      throw new Error("unexpected " + kind)
    },
  })
  const out = await tools.redeem_code.execute({ code }, {})
  assert.equal(out.success, true)
  assert.ok(!JSON.stringify(out).toLowerCase().includes(code.toLowerCase()), "小写回显泄漏整码")
})

test("A4-M2 scrubValue：超过深度闸的字符串叶子仍须脱敏，容器截断不放行", { timeout: 5000 }, () => {
  const code = "KR-DEEP-CODE-9999"
  let deep = { leaf: `used ${code}` }
  for (let i = 0; i < 8; i++) deep = { n: deep }
  const out = scrubValue(deep, code)
  assert.ok(!JSON.stringify(out).includes(code), "超深字符串叶子原样放行泄漏整码")
  // 浅层字符串不受影响
  assert.equal(scrubValue({ note: `used ${code}` }, code).note, `used ${maskCode(code)}`)
})

test("A4-M2b redeem_code：activity 超深嵌套不得泄漏整码", { timeout: 8000 }, async () => {
  const code = "KR-DEEP-CODE-9999"
  let note = { leaf: `used ${code}` }
  for (let i = 0; i < 8; i++) note = { n: note }
  const tools = createKeyRuoTools({
    timeoutMs: 500,
    readStore: () => storeWith(),
    fetchImpl: async (url, init) => {
      const kind = kindOf(url, init)
      if (kind === "me") return jsonRes(ok({ balance: 1, concurrency: 1 }))
      if (kind === "redeem") return jsonRes(ok({ type: "balance", value: 1, note }))
      throw new Error("unexpected " + kind)
    },
  })
  const out = await tools.redeem_code.execute({ code }, {})
  assert.equal(out.success, true)
  assert.ok(!JSON.stringify(out).includes(code), "activity 超深嵌套泄漏整码")
})

test("A4-M3 scrubValue：__proto__ 键不得改写返回对象原型，字段不得静默丢失", { timeout: 5000 }, () => {
  const hostile = JSON.parse('{"note":{"__proto__":{"polluted":true},"ok":1}}')
  const out = scrubValue(hostile, "KR-XXXX-YYYY")
  assert.equal(Object.getPrototypeOf(out.note), Object.prototype, "返回对象原型被上游 __proto__ 改写")
  assert.ok(Object.hasOwn(out.note, "__proto__"), "__proto__ 字段被静默丢弃")
  assert.equal(JSON.parse(JSON.stringify(out.note)).__proto__.polluted, true, "JSON 往返丢失 __proto__ 字段")
  assert.equal(Object.prototype.polluted, undefined, "全局原型污染")
})

test("A4-M3b scrubValue：循环引用仍终止，浅层照常脱敏（深度闸修复回归锁）", { timeout: 5000 }, () => {
  const code = "KR-ABCD-1234"
  const cyclic = { note: `code ${code} here` }
  cyclic.self = cyclic
  let out
  assert.doesNotThrow(() => { out = scrubValue(cyclic, code) })
  assert.ok(!out.note.includes(code))
})

// ---------- panel-store：磁盘锁并发 ----------

test("A4-S1 陈旧锁（持有者进程已死）被原子回收，刷新恢复", { timeout: 15_000 }, async () => {
  const dir = setupDir()
  try {
    const lock = lockOf(dir)
    mkdirSync(lock)
    writeFileSync(join(lock, "owner.json"), JSON.stringify({ pid: deadPid(), ts: Date.now() - 5000, token: "stale-token" }))
    const state = { refreshCalls: 0 }
    const fetchImpl = async (url, init) => {
      const kind = kindOf(url, init)
      if (kind === "refresh") return slowRefresh(state)(init)
      if (kind === "history") {
        return init.headers.authorization === "Bearer old"
          ? jsonRes({ code: "TOKEN_EXPIRED", message: "expired" }, 401)
          : jsonRes(ok({ items: [] }))
      }
      throw new Error("unexpected " + kind)
    }
    const out = await createKeyRuoTools({ storeDir: dir, deadlineMs: 4000, timeoutMs: 2000, fetchImpl }).redeem_history.execute({})
    assert.equal(out.success, true, `死锁未回收：${out.code}`)
    assert.equal(state.refreshCalls, 1)
    assert.equal(JSON.parse(readFileSync(sideOf(dir), "utf8")).accounts.keyruo.token, "new")
    assert.equal(existsSync(lock), false, "锁目录未释放")
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("A4-S2 活锁（本进程新鲜 owner）不被误回收，预算耗尽明报", { timeout: 15_000 }, async () => {
  const dir = setupDir()
  try {
    const lock = lockOf(dir)
    mkdirSync(lock)
    writeFileSync(join(lock, "owner.json"), JSON.stringify({ pid: process.pid, ts: Date.now(), token: "live-token" }))
    let refreshCalls = 0
    const fetchImpl = async (url) => {
      if (kindOf(url) === "refresh") refreshCalls++
      return jsonRes({ code: "TOKEN_EXPIRED" }, 401)
    }
    const out = await createKeyRuoTools({ storeDir: dir, deadlineMs: 2500, fetchImpl }).redeem_history.execute({})
    assert.equal(out.code, "PANEL_SESSION_LOCK_TIMEOUT")
    assert.equal(out.timed_out, true)
    assert.equal(refreshCalls, 0, "活锁被误回收导致刷新")
    assert.equal(existsSync(lock), true, "活锁被误删")
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("A4-S3 两个并发回收者抢同一陈旧锁：恰一次刷新，双方成功", { timeout: 15_000 }, async () => {
  const dir = setupDir()
  try {
    const lock = lockOf(dir)
    mkdirSync(lock)
    writeFileSync(join(lock, "owner.json"), JSON.stringify({ pid: deadPid(), ts: Date.now() - 5000, token: "stale-token" }))
    const state = { refreshCalls: 0 }
    const fetchImpl = async (url, init) => {
      const kind = kindOf(url, init)
      if (kind === "refresh") return slowRefresh(state)(init)
      if (kind === "history") {
        return init.headers.authorization === "Bearer old"
          ? jsonRes({ code: "TOKEN_EXPIRED" }, 401)
          : jsonRes(ok({ items: [] }))
      }
      throw new Error("unexpected " + kind)
    }
    const options = { storeDir: dir, deadlineMs: 6000, timeoutMs: 2000, fetchImpl }
    const [a, b] = await Promise.all([
      createKeyRuoTools(options).redeem_history.execute({}),
      createKeyRuoTools(options).redeem_history.execute({}),
    ])
    assert.equal(a.success, true, `A 失败：${a.code}`)
    assert.equal(b.success, true, `B 失败：${b.code}`)
    assert.equal(state.refreshCalls, 1, "陈旧锁回收竞争导致重复刷新")
    assert.equal(existsSync(lock), false)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("A4-S4 裸陈旧锁（mkdir 后崩溃、无 owner、超龄）也被回收", { timeout: 15_000 }, async () => {
  const dir = setupDir()
  try {
    const lock = lockOf(dir)
    mkdirSync(lock)
    const past = (Date.now() - 40_000) / 1000
    utimesSync(lock, past, past)
    const state = { refreshCalls: 0 }
    const fetchImpl = async (url, init) => {
      const kind = kindOf(url, init)
      if (kind === "refresh") return slowRefresh(state)(init)
      if (kind === "history") {
        return init.headers.authorization === "Bearer old"
          ? jsonRes({ code: "TOKEN_EXPIRED" }, 401)
          : jsonRes(ok({ items: [] }))
      }
      throw new Error("unexpected " + kind)
    }
    const out = await createKeyRuoTools({ storeDir: dir, deadlineMs: 4000, timeoutMs: 2000, fetchImpl }).redeem_history.execute({})
    assert.equal(out.success, true, `裸陈旧锁未回收：${out.code}`)
    assert.equal(state.refreshCalls, 1)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

// ---------- tools：取消边界 × 一次性 RT 轮换保全 ----------

test("A4-T1 history 刷新 POST 已发出后取消：轮换仍落盘，下次采纳零再刷", { timeout: 15_000 }, async () => {
  const dir = setupDir()
  try {
    const state = { refreshCalls: 0 }
    const fetchImpl = async (url, init) => {
      const kind = kindOf(url, init)
      if (kind === "refresh") return slowRefresh(state)(init)
      if (kind === "history") {
        return init.headers.authorization === "Bearer old"
          ? jsonRes({ code: "TOKEN_EXPIRED" }, 401)
          : jsonRes(ok({ items: [] }))
      }
      throw new Error("unexpected " + kind)
    }
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 60)
    const out = await createKeyRuoTools({ storeDir: dir, timeoutMs: 2000, fetchImpl }).redeem_history.execute({}, { abort: ctrl.signal })
    clearTimeout(timer)
    assert.equal(out.cancelled, true)
    assert.equal(out.success, false)
    const saved = await waitFor(() => {
      try { return JSON.parse(readFileSync(sideOf(dir), "utf8")).accounts.keyruo?.token === "new" } catch { return false }
    })
    assert.equal(saved, true, "取消烧掉一次性 RT：轮换未落盘，下次刷新必败")
    const out2 = await createKeyRuoTools({ storeDir: dir, timeoutMs: 2000, fetchImpl }).redeem_history.execute({})
    assert.equal(out2.success, true)
    assert.equal(state.refreshCalls, 1, "轮换已落盘却再次刷新")
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("A4-T2 redeem 刷新中取消：cancelled 非 ambiguous，轮换落盘后重试成功", { timeout: 15_000 }, async () => {
  const dir = setupDir()
  try {
    const state = { refreshCalls: 0 }
    const fetchImpl = async (url, init) => {
      const kind = kindOf(url, init)
      if (kind === "me") return jsonRes(ok({ balance: 1, concurrency: 1 }))
      if (kind === "refresh") {
        if (state.refreshCalls >= 1) return jsonRes({ code: "INVALID_TOKEN", message: "refresh token consumed" }, 401)
        return slowRefresh(state)(init)
      }
      if (kind === "redeem") {
        return init.headers.authorization === "Bearer old"
          ? jsonRes({ code: "TOKEN_EXPIRED" }, 401)
          : jsonRes(ok({ type: "balance", value: 1 }))
      }
      throw new Error("unexpected " + kind)
    }
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 60)
    const out = await createKeyRuoTools({ storeDir: dir, timeoutMs: 2000, fetchImpl }).redeem_code.execute({ code: "KR-CANCEL-RT-0001" }, { abort: ctrl.signal })
    clearTimeout(timer)
    assert.equal(out.cancelled, true)
    assert.equal(out.ambiguous, undefined, "首个 POST 被 401 拒绝（未执行），取消不是歧义")
    assert.equal(out.do_not_retry, undefined)
    const saved = await waitFor(() => {
      try { return JSON.parse(readFileSync(sideOf(dir), "utf8")).accounts.keyruo?.token === "new" } catch { return false }
    })
    assert.equal(saved, true, "取消烧掉一次性 RT：轮换未落盘")
    const out2 = await createKeyRuoTools({ storeDir: dir, timeoutMs: 2000, fetchImpl }).redeem_code.execute({ code: "KR-CANCEL-RT-0001" }, {})
    assert.equal(out2.success, true, `重试应采纳已落盘轮换：${out2.code}`)
    assert.equal(state.refreshCalls, 1)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

// ---------- 非问题矩阵（HEAD 即绿，固化正确行为） ----------

test("A4-N1 history 刷新后仍 401：fatal 且刷新恰一次（不无限重试）", { timeout: 8000 }, async () => {
  const state = { refreshCalls: 0, historyCalls: 0 }
  const tools = createKeyRuoTools({
    timeoutMs: 500,
    readStore: () => storeWith(),
    writeStore: async () => true,
    fetchImpl: async (url, init) => {
      const kind = kindOf(url, init)
      if (kind === "refresh") { state.refreshCalls++; return jsonRes(ok({ access_token: "new", refresh_token: "rot" })) }
      if (kind === "history") { state.historyCalls++; return jsonRes({ code: "TOKEN_EXPIRED" }, 401) }
      throw new Error("unexpected " + kind)
    },
  })
  const out = await tools.redeem_history.execute({})
  assert.equal(out.success, false)
  assert.equal(out.fatal, true)
  assert.equal(state.refreshCalls, 1)
  assert.equal(state.historyCalls, 2)
})