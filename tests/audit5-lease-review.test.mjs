// 第五轮独立复审（audit5-lease-review）：陈旧锁回收的敌意 leaseMs/ts 数值闸回归。
// 缺陷（0.3.4 回归）：lockIsStale 里 `const lease = Number(owner?.leaseMs)` 与同族预存的
//   `const ts = Number(owner?.ts)` 对 JSON.parse 可产出的 {toString:null,valueOf:null} 裸抛
//   TypeError（ToPrimitive 无可用 valueOf/toString）；该抛发生在 mkdir EEXIST 的 catch 内、
//   lockIsStale 调用点，直接冒到 rotateStoredSession 外层 catch → 永久 PANEL_SESSION_STORE_ERROR，
//   死 pid 回收被整段跳过。旧 f01259b（0.3.3）不读 leaseMs，同场景正常回收 → 证明是本轮新增回归。
// 修复口径：统一安全数值闸 safeNum（只认有限 number / 非空白数字 string，其余一律 null 走默认），
//   ts 与 leaseMs 同闸；保持活持有者租约保护、负 age 宽限退回 mtime、死 pid 超宽限回收语义不变。
// 红证：本文件 import 真实 ../src/panel-store.mjs，先在未修 0.3.4 源直跑（A5-L1/L2/L3/L5b 红），
//   修后全绿；A5-L4/L5a/L6 为不回归锚（修前修后皆绿）。磁盘夹具用 kr-a5-leasefix- 前缀临时目录，finally 即删。
import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { rotateStoredSession, generationOf } from "../src/panel-store.mjs"
import { PANEL_UA } from "../src/panel.mjs"

// AA1：单测对宿主代理环境免疫（存储锁走磁盘，不打网络，仍清代理防解释器差异）。
for (const k of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "DUCKAI_PROXY", "http_proxy", "https_proxy", "all_proxy", "duckai_proxy"]) delete process.env[k]

// JSON.parse 可产出的敌意值（readOwner 只校验顶层是 object，字段原样透传给 lockIsStale）。
const HOSTILE = { toString: null, valueOf: null } // 裸 Number ToPrimitive 抛 TypeError（核心回归触发器）
const TOSTRING_NULL = { toString: null }          // valueOf 继承返回自身（非原始）→ toString null → 同样抛
const VALUEOF_NULL = { valueOf: null }            // toString 继承 → "[object Object]" → NaN（不抛，但须走默认）

// leaseMs 敌意/合法矩阵：除 number 与非空白数字 string 外，其余都必须落默认租约（30s），不得抛、不得抬高阈值护死锁。
const LEASE_VALUES = [
  ["hostile", HOSTILE],
  ["toString-null", TOSTRING_NULL],
  ["valueOf-null", VALUEOF_NULL],
  ["empty-obj", {}],
  ["empty-arr", []],
  ["arr-one", [1]],
  ["true", true],
  ["false", false],
  ["null", null],
  ["empty-str", ""],
  ["ws-str", "   "],
  ["abc-str", "abc"],
  ["infinity-str", "Infinity"],
  ["num-str", "45000"],
  ["number", 45000],
]

const deadPid = () => {
  for (let i = 0; i < 5; i++) {
    const child = spawnSync(process.execPath, ["-e", ""], { timeout: 10_000 })
    const pid = child.pid
    if (!Number.isInteger(pid) || pid <= 0) continue
    try { process.kill(pid, 0) } catch { return pid }
  }
  throw new Error("无法取得已退出子进程 pid")
}

const setupDir = (rt) => {
  const dir = mkdtempSync(join(tmpdir(), "kr-a5-leasefix-"))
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

// 种一个持有者锁（owner 字段原样 JSON 落盘），可选回拨目录 mtime，然后跑一次真实 rotateStoredSession。
const attempt = async (dir, owner, mtimeAgeMs, timeoutMs = 4_000) => {
  const lock = lockOf(dir)
  mkdirSync(lock)
  writeFileSync(join(lock, "owner.json"), JSON.stringify(owner), "utf8")
  if (mtimeAgeMs != null) { const p = (Date.now() - mtimeAgeMs) / 1000; utimesSync(lock, p, p) }
  let calls = 0
  const { generation, credential } = credOf(dir)
  const out = await rotateStoredSession({
    hostFile: hostOf(dir), account: "keyruo", generation, credential, timeoutMs,
    refresh: async () => { calls++; return { ok: true, accessToken: "new", refreshToken: "rot", expiresAt: Date.now() + 3_600_000 } },
  })
  return { out, calls, lock }
}

// ---------- A5-L1 敌意 leaseMs + 死 pid：不崩、默认租约、死锁仍回收（核心回归红证） ----------

test("A5-L1 敌意 leaseMs 矩阵 + 死 pid：lockIsStale 不抛，死锁仍被回收", { timeout: 30_000 }, async () => {
  const pid = deadPid()
  const failures = []
  for (const [label, leaseMs] of LEASE_VALUES) {
    const dir = setupDir("rt-l1-" + label)
    try {
      // ts 新鲜（age 3s < 默认 30s 阈值）：回收只能走死 pid 宽限路径，正是被裸 Number 抛跳过的分支。
      const { out, calls, lock } = await attempt(dir, { pid, ts: Date.now() - 3_000, token: "dead", leaseMs }, 3_000)
      if (out.ok !== true || calls !== 1 || existsSync(lock)) {
        failures.push(`${label}: ok=${out.ok} code=${out.failure?.code} calls=${calls} lockLeft=${existsSync(lock)}`)
      }
    } finally { rmSync(dir, { recursive: true, force: true }) }
  }
  assert.deepEqual(failures, [], "敌意 leaseMs 致锁回收失败/崩溃（应全部 ok 且回收）:\n" + failures.join("\n"))
})

// ---------- A5-L2 敌意 ts + 死 pid：同族预存裸 Number 一并同口径修 ----------

test("A5-L2 敌意 ts 矩阵 + 死 pid：lockIsStale 不抛，退回 mtime 宽限仍回收", { timeout: 30_000 }, async () => {
  const pid = deadPid()
  const now = Date.now()
  const TS_VALUES = [
    ["hostile", HOSTILE],
    ["toString-null", TOSTRING_NULL],
    ["valueOf-null", VALUEOF_NULL],
    ["empty-obj", {}],
    ["empty-arr", []],
    ["arr-one", [1]],
    ["true", true],
    ["false", false],
    ["null", null],
    ["empty-str", ""],
    ["ws-str", "   "],
    ["abc-str", "abc"],
    ["infinity-str", "Infinity"],
    ["num-str", String(now - 3_000)],
    ["number", now - 3_000],
  ]
  const failures = []
  for (const [label, ts] of TS_VALUES) {
    const dir = setupDir("rt-l2-" + label)
    try {
      // 合法 leaseMs 45s：age 3s 不超龄，回收靠死 pid 宽限；mtime 回拨 3s 保证宽限已过。
      const { out, calls, lock } = await attempt(dir, { pid, ts, token: "dead", leaseMs: 45_000 }, 3_000)
      if (out.ok !== true || calls !== 1 || existsSync(lock)) {
        failures.push(`${label}: ok=${out.ok} code=${out.failure?.code} calls=${calls} lockLeft=${existsSync(lock)}`)
      }
    } finally { rmSync(dir, { recursive: true, force: true }) }
  }
  assert.deepEqual(failures, [], "敌意 ts 致锁回收失败/崩溃（应全部 ok 且回收）:\n" + failures.join("\n"))
})

// ---------- A5-L3 活持有者 + 敌意 leaseMs：不得崩、不得误回收（活锁保护回归） ----------

test("A5-L3 活持有者 + 敌意 leaseMs：不抛 STORE_ERROR，活锁不被误回收", { timeout: 20_000 }, async () => {
  const LIVE_LEASE = [HOSTILE, TOSTRING_NULL, VALUEOF_NULL, {}, [], [1], true, null, "", "abc", "Infinity"]
  const failures = []
  for (const leaseMs of LIVE_LEASE) {
    const dir = setupDir("rt-l3")
    try {
      // pid=本进程（活），ts 新鲜：age≈0，任何合法/默认租约都不该判陈旧；敌意 lease 更不得抛。
      const { out, calls, lock } = await attempt(dir, { pid: process.pid, ts: Date.now(), token: "live", leaseMs }, null, 2_500)
      const code = out.failure?.code
      if (out.ok !== false || code !== "PANEL_SESSION_LOCK_TIMEOUT" || calls !== 0 || !existsSync(lock)) {
        failures.push(`lease=${JSON.stringify(leaseMs)}: ok=${out.ok} code=${code} calls=${calls} lockLeft=${existsSync(lock)}`)
      }
    } finally { rmSync(dir, { recursive: true, force: true }) }
  }
  assert.deepEqual(failures, [], "活持有者遇敌意 leaseMs 应锁超时保护（非 STORE_ERROR、非误回收）:\n" + failures.join("\n"))
})

// ---------- A5-L4 正常 lease 回归：慢活持有者（ts 超 30s）不被误回收，第二调用方采纳 ----------

test("A5-L4 正常 lease（number 与数字 string）保护慢活持有者，第二调用方采纳而非双刷", { timeout: 20_000 }, async () => {
  for (const leaseMs of [45_000, "45000"]) {
    const dir = setupDir("rt-l4")
    let release
    try {
      const { generation, credential } = credOf(dir)
      const lock = lockOf(dir)
      let refreshCalls = 0
      const gate = new Promise((r) => { release = r })
      const holder = rotateStoredSession({
        hostFile: hostOf(dir), account: "keyruo", generation, credential, timeoutMs: 45_000,
        refresh: async () => { refreshCalls++; await gate; return { ok: true, accessToken: "newA", refreshToken: "rotA", expiresAt: Date.now() + 3_600_000 } },
      })
      // 等持有者拿到锁并写入 owner.json。
      const end = Date.now() + 4_000
      while (!existsSync(join(lock, "owner.json")) && Date.now() < end) await new Promise((r) => setTimeout(r, 20))
      assert.ok(existsSync(join(lock, "owner.json")), "持有者未拿到锁")
      const ownerRaw = JSON.parse(readFileSync(join(lock, "owner.json"), "utf8"))
      // 模拟 31s 流逝（持有者仍在刷新）：回拨 ts，保留 pid/token，leaseMs 用被测值（number 或数字 string）。
      writeFileSync(join(lock, "owner.json"), JSON.stringify({ ...ownerRaw, ts: Date.now() - 31_000, leaseMs }))
      const p = (Date.now() - 31_000) / 1000; utimesSync(lock, p, p)
      const second = rotateStoredSession({
        hostFile: hostOf(dir), account: "keyruo", generation, credential, timeoutMs: 45_000,
        refresh: async () => { refreshCalls++; return { ok: true, accessToken: "newB", refreshToken: "rotB", expiresAt: Date.now() + 3_600_000 } },
      })
      await new Promise((r) => setTimeout(r, 250))
      release()
      const [a, b] = await Promise.all([holder, second])
      assert.equal(refreshCalls, 1, `lease=${JSON.stringify(leaseMs)} 慢活持有者被误回收致双刷（refreshCalls=${refreshCalls}）`)
      assert.equal(a.ok, true)
      assert.equal(b.ok, true)
      assert.equal(b.adopted, true, "第二调用方应采纳已落盘轮换而非再刷")
      assert.equal(existsSync(lock), false, "锁未释放")
    } finally { release?.(); rmSync(dir, { recursive: true, force: true }) }
  }
})

// ---------- A5-L5 时钟回拨：死 pid + 未来 ts + 陈旧 mtime 仍回收（a 正常 / b 敌意 lease） ----------

test("A5-L5a 时钟回拨：死 pid + 未来 ts + 陈旧 mtime，锁不永久瘫痪仍回收", { timeout: 15_000 }, async () => {
  const dir = setupDir("rt-l5a")
  try {
    const { out, calls, lock } = await attempt(dir, { pid: deadPid(), ts: Date.now() + 60_000, token: "future", leaseMs: 45_000 }, 10_000)
    assert.equal(out.ok, true, `未来 ts + 死 pid 锁瘫痪：${out.failure?.code}`)
    assert.equal(calls, 1)
    assert.equal(existsSync(lock), false)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("A5-L5b 时钟回拨 + 敌意 lease：死 pid 仍回收，不抛 STORE_ERROR", { timeout: 15_000 }, async () => {
  const failures = []
  for (const leaseMs of [HOSTILE, TOSTRING_NULL]) {
    const dir = setupDir("rt-l5b")
    try {
      const { out, calls, lock } = await attempt(dir, { pid: deadPid(), ts: Date.now() + 60_000, token: "future", leaseMs }, 10_000)
      if (out.ok !== true || calls !== 1 || existsSync(lock)) failures.push(`lease=${JSON.stringify(leaseMs)}: ok=${out.ok} code=${out.failure?.code}`)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  }
  assert.deepEqual(failures, [], "时钟回拨 + 敌意 lease 死锁应回收:\n" + failures.join("\n"))
})

// ---------- A5-L6 活持有者 + 未来 ts：时钟异常保护活锁，不误回收 ----------

test("A5-L6 活持有者 + 未来 ts 不被误回收（时钟异常保护活锁）", { timeout: 8_000 }, async () => {
  const dir = setupDir("rt-l6")
  try {
    const { out, calls, lock } = await attempt(dir, { pid: process.pid, ts: Date.now() + 60_000, token: "live", leaseMs: 45_000 }, null, 2_500)
    assert.equal(out.ok, false)
    assert.equal(out.failure?.code, "PANEL_SESSION_LOCK_TIMEOUT")
    assert.equal(calls, 0, "活锁被误回收")
    assert.equal(existsSync(lock), true)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

// ---------- A5-L7 安全数值闸不过度拒绝：数字 string 与 number 同口径被接受 ----------

test("A5-L7 数字 string lease 抬高阈值保护慢活持有者（与 number 同口径，非一律默认）", { timeout: 8_000 }, async () => {
  // ts 超默认 30s 但 < 租约 45s：合法 lease（number 或数字 string）须保护活持有者；
  // 若闸把数字 string 误拒为默认 30s，则 age 31s > 30s 会误回收活锁 → 本测试红。
  for (const leaseMs of [45_000, "45000"]) {
    const dir = setupDir("rt-l7")
    try {
      const { out, calls, lock } = await attempt(dir, { pid: process.pid, ts: Date.now() - 31_000, token: "slow", leaseMs }, 31_000, 2_500)
      assert.equal(out.ok, false, `lease=${JSON.stringify(leaseMs)} 慢活持有者被误回收`)
      assert.equal(out.failure?.code, "PANEL_SESSION_LOCK_TIMEOUT")
      assert.equal(calls, 0)
      assert.equal(existsSync(lock), true)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  }
})