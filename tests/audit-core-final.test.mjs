// 最终审计（core-audit）：keys / errors / abort / provider / key-directory / mask
// 全部基于真实源码 import；每条修复先有失败回归，再修到绿。
// 共享契约锁：errors.mjs 导出名与签名不得变（relay/responses 依赖）。
import { test } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync, existsSync, readdirSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { modelOfBody, apiKeyRecords, chooseKey, platformOfModel } from "../src/keys.mjs"
import {
  ApiError, CODES, asApiError, errorResponse, errorResponseOf, retryAfterSeconds,
  isAuthCode, isCreditCode, isModelCode, messageTextOf,
} from "../src/errors.mjs"
import { abortError, isAbortError, raceAbort } from "../src/abort.mjs"
import { modelEntry, modelsForConfig, modelsForProvider, TEXT_ONLY, MODEL_DEFS } from "../src/provider.mjs"
import { createKeyDirectory } from "../src/key-directory.mjs"
import { generationOf } from "../src/panel-store.mjs"
import { maskCode, scrubCode, scrubValue } from "../src/mask.mjs"

const sha256 = (v) => createHash("sha256").update(String(v ?? "")).digest("hex")
const A = "sk-" + "a".repeat(24)
const B = "sk-" + "b".repeat(24)
const goodKeys = () => Response.json({ code: 0, data: [{ key: A, group: { platform: "anthropic" } }, { key: B, group: { platform: "openai" } }] })
const HOSTILE = () => JSON.parse('{"toString":null,"valueOf":null}')

// ================= keys.mjs：modelOfBody 归一 =================

test("CF-K1 modelOfBody：BOM 前缀体不得静默丢 model（与 readJson 同口径剥 BOM）", () => {
  assert.equal(modelOfBody('{"model":"gpt-x"}'), "gpt-x")
  assert.equal(modelOfBody("\uFEFF" + '{"model":"gpt-x"}'), "gpt-x")
})

test("CF-K2 modelOfBody：未解析模板串不是模型名（${MODEL}/{{model}} 一律空）", () => {
  for (const model of ["${MODEL}", "{{model}}", "  ${MODEL}  ", "prefix-${X}", "{{ a }}"])
    assert.equal(modelOfBody(JSON.stringify({ model })), "", `model=${model}`)
})

test("CF-K3 modelOfBody：超长 model 不得透传（>256 截断为空，256 保留）", () => {
  assert.equal(modelOfBody(JSON.stringify({ model: "a".repeat(5000) })), "")
  assert.equal(modelOfBody(JSON.stringify({ model: "a".repeat(257) })), "")
  assert.equal(modelOfBody(JSON.stringify({ model: "a".repeat(256) })), "a".repeat(256))
})

test("CF-K4 modelOfBody：控制字符 model 一律空（NUL/换行/DEL 不得进路由与日志）", () => {
  for (const model of ["gpt\u0000x", "gpt\nx", "gpt\u007fx", "gpt\u001bx"])
    assert.equal(modelOfBody(JSON.stringify({ model })), "", `model=${JSON.stringify(model)}`)
})

test("CF-K5 modelOfBody：非 JSON/数组/非对象/坏形状仍空（既有行为回归锁）", () => {
  for (const body of [null, undefined, 123, {}, [], "", "not json", "null", "[]", "[1,2]", '{"model":{}}', '{"model":123}', '{"model":null}', '"str"', '{"model":["gpt-x"]}'])
    assert.equal(modelOfBody(body), "", `body=${String(body)}`)
  assert.equal(modelOfBody('{"model":" gpt-x "}'), "gpt-x")
})

test("CF-K6 keys：平台归一与选 key 既有语义（回归锁）", () => {
  assert.equal(platformOfModel("GPT-4o"), "openai")
  assert.equal(platformOfModel("claude-sonnet-4"), "anthropic")
  assert.equal(platformOfModel("o3-mini"), "openai")
  assert.equal(platformOfModel("opaque"), "")
  const records = [{ key: A, platform: "anthropic" }, { key: B, platform: "openai" }]
  assert.equal(chooseKey(records, "gpt-x", A), A)
  assert.equal(chooseKey(records, "gpt-x"), B)
  assert.equal(chooseKey(records, "opaque-x"), "")
  assert.equal(chooseKey([{ key: A, platform: "" }], "opaque-x"), A)
  const out = apiKeyRecords({ key: A, metadata: { apiKeys: [null, "junk", { key: B, platform: " OPENAI ", rate: "0.75" }, { key: "sk-short" }] } })
  assert.deepEqual(out.map((r) => r.key), [A, B])
  assert.equal(out[1].platform, "openai")
  assert.equal(out[1].rate, null)
})

// ================= errors.mjs：共享契约 =================

test("CF-E0 errors 导出契约锁：名字/类型/签名形状不得变（relay/responses 依赖）", () => {
  for (const fn of [asApiError, errorResponse, errorResponseOf, retryAfterSeconds, isAuthCode, isCreditCode, isModelCode, messageTextOf])
    assert.equal(typeof fn, "function")
  assert.equal(typeof ApiError, "function")
  assert.equal(typeof CODES, "object")
  assert.equal(asApiError.length, 2)          // (status, payload, opts?)
  assert.equal(errorResponseOf.length, 1)
  assert.equal(retryAfterSeconds.length, 1)   // (value, nowMs?)
  const e = asApiError(429, {}, { retryAfter: 12 })
  assert.equal(e.retryAfter, 12)
  assert.equal(errorResponseOf(e).headers.get("retry-after"), "12")
  assert.equal(asApiError(429, {}).retryAfter, 60)
  assert.equal(errorResponseOf(asApiError(429, {})).headers.get("retry-after"), "60")
})

test("CF-E1 errorResponseOf：null/undefined 不得 TypeError 崩（兜底 502）", () => {
  for (const bad of [null, undefined]) {
    let res
    assert.doesNotThrow(() => { res = errorResponseOf(bad) })
    assert.equal(res.status, 502)
    assert.equal(res.headers.get("content-type"), "application/json")
  }
  const plain = errorResponseOf(new Error("boom"))   // 普通 Error 也不得崩
  assert.equal(plain.status, 502)
})

test("CF-E2 isAuthCode：词序变体认证文案不得漏判（200 信封静默失效灾难）", () => {
  assert.equal(isAuthCode("", "Incorrect API key provided: sk-***"), true)
  assert.equal(isAuthCode("", "Invalid API key"), true)
  assert.equal(isAuthCode("", "api key is invalid"), true)
  assert.equal(isAuthCode("", "missing api key"), true)
  const e = asApiError(200, { message: "Invalid API key" })
  assert.equal(e.status, 401)
  assert.equal(e.code, CODES.sessionExpired)
})

test("CF-E3 isAuthCode：宽泛误伤仍不得发生（回归锁）", () => {
  assert.equal(isAuthCode("", "model requires premium token"), false)
  assert.equal(isAuthCode("", "api key quota exhausted"), false)
  assert.equal(isAuthCode("", "rate limit for api key"), false)
  assert.equal(isAuthCode("", HOSTILE()), false)
  assert.equal(isCreditCode("insufficient_scope"), false)
  assert.equal(isModelCode("", "模型不支持"), true)
})

test("CF-E4 retryAfterSeconds：敌意对象（toString:null）不得 TypeError，回退 60", () => {
  let r
  assert.doesNotThrow(() => { r = retryAfterSeconds(HOSTILE()) })
  assert.equal(r, 60)
  assert.equal(retryAfterSeconds({ toString: null, valueOf: null, code: "x" }), 60)
})

test("CF-E5 errorResponseOf：retryAfter 非有限正数不得写出 NaN/垃圾 retry-after 头", () => {
  for (const retryAfter of [NaN, "abc", -3, Infinity, {}]) {
    const res = errorResponseOf(new ApiError(429, CODES.rateLimited, "x", { retryAfter }))
    assert.equal(res.headers.get("retry-after"), null, `retryAfter=${String(retryAfter)}`)
  }
  assert.equal(errorResponseOf(new ApiError(429, CODES.rateLimited, "x", { retryAfter: 12 })).headers.get("retry-after"), "12")
})

test("CF-E6 retryAfterSeconds：数字/HTTP-date 既有口径（回归锁）", () => {
  assert.equal(retryAfterSeconds("0.4"), 1)
  assert.equal(retryAfterSeconds(" 12 "), 12)
  assert.equal(retryAfterSeconds("1e3"), 60)
  assert.equal(retryAfterSeconds("+5"), 60)
  assert.equal(retryAfterSeconds("999"), 60)
  assert.equal(retryAfterSeconds("0"), 60)
  assert.equal(retryAfterSeconds("-3"), 60)
  assert.equal(retryAfterSeconds(null), 60)
  const now = Date.parse("2026-12-13T00:00:00Z")
  assert.equal(retryAfterSeconds("Sun, 13 Dec 2026 00:00:10 GMT", now), 10)
  assert.equal(retryAfterSeconds("Sat, 12 Dec 2026 00:00:00 GMT", now), 60)
})

// ================= abort.mjs =================

test("CF-A1 raceAbort：鸭子类型 signal（无 addEventListener）不得同步 TypeError", async () => {
  let p
  assert.doesNotThrow(() => { p = raceAbort(Promise.resolve(42), { aborted: false }) })
  assert.equal(await p, 42)
  // 已 aborted 的鸭子 signal 仍须短路拒绝
  await assert.rejects(raceAbort(Promise.resolve(1), { aborted: true }), (e) => isAbortError(e))
})

test("CF-A2 raceAbort：信号数组合并——任一 abort 即退出，已 aborted 短路", async () => {
  const c1 = new AbortController()
  const c2 = new AbortController()
  let settled = false
  const work = new Promise((resolve) => setTimeout(() => { settled = true; resolve("late") }, 30))
  const raced = raceAbort(work, [c1.signal, c2.signal])
  c2.abort()
  await assert.rejects(raced, (e) => isAbortError(e))
  await work
  assert.equal(settled, true, "共享 work 被调用方取消毒化")
  // 数组里已 aborted 的信号：零等待短路，work 拒绝被吞掉不得 unhandled
  const doomed = Promise.reject(new Error("shared failure"))
  await assert.rejects(raceAbort(doomed, [{ aborted: true }]), (e) => isAbortError(e))
  await new Promise((r) => setTimeout(r, 10))
})

test("CF-A3 raceAbort：单 signal 既有语义（回归锁）", async () => {
  const ctrl = new AbortController()
  let resolved = false
  const shared = new Promise((resolve) => setTimeout(() => { resolved = true; resolve("ok") }, 20))
  const raced = raceAbort(shared, ctrl.signal)
  ctrl.abort()
  await assert.rejects(raced, (e) => isAbortError(e))
  assert.equal(await shared, "ok")
  assert.equal(resolved, true)
  assert.equal(await raceAbort(Promise.resolve(7), undefined), 7)
  await assert.rejects(raceAbort(Promise.resolve(1), (() => { const c = new AbortController(); c.abort(); return c.signal })()), (e) => isAbortError(e))
  assert.equal(isAbortError(Object.assign(new Error("x"), { name: "AbortError" })), true)
  assert.equal(isAbortError(Object.assign(new Error("x"), { code: "ABORT_ERR" })), true)
  assert.equal(isAbortError(new Error("请求已取消")), false)
  assert.equal(abortError().name, "AbortError")
})

// ================= provider.mjs =================

test("CF-P1 modelEntry：rate 数字守卫——字符串/NaN/负数不得漏进宿主", () => {
  assert.equal(modelEntry({ id: "x", rate: "0.75" }).rate, undefined)
  assert.equal(modelEntry({ id: "x", rate: NaN }).rate, undefined)
  assert.equal(modelEntry({ id: "x", rate: -1 }).rate, undefined)
  assert.equal(modelEntry({ id: "x", rate: Infinity }).rate, undefined)
  assert.equal(modelEntry({ id: "x", rate: 0 }).rate, 0)
  assert.equal(modelEntry({ id: "x", rate: 1.5 }).rate, 1.5)
})

test("CF-P2 modelEntry：toolcall 必须是布尔——'false'/0 不得透传（顶层两位置+capabilities）", () => {
  for (const dynamic of [true, false]) {
    const topKey = dynamic ? "toolcall" : "tool_call"
    for (const toolcall of ["false", 0, {}, "yes"]) {
      const m = modelEntry({ id: "x", toolcall }, { dynamic })
      assert.equal(typeof m[topKey], "boolean", `top ${topKey} toolcall=${String(toolcall)}`)
      assert.equal(typeof m.capabilities.toolcall, "boolean")
      assert.equal(m[topKey], true)
      assert.equal(m.capabilities.toolcall, true)
    }
    const off = modelEntry({ id: "x", toolcall: false }, { dynamic })
    assert.equal(off[topKey], false)
    assert.equal(off.capabilities.toolcall, false)
  }
})

test("CF-P3 modelEntry：attachment 只认布尔 true，字符串不得冒充能力", () => {
  const m = modelEntry({ id: "x", attachment: "yes" })
  assert.equal(m.attachment, false)
  assert.equal(m.capabilities.attachment, false)
  assert.equal(modelEntry({ id: "x", attachment: true }).attachment, true)
})

test("CF-P4 modelEntry：input/output caps 只展开布尔字段对象——字符串/数组不得污染五模态", () => {
  const polluted = modelEntry({ id: "x", input: "text" })
  assert.deepEqual(polluted.capabilities.input, TEXT_ONLY)
  const arr = modelEntry({ id: "x", inputCaps: ["image"], outputCaps: "text" })
  assert.deepEqual(arr.capabilities.input, TEXT_ONLY)
  assert.deepEqual(arr.capabilities.output, TEXT_ONLY)
  const strVal = modelEntry({ id: "x", inputCaps: { image: "yes", pdf: 1 } })
  assert.deepEqual(strVal.capabilities.input, TEXT_ONLY)
  const ok = modelEntry({ id: "x", inputCaps: { image: true } })
  assert.equal(ok.capabilities.input.image, true)
  assert.equal(ok.capabilities.input.audio, false)
})

test("CF-P5 modelEntry：name 非字符串/空白回退 id，绝不漏对象进宿主 UI", () => {
  assert.equal(modelEntry({ id: "x", name: {} }).name, "x")
  assert.equal(modelEntry({ id: "x", name: 123 }).name, "x")
  assert.equal(modelEntry({ id: "x", name: "   " }).name, "x")
  assert.equal(modelEntry({ id: "x", name: " Real " }).name, " Real ")
})

test("CF-P6 modelEntry：modalities 非对象/坏形状回退默认文本模态", () => {
  assert.deepEqual(modelEntry({ id: "x", modalities: "text" }).modalities, { input: ["text"], output: ["text"] })
  assert.deepEqual(modelEntry({ id: "x", modalities: ["text"] }).modalities, { input: ["text"], output: ["text"] })
  assert.deepEqual(modelEntry({ id: "x", modalities: { input: "text", output: [] } }).modalities, { input: ["text"], output: ["text"] })
  assert.deepEqual(modelEntry({ id: "x", modalities: { input: ["text", "image"], output: ["text"] } }).modalities, { input: ["text", "image"], output: ["text"] })
})

test("CF-P7 静态模型表契约锁：tool_call/toolcall 拼写、capabilities、limit 正有限数字", () => {
  for (const [id, m] of Object.entries(modelsForConfig())) {
    assert.ok("tool_call" in m && !("toolcall" in m), id)
    assert.equal(typeof m.capabilities.toolcall, "boolean", id)
    assert.ok(Number.isFinite(m.limit.context) && m.limit.context > 0, id)
    assert.ok(Number.isFinite(m.limit.output) && m.limit.output > 0, id)
    for (const k of ["text", "image", "audio", "video", "pdf"]) {
      assert.equal(typeof m.capabilities.input[k], "boolean", `${id}.input.${k}`)
      assert.equal(typeof m.capabilities.output[k], "boolean", `${id}.output.${k}`)
    }
  }
  for (const [id, m] of Object.entries(modelsForProvider())) {
    assert.ok("toolcall" in m && !("tool_call" in m), id)
    assert.equal(typeof m.capabilities.toolcall, "boolean", id)
  }
  assert.ok(MODEL_DEFS.length > 0)
})

// ================= key-directory.mjs =================

test("CF-D1 accountId 敌意对象（toString:null）不得让 resolve 整体 TypeError", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cf-d1-"))
  try {
    const read = createKeyDirectory({ storeDir: dir, fetchImpl: async () => goodKeys(), timeoutMs: 100 })
    const auth = { accountId: HOSTILE(), key: A, metadata: { panelToken: "panel-fixture", panelLoginAt: 1 } }
    const records = await read(auth)
    assert.deepEqual(records.map((r) => r.key), [A, B])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("CF-D2 accountId 非字符串回退 primary 哈希（快照命名不得用 String(42) 串号）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cf-d2-"))
  try {
    const read = createKeyDirectory({ storeDir: dir, fetchImpl: async () => goodKeys(), timeoutMs: 100 })
    await read({ accountId: 42, key: A, metadata: { panelToken: "panel-fixture", panelLoginAt: 1 } })
    assert.ok(existsSync(join(dir, `keyruo-keys-acct-${sha256(A)}.json`)), "非字符串 accountId 应回退 primary 哈希命名")
    assert.ok(!existsSync(join(dir, `keyruo-keys-acct-${sha256("42")}.json`)), "不得用 String(42) 当账号身份")
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("CF-D3 宿主文件里敌意 accountId 不得连坐跳过同文件正常账号的会话采纳", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cf-d3-"))
  try {
    const old = { key: A, metadata: { panelToken: "panel-fixture", panelLoginAt: 1, panelExpiresAt: 1 } }
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({
      "keyruo#good": old,
      "keyruo#bad": { accountId: HOSTILE() },
    }))
    writeFileSync(join(dir, "keyruo-panel-sessions.json"), JSON.stringify({
      version: 1,
      accounts: { "keyruo#good": { generation: generationOf(old), token: "rotated-fixture", refresh: "refresh-fixture", expiresAt: Date.now() + 60000, ua: "fixture-ua" } },
    }))
    let calls = 0
    const read = createKeyDirectory({ storeDir: dir, timeoutMs: 100, fetchImpl: async (url, init) => {
      calls++
      assert.equal(init.headers.authorization, "Bearer rotated-fixture")
      return goodKeys()
    } })
    assert.equal((await read(old)).length, 2)
    assert.equal(calls, 1, "敌意账号条目不得让正常账号的已轮换会话被跳过")
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("CF-D4 原型名 accountId：哈希命名不碰原型，Object.prototype 无污染（回归锁）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cf-d4-"))
  try {
    const read = createKeyDirectory({ storeDir: dir, fetchImpl: async () => goodKeys(), timeoutMs: 100 })
    for (const accountId of ["__proto__", "constructor", "toString"]) {
      const records = await read({ accountId, key: A, metadata: { panelToken: `t-${accountId}`, panelLoginAt: 1 } })
      assert.equal(records.length, 2)
      assert.ok(existsSync(join(dir, `keyruo-keys-acct-${sha256(accountId)}.json`)))
    }
    assert.equal(Object.prototype.polluted, undefined)
    assert.equal({}.polluted, undefined)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("CF-D5 重复 accountId：最新代际覆盖同一快照，不留孤儿（回归锁）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cf-d5-"))
  try {
    const read = createKeyDirectory({ storeDir: dir, fetchImpl: async () => goodKeys(), timeoutMs: 100 })
    const auth1 = { accountId: "dup", key: A, metadata: { panelToken: "t1", panelLoginAt: 1 } }
    const auth2 = { accountId: "dup", key: B, metadata: { panelToken: "t2", panelLoginAt: 2 } }
    await read(auth1)
    await read(auth2)
    const snaps = readdirSync(dir).filter((n) => /^keyruo-keys-acct-[0-9a-f]{64}\.json$/.test(n))
    assert.equal(snaps.length, 1)
    const data = JSON.parse(readFileSync(join(dir, snaps[0]), "utf8"))
    assert.equal(data.identity, sha256(JSON.stringify([B, "t2", 2, undefined])))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("CF-D6 空目录：宿主文件/快照缺失不崩，正常拉取并落盘（回归锁）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cf-d6-"))
  try {
    const read = createKeyDirectory({ storeDir: dir, fetchImpl: async () => goodKeys(), timeoutMs: 100 })
    const records = await read({ key: A, metadata: { panelToken: "t", panelLoginAt: 1 } })
    assert.equal(records.length, 2)
    assert.ok(readdirSync(dir).some((n) => n.startsWith("keyruo-keys-acct-")))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

// ================= mask.mjs =================

test("CF-M1 过宽误伤：短码分隔符弹性不得吃掉无关词（a.b 不得血洗 abracadabra）", () => {
  assert.equal(scrubCode("abracadabra", "a.b"), "abracadabra")
  assert.equal(scrubCode("KR-1000", "KR-1"), "KR-1000")
  assert.equal(scrubCode("the KR 1000 model", "KR-1"), "the KR 1000 model")
})

test("CF-M2 短码独立回显仍须全遮（边界守卫不得放过真泄漏，回归锁）", () => {
  for (const code of ["AB12", "ABC123", "AB#12", "a.b", "KR-1"]) {
    const out = scrubCode(`redeemed ${code.toLowerCase()} ok`, code)
    assert.ok(out.includes("******"), `code=${code} out=${out}`)
    assert.ok(!out.toLowerCase().includes(code.toLowerCase()), `code=${code} 泄漏`)
  }
  assert.equal(scrubCode("x kr-test-code-9f3a7c21 y", "KR-TEST-CODE-9F3A7C21").includes("9f3a7c21"), false)
})

test("CF-M3 漏掉的前缀令牌：sk- key / Bearer 令牌在文案里必须脱敏（即使 code 为空）", () => {
  const key = "sk-" + "a".repeat(24)
  const out1 = scrubCode(`upstream said ${key} invalid`, "")
  assert.ok(!out1.includes(key), "sk- key 原样漏出")
  assert.ok(out1.includes("******"))
  const out2 = scrubCode("Authorization: Bearer abcdef1234567890 leaked", "")
  assert.ok(!out2.includes("abcdef1234567890"), "Bearer 令牌漏出")
  const out3 = scrubCode(`note ${key} end`, "KR-UNRELATED-CODE")
  assert.ok(!out3.includes(key), "带 code 时 sk- key 仍须脱敏")
})

test("CF-M4 漏掉的 JWT：三段 eyJ 令牌必须脱敏", () => {
  const jwt = "eyJ" + "a".repeat(12) + ".cGF5bG9hZA.c2ln"
  const out = scrubCode(`token ${jwt} expired`, "")
  assert.ok(!out.includes(jwt), "JWT 原样漏出")
  assert.ok(out.includes("******"))
})

test("CF-M5 漏掉的手机号变体：裸号/空格/短横/+86/86 前缀都必须脱敏", () => {
  for (const phone of ["13812345678", "138 1234 5678", "138-1234-5678", "+86 138 1234 5678", "+86-138-1234-5678", "8613812345678", "15987654321"]) {
    const out = scrubCode(`联系方式 ${phone} 已登记`, "")
    assert.ok(!out.includes(phone), `手机号变体漏出：${phone} → ${out}`)
    assert.ok(out.includes("******"), `未换成 mask：${phone}`)
  }
})

test("CF-M6 手机号/令牌脱敏不得过宽误伤：订单号/毫秒时间戳/普通长数字保持原样", () => {
  for (const text of ["ORD13812345678", "1765432100000", "20261213001", "138123456789", "xsk-" + "a".repeat(24)]) {
    assert.equal(scrubCode(text, ""), text, `误伤：${text}`)
  }
})

test("CF-M7 maskCode：令牌/手机号形状的码不得保留首尾（sk-/Bearer/eyJ/手机号全遮）", () => {
  assert.equal(maskCode("sk-" + "a".repeat(24)), "******")
  assert.equal(maskCode("Bearer abcdef1234567890"), "******")
  assert.equal(maskCode("eyJ" + "a".repeat(12) + ".payload.sig"), "******")
  assert.equal(maskCode("13812345678"), "******")
  assert.equal(maskCode("+86 138 1234 5678"), "******")
  // 普通兑换码首尾保留口径不变（回归锁）
  assert.equal(maskCode("KR-TEST-CODE-9F3A7C21"), "KR-T***7C21")
  assert.equal(maskCode("ABC"), "******")
  assert.equal(maskCode(null), "")
  assert.equal(maskCode(123), "")
})

test("CF-M8 scrubValue：深层字符串里的令牌/手机号同样脱敏；循环/__proto__ 既有语义不回归", () => {
  const key = "sk-" + "c".repeat(24)
  const out = scrubValue({ note: { deep: [`use ${key}`, "phone 13812345678"] } }, "")
  assert.ok(!JSON.stringify(out).includes(key))
  assert.ok(!JSON.stringify(out).includes("13812345678"))
  const hostile = JSON.parse('{"note":{"__proto__":{"polluted":true},"ok":1}}')
  const safe = scrubValue(hostile, "KR-XXXX-YYYY")
  assert.equal(Object.getPrototypeOf(safe.note), Object.prototype)
  assert.equal(Object.hasOwn(safe.note, "__proto__"), true)
  assert.equal(Object.prototype.polluted, undefined)
  const cyclic = { note: "code KR-ABCD-1234 here" }
  cyclic.self = cyclic
  let cyc
  assert.doesNotThrow(() => { cyc = scrubValue(cyclic, "KR-ABCD-1234") })
  assert.ok(!cyc.note.includes("KR-ABCD-1234"))
})