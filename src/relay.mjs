// ⚠ 宿主 fetchImpl 会吞 AbortSignal，所以不能只靠 signal，必须自己加超时并真正 abort 底层请求。
// 修复记录：
//   B1  超时/取消真正 abort 底层 fetch；重试仅限 GET 连接层错误（POST 重发 = 双倍计费 + 60s 挂死）
//   B2  200 响应按【响应】content-type 决定路径，不再由请求体 stream 标志决定
//   B3  字符串成功码 "200"/"0" 归一放行
//   B13 /models 错误路径也读 body 拿 code/message，不把上游诊断丢成"请求失败"
//   B14 text/plain 承载的 JSON 错误信封也 sniff
//   P-a sniff 去 clone() 双缓冲
//   P-b 流式看门狗改单个 interval 检查 lastDataAt
//   B15 idle 续期只认真实 data: 帧，SSE keepalive 注释（": ping"）不续期
//   U2  sniff 重包 Response 删压缩头
//   W2  input 可能是 Request：统一 new Request(input, init) 合并
//   O9  429 透传上游 Retry-After（鲁棒解析封顶 60，缺失回退 60）
//   KR  TTFB 可注入（默认 75s）、SSE error-first + 仅"未终止残留"1MiB guard；
//       200 错误信封/text/html 壳页归一；idle timeout 注入 OpenAI 形状错误 SSE + x-magpie 头。
//   A6  传输层超时/网络分类只认 error.name / error.code（绝不靠 message 文案）；
//       连接失败统一 errorResponse（503/504），不再裸 throw；opaqueredirect 归一 502。
import { modelOfBody } from "./keys.mjs"
import { isAbortError, abortError } from "./abort.mjs"
import { ApiError, asApiError, errorResponse, errorResponseOf, retryAfterSeconds, isAuthCode, isCreditCode, isModelCode, CODES } from "./errors.mjs"
import { chatToResponses, createTranslator, aggregateChatCompletion, parseSseLines, responsesUsage, isResponsesPlatform, RESPONSES_CLIENT_HEADERS, responsesClientHeaders, negotiateCodexVersion } from "./responses.mjs"

// 既有实测平均 55.9s 是请求总耗时，未单独测量 TTFB，不能据此推断首字节时间。
// 首字节超时预算默认 75s，可用 KEYRUO_TTFB_MS 调整。
// 环境变量 clamp [5_000, 300_000]；0/负/非法一律回退默认。
const readTtfbMs = () => {
  const n = Number(process?.env?.KEYRUO_TTFB_MS)
  return Number.isFinite(n) && n >= 5_000 ? Math.min(300_000, Math.floor(n)) : 75_000
}
export const DEFAULT_TTFB_TIMEOUT_MS = readTtfbMs()
// createRelay({ ttfbMs }) 可注入：测试用短值（>=1ms），生产传 0/负/NaN 仍回退默认。
// 敌意选项防御：ttfbMs/idleMs 来自宿主插件选项 JSON，可能是 {toString:null,valueOf:null}
// 这类裸 Number() 抛 TypeError 的对象——createRelay 抛 = 整个插件注册失败。
// 只认 number/数字字符串，其余 fail-closed 回退默认，绝不对敌意对象调 Number()。
const safeNumber = (v) => {
  if (typeof v === "number") return v
  if (typeof v === "string") return Number(v)
  return NaN
}
const normTtfb = (v) => {
  const n = safeNumber(v)
  return Number.isFinite(n) && n >= 1 ? Math.min(300_000, Math.floor(n)) : DEFAULT_TTFB_TIMEOUT_MS
}
const IDLE_TIMEOUT_MS = 120_000           // body 两帧真实
const RETRY_DELAY_MS = 300
const IDLE_POLL_MS = 5_000                // 看门狗轮询间隔（远小于 IDLE_TIMEOUT，命中判定看 lastDataAt）
const MAX_ERR_BODY = 64 * 1024            // 错误体读取上限（X1：限时限量，绝不无界读错误响应）
const MAX_SSE_CARRY = 1024 * 1024         // 仅未终止残留行上限；完整帧总量不设限（防误杀合法大流）
const DLF = String.fromCharCode(10)
const CRLF = String.fromCharCode(13, 10)
const PRE = String.fromCharCode(100, 97, 116, 97, 58, 32)

// B3：大量网关的成功信封 code 值（含字符串形态）
const SUCCESS_CODES = new Set(["0", "200", "ok", "success", "okay"])
// B14：二进制 content-type 绝不读 body
const BINARY_CT = /(image|audio|video|octet-stream)/i

// MIME essence：只取 type/subtype，绝不用整串含参数子串匹配——
// `application/json; profile="image/png"` 不是二进制，`text/plain; note="text/event-stream"` 不是 SSE。
const mimeEssence = (ct) => String(ct ?? "").split(";")[0].trim().toLowerCase()

// relay 已重新组帧（读 body 重包 / 流式透传 / 请求体重读），入站 framing 与 hop-by-hop
// 头一律剥离，绝不把谎报的 content-length / transfer-encoding / connection 走私给下游或上游。
const STRIP_HEADERS = ["content-length", "content-encoding", "transfer-encoding", "connection",
  "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "upgrade", "host"]
const stripFraming = (headers) => { for (const k of STRIP_HEADERS) headers.delete(k); return headers }

// A6：传输层错误分类只认 name/code（AJ 铁律：message 文案绝不可当分类依据）。
// tag 可能被上游塞进 {toString:null,valueOf:null} 的敌意对象，安全归一后再比对。
const safeTag = (v) => {
  if (typeof v === "string") return v
  if (v == null) return ""
  try { return String(v) } catch { return "" }
}
const TIMEOUT_CODES = new Set([
  "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT",
  "ETIMEDOUT", "ESOCKETTIMEDOUT",
])
const NETWORK_CODES = new Set([
  "UND_ERR_SOCKET", "ECONNRESET", "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN",
  "ENETUNREACH", "EHOSTUNREACH", "EPIPE",
])
function transportClassOf(error) {
  if (isAbortError(error)) return "abort"
  const name = safeTag(error?.name)
  const code = safeTag(error?.code).toUpperCase()
  if (name === "TimeoutError" || TIMEOUT_CODES.has(code)) return "timeout"
  if (NETWORK_CODES.has(code)) return "network"
  return "unknown" // 其余连接层失败按网络不可达口径统一 503 errorResponse
}

// 敌意 code 安全归一：JSON.parse 可产出 {toString:null,valueOf:null}，裸 String() 抛 TypeError。
// 不可强转的 code 一律 fail-closed 当错误码（绝不因抛错被 catch 吞成成功正文）。
const codeKeyOf = (codeRaw) => {
  if (codeRaw == null) return null
  try { return String(codeRaw).toLowerCase() } catch { return "" }
}

// 200 信封数字业务码升格 http_status（与 panel.failureOf 同口径）：只认 number/数字字符串，
// 敌意对象绝不裸 Number()。非 HTTP 区间的数字交由 errorResponse 夹到 502，绝不产出荒谬状态。
const numericStatusOf = (codeRaw) => {
  if (typeof codeRaw !== "number" && typeof codeRaw !== "string") return null
  const n = Number(codeRaw)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null
}
const envelopeStatus = (payload, codeRaw, fallback) => {
  const st = payload?.status
  if (Number.isInteger(st) && st >= 400 && st < 600) return st
  const n = numericStatusOf(codeRaw)
  return n !== null ? n : fallback
}
// 请求体原字节转发时，model 提取用的解码器（非法 UTF-8 替换/BOM 剥离只影响提取，不影响出站字节）。
const BODY_DEC = new TextDecoder()
const BODY_ENC = new TextEncoder()
const bytesEqual = (a, b) => {
  if (a.byteLength !== b.byteLength) return false
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false
  return true
}

// 限时限量、取消感知的 body 读取（X1）。错误体用小上限+空闲超时；合法 200 正文不设上限
// 但仍响应取消。超时/取消以抛错传出，由调用方决定 499/诊断兜底；截断时 cancel 上游流。
async function readText(res, { limit = Infinity, ms = 0, signal, sink } = {}) {
  if (signal?.aborted) throw abortError()
  const body = res?.body
  if (!body || typeof body.getReader !== "function") return await res.text()
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let text = "", size = 0, completed = false
  try {
    for (;;) {
      let timer, onAbort
      const racers = []
      if (signal?.aborted) throw abortError()
      if (ms > 0) racers.push(new Promise((_, reject) => {
        timer = setTimeout(() => reject(new ApiError(504, CODES.upstream, "Upstream body idle timeout")), ms)
      }))
      if (signal) racers.push(new Promise((_, reject) => {
        onAbort = () => reject(abortError())
        signal.addEventListener("abort", onAbort, { once: true })
      }))
      let chunk
      try { chunk = await Promise.race([reader.read(), ...racers]) }
      finally {
        clearTimeout(timer)
        if (onAbort) signal.removeEventListener("abort", onAbort)
      }
      const { done, value } = chunk
      if (done) { completed = true; break }
      const buf = value instanceof Uint8Array ? value : new Uint8Array(value)
      const take = Math.min(buf.byteLength, limit - size)
      const piece = buf.subarray(0, take)
      if (sink) sink.push(piece.slice())
      text += decoder.decode(piece, { stream: true })
      size += take
      if (size >= limit) break
    }
    text += decoder.decode()
  } finally {
    // Never await cancel: a broken upstream cancel hook may itself stall.
    if (!completed) { try { Promise.resolve(reader.cancel()).catch(() => {}) } catch {} }
    try { reader.releaseLock() } catch {}
  }
  return text
}

// P-a：不再 clone()。读一次 text，JSON.parse 判业务码；
// 有错返回 ApiError，无错/非 JSON 重包 Response 原样返回（内容与头都不丢）。
// 调用方用 instanceof Response 区分两种返回。
async function sniffBusinessError(res, signal, ms) {
  const raw = []
  const text = await readText(res, { signal, ms, sink: raw })
  // U2：读 body 后重建 Response 必须删压缩/framing/hop-by-hop 头——body 已解码，带 gzip/length 头下游解明文失败
  // 字节保真：重包用原始字节（非法 UTF-8/BOM 不漂移），text 只用于业务码解析与壳页嗅探。
  const repack = () => {
    const headers = stripFraming(new Headers(res.headers))
    let body = text
    if (raw.length) {
      let n = 0; for (const b of raw) n += b.byteLength
      const merged = new Uint8Array(n); let o = 0
      for (const b of raw) { merged.set(b, o); o += b.byteLength }
      body = merged
    }
    return new Response(body, { status: res.status, statusText: res.statusText, headers })
  }
  try {
    const payload = JSON.parse(text)
    const codeRaw = payload?.code ?? payload?.error_code ?? payload?.error?.code
    const codeKey = codeKeyOf(codeRaw)
    const codeIsBad = codeKey !== null && !SUCCESS_CODES.has(codeKey)
    const errObjIsBad = payload?.error != null && typeof payload.error === "object"
    // 字符串 error 信封（{"error":"..."}）同样是错误，绝不因不是对象就当成功正文。
    const errStrIsBad = typeof payload?.error === "string" && payload.error.trim() !== ""
    if (codeIsBad || errObjIsBad || errStrIsBad || payload?.success === false || payload?.ok === false) {
      const body = errStrIsBad && payload?.message === undefined ? { ...payload, message: payload.error } : payload
      return asApiError(envelopeStatus(payload, codeRaw, 502), body, { retryAfter: retryAfterSeconds(res.headers.get("retry-after")) })
    }
  } catch { /* 不是 JSON：走下面的壳页嗅探 */ }
  // P1-7：上游 200 返回 text/html 壳页（限流页/网关错误页）必须归一 502 + 诊断，绝不假绿透传。
  const essence = mimeEssence(res.headers.get("content-type"))
  if (essence === "text/html" || /^\s*<(?:!doctype\s+html|html\b|head\b|body\b)/i.test(text)) {
    const snippet = text.replace(/\s+/g, " ").slice(0, 160)
    return new ApiError(502, CODES.upstream, `上游返回 HTML 壳页（非 API 响应）：${snippet || "(空)"}`)
  }
  return repack()
}

// 注入 OpenAI 形状错误 SSE（error-first，末尾补 DONE 让客户端正确收尾）。
// P1-9：HTTP 状态码锁死后无法回改，统一加 x-magpie-error / x-magpie-error-code 头防假绿。
const ERROR_HEADERS = { "x-magpie-error": "1", "access-control-expose-headers": "x-magpie-error, x-magpie-error-code" }
function errorHeadersFor(err) {
  return { ...ERROR_HEADERS, "x-magpie-error-code": String(err?.code ?? CODES.upstream) }
}
function sseErrorChunk(err) {
  const code = err?.code ?? CODES.upstream
  const msg = String(err?.message ?? "upstream error").replace(/[\r\n]+/g, " ")
  const frame = JSON.stringify({ error: { message: msg, code, type: "upstream_error" } })
  const nl = String.fromCharCode(10)
  const body = "data: " + frame + nl + nl + "data: [DONE]" + nl + nl
  return new TextEncoder().encode(body)

}

// SSE 帧错误归一：error 对象 / 非成功 code / success:false / 认证/额度/模型精确码。
// ⚠ choices:[] 这类 truthy 内容字段绝不豁免；认证/额度判定优先于内容。
// SSE 帧通常自带 200 状态码：认证/额度码必须按语义升格（401/402），否则会话失效被当普通业务错。
function sseFrameError(payload, rawStatus = 200) {
  if (!payload || typeof payload !== "object") return null
  const code = payload?.code ?? payload?.error_code ?? payload?.error?.code
  // 字符串 error（{"error":"..."}）与对象 error 同口径：参与认证/额度判定与归一。
  const errStr = typeof payload?.error === "string" ? payload.error.trim() : ""
  const msg = payload?.message ?? (errStr || payload?.error?.message) ?? payload?.error_msg
  let status = envelopeStatus(payload, code, rawStatus)
  if (isAuthCode(code, msg)) status = 401
  else if (isCreditCode(code, msg)) status = 402
  else if (status < 400) status = 502
// 空 error 对象/仅 type 的 error 对象同样归一为错误（与 sniff 同口径，fail-closed）。
  if (payload?.error != null && typeof payload.error === "object")
    return asApiError(status, payload)
  if (errStr) return asApiError(status, { ...payload, message: payload?.message ?? errStr })
  if (isAuthCode(code, msg) || isCreditCode(code, msg) || isModelCode(code, msg))
    return asApiError(status, payload)
  const codeKey = codeKeyOf(code)
  if (codeKey !== null && !SUCCESS_CODES.has(codeKey))
    return asApiError(status, payload)
  if (payload?.success === false || payload?.ok === false) return asApiError(status, payload)
  return null
}

// P1-9/P1-8: preflight the FIRST SSE event before choosing Response status.
// - Error in first event -> real non-200 errorResponse with x-magpie-error headers (no false green).
// - Otherwise replay buffered bytes verbatim and continue streaming; later errors use body error-first SSE.
async function streamWithWatchdog(res, signal, idleMs = IDLE_TIMEOUT_MS) {
  const body = res.body
  if (!body) return res
  const reader = body.getReader()
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  const buffered = []
  let preDone = false
  let boundaries = 0
  let carry = "", carryBytes = 0, skipLf = false
  let eventDataLines = [], eventBytes = 0
  let lastDataAt = Date.now()
  const releaseReader = () => { try { reader.releaseLock() } catch { /* pending read */ } }
  const cancelReader = (reason) => {
    try { Promise.resolve(reader.cancel(reason)).then(releaseReader, releaseReader) }
    catch { /* source cancel can throw */ }
    finally { releaseReader() } // A pending cancel hook must not retain the lock.
  }
  // One parser spans preflight and streaming. Bound each event, not the total
  // stream/chunk: arbitrarily many complete small frames remain valid.
  const flushEvent = () => {
    boundaries++
    const data = eventDataLines.join(DLF)
    eventDataLines = []
    eventBytes = 0
    if (!data || data === "[DONE]") return
    let payload
    try { payload = JSON.parse(data) }
    catch {
      // Some upstreams split JSON string tokens across data lines. Preserve
      // the existing compatibility fallback after trying standard SSE joining.
      try { payload = JSON.parse(data.replace(/\n/g, "")) } catch { return }
    }
    const err = sseFrameError(payload, res.status)
    if (err) throw err
  }
  const processLine = (line) => {
    if (line === "") { flushEvent(); return }
    eventBytes += encoder.encode(line).byteLength + 1
    if (eventBytes > MAX_SSE_CARRY) throw new ApiError(502, CODES.upstream, "SSE 未终止事件超过 1MiB")
    if (line === "data" || line.startsWith("data:")) {
      let data = line === "data" ? "" : line.slice(5)
      if (data.startsWith(" ")) data = data.slice(1)
      if (data.trim()) lastDataAt = Date.now()
      eventDataLines.push(data)
    }
  }
  const append = (part) => {
    carryBytes += encoder.encode(part).byteLength
    if (carryBytes > MAX_SSE_CARRY) throw new ApiError(502, CODES.upstream, "SSE 未终止行超过 1MiB")
    if (eventBytes + carryBytes > MAX_SSE_CARRY) throw new ApiError(502, CODES.upstream, "SSE 未终止事件超过 1MiB")
    carry += part
    // A data line can arrive over many chunks without a newline. Only actual
    // non-whitespace payload bytes renew idle time; comments/prefixes do not.
    if (part.trim() && carry.startsWith("data:") && carry.slice(5).trim()) lastDataAt = Date.now()
  }
  const inspect = (text, eof = false) => {
    let start = 0
    for (let i = 0; i < text.length; i++) {
      const ch = text[i]
      if (skipLf) {
        skipLf = false
        if (ch === "\n") { start = i + 1; continue }
      }
      if (ch !== "\r" && ch !== "\n") continue
      append(text.slice(start, i))
      const line = carry
      carry = ""; carryBytes = 0
      processLine(line)
      skipLf = ch === "\r"
      start = i + 1
    }
    append(text.slice(start))
    if (eof) {
      if (carry) { processLine(carry); carry = ""; carryBytes = 0 }
      flushEvent()
    }
  }

  let preTimer, preOnAbort
  const preRacers = [new Promise((_, reject) => {
    preTimer = setTimeout(() => reject(new ApiError(504, CODES.upstream, "上游 SSE 首事件超时")), idleMs)
  })]
  if (signal) preRacers.push(new Promise((_, reject) => {
    preOnAbort = () => reject(abortError())
    if (signal.aborted) preOnAbort()
    else signal.addEventListener("abort", preOnAbort, { once: true })
  }))
  try {
    while (!boundaries && !preDone) {
      const { value, done } = await Promise.race([reader.read(), ...preRacers])
      if (done) { preDone = true; inspect(decoder.decode(), true); releaseReader(); break }
      inspect(decoder.decode(value, { stream: true }))
      buffered.push(value)
    }
  } catch (err) {
    cancelReader(err)
    if (isAbortError(err) || signal?.aborted) return errorResponse(499, CODES.requestCancelled, "请求已取消")
    const out = errorResponseOf(err)
    for (const [key, value] of Object.entries(errorHeadersFor(err))) out.headers.set(key, value)
    return out
  } finally {
    clearTimeout(preTimer)
    if (preOnAbort) signal?.removeEventListener("abort", preOnAbort)
  }

  let settled = false
  let controllerRef
  let watchdog
  const cleanup = () => {
    clearInterval(watchdog)
    signal?.removeEventListener("abort", onAbort)
  }
  const finishWithError = (err) => {
    if (settled) return
    settled = true
    cleanup()
    cancelReader(err)
    // Previously forwarded partial lines/events must end before the error frame.
    try {
      controllerRef.enqueue(encoder.encode("\n\n"))
      controllerRef.enqueue(sseErrorChunk(err))
      controllerRef.close()
    } catch { /* downstream already closed */ }
  }
  const onAbort = () => {
    if (settled) return
    settled = true
    cleanup()
    cancelReader(signal?.reason)
    try { controllerRef.error(abortError()) } catch { /* downstream already closed */ }
  }
  const headers = stripFraming(new Headers(res.headers))
  headers.set("x-magpie-sse", "1")
  headers.set("access-control-expose-headers", "x-magpie-error, x-magpie-error-code, x-magpie-sse")
  const stream = new ReadableStream({
    start(controller) {
      controllerRef = controller
      if (signal?.aborted) { onAbort(); return }
      signal?.addEventListener("abort", onAbort, { once: true })
      // Buffered bytes have already passed the same parser, including every
      // subsequent event and the final partial line in the first chunk.
      for (const bytes of buffered) controller.enqueue(bytes)
      buffered.length = 0
      if (preDone) { settled = true; cleanup(); controller.close(); return }
      watchdog = setInterval(() => {
        if (!settled && Date.now() - lastDataAt > idleMs)
          finishWithError(new ApiError(504, CODES.upstream, "upstream idle timeout"))
      }, Math.max(1, Math.min(IDLE_POLL_MS, Math.floor(idleMs / 4))))
    },
    async pull(controller) {
      if (settled) return
      try {
        const { value, done } = await reader.read()
        if (settled) return
        if (done) {
          inspect(decoder.decode(), true)
          settled = true
          cleanup()
          releaseReader()
          controller.close()
          return
        }
        inspect(decoder.decode(value, { stream: true }))
        if (!settled) controller.enqueue(value)
      } catch (err) { if (!settled) finishWithError(err) }
    },
    cancel(reason) {
      if (settled) return
      settled = true
      cleanup()
      cancelReader(reason)
    },
  })
  return new Response(stream, { status: res.status, statusText: res.statusText, headers })
}
// ── Responses API 桥 ─────────────────────────────────────────────────────────
// KeyRuo 的 OpenAI 专线只收 /v1/responses（chat/completions 已停用，非流式请求被拒）。
// 这里把 chat 请求翻成 responses、把 responses 的 SSE 翻回 chat.completion.chunk；
// 非流式客户端聚合成整包 chat.completion。错误仍走同一套 errorResponse 归一。
// One reader/decoder owns the complete lifetime, including preflight.
const MAX_BRIDGE_BYTES = 16 * 1024 * 1024
function bridgeIdleError() { return new ApiError(504, CODES.upstream, "上游 SSE 空闲超时") }
function bridgeEventError(error) {
  const n = Number(error?.status)
  return asApiError(n >= 400 && n <= 599 ? n : 502, { error })
}
function bridgeReader(res, signal, idleMs) {
  const reader = res.body?.getReader()
  const decoder = new TextDecoder()
  let carry = "", bytes = 0, closed = false, timer, rejectAbort
  let lastDataAt = Date.now()
  const aborted = new Promise((_, reject) => { rejectAbort = reject })
  // Attach a sink immediately: abort may occur between reads.
  aborted.catch(() => {})
  const onAbort = () => { rejectAbort(abortError()); close(abortError()) }
  function close(reason) {
    if (closed) return
    closed = true
    clearTimeout(timer)
    signal?.removeEventListener("abort", onAbort)
    try { Promise.resolve(reader?.cancel(reason)).catch(() => {}) } catch { /* settled */ }
  }
  signal?.addEventListener("abort", onAbort, { once: true })
  if (signal?.aborted) onAbort()
  return {
    close,
    async next() {
      if (closed) throw abortError()
      if (signal?.aborted) throw abortError()
      if (!reader) throw new ApiError(502, CODES.upstream, "上游没有返回可读的流")
      const remaining = idleMs - (Date.now() - lastDataAt)
      if (remaining <= 0) { const error = bridgeIdleError(); close(error); throw error }
      const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(bridgeIdleError()), remaining) })
      try {
        const { value, done } = await Promise.race([reader.read(), timeout, aborted])
        if (done) {
          const parsed = parseSseLines(carry, decoder.decode() + "\n\n")
          carry = ""
          return { events: parsed.events, eof: true }
        }
        bytes += value.byteLength
        if (bytes > MAX_BRIDGE_BYTES) throw new ApiError(502, CODES.upstream, "上游响应超过 16MiB")
        const parsed = parseSseLines(carry, decoder.decode(value, { stream: true }))
 carry = parsed.carry
        if (parsed.events.length) lastDataAt = Date.now()
        return { events: parsed.events, eof: false }
      } catch (error) { close(error); throw error }
      finally { clearTimeout(timer) }
    },
  }
}
function bridgeFailure(error, signal, translator) {
  if (signal?.aborted || isAbortError(error)) return errorResponse(499, CODES.requestCancelled, "请求已取消")
  const upstream = translator?.state?.error
  if (upstream) {
    const { code, message, status } = upstream
    if (status === 429) {
      const headers = { "x-magpie-error": "1", "x-magpie-error-code": String(code) }
      const after = retryAfterSeconds(error?.retryAfter ?? error?.headers?.get?.("retry-after"))
      headers["retry-after"] = String(after)
      return errorResponse(429, CODES.rateLimited, `上游错误：${message}`, headers)
    }
    // 精确认证码/裸 401 才升成账号级：模型级文案绝不误标账号失效（A5）。
    if (status === 401 || isAuthCode(code, message))
      return errorResponse(401, CODES.sessionExpired, `上游错误：${message}`)
    return errorResponse(502, CODES.upstream, `上游错误：${message}`, { "x-magpie-error": "1", "x-magpie-error-code": String(code) })
  }
  return errorResponseOf(error instanceof ApiError ? error : new ApiError(502, CODES.upstream, "上游流中断"))
}
const missingBridgeEnd = () => new ApiError(502, CODES.upstream, "上游流提前结束，缺少完成事件")
async function responsesToChatStream(res, { signal, idleMs, model }) {
  const translator = createTranslator({ model })
  const source = bridgeReader(res, signal, idleMs)
  const encoder = new TextEncoder()
  const pending = []
  let eof = false
  function translate(batch) {
    for (const event of batch.events) {
      pending.push(...translator.event(event))
      if (translator.state.error) throw bridgeEventError(translator.state.error)
      if (translator.state.done) break
    }
    eof = batch.eof
    if (eof && !translator.state.done) throw missingBridgeEnd()
  }
  try {
    while (!translator.state.done && !translator.state.emittedText && !translator.state.toolCalls.length) {
      translate(await source.next())
    }
  } catch (error) { source.close(error); return bridgeFailure(error, signal, translator) }
  let settled = false
  const stream = new ReadableStream({
    async pull(controller) {
      if (settled) return
      try {
        while (!pending.length && !translator.state.done) translate(await source.next())
        for (const frame of pending.splice(0)) controller.enqueue(encoder.encode(`data: ${frame}\n\n`))
        if (translator.state.done) {
          for (const frame of translator.finish()) controller.enqueue(encoder.encode(`data: ${frame}\n\n`))
          settled = true
          source.close()
          controller.close()
        }
      } catch (error) {
        if (settled) return
        settled = true
        source.close(error)
        if (signal?.aborted || isAbortError(error)) controller.error(abortError())
        else { try { controller.enqueue(sseErrorChunk(error)) } catch { /* closed */ } try { controller.close() } catch { /* closed */ } }
      }
    },
    cancel(reason) { settled = true; source.close(reason) },
  })
  return new Response(stream, { headers: {
    "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache",
    "x-magpie-sse": "1", "access-control-expose-headers": "x-magpie-error, x-magpie-error-code, x-magpie-sse",
  } })
}
async function responsesToChatCompletion(res, { signal, idleMs, model }) {
  const translator = createTranslator({ model })
  const source = bridgeReader(res, signal, idleMs)
  try {
    while (!translator.state.done) {
      const batch = await source.next()
      for (const event of batch.events) {
        translator.event(event)
        if (translator.state.error) throw bridgeEventError(translator.state.error)
        if (translator.state.done) break
      }
      if (batch.eof && !translator.state.done) throw missingBridgeEnd()
    }
    return Response.json(aggregateChatCompletion(translator, { model }))
  } catch (error) { return bridgeFailure(error, signal, translator) }
  finally { source.close() }
}

export function createRelay({ fetchImpl, getAuth, tokenOf, resolveToken, resolveRoute, resolveModels, getHeaders = () => ({}), ttfbMs = DEFAULT_TTFB_TIMEOUT_MS, idleMs = IDLE_TIMEOUT_MS }) {
  const ttfbTimeoutMs = normTtfb(ttfbMs)
  const idleN = safeNumber(idleMs)
  const idleTimeoutMs = Number.isFinite(idleN) && idleN >= 1 ? Math.min(2_147_483_647, Math.floor(idleN)) : IDLE_TIMEOUT_MS
  // B1：TTFB 超时与外层取消共用一个 AbortController —— 超时会真正 abort 底层请求，
  // 第一次请求不会继续在上游跑（生成/计费）；abort 信号 promise 参与 race 保证 race 立即结束。
  async function rawFetch(url, init, token, lastHeaders) {
    // 请求体已被 relay 重读为字符串重新组帧：入站谎报的 content-length / transfer-encoding /
    // hop-by-hop 头绝不原样转发上游（framing 走私 / 长度不符）。
    const headers = stripFraming(new Headers(init?.headers ?? {}))
    for (const [k, v] of Object.entries(getHeaders())) headers.set(k, v)
    // 桥接必须覆盖掉宿主公共头里的 UA（上游按客户端白名单放行），所以最后再合并一次。
    for (const [k, v] of Object.entries(lastHeaders ?? {})) headers.set(k, v)
    if (token) headers.set("authorization", `Bearer ${token}`)
    const outer = init?.signal
    const ctrl = new AbortController()
    const onOuterAbort = () => ctrl.abort(outer.reason)
    if (outer?.aborted) throw abortError()
    else if (outer) outer.addEventListener("abort", onOuterAbort, { once: true })
    let timer
    const abortPromise = new Promise((_, reject) => {
      ctrl.signal.addEventListener("abort", () => reject(ctrl.signal.reason ?? new Error("aborted")), { once: true })
      // A6：内部 TTFB 超时打上 name=TimeoutError，分类只认 name/code，不靠文案。
      timer = setTimeout(() => {
        const e = Object.assign(new Error("upstream TTFB timeout"), { name: "TimeoutError" })
        ctrl.abort(e)
      }, ttfbTimeoutMs)
    })
    let won = false
    let fetchPromise
    try {
      fetchPromise = Promise.resolve(fetchImpl(url, { ...init, headers, signal: ctrl.signal, redirect: "manual" }))
      return await Promise.race([
        fetchPromise.then((r) => { won = true; return r }),
        abortPromise,
      ])
    } finally {
      clearTimeout(timer)
      if (outer) outer.removeEventListener("abort", onOuterAbort)
      // 宿主 fetchImpl 会吞 AbortSignal：race 输给超时/取消后，迟到的 Response body 无人消费，
      // 必须主动 cancel，否则上游继续生成/计费、连接泄漏。成功路径 body 归消费方所有。
      if (!won && fetchPromise) fetchPromise.then(
        (late) => { try { Promise.resolve(late?.body?.cancel()).catch(() => {}) } catch { /* no body */ } },
        () => { /* late fetch rejection already surfaced via the race */ },
      )
    }
  }

  return async function relay(input, init) {
    const auth = await getAuth()
    // W2：input 可能是 string / URL / Request。统一 new Request(input, init) 合并（init 覆盖 input）。
    let request
    try { request = new Request(input, init) } catch {
      return errorResponse(400, CODES.invalidRequest, "请求无法构造")
    }
    if (request.signal?.aborted) return errorResponse(499, CODES.requestCancelled, "请求已取消")
    const url = new URL(request.url)
    const path = url.pathname
    const method = request.method
    if (method === "GET" && path.endsWith("/models") && resolveModels) {
      let models
      try { models = await resolveModels(auth, request.signal) }
      catch (error) {
        // D4：取消穿透——目录/钥匙解析阶段的取消保 499，不降级 503、不当上游错误。
        if (isAbortError(error) || request.signal.aborted) return errorResponse(499, CODES.requestCancelled, "请求已取消")
        throw error
      }
      if (request.signal.aborted) return errorResponse(499, CODES.requestCancelled, "请求已取消")
      return Response.json({ object: "list", data: Object.entries(models).map(([id, m]) => ({ id, object: "model", display_name: m.name })) })
    }
    const bodyBytes = method === "GET" || method === "HEAD" ? undefined : new Uint8Array(await request.arrayBuffer())
    // 字节保真：text() 会把非法 UTF-8 替换成 U+FFFD、剥 BOM、按 UTF-8 误解 charset。
    // 仅当文本能无损往返原字节时才用字符串组帧（兼容既有上游字符串契约）；否则原字节转发，绝不漂移。
    let bodyOut = bodyBytes
    let bodyText
    if (bodyBytes !== undefined) {
      bodyText = BODY_DEC.decode(bodyBytes)
      bodyOut = bytesEqual(BODY_ENC.encode(bodyText), bodyBytes) ? bodyText : bodyBytes
    }
    const model = modelOfBody(bodyText)
    // D6：补全类端点缺 model 是客户端请求错误（400），不是「没有可用专线 key」（404）。
    // 只在按模型路由的 relay（生产 loader 恒有 resolveToken）上把关；纯透传 relay 交上游判。
    if (resolveToken && method !== "GET" && method !== "HEAD" && !path.endsWith("/models") &&
        /\/(chat\/completions|completions|responses|messages)$/.test(path) && !model)
      return errorResponse(400, CODES.invalidRequest, "请求体缺少 model 字段")
    let token
    let platform = ""
    try {
      if (resolveRoute) {
        const route = await resolveRoute(auth, model, request.signal)
        token = route?.token
        platform = String(route?.platform ?? "")
      } else token = resolveToken ? await resolveToken(auth, model, request.signal) : tokenOf(auth)
    }
    catch (error) {
      if (isAbortError(error) || request.signal.aborted) return errorResponse(499, CODES.requestCancelled, "请求已取消")
      throw error
    }
    if (request.signal.aborted) return errorResponse(499, CODES.requestCancelled, "请求已取消")
    if (!token) return errorResponse(404, CODES.modelUnavailable, "当前账号没有该模型的可用专线 key")
    let outbound = { method, headers: request.headers, body: bodyOut, signal: request.signal }
    let outUrl = url
    // OpenAI 专线只收 /v1/responses：chat/completions 请求在此翻译，响应再翻回 chat 形状。
    let bridged = false
    let wantStream = false
    let bridgeHeaders = RESPONSES_CLIENT_HEADERS
    if (isResponsesPlatform(platform) && method === "POST" && /\/chat\/completions$/.test(path)) {
      let parsed = null
      try { parsed = JSON.parse(typeof bodyOut === "string" ? bodyOut : BODY_DEC.decode(bodyOut)) } catch { parsed = null }
      const converted = parsed ? chatToResponses(parsed) : null
      if (converted) {
        // 上游门禁要求「最新官方客户端」版本：桥接前协商真实最新版（缓存命中零网络）。
        // 共享协商任务不绑本请求 signal；本请求取消时立即 499，不毒化共享缓存。
        let version
        try {
          version = await new Promise((resolve, reject) => {
            const onAbort = () => reject(abortError())
            if (request.signal.aborted) return onAbort()
            request.signal.addEventListener("abort", onAbort, { once: true })
            negotiateCodexVersion(fetchImpl).then(resolve, reject)
              .finally(() => request.signal.removeEventListener("abort", onAbort))
          })
        } catch (error) {
          if (isAbortError(error) || request.signal.aborted) return errorResponse(499, CODES.requestCancelled, "请求已取消")
          version = ""
        }
        if (request.signal.aborted) return errorResponse(499, CODES.requestCancelled, "请求已取消")
        bridgeHeaders = responsesClientHeaders(version)
        bridged = true
        wantStream = parsed.stream === true || parsed.stream === "true" || parsed.stream === 1 || parsed.stream === "1"
        outUrl = new URL(url)
        outUrl.pathname = path.replace(/\/chat\/completions$/, "/responses")
        const headers = stripFraming(new Headers(request.headers))
        headers.set("content-type", "application/json")
        for (const [k, v] of Object.entries(bridgeHeaders)) headers.set(k, v)
        outbound = { method: "POST", headers, body: JSON.stringify(converted), signal: request.signal }
      }
    }

    let res
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        res = await rawFetch(outUrl, outbound, token, bridged ? bridgeHeaders : undefined)
        break
      } catch (error) {
        // B1：只对 GET 的连接层失败重试一次；超时/取消/写端点绝不重试——
        // 对 /chat/completions 重发 = 双倍计费（contract.md §P3.5 自家铁律）
        // A6：取消保持即时 499（isAbortError 只认 name/code，不毒化共享 inflight）；
        // 超时 504，其余连接层失败统一 503 errorResponse，不再裸 throw（宿主只消费 Response）。
        // 写请求「已提交/未提交」语义仍由上层工具/UI 负责，relay 不新增字段。
        if (request.signal.aborted || isAbortError(error)) return errorResponse(499, CODES.requestCancelled, "请求已取消")
        const kind = transportClassOf(error)
        if (kind === "timeout") return errorResponse(504, CODES.upstream, "上游首字节超时")
        const isGet = method === "GET"
        if (attempt === 1 || !isGet) return errorResponse(503, CODES.upstream, "上游连接失败")
        await new Promise((r) => setTimeout(r, RETRY_DELAY_MS))
      }
    }
    if (!res) return errorResponseOf(asApiError(502, {}))

    // A6：真实 Node/undici 下 redirect:"manual" 也可能返回 opaqueredirect
    // （status 0、无头），3xx 分支永不命中；按 type 识别，归一为同口径 502 诊断。
    if (res?.type === "opaqueredirect")
      return errorResponse(502, CODES.upstream, "上游重定向（opaque redirect，已拦截，不跟随）")

    // redirect:"manual" 后上游 3xx 不再被跟随（防 Bearer 跨源泄漏 / SSRF）；归一为上游错误。
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers?.get?.("location") ?? ""
      const diag = loc ? ` -> ${String(loc).slice(0, 200)}` : ""
      return errorResponse(502, CODES.upstream, `上游重定向 ${res.status}（已拦截，不跟随）${diag}`)
    }

    if (path.endsWith("/models")) {
      if (!res.ok) {
        // B13：/models 错误也读 body 拿 code/message；X1：错误体限时限量，挂死/超大不拖垮宿主。
        let text = ""
        try { text = await readText(res, { limit: MAX_ERR_BODY, ms: idleTimeoutMs, signal: request.signal }) } catch (error) {
          if (isAbortError(error) || request.signal.aborted) return errorResponse(499, CODES.requestCancelled, "请求已取消")
          // Preserve the known upstream error status on a diagnostic body timeout.
        }
        let payload
        try { payload = JSON.parse(text) } catch { payload = { message: text } }
        return errorResponseOf(asApiError(res.status, payload, { retryAfter: retryAfterSeconds(res.headers.get("retry-after")) }))
      }
      return res
    }

    // 非 200：读文本拿 code/message，归一后返回 OpenAI 形状错误（O9：透传上游 Retry-After）
    if (res.status !== 200) {
      let text = ""
      try { text = await readText(res, { limit: MAX_ERR_BODY, ms: idleTimeoutMs, signal: request.signal }) } catch (error) {
          if (isAbortError(error) || request.signal.aborted) return errorResponse(499, CODES.requestCancelled, "请求已取消")
          // Preserve the known upstream error status on a diagnostic body timeout.
        }
      let payload
      try { payload = JSON.parse(text) } catch { payload = { message: text } }
      return errorResponseOf(asApiError(res.status, payload, { retryAfter: retryAfterSeconds(res.headers.get("retry-after")) }))
    }

    // 桥接响应：上游恒为 SSE（非流式请求会被上游拒绝），按客户端是否要流分两路翻译。
    if (bridged) {
      const bridgedEssence = mimeEssence(res.headers.get("content-type"))
      if (bridgedEssence === "text/event-stream" || bridgedEssence === "text/plain" || bridgedEssence === "") {
        return wantStream
          ? await responsesToChatStream(res, { signal: request.signal, idleMs: idleTimeoutMs, model })
          : await responsesToChatCompletion(res, { signal: request.signal, idleMs: idleTimeoutMs, model })
      }
      // 上游若改回整包 JSON，绝不能让 responses 形状漏给 chat 客户端（内容与 object 全错）。
      let bridgedText = ""
      try { bridgedText = await readText(res, { limit: MAX_ERR_BODY, ms: idleTimeoutMs, signal: request.signal }) }
      catch (error) {
        if (isAbortError(error) || request.signal.aborted) return errorResponse(499, CODES.requestCancelled, "请求已取消")
      }
      let bridgedPayload = null
      try { bridgedPayload = bridgedText ? JSON.parse(bridgedText) : null } catch { bridgedPayload = null }
      if (bridgedPayload && (bridgedPayload.error || bridgedPayload.type === "error"))
        return errorResponseOf(asApiError(502, bridgedPayload, { retryAfter: retryAfterSeconds(res.headers.get("retry-after")) }))
      if (!bridgedPayload || typeof bridgedPayload !== "object")
        return errorResponse(502, CODES.upstream, "上游返回了无法解析的响应")
      const translator = createTranslator({ model })
      const frames = []
      frames.push(...translator.event({ type: "response.completed", response: bridgedPayload }))
      if (translator.state.error) return bridgeFailure(bridgeEventError(translator.state.error), request.signal, translator)
      if (!translator.state.done) frames.push(...translator.event({ type: "response.incomplete", response: bridgedPayload }))
      if (!wantStream) return Response.json(aggregateChatCompletion(translator, { model }))
      const encoder = new TextEncoder()
      const body = new ReadableStream({
        start(controller) {
          for (const frame of frames) controller.enqueue(encoder.encode(`data: ${frame}\n\n`))
          for (const frame of translator.finish()) controller.enqueue(encoder.encode(`data: ${frame}\n\n`))
          controller.close()
        },
      })
      return new Response(body, { headers: {
        "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", "x-magpie-sse": "1",
      } })
    }

    // B2：200 按【响应】content-type 的 MIME essence 分路，不由请求体 stream 标志决定，
    //   也不被参数子串骗（profile=image / note=text/event-stream）——
    //   SSE → 流式透传（不读 body）；二进制 → 原样；其余（JSON/text）→ sniff 业务码。
    const essence = mimeEssence(res.headers.get("content-type"))
    if (essence === "text/event-stream") return await streamWithWatchdog(res, request.signal, idleTimeoutMs)
    if (BINARY_CT.test(essence)) return res
    let out
    try { out = await sniffBusinessError(res, request.signal, idleTimeoutMs) }
    catch (error) {
      if (isAbortError(error) || request.signal.aborted) return errorResponse(499, CODES.requestCancelled, "请求已取消")
      if (error instanceof ApiError) return errorResponseOf(error)
      throw error
    }
    return out instanceof Response ? out : errorResponseOf(out)
  }
}
