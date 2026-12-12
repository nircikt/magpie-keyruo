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
import { modelOfBody } from "./keys.mjs"
import { isAbortError } from "./abort.mjs"
import { ApiError, asApiError, errorResponse, errorResponseOf, retryAfterSeconds, isAuthCode, isCreditCode, isModelCode, CODES } from "./errors.mjs"

// 既有实测平均 55.9s 是请求总耗时，未单独测量 TTFB，不能据此推断首字节时间。
// 首字节超时预算默认 75s，可用 KEYRUO_TTFB_MS 调整。
// 环境变量 clamp [5_000, 300_000]；0/负/非法一律回退默认。
const readTtfbMs = () => {
  const n = Number(process?.env?.KEYRUO_TTFB_MS)
  return Number.isFinite(n) && n >= 5_000 ? Math.min(300_000, Math.floor(n)) : 75_000
}
export const DEFAULT_TTFB_TIMEOUT_MS = readTtfbMs()
// createRelay({ ttfbMs }) 可注入：测试用短值（>=1ms），生产传 0/负/NaN 仍回退默认。
const normTtfb = (v) => {
  const n = Number(v)
  return Number.isFinite(n) && n >= 1 ? Math.min(300_000, Math.floor(n)) : DEFAULT_TTFB_TIMEOUT_MS
}
const IDLE_TIMEOUT_MS = 120_000           // body 两帧真实
const RETRY_DELAY_MS = 300
const IDLE_POLL_MS = 5_000                // 看门狗轮询间隔（远小于 IDLE_TIMEOUT，命中判定看 lastDataAt）
const MAX_SSE_CARRY = 1024 * 1024         // 仅未终止残留行上限；完整帧总量不设限（防误杀合法大流）
const DLF = String.fromCharCode(10)
const CRLF = String.fromCharCode(13, 10)
const PRE = String.fromCharCode(100, 97, 116, 97, 58, 32)

// B3：大量网关的成功信封 code 值（含字符串形态）
const SUCCESS_CODES = new Set(["0", "200", "ok", "success", "okay"])
// B14：二进制 content-type 绝不读 body
const BINARY_CT = /(image|audio|video|octet-stream)/i

// P-a：不再 clone()。读一次 text，JSON.parse 判业务码；
// 有错返回 ApiError，无错/非 JSON 重包 Response 原样返回（内容与头都不丢）。
// 调用方用 instanceof Response 区分两种返回。
async function sniffBusinessError(res) {
  const text = await res.text().catch(() => "")
  // U2：读 body 后重建 Response 必须删压缩头——body 已解码，带 gzip/length 头下游解明文失败
  const repack = () => {
    const headers = new Headers(res.headers)
    headers.delete("content-encoding")
    headers.delete("content-length")
    headers.delete("transfer-encoding")
    return new Response(text, { status: res.status, statusText: res.statusText, headers })
  }
  try {
    const payload = JSON.parse(text)
    const code = payload?.code ?? payload?.error_code ?? payload?.error?.code
    const codeIsBad = code !== undefined && code !== null && !SUCCESS_CODES.has(String(code).toLowerCase())
    const errObjIsBad = payload?.error && typeof payload.error === "object" &&
      !!(payload.error.message || payload.error.code)
    if (codeIsBad || errObjIsBad)
      return asApiError(res.status, payload, { retryAfter: retryAfterSeconds(res.headers.get("retry-after")) })
  } catch { /* 不是 JSON：走下面的壳页嗅探 */ }
  // P1-7：上游 200 返回 text/html 壳页（限流页/网关错误页）必须归一 502 + 诊断，绝不假绿透传。
  const ct = (res.headers.get("content-type") ?? "").toLowerCase()
  if (ct.includes("text/html") || /^\s*<(?:!doctype\s+html|html\b|head\b|body\b)/i.test(text)) {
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
  const msg = payload?.message ?? payload?.error?.message ?? payload?.error_msg
  let status = Number.isInteger(payload?.status) ? payload.status : rawStatus
  if (isAuthCode(code, msg)) status = 401
  else if (isCreditCode(code, msg)) status = 402
  if (payload?.error && typeof payload.error === "object" &&
      (payload.error.message || payload.error.code || payload.error.type))
    return asApiError(status, payload)
  if (isAuthCode(code, msg) || isCreditCode(code, msg) || isModelCode(code, msg))
    return asApiError(status, payload)
  if (code !== undefined && code !== null && !SUCCESS_CODES.has(String(code).toLowerCase()))
    return asApiError(status, payload)
  if (payload?.success === false) return asApiError(status, payload)
  return null
}

// P1-9/P1-8: preflight the FIRST SSE event before choosing Response status.
// - Error in first event -> real non-200 errorResponse with x-magpie-error headers (no false green).
// - Otherwise replay buffered bytes verbatim and continue streaming; later errors use body error-first SSE.
async function streamWithWatchdog(res, signal) {
  const body = res.body
  if (!body) return res
  const reader = body.getReader()
  const decoder = new TextDecoder()
  const buffered = []
  let peek = ""
  let preErr = null
  let preDone = false
  const firstBoundary = () => {
    const i = peek.indexOf(DLF + DLF)
    return i >= 0 ? i : peek.indexOf(CRLF + CRLF)
  }
  try {
    while (!preDone) {
      const { value, done } = await reader.read()
      if (done) { preDone = true; break }
      buffered.push(value)
      peek += decoder.decode(value, { stream: true })
      const cut = firstBoundary()
      if (cut >= 0) {
        const eventText = peek.slice(0, cut + 4)
        const lines = eventText.split(/\r?\n/)
        const dataLines = lines.filter(l => l.startsWith(PRE)).map(l => l.slice(PRE.length).trimStart())
        const joined = dataLines.join(""), joined2 = dataLines.join(DLF)
        if (dataLines.length && joined !== "[DONE]") {
          for (const text of [joined, joined2]) { try { const p = JSON.parse(text); preErr = sseFrameError(p, res.status); if (preErr) break } catch { /* try next */ } }
        }
        break
      }
      const tailLen = (peek.split(/\r?\n/).pop() || "").length
      if (tailLen > MAX_SSE_CARRY) {
        preErr = new ApiError(502, CODES.upstream, "SSE 未终止行超过 1MiB")
        break
      }
    }
  } catch (e) { preErr = e }
  if (preErr) {
    try { Promise.resolve(reader.cancel(preErr)).catch(() => {}) } catch { /* noop */ }
    const out = errorResponseOf(preErr)
    out.headers.set("x-magpie-error", "1")
    out.headers.set("x-magpie-error-code", String(preErr.code ?? CODES.upstream))
    out.headers.set("access-control-expose-headers", "x-magpie-error, x-magpie-error-code")
    return out
  }

  let settled = false
  let closed = false
  let controllerRef
  let onAbort
  let lastDataAt = Date.now()
  let carry = ""                       // 未终止的残留行：只对这个判 1MiB（P0-1）
  let carryOverflow = false
  let eventDataLines = []              // P1-8：同一事件多行 拼接后再 parse
  let idleReject
  const idlePromise = new Promise((_, reject) => { idleReject = reject })
  const watchdog = setInterval(() => {
    if (!settled && Date.now() - lastDataAt > IDLE_TIMEOUT_MS) idleReject(new Error("upstream idle timeout"))
  }, IDLE_POLL_MS)
  const headers = new Headers(res.headers)
  headers.delete("content-length")
  headers.delete("content-encoding")
  headers.set("x-magpie-sse", "1")
  headers.set("access-control-expose-headers", "x-magpie-error, x-magpie-error-code, x-magpie-sse")

  const cleanup = () => {
    clearInterval(watchdog)
    if (onAbort) signal?.removeEventListener("abort", onAbort)
  }
  const cancelReader = (reason) => {
    try { Promise.resolve(reader.cancel(reason)).catch(() => {}) } catch { /* reader 可能已释放 */ }
  }
  const safeClose = () => {
    if (closed || !controllerRef) return
    closed = true
    try { controllerRef.close() } catch { /* 已 error/cancel，忽略 */ }
  }
  const safeError = (err) => {
    if (closed || !controllerRef) return
    closed = true
    try { controllerRef.error(err) } catch { /* 已 close/cancel，忽略 */ }
  }
  onAbort = () => {
    if (settled) return
    settled = true
    cleanup()
    cancelReader(signal?.reason)
    safeError(new Error("aborted"))
  }
  const finishWithError = (err) => {
    if (settled) return
    settled = true
    cleanup()
    cancelReader(err)
    // late error cannot change HTTP status: body error-first + x-magpie-sse lets host detect.
    if (!closed && controllerRef) {
      try { controllerRef.enqueue(sseErrorChunk(err)) } catch { /* 流已关 */ }
    }
    safeClose()
  }
  const flushEvent = () => {
    if (settled || eventDataLines.length === 0) return
    const data = eventDataLines.join(DLF)
    eventDataLines = []
    if (data === "[DONE]") return
    let payload
    try { payload = JSON.parse(data) } catch { return }
    const err = sseFrameError(payload, res.status)
    if (err) finishWithError(err)
  }
  const processLine = (line) => {
    if (carryOverflow || settled) return false
    const trimmed = line.trim()
    if (!trimmed) { flushEvent(); return true }
    if (trimmed.startsWith(":")) return true
    if (!trimmed.startsWith(PRE)) return true
    lastDataAt = Date.now()
    eventDataLines.push(trimmed.slice(PRE.length).trimStart())
    return true
  }

  const pump = async () => {
    try {
      // replay preflight bytes verbatim (they were already decoded for inspection)
      for (const b of buffered) {
        if (settled) return
        try { controllerRef.enqueue(b) } catch { return }
      }
      if (preDone) { cleanup(); safeClose(); return }
      while (true) {
        const chunk = await Promise.race([reader.read(), idlePromise].map((p) => Promise.resolve(p).then((r) => ({ r, ok: true })).catch((e) => ({ e, ok: false }))))
        if (!chunk.ok) throw chunk.e
        const { value, done } = chunk.r
        if (done) {
          if (!carryOverflow && carry.trim() && !processLine(carry)) return
          if (!settled) flushEvent()
          if (settled) { cleanup(); return }
          cleanup()
          safeClose()
          return
        }
        let text
        try { text = decoder.decode(value, { stream: true }) }
        catch { text = "" }
        if (carry.length + text.length > MAX_SSE_CARRY) {
          const firstNl = text.indexOf(DLF)
          const unterminated = carry + (firstNl < 0 ? text : text.slice(0, firstNl))
          if (unterminated.length > MAX_SSE_CARRY) {
            carryOverflow = true
            finishWithError(new ApiError(502, CODES.upstream, "SSE 未终止行超过 1MiB"))
            return
          }
        }
        carry += text
        let nl
        while (!settled && (nl = carry.indexOf(DLF)) >= 0) {
          const line = carry.slice(0, nl).replace(/\r$/, "")
          carry = carry.slice(nl + 1)
          if (!processLine(line)) return
        }
        if (!settled) {
          try { controllerRef.enqueue(value) } catch { /* 已 error/cancel */ }
        }
      }
    } catch (error) {
      if (!settled) finishWithError(error)
    }
  }

  const stream = new ReadableStream({
    start(controller) {
      controllerRef = controller
      if (signal) {
        if (signal.aborted) { onAbort(); return }
        signal.addEventListener("abort", onAbort, { once: true })
      }
      pump().catch((e) => { if (!settled) finishWithError(e) })
    },
    cancel(reason) {
      if (settled) return undefined
      settled = true
      closed = true
      cleanup()
      cancelReader(reason)
      return undefined
    },
  })
  return new Response(stream, { status: res.status, statusText: res.statusText, headers })
}
export function createRelay({ fetchImpl, getAuth, tokenOf, resolveToken, resolveModels, getHeaders = () => ({}), ttfbMs = DEFAULT_TTFB_TIMEOUT_MS }) {
  const ttfbTimeoutMs = normTtfb(ttfbMs)
  // B1：TTFB 超时与外层取消共用一个 AbortController —— 超时会真正 abort 底层请求，
  // 第一次请求不会继续在上游跑（生成/计费）；abort 信号 promise 参与 race 保证 race 立即结束。
  async function rawFetch(url, init, token) {
    const headers = new Headers(init?.headers ?? {})
    for (const [k, v] of Object.entries(getHeaders())) headers.set(k, v)
    if (token) headers.set("authorization", `Bearer ${token}`)
    const outer = init?.signal
    const ctrl = new AbortController()
    const onOuterAbort = () => ctrl.abort(outer.reason)
    if (outer?.aborted) ctrl.abort(outer.reason)
    else if (outer) outer.addEventListener("abort", onOuterAbort, { once: true })
    let timer
    const abortPromise = new Promise((_, reject) => {
      ctrl.signal.addEventListener("abort", () => reject(ctrl.signal.reason ?? new Error("aborted")), { once: true })
      timer = setTimeout(() => ctrl.abort(new Error("upstream TTFB timeout")), ttfbTimeoutMs)
    })
    try {
      return await Promise.race([
        fetchImpl(url, { ...init, headers, signal: ctrl.signal }),
        abortPromise,
      ])
    } finally {
      clearTimeout(timer)
      if (outer) outer.removeEventListener("abort", onOuterAbort)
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
    const body = method === "GET" || method === "HEAD" ? undefined : await request.text()
    const model = modelOfBody(body)
    // D6：补全类端点缺 model 是客户端请求错误（400），不是「没有可用专线 key」（404）。
    // 只在按模型路由的 relay（生产 loader 恒有 resolveToken）上把关；纯透传 relay 交上游判。
    if (resolveToken && method !== "GET" && method !== "HEAD" && !path.endsWith("/models") &&
        /\/(chat\/completions|completions|responses|messages)$/.test(path) && !model)
      return errorResponse(400, CODES.invalidRequest, "请求体缺少 model 字段")
    let token
    try { token = resolveToken ? await resolveToken(auth, model, request.signal) : tokenOf(auth) }
    catch (error) {
      if (isAbortError(error) || request.signal.aborted) return errorResponse(499, CODES.requestCancelled, "请求已取消")
      throw error
    }
    if (request.signal.aborted) return errorResponse(499, CODES.requestCancelled, "请求已取消")
    if (!token) return errorResponse(404, CODES.modelUnavailable, "当前账号没有该模型的可用专线 key")
    const outbound = { method, headers: request.headers, body, signal: request.signal }

    let res
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        res = await rawFetch(url, outbound, token)
        break
      } catch (error) {
        // B1：只对 GET 的连接层失败重试一次；超时/取消/写端点绝不重试——
        // 对 /chat/completions 重发 = 双倍计费（contract.md §P3.5 自家铁律）
        const isGet = method === "GET"
        const aborted = request.signal?.aborted || /timeout|abort/i.test(String(error?.message ?? ""))
        if (aborted) {
          // TTFB/取消真实 aborted：GET 连接错误可重试，但超时一律 504 出口（宿主识别）。
          if (/timeout/i.test(String(error?.message ?? ""))) return errorResponse(504, CODES.upstream, "上游首字节超时")
          throw error
        }
        if (attempt === 1 || !isGet) throw error
        await new Promise((r) => setTimeout(r, RETRY_DELAY_MS))
      }
    }
    if (!res) return errorResponseOf(asApiError(502, {}))

    if (path.endsWith("/models")) {
      if (!res.ok) {
        // B13：/models 错误也读 body 拿 code/message，别把上游诊断信息丢成"请求失败"
        const text = await res.text().catch(() => "")
        let payload
        try { payload = JSON.parse(text) } catch { payload = { message: text } }
        return errorResponseOf(asApiError(res.status, payload, { retryAfter: retryAfterSeconds(res.headers.get("retry-after")) }))
      }
      return res
    }

    // 非 200：读文本拿 code/message，归一后返回 OpenAI 形状错误（O9：透传上游 Retry-After）
    if (res.status !== 200) {
      const text = await res.text().catch(() => "")
      let payload
      try { payload = JSON.parse(text) } catch { payload = { message: text } }
      return errorResponseOf(asApiError(res.status, payload, { retryAfter: retryAfterSeconds(res.headers.get("retry-after")) }))
    }

    // B2：200 按【响应】content-type 分路，不由请求体 stream 标志决定——
    //   SSE → 流式透传（不读 body）；二进制 → 原样；其余（JSON/text）→ sniff 业务码。
    const ct = (res.headers.get("content-type") ?? "").toLowerCase()
    if (ct.includes("text/event-stream")) return await streamWithWatchdog(res, request.signal)
    if (BINARY_CT.test(ct)) return res
    const out = await sniffBusinessError(res)
    return out instanceof Response ? out : errorResponseOf(out)
  }
}
