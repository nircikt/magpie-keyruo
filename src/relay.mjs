// 请求转发 —— TTFB 看门狗 + 流式透传 + 业务码归一 + 保守重试
// ⚠ 宿主 fetchImpl 会吞 AbortSignal，所以不能只靠 signal，必须自己加超时并真正 abort 底层请求。
// 修复记录：
//   B1  超时/取消真正 abort 底层 fetch；重试仅限 GET 连接层错误（POST 重发 = 双倍计费 + 60s 挂死）
//   B2  200 响应按【响应】content-type 决定路径，不再由请求体 stream 标志决定
//       （new-api 栈对 stream 请求回 JSON 错误信封是常态，原实现整体跳过 sniff = 错误被当流透传）
//   B3  字符串成功码 "200"/"0" 归一放行（原严格数字比较把成功信封判成 502）
//   B13 /models 错误路径也读 body 拿 code/message，不把上游诊断丢成"请求失败"
//   B14 text/plain 承载的 JSON 错误信封也 sniff（原只认 content-type 含 json）
//   P-a sniff 去 clone() 双缓冲：读一次 text，无错重包 Response（1MB 响应省 ~0.9ms + 峰值内存减半）
//   P-b 流式看门狗改单个 interval 检查 lastDataAt（万 chunk 流不再每帧建 timer + 2 个 Promise）
//   B15 idle 续期只认真实 "data:" chunk，SSE keepalive 注释（": ping"）不续期
//   U2  sniff 重包 Response 删压缩头（body 已解码却带 gzip 头 = 下游解明文失败）
//   W2  input 可能是 Request：统一 new Request(input, init) 合并，不短路丢 body/signal；
//       构造失败 400、已取消先短路 499（取消请求不得打上游计费）
//   O9  429 透传上游 Retry-After（鲁棒解析封顶 60，缺失回退 60），不再硬编码 1
import { asApiError, errorResponse, errorResponseOf, retryAfterSeconds, CODES } from "./errors.mjs"

const TTFB_TIMEOUT_MS = 30_000            // 等 headers 的上限（首字节前）
const IDLE_TIMEOUT_MS = 120_000           // body 两帧真实 data: 之间的最大空闲
const RETRY_DELAY_MS = 300
const IDLE_POLL_MS = 5_000                // 看门狗轮询间隔（远小于 IDLE_TIMEOUT，命中判定看 lastDataAt）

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
  } catch { /* 不是 JSON：原样透传文本 */ }
  return repack()
}

// B15 + P-b：单个 interval 检查 lastDataAt；只有真实 "data:" chunk 续期，
// keepalive 注释帧不续期（上游只发心跳不发数据时 120s 内会断，不再永久挂住）。
function streamWithWatchdog(res, signal) {
  const body = res.body
  if (!body) return res
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let settled = false
  let controllerRef
  let onAbort
  let lastDataAt = Date.now()
  let idleReject
  const idlePromise = new Promise((_, reject) => { idleReject = reject })
  const watchdog = setInterval(() => {
    if (Date.now() - lastDataAt > IDLE_TIMEOUT_MS) idleReject(new Error("upstream idle timeout"))
  }, IDLE_POLL_MS)
  const headers = new Headers(res.headers)
  headers.delete("content-length")       // 改写流式 body 必须删
  headers.delete("content-encoding")

  const cleanup = () => {
    clearInterval(watchdog)
    if (onAbort) signal?.removeEventListener("abort", onAbort)
  }
  onAbort = () => {
    if (settled) return
    settled = true
    cleanup()
    reader.cancel().catch(() => {})
    controllerRef?.error(new Error("aborted"))
  }

  const pump = async () => {
    try {
      while (true) {
        const { value, done } = await Promise.race([reader.read(), idlePromise])
        if (done) { settled = true; cleanup(); controllerRef.close(); return }
        try {
          if (decoder.decode(value, { stream: true }).includes("data:")) lastDataAt = Date.now()
        } catch { lastDataAt = Date.now() }   // 二进制 chunk 按"有数据"续期
        controllerRef.enqueue(value)
      }
    } catch (error) {
      if (!settled) { settled = true; cleanup(); reader.cancel().catch(() => {}); controllerRef.error(error) }
    }
  }

  const stream = new ReadableStream({
    start(controller) {
      controllerRef = controller
      signal?.addEventListener("abort", onAbort, { once: true })
      pump()
    },
    cancel(reason) { settled = true; cleanup(); return reader.cancel(reason) },
  })
  return new Response(stream, { status: res.status, statusText: res.statusText, headers })
}

export function createRelay({ fetchImpl, getAuth, tokenOf, getHeaders = () => ({}) }) {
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
      timer = setTimeout(() => ctrl.abort(new Error("upstream TTFB timeout")), TTFB_TIMEOUT_MS)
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
    const token = tokenOf(await getAuth())
    // W2：input 可能是 string / URL / Request。统一 new Request(input, init) 合并
    //（init 覆盖 input）；短路 Request 会丢自带 body/headers/signal——已取消请求照样打上游计费。
    let request
    try { request = new Request(input, init) } catch {
      return errorResponse(400, CODES.invalidRequest, "请求无法构造")
    }
    if (request.signal?.aborted) return errorResponse(499, CODES.requestCancelled, "请求已取消")
    const url = new URL(request.url)
    const path = url.pathname
    const method = request.method
    const body = method === "GET" || method === "HEAD" ? undefined : await request.text()
    const outbound = { method, headers: request.headers, body, signal: request.signal }

    let res
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        res = await rawFetch(url, outbound, token)
        break
      } catch (error) {
        // B1：只对 GET 的连接层失败重试一次；超时/取消/写端点绝不重试——
        //   对 /chat/completions 重发 = 双倍计费（contract.md §P3.5 自家铁律）
        const isGet = method === "GET"
        const aborted = request.signal?.aborted || /timeout|abort/i.test(String(error?.message ?? ""))
        if (attempt === 1 || !isGet || aborted) throw error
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
    if (ct.includes("text/event-stream")) return streamWithWatchdog(res, request.signal)
    if (BINARY_CT.test(ct)) return res
    const out = await sniffBusinessError(res)
    return out instanceof Response ? out : errorResponseOf(out)
  }
}
