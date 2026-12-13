// KeyRuo 面板 HTTP 层 —— 登录 / 刷新 / 当前用户 / sk key 列表 / 兑换 / 兑换历史。
//
// 事实（实测，2026-12-13）：
//   - 面板 API 在 https://keyruo.com（不是 api.keyruo.com）；sk API key 兑换一律 401 INVALID_TOKEN。
//   - 统一信封：成功 HTTP200 {code:0,message:"success",data}；
//     业务错误 HTTP 4xx/5xx {code:<http数字>,message,reason}；
//     中间件错误 {code:"INVALID_TOKEN",message}。判断业务码优先看 reason。
//   - 会话绑定 sha256(IP+UA)：登录/刷新/兑换/历史必须固定同一个 UA 常量，不能与浏览器共 token。
//   - POST 兑换非幂等：网络失败 / 5xx / 超时 / 发出后取消一律 ambiguous，绝不自动重发。
// 红队修复：
//   R2 成功判定收紧：必须 code===0 且 data 为非空对象；空 body / 非 JSON / success:false /
//      ok:false / 缺业务码 / data 为空全部判失败（原来 undefined code 被当成功）。
//   R3 200 信封里的数字业务码升格为 http_status（401/403/429/5xx 走对应分支，POST 的
//      200+5xx 也带 ambiguous+do_not_retry）。
//   R4 响应体读取限 1 MiB（流式截断 + cancel），超限给 PANEL_RESPONSE_TOO_LARGE。
//   R5 pickApiKey 只认 /^sk-[A-Za-z0-9_-]{16,}$/ 且不含 *（脱敏 key 直接拒）。
import { failedOf, successOf } from "./auth.mjs"

export const PANEL_BASE = "https://keyruo.com"
// 固定 UA：一个字符都不能随请求/版本变（服务端按 sha256(IP+UA) 绑会话，漂移 = SESSION_BINDING_MISMATCH）。
export const PANEL_UA = "magpie-keyruo-panel/1.0"
export const REDEEM_PATH = "/api/v1/redeem"
export const HISTORY_PATH = "/api/v1/redeem/history"
export const PANEL_TIMEOUT_MS = 20_000
export const MAX_CODE_LENGTH = 256
export const HISTORY_PAGE_SIZE_MAX = 20
export const MAX_BODY_BYTES = 1 << 20
const TEXT_KEEP = 2000

export const numOrNull = (v) => {
  if (typeof v === "number") return Number.isFinite(v) ? v : null
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v)
    return Number.isFinite(n) ? n : null
  }
  return null
}

// 敌意 JSON 安全文本闸：JSON.parse 可产出 {toString:null,valueOf:null}，裸 String() 抛
// "Cannot convert object to primitive value" 崩掉登录/工具（上游响应与凭据文件都可达）。
// 只认 string 与有限 number，其余一律 ""，绝不 ToPrimitive。
export const safeText = (v) => (typeof v === "string" ? v : typeof v === "number" && Number.isFinite(v) ? String(v) : "")

// 敌意选项/参数统一数值闸（A5-N1）：只认 string/finite number；bool/object/null/空白 → fallback。
// 绝不裸 Number(v)：{toString:null} 会 TypeError 崩调用方（panelRequest/createKeyRuoTools 直接注入可达）。
// 0/负 → fallback：超时旋钮 0 语义是「用默认」而非「禁用」，与 tools hopCap/budget 同口径。
// AG6：setTimeout 只接受 32 位有符号整数，>2^31-1 会被 Node 夹成 1ms（TimeoutOverflowWarning），
// 健康请求被误判超时/取消。所有超时旋钮统一上夹 2^31-1，fallback 同样夹（调用方可能传敌意默认值）。
export const MAX_TIMER_MS = 2_147_483_647
export const positiveMs = (v, fallback) => {
  const n = numOrNull(v)
  const pick = n !== null && n > 0 ? n : fallback
  return Math.min(Math.floor(numOrNull(pick) ?? PANEL_TIMEOUT_MS), MAX_TIMER_MS)
}

// 把 promise 与 signal 竞速：signal  abort 即拒绝（AbortError），让上层归一 timedOut/aborted。
// 用于响应体读取——超时定时器 abort ctrl 后，body 读取必须随之终止，绝不挂死（A5-B1）。
const raceSignal = (p, signal) => {
  if (!signal) return p
  if (signal.aborted) return Promise.reject(Object.assign(new Error("请求已取消"), { name: "AbortError" }))
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(Object.assign(new Error("请求已取消"), { name: "AbortError" }))
    signal.addEventListener("abort", onAbort, { once: true })
    p.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort))
  })
}

// 限量 + 限时读流：超过 limit 立刻停止并 cancel；signal abort（超时/取消）立刻终止并 cancel。
// 无 reader 回退同样限时限量，绝不裸 res.text() 挂死或无界读（omniai/penguin 教训）。
async function readBody(res, limit = MAX_BODY_BYTES, signal) {
  const body = res?.body
  if (!body || typeof body.getReader !== "function") {
    let text = ""
    try {
      text = String((await raceSignal(Promise.resolve().then(() => res.text()), signal)) ?? "")
    } catch (error) {
      // 超时/取消必须上抛，让 panelRequest 归一 timedOut/aborted；text() 自身失败容忍为空。
      if (signal?.aborted) throw error
    }
    if (text.length > limit) return { text: text.slice(0, limit), truncated: true }
    return { text, truncated: false }
  }
  const reader = body.getReader()
  const chunks = []
  let size = 0
  let truncated = false
  let done = false
  try {
    for (;;) {
      const r = await raceSignal(reader.read(), signal)
      if (r.done) { done = true; break }
      const buf = r.value instanceof Uint8Array ? r.value : new Uint8Array(r.value)
      chunks.push(buf)
      size += buf.byteLength
      if (size >= limit) { truncated = true; break }
    }
  } finally {
    // 未读完（超限/超时/取消）一律 cancel，释放底层流，绝不泄漏。
    if (!done) { try { await reader.cancel() } catch { /* 已关闭 */ } }
  }
  const merged = new Uint8Array(Math.min(size, limit))
  let offset = 0
  for (const chunk of chunks) {
    if (offset >= merged.byteLength) break
    const take = Math.min(chunk.byteLength, merged.byteLength - offset)
    merged.set(chunk.subarray(0, take), offset)
    offset += take
  }
  return { text: new TextDecoder().decode(merged), truncated }
}

// 一次面板 HTTP 请求。返回统一诊断对象，不抛错：
//   {httpStatus,json,text,html,truncated} | {aborted} | {timedOut} | {networkError,error}
export async function panelRequest({
  path,
  method = "GET",
  body,
  token,
  ua = PANEL_UA,
  fetchImpl = globalThis.fetch,
  signal,
  timeoutMs = PANEL_TIMEOUT_MS,
  panelBase = PANEL_BASE,
} = {}) {
  const headers = { accept: "application/json", "user-agent": ua || PANEL_UA }
  if (token) headers.authorization = `Bearer ${token}`
  let payload
  if (body !== undefined) {
    headers["content-type"] = "application/json"
    payload = JSON.stringify(body)
  }
  const ctrl = new AbortController()
  let timer = null
  let timedOut = false
  const merged = signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal
  timer = setTimeout(() => {
    timedOut = true
    ctrl.abort(new Error("panel timeout"))
  }, Math.max(1, positiveMs(timeoutMs, PANEL_TIMEOUT_MS)))
  try {
    if (merged.aborted) throw Object.assign(new Error("请求已取消"), { name: "AbortError" })
    const res = await raceSignal(Promise.resolve().then(() => fetchImpl(`${panelBase}${path}`, {
      method,
      headers,
      ...(payload !== undefined ? { body: payload } : {}),
      signal: merged,
    })), merged)
    const { text, truncated } = await readBody(res, MAX_BODY_BYTES, merged)
    let json = null
    try {
      json = text ? JSON.parse(text) : null
    } catch {
      json = null
    }
    const contentType = String(res.headers?.get?.("content-type") ?? "")
    const html = !truncated && (/text\/html/i.test(contentType) || (json === null && /^\s*</.test(text)))
    const retryAfter = res.headers?.get?.("retry-after") ?? null
    return { httpStatus: res.status, json, text: text.slice(0, TEXT_KEEP), html, truncated, retryAfter, timedOut: false }
  } catch (error) {
    if (signal?.aborted) return { aborted: true, error }
    if (timedOut) return { timedOut: true, error }
    return { networkError: true, error }
  } finally {
    clearTimeout(timer)
  }
}

const normCode = (v) => (typeof v === "string" ? v : typeof v === "number" && Number.isFinite(v) ? String(v) : "").trim().toUpperCase().replace(/[\s.-]+/g, "_")
// Hostile JSON can carry code/message objects whose toString/valueOf are null (JSON.parse can
// produce them). Never String()/Number() such a value blindly — that throws and crashes the
// caller. Only strings and finite numbers are meaningful business codes.
const codeTextOf = (v) => (typeof v === "string" ? v.trim() : typeof v === "number" && Number.isFinite(v) ? String(v) : "")
const rejectedFlag = (v) => v === false || (typeof v === "string" && v.trim().toLowerCase() === "false")
const nonEmptyData = (data) => {
  if (!data || typeof data !== "object") return false
  return Array.isArray(data) ? data.length > 0 : Object.keys(data).length > 0
}

// 从响应里取业务失败描述；null = 严格成功。
// 成功条件（缺一不可）：HTTP<400、JSON 对象、没有 success:false/ok:false、code===0、data 为非空对象。
export function failureOf(result) {
  if (!result || result.aborted) return { aborted: true }
  if (result.networkError) return { kind: "network", message: String(result.error?.message ?? result.error ?? "网络错误") }
  if (result.timedOut) return { kind: "timeout", message: "面板请求超时" }
  // 敌意 httpStatus/retryAfter（{toString:null} 等）绝不裸 Number()/String()：统一安全提取（A5-N2）。
  const hs = numOrNull(result.httpStatus) ?? 0
  const retryAfter = (typeof result.retryAfter === "string" || typeof result.retryAfter === "number") ? result.retryAfter : null
  if (result.truncated) return { kind: "oversize", httpStatus: hs, message: `面板响应体超过 ${MAX_BODY_BYTES} 字节上限` }
  if (result.html) return { kind: "shell", httpStatus: hs, message: "面板返回 HTML 壳页（可能被风控或维护页拦截）" }
  const j = result.json
  if (!j || typeof j !== "object" || Array.isArray(j)) {
    return { kind: "bad_body", httpStatus: hs, message: "面板返回空或非 JSON 响应体" }
  }
  const reason = typeof j.reason === "string" ? j.reason.trim() : ""
  const message = typeof j.message === "string" ? j.message.trim() : ""
  const code = j.code
  const codeText = codeTextOf(code)
  const numeric = typeof code === "string" || typeof code === "number" ? Number(code) : NaN
  // 200 信封里的数字业务码（401/403/429/5xx）升格为 http_status，分类按真实错误层级走。
  const status = hs >= 400 ? hs : (Number.isFinite(numeric) && numeric > 0 ? numeric : hs)
  // 显式拒绝优先：success:false / ok:false（含大小写不敏感字符串形态）绝不能因为 code 是 undefined 被当成功。
  if (rejectedFlag(j.success) || rejectedFlag(j.ok)) {
    return { code: reason || codeTextOf(j.error?.code) || codeText || "ENVELOPE_REJECTED", message, httpStatus: status, retryAfter }
  }
  if (reason) return { code: reason, message, httpStatus: status, retryAfter }
  if (code === undefined || code === null || code === "") {
    return { code: "MALFORMED_ENVELOPE", message: message || "面板响应缺少业务码", httpStatus: status, retryAfter }
  }
  if (codeText === "0") {
    if (hs >= 400) {
      return { code: `HTTP_${hs}`, message, httpStatus: hs, retryAfter }
    }
    if (!nonEmptyData(j.data)) {
      return { code: "EMPTY_DATA", message: message || "面板返回空 data", httpStatus: hs, retryAfter }
    }
    return null
  }
  if (!codeText) return { code: "MALFORMED_ENVELOPE", message: message || "面板响应业务码形状异常", httpStatus: status, retryAfter }
  return { code: codeText, message, httpStatus: status, retryAfter }
}

// 分类表：只认精确 reason/code，不做「含 token 就认证失败」这类宽泛正则。
const CLASSES = {
  REDEEM_CODE_NOT_FOUND: {
    category: "NOT_FOUND", retryable: false, doNotRetry: true, fatal: false,
    hint: "兑换码不存在：核对后重试（本工具原样发送，不会自动去空格或改大小写）",
  },
  REDEEM_CODE_USED: {
    category: "USED", retryable: false, doNotRetry: true, fatal: false,
    hint: "兑换码已被使用；可用 redeem_history 查看是否已到账",
  },
  REDEEM_CODE_EXPIRED: {
    category: "EXPIRED", retryable: false, doNotRetry: true, fatal: false,
    hint: "兑换码已过期，无法兑换",
  },
  REDEEM_CODE_LOCKED: {
    // 服务端仍在处理上一条请求：是否到账未知 -> ambiguous，不许自动重提，先查历史。
    category: "RATE", retryable: false, retryAfter: 10, doNotRetry: true, ambiguous: true, fatal: false,
    hint: "兑换码正在处理中：10 秒后先用 redeem_history 确认是否到账，未到账再重试",
  },
  REDEEM_RATE_LIMITED: {
    category: "RATE", retryable: true, fatal: false,
    hint: "兑换请求过于频繁，请稍后重试",
  },
  RATE_LIMITED: {
    category: "RATE", retryable: true, fatal: false,
    hint: "请求过于频繁，请稍后重试",
  },
  REDEEM_CODE_INVALID: {
    category: "INVALID", retryable: false, doNotRetry: true, fatal: false,
    hint: "兑换码格式无效，请核对",
  },
  REDEEM_CODE_UNSUPPORTED_TYPE: {
    category: "INVALID", retryable: false, doNotRetry: true, fatal: false,
    hint: "该类型兑换码不支持在此兑换",
  },
  UNSUPPORTED_TYPE: {
    category: "INVALID", retryable: false, doNotRetry: true, fatal: false,
    hint: "该类型兑换码不支持在此兑换",
  },
  INSUFFICIENT_BALANCE: {
    category: "INSUFFICIENT", retryable: false, doNotRetry: true, fatal: false,
    hint: "面板余额不足，充值后再试",
  },
  INVALID_TOKEN: {
    category: "AUTH", retryable: false, doNotRetry: true, fatal: true,
    hint: "面板会话无效，请重新用面板账号登录",
  },
  TOKEN_EXPIRED: {
    category: "AUTH", retryable: false, fatal: false,
    hint: "面板会话已过期（工具会自动刷新一次并重发）",
  },
  TOKEN_REVOKED: {
    category: "AUTH", retryable: false, doNotRetry: true, fatal: true,
    hint: "面板会话已被撤销，请重新登录",
  },
  USER_INACTIVE: {
    category: "AUTH", retryable: false, doNotRetry: true, fatal: true,
    hint: "面板账号已停用，请联系站点",
  },
  SESSION_BINDING_MISMATCH: {
    category: "AUTH", retryable: false, doNotRetry: true, fatal: true,
    hint: "面板会话绑定的 IP/UA 与本次请求不一致，整个 session family 已被撤销；请在 magpie 里重新登录（插件固定 UA，不要与浏览器共用 token）",
  },
  INVALID_CREDENTIALS: {
    category: "AUTH", retryable: false, doNotRetry: true, fatal: true,
    hint: "面板邮箱或密码不正确",
  },
}

const AUTH_CODES = new Set([
  "INVALID_TOKEN", "TOKEN_EXPIRED", "TOKEN_REVOKED", "USER_INACTIVE", "SESSION_BINDING_MISMATCH",
  "INVALID_CREDENTIALS", "UNAUTHORIZED", "AUTH_UNAUTHORIZED",
])
const RATE_CODES = new Set(["REDEEM_RATE_LIMITED", "RATE_LIMITED", "TOO_MANY_REQUESTS", "429"])

const retryAfterOf = (failure, fallback) => {
  const ra = failure?.retryAfter
  // 敌意 retryAfter 对象绝不裸 String()（A5-N2）：只认 string/number，其余回退。
  const raw = (typeof ra === "string" || typeof ra === "number") ? String(ra).trim() : ""
  const n = Number(raw)
  if (raw !== "" && Number.isFinite(n) && n > 0) return Math.min(600, Math.max(1, Math.round(n)))
  return fallback
}

// 业务失败 -> 统一错误语义。method 决定是否带「非幂等」标记：
//   POST 的 NETWORK / TIMEOUT / 5xx / 壳页 / 坏 body / 超限一律 ambiguous + do_not_retry（重发 = 可能二次兑换）。
export function classifyPanelError(failure, { method = "POST" } = {}) {
  const code = normCode(failure?.code)
  const table = CLASSES[code]
  const httpStatus = numOrNull(failure?.httpStatus) || null
  const isPost = String(method).toUpperCase() === "POST"
  const messageText = typeof failure?.message === "string" ? failure.message : ""
  const out = {
    error_category: table?.category ?? "",
    code: code || (httpStatus ? `HTTP_${httpStatus}` : "PANEL_ERROR"),
    message: messageText.slice(0, 500),
    http_status: httpStatus,
    retryable: table?.retryable === true,
    hint: table?.hint ?? "",
  }
  if (table?.fatal === true) out.fatal = true
  if (table?.doNotRetry === true) out.do_not_retry = true
  if (table?.ambiguous === true) out.ambiguous = true

  if (failure?.kind === "timeout") {
    return {
      ...out,
      error_category: "NETWORK", code: "TIMEOUT", retryable: !isPost, fatal: false,
      message: out.message || "面板请求超时", hint: "面板请求超时",
      ...(isPost ? { ambiguous: true, do_not_retry: true } : {}),
      timed_out: true,
    }
  }
  if (failure?.kind === "network") {
    return {
      ...out,
      error_category: "NETWORK", code: "NETWORK_ERROR", retryable: !isPost, fatal: false,
      message: out.message || "面板网络错误",
      hint: "网络错误，未拿到面板响应",
      ...(isPost ? { ambiguous: true, do_not_retry: true } : {}),
    }
  }
  if (failure?.kind === "oversize" || failure?.kind === "bad_body") {
    return {
      ...out,
      error_category: "SERVER",
      code: failure.kind === "oversize" ? "PANEL_RESPONSE_TOO_LARGE" : "PANEL_BAD_BODY",
      retryable: !isPost, fatal: false,
      message: out.message || (failure.kind === "oversize" ? "面板响应体过大" : "面板返回空或非 JSON 响应体"),
      hint: "面板响应形状异常（可能是风控页/维护页），稍后再试",
      ...(isPost ? { ambiguous: true, do_not_retry: true } : {}),
    }
  }
  if (failure?.kind === "shell") {
    return {
      ...out,
      error_category: "SERVER", code: "PANEL_HTML_SHELL", retryable: !isPost, fatal: false,
      message: out.message || "面板返回 HTML 壳页", hint: "面板返回 HTML 壳页（可能被风控或维护页拦截），稍后再试",
      ...(isPost ? { ambiguous: true, do_not_retry: true } : {}),
    }
  }

  if (code === "EMPTY_DATA") {
    return {
      ...out, error_category: "SERVER", code: "EMPTY_DATA",
      message: out.message || "面板返回成功码但 data 为空",
      retryable: false,
      hint: "面板响应不完整：先用 redeem_history 确认是否已到账，不要直接重提",
      ...(isPost ? { ambiguous: true, do_not_retry: true } : {}),
    }
  }

  if (out.error_category) {
    if (out.error_category === "RATE") {
      out.retry_after_sec = retryAfterOf(failure, table?.retryAfter ?? 60)
      if (isPost) { out.retryable = false; out.do_not_retry = true }
    }
    return out
  }
  if (AUTH_CODES.has(code)) return { ...out, error_category: "AUTH", fatal: true }
  if (RATE_CODES.has(code)) return { ...out, error_category: "RATE", retryable: !isPost, ...(isPost ? { do_not_retry: true } : {}), retry_after_sec: retryAfterOf(failure, 60) }

  if (httpStatus === 401 || httpStatus === 403) return { ...out, error_category: "AUTH", fatal: true, hint: out.hint || "面板拒绝了这次登录态，请重新登录" }
  if (httpStatus === 400) return { ...out, error_category: "INVALID", retryable: false }
  if (httpStatus === 404) return { ...out, error_category: "NOT_FOUND", retryable: false }
  if (httpStatus === 409) return { ...out, error_category: "INVALID", retryable: false }
  if (httpStatus === 429) return { ...out, error_category: "RATE", retryable: !isPost, ...(isPost ? { do_not_retry: true } : {}), retry_after_sec: retryAfterOf(failure, 60) }
  if (httpStatus >= 500) {
    return {
      ...out,
      error_category: "SERVER", retryable: !isPost, fatal: false,
      message: out.message || `面板服务端错误 ${httpStatus}`,
      hint: "面板服务端错误，稍后再试",
      ...(isPost ? { ambiguous: true, do_not_retry: true } : {}),
    }
  }
  return { ...out, error_category: "SERVER", retryable: !isPost, hint: out.hint || "面板返回未知错误" }
}

// ---- 面板业务调用 ----

const loginFailure = (result, { method = "POST" } = {}) => {
  const failure = failureOf(result)
  if (failure?.aborted) {
    return { ok: false, failure: { error_category: "INVALID", code: "CANCELLED", message: "登录已取消", http_status: null, retryable: false, hint: "重新发起登录" }, message: "登录已取消" }
  }
  const cls = classifyPanelError(failure ?? { kind: "network", message: "面板登录失败" }, { method })
  return { ok: false, failure: cls, message: cls.message || cls.hint || "面板登录失败" }
}

export function expiresAtOf(data, now = Date.now()) {
  const expiresIn = numOrNull(data?.expires_in)
  if (expiresIn !== null && expiresIn > 0) return now + Math.round(expiresIn * 1000)
  const at = numOrNull(data?.expires_at)
  if (at !== null && at > 0) return at > 1e12 ? Math.round(at) : Math.round(at * 1000)
  return null
}

export async function loginWithPassword({ email, password, fetchImpl, signal, timeoutMs, panelBase = PANEL_BASE, ua = PANEL_UA } = {}) {
  const mail = safeText(email).trim()
  const pass = typeof password === "string" ? password : ""
  if (!mail || !pass) return { ok: false, failure: { error_category: "INVALID", code: "CREDENTIALS_REQUIRED", message: "请填写面板邮箱和密码", retryable: false, http_status: null, hint: "需要邮箱 + 密码" } }
  const result = await panelRequest({
    path: "/api/v1/auth/login",
    method: "POST",
    body: { email: mail, password: pass },
    ua,
    fetchImpl,
    signal,
    timeoutMs,
    panelBase,
  })
  if (failureOf(result)) return loginFailure(result)
  const data = result.json?.data
  const accessToken = typeof data?.access_token === "string" ? data.access_token : ""
  if (!accessToken) {
    return { ok: false, failure: { error_category: "SERVER", code: "LOGIN_BAD_ENVELOPE", message: "面板登录响应缺少 access_token", retryable: true, http_status: result.httpStatus, hint: "面板响应形状异常，稍后再试" } }
  }
  return {
    ok: true,
    accessToken,
    refreshToken: typeof data?.refresh_token === "string" ? data.refresh_token : "",
    tokenType: typeof data?.token_type === "string" ? data.token_type : "Bearer",
    expiresAt: expiresAtOf(data),
    user: data?.user && typeof data.user === "object" ? data.user : {},
    data,
  }
}

export async function refreshPanelSession({ refreshToken, ua = PANEL_UA, fetchImpl, signal, timeoutMs, panelBase = PANEL_BASE } = {}) {
  const token = typeof refreshToken === "string" ? refreshToken : ""
  if (!token) return { ok: false, failure: { error_category: "AUTH", code: "REFRESH_MISSING", message: "没有可用的面板 refresh token", retryable: false, fatal: true, http_status: null, hint: "请重新用面板账号登录" } }
  const result = await panelRequest({
    path: "/api/v1/auth/refresh",
    method: "POST",
    body: { refresh_token: token },
    ua,
    fetchImpl,
    signal,
    timeoutMs,
    panelBase,
  })
  const failure = failureOf(result)
  if (failure) {
    if (failure.aborted) return { ok: false, aborted: true, message: "刷新已取消", failure: { error_category: "INVALID", code: "CANCELLED", message: "刷新已取消", http_status: null, retryable: false } }
    const cls = classifyPanelError(failure, { method: "POST" })
    return { ok: false, failure: cls, message: cls.message || cls.hint || "面板会话刷新失败" }
  }
  const data = result.json?.data
  const accessToken = typeof data?.access_token === "string" ? data.access_token : ""
  if (!accessToken) return { ok: false, failure: { error_category: "SERVER", code: "REFRESH_BAD_ENVELOPE", message: "面板刷新响应缺少 access_token", retryable: true, http_status: result.httpStatus, hint: "面板响应形状异常，稍后再试" } }
  return {
    ok: true,
    accessToken,
    refreshToken: typeof data?.refresh_token === "string" ? data.refresh_token : token,
    expiresAt: expiresAtOf(data),
  }
}

// GET /auth/me -> data.balance / data.concurrency。失败给 null（绝不填 0）。
export async function fetchMe({ token, ua, fetchImpl, signal, timeoutMs, panelBase = PANEL_BASE } = {}) {
  const result = await panelRequest({ path: "/api/v1/auth/me", method: "GET", token, ua, fetchImpl, signal, timeoutMs, panelBase })
  const failure = failureOf(result)
  if (failure) {
    if (failure.aborted) return { ok: false, aborted: true, failure: { error_category: "INVALID", code: "CANCELLED", message: "请求已取消", http_status: null, retryable: false } }
    const cls = classifyPanelError(failure, { method: "GET" })
    return { ok: false, failure: cls, message: cls.message || cls.hint || "读取面板账号信息失败" }
  }
  const data = result.json?.data
  return {
    ok: true,
    balance: numOrNull(data?.balance),
    concurrency: numOrNull(data?.concurrency ?? data?.concurrent),
    user: data && typeof data === "object" ? data : {},
  }
}

// GET /api/v1/keys：形状未公开，兼容 data 为数组或 {items|keys|list|records}。
export function listOf(data) {
  if (Array.isArray(data)) return data
  if (!data || typeof data !== "object") return []
  for (const key of ["items", "keys", "list", "records", "results"]) {
    if (Array.isArray(data[key])) return data[key]
  }
  return []
}

// sk key 形状闸：只认 /^sk-[A-Za-z0-9_-]{16,}$/，含 * 的一律视为脱敏展示值（不能当凭据）。
export const SK_KEY_RE = /^sk-[A-Za-z0-9_-]{16,}$/

export function pickApiKey(data) {
  return pickApiKeys(data)[0]?.key ?? ""
}

// 一个账号可能有多把分组 key（claude专线 / gpt专线），每把只暴露本组模型。
// 只取第一把会让卡片永远只有一种模型，所以登录时把全部可用 key 都收进 metadata.apiKeys。
export function pickApiKeys(data) {
  const list = listOf(data).filter((item) => item && typeof item === "object")
  const out = []
  const seen = new Set()
  for (const item of list) {
    const status = safeText(item.status ?? item.state).trim().toLowerCase()
    if (["disabled", "inactive", "revoked", "deleted", "expired"].includes(status)) continue
    if (item.is_active === false || item.isActive === false || item.active === false) continue
    const value = item.key ?? item.api_key ?? item.apiKey ?? item.token ?? item.value ?? item.secret
    if (typeof value !== "string") continue
    const key = value.trim()
    if (!key || key.includes("*") || !SK_KEY_RE.test(key) || seen.has(key)) continue
    seen.add(key)
    const group = item.group && typeof item.group === "object" ? item.group : {}
    const rate = numOrNull(group.rate_multiplier ?? item.rate_multiplier)
    out.push({
      key,
      name: typeof item.name === "string" ? item.name.trim().slice(0, 120) : "",
      groupId: numOrNull(group.id ?? item.group_id),
      groupName: typeof group.name === "string" ? group.name.trim().slice(0, 120) : "",
      platform: typeof group.platform === "string" ? group.platform.trim().toLowerCase() : "",
      rate: Number.isFinite(rate) ? rate : null,
    })
  }
  return out
}

export async function fetchApiKeys({ token, ua, fetchImpl, signal, timeoutMs, panelBase = PANEL_BASE } = {}) {
  const result = await panelRequest({ path: "/api/v1/keys", method: "GET", token, ua, fetchImpl, signal, timeoutMs, panelBase })
  const data = result.json?.data
  const hasList = Array.isArray(data) || (data && typeof data === "object" &&
    ["items", "keys", "list", "records", "results"].some(k => Array.isArray(data[k])))
  let failure = failureOf(result)
  // Empty GET lists are authoritative in every accepted shape (bare [] and {items:[]}
  // alike); redemption's non-empty-data gate is unchanged.
  if (failure?.code === "EMPTY_DATA" && hasList) failure = null
  if (!failure && !hasList) failure = { kind: "bad_body", message: "API key 列表结构异常", httpStatus: result.httpStatus }
  if (failure) {
    if (failure.aborted) return { ok: false, aborted: true, failure: { error_category: "INVALID", code: "CANCELLED", message: "请求已取消", http_status: null, retryable: false }, message: "请求已取消", key: "" }
    const cls = classifyPanelError(failure, { method: "GET" })
    return { ok: false, failure: cls, message: cls.message || cls.hint || "读取 API key 列表失败", key: "" }
  }
  return { ok: true, key: pickApiKey(result.json?.data ?? result.json), keys: pickApiKeys(result.json?.data ?? result.json), count: listOf(result.json?.data ?? result.json).length }
}

// POST 兑换（非幂等，调用方负责决定是否重发）。code 原样发送。
export function redeemOnce({ code, token, ua, fetchImpl, signal, timeoutMs, panelBase = PANEL_BASE } = {}) {
  return panelRequest({
    path: REDEEM_PATH,
    method: "POST",
    body: { code },
    token,
    ua,
    fetchImpl,
    signal,
    timeoutMs,
    panelBase,
  })
}

// GET 兑换历史（只读）。page 固定 1，page_size 由调用方夹在 1..20。
export async function fetchRedeemHistory({ token, ua, limit = 10, fetchImpl, signal, timeoutMs, panelBase = PANEL_BASE } = {}) {
  // limit 只认 string/finite number；bool/object/敌意 → 默认 10（A5-N3，绝不裸 Number(limit)||10 收 bool/崩）。
  const n = numOrNull(limit)
  const size = Math.min(HISTORY_PAGE_SIZE_MAX, Math.max(1, Math.floor(n === null ? 10 : n)))
  const result = await panelRequest({
    path: `${HISTORY_PATH}?page=1&page_size=${size}`,
    method: "GET",
    token,
    ua,
    fetchImpl,
    signal,
    timeoutMs,
    panelBase,
  })
  const data = result.json?.data
  const hasList = Array.isArray(data) || (data && typeof data === "object" &&
    ["items", "keys", "list", "records", "results"].some(key => Array.isArray(data[key])))
  let failure = failureOf(result)
  if (failure?.code === "EMPTY_DATA" && hasList) failure = null
  if (!failure && !hasList) failure = { kind: "bad_body", message: "兑换历史列表结构异常", httpStatus: result.httpStatus }
  if (failure) {
    if (failure.aborted) return { ok: false, aborted: true, failure: { error_category: "INVALID", code: "CANCELLED", message: "请求已取消", http_status: null, retryable: false }, message: "请求已取消", items: [] }
    const cls = classifyPanelError(failure, { method: "GET" })
    return { ok: false, failure: cls, message: cls.message || cls.hint || "读取兑换历史失败", items: [] }
  }
  return { ok: true, data: result.json?.data, items: listOf(result.json?.data ?? result.json) }
}

// 面板登录的「callback」：宿主 api 型 authorize 没有独立 callback 钩子（内嵌契约 apiKey()），
// 因此这里就是唯一的一次性登录动作——一次 POST + 一次 GET，无轮询，秒回形状。
export async function panelSignIn({ inputs, fetchImpl, signal, timeoutMs, panelBase = PANEL_BASE } = {}) {
  if (signal?.aborted) return failedOf("登录已取消")
  const email = safeText(inputs?.email).trim()
  const password = typeof inputs?.password === "string" ? inputs.password : ""
  if (!email || !password) return failedOf("请填写 KeyRuo 面板邮箱和密码（密码不会写入日志或凭据元数据）")
  const login = await loginWithPassword({ email, password, fetchImpl, signal, timeoutMs, panelBase })
  if (!login.ok) {
    const hint = login.failure?.hint ? `：${login.failure.hint}` : ""
    // 服务端措辞理论上不会回显密码；万一把整个请求体回显，也在这里抹掉。
    const message = String(login.message || "面板登录失败").split(password).join("***")
    return failedOf(`${message}${hint}`)
  }
  const keys = await fetchApiKeys({ token: login.accessToken, ua: PANEL_UA, fetchImpl, signal, timeoutMs, panelBase })
  if (!keys.ok) return failedOf(`面板登录成功但读取 sk API key 失败：${keys.message}`)
  if (!keys.key) return failedOf("面板登录成功但未找到可用的 sk API key（需要未脱敏、sk- 开头的明文 key；请在面板创建一把 API key 后重试）")
  const user = login.user ?? {}
  const accountId = email
  return successOf({
    key: keys.key,
    accountId,
    uid: safeText(user.id ?? user.uid ?? user.user_id) || email,
    metadata: {
      email,
      name: safeText(user.name ?? user.username ?? user.nickname).slice(0, 120),
      // 全部分组 key（claude专线 / gpt专线 …）：目录按 key 并集，聊天按模型归属选 key。
      // 与 key 同等敏感，只进宿主凭据文件，不进日志/页面/工具返回值。
      apiKeys: keys.keys,
      panelToken: login.accessToken,
      panelRefresh: login.refreshToken,
      panelExpiresAt: login.expiresAt,
      panelUa: PANEL_UA,
      panelUserId: safeText(user.id ?? user.uid),
      panelBalance: numOrNull(user.balance),
      panelConcurrency: numOrNull(user.concurrency ?? user.concurrent),
      panelLoginAt: Date.now(),
    },
  })
}
