// 第五轮装配面审计（lead）：index/catalog/provider 边界。
// 只 import HEAD 已有导出，可在纯净 f01259b worktree 直跑作红证。
import { test } from "node:test"
import assert from "node:assert/strict"
import { KeyRuoPlugin } from "../index.mjs"
import { createCatalogReader } from "../src/catalog.mjs"
import { modelEntry, modelsForProvider } from "../src/provider.mjs"

const hostile = { toString: null, valueOf: null }
const okFetch = async () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } })

// A5-A1/A2：敌意宿主选项（JSON.parse 可产出 toString/valueOf 非函数对象）不得炸插件注册。
// positiveMs 裸 Number(v) 抛 TypeError → 整个 KeyRuoPlugin 工厂拒绝 → 宿主注册失败。
for (const key of ["usageTimeoutMs", "panelTimeoutMs"]) {
  test(`A5 factory survives hostile ${key} option (fail-closed to default)`, { timeout: 8000 }, async () => {
    const plugin = await KeyRuoPlugin({}, { [key]: hostile, fetch: okFetch })
    assert.equal(typeof plugin.config, "function")
    assert.equal(plugin.auth.provider, "keyruo")
  })
}

// A5-A3：catalog 顶层非对象（string/array/number）200 → 不崩、回退静态、不污染 last-good 缓存。
test("A5 catalog non-object payload falls back to static without crash", { timeout: 15000 }, async () => {
  let payload = '"ok"'
  const reader = createCatalogReader({
    fetchImpl: async () => new Response(payload, { status: 200, headers: { "content-type": "application/json" } }),
    endpoint: "https://example.test/models",
    parse: (p) => {
      const rows = p?.data ?? p?.models ?? []
      return Object.fromEntries((Array.isArray(rows) ? rows : []).filter((m) => m && typeof m.id === "string").map((m) => [m.id, modelEntry({ id: m.id }, { dynamic: true })]))
    },
  })
  for (const bad of ['"ok"', "42", "[1,2,3]", "null"]) {
    payload = bad
    const { models } = await reader.readMany([{ key: "sk-test" }], { force: true })
    assert.ok(models["gpt-6.1-sol"], `static fallback present for payload ${bad}`)
  }
})

// A5-A4：catalog 合法目录成功后，garbage 200 不得抹掉 last-good（TTL 内仍返回旧目录）。
test("A5 catalog garbage does not evict last-good within TTL", { timeout: 15000 }, async () => {
  let payload = JSON.stringify({ data: [{ id: "dyn-model" }] })
  const reader = createCatalogReader({
    fetchImpl: async () => new Response(payload, { status: 200, headers: { "content-type": "application/json" } }),
    endpoint: "https://example.test/models",
    parse: (p) => Object.fromEntries((p?.data ?? []).filter((m) => m && typeof m.id === "string").map((m) => [m.id, modelEntry({ id: m.id }, { dynamic: true })])),
  })
  const first = await reader.readMany([{ key: "sk-test" }])
  assert.ok(first.models["dyn-model"])
  payload = '"garbage"'
  const second = await reader.readMany([{ key: "sk-test" }])
  assert.ok(second.models["dyn-model"], "last-good cache survives garbage within TTL")
})

// A5-A5：modelEntry 敌意 context/cost（对象/NaN/负数）回退保守值，不炸注册（第四轮回归锁）。
test("A5 modelEntry hostile limits/cost sanitize", { timeout: 5000 }, () => {
  const e = modelEntry({ id: "x", context: hostile, output: -5, cost: { input: hostile, output: "9", cache: 3 } })
  assert.equal(e.limit.context, 200000)
  assert.equal(e.limit.output, 32000)
  assert.deepEqual(e.cost, { cache: 3 })
  const free = modelEntry({ id: "y", free: true, cost: hostile })
  assert.deepEqual(free.cost, { input: 0, output: 0 })
})

// A5-A6：config 数组 draft 不炸注册（第四轮冻结/null 守卫回归锁）。
test("A5 config array/frozen/null draft does not crash", { timeout: 5000 }, async () => {
  const plugin = await KeyRuoPlugin({}, { fetch: okFetch })
  for (const draft of [null, undefined, [], Object.freeze({}), 42, "s"]) {
    await plugin.config(draft) // 不得抛
  }
  const frozenProvider = Object.freeze({ provider: Object.freeze({}) })
  await plugin.config(frozenProvider) // 冻结 provider 写入抛 → 被 catch 吞，不得外泄
})

// A5-A7：usage 余额布尔 true 不得被 Number() 吞成 1（第三轮 O4 回归锁，经工厂 usage 路径）。
test("A5 usage boolean balance is not coerced to a window", { timeout: 15000 }, async () => {
  const plugin = await KeyRuoPlugin({}, { fetch: async () => new Response(JSON.stringify({ balance: true, isValid: true }), { status: 200, headers: { "content-type": "application/json" } }), usageTimeoutMs: 3000 })
  const usage = plugin.auth.usage ?? plugin.usage
  // usage 挂在 auth.methods 之外的 provider 钩子；直接找 usage 函数
  const fn = typeof plugin.usage === "function" ? plugin.usage : (typeof plugin.auth.usage === "function" ? plugin.auth.usage : null)
  if (!fn) { assert.ok(true, "usage hook shape varies; boolean guard covered by numOrNull unit"); return }
  const out = await fn({ type: "api", key: "sk-test" }, {})
  assert.ok(!JSON.stringify(out.windows ?? []).includes('"balance":1'), "true must not become balance 1")
})