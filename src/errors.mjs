// 统一错误层 —— 所有错误映射只在这里做
// ⚠ 铁律：模型级错误用 403/404（只搁置该模型）；401 只给精确认证失败（API_KEY_REQUIRED/INVALID_API_KEY/API_KEY_DISABLED）
// ⚠ 不要用宽泛正则（token/expired/sign-in）判 401 —— "model requires premium token" 是模型级错误；
//   401 默认标记整账号并 failover，错误分类错了就是灾难。

export const CODES = {
  signInRequired: "sign_in_required",
  sessionExpired: "session_expired",
  rateLimited: "rate_limited",
  concurrent: "concurrent",
  adsRequired: "ads_required",
  modelUnavailable: "model_unavailable",
  upstream: "upstream_error",
  invalidRequest: "invalid_request",
  requestCancelled: "request_cancelled",
}

// O9：429 Retry-After 鲁棒解析——数字秒透传封顶 60；非数字才试 HTTP-date 按瞬时换算 clamp[1,60]；
// 缺失/0/负/非法回退默认 60。数字串只走数字分支，绝不进 Date.parse（V8 会把 "0"/"-3" 当过去日期）。
export function retryAfterSeconds(value, nowMs = Date.now()) {
  // CF-E4：敌意对象（{toString:null,valueOf:null}）裸 String() 会 TypeError——回退默认 60。
  let s = ""
  try { s = String(value ?? "").trim() } catch { return 60 }
  if (s !== "") {
    if (/^\d+(?:\.\d+)?$/.test(s)) {
      const n = Number(s)
      if (n > 0) return Math.min(60, Math.max(1, Math.round(n)))
    } else if (/[A-Za-z]{3}/.test(s)) {
      const t = Date.parse(s)
      if (Number.isFinite(t)) {
        const sec = Math.ceil((t - nowMs) / 1000)
        if (sec > 0) return Math.min(60, Math.max(1, sec))
      }
    }
  }
  return 60
}

export class ApiError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message || code)
    this.status = status
    this.code = code
    Object.assign(this, extra)
  }
}

// OpenAI 形状错误体（供 loader.fetch 在失败时返回）
// status 必须是 4xx/5xx；429 要带 retry-after；402 欠费转成 429
export function errorResponse(status, code, message, headers = {}) {
  const safe = status >= 400 && status < 600 ? status : 502
  return new Response(
    JSON.stringify({ error: { message: message || code, type: "api_error", code, status: safe } }),
    { status: safe, headers: { "content-type": "application/json", ...headers } },
  )
}

// 厂商精确码表：KeyRuo 逆向确认的认证/额度/模型级错误码。
// ⚠ 不用裸 token/expired/credit 等宽泛词，避免 "model requires premium token"、
//   insufficient_scope、credit_check_passed 被误判成账号失效或额度不足。
const AUTH_CODES = new Set([
  "api_key_required", "invalid_api_key", "api_key_disabled", "unauthorized",
  "invalid_token", "invalid_grant", "authentication_failed", "session_expired",
])
const CREDIT_CODES = new Set([
  "insufficient_balance", "api_key_quota_exhausted", "model_requires_credits",
  "insufficient_credit", "insufficient_quota", "insufficient_funds", "quota_exceeded",
  "balance_exhausted", "balance_depleted",
])
// MODEL_ONLY 保留旧模型级正则（文案口径）；精确码走 MODEL_CODES。
const MODEL_ONLY = /model_not_found|model_unavailable|not_entitled|model_not_support|unsupported_model|模型不存在|模型不支持|无权限.*模型/i
const MODEL_CODES = new Set([
  "model_not_found", "model_unavailable", "not_entitled", "model_not_support",
  "unsupported_model",
])

// 敌意 JSON 防御：JSON.parse 可产出 {toString:null,valueOf:null} 这类「toString 非函数」
// 对象，裸 String()/Number() 会抛 TypeError。上游可控字段一律走安全提取，绝不裸崩。
const safeText = (v) => {
  if (typeof v === "string") return v
  if (v == null) return ""
  try { return String(v) } catch { return "" }
}

const normCode = (value, depth = 0) => {
  // depth guard: a hostile deeply-nested code chain must not overflow the stack (RangeError).
  if (value && typeof value === "object") return depth < 8 ? normCode(value.code ?? value.error ?? "", depth + 1) : ""
  const s = safeText(value).trim().toLowerCase().replace(/[\s.-]+/g, "_")
  return s.replace(/^error_/, "")
}

// A3-2/A3-3：错误体的 code/message 可能是嵌套对象（{code:{code:...}} / {message:{text:...}}，
// B8 已证实是真实上游形状）。先解包取文本，绝不 String() 成 "[object Object]"——
// 否则诊断丢失、文案分类（余额不足/模型级）漏判、兜底 code 字段变垃圾。
const codeTextOf = (value, depth = 0) => {
  if (value && typeof value === "object") return depth < 4 ? codeTextOf(value.code ?? value.error ?? "", depth + 1) : ""
  return String(value ?? "")
}
export const messageTextOf = (value, depth = 0) => {
  if (typeof value === "string") return value
  if (value && typeof value === "object") {
    if (depth >= 4) return ""
    for (const k of ["message", "text", "detail", "msg", "zh", "en"]) {
      const t = messageTextOf(value[k], depth + 1)
      if (t.trim()) return t
    }
    // 空对象/空数组没有诊断价值：返回空串，让后续候选（嵌套 error.message）顶上。
    if (Object.keys(value).length === 0) return ""
    try { return JSON.stringify(value) } catch { return "" }
  }
  return value == null ? "" : String(value)
}

// 精确限流码：与额度码严格分离；裸 429（无码）永远走 rate 文案，绝不写"余额不足"。
const RATE_CODES = new Set([
  "rate_limit", "rate_limit_exceeded", "rate_limited", "rate_limit_reached",
  "request_limit_exceeded", "too_many_requests", "concurrent", "concurrency_limit",
  "concurrent_request_limit_exceeded", "429",
])
const RATE_ONLY_RE = /^(rate[_-]?limit(ed)?(_exceeded|_reached)?|request[_-]?limit[_-]?exceeded|too[_-]?many[_-]?requests|concurrent|concurrency[_-]?limit|concurrent[_-]?request[_-]?limit[_-]?exceeded|429)$/
const isRateOnly = (code, msg) => {
  const c = normCode(code)
  // 真额度码 + 限流文案同时出现时按额度算；真限流码优先，除非消息明确说额度耗尽。
  if (isCreditCode(code, msg) && !RATE_CODES.has(c)) return false
  return RATE_CODES.has(c) || RATE_ONLY_RE.test(c) || (!isCreditCode(code, msg) && /rate[ _-]?limit|too many requests|频率受限|请求过于频繁/i.test(safeText(msg)))
}
const isConcurrent = (code) => /^(concurrent|concurrency_limit|concurrent_request_limit_exceeded)$/.test(normCode(code))
const withRetry = (retryAfter, fallback = 60) => ({ retryAfter: retryAfter ?? fallback })
const creditMessage = (msg) => `账号余额不足或额度耗尽（insufficient credit），请充值：${msg || "no balance"}`
const rateMessage = (msg) => `请求频率受限（rate limit），账户未欠费、无需充值：${msg || "rate limited"}`

const hasAny = (text, words) => words.some((w) => text.includes(w))

// 精确码 + 少量中文/英文文案兜底；导出给 usage / relay 共用，三处口径一致（AC4）。
export function isAuthCode(code, msg = "") {
  const c = normCode(code)
  const m = safeText(msg).toLowerCase()
  // CF-E2：词序变体（"Invalid API key"/"Incorrect API key provided"/"api key is invalid"）
  // 同样是精确认证失败——漏判会让 200 信封里的会话失效静默降级成 invalid_request。
  // 仍只认 api key 紧邻的精确词，绝不放宽到裸 token/expired（"model requires premium token" 是模型级）。
  return AUTH_CODES.has(c)
    || /token已失效|登录已过期|api[_ ]?key[_ ]?(required|invalid|disabled)/i.test(m)
    || /(invalid|incorrect|missing|disabled)[_ ]+api[_ ]?key|api[_ ]?key[_ ]+(is[_ ]+)?(invalid|required|disabled|missing)/i.test(m)
}

export function isCreditCode(code, msg = "") {
  const c = normCode(code)
  const m = safeText(msg).toLowerCase()
  return CREDIT_CODES.has(c) || hasAny(m, ["积分不足", "欠费", "余额不足", "次数用完"])
}

export function isModelCode(code, msg = "") {
  const c = normCode(code)
  const m = safeText(msg).toLowerCase()
  return MODEL_CODES.has(c) || MODEL_ONLY.test(c) || MODEL_ONLY.test(m)
}

// 先模型级、后账号级、再额度、最后服务端错误
// opts.retryAfter：上游 Retry-After 头经 retryAfterSeconds() 归一后的秒数（O9）；缺省回退 60
export function asApiError(status, payload, { retryAfter } = {}) {
  const code = codeTextOf(payload?.code ?? payload?.error?.code ?? payload?.error_code)
  // 逐个候选取第一个有文本的：顶层 message 是空对象/空串时不得挡住嵌套 error.message。
  const msg = [payload?.message, payload?.error?.message, payload?.error_msg]
    .map((v) => messageTextOf(v)).find((t) => t.trim()) ?? ""

  // 1) 模型级：只搁置模型，绝不动账号。
  if (isModelCode(code, msg))
    return new ApiError(404, CODES.modelUnavailable, msg || "模型不可用")

  // 2) 精确认证码优先于状态码：200/403/401 信封里的 API_KEY_REQUIRED 都意味着会话失效。
  //    仅 401 且无认证码时才是 sign_in_required（宿主提示重新登录，但不废账号）。
  if (isAuthCode(code, msg))
    return new ApiError(401, CODES.sessionExpired, msg || "登录失效")
  if (status === 401)
    return new ApiError(401, CODES.signInRequired, msg || "需要重新登录")

  // 3) 额度/并发/限流严格分流：额度文案优先，其次并发专用码，最后限流码/裸 429。
  //    "concurrent + 余额不足" 属于额度耗尽，不能截成并发码；裸 429 不写"余额不足"。
  if (isCreditCode(code, msg) && !isRateOnly(code, msg))
    return new ApiError(429, CODES.rateLimited, creditMessage(msg), withRetry(retryAfter))
  if (status === 402)
    return new ApiError(429, CODES.rateLimited, creditMessage(msg), withRetry(retryAfter))
  if (isConcurrent(code) && !isCreditCode(code, msg))
    return new ApiError(429, CODES.concurrent, msg || "并发超限", withRetry(retryAfter, 1))
  if (isRateOnly(code, msg) || status === 429)
    return new ApiError(429, CODES.rateLimited, rateMessage(/余额不足/.test(String(msg ?? "")) ? "" : msg), withRetry(retryAfter))
  if (/ads_required/i.test(code)) return new ApiError(403, CODES.adsRequired, msg || "需要完成广告")

  if (status >= 500) return new ApiError(status, CODES.upstream, msg || "上游错误")
  return new ApiError(status || 502, code || CODES.invalidRequest, msg || "请求失败")
}

// 把 ApiError 转成 Response（429 自动带 retry-after）
// P3：upstreamFailure() 已删除（全模板零调用的死导出）
// CF-E1/CF-E5：null/undefined/普通 Error 不得 TypeError 崩（兜底 502）；
// retry-after 头只写有限正数——NaN/字符串/负数绝不进头（宿主会按垃圾秒数退避）。
export function errorResponseOf(error) {
  const retry = error?.retryAfter
  const headers = Number.isFinite(retry) && retry > 0 ? { "retry-after": String(retry) } : {}
  return errorResponse(error?.status, error?.code ?? CODES.upstream, error?.message, headers)
}
