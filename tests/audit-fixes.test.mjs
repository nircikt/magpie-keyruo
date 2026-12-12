// Audit-fix regressions: D3 snapshot hygiene, D4 cancel propagation, D6 missing
// model -> 400, D7 unified empty-list semantics. Real source imports, injected
// fetch only, synthetic credentials — no real network, no real keys.
import { test } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync, readdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { KeyRuoPlugin } from "../index.mjs"
import { createKeyDirectory } from "../src/key-directory.mjs"
import { createCatalogReader } from "../src/catalog.mjs"
import { fetchApiKeys } from "../src/panel.mjs"
import { BASE, modelEntry } from "../src/provider.mjs"
import { isAbortError } from "../src/abort.mjs"

const key = (letter) => "sk-" + letter.repeat(32)
const C = key("c"), G = key("g")
const CLAUDE = "claude-audit-fixture"
const GPT = "gpt-audit-fixture"
const records = () => [
  { key: C, name: "anthropic-fixture", groupId: 11, groupName: "anthropic group", platform: "anthropic", rate: 1.5 },
  { key: G, name: "openai-fixture", groupId: 22, groupName: "openai group", platform: "openai", rate: 0.75 },
]
const panelAuth = (extra = {}) => ({
  type: "api", key: C, accountId: "fixture@example.test",
  metadata: { panelToken: "panel-fixture", panelLoginAt: 1, ...extra },
})
const auth = () => ({ type: "api", key: C, accountId: "fixture@example.test", metadata: { apiKeys: records() } })
const good = () => Response.json({ code: 0, data: records().map(r => ({ key: r.key, group: { platform: r.platform } })) })
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
const directory = (...ids) => ({ data: ids.map((id) => ({ id, name: id })) })
const hooks = (fetch) => KeyRuoPlugin({ client: {} }, { fetch, ui: false, readStore: () => ({}), panelTimeoutMs: 200, ttfbMs: 200 })
const tick = () => new Promise((r) => setImmediate(r))
const sha256 = (v) => createHash("sha256").update(String(v)).digest("hex")
const snapshotFiles = (dir) => readdirSync(dir).filter((n) => n.startsWith("keyruo-keys-"))

// ---- D3: snapshot hygiene ----

test("D3 re-login overwrites one stable per-account snapshot instead of orphaning plaintext keys", async () => {
  const storeDir = mkdtempSync(join(tmpdir(), "keyruo-audit-"))
  try {
    const dir = createKeyDirectory({ storeDir, fetchImpl: async () => good(), timeoutMs: 100 })
    assert.equal((await dir(panelAuth())).length, 2)
    assert.equal((await dir(panelAuth({ panelToken: "panel-rotated", panelLoginAt: 2 }))).length, 2)
    const files = snapshotFiles(storeDir)
    assert.equal(files.length, 1, `expected one snapshot, saw: ${files.join(", ")}`)
    assert.ok(files[0].startsWith("keyruo-keys-acct-"))
    assert.equal(files[0], `keyruo-keys-acct-${sha256("fixture@example.test")}.json`)
  } finally { rmSync(storeDir, { recursive: true, force: true }) }
})

test("D3 legacy generation-named snapshots holding this account's keys are removed after a successful fetch", async () => {
  const storeDir = mkdtempSync(join(tmpdir(), "keyruo-audit-"))
  try {
    const legacy = join(storeDir, `keyruo-keys-${"0".repeat(64)}.json`)
    const foreign = join(storeDir, `keyruo-keys-${"f".repeat(64)}.json`)
    writeFileSync(legacy, JSON.stringify({ identity: "old", keys: [{ key: C }, { key: G }] }))
    writeFileSync(foreign, JSON.stringify({ identity: "other", keys: [{ key: key("z") }] }))
    const dir = createKeyDirectory({ storeDir, fetchImpl: async () => good(), timeoutMs: 100 })
    await dir(panelAuth())
    const files = snapshotFiles(storeDir)
    assert.equal(files.includes(`keyruo-keys-${"0".repeat(64)}.json`), false, "own legacy orphan must be gone")
    assert.equal(files.includes(`keyruo-keys-${"f".repeat(64)}.json`), true, "foreign legacy file must be left alone")
  } finally { rmSync(storeDir, { recursive: true, force: true }) }
})

test("D3 snapshots of accounts deleted from the host file are pruned, live accounts keep theirs", async () => {
  const storeDir = mkdtempSync(join(tmpdir(), "keyruo-audit-"))
  try {
    const live = panelAuth()
    writeFileSync(join(storeDir, "plugin-auth.json"), JSON.stringify({ "keyruo#fixture": live }))
    const gone = join(storeDir, `keyruo-keys-acct-${sha256("gone@example.test")}.json`)
    const mine = join(storeDir, `keyruo-keys-acct-${sha256("fixture@example.test")}.json`)
    writeFileSync(gone, JSON.stringify({ identity: "gone", keys: [{ key: key("z") }] }))
    writeFileSync(mine, JSON.stringify({ identity: "stale", keys: [{ key: C }] }))
    const dir = createKeyDirectory({ storeDir, fetchImpl: async () => good(), timeoutMs: 100 })
    await dir(live)
    const files = snapshotFiles(storeDir)
    assert.equal(files.includes(`keyruo-keys-acct-${sha256("gone@example.test")}.json`), false)
    assert.equal(files.includes(`keyruo-keys-acct-${sha256("fixture@example.test")}.json`), true)
  } finally { rmSync(storeDir, { recursive: true, force: true }) }
})

// ---- D4: cancel propagation ----

test("D4 pre-aborted signal: key hydration throws AbortError with zero upstream packets", async () => {
  let calls = 0
  const dir = createKeyDirectory({ fetchImpl: async () => { calls++; return good() }, timeoutMs: 100 })
  const ctrl = new AbortController()
  ctrl.abort()
  await assert.rejects(dir(panelAuth(), { signal: ctrl.signal }), (e) => isAbortError(e))
  assert.equal(calls, 0)
})

test("D4 pre-aborted signal: catalog readMany throws AbortError with zero upstream packets", async () => {
  let calls = 0
  const catalog = createCatalogReader({
    fetchImpl: async () => { calls++; return json(directory(CLAUDE)) },
    endpoint: `${BASE}/models`,
    parse: (p) => Object.fromEntries(p.data.map(({ id }) => [id, modelEntry({ id }, { dynamic: true })])),
  })
  const ctrl = new AbortController()
  ctrl.abort()
  await assert.rejects(catalog.readMany(records(), { signal: ctrl.signal }), (e) => isAbortError(e))
  assert.equal(calls, 0)
})

test("D4 mid-flight cancel: cancelled waiter exits early, shared fetch survives, dedupe and cache stay intact", async () => {
  let calls = 0
  let release
  const gate = new Promise((r) => { release = r })
  const dir = createKeyDirectory({ fetchImpl: async () => { calls++; await gate; return good() }, timeoutMs: 5000 })
  const ctrl = new AbortController()
  const cancelled = dir(panelAuth(), { signal: ctrl.signal })
  await tick()
  const waiter = dir(panelAuth())          // piggybacks the same inflight work
  ctrl.abort()
  await assert.rejects(cancelled, (e) => isAbortError(e))
  release()
  assert.equal((await waiter).length, 2)
  assert.equal(calls, 1, "cancel must neither abort the shared fetch nor break dedupe")
  assert.equal((await dir(panelAuth())).length, 2)
  assert.equal(calls, 1, "successful shared result must be cached, not poisoned by the cancel")
})

test("D4 relay POST: abort during catalog resolution returns 499 with zero outbound POST", async () => {
  let posts = 0
  let release
  const gate = new Promise((r) => { release = r })
  let started
  const began = new Promise((r) => { started = r })
  const plugin = await hooks(async (input, init = {}) => {
    const method = String(init.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase()
    if (method === "POST") { posts++; return json({ choices: [] }) }
    started()
    await gate
    return json(directory(CLAUDE))
  })
  const loader = await plugin.auth.loader(async () => auth())
  const ctrl = new AbortController()
  const response = loader.fetch(`${BASE}/chat/completions`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: CLAUDE, messages: [] }), signal: ctrl.signal,
  })
  await began
  ctrl.abort()
  const res = await response
  assert.equal(res.status, 499)
  assert.equal((await res.json()).error.code, "request_cancelled")
  assert.equal(posts, 0)
  release()
})

test("D4 relay GET /models: abort during catalog fetch returns 499; the shared catalog still completes for the next caller", async () => {
  let calls = 0
  let release
  const gate = new Promise((r) => { release = r })
  let started
  const began = new Promise((r) => { started = r })
  const plugin = await hooks(async () => { calls++; started(); await gate; return json(directory(CLAUDE)) })
  const loader = await plugin.auth.loader(async () => auth())
  const ctrl = new AbortController()
  const first = loader.fetch(new Request(`${BASE}/models`, { signal: ctrl.signal }))
  await began
  ctrl.abort()
  const res = await first
  assert.equal(res.status, 499)
  release()
  const second = await loader.fetch(new Request(`${BASE}/models`))
  assert.equal(second.status, 200)
  const payload = await second.json()
  assert.deepEqual(payload.data.map((m) => m.id), [CLAUDE])
  assert.equal(calls, 2, "one shared fetch per key; the cancel must not restart or poison them")
})

// ---- D6: missing model is a client error ----

test("D6 completion-family POST without model returns 400 invalid_request with zero outbound POST", async () => {
  let posts = 0
  const plugin = await hooks(async (input, init = {}) => {
    const method = String(init.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase()
    if (method === "POST") { posts++; return json({ choices: [] }) }
    return json(directory(CLAUDE))
  })
  const loader = await plugin.auth.loader(async () => auth())
  for (const path of ["/chat/completions", "/completions", "/responses", "/messages"]) {
    for (const body of [JSON.stringify({ messages: [] }), JSON.stringify({ model: "  " }), ""]) {
      const res = await loader.fetch(`${BASE}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body })
      assert.equal(res.status, 400, `${path} body=${body || "(empty)"}`)
      assert.equal((await res.json()).error.code, "invalid_request")
    }
  }
  assert.equal(posts, 0)
})

// ---- D7: both empty-list shapes are authoritative ----

test("D7 fetchApiKeys treats bare [] and every wrapped empty list as an authoritative empty result", async () => {
  for (const data of [[], ...["items", "keys", "list", "records", "results"].map((k) => ({ [k]: [] }))]) {
    const r = await fetchApiKeys({ fetchImpl: async () => Response.json({ code: 0, data }), timeoutMs: 100 })
    assert.equal(r.ok, true, JSON.stringify(data))
    assert.deepEqual(r.keys, [])
    assert.equal(r.key, "")
  }
})