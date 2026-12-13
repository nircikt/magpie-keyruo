// Multi-key regressions: real source imports, synthetic credentials, injected fetch only.
import { test } from "node:test"
import assert from "node:assert/strict"
import { KeyRuoPlugin } from "../index.mjs"
import { createCatalogReader } from "../src/catalog.mjs"
import { pickApiKey, pickApiKeys, panelSignIn, PANEL_BASE, PANEL_UA } from "../src/panel.mjs"
import { BASE, modelEntry, modelsForProvider } from "../src/provider.mjs"

// Assemble valid long sk keys so repository secret scanning also stays useful.
const key = (letter) => "sk-" + letter.repeat(32)
const C = key("c"), G = key("g"), B = key("b"), D = key("d")
const CLAUDE = "claude-multikey-fixture"
const GPT = "gpt-6.1-sol"
const OPAQUE = "private-shared-fixture"
const record = (secret, platform, rate = 1) => ({
  key: secret, name: `${platform}-fixture`, groupId: platform === "anthropic" ? 11 : 22,
  groupName: `${platform} group`, platform, rate,
})
const records = () => [record(C, "anthropic", 1.5), record(G, "openai", 0.75)]
const auth = (list = records(), extra = {}) => ({
  type: "api", key: list[0].key, accountId: "fixture@example.test",
  metadata: { apiKeys: list, ...extra },
})
const panelItems = () => records().map((r) => ({
  key: r.key, name: r.name, status: "active",
  group: { id: r.groupId, name: r.groupName, platform: r.platform, rate_multiplier: r.rate },
}))
const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { "content-type": "application/json" },
})
const envelope = (data) => ({ code: 0, message: "success", data })
const directory = (...ids) => ({ data: ids.map((id) => ({ id, name: id })) })
const callOf = (input, init = {}) => ({
  url: String(input instanceof Request ? input.url : input),
  method: String(init.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase(),
  authorization: new Headers(init.headers ?? (input instanceof Request ? input.headers : {})).get("authorization"),
  body: init.body,
})
const hooks = (fetch) => KeyRuoPlugin({ client: {} }, {
  fetch, ui: false, readStore: () => ({}), panelTimeoutMs: 200, ttfbMs: 200,
})
const chat = (loader, model, extra = {}) => loader.fetch(`${BASE}/chat/completions`, {
  method: "POST", headers: { "content-type": "application/json", authorization: "Bearer host-placeholder" },
  body: JSON.stringify({ model, messages: [{ role: "user", content: "fixture" }], ...extra }),
})
const reader = (fetchImpl) => createCatalogReader({
  fetchImpl, endpoint: `${BASE}/models`,
  parse: (payload) => Object.fromEntries(payload.data.map(({ id }) => [id, modelEntry({ id }, { dynamic: true })])),
})

// 真实上游现状：OpenAI 专线只收 /v1/responses（流式），anthropic 专线仍走 chat/completions。
const sse = (text) => new Response(text, { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } })
const responsesStream = (model) => [
  { type: "response.created", response: { id: "resp_fixture", model } },
  { type: "response.output_text.delta", delta: "fixture" },
  { type: "response.completed", response: { status: "completed", usage: { input_tokens: 1, output_tokens: 1 } } },
].map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("")

function upstream(catalogs, { postStatus = 200, postBody = { choices: [] } } = {}) {
  const calls = []
  const fetch = async (input, init = {}) => {
    const call = callOf(input, init)
    calls.push(call)
    if (call.url === `${BASE}/models`) {
      assert.equal(call.method, "GET")
      const token = call.authorization?.replace(/^Bearer /, "")
      assert.ok(Object.hasOwn(catalogs, token), "catalog used a foreign or placeholder credential")
      const data = catalogs[token]
      if (typeof data === "number") return json({ message: "fixture catalog failure" }, data)
      return json(directory(...data))
    }
    // OpenAI 专线：relay 会把 chat 请求翻成 /responses 并强制流式。
    if (call.url === `${BASE}/responses`) {
      assert.equal(call.method, "POST")
      if (postStatus !== 200) return json(postBody, postStatus)
      const model = JSON.parse(call.body).model
      return sse(responsesStream(model))
    }
    assert.equal(call.url, `${BASE}/chat/completions`, "unexpected endpoint; no network fallback")
    assert.equal(call.method, "POST")
    return json(postBody, postStatus)
  }
  return { fetch, calls, posts: () => calls.filter((c) => c.method === "POST") }
}

test("multikey panel: picks both valid groups with normalized metadata and keeps old first-key helper", () => {
  const items = panelItems()
  items[0].key = ` ${C} `
  items[0].group.id = "11"
  items[0].group.platform = " ANTHROPIC "
  items[0].group.rate_multiplier = "1.5"
  for (const shape of [items, ...["items", "keys", "list", "records", "results"].map((k) => ({ [k]: items }))]) {
    assert.deepEqual(pickApiKeys(shape), records())
    assert.equal(pickApiKey(shape), C)
  }
})

test("multikey panel: invalid, masked, disabled/inactive/revoked and duplicate keys are filtered", () => {
  const bad = [
    null, "not-a-record", {}, { key: "sk-short" }, { key: "not-a-key" },
    { key: "sk-" + "*".repeat(32) }, { key: key("x"), status: "disabled" },
    { key: key("y"), state: "INACTIVE" }, { key: key("z"), status: "revoked" },
    { key: key("e"), status: "expired" }, { key: key("f"), status: "deleted" },
    { key: key("h"), is_active: false }, { key: key("i"), isActive: false },
    { key: key("j"), active: false },
  ]
  assert.deepEqual(pickApiKeys({ items: [...bad, ...panelItems(), panelItems()[0]] }), records())
  assert.deepEqual(pickApiKeys(null), [])
  assert.deepEqual(pickApiKeys({ items: "broken" }), [])
  assert.equal(pickApiKey({ items: bad }), "")
})

test("multikey panel: login retains both groups in metadata.apiKeys without storing password", async () => {
  const calls = []
  const password = "fixture-password-only"
  const out = await panelSignIn({
    inputs: { email: "fixture@example.test", password }, timeoutMs: 200,
    fetchImpl: async (input, init) => {
      const call = callOf(input, init)
      calls.push(call)
      assert.equal(new Headers(init.headers).get("user-agent"), PANEL_UA)
      if (call.url === `${PANEL_BASE}/api/v1/auth/login`) {
        assert.equal(call.method, "POST")
        assert.equal(JSON.parse(call.body).password, password)
        return json(envelope({ access_token: "fixture-panel-token", refresh_token: "fixture-refresh", user: { id: 42 } }))
      }
      assert.equal(call.url, `${PANEL_BASE}/api/v1/keys`)
      assert.equal(call.method, "GET")
      assert.equal(call.authorization, "Bearer fixture-panel-token")
      return json(envelope({ items: panelItems() }))
    },
  })
  assert.equal(out.type, "success")
  assert.equal(out.key, C)
  assert.deepEqual(out.metadata.apiKeys, records())
  assert.equal(out.metadata.panelToken, "fixture-panel-token")
  assert.equal(calls.length, 2)
  assert.equal(JSON.stringify(out).includes(password), false)
})

test("multikey catalog: merges live directories, assigns real owners, applies group rates and caches per key", async () => {
  const stub = upstream({ [C]: [CLAUDE], [G]: [GPT] })
  const catalog = reader(stub.fetch)
  const out = await catalog.readMany(records())
  assert.deepEqual(Object.keys(out.models).sort(), [CLAUDE, GPT].sort())
  assert.ok(out.owners instanceof Map)
  assert.deepEqual([...out.owners], [[CLAUDE, C], [GPT, G]])
  assert.equal(out.models[CLAUDE].rate, 1.5)
  assert.equal(out.models[GPT].rate, 0.75)
  assert.equal(out.models[CLAUDE].toolcall, true)
  await catalog.readMany(records())
  assert.equal(stub.calls.length, 2, "each successful per-key directory should be cached")
})

test("multikey catalog: duplicate model ownership is deterministic and stays with the first real directory", async () => {
  const catalog = reader(upstream({ [C]: [OPAQUE], [G]: [OPAQUE, GPT] }).fetch)
  const out = await catalog.readMany(records())
  assert.equal(out.owners.get(OPAQUE), C)
  assert.equal(out.owners.get(GPT), G)
  assert.equal(Object.keys(out.models).length, 2)
})

test("multikey catalog: a failed group creates neither a static GPT model nor a fabricated owner", async () => {
  const stub = upstream({ [C]: [CLAUDE], [G]: 503 })
  const out = await reader(stub.fetch).readMany(records())
  assert.deepEqual(Object.keys(out.models), [CLAUDE])
  assert.deepEqual([...out.owners], [[CLAUDE, C]])
  assert.equal(out.models[GPT], undefined)
  assert.equal(out.owners.has(GPT), false)
})

test("multikey catalog: all failures retain static display fallback with an empty ownership map", async () => {
  const out = await reader(upstream({ [C]: 503, [G]: 502 }).fetch).readMany(records())
  assert.deepEqual(out.models, modelsForProvider())
  assert.ok(out.owners instanceof Map)
  assert.equal(out.owners.size, 0, "fallback entries are display data, not measured ownership")
})

test("multikey provider + loader: both live catalogs appear and each POST has its owning Authorization", async () => {
  const stub = upstream({ [C]: [CLAUDE], [G]: [GPT] })
  const plugin = await hooks(stub.fetch)
  const account = auth()
  const models = await plugin.provider.models({}, { auth: account })
  assert.deepEqual(Object.keys(models).sort(), [CLAUDE, GPT].sort())
  const loader = await plugin.auth.loader(async () => account)
  for (const id of [CLAUDE, GPT]) {
    const response = await chat(loader, id)
    assert.equal(response.status, 200)
    await response.text()
  }
  assert.deepEqual(stub.posts().map((c) => c.authorization), [`Bearer ${C}`, `Bearer ${G}`])
  assert.deepEqual(stub.posts().map((c) => JSON.parse(c.body).model), [CLAUDE, GPT])
})

test("multikey loader GET /models: returns the union of both directories in OpenAI list shape", async () => {
  const stub = upstream({ [C]: [CLAUDE], [G]: [GPT] })
  const plugin = await hooks(stub.fetch)
  const loader = await plugin.auth.loader(async () => auth())
  const response = await loader.fetch(new Request(`${BASE}/models`, {
    headers: { authorization: "Bearer host-placeholder" },
  }))
  assert.equal(response.status, 200)
  const payload = await response.json()
  assert.equal(payload.object, "list")
  assert.deepEqual(payload.data.map((m) => m.id).sort(), [CLAUDE, GPT].sort())
  assert.equal(stub.posts().length, 0)
  assert.deepEqual(stub.calls.map((c) => c.authorization).sort(), [`Bearer ${C}`, `Bearer ${G}`].sort())
})

test("multikey cold loader: measures ownership without provider.models; live ownership overrides platform guesses", async () => {
  // Deliberately cross the familiar prefix with the group label: only /models is authoritative.
  const actual = "gpt-measured-on-anthropic-fixture"
  const stub = upstream({ [C]: [actual], [G]: [GPT] })
  const plugin = await hooks(stub.fetch)
  const loader = await plugin.auth.loader(async () => auth())
  const response = await chat(loader, actual)
  assert.equal(response.status, 200)
  await response.text()
  assert.equal(stub.posts().length, 1)
  assert.equal(stub.posts()[0].authorization, `Bearer ${C}`)
  assert.equal(stub.calls.some((c) => c.url === `${BASE}/models` && c.authorization === `Bearer ${C}`), true)
})

test("multikey account isolation: same model ID uses each account's own measured key on alternating requests", async () => {
  const stub = upstream({ [C]: [CLAUDE], [G]: [OPAQUE], [B]: ["account-b-only"], [D]: [OPAQUE] })
  const plugin = await hooks(stub.fetch)
  const a = auth()
  const b = { ...auth([record(B, "anthropic"), record(D, "openai")]), accountId: "second@example.test" }
  const [am, bm] = await Promise.all([plugin.provider.models({}, { auth: a }), plugin.provider.models({}, { auth: b })])
  assert.equal(am["account-b-only"], undefined)
  assert.equal(bm[CLAUDE], undefined)
  const [al, bl] = await Promise.all([plugin.auth.loader(async () => a), plugin.auth.loader(async () => b)])
  for (const loader of [al, bl, al]) {
    const response = await chat(loader, OPAQUE)
    assert.equal(response.status, 200)
    await response.text()
  }
  assert.deepEqual(stub.posts().map((c) => c.authorization), [`Bearer ${G}`, `Bearer ${D}`, `Bearer ${G}`])
})

test("multikey legacy panel account: provider.models fetches all keys using panelToken without another login", async () => {
  const stub = upstream({ [C]: [CLAUDE], [G]: [GPT] })
  let keyGets = 0
  const plugin = await hooks(async (input, init) => {
    const call = callOf(input, init)
    if (call.url === `${PANEL_BASE}/api/v1/keys`) {
      keyGets++
      assert.equal(call.method, "GET")
      assert.equal(call.authorization, "Bearer legacy-panel-token")
      return json(envelope({ items: panelItems() }))
    }
    return stub.fetch(input, init)
  })
  const account = { type: "api", key: C, metadata: { panelToken: "legacy-panel-token", panelUa: PANEL_UA } }
  const before = JSON.stringify(account)
  const models = await plugin.provider.models({}, { auth: account })
  assert.deepEqual(Object.keys(models).sort(), [CLAUDE, GPT].sort())
  const loader = await plugin.auth.loader(async () => account)
  const response = await chat(loader, GPT)
  assert.equal(response.status, 200)
  await response.text()
  assert.ok(keyGets >= 1)
  assert.equal(stub.posts()[0].authorization, `Bearer ${G}`)
  assert.equal(JSON.stringify(account), before, "legacy upgrade must not mutate host credential objects")
})

test("multikey legacy cold loader: panelToken discovers the second key even without a prior model refresh", async () => {
  const stub = upstream({ [C]: [CLAUDE], [G]: [GPT] })
  const panelCalls = []
  const plugin = await hooks(async (input, init) => {
    const call = callOf(input, init)
    if (call.url === `${PANEL_BASE}/api/v1/keys`) {
      panelCalls.push(call)
      assert.equal(call.authorization, "Bearer legacy-cold-token")
      return json(envelope({ items: panelItems() }))
    }
    return stub.fetch(input, init)
  })
  const account = { type: "api", key: C, metadata: { panelToken: "legacy-cold-token", panelUa: PANEL_UA } }
  const loader = await plugin.auth.loader(async () => account)
  const response = await chat(loader, GPT)
  assert.equal(response.status, 200)
  await response.text()
  assert.ok(panelCalls.length >= 1)
  assert.ok(panelCalls.every((c) => c.method === "GET"))
  assert.equal(stub.posts()[0].authorization, `Bearer ${G}`)
})

test("multikey failure routing: failed first catalog never steals the successful GPT group's POST", async () => {
  const stub = upstream({ [C]: 503, [G]: [GPT] })
  const plugin = await hooks(stub.fetch)
  const account = auth()
  const models = await plugin.provider.models({}, { auth: account })
  assert.deepEqual(Object.keys(models), [GPT])
  const loader = await plugin.auth.loader(async () => account)
  const response = await chat(loader, GPT)
  assert.equal(response.status, 200)
  await response.text()
  assert.deepEqual(stub.posts().map((c) => c.authorization), [`Bearer ${G}`])
})

test("multikey POST 503: preserves upstream status/message with one POST and no alternate-key retry", async () => {
  const stub = upstream({ [C]: [CLAUDE], [G]: [GPT] }, {
    postStatus: 503, postBody: { message: "fixture upstream maintenance" },
  })
  const plugin = await hooks(stub.fetch)
  const loader = await plugin.auth.loader(async () => auth())
  const response = await chat(loader, GPT)
  assert.equal(response.status, 503)
  assert.equal((await response.json()).error.message, "fixture upstream maintenance")
  assert.deepEqual(stub.posts().map((c) => c.authorization), [`Bearer ${G}`])
})

test("multikey unknown model: no measured owner or platform match gives 404 with zero outbound POST", async () => {
  const stub = upstream({ [C]: [CLAUDE], [G]: [GPT] })
  const plugin = await hooks(stub.fetch)
  const loader = await plugin.auth.loader(async () => auth())
  const response = await chat(loader, "unknown-private-fixture")
  assert.equal(response.status, 404)
  assert.equal((await response.json()).error.code, "model_unavailable")
  assert.equal(stub.posts().length, 0)
})

test("multikey single-key compatibility: key/access legacy accounts can still POST when catalog is unavailable", async () => {
  for (const field of ["key", "access"]) {
    const stub = upstream({ [C]: 503 })
    const plugin = await hooks(stub.fetch)
    const account = { type: "api", [field]: C }
    const loader = await plugin.auth.loader(async () => account)
    const response = await chat(loader, "legacy-custom-fixture")
    assert.equal(response.status, 200)
    await response.text()
    assert.deepEqual(stub.posts().map((c) => c.authorization), [`Bearer ${C}`])
  }
})
