// Provider-panel assembly regression tests. No real credentials, sockets, or upstream calls.
import { test, after } from "node:test"
import assert from "node:assert/strict"
import { readFile, access } from "node:fs/promises"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Server } from "node:http"
import { runInNewContext } from "node:vm"
import { KeyRuoPlugin } from "../index.mjs"

const root = new URL("../", import.meta.url)
const read = (path) => readFile(new URL(path, root), "utf8")
const fakeDirectory = mkdtempSync(join(tmpdir(), "keyruo-ui-contract-"))
after(() => rmSync(fakeDirectory, { recursive: true, force: true }))
const noNetwork = async () => { throw new Error("UI contract test must not contact the network") }
const options = (extra = {}) => ({
  fetch: noNetwork,
  storeDir: fakeDirectory,
  readStore: () => ({}),
  writeStore: () => { throw new Error("UI contract test must not persist credentials") },
  ...extra,
})

function forbidListen(t) {
  let calls = 0
  t.mock.method(Server.prototype, "listen", function () {
    calls++
    throw new Error("unexpected test listener")
  })
  return () => calls
}

async function assertProviderAndTools(plugin) {
  assert.equal(plugin.provider.id, "keyruo")
  assert.equal(plugin.auth.provider, "keyruo")
  assert.equal(typeof plugin.auth.loader, "function")
  assert.equal(typeof plugin.auth.usage, "function")
  assert.equal(plugin.tool, undefined, "不注册 MCP 工具面")
  const cfg = {}
  await plugin.config(cfg)
  assert.ok(Object.keys(cfg.provider.keyruo.models).length > 0)
  assert.ok(Object.keys(await plugin.provider.models({}, {})).length > 0)
  const loader = await plugin.auth.loader(async () => null)
  const response = await loader.fetch("https://never-requested.invalid/v1/chat/completions")
  assert.equal(response.status, 401)
  const tools = plugin._internal.tools
  const invalid = await tools.redeem_code.execute({ code: "" })
  assert.equal(invalid.success, false)
  assert.equal(invalid.code, "INVALID_CODE_EMPTY")
  const history = await tools.redeem_history.execute({})
  assert.equal(history.success, false)
  assert.equal(history.code, "PANEL_SIGN_IN_REQUIRED")
}

test("UI integration: manifest declares one provider-only panel, not a page/settings panel", async () => {
  const pkg = JSON.parse(await read("package.json"))
  assert.equal(pkg.magpie.providers.keyruo.id, "keyruo")
  assert.ok(Array.isArray(pkg.magpie.panels))
  assert.equal(pkg.magpie.panels.length, 1)
  assert.equal(pkg.magpie.panels[0].slot, "provider")
  assert.equal(pkg.magpie.panels[0].file.replace(/^\.\//, ""), "ui/redeem.html")
  assert.ok(pkg.magpie.panels[0].title)
  assert.equal(pkg.magpie.page, undefined)
  assert.equal(pkg.magpie.actions, undefined)
})

test("UI integration: published files include both panel assets and local service", async () => {
  const pkg = JSON.parse(await read("package.json"))
  const included = (file) => pkg.files.some((entry) => {
    const clean = entry.replace(/^\.\//, "").replace(/\/$/, "")
    return clean === file || file.startsWith(`${clean}/`)
  })
  for (const path of ["index.mjs", "src/redeem-ui.mjs", "ui/redeem.html", "ui/redeem.js", "ui/redeem.css"]) {
    assert.ok(included(path), `${path} must be included in npm files`)
    await access(new URL(path, root))
  }
  const html = await read("ui/redeem.html")
  assert.match(html, /_magpie\/bridge\.js/)
  assert.match(html, /redeem\.js/)
})

async function boot(options = {}, provider = "keyruo-plugin") {
  const elements = { open: { disabled: true }, status: { textContent: "" } }
  const navigated = [], messages = []
  let optionReads = 0
  await runInNewContext(await read("ui/redeem.js"), {
    document: { getElementById: (id) => elements[id] },
    magpie: { ready: Promise.resolve(), context: { provider: { id: provider } }, options: { get: async () => { optionReads++; return options } } },
    location: { replace: (url) => navigated.push(url) },
    parent: { postMessage: (...args) => messages.push(args) },
  })
  return { elements, navigated, messages, optionReads }
}

test("UI integration: boot reads provider context and options, navigates only on explicit click", async () => {
  for (const [opts, port] of [[{}, 3499], [{ uiPort: 35123 }, 35123], [{ uiPort: "35124" }, 35124]]) {
    const state = await boot(opts)
    assert.equal(state.optionReads, 1)
    assert.equal(state.elements.open.disabled, false)
    assert.deepEqual(state.navigated, [])
    state.elements.open.onclick()
    assert.deepEqual(state.navigated, [`http://localhost:${port}/`])
    assert.equal(state.elements.open.disabled, true)
    assert.equal(state.messages[0][0].method, "size")
    assert.ok(state.messages[0][0].params.height > 0)
  }
})

test("UI integration: GUI and storage provider IDs both enable the entry", async () => {
  for (const id of ["keyruo-plugin", "keyruo"]) assert.equal((await boot({}, id)).elements.open.disabled, false)
  assert.equal((await boot({}, null)).elements.open.disabled, true)
})

test("UI integration: boot stays inactive for another provider, ui:false, and invalid ports", async () => {
  const other = await boot({}, "other-provider")
  assert.equal(other.optionReads, 0)
  for (const state of [other, await boot({ ui: false }), ...await Promise.all([-1, 65536, 12.5, true, false, [], [3499], {}, "bad"].map((uiPort) => boot({ uiPort })))]) {
    assert.equal(state.elements.open.disabled, true)
    assert.equal(state.elements.open.onclick, undefined)
    assert.ok(state.elements.status.textContent)
    assert.deepEqual(state.navigated, [])
  }
})

test("UI integration: entry exports a single plugin factory", async () => {
  const entry = await import("../index.mjs")
  assert.deepEqual(Object.entries(entry).filter(([, value]) => typeof value === "function").map(([key]) => key), ["KeyRuoPlugin"])
})

test("UI integration: fresh module imports and bare unit factory are listener-free", async (t) => {
  const count = forbidListen(t)
  t.mock.method(globalThis, "fetch", noNetwork)
  await import(new URL("src/redeem-ui.mjs?ui-contract-import", root).href)
  const fresh = await import(new URL("index.mjs?ui-contract-import", root).href)
  const plugin = await fresh.KeyRuoPlugin()
  assert.equal(plugin.provider.id, "keyruo")
  assert.equal(plugin._internal.uiError, "")
  assert.equal(count(), 0)
})

test("UI integration: ordinary factory calls without input.magpie never open a listener", async (t) => {
  const count = forbidListen(t)
  t.mock.method(globalThis, "fetch", noNetwork)
  for (const input of [undefined, null, {}, { magpie: false }, { directory: fakeDirectory }]) {
    const plugin = await KeyRuoPlugin(input, options({ ui: true }))
    assert.equal(plugin._internal.uiError, "")
    await assertProviderAndTools(plugin)
  }
  assert.equal(count(), 0)
})

test("UI integration: explicit ui:false keeps provider/tools and disables host listener", async (t) => {
  const count = forbidListen(t)
  t.mock.method(globalThis, "fetch", noNetwork)
  const plugin = await KeyRuoPlugin({ magpie: true, directory: fakeDirectory }, options({ ui: false }))
  await assertProviderAndTools(plugin)
  assert.equal(plugin._internal.uiError, "")
  assert.equal(count(), 0)
})

test("UI integration: host factory forwards default/custom ports and always binds loopback", async (t) => {
  const calls = []
  t.mock.method(globalThis, "fetch", noNetwork)
  t.mock.method(Server.prototype, "listen", function (port, host, callback) {
    calls.push({ port, host })
    queueMicrotask(callback)
    return this
  })
  t.mock.method(Server.prototype, "address", () => ({ address: "127.0.0.1", family: "IPv4", port: 3499 }))
  t.mock.method(Server.prototype, "unref", function () { return this })
  for (const extra of [{}, { uiPort: 35123 }]) {
    const plugin = await KeyRuoPlugin({ magpie: true }, options(extra))
    assert.equal(plugin._internal.uiError, "")
    await assertProviderAndTools(plugin)
  }
  // IPv4 loopback is the primary bind; the IPv6 loopback is a best-effort companion so a
  // client that resolves `localhost` to ::1 first does not see "拒绝连接" (BUG #548).
  assert.deepEqual(calls.filter(c => c.host === "127.0.0.1"), [{ port: 3499, host: "127.0.0.1" }, { port: 35123, host: "127.0.0.1" }])
  assert.deepEqual(calls.filter(c => c.host === "::1").map(c => c.port), [3499, 3499])
})

test("UI integration: listener startup failure is isolated from provider and redemption tools", async (t) => {
  let attempts = 0
  t.mock.method(globalThis, "fetch", noNetwork)
  t.mock.method(Server.prototype, "listen", function () {
    attempts++
    queueMicrotask(() => this.emit("error", Object.assign(new Error("synthetic UI bind failure"), { code: "EACCES" })))
    return this
  })
  const plugin = await KeyRuoPlugin({ magpie: true }, options())
  assert.equal(attempts, 1)
  assert.match(plugin._internal.uiError, /synthetic UI bind failure/)
  await assertProviderAndTools(plugin)
})

test("UI integration: invalid uiPort is reported without listening or breaking provider/tools", async (t) => {
  const count = forbidListen(t)
  t.mock.method(globalThis, "fetch", noNetwork)
  for (const uiPort of [-1, 65536, "not-a-port", 12.5, true, false, [], [3499], {}]) {
    const plugin = await KeyRuoPlugin({ magpie: true }, options({ uiPort }))
    assert.match(plugin._internal.uiError, /uiPort/)
    await assertProviderAndTools(plugin)
  }
  assert.equal(count(), 0)
})
