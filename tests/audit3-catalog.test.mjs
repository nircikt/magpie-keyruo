// audit3: catalog / key-directory / keys / errors / mask / provider / index assembly.
// Bug probes first (each was RED against e993d21 before the fix), then green
// matrix regressions for items checked and judged NOT bugs. ASCII test names on
// purpose (V16). Real source imports, injected fetch only, synthetic credentials.
import { test } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { KeyRuoPlugin } from "../index.mjs"
import { createCatalogReader } from "../src/catalog.mjs"
import { createKeyDirectory } from "../src/key-directory.mjs"
import { apiKeyRecords, chooseKey, modelOfBody } from "../src/keys.mjs"
import { asApiError, errorResponseOf, retryAfterSeconds } from "../src/errors.mjs"
import { maskCode, scrubCode, scrubValue } from "../src/mask.mjs"
import { modelsForProvider } from "../src/provider.mjs"

const key = (letter) => "sk-" + letter.repeat(32)
const C = key("c"), G = key("g")
const jsonRes = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { "content-type": "application/json" },
})
const sha256 = (v) => createHash("sha256").update(String(v ?? "")).digest("hex")
const hooks = (fetch) => KeyRuoPlugin({ client: {} }, { fetch, ui: false, panelTimeoutMs: 200, ttfbMs: 200 })

// ---- A3-1 mask: "$" in the kept prefix/suffix must not expand as a replacement pattern ----
// maskCode keeps head/tail of long codes; when those contain $& / $` / $', the regex
// scrub round used String.replace(mask) and re-inserted the MATCHED code text ($&)
// or surrounding text ($`/$'), leaking the code core the scrub was supposed to remove.
test("A3-1 mask: scrubCode replacement does not expand $& (code core must not survive)", () => {
  const code = "$&ABCDEFGHIJ"                       // 12 chars -> mask "$&***IJ"
  assert.equal(maskCode(code), "$&***IJ")
  const out = scrubCode("x $&abcdefghij y", code)   // case variant hits the regex round
  assert.doesNotMatch(out, /abcdefghij/i, `code core leaked through $& expansion: ${out}`)
  assert.ok(out.includes("$&***IJ"), `literal mask expected: ${out}`)
})

test("A3-1 mask: scrubCode replacement does not expand $` (no surrounding-text injection)", () => {
  const code = "ABCDEFGHIJK$`"                      // 13 chars -> mask "AB***$`"
  const out = scrubCode("pre abcdefghijk post", code)
  assert.equal(out, "pre AB***$` post")
})

// ---- A3-2 errors: object-valued message must not String() into [object Object] ----
test("A3-2 errors: object message keeps its text (diagnostics not lost)", () => {
  const e = asApiError(503, { message: { text: "upstream busy" } })
  assert.equal(e.status, 503)
  assert.match(e.message, /upstream busy/)
  assert.doesNotMatch(e.message, /\[object Object\]/)
})

test("A3-2 errors: object message wording still classifies (credit zh text -> 429)", () => {
  const e = asApiError(200, { message: { zh: "余额不足，请充值" } })
  assert.equal(e.status, 429)
  assert.match(e.message, /余额不足/)
})

test("A3-2 errors: a usable nested error.message wins over an unusable top-level message", () => {
  const e = asApiError(503, { message: {}, error: { message: "real reason" } })
  assert.match(e.message, /real reason/)
})

// ---- A3-3 errors: nested code objects must be unwrapped, not String()ed ----
// auth.mjs B8 already proved {code:{code:...}} is a real upstream shape; asApiError
// still String()ed it, so ads_required was missed and the fallback code field was garbage.
test("A3-3 errors: nested {code:{code:ads_required}} -> 403 ads_required", () => {
  const e = asApiError(200, { code: { code: "ads_required" }, message: "watch ads" })
  assert.equal(e.status, 403)
  assert.equal(e.code, "ads_required")
})

test("A3-3 errors: fallback code field is the unwrapped string, never [object Object]", () => {
  const e = asApiError(400, { code: { code: "bad_request" }, message: "bad" })
  assert.equal(e.status, 400)
  assert.equal(e.code, "bad_request")
})

// ---- A3-4 index catalog parse: one malformed row must not sink the whole directory ----
test("A3-4 catalog parse: null/invalid-id rows are skipped, live rows survive", async () => {
  const stub = async (url) => {
    assert.ok(String(url).endsWith("/models"))
    return jsonRes({ data: [null, { id: "claude-live-fixture", name: "Live" }, { id: 123 }, { id: "   " }, "junk", { id: "gpt-live-fixture" }] })
  }
  const plugin = await hooks(stub)
  const models = await plugin.provider.models({}, { auth: { type: "api", key: C } })
  assert.ok(models["claude-live-fixture"], "one bad row sank the whole live directory")
  assert.ok(models["gpt-live-fixture"])
  assert.equal(models["123"], undefined)
  assert.equal(Object.hasOwn(models, "   "), false)
})

test("A3-4 catalog parse: prototype-name ids get no inherited static base (constructor name)", async () => {
  const stub = async () => jsonRes({ data: [{ id: "constructor" }, { id: "__proto__" }] })
  const plugin = await hooks(stub)
  const models = await plugin.provider.models({}, { auth: { type: "api", key: C } })
  assert.equal(Object.hasOwn(models, "constructor"), true)
  assert.equal(models.constructor.name, "constructor", "inherited Object.name leaked into the entry")
  assert.equal(models.constructor.api.id, "constructor")
  assert.equal(Object.hasOwn(models, "__proto__"), true)
  assert.equal(models.__proto__.id, "__proto__")
  assert.equal(({}).id, undefined, "Object.prototype must stay untouched")
})

// ---- A3-5 key-directory: stale inflight work must not overwrite a newer snapshot ----
test("A3-5 key snapshot: older inflight fetch cannot overwrite a newer login's snapshot", async () => {
  const storeDir = mkdtempSync(join(tmpdir(), "keyruo-audit3-"))
  try {
    const auth1 = { type: "api", key: C, accountId: "fx@example.test", metadata: { panelToken: "t1", panelLoginAt: 1 } }
    const auth2 = { type: "api", key: C, accountId: "fx@example.test", metadata: { panelToken: "t2", panelLoginAt: 2 } }
    const identityOf = (a) => sha256(JSON.stringify([a.key, a.metadata.panelToken, a.metadata.panelLoginAt, a.metadata.apiKeys]))
    let release
    const gate = new Promise((r) => { release = r })
    const dir = createKeyDirectory({
      storeDir, timeoutMs: 5000,
      fetchImpl: async (_url, init) => {
        if (init.headers.authorization === "Bearer t1") {
          await gate
          return jsonRes({ code: 0, data: [{ key: C, group: { platform: "anthropic" } }] })
        }
        return jsonRes({ code: 0, data: [{ key: G, group: { platform: "openai" } }] })
      },
    })
    const p1 = dir(auth1)                 // old login's fetch stalls inflight
    assert.equal((await dir(auth2)).length, 1)   // re-login completes and writes its snapshot
    release()
    assert.equal((await p1).length, 1)    // stale work still answers its own caller
    const file = join(storeDir, `keyruo-keys-acct-${sha256("fx@example.test")}.json`)
    const data = JSON.parse(readFileSync(file, "utf8"))
    assert.equal(data.identity, identityOf(auth2), "stale inflight work overwrote the newer generation snapshot")
    assert.deepEqual(data.keys.map((r) => r.key), [G])
  } finally { rmSync(storeDir, { recursive: true, force: true }) }
})

// ---- A3-6 usage: object message must not surface as [object Object] ----
test("A3-6 usage: 503 with object message keeps readable diagnostics", async () => {
  const plugin = await hooks(async () => jsonRes({ message: { text: "maintenance window" } }, 503))
  const u = await plugin.auth.usage(async () => ({ type: "api", key: C }), {}, { timeoutMs: 200 })
  assert.match(u.error, /maintenance window/)
  assert.doesNotMatch(u.error, /\[object Object\]/)
  assert.equal(u.signIn, "kept")   // 5xx never marks the account expired
})

// ================= checked, judged NOT bugs: green matrix regressions =================

test("A3-M keys: modelOfBody survives null/non-object/array/malformed bodies", () => {
  for (const body of [null, undefined, 123, {}, [], "", "not json", "null", "[]", "[1,2]", '{"model":{}}', '{"model":123}', '{"model":null}', '"str"'])
    assert.equal(modelOfBody(body), "", `body=${String(body)}`)
  assert.equal(modelOfBody('{"model":" gpt-x "}'), "gpt-x")
})

test("A3-M keys: apiKeyRecords drops malformed rows without sinking the list", () => {
  const out = apiKeyRecords({ key: C, metadata: { apiKeys: [null, "junk", { key: G, platform: " OPENAI ", rate: "0.75" }, { key: "sk-short" }] } })
  assert.deepEqual(out.map((r) => r.key), [C, G])
  assert.equal(out[1].platform, "openai")
  assert.equal(out[1].rate, null)   // string rate is not a finite number
})

test("A3-M keys: chooseKey honours measured ownership only within the account list", () => {
  const records = [{ key: C, platform: "anthropic" }, { key: G, platform: "openai" }]
  assert.equal(chooseKey(records, "gpt-x", C), C)          // measured owner wins over prefix guess
  assert.equal(chooseKey(records, "gpt-x", key("z")), G)   // foreign owner ignored, platform match
  assert.equal(chooseKey(records, "opaque-x"), "")         // multi-key unknown ownership: no guess
  assert.equal(chooseKey([{ key: C, platform: "" }], "opaque-x"), C) // single legacy key passthrough
})

test("A3-M errors: status normalization 0/NaN/<400 -> 502 at the response edge", () => {
  for (const status of [0, NaN, 200, 399]) {
    const res = errorResponseOf(asApiError(status, {}))
    assert.equal(res.status, 502, `status=${String(status)}`)
  }
  assert.equal(asApiError(499, {}).status, 499)
  assert.equal(asApiError(504, {}).status, 504)
})

test("A3-M errors: retryAfterSeconds edge values stay clamped and defaulted", () => {
  assert.equal(retryAfterSeconds("0.4"), 1)
  assert.equal(retryAfterSeconds(" 12 "), 12)
  assert.equal(retryAfterSeconds("1e3"), 60)
  assert.equal(retryAfterSeconds("+5"), 60)
  assert.equal(retryAfterSeconds("999"), 60)
})

test("A3-M catalog: empty directory is a failure, not a cached success; short TTL then retry", async () => {
  let calls = 0
  const reader = createCatalogReader({
    fetchImpl: async () => { calls++; return jsonRes({ data: [] }) },
    endpoint: "https://x/v1/models",
    parse: (p) => Object.fromEntries(p.data.map((m) => [m.id, m])),
  })
  assert.deepEqual(await reader.read(C), modelsForProvider())
  assert.deepEqual(await reader.read(C), modelsForProvider())
  assert.equal(calls, 1, "failure short TTL must suppress the retry")
  await reader.read(C, { force: true })
  assert.equal(calls, 2, "force must bypass the failure cache")
  const many = await reader.readMany([{ key: C }, { key: G }])
  assert.equal(many.owners.size, 0, "fallback carries no fabricated ownership")
})

test("A3-M mask: short codes fully masked; scrubValue survives cycles and depth", () => {
  assert.equal(maskCode("ABC"), "******")
  assert.equal(maskCode("ABCDEFGH"), "******")
  assert.equal(maskCode({}), "")
  const cyclic = { note: "code KR-ABCD-1234 here" }
  cyclic.self = cyclic
  let out
  assert.doesNotThrow(() => { out = scrubValue(cyclic, "KR-ABCD-1234") })
  assert.doesNotMatch(out.note, /KR-ABCD-1234/)
})