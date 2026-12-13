// 审计回归：redeem_history 去重必须基于原始 code+used_at+status，而非 code_masked。
// 旧实现按 mask 去重：maskCode 把 ≤8 位短码全遮成 ******、9..16 位只留首尾各 2、
// 更长只留首尾各 4 —— 不同兑换码得到相同 mask，同时间同状态的不同记录被静默丢行，
// 恰好破坏「redeem_code ambiguous 后先查历史确认到账」的兜底语义。
// 原始码只允许进内部去重 Set；返回值必须仍只有 masked 形态。
import { test } from "node:test"
import assert from "node:assert/strict"

import { createKeyRuoTools } from "../src/tools.mjs"
import { maskCode } from "../src/mask.mjs"

const PANEL_UA = "magpie-keyruo-panel/1.0"
const SK_KEY = "sk-" + "a1b2c3d4e5f6g7h8i9j0k1l2"

const store = () => ({
  keyruo: {
    type: "api",
    key: SK_KEY,
    accountId: "user@example.com",
    metadata: {
      email: "user@example.com",
      panelToken: "tok-1",
      panelRefresh: "ref-audit-history",
      panelExpiresAt: Date.now() + 3_600_000,
      panelUa: PANEL_UA,
    },
  },
})

const historyTools = (rows) => createKeyRuoTools({
  timeoutMs: 200,
  readStore: () => store(),
  fetchImpl: async (url) => {
    assert.match(String(url), /\/history\?page=1&page_size=/)
    return new Response(JSON.stringify({ code: 0, message: "success", data: { items: rows } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })
  },
})

test("不同短码（≤8 位 mask 全为 ******）同时间同状态：不再被误合并", async () => {
  const rows = [
    { code: "AB12CD34", type: "balance", value: 5, status: "used", used_at: "2026-12-13T00:00:00Z" },
    { code: "EF56GH78", type: "balance", value: 7, status: "used", used_at: "2026-12-13T00:00:00Z" },
  ]
  // 前提成立：两码 mask 确实碰撞（旧实现据此丢行）
  assert.equal(maskCode(rows[0].code), maskCode(rows[1].code))
  const out = await historyTools(rows).redeem_history.execute({}, {})
  assert.equal(out.success, true)
  assert.equal(out.count, 2)
  assert.deepEqual(out.items.map((i) => i.value), [5, 7])
})

test("不同长码共享首尾（mask 相同）同时间同状态：不再被误合并", async () => {
  const rows = [
    { code: "KR-XX-AAAA-9F3A", type: "balance", value: 1, status: "used", used_at: "2026-12-13T00:00:00Z" },
    { code: "KR-XX-BBBB-9F3A", type: "balance", value: 2, status: "used", used_at: "2026-12-13T00:00:00Z" },
  ]
  assert.equal(maskCode(rows[0].code), maskCode(rows[1].code))
  const out = await historyTools(rows).redeem_history.execute({}, {})
  assert.equal(out.success, true)
  assert.equal(out.count, 2)
  assert.deepEqual(out.items.map((i) => i.value), [1, 2])
})

test("真重复（同原始码+同时间+同状态）仍收敛为一条", async () => {
  const row = { code: "KR-TEST-CODE-9F3A7C21", type: "balance", value: 5, status: "used", used_at: "2026-12-12T10:00:00Z" }
  const out = await historyTools([row, { ...row }]).redeem_history.execute({}, {})
  assert.equal(out.success, true)
  assert.equal(out.count, 1)
})

test("同码不同时间 / 同码不同状态：都保留", async () => {
  const code = "KR-TEST-CODE-9F3A7C21"
  const rows = [
    { code, type: "balance", value: 5, status: "used", used_at: "2026-12-12T10:00:00Z" },
    { code, type: "balance", value: 5, status: "used", used_at: "2026-12-12T11:00:00Z" },
    { code, type: "balance", value: 5, status: "expired", used_at: "2026-12-12T10:00:00Z" },
  ]
  const out = await historyTools(rows).redeem_history.execute({}, {})
  assert.equal(out.success, true)
  assert.equal(out.count, 3)
})

test("字段别名（usedAt/redeemCode/state）与主名取同一 pick 优先级：跨别名重复仍收敛", async () => {
  const rows = [
    { code: "KR-TEST-CODE-9F3A7C21", type: "balance", value: 5, status: "used", used_at: "2026-12-12T10:00:00Z" },
    { redeemCode: "KR-TEST-CODE-9F3A7C21", type: "balance", value: 5, state: "used", usedAt: "2026-12-12T10:00:00Z" },
  ]
  const out = await historyTools(rows).redeem_history.execute({}, {})
  assert.equal(out.success, true)
  assert.equal(out.count, 1)
})

test("缺码记录没有可靠身份：同时间状态但不同值的两条均保留", async () => {
  const rows = [
    { type: "balance", value: 5, status: "used", used_at: "2026-12-13T00:00:00Z" },
    { type: "balance", value: 7, status: "used", used_at: "2026-12-13T00:00:00Z" },
  ]
  const out = await historyTools(rows).redeem_history.execute({}, {})
  assert.equal(out.success, true)
  assert.equal(out.count, 2)
  assert.deepEqual(out.items.map((i) => i.value), [5, 7])
})

test("含 NUL 的上游字段仍有无碰撞的结构化去重身份", async () => {
  const rows = [
    { code: "AB12CD34", type: "balance", value: 5, status: "x\u0000y", used_at: "t" },
    { code: "AB12CD34", type: "balance", value: 7, status: "y", used_at: "t\u0000x" },
  ]
  const out = await historyTools(rows).redeem_history.execute({}, {})
  assert.equal(out.success, true)
  assert.equal(out.count, 2)
})

test("修复后输出仍全脱敏：原始码绝不出现在返回值里", async () => {
  const raws = ["AB12CD34", "EF56GH78", "KR-XX-AAAA-9F3A", "KR-XX-BBBB-9F3A"]
  const rows = raws.map((code, i) => ({
    code, type: "balance", value: i, status: "used", used_at: "2026-12-13T00:00:00Z",
    notes: `redeemed ${code} ok`,
  }))
  const out = await historyTools(rows).redeem_history.execute({}, {})
  assert.equal(out.success, true)
  assert.equal(out.count, 4)
  const serialized = JSON.stringify(out)
  for (const raw of raws) assert.ok(!serialized.includes(raw), `原始码泄漏: ${raw}`)
  for (const [i, item] of out.items.entries()) assert.equal(item.code_masked, maskCode(raws[i]))
  assert.deepEqual(JSON.parse(serialized), out)
})

test("注入路径并发刷新：一个调用方取消不毒化另一个", async () => {
  let refreshCount = 0
  let release
  const gate = new Promise(r => { release = r })
  const baseStore = store()
  const panelFor = (token) => ({
    ...baseStore,
    keyruo: { ...baseStore.keyruo, metadata: { ...baseStore.keyruo.metadata, panelToken: token, panelRefresh: `refresh-${token}` } },
  })
  const fetchImpl = async (url, init) => {
    if (String(url).includes("/auth/refresh")) {
      refreshCount++
      const body = JSON.parse(init.body)
      await gate
      return new Response(JSON.stringify({ code: 0, data: { access_token: `new-${body.refresh_token}`, refresh_token: `next-${body.refresh_token}`, expires_in: 3600 } }), {
        status: 200, headers: { "content-type": "application/json" },
      })
    }
    if (String(url).includes("/history")) {
      const auth = String(init?.headers?.authorization ?? "")
      if (!auth.includes("new-")) return new Response(JSON.stringify({ code: "INVALID_TOKEN", message: "expired" }), { status: 401, headers: { "content-type": "application/json" } })
      return new Response(JSON.stringify({ code: 0, data: { items: [] } }), { status: 200, headers: { "content-type": "application/json" } })
    }
    throw new Error(`unexpected URL ${url}`)
  }
  const tools = createKeyRuoTools({ timeoutMs: 1000, deadlineMs: 5000, fetchImpl, readStore: () => panelFor("expired"), writeStore: () => true })
  const a = new AbortController()
  const pa = tools.redeem_history.execute({}, { abort: a.signal })
  const pb = tools.redeem_history.execute({}, {})
  await new Promise(r => setImmediate(r))
  a.abort()
  release()
  const [ra, rb] = await Promise.all([pa, pb])
  assert.equal(refreshCount, 1)
  assert.equal(ra.cancelled, true)
  assert.equal(rb.success, true)
  assert.equal(rb.code, undefined)
  assert.ok(!JSON.stringify(rb).includes("refresh-expired"))
})