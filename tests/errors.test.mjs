// 错误映射四类必测：模型级 / 账号级 / 额度 / 服务端
import { test } from "node:test"
import assert from "node:assert/strict"
import { asApiError, errorResponseOf } from "../src/errors.mjs"

test("模型级错误码 → 404，绝不标账号", () => {
  const e = asApiError(200, { code: "model_unavailable", message: "model not entitled" })
  assert.equal(e.status, 404)
  assert.notEqual(e.code, "session_expired")
})

test("泛化 token 文案不误判为 401（F2 回归）", () => {
  const e = asApiError(200, { code: "ok", message: "model requires premium token" })
  assert.notEqual(e.status, 401, "模型 premium token 文案不能被判成登录失效")
})

// F3「成功信封 code:200/success 不当错误」由 runtime.test.mjs 通过真实 createRelay
// 的 sniffBusinessError 覆盖（直接 import 源码，不是重抄表达式）——此处不再复制表达式自测。

test("精确认证码 + 401 → session_expired", () => {
  const e = asApiError(401, { code: "invalid_token" })
  assert.equal(e.status, 401)
  assert.equal(e.code, "session_expired")
})

test("欠费/限流 → 429 且带 retry-after（O9：缺省回退 60，不再硬编码 1）", () => {
  const e = asApiError(402, { code: "insufficient_balance" })
  assert.equal(e.status, 429)
  const res = errorResponseOf(e)
  assert.equal(res.status, 429)
  assert.equal(res.headers.get("retry-after"), "60")
})

test("5xx → 原样上游错误，保留旧 token", () => {
  const e = asApiError(503, { message: "upstream busy" })
  assert.equal(e.status, 503)
  assert.notEqual(e.code, "session_expired")
})

test("model_requires_credits → 429 换号，不是 404 搁置模型（复核回归）", () => {
  const e = asApiError(403, { code: "model_requires_credits", message: "模型积分不足" })
  assert.equal(e.status, 429)
  assert.equal(e.code, "rate_limited")
  assert.equal(e.retryAfter, 60)
})
