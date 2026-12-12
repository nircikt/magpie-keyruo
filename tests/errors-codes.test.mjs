import { test } from "node:test"
import assert from "node:assert/strict"
import { asApiError, errorResponseOf, isAuthCode, isCreditCode, isModelCode } from "../src/errors.mjs"
import { KeyRuoPlugin } from "../index.mjs"

const jsonRes = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { "content-type": "application/json" },
})
const mkHooks = (stub) => KeyRuoPlugin({ client: {} }, { fetch: stub })

test("KR errors: 401 auth codes => session_expired; other 401 => sign_in_required", () => {
  for (const code of ["API_KEY_REQUIRED", "INVALID_API_KEY", "API_KEY_DISABLED"]) {
    assert.equal(isAuthCode(code), true, code)
    const e = asApiError(401, { code })
    assert.equal(e.status, 401)
    assert.equal(e.code, "session_expired")
  }
  const e = asApiError(401, { code: "SOMETHING_ELSE" })
  assert.equal(e.status, 401)
  assert.equal(e.code, "sign_in_required")
})

test("KR errors: 429 credit wording includes brokeWords and retry-after", () => {
  for (const code of ["INSUFFICIENT_BALANCE", "API_KEY_QUOTA_EXHAUSTED"]) {
    assert.equal(isCreditCode(code), true, code)
    const e = asApiError(200, { code, message: "no credit" })
    assert.equal(e.status, 429)
    assert.match(e.message, /余额不足/)
    const res = errorResponseOf(e)
    assert.equal(res.headers.get("retry-after"), "60")
  }
  const rate = asApiError(429, { code: "RATE_LIMIT_EXCEEDED", message: "slow down" }, { retryAfter: 12 })
  assert.equal(rate.status, 429)
  assert.match(rate.message, /限流|rate/)
  assert.equal(errorResponseOf(rate).headers.get("retry-after"), "12")
})

test("KR errors: model codes keep old model-level regex", () => {
  assert.equal(isModelCode("MODEL_NOT_FOUND"), true)
  assert.equal(isModelCode("", "模型不支持"), true)
  assert.equal(isAuthCode("", "model requires premium token"), false)
  assert.equal(isCreditCode("insufficient_scope"), false)
})

test("KR catalog: display_name trim-pick beats name", async () => {
  const hooks = await mkHooks(async () => jsonRes({ data: [{ id: "gpt-6.1-sol", display_name: "  New Name  ", name: "Old" }] }))
  assert.equal(hooks.provider.id, "keyruo")
  const models = await hooks.provider.models({}, { auth: { type: "api", key: "k-live" } })
  assert.equal(models["gpt-6.1-sol"].name, "New Name")
})

test("KR catalog: 空串/非字符串 display_name 回退 name，name 空再回退静态名", async () => {
  const hooks = await mkHooks(async () => jsonRes({ data: [
    { id: "gpt-6.1-sol", display_name: "   ", name: "From Name" },
    { id: "other", display_name: 123, name: "" },
  ] }))
  const models = await hooks.provider.models({}, { auth: { type: "api", key: "k-live" } })
  assert.equal(models["gpt-6.1-sol"].name, "From Name")
  // 静态表没有 other：name 全空时回退 id，绝不拼出 "undefined"
  assert.equal(models.other.name, "other")
  assert.equal(models["gpt-6.1-sol"].id, "gpt-6.1-sol")
  assert.equal(models["gpt-6.1-sol"].api.id, "gpt-6.1-sol")
})
