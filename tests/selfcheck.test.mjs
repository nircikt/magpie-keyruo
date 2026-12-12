// Skill self-check regressions. One test per real bug found in the 2026-12-12 full audit.
// ASCII-only on purpose (V16): CJK inside test names/assertions is what editors corrupt first.
// U2 rebuild strips compression headers / W2 Request merge + cancel short-circuit /
// V4 unlogged 401 header / O9 Retry-After / V15 files allowlist / tokenOf key-first / null args.
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { createRelay } from "../src/relay.mjs"
import { retryAfterSeconds, asApiError } from "../src/errors.mjs"
import { tokenOf } from "../src/auth.mjs"
import { KeyRuoPlugin } from "../index.mjs"


const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const mkRelay = (fetchImpl) => createRelay({
  fetchImpl,
  getAuth: async () => ({ type: "api", key: "k" }),
  tokenOf: (a) => a.key,
  getHeaders: () => ({ "user-agent": "test/1.0" }),
})

// ---- U2: a rebuilt 200 non-SSE response must drop compression headers ----
test("U2: rebuilt 200 non-SSE drops content-encoding/content-length, body intact", async () => {
  const payload = { code: 200, data: { ok: true } }
  const relay = mkRelay(async () => new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "content-type": "application/json", "content-encoding": "gzip", "content-length": "999" },
  }))
  const out = await relay("https://x/v1/chat/completions", { method: "POST", body: "{}" })
  assert.equal(out.status, 200)
  assert.equal(out.headers.get("content-encoding"), null, "content-encoding survived the rebuild (U2)")
  assert.equal(out.headers.get("content-length"), null, "content-length survived the rebuild (U2)")
  assert.deepEqual(await out.json(), payload)
})

// ---- W2: a Request input must merge init instead of short-circuiting ----
test("W2: Request input plus an aborted init signal -> 499 and zero upstream calls", async () => {
  let calls = 0
  const relay = mkRelay(async () => { calls++; return new Response("{}", { status: 200 }) })
  const ctrl = new AbortController()
  ctrl.abort()
  const req = new Request("https://x/v1/chat/completions", { method: "POST", body: "{}" })
  const out = await relay(req, { signal: ctrl.signal })
  assert.equal(out.status, 499, "a cancelled request was not short-circuited")
  assert.equal(calls, 0, "a cancelled request still hit upstream (billed)")
})

test("W2: init body overrides the Request body and reaches upstream", async () => {
  let seen = ""
  const relay = mkRelay(async (_url, init) => {
    seen = String(init?.body ?? "")
    return new Response('{"ok":true}', { status: 200, headers: { "content-type": "application/json" } })
  })
  const req = new Request("https://x/v1/chat/completions", { method: "POST", body: '{"old":1}' })
  const out = await relay(req, { method: "POST", body: '{"new":2}' })
  assert.equal(out.status, 200)
  assert.equal(seen, '{"new":2}', "init body override was dropped")
})

test("W2: a Request whose body is already consumed -> 400, not a raw TypeError", async () => {
  const relay = mkRelay(async () => new Response("{}", { status: 200 }))
  const req = new Request("https://x/v1/chat/completions", { method: "POST", body: "{}" })
  await req.text()
  const out = await relay(req, {})
  assert.equal(out.status, 400)
})

// ---- V4: unlogged loader must answer a real 401 with the sign-in header ----
test("V4: production unlogged loader.fetch -> 401 + expired header + sign_in_required", async () => {
  const hooks = await KeyRuoPlugin({ client: {} }, {})
  const loader = await hooks.auth.loader(async () => null)
  const res = await loader.fetch("https://x/v1/chat/completions", {})
  assert.equal(res.status, 401)
  assert.equal(res.headers.get("x-magpie-sign-in"), "expired", "missing X-Magpie-Sign-In header (V4)")
  assert.equal((await res.json()).error.code, "sign_in_required")
})

// ---- O9: 429 Retry-After parsing and upstream passthrough ----
test("O9: retryAfterSeconds parses robustly (numeric strings never reach Date.parse)", () => {
  assert.equal(retryAfterSeconds("12"), 12)
  assert.equal(retryAfterSeconds("120"), 60)
  assert.equal(retryAfterSeconds("0"), 60)
  assert.equal(retryAfterSeconds("-3"), 60)
  assert.equal(retryAfterSeconds("abc"), 60)
  assert.equal(retryAfterSeconds(null), 60)
  assert.equal(retryAfterSeconds(""), 60)
  const now = Date.parse("2026-12-12T00:00:00Z")
  assert.equal(retryAfterSeconds(new Date(now + 30_000).toUTCString(), now), 30)
  assert.equal(retryAfterSeconds(new Date(now - 30_000).toUTCString(), now), 60)
})

test("O9: asApiError defaults 429 retryAfter to 60 and honours the upstream value", () => {
  assert.equal(asApiError(429, {}).retryAfter, 60)
  assert.equal(asApiError(429, {}, { retryAfter: 12 }).retryAfter, 12)
})

test("O9: relay passes the upstream Retry-After through (12->12 / 120->60 / missing->60)", async () => {
  for (const [hdr, want] of [["12", "12"], ["120", "60"], [null, "60"]]) {
    const relay = mkRelay(async () => new Response('{"error":{"message":"rate limited"}}', {
      status: 429,
      headers: { "content-type": "application/json", ...(hdr ? { "retry-after": hdr } : {}) },
    }))
    const out = await relay("https://x/v1/chat/completions", { method: "POST", body: "{}" })
    assert.equal(out.status, 429)
    assert.equal(out.headers.get("retry-after"), want, `upstream RA=${hdr} should map to ${want}`)
  }
})

// ---- tokenOf: SKILL section 1 rule 5 says key wins; an empty key must not mask access ----
test("tokenOf: key wins, and an empty key falls back to access", () => {
  assert.equal(tokenOf({ key: "K", access: "A" }), "K")
  assert.equal(tokenOf({ key: "", access: "A" }), "A")
  assert.equal(tokenOf({ access: "A" }), "A")
  assert.equal(tokenOf({ key: "K" }), "K")
  assert.equal(tokenOf(null), "")
})

// ---- V15: the files allowlist must carry the self-check and regression assets ----
test("V15: files includes tests and scripts, excludes the release tool", () => {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
  assert.ok(pkg.files.includes("tests"), "files is missing tests (regressions cannot run after install)")
  assert.ok(pkg.files.some((f) => f === "scripts" || f.startsWith("scripts/")), "files is missing the self-check")
  assert.ok(!pkg.files.some((f) => f.includes("verify-release")), "the release tool must not be packaged")
})

// ---- null args: a default of `= {}` only covers undefined, not null ----
test("null args: hooks must not throw a raw TypeError when handed null", async () => {
  // usage 必须注入 stub + 短超时：否则 null 参数测试会真打 api.keyruo.com 并等满 15s。
  const hooks = await KeyRuoPlugin({ client: {} }, {
    fetch: async () => new Response(JSON.stringify({ isValid: true }), { status: 200, headers: { "content-type": "application/json" } }),
    usageTimeoutMs: 50,
  })
  await assert.doesNotReject(() => hooks.config(null), "config(null) throwing would kill host startup")
  await assert.doesNotReject(
    () => hooks.auth.usage(async () => ({ type: "api", key: "k" }), {}, null),
    "usage third arg null must not throw while destructuring",
  )
  await assert.doesNotReject(
    () => hooks.provider.models({}, null),
    "provider.models second arg null must not throw while destructuring",
  )
  const loader = await hooks.auth.loader()
  const res = await loader.fetch("https://x/v1/chat/completions", {})
  assert.equal(res.status, 401, "a non-function getAuth should yield an explicit 401")

})