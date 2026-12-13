// Fourth full audit — panel transport + UI + panel envelope. Direct imports of real source.
// Red-proof on HEAD 97bcf90: every test here imports only pre-existing exports, so it runs
// against the old tree without link failures. Crash vectors run in child processes so an
// unhandled rejection kills the child (like the real host), never the test runner.
import test from "node:test"
import assert from "node:assert/strict"
import net from "node:net"
import { spawn } from "node:child_process"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, readdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createHash } from "node:crypto"
import { Script } from "node:vm"
import { setTimeout as delay } from "node:timers/promises"
import { startRedeemUI } from "../src/redeem-ui.mjs"
import { failureOf, classifyPanelError, loginWithPassword, expiresAtOf } from "../src/panel.mjs"

// Offline immunity: archive + clear the four proxy families (AA1). Loopback only, zero real upstream.
for (const k of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "DUCKAI_PROXY", "http_proxy", "https_proxy", "all_proxy", "duckai_proxy"]) delete process.env[k]
process.env.NO_PROXY = "127.0.0.1,localhost"
process.env.no_proxy = "127.0.0.1,localhost"

const ID = k => createHash("sha256").update(k).digest("hex").slice(0, 16)
const UI_URL = new URL("../src/redeem-ui.mjs", import.meta.url).href
const store = {
  "keyruo#a": { key: "synthetic-key", metadata: { email: "a@example.test", panelToken: "synthetic-token" } },
  "keyruo#b": { key: "other-key" },
}
const okTools = { redeem_code: { execute: async () => ({ success: true }) }, redeem_history: { execute: async () => ({ success: true, items: [] }) } }
const tokOf = html => /const TOKEN="([0-9a-f]+)"/.exec(html)[1]

function journalDir(t) {
  const directory = mkdtempSync(join(tmpdir(), "audit4-panel-ui-"))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

async function fixture(t, execute = async ({ account }) => ({ success: true, account, balance_after: 12 }), extras = {}) {
  const seen = []
  const { tools: toolsOverride, ...rest } = extras
  const svc = await startRedeemUI({
    port: 0, readStore: () => store, ...rest,
    tools: toolsOverride ?? {
      redeem_code: { execute: async (args, ctx) => { seen.push(args); return execute(args, ctx) } },
      redeem_history: { execute: async ({ account }) => ({ success: true, account, items: [] }) },
    },
  })
  t.after(() => svc.close())
  const base = `http://127.0.0.1:${svc.port}`
  const html = await fetch(base, { signal: AbortSignal.timeout(3000) }).then(r => r.text())
  const token = tokOf(html)
  const api = (path, body, extra = {}) => fetch(`${base}/api/${path}`, {
    method: body ? "POST" : "GET",
    headers: { origin: "null", "x-keyruo-ui-token": token, ...(body ? { "content-type": "application/json" } : {}), ...extra },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(4000),
  })
  return { svc, base, html, token, api, seen }
}

async function runPage(html, fetchImpl, base = "http://localhost:3499/") {
  const elements = Object.fromEntries(["account", "code", "redeem", "lookup", "reload", "status", "history", "hint", "checkin"].map(id => [id, { value: "", disabled: false, textContent: "", replaceChildren() {}, append() {}, addEventListener() {} }]))
  let reloads = 0
  const script = new Script(/<script>([\s\S]*?)<\/script>/.exec(html)[1])
  await script.runInNewContext({
    document: { getElementById: id => elements[id], createElement: () => ({}), body: { getBoundingClientRect: () => ({ height: 240 }) }, documentElement: { scrollHeight: 400 } },
    parent: { postMessage() {} }, ResizeObserver: class { observe() {} }, URL,
    location: { href: base, reload() { reloads++ } }, fetch: fetchImpl,
  })
  await delay(5) // let the async load() settle
  const select = () => { elements.account.value = ID("keyruo#a"); elements.code.value = "kept-code"; elements.code.oninput() }
  return { elements, select, reloads: () => reloads }
}

const rawGet = (port, requestLine) => new Promise(resolve => {
  const sock = net.connect(port, "127.0.0.1", () => sock.write(requestLine))
  let data = ""
  const to = setTimeout(() => { sock.destroy(); resolve(data) }, 3000)
  sock.on("data", c => { data += c })
  sock.on("close", () => { clearTimeout(to); resolve(data) })
  sock.on("error", () => { clearTimeout(to); resolve(data) })
})

// Child-process crash probe: the child has NO unhandledRejection guard, so a thrown handler
// kills it exactly like the production host. Parent asserts the child survives + got a response.
async function crashProbe(t, toolsExpr, send) {
  const code = `
import { startRedeemUI } from ${JSON.stringify(UI_URL)};
const store = ${JSON.stringify(store)};
const tools = ${toolsExpr};
const svc = await startRedeemUI({ port: 0, readStore: () => store, tools });
const keep = setInterval(() => {}, 1000);
process.on("SIGTERM", async () => { clearInterval(keep); await svc.close(); process.exit(0); });
console.log("READY " + svc.port);
`
  const child = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: ["ignore", "pipe", "pipe"] })
  const killTimer = setTimeout(() => child.kill("SIGKILL"), 12000)
  t.after(() => { clearTimeout(killTimer); child.kill("SIGKILL") })
  const port = await new Promise((resolve, reject) => {
    let buf = ""
    const to = setTimeout(() => reject(new Error("child never became READY")), 8000)
    child.stdout.on("data", c => { buf += c; const m = /READY (\d+)/.exec(buf); if (m) { clearTimeout(to); resolve(Number(m[1])) } })
    child.on("exit", c => { clearTimeout(to); reject(new Error("child exited before READY code=" + c)) })
  })
  const result = await send(port)
  await delay(300)
  assert.equal(child.exitCode, null, "host process must survive the request; got: " + result)
  return result
}

// ---- A. transport crash boundaries (child processes) ----

test("A1 malformed absolute-form request-target must not crash the host", async t => {
  let line = ""
  await crashProbe(t, `{ redeem_code: { execute: async () => ({ success: true }) }, redeem_history: { execute: async () => ({ success: true, items: [] }) } }`, async port => {
    const data = await rawGet(port, `GET http://[ HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`)
    line = data.split("\r\n")[0]
    return line
  })
  assert.match(line, /HTTP\/1\.1 400/, "malformed URL must yield a 400, not a crash")
})

test("A2 history tool throwing an out-of-range status must not crash the host", async t => {
  let body = ""
  await crashProbe(t, `{ redeem_code: { execute: async () => ({ success: true }) }, redeem_history: { execute: async () => { throw Object.assign(new Error("SECRET_TOOL_TEXT"), { status: 1000 }) } } }`, async port => {
    const html = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(3000) }).then(r => r.text())
    const tok = tokOf(html)
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/history`, { method: "POST", headers: { origin: "null", "content-type": "application/json", "x-keyruo-ui-token": tok }, body: JSON.stringify({ account: ID("keyruo#a") }), signal: AbortSignal.timeout(3000) })
      body = await r.text()
    } catch (e) { body = "FETCH_FAILED:" + e }
    return body
  })
  assert.doesNotMatch(body, /FETCH_FAILED/, "must respond, not hang/crash")
  assert.doesNotMatch(body, /SECRET_TOOL_TEXT/, "tool-origin message must not leak")
})

test("A3 non-serializable tool result must not crash the host", async t => {
  let body = ""
  await crashProbe(t, `{ redeem_code: { execute: async () => ({ success: false, big: 1n }) }, redeem_history: { execute: async () => ({ success: true, items: [] }) } }`, async port => {
    const html = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(3000) }).then(r => r.text())
    const tok = tokOf(html)
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/redeem`, { method: "POST", headers: { origin: "null", "content-type": "application/json", "x-keyruo-ui-token": tok }, body: JSON.stringify({ account: ID("keyruo#a"), code: "circ-code" }), signal: AbortSignal.timeout(3000) })
      body = await r.text()
    } catch (e) { body = "FETCH_FAILED:" + e }
    return body
  })
  assert.doesNotMatch(body, /FETCH_FAILED/, "must respond 500, not crash on double reply")
  assert.match(body, /message/)
})

// ---- B. submitted semantics proven by execution count, not status ----

test("B1 claim-write failure is provably unsubmitted with a machine field", async t => {
  const dir = journalDir(t)
  writeFileSync(join(dir, "keyruo-ui-submissions"), "block")
  const f = await fixture(t, undefined, { storeDir: dir })
  const r = await f.api("redeem", { account: ID("keyruo#a"), code: "never" })
  assert.equal(r.status, 503)
  const body = await r.json()
  assert.equal(body.submitted, false, "zero executions must carry submitted:false even on 503")
  assert.equal(f.seen.length, 0)
})

test("B2 stale-token 403 on redeem is provably unsubmitted", async t => {
  const f = await fixture(t)
  const r = await f.api("redeem", { account: ID("keyruo#a"), code: "x" }, { "x-keyruo-ui-token": "bad" })
  assert.equal(r.status, 403)
  assert.equal((await r.json()).submitted, false)
  assert.equal(f.seen.length, 0)
})

test("B3 concurrent 409 marks only this request unsubmitted", async t => {
  let release, began
  const started = new Promise(r => { began = r })
  const f = await fixture(t, () => { began(); return new Promise(r => { release = r }) })
  const one = f.api("redeem", { account: ID("keyruo#a"), code: "one" })
  await started
  const second = await f.api("redeem", { account: ID("keyruo#a"), code: "two" })
  assert.equal(second.status, 409)
  assert.equal((await second.json()).submitted, false)
  release({ success: true })
  await (await one).text()
  assert.equal(f.seen.length, 1, "the in-flight submission still executed exactly once")
})

test("B4 duplicate uncertain claim never claims unsubmitted", async t => {
  const dir = journalDir(t)
  const f = await fixture(t, async () => ({ success: false, ambiguous: true, do_not_retry: true }), { storeDir: dir })
  const args = { account: ID("keyruo#a"), code: "amb" }
  await (await f.api("redeem", args)).json()
  const dup = await (await f.api("redeem", args)).json()
  assert.equal(dup.duplicate, true)
  assert.equal(dup.ambiguous, true)
  assert.equal(dup.submitted, undefined, "a prior submission may have executed; no unsubmitted claim")
  assert.equal(f.seen.length, 1)
})

test("B5 duplicate success claim never claims unsubmitted", async t => {
  const dir = journalDir(t)
  const f = await fixture(t, async () => ({ success: true, balance_after: 9 }), { storeDir: dir })
  const args = { account: ID("keyruo#a"), code: "ok" }
  await (await f.api("redeem", args)).json()
  const dup = await (await f.api("redeem", args)).json()
  assert.equal(dup.duplicate, true)
  assert.equal(dup.success, true)
  assert.equal(dup.submitted, undefined)
  assert.equal(f.seen.length, 1)
})

test("B6 read-path history errors carry no redemption submitted field", async t => {
  const f = await fixture(t)
  const r = await fetch(`${f.base}/api/history`, { method: "POST", headers: { origin: "null", "content-type": "application/json", "x-keyruo-ui-token": f.token }, body: "not-json", signal: AbortSignal.timeout(3000) })
  assert.equal(r.status, 400)
  assert.equal((await r.json()).submitted, undefined, "history is read-only")
})

test("B7 over-limit code is rejected before execution with submitted:false", async t => {
  const f = await fixture(t)
  const r = await f.api("redeem", { account: ID("keyruo#a"), code: "x".repeat(257) })
  assert.equal(r.status, 400)
  assert.equal((await r.json()).submitted, false)
  assert.equal(f.seen.length, 0)
})

test("B8 slow request body is rejected with 408 and zero executions", async t => {
  const f = await fixture(t, undefined, { bodyTimeoutMs: 400 })
  const data = await new Promise(resolve => {
    const sock = net.connect(f.svc.port, "127.0.0.1", () => {
      sock.write(`POST /api/redeem HTTP/1.1\r\nHost: 127.0.0.1:${f.svc.port}\r\nOrigin: null\r\nContent-Type: application/json\r\nx-keyruo-ui-token: ${f.token}\r\nContent-Length: 200\r\n\r\n{"account":"${ID("keyruo#a")}","code":"`)
    })
    let buf = ""
    const to = setTimeout(() => { sock.destroy(); resolve(buf) }, 3000)
    sock.on("data", c => { buf += c })
    sock.on("close", () => { clearTimeout(to); resolve(buf) })
    sock.on("error", () => { clearTimeout(to); resolve(buf) })
  })
  assert.match(data.split("\r\n")[0], /HTTP\/1\.1 408/, "body read must be time-bounded")
  assert.equal(f.seen.length, 0)
})

// ---- C. persistent claim state restored into the UI ----

test("C1 accounts expose a persistent uncertain lock after restart", async t => {
  const dir = journalDir(t)
  const f = await fixture(t, async () => ({ success: false, ambiguous: true, do_not_retry: true }), { storeDir: dir })
  await (await f.api("redeem", { account: ID("keyruo#a"), code: "amb" })).json()
  await f.svc.close()
  const g = await fixture(t, undefined, { storeDir: dir })
  const accounts = await (await g.api("accounts")).json()
  const a = accounts.accounts.find(x => x.id === ID("keyruo#a"))
  const b = accounts.accounts.find(x => x.id === ID("keyruo#b"))
  assert.equal(a.uncertain, true, "pending/uncertain claim must survive into the account list")
  assert.ok(!b.uncertain, "an account with no claim is not locked")
})

test("C2 a successful claim does not lock the account", async t => {
  const dir = journalDir(t)
  const f = await fixture(t, async () => ({ success: true }), { storeDir: dir })
  await (await f.api("redeem", { account: ID("keyruo#a"), code: "ok" })).json()
  const accounts = await (await f.api("accounts")).json()
  assert.ok(!accounts.accounts.find(x => x.id === ID("keyruo#a")).uncertain)
})

test("C3 a definitive failure releases the claim and the lock", async t => {
  const dir = journalDir(t)
  const f = await fixture(t, async () => ({ success: false, message: "invalid" }), { storeDir: dir })
  await (await f.api("redeem", { account: ID("keyruo#a"), code: "bad" })).json()
  const accounts = await (await f.api("accounts")).json()
  assert.ok(!accounts.accounts.find(x => x.id === ID("keyruo#a")).uncertain)
})

test("C4 page restores the uncertain lock from the accounts response", async t => {
  const f = await fixture(t)
  const page = await runPage(f.html, async url => {
    if (url.pathname === "/api/accounts") return Response.json({ accounts: [{ id: ID("keyruo#a"), panel: true, uncertain: true }, { id: ID("keyruo#b"), panel: true }] })
    return Response.json({ success: true })
  })
  page.elements.account.value = ID("keyruo#a")
  page.elements.code.value = "some-code"
  page.elements.code.oninput()
  assert.equal(page.elements.redeem.disabled, true, "uncertain account must lock redeem after reload")
  page.elements.account.value = ID("keyruo#b")
  page.elements.code.oninput()
  assert.equal(page.elements.redeem.disabled, false, "a clean account stays redeemable")
})

test("C5 switching account clears stale history", async t => {
  const f = await fixture(t)
  const page = await runPage(f.html, async url => {
    if (url.pathname === "/api/accounts") return Response.json({ accounts: [{ id: ID("keyruo#a"), panel: true }, { id: ID("keyruo#b"), panel: true }] })
    if (url.pathname === "/api/history") return Response.json({ success: true, items: [{ code_masked: "KR-A***EFGH", type: "balance", value: 5, status: "used", used_at: "2026-12-13T10:00:00Z" }] })
    return Response.json({ success: true })
  })
  page.elements.account.value = ID("keyruo#a")
  page.elements.account.onchange()
  await page.elements.lookup.onclick()
  assert.match(page.elements.history.textContent, /KR-A/)
  page.elements.account.value = ID("keyruo#b")
  page.elements.account.onchange()
  assert.equal(page.elements.history.textContent, "", "history must not bleed across accounts")
})

test("C6 a corrupt journal entry does not break the account list", async t => {
  const dir = journalDir(t)
  const f = await fixture(t, undefined, { storeDir: dir })
  mkdirSync(join(dir, "keyruo-ui-submissions"), { recursive: true })
  writeFileSync(join(dir, "keyruo-ui-submissions", "deadbeef.json"), "{corrupt")
  const r = await f.api("accounts")
  assert.equal(r.status, 200)
  assert.ok(Array.isArray((await r.json()).accounts))
})

test("C7 journal entries store only an opaque account id, never plaintext", async t => {
  const dir = journalDir(t)
  const f = await fixture(t, async () => ({ success: false, ambiguous: true }), { storeDir: dir })
  await (await f.api("redeem", { account: ID("keyruo#a"), code: "SECRET-CODE-XYZ" })).json()
  const files = readdirSync(join(dir, "keyruo-ui-submissions"))
  assert.equal(files.length, 1)
  const text = readFileSync(join(dir, "keyruo-ui-submissions", files[0]), "utf8")
  assert.doesNotMatch(text, /SECRET-CODE-XYZ|synthetic-key|keyruo#a|synthetic-token/)
  assert.match(text, new RegExp(ID("keyruo#a")), "opaque account id is present for attribution")
})

// ---- D. gate codes, token stability, URL/header trust ----

test("D1 gate 403 responses carry machine codes", async t => {
  const f = await fixture(t)
  const tok = await f.api("redeem", { account: ID("keyruo#a"), code: "x" }, { "x-keyruo-ui-token": "bad" })
  assert.equal(tok.status, 403)
  assert.equal((await tok.json()).code, "UI_TOKEN_STALE")
  const origin = await f.api("redeem", { account: ID("keyruo#a"), code: "x" }, { origin: "https://evil.test" })
  assert.equal(origin.status, 403)
  assert.equal((await origin.json()).code, "UI_ORIGIN_REJECTED")
})

test("D2 page distinguishes host/origin 403 from a stale-token 403", async t => {
  const f = await fixture(t)
  for (const code of ["UI_HOST_REJECTED", "UI_ORIGIN_REJECTED"]) {
    const page = await runPage(f.html, async url => {
      if (url.pathname === "/api/accounts") return Response.json({ accounts: [{ id: ID("keyruo#a"), panel: true }] })
      return Response.json({ message: "页面来源不匹配", code }, { status: 403 })
    })
    page.select()
    await page.elements.redeem.onclick()
    assert.match(page.elements.status.textContent, /页面来源不匹配/, "must show the server message for " + code)
    assert.doesNotMatch(page.elements.status.textContent, /页面已更新/)
  }
})

test("D3 stale-token 403 still guides a manual reload without executing", async t => {
  const f = await fixture(t)
  const page = await runPage(f.html, async url => {
    if (url.pathname === "/api/accounts") return Response.json({ accounts: [{ id: ID("keyruo#a"), panel: true }] })
    return Response.json({ message: "页面已过期", code: "UI_TOKEN_STALE", submitted: false }, { status: 403 })
  })
  page.select()
  await page.elements.redeem.onclick()
  assert.match(page.elements.status.textContent, /页面已更新.*重新载入/)
  assert.match(page.elements.status.textContent, /未提交/)
  assert.equal(page.elements.code.value, "kept-code")
})

test("D4 OPTIONS preflight answers before the token gate", async t => {
  const f = await fixture(t)
  const r = await fetch(`${f.base}/api/redeem`, { method: "OPTIONS", headers: { origin: "null", "access-control-request-headers": "x-keyruo-ui-token" }, signal: AbortSignal.timeout(3000) })
  assert.equal(r.status, 204)
  assert.match(r.headers.get("access-control-allow-headers"), /x-keyruo-ui-token/)
})

test("D5 a valid absolute-form request-target still routes by Host gate", async t => {
  const f = await fixture(t)
  const data = await rawGet(f.svc.port, `GET http://127.0.0.1:${f.svc.port}/health HTTP/1.1\r\nHost: 127.0.0.1:${f.svc.port}\r\nConnection: close\r\n\r\n`)
  assert.match(data.split("\r\n")[0], /HTTP\/1\.1 200/)
  const evil = await rawGet(f.svc.port, `GET http://127.0.0.1:${f.svc.port}/health HTTP/1.1\r\nHost: evil.test\r\nConnection: close\r\n\r\n`)
  assert.match(evil.split("\r\n")[0], /HTTP\/1\.1 403/)
})

test("D6 history tool message never leaks through the transport", async t => {
  const f = await fixture(t, undefined, { tools: { redeem_code: { execute: async () => ({ success: true }) }, redeem_history: { execute: async () => { throw Object.assign(new Error("SECRET_TOOL_TEXT"), { status: 401 }) } } } })
  const r = await f.api("history", { account: ID("keyruo#a") })
  const body = await r.text()
  assert.doesNotMatch(body, /SECRET_TOOL_TEXT/)
  assert.equal(f.seen.length, 0)
})

// ---- E. panel envelope success determination + hostile JSON ----

test("E1 failureOf survives a hostile code object without throwing", () => {
  const out = failureOf({ httpStatus: 200, json: { code: { toString: null }, message: "x" } })
  assert.ok(out && typeof out === "object", "must return a failure, not throw")
  assert.equal(typeof out.code, "string")
  assert.doesNotMatch(out.code, /\[object Object\]/)
})

test("E2 classifyPanelError survives a hostile message object", () => {
  const out = classifyPanelError({ code: "REDEEM_CODE_USED", message: { toString: null } })
  assert.ok(out)
  assert.equal(typeof out.message, "string")
  assert.doesNotMatch(out.message, /\[object Object\]/)
})

test("E3 login rejects an uppercase FALSE success envelope", async () => {
  const fetchImpl = async () => Response.json({ code: 0, success: "FALSE", data: { access_token: "synthetic", refresh_token: "r", expires_in: 3600 } })
  const out = await loginWithPassword({ email: "a@example.test", password: "synthetic-pass", fetchImpl })
  assert.equal(out.ok, false, "explicit rejection must not be treated as success")
})

test("E4 login survives a hostile code object envelope", async () => {
  const fetchImpl = async () => Response.json({ code: { toString: null }, data: { access_token: "synthetic" } })
  const out = await loginWithPassword({ email: "a@example.test", password: "synthetic-pass", fetchImpl })
  assert.equal(out.ok, false)
})

test("E5 envelope success/failure matrix stays strict", () => {
  const f = (json, httpStatus = 200) => failureOf({ httpStatus, json })
  assert.equal(f({ code: 0, data: { x: 1 } }), null)
  assert.equal(f({ code: "0", data: { x: 1 } }), null)
  assert.ok(f({ code: 200, data: { x: 1 } }))
  assert.ok(f({ code: "200", data: { x: 1 } }))
  assert.ok(f({ code: null, data: { x: 1 } }))
  assert.ok(f({ code: 0, data: {} }))
  assert.ok(f({ code: 0, success: false, data: { x: 1 } }))
  assert.ok(f({ code: 0, ok: false, data: { x: 1 } }))
  assert.ok(f({ code: 0, data: { x: 1 }, reason: "REDEEM_CODE_USED" }))
  assert.ok(f({ code: 0, data: { x: 1 } }, 401))
})

test("E6 numeric business codes promote to their HTTP class", () => {
  const auth = failureOf({ httpStatus: 200, json: { code: 401, message: "no" } })
  assert.equal(auth.httpStatus, 401)
  const rate = failureOf({ httpStatus: 200, json: { code: 429, message: "slow" } })
  assert.equal(rate.httpStatus, 429)
  const server = failureOf({ httpStatus: 200, json: { code: 500, message: "boom" } })
  assert.equal(server.httpStatus, 500)
})

test("E7 expiresAtOf accepts numeric strings and ms/s epochs", () => {
  assert.equal(expiresAtOf({ expires_in: "3600" }, 1000), 1000 + 3600000)
  assert.equal(expiresAtOf({ expires_at: 1700000000 }, 0), 1700000000000)
  assert.equal(expiresAtOf({ expires_at: 1700000000000 }, 0), 1700000000000)
  assert.equal(expiresAtOf({}, 0), null)
})

// ---- F. post-execution cancel boundary ----

test("F1 pre-send cancel releases the claim so a retry executes", async t => {
  const dir = journalDir(t)
  let calls = 0
  const f = await fixture(t, (args, ctx) => {
    calls++
    if (calls > 1) return Promise.resolve({ success: true })
    return new Promise(resolve => {
      ctx.abort.addEventListener("abort", () => resolve({ success: false, cancelled: true, message: "请求已取消（未发出任何网络请求）" }))
    })
  }, { storeDir: dir })
  const ctrl = new AbortController()
  const p = fetch(`${f.base}/api/redeem`, { method: "POST", headers: { origin: "null", "content-type": "application/json", "x-keyruo-ui-token": f.token }, body: JSON.stringify({ account: ID("keyruo#a"), code: "cancel-code" }), signal: ctrl.signal }).catch(() => {})
  await delay(50)
  ctrl.abort()
  await p
  await delay(80)
  const retry = await (await f.api("redeem", { account: ID("keyruo#a"), code: "cancel-code" })).json()
  assert.equal(retry.duplicate, undefined, "pre-send cancel must release the claim")
  assert.equal(retry.success, true)
  assert.equal(f.seen.length, 2)
})

test("F1b post-send ambiguous cancel keeps the claim", async t => {
  const dir = journalDir(t)
  let calls = 0
  const f = await fixture(t, (args, ctx) => {
    calls++
    if (calls > 1) return Promise.resolve({ success: true })
    return new Promise(resolve => {
      ctx.abort.addEventListener("abort", () => resolve({ success: false, ambiguous: true, do_not_retry: true, message: "已发出后取消" }))
    })
  }, { storeDir: dir })
  const ctrl = new AbortController()
  const p = fetch(`${f.base}/api/redeem`, { method: "POST", headers: { origin: "null", "content-type": "application/json", "x-keyruo-ui-token": f.token }, body: JSON.stringify({ account: ID("keyruo#a"), code: "amb-cancel" }), signal: ctrl.signal }).catch(() => {})
  await delay(50)
  ctrl.abort()
  await p
  await delay(80)
  const retry = await (await f.api("redeem", { account: ID("keyruo#a"), code: "amb-cancel" })).json()
  assert.equal(retry.duplicate, true, "post-send ambiguous must keep the claim")
  assert.equal(retry.ambiguous, true)
  assert.equal(f.seen.length, 1, "no second execution")
})

test("F2 history lookup tolerates a missing items array", async t => {
  const f = await fixture(t)
  const page = await runPage(f.html, async url => {
    if (url.pathname === "/api/accounts") return Response.json({ accounts: [{ id: ID("keyruo#a"), panel: true }] })
    if (url.pathname === "/api/history") return Response.json({ success: true })
    return Response.json({ success: true })
  })
  page.elements.account.value = ID("keyruo#a")
  page.elements.account.onchange()
  await page.elements.lookup.onclick()
  assert.match(page.elements.history.textContent, /暂无兑换记录/)
})