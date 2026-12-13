// 第三轮审计：tools 层回归（历史条数契约 / 刷新失败诊断）。
import { test } from "node:test"
import assert from "node:assert/strict"
import { createKeyRuoTools } from "../src/tools.mjs"

for (const k of ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "DUCKAI_PROXY"]) process.env[k] = ""

const RT = "rt-" + "z".repeat(24)
const storeWith = () => ({
  keyruo: {
    type: "api", key: "sk-" + "a".repeat(32),
    metadata: { panelToken: "old-token", panelRefresh: RT, panelExpiresAt: Date.now() + 3600_000, panelUa: "ua" },
  },
})
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } })

test("redeem_history：上游无视 page_size 超发时仍只回 limit 条（去重后截断）", async () => {
  const rows = Array.from({ length: 30 }, (_, i) => ({ code: "CODE-" + String(i).padStart(4, "0") + "-END", used_at: "2026-12-13T00:00:00Z", status: "used" }))
  const tools = createKeyRuoTools({
    readStore: storeWith,
    writeStore: async () => true,
    fetchImpl: async (url) => {
      if (String(url).includes("/history")) return json({ code: 0, data: { items: rows } })
      return json({ code: 0, data: {} })
    },
  })
  const out = await tools.redeem_history.execute({ limit: 5 }, {})
  assert.equal(out.success, true)
  assert.ok(out.items.length <= 5, `超发未被截断：${out.items.length}`)
  assert.equal(out.count, out.items.length)
  assert.equal(out.limit, 5)
})

test("redeem_history：重复行收敛后不足 limit 时全数保留", async () => {
  const row = { code: "SHORT", used_at: "t", status: "used" }
  const tools = createKeyRuoTools({
    readStore: storeWith,
    writeStore: async () => true,
    fetchImpl: async () => json({ code: 0, data: { items: [row, row, { ...row, code: "OTHER" }] } }),
  })
  const out = await tools.redeem_history.execute({ limit: 10 }, {})
  assert.equal(out.success, true)
  assert.equal(out.items.length, 2)
})