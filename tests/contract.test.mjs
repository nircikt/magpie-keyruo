// 契约必测：BUG#3 成功项形状 + 合并/替换语义 + 锁签名
import { test } from "node:test"
import assert from "node:assert/strict"
import { successOf, failedOf, mergedAuth, withAccountLock, dedupeByToken, isTerminalExpiry } from "../src/auth.mjs"

test("BUG#3：成功项顶层 type=success + key/access，且 type 最后写", () => {
  const s = successOf({ access: "tok", type: "oauth", metadata: { x: 1 } })
  assert.equal(s.type, "success")
  assert.equal(s.access, "tok")
  assert.equal(s.metadata.x, 1)
  // 用 JSON 序列化顺序验证 type 确实是最后一个键
  const keys = Object.keys(s)
  assert.equal(keys[keys.length - 1], "type")
})

test("BUG#3 变体：key 而非 access 也认", () => {
  const s = successOf({ key: "sk-abc", type: "api" })
  assert.equal(s.type, "success")
  assert.equal(s.key, "sk-abc")
})

test("失败项文案截断 500", () => {
  const f = failedOf(new Error("x".repeat(1000)))
  assert.equal(f.type, "failed")
  assert.ok(f.error.length <= 500)
})

test("auth.set 合并语义：不丢 refresh/email", () => {
  const m = mergedAuth({ refresh: "r", email: "e" }, { access: "a" })
  assert.deepEqual(m, { refresh: "r", email: "e", access: "a" })
})

test("withAccountLock 用官方两参签名，fn 在锁内执行（F1 回归）", async () => {
  let seenPath, fnRan = false
  const fakeClient = { auth: { lock: async (arg, fn) => { seenPath = arg; return fn({}) } } }
  const result = await withAccountLock(fakeClient, "KeyRuo#u1", async () => { fnRan = true; return 42 })
  assert.deepEqual(seenPath, { path: { id: "KeyRuo#u1" } })
  assert.equal(fnRan, true)
  assert.equal(result, 42)
})

test("dedupeByToken 同 token 并发只执行一次", async () => {
  let calls = 0
  const fn = async () => { calls++; await new Promise((r) => setTimeout(r, 20)); return "ok" }
  const [a, b] = await Promise.all([dedupeByToken("r1", fn), dedupeByToken("r1", fn)])
  assert.equal(calls, 1)
  assert.equal(a, "ok")
  assert.equal(b, "ok")
})

test("刷新终局判定：5xx 非终局，invalid_grant 终局", () => {
  assert.equal(isTerminalExpiry("", 503), false)
  assert.equal(isTerminalExpiry("invalid_grant", 400), true)
  assert.equal(isTerminalExpiry("temporarily_unavailable", 200), false)
})
