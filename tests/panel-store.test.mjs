import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, writeFileSync, readdirSync, rmSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createKeyRuoTools } from "../src/tools.mjs"

const response = (data) => new Response(JSON.stringify({ code: 0, data }))
const record = (token = "old", refresh = "initial") => ({ type: "api", metadata: { panelToken: token, panelRefresh: refresh } })
const setup = () => {
  const dir = mkdtempSync(join(tmpdir(), "keyruo-sidecar-"))
  const host = join(dir, "plugin-auth.json")
  const raw = JSON.stringify({ keyruo: record(), "keyruo#second": record("second", "second-rt") }, null, 3) + "\n"
  writeFileSync(host, raw)
  return { dir, host, raw, side: join(dir, "keyruo-panel-sessions.json") }
}

test("sidecar：跨实例锁只刷新一次、宿主字节不变、新实例采纳、重登代际隔离", async () => {
  const f = setup()
  try {
    let refreshCalls = 0
    const seen = []
    const fetchImpl = async (url, init) => {
      seen.push(init.headers.authorization)
      if (String(url).endsWith("/refresh")) {
        refreshCalls++
        await new Promise((r) => setTimeout(r, 70))
        return response({ access_token: "new", refresh_token: "rotated", expires_in: 3600 })
      }
      if (init.headers.authorization === "Bearer old") return new Response(JSON.stringify({ code: "TOKEN_EXPIRED" }), { status: 401 })
      return response({ items: [] })
    }
    const options = { storeDir: f.dir, fetchImpl }
    const results = await Promise.all([createKeyRuoTools(options), createKeyRuoTools(options)].map((t) => t.redeem_history.execute({})))
    assert.ok(results.every((x) => x.success))
    assert.equal(refreshCalls, 1)
    assert.equal(readFileSync(f.host, "utf8"), f.raw)
    seen.length = 0
    assert.equal((await createKeyRuoTools(options).redeem_history.execute({})).success, true)
    assert.deepEqual(seen, ["Bearer new"])
    const host = JSON.parse(f.raw)
    host.keyruo = record("relogin", "fresh-login-rt")
    writeFileSync(f.host, JSON.stringify(host))
    seen.length = 0
    assert.equal((await createKeyRuoTools(options).redeem_history.execute({})).success, true)
    assert.deepEqual(seen, ["Bearer relogin"])
  } finally { rmSync(f.dir, { recursive: true, force: true }) }
})

test("sidecar：多账号并发合并、旧版本备份、损坏不覆盖且明报", async () => {
  const f = setup()
  try {
    const fetchImpl = async (url, init) => {
      if (String(url).endsWith("/refresh")) {
        const rt = JSON.parse(init.body).refresh_token
        return response({ access_token: "new-" + rt, refresh_token: "next-" + rt })
      }
      if (!init.headers.authorization.startsWith("Bearer new-")) return new Response(JSON.stringify({ code: "TOKEN_EXPIRED" }), { status: 401 })
      return response({ items: [] })
    }
    const options = { storeDir: f.dir, fetchImpl }
    const results = await Promise.all(["keyruo", "keyruo#second"].map((account) => createKeyRuoTools(options).redeem_history.execute({ account })))
    assert.ok(results.every((r) => r.success))
    const data = JSON.parse(readFileSync(f.side, "utf8"))
    assert.equal(Object.keys(data.accounts).length, 2)
    assert.equal(readdirSync(f.dir).filter((n) => n.startsWith("keyruo-panel-sessions.json.bak-")).length, 1)
    assert.equal(readFileSync(f.host, "utf8"), f.raw)
    writeFileSync(f.side, "broken")
    const out = await createKeyRuoTools(options).redeem_history.execute({})
    assert.equal(out.code, "PANEL_SESSION_STORE_CORRUPT")
    assert.equal(readFileSync(f.side, "utf8"), "broken")
  } finally { rmSync(f.dir, { recursive: true, force: true }) }
})

test("sidecar：备份失败停止覆盖并返回 degraded", async () => {
  const f = setup()
  try {
    const fetchImpl = async (url, init) => {
      if (String(url).endsWith("/refresh")) return response({ access_token: "new", refresh_token: "rotated" })
      if (init.headers.authorization !== "Bearer new") return new Response(JSON.stringify({ code: "TOKEN_EXPIRED" }), { status: 401 })
      return response({ items: [] })
    }
    await createKeyRuoTools({ storeDir: f.dir, fetchImpl }).redeem_history.execute({})
    const original = readFileSync(f.side, "utf8")
    const host = JSON.parse(f.raw)
    host.keyruo = record("relogin", "relogin-rt")
    writeFileSync(f.host, JSON.stringify(host))
    // 可读但禁止创建备份（仅故障注入 fs.copyFileSync，不改生产持久化协议）。
    const fs = await import("node:fs")
    const originalCopy = fs.default.copyFileSync
    const { syncBuiltinESMExports } = await import("node:module")
    fs.default.copyFileSync = () => { throw new Error("backup denied") }
    syncBuiltinESMExports()
    let out
    try { out = await createKeyRuoTools({ storeDir: f.dir, fetchImpl }).redeem_history.execute({}) }
    finally { fs.default.copyFileSync = originalCopy; syncBuiltinESMExports() }
    assert.equal(out.success, true)
    assert.equal(out.degraded, true)
    assert.match(out.errors.join(" "), /SESSION_PERSIST_FAILED/)
    assert.equal(readFileSync(f.side, "utf8"), original)
  } finally { rmSync(f.dir, { recursive: true, force: true }) }
})

test("sidecar：锁等待预算耗尽且不刷新", async () => {
  const f = setup()
  try {
    mkdirSync(f.side + ".lock")
    let calls = 0
    const tools = createKeyRuoTools({ storeDir: f.dir, deadlineMs: 2_100, fetchImpl: async (url) => {
      if (String(url).endsWith("/refresh")) calls++
      return new Response(JSON.stringify({ code: "TOKEN_EXPIRED" }), { status: 401 })
    } })
    const out = await tools.redeem_history.execute({})
    assert.equal(out.code, "PANEL_SESSION_LOCK_TIMEOUT")
    assert.equal(out.timed_out, true)
    assert.equal(calls, 0)
  } finally { rmSync(f.dir, { recursive: true, force: true }) }
})

test("sidecar：锁等待响应取消且不刷新", async () => {
  const f = setup()
  try {
    mkdirSync(f.side + ".lock")
    let calls = 0
    const controller = new AbortController()
    const tools = createKeyRuoTools({ storeDir: f.dir, fetchImpl: async (url) => {
      if (String(url).endsWith("/refresh")) calls++
      return new Response(JSON.stringify({ code: "TOKEN_EXPIRED" }), { status: 401 })
    } })
    const timer = setTimeout(() => controller.abort(), 40)
    const out = await tools.redeem_history.execute({}, { abort: controller.signal })
    clearTimeout(timer)
    assert.equal(out.cancelled, true)
    assert.equal(calls, 0)
  } finally { rmSync(f.dir, { recursive: true, force: true }) }
})
