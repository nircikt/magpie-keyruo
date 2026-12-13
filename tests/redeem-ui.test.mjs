import test from "node:test"
import assert from "node:assert/strict"
import { createServer, request } from "node:http"
import { Script } from "node:vm"
import { createHash } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { tmpdir } from "node:os"
import { join } from "node:path"
const ID = key => createHash("sha256").update(key).digest("hex").slice(0, 16)
import { startRedeemUI, uiPortOf } from "../src/redeem-ui.mjs"

const store = { "keyruo#a": { key: "SECRET_API_KEY", metadata: { email: "a@example.test", panelToken: "SECRET_PANEL_TOKEN" } }, "keyruo#b": { key: "OTHER_SECRET" } }
async function fixture(t, execute = async ({ account }) => ({ success: true, account, balance_after: 12 }), extras = {}) {
  const seen = []
  const svc = await startRedeemUI({ port: 0, readStore: () => store, ...extras,
    tools: { redeem_code: { execute: async (args, ctx) => { seen.push(args); return execute(args, ctx) } }, redeem_history: { execute: async ({ account }) => ({ success: true, account, items: [] }) } } })
  t.after(() => svc.close())
  const base = `http://127.0.0.1:${svc.port}`
  const response = await fetch(base)
  const html = await response.text()
  const token = /const TOKEN="([0-9a-f]+)"/.exec(html)[1]
  const api = (path, body, extra = {}) => fetch(`${base}/api/${path}`, { method: body ? "POST" : "GET", headers: { origin: "null", "x-keyruo-ui-token": token, ...(body ? { "content-type": "application/json" } : {}), ...extra }, ...(body ? { body: JSON.stringify(body) } : {}) })
  return { svc, base, response, html, token, api, seen }
}

test("IPv4 and IPv6 loopback both serve the panel (BUG #548 拒绝连接)", async t => {
  const f = await fixture(t)
  assert.equal((await fetch(`http://127.0.0.1:${f.svc.port}/health`)).status, 200)
  // `localhost` is AAAA-first on Windows, so a client that does not fall back to IPv4 shows
  // ERR_CONNECTION_REFUSED unless ::1 is served too. Skip only when this host has no IPv6 stack.
  const probe = createServer()
  const ipv6 = await new Promise(resolve => {
    probe.once("error", () => resolve(false))
    probe.listen(0, "::1", () => probe.close(() => resolve(true)))
  })
  if (!ipv6) return
  assert.equal((await fetch(`http://[::1]:${f.svc.port}/health`)).status, 200)
  // Host gate accepts the IPv6 spelling for real panel traffic (foreign Host is covered above).
  assert.equal((await fetch(`http://[::1]:${f.svc.port}/api/accounts`, { headers: { "x-keyruo-ui-token": f.token } })).status, 200)
})

test("port validation and default", () => {
  assert.equal(uiPortOf(undefined), 3499)
  assert.equal(uiPortOf("12345"), 12345)
  for (const v of [0, -1, 65536, 1.5, "no", true, false, [], [3499], " "]) assert.throws(() => uiPortOf(v))
})
test("panel inherits native typography, compact height, and hides empty output", async t => {
  const f = await fixture(t)
  assert.match(f.html, /Segoe UI Variable Text/)
  assert.match(f.html, /button,input,select\{font:inherit/)
  assert.match(f.html, /#status:empty,#history:empty\{display:none\}/)
  assert.match(f.html, /document\.body\.getBoundingClientRect/)
  assert.doesNotMatch(f.html, /<h3>|<pre|Math\.max\(340/)
})

test("page policy and account list never expose credentials", async t => {
  const f = await fixture(t)
  assert.match(f.response.headers.get("content-security-policy"), /frame-ancestors wails:/)
  const csp = f.response.headers.get("content-security-policy")
  assert.match(csp, new RegExp("connect-src http://127\\.0\\.0\\.1:" + f.svc.port + " http://localhost:" + f.svc.port))
  assert.doesNotMatch(csp, /connect-src http:\/\/127\.0\.0\.1:\*/)
  assert.equal(f.response.headers.get("access-control-allow-origin"), null)
  const r = await f.api("accounts"), raw = await r.text()
  assert.equal(r.headers.get("access-control-allow-origin"), "null")
  assert.doesNotMatch(raw + f.html, /SECRET_API_KEY|SECRET_PANEL_TOKEN|OTHER_SECRET|keyruo#a|keyruo#b/)
  assert.doesNotThrow(() => new Script(/<script>([\s\S]*?)<\/script>/.exec(f.html)[1]))
  assert.deepEqual(JSON.parse(raw).accounts.map(a => [a.id, a.panel]), [[ID("keyruo#a"), true], [ID("keyruo#b"), false]])
})
async function runPage(html, fetchImpl, base = "http://localhost:3499/") {
  const elements = Object.fromEntries(["account", "code", "redeem", "lookup", "reload", "status", "history", "hint", "checkin"].map(id => [id, { value: "", disabled: false, textContent: "", replaceChildren() {}, append() {}, addEventListener() {} }]))
  let reloads = 0
  const script = new Script(/<script>([\s\S]*?)<\/script>/.exec(html)[1])
  await script.runInNewContext({
    document: { getElementById: id => elements[id], createElement: () => ({}), body: { getBoundingClientRect: () => ({ height: 240 }) }, documentElement: { scrollHeight: 400 } },
    parent: { postMessage() {} }, ResizeObserver: class { observe() {} }, URL,
    location: { href: base, reload() { reloads++ } }, fetch: fetchImpl,
  })
  const select = () => { elements.account.value = ID("keyruo#a"); elements.code.value = "kept-code"; elements.code.oninput() }
  return { elements, select, reloads: () => reloads }
}

test("page exposes manual reload and treats local 4xx as unsubmitted without uncertain lock", async t => {
  const f = await fixture(t)
  assert.match(f.html, /<button id="reload" type="button"(?: class="[^"]*")?>重新载入<\/button>/)
  for (const status of [400, 403, 409, 413, 415]) {
    let submits = 0
    const page = await runPage(f.html, async (url) => {
      if (url.pathname === "/api/accounts") return Response.json({ accounts: [{ id: ID("keyruo#a"), panel: true }] })
      submits++
      return Response.json({ message: "页面已过期", submitted: false }, { status })
    })
    page.select()
    await page.elements.redeem.onclick()
    assert.equal(submits, 1)
    assert.match(page.elements.status.textContent, /未提交/)
    assert.doesNotMatch(page.elements.status.textContent, /待核实/)
    assert.equal(page.elements.code.value, "kept-code")
    page.elements.account.onchange()
    assert.equal(page.elements.status.textContent, "", "4xx must not add an uncertain account")
    assert.equal(page.reloads(), 0, "errors must not reload automatically")
    page.elements.reload.onclick()
    assert.equal(page.reloads(), 1)
    assert.equal(submits, 1, "reload must not submit again")
  }
})

test("page account-load errors retain a working reload button", async t => {
  const f = await fixture(t)
  const page = await runPage(f.html, async () => Response.json({ message: "页面已过期" }, { status: 403 }))
  assert.match(page.elements.status.textContent, /页面已更新.*重新载入/)
  assert.equal(page.elements.redeem.disabled, true)
  assert.equal(page.elements.reload.disabled, false)
  page.elements.reload.onclick()
  assert.equal(page.reloads(), 1)
})

test("network and server errors still lock uncertain redemptions", async t => {
  const f = await fixture(t)
  for (const fail of [() => { throw new Error("network down") }, () => Response.json({ message: "server down" }, { status: 500 })]) {
    const page = await runPage(f.html, async url => url.pathname === "/api/accounts" ? Response.json({ accounts: [{ id: ID("keyruo#a"), panel: true }] }) : fail())
    page.select()
    await page.elements.redeem.onclick()
    assert.match(page.elements.status.textContent, /待核实/)
    assert.equal(page.elements.code.value, "")
    page.elements.code.value = "another-code"
    page.elements.code.oninput()
    assert.equal(page.elements.redeem.disabled, true)
  }
})

test("API checks origin token content type and exact account", async t => {
  const f = await fixture(t)
  assert.equal((await f.api("accounts", null, { origin: "https://evil.test" })).status, 403)
  // Chromium sends no Origin on same-origin GET (real Wails panel / direct top-level page).
  // Missing Origin must not be mistaken for a foreign origin; the token still gates the request.
  assert.equal((await fetch(`${f.base}/api/accounts`, { headers: { "x-keyruo-ui-token": f.token } })).status, 200)
  assert.equal((await f.api("accounts", null, { "x-keyruo-ui-token": "bad" })).status, 403)
  assert.equal((await fetch(`${f.base}/api/accounts`)).status, 403)
  for (const account of [undefined, "a@example.test", "a", "keyruo#missing"]) assert.equal((await f.api("redeem", { account, code: "code" })).status, 400)
  assert.equal((await f.api("redeem", { account: ID("keyruo#a"), code: "code" }, { "content-type": "text/plain" })).status, 415)
  assert.equal(f.seen.length, 0)
})
test("host rebinding and 8KiB body are rejected", async t => {
  const f = await fixture(t)
  const status = await new Promise((resolve, reject) => {
    const r = request(f.base, { headers: { host: "evil.test" } }, res => { res.resume(); resolve(res.statusCode) }); r.on("error", reject); r.end()
  })
  assert.equal(status, 403)
  assert.equal((await f.api("redeem", { account: ID("keyruo#a"), code: "x".repeat(9000) })).status, 413)
  assert.equal(f.seen.length, 0)
})
test("same account/code success is deduplicated without normalizing code", async t => {
  const f = await fixture(t)
  const args = { account: ID("keyruo#a"), code: " AbC code " }
  assert.equal((await (await f.api("redeem", args)).json()).success, true)
  assert.equal((await (await f.api("redeem", args)).json()).duplicate, true)
  assert.deepEqual(f.seen, [{ ...args, account: "keyruo#a" }])
})
test("ambiguous response and thrown execution are retained", async t => {
  const f = await fixture(t, async () => { throw new Error("SECRET_DO_NOT_LOG") })
  const args = { account: ID("keyruo#a"), code: "abc" }
  const a = await (await f.api("redeem", args)).json()
  assert.equal(a.ambiguous, true)
  assert.equal(a.do_not_retry, true)
  assert.doesNotMatch(JSON.stringify(a), /SECRET_DO_NOT_LOG/)
  assert.equal((await (await f.api("redeem", args)).json()).duplicate, true)
  assert.equal(f.seen.length, 1)
})
function journalDirectory(t) {
  const directory = mkdtempSync(join(tmpdir(), "keyruo-ui-test-"))
  t.after(() => {
    const files = readdirSync(directory, { recursive: true })
    assert.ok(files.every(name => !String(name).includes("plugin-auth")), "cleanup only contains synthetic test data")
    rmSync(directory, { recursive: true, force: true })
  })
  return directory
}

test("durable submission claims survive takeover and never expire", async t => {
  for (const result of [{ success: true, balance_after: 12 }, { success: false, ambiguous: true }, { success: false, do_not_retry: true }]) {
    const storeDir = journalDirectory(t)
    const f = await fixture(t, async () => ({ ...result, message: "SECRET_CODE SECRET_PANEL_TOKEN" }), { storeDir, dedupMs: 1 })
    let repeated = 0
    const follower = await follow(f.svc.port, { storeDir, tools: { ...followerTools, redeem_code: { execute: async () => { repeated++; return { success: true } } } } })
    t.after(() => follower.close())
    const args = { account: ID("keyruo#a"), code: "SECRET_CODE" }
    await (await f.api("redeem", args)).json()
    await f.svc.close()
    let html
    await waitFor(async () => {
      html = await fetch(f.base).then(r => r.text()).catch(() => "")
      return html.includes("const TOKEN=")
    }, "follower did not take over durable journal")
    const token = /const TOKEN="([0-9a-f]+)"/.exec(html)[1]
    const response = await fetch(`${f.base}/api/redeem`, { method: "POST", headers: { origin: "null", "x-keyruo-ui-token": token, "content-type": "application/json" }, body: JSON.stringify(args) }).then(r => r.json())
    assert.equal(response.duplicate, true)
    assert.equal(response.success, result.success)
    assert.equal(repeated, 0)
    const directory = join(storeDir, "keyruo-ui-submissions")
    const files = readdirSync(directory)
    assert.equal(files.length, 1)
    assert.match(files[0], /^[a-f0-9]{64}\.json$/)
    assert.doesNotMatch(readFileSync(join(directory, files[0]), "utf8"), /SECRET|keyruo#a/)
    await follower.close()
  }
})

test("independent listeners share atomic claims and pending claims survive incomplete writes", async t => {
  const storeDir = journalDirectory(t)
  let release, began
  const started = new Promise(resolve => { began = resolve })
  const f = await fixture(t, async () => { began(); return new Promise(resolve => { release = resolve }) }, { storeDir })
  t.after(() => release?.({ success: false, ambiguous: true }))
  const g = await fixture(t, undefined, { storeDir })
  const args = { account: ID("keyruo#a"), code: "cross-instance-code" }
  const first = f.api("redeem", args)
  await started
  const second = await (await g.api("redeem", args)).json()
  assert.equal(second.duplicate, true)
  assert.equal(second.ambiguous, true)
  assert.equal(g.seen.length, 0)
  release({ success: false, ambiguous: true })
  await (await first).json()
  const hash = createHash("sha256").update(JSON.stringify(["keyruo#a", "partial-claim"])).digest("hex")
  writeFileSync(join(storeDir, "keyruo-ui-submissions", hash + ".json"), "")
  const partial = await (await g.api("redeem", { ...args, code: "partial-claim" })).json()
  assert.equal(partial.ambiguous, true)
  assert.equal(g.seen.length, 0)
})

test("a separate process observes a durable pending claim without executing", async t => {
  const storeDir = journalDirectory(t)
  let release, began
  const started = new Promise(resolve => { began = resolve })
  const f = await fixture(t, async () => { began(); return new Promise(resolve => { release = resolve }) }, { storeDir })
  t.after(() => release?.({ success: false, ambiguous: true }))
  const args = { account: ID("keyruo#a"), code: "cross-process-code" }
  const first = f.api("redeem", args)
  await started
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import assert from 'node:assert/strict';
    import { startRedeemUI } from ${JSON.stringify(new URL("../src/redeem-ui.mjs", import.meta.url).href)};
    let executions=0;
    const svc=await startRedeemUI({port:0,storeDir:${JSON.stringify(storeDir)},readStore:()=>(${JSON.stringify(store)}),tools:{redeem_code:{execute:async()=>{executions++;return {success:true}}},redeem_history:{execute:async()=>({success:true,items:[]})}}});
    try {
      const base='http://127.0.0.1:'+svc.port;
      const html=await fetch(base).then(r=>r.text());
      const token=html.match(/const TOKEN="([a-f0-9]+)"/)[1];
      const response=await fetch(base+'/api/redeem',{method:'POST',headers:{origin:'null','content-type':'application/json','x-keyruo-ui-token':token},body:JSON.stringify(${JSON.stringify(args)})}).then(r=>r.json());
      assert.equal(response.duplicate,true);assert.equal(response.ambiguous,true);assert.equal(executions,0);
    } finally {await svc.close()}
  `], { stdio: "inherit" })
  const timeout = setTimeout(() => child.kill(), 5000)
  try {
    const [code] = await once(child, "exit")
    assert.equal(code, 0)
  } finally { clearTimeout(timeout); child.kill(); release({ success: false, ambiguous: true }); await (await first).json() }
})

test("journal write failure performs zero executions and definitive failure releases claim", async t => {
  const storeDir = journalDirectory(t)
  writeFileSync(join(storeDir, "keyruo-ui-submissions"), "blocked by synthetic file")
  const f = await fixture(t, undefined, { storeDir })
  const args = { account: ID("keyruo#a"), code: "never-submit" }
  const response = await f.api("redeem", args)
  assert.equal(response.status, 503)
  assert.match((await response.json()).message, /未提交/)
  assert.equal(f.seen.length, 0)
  const otherDir = journalDirectory(t)
  const g = await fixture(t, async () => ({ success: false, message: "invalid code" }), { storeDir: otherDir })
  await (await g.api("redeem", args)).json()
  await (await g.api("redeem", args)).json()
  assert.equal(g.seen.length, 2)
  assert.deepEqual(readdirSync(join(otherDir, "keyruo-ui-submissions")), [])
})

test("account-level concurrent redemption is blocked", async t => {
  let release, began
  const started = new Promise(r => { began = r })
  const f = await fixture(t, () => { began(); return new Promise(r => { release = r }) })
  const one = f.api("redeem", { account: ID("keyruo#a"), code: "one" })
  await started
  const second = await f.api("redeem", { account: ID("keyruo#a"), code: "two" })
  assert.equal(second.status, 409)
  release({ success: true })
  await (await one).text()
  assert.equal(f.seen.length, 1)
})
test("history passes exact selected account", async t => {
  const f = await fixture(t)
  assert.deepEqual(await (await f.api("history", { account: ID("keyruo#a") })).json(), { success: true, account: ID("keyruo#a"), items: [] })
})
test("success notifies host once, duplicate is not a second refresh", async t => {
  let count = 0
  const f = await fixture(t, undefined, { refreshHost: () => { count++ } })
  const args = { account: ID("keyruo#a"), code: "fresh" }
  assert.equal((await (await f.api("redeem", args)).json()).host_refresh, "notified")
  await (await f.api("redeem", args)).json()
  assert.equal(count, 1)
})
test("missing settings skips refresh and thrown refresh preserves success", async t => {
  const f = await fixture(t)
  assert.equal((await (await f.api("redeem", { account: ID("keyruo#a"), code: "fresh" })).json()).host_refresh, "skipped")
  const g = await fixture(t, undefined, { refreshHost: () => { throw new Error("refresh down") } })
  const r = await (await g.api("redeem", { account: ID("keyruo#a"), code: "fresh" })).json()
  assert.equal(r.success, true)
  assert.equal(r.host_refresh, "notified")
})
test("failed or ambiguous redemption does not refresh host", async t => {
  let count = 0
  for (const result of [{ success: false }, { success: false, ambiguous: true }]) {
    const f = await fixture(t, async () => result, { refreshHost: () => { count++ } })
    await (await f.api("redeem", { account: ID("keyruo#a"), code: "fresh" })).json()
  }
  assert.equal(count, 0)
})
async function waitFor(check, message) {
  const deadline = Date.now() + 2000
  do {
    if (await check()) return
    await delay(10)
  } while (Date.now() < deadline)
  assert.fail(message)
}

const followerTools = { redeem_code: { execute: async () => ({ success: true }) }, redeem_history: { execute: async () => ({ success: true, items: [] }) } }
const follow = (port, extras = {}) => startRedeemUI({ port, tools: followerTools, readStore: () => store, followerIntervalMs: 10, ...extras })

test("follower takes over after the old service closes", async t => {
  const f = await fixture(t)
  const follower = await follow(f.svc.port)
  t.after(() => follower.close())
  assert.equal(follower.reused, true)
  assert.equal(await (await fetch(f.base)).text(), f.html)
  await f.svc.close()
  let html
  await waitFor(async () => {
    html = await fetch(f.base).then(r => r.text()).catch(() => "")
    return html.includes("const TOKEN=")
  }, "follower did not bind after the old service closed")
  const token = /const TOKEN="([0-9a-f]+)"/.exec(html)[1]
  const accounts = await fetch(`${f.base}/api/accounts`, { headers: { origin: "null", "x-keyruo-ui-token": token } }).then(r => r.json())
  assert.equal(accounts.accounts.length, 2)
})

test("persistent token lets the old page keep working after takeover", async t => {
  const f = await fixture(t)
  let executions = 0
  const follower = await follow(f.svc.port, { tools: { ...followerTools, redeem_code: { execute: async () => { executions++; return { success: true } } } } })
  t.after(() => follower.close())
  const page = await runPage(f.html, (url, init) => fetch(url, { ...init, headers: { ...init.headers, origin: "null" } }), f.base)
  page.select()
  await f.svc.close()
  await waitFor(async () => {
    const html = await fetch(f.base).then(r => r.text()).catch(() => "")
    return html.includes("const TOKEN=")
  }, "follower did not take over for persistent-token test")
  // A5/#533：持久令牌随同一存储目录沿用，接管后旧页令牌仍有效——无需手动重载即可继续兑换。
  await page.elements.redeem.onclick()
  assert.equal(executions, 1, "persistent token: old page redeems after takeover without reload")
  assert.doesNotMatch(page.elements.status.textContent, /待核实/)
  assert.equal(page.elements.code.value, "", "success clears the code")
  page.elements.reload.onclick()
  assert.equal(page.reloads(), 1)
  assert.equal(executions, 1, "reload must not submit again")
})

test("closed follower never takes over after the old service closes", async t => {
  const f = await fixture(t)
  const follower = await follow(f.svc.port)
  t.after(() => follower.close())
  await follower.close()
  assert.equal((await fetch(`${f.base}/health`)).status, 200)
  await f.svc.close()
  await delay(80)
  await assert.rejects(fetch(`${f.base}/health`))
  const replacement = await follow(f.svc.port)
  t.after(() => replacement.close())
  assert.equal(replacement.reused, false)
})

test("follower close drains an in-flight health probe and prevents a later bind", async t => {
  const f = await fixture(t)
  const identity = await fetch(`${f.base}/health`).then(r => r.json())
  await f.svc.close()
  let probes = 0, release
  const peer = createServer((req, res) => {
    const reply = () => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(identity)) }
    if (++probes === 1) reply()
    else { release = reply }
  })
  await new Promise(resolve => peer.listen(f.svc.port, "127.0.0.1", resolve))
  t.after(() => { release?.(); return new Promise(resolve => { peer.close(resolve); peer.closeAllConnections() }) })
  const follower = await follow(f.svc.port)
  t.after(() => follower.close())
  await waitFor(() => !!release, "follower did not start its health probe")
  let closed = false
  const closing = follower.close().then(() => { closed = true })
  await delay(20)
  assert.equal(closed, false, "close must wait for its in-flight probe")
  release()
  release = undefined
  await closing
  await new Promise(resolve => { peer.close(resolve); peer.closeIdleConnections() })
  await delay(80)
  await assert.rejects(fetch(`${f.base}/health`))
})

test("follower close drains a pending successful listen without leaking ownership", async t => {
  const f = await fixture(t)
  const follower = await follow(f.svc.port)
  let release
  t.after(() => { release?.(); return follower.close() })
  const prototype = Object.getPrototypeOf(createServer())
  const original = prototype.listen
  const mocked = t.mock.method(prototype, "listen", function (...args) {
    if (args[0] !== f.svc.port) return Reflect.apply(original, this, args)
    release = () => Reflect.apply(original, this, args)
    return this
  })
  await f.svc.close()
  await waitFor(() => !!release, "follower did not attempt bind")
  let closed = false
  const closing = follower.close().then(() => { closed = true })
  await delay(20)
  assert.equal(closed, false, "close must drain a pending listen")
  release()
  release = undefined
  await closing
  mocked.mock.restore()
  await assert.rejects(fetch(`${f.base}/health`))
  const replacement = await follow(f.svc.port)
  t.after(() => replacement.close())
  assert.equal(replacement.reused, false)
})

test("follower stops following a peer whose identity changes", async t => {
  for (const field of ["service", "version", "storeIdentity"]) {
    const f = await fixture(t)
    const identity = await fetch(`${f.base}/health`).then(r => r.json())
    await f.svc.close()
    let probes = 0
    const peer = createServer((req, res) => {
      probes++
      res.setHeader("content-type", "application/json")
      res.end(JSON.stringify(identity))
    })
    await new Promise(resolve => peer.listen(f.svc.port, "127.0.0.1", resolve))
    t.after(() => new Promise(resolve => { peer.close(resolve); peer.closeAllConnections() }))
    const follower = await follow(f.svc.port)
    t.after(() => follower.close())
    identity[field] = "different-owner"
    await waitFor(() => probes > 1, `follower did not check changed ${field}`)
    await delay(30)
    await new Promise(resolve => { peer.close(resolve); peer.closeIdleConnections() })
    await delay(60)
    await assert.rejects(fetch(`${f.base}/health`))
  }
})

test("same service/version reuses port; other owner is a clear failure", async t => {
  const f = await fixture(t)
  const tools = { redeem_code: { execute() {} }, redeem_history: { execute() {} } }
  const otherDir = mkdtempSync(join(tmpdir(), "keyruo-other-config-"))
  t.after(() => rmSync(otherDir, { recursive: true, force: true }))
  await assert.rejects(startRedeemUI({ port: f.svc.port, tools, storeDir: otherDir, readStore: () => store }), /uiPort/)
  await assert.rejects(follow(f.svc.port, { version: "different-version" }), /uiPort/)
  const same = await startRedeemUI({ port: f.svc.port, tools, readStore: () => store })
  assert.equal(same.reused, true)
  await same.close()
  const other = createServer((req, res) => { res.setHeader("content-type", "application/json"); res.end('{}') })
  await new Promise(r => other.listen(0, "127.0.0.1", r))
  t.after(() => new Promise(r => { other.close(r); other.closeAllConnections() }))
  await assert.rejects(startRedeemUI({ port: other.address().port, tools, readStore: () => store }), /uiPort/)
})
