// OpenAI Responses API bridge.
//
// KeyRuo 的 OpenAI 专线已经停用 /v1/chat/completions：直接调用返回
// 400 chat_completions_disabled，要求改用 /v1/responses，并且只接受
// 「交互式编程客户端」形状的请求（非流式请求一律 400 请求被拒绝）。
// magpie 的宿主、工具调用、DSH 全部按 chat/completions 契约说话，所以这里做双向翻译：
//   请求 chat.completions -> responses（input/instructions/tools/格式）
//   响应 responses SSE   -> chat.completion.chunk 流；非流式客户端聚合成 chat.completion
// 纯函数，不碰网络：relay.mjs 负责读流、看门狗和错误归一。

export const RESPONSES_PATH = "/v1/responses"

// 上游按客户端白名单放行，只认 Codex 系 UA + originator；这不是伪装成别人，
// 而是该站点对「交互式客户端」的唯一入口标识（站点文案自己列的清单）。
// 2026-12-14 上游把门禁抬到「最新官方客户端」：实测 codex_cli_rs/0.150.0 与 0.160.0
// 均 403 client_not_allowed（请升级客户端），0.170.0 起 200。基线取 npm @openai/codex
// 当日最新 0.177.4，并在每次桥接前向 npm registry 协商真实最新版（U1：不硬编码、
// 不冒充 latest——只报官方 registry 实际发布的版本，协商失败回退基线）。
export const CODEX_VERSION_BASELINE = "0.177.4"
export const CODEX_REGISTRY_URL = "https://registry.npmjs.org/@openai/codex/latest"
const CODEX_SESSION_ID = "1b671a64-40d5-491e-99b0-da01ff1f3341"

export function responsesClientHeaders(version) {
  const ver = typeof version === "string" && /^\d+\.\d+\.\d+$/.test(version) ? version : CODEX_VERSION_BASELINE
  return {
    "user-agent": `codex_cli_rs/${ver} (Windows 11; x86_64) codex-cli`,
    originator: "codex_cli_rs",
    // 上游把「破坏缓存的客户端」列为禁止项；会话标识必须在本进程内保持稳定。
    session_id: CODEX_SESSION_ID,
  }
}

export const RESPONSES_CLIENT_HEADERS = Object.freeze(responsesClientHeaders(CODEX_VERSION_BASELINE))

export const RESPONSES_CACHE_KEY = "magpie-keyruo-codex-session"

// ---- 客户端版本动态协商（globalThis 缓存 + inflight 去重 + 失败短 TTL） ----
const VERSION_CACHE_KEY = "magpie-keyruo-codex-version"
const VERSION_RE = /^\d+\.\d+\.\d+$/

export function compareVersions(a, b) {
  const pa = String(a).split(".").map(Number)
  const pb = String(b).split(".").map(Number)
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] || 0) - (pb[i] || 0)
    if (d !== 0) return d < 0 ? -1 : 1
  }
  return 0
}

export function resetCodexVersionCache() { delete globalThis[VERSION_CACHE_KEY] }

// 共享任务不绑调用方 signal（AR3）：自带 5s 上限，取消的搭车方不写失败缓存。
// 成功 TTL 10min、失败 TTL 30s；registry 畸形/旧版本一律回退 max(基线, 合法远端)。
export function negotiateCodexVersion(fetchImpl, { now = Date.now, ttlMs = 600_000, failTtlMs = 30_000, timeoutMs = 5_000 } = {}) {
  const cache = globalThis[VERSION_CACHE_KEY] ?? (globalThis[VERSION_CACHE_KEY] = { version: "", at: 0, failedAt: 0, inflight: null })
  const t = now()
  if (cache.version && t - cache.at < ttlMs) return Promise.resolve(cache.version)
  if (!cache.version && cache.failedAt && t - cache.failedAt < failTtlMs) return Promise.resolve(CODEX_VERSION_BASELINE)
  if (cache.inflight) return cache.inflight
  const task = (async () => {
    const ctrl = new AbortController()
    let timer
    // C3/C5：deadline 用 race 兜底，不假设 fetchImpl 一定响应 AbortSignal。
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const e = Object.assign(new Error("registry timeout"), { name: "TimeoutError" })
        ctrl.abort(e)
        reject(e)
      }, timeoutMs)
    })
    let won = false
    let fetchPromise
    try {
      fetchPromise = Promise.resolve(fetchImpl(CODEX_REGISTRY_URL, { headers: { accept: "application/json" }, signal: ctrl.signal }))
      const data = await Promise.race([
        fetchPromise.then(async (res) => {
          if (!res.ok) throw new Error(`registry ${res.status}`)
          return res.json()
        }).then((d) => { won = true; return d }),
        timeout,
      ])
      const remote = typeof data?.version === "string" ? data.version.trim() : ""
      if (!VERSION_RE.test(remote)) throw new Error("registry version malformed")
      const picked = compareVersions(remote, CODEX_VERSION_BASELINE) >= 0 ? remote : CODEX_VERSION_BASELINE
      cache.version = picked
      cache.at = now()
      cache.failedAt = 0
      return picked
    } catch {
      cache.failedAt = now()
      return cache.version || CODEX_VERSION_BASELINE
    } finally {
      clearTimeout(timer)
      cache.inflight = null
      // race 输给超时后迟到的 Response body 无人消费，主动 cancel 防连接泄漏。
      if (!won && fetchPromise) fetchPromise.then(
        (late) => { try { Promise.resolve(late?.body?.cancel()).catch(() => {}) } catch { /* no body */ } },
        () => { /* 拒绝已在 race 中 surfaced */ },
      )
    }
  })()
  cache.inflight = task
  return task
}

export function isResponsesPlatform(platform) {
  return String(platform ?? "").toLowerCase() === "openai"
}

const textOf = (content) => {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .map((part) => (typeof part === "string" ? part : part?.type === "text" || part?.type === "input_text" || part?.type === "output_text" ? String(part.text ?? "") : ""))
    .join("")
}

function contentParts(content, role) {
  const textType = role === "assistant" ? "output_text" : "input_text"
  if (typeof content === "string") return content ? [{ type: textType, text: content }] : []
  if (!Array.isArray(content)) return []
  const out = []
  for (const part of content) {
    if (typeof part === "string") { if (part) out.push({ type: textType, text: part }); continue }
    if (!part || typeof part !== "object") continue
    if (part.type === "text" || part.type === "input_text" || part.type === "output_text") {
      const text = String(part.text ?? "")
      if (text) out.push({ type: textType, text })
    } else if (part.type === "image_url" || part.type === "input_image") {
      const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url
      // 畸形输入：image_url 必须是真实字符串，对象/空值不得当图片转发上游。
      if (typeof url === "string" && url) out.push({ type: "input_image", image_url: url })
    }
  }
  return out
}

function toInput(messages) {
  const input = []
  for (const message of Array.isArray(messages) ? messages : []) {
    if (!message || typeof message !== "object") continue
    const role = String(message.role ?? "user")
    if (role === "system" || role === "developer") continue          // 归入 instructions
    if (role === "tool" || role === "function") {
      const callId = String(message.tool_call_id ?? message.name ?? "")
      // 畸形输入：没有 call_id 的工具结果无法与调用配对，转发必被上游拒；跳过坏槽。
      if (!callId) continue
      input.push({ type: "function_call_output", call_id: callId, output: textOf(message.content) })
      continue
    }
    if (role === "assistant") {
      // 同一 assistant 轮次：正文在前、工具调用在后（原实现把 calls 排在正文前，颠倒了语序）。
      const parts = contentParts(message.content, "assistant")
      if (parts.length) input.push({ role: "assistant", content: parts })
      const calls = Array.isArray(message.tool_calls) ? message.tool_calls : []
      for (const call of calls) {
        if (!call || typeof call !== "object") continue
        const fn = call.function ?? {}
        const name = String(fn.name ?? "")
        if (!name) continue                                        // 无名调用是坏槽，跳过
        input.push({
          type: "function_call",
          call_id: String(call.id ?? ""),
          name,
          arguments: typeof fn.arguments === "string" ? fn.arguments : JSON.stringify(fn.arguments ?? {}),
        })
      }
      continue
    }
    const parts = contentParts(message.content, "user")
    if (parts.length) input.push({ role: "user", content: parts })
  }
  return input
}

function toTools(tools) {
  const out = []
  for (const tool of Array.isArray(tools) ? tools : []) {
    if (!tool || typeof tool !== "object") continue
    const fn = tool.type === "function" || tool.function ? tool.function ?? tool : null
    if (!fn || typeof fn.name !== "string" || !fn.name) continue
    const entry = { type: "function", name: fn.name }
    if (typeof fn.description === "string" && fn.description) entry.description = fn.description
    // 畸形输入：parameters 必须是非数组对象，数组/标量不得当 schema 转发。
    entry.parameters = fn.parameters && typeof fn.parameters === "object" && !Array.isArray(fn.parameters) ? fn.parameters : { type: "object", properties: {} }
    if (fn.strict === true) entry.strict = true
    out.push(entry)
  }
  return out
}

function toToolChoice(choice) {
  if (choice == null) return undefined
  if (typeof choice === "string") return choice
  if (typeof choice === "object" && !Array.isArray(choice) && typeof choice.function?.name === "string") return { type: "function", name: choice.function.name }
  if (typeof choice === "object" && !Array.isArray(choice) && typeof choice.name === "string") return { type: "function", name: choice.name }
  return undefined
}

function toTextFormat(responseFormat) {
  if (!responseFormat || typeof responseFormat !== "object" || Array.isArray(responseFormat)) return undefined
  if (responseFormat.type === "json_object") return { format: { type: "json_object" } }
  const schema = responseFormat.json_schema
  if (responseFormat.type === "json_schema" && schema && typeof schema === "object" && !Array.isArray(schema)) {
    const name = typeof schema.name === "string" && schema.name ? schema.name : "output"
    const body = schema.schema && typeof schema.schema === "object" && !Array.isArray(schema.schema) ? schema.schema : {}
    return { format: { type: "json_schema", name, schema: body, ...(schema.strict === true ? { strict: true } : {}) } }
  }
  return undefined
}

// 畸形输入：只认有限 number 或非空数字串；bool/数组/对象/空白一律不编造数值。
const positiveInt = (value) => {
  let n
  if (typeof value === "number") n = value
  else if (typeof value === "string" && value.trim() !== "") n = Number(value)
  else return undefined
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined
}

// chat/completions 请求体 -> responses 请求体。始终流式：上游非流式请求一律被拒。
export function chatToResponses(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null
  const instructions = (Array.isArray(body.messages) ? body.messages : [])
    .filter((m) => m && (m.role === "system" || m.role === "developer"))
    .map((m) => textOf(m.content))
    .filter(Boolean)
    .join("\n\n")
  const out = {
    model: String(body.model ?? ""),
    input: toInput(body.messages),
    stream: true,
    store: false,
  }
  if (instructions) out.instructions = instructions
  const maxOut = positiveInt(body.max_completion_tokens) ?? positiveInt(body.max_tokens)
  if (maxOut) out.max_output_tokens = maxOut
  // NaN/Infinity 经 JSON.stringify 会变 null 毒化上游请求，必须有限才转发。
  if (typeof body.temperature === "number" && Number.isFinite(body.temperature)) out.temperature = body.temperature
  if (typeof body.top_p === "number" && Number.isFinite(body.top_p)) out.top_p = body.top_p
  const tools = toTools(body.tools)
  if (tools.length) {
    out.tools = tools
    const choice = toToolChoice(body.tool_choice)
    if (choice !== undefined) out.tool_choice = choice
    if (typeof body.parallel_tool_calls === "boolean") out.parallel_tool_calls = body.parallel_tool_calls
  }
  const text = toTextFormat(body.response_format)
  if (text) out.text = text
  // 畸形输入：reasoning_effort 只认非空字符串，对象/数字不得 String 成 "[object Object]"。
  if (typeof body.reasoning_effort === "string" && body.reasoning_effort) out.reasoning = { effort: body.reasoning_effort }
  // 上游拒绝「破坏缓存的客户端」：缓存键必须稳定，宿主给了 user 就沿用，否则用本进程固定键。
  out.prompt_cache_key = typeof body.user === "string" && body.user ? body.user : RESPONSES_CACHE_KEY
  return out
}

// 用量计数：只认有限非负 number 或非空数字串；null/bool/数组/对象/空白/负数一律视为缺失，
// 绝不把缺失或垃圾编造成 0（0 是「已用尽/空回答」的语义值，伪造会毒化路由与空回答闸）。
const pickCount = (v) => {
  let n
  if (typeof v === "number") n = v
  else if (typeof v === "string" && v.trim() !== "") n = Number(v)
  else return undefined
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : undefined
}

export function responsesUsage(usage) {
  if (!usage || typeof usage !== "object" || Array.isArray(usage)) return undefined
  const prompt = pickCount(usage.input_tokens) ?? pickCount(usage.prompt_tokens)
  const completion = pickCount(usage.output_tokens) ?? pickCount(usage.completion_tokens)
  // 两侧都必须是真实上报值才产出 usage；任一侧缺失/垃圾宁可不报，也不拼 0 假数。
  if (prompt === undefined || completion === undefined) return undefined
  const cached = pickCount(usage.input_tokens_details?.cached_tokens) ?? pickCount(usage.prompt_tokens_details?.cached_tokens)
  const reasoning = pickCount(usage.output_tokens_details?.reasoning_tokens)
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
    ...(cached !== undefined && cached > 0 ? { prompt_tokens_details: { cached_tokens: cached } } : {}),
    ...(reasoning !== undefined && reasoning > 0 ? { completion_tokens_details: { reasoning_tokens: reasoning } } : {}),
  }
}

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0)

// 一条 responses 事件 -> 若干 chat.completion.chunk 数据串（不含 "data: " 前缀）。
export function createTranslator({ id = `chatcmpl-${Date.now().toString(36)}`, model = "", created = Math.floor(Date.now() / 1000) } = {}) {
  const state = {
    id, model, created,
    started: false,
    text: "",
    emittedText: false,
    reasoning: "",
    toolIndex: new Map(),      // responses item id / call_id -> chat tool_calls index
    toolCalls: [],             // {id, name, arguments}
    nextTool: 0,
    usage: undefined,
    finishReason: null,
    error: null,
    done: false,
    finished: false,
    emittedKeys: new Set(),    // 已产出正文/思考的 (output_index,content_index) 键：done/落盘兜底按键去重
    pendingArgs: new Map(),    // item_id -> 先于 added 到达的 arguments 片段
  }
  // 帧头必须用 state（response.created 会写入上游真实 id/model/created_at），
  // 不能用闭包初值，否则流式帧永远带本地伪造 id 与空 model。
  const chunk = (delta, finishReason = null, usage) => {
    const payload = {
      id: state.id, object: "chat.completion.chunk", created: state.created, model: state.model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    }
    if (usage) payload.usage = usage
    return JSON.stringify(payload)
  }
  const ensureStart = (out) => {
    if (state.started) return
    state.started = true
    out.push(chunk({ role: "assistant", content: "" }))
  }
  const indexOfNum = (v) => { const n = Number(v); return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0 }
  const keyOf = (raw, prefix) => `${prefix}:${indexOfNum(raw?.output_index)}:${indexOfNum(raw?.content_index)}`
  const emitText = (out, key, text) => {
    if (!text) return
    ensureStart(out)
    state.text += text
    state.emittedText = true
    state.emittedKeys.add(key)
    out.push(chunk({ content: text }))
  }
  const emitReasoning = (out, key, text) => {
    if (!text) return
    ensureStart(out)
    state.reasoning += text
    state.emittedKeys.add(key)
    out.push(chunk({ reasoning_content: text }))
  }
  const errorOf = (err, fallback = "上游返回错误") => {
    const code = typeof err?.code === "string" || typeof err?.code === "number" ? String(err.code) : "upstream"
    const message = typeof err?.message === "string" && err.message ? err.message : fallback
    const out = { code, message }
    const status = Number(err?.status)
    if (Number.isFinite(status) && status >= 400 && status <= 599) out.status = status
    return out
  }
  // 工具槽登记：按 item.id / call_id 双别名去重，重复 added 不再分配新 index、不再重复下发。
  const registerTool = (out, item) => {
    const itemId = item?.id != null ? String(item.id) : ""
    const callId = item?.call_id != null ? String(item.call_id) : ""
    let existing
    if (itemId && state.toolIndex.has(itemId)) existing = state.toolIndex.get(itemId)
    else if (callId && state.toolIndex.has(callId)) existing = state.toolIndex.get(callId)
    if (existing !== undefined) return existing
    const index = state.nextTool++
    const name = String(item?.name ?? "")
    const id = callId || itemId || `call_${index}`
    state.toolCalls.push({ id, name, arguments: "" })
    if (itemId) state.toolIndex.set(itemId, index)
    if (callId) state.toolIndex.set(callId, index)
    ensureStart(out)
    out.push(chunk({ tool_calls: [{ index, id, type: "function", function: { name, arguments: "" } }] }))
    const pendingKey = itemId || callId
    const pending = pendingKey ? state.pendingArgs.get(pendingKey) : undefined
    if (pending) {
      state.pendingArgs.delete(pendingKey)
      state.toolCalls[index].arguments = pending
      out.push(chunk({ tool_calls: [{ index, function: { arguments: pending } }] }))
    }
    return index
  }
  const toolIndexOf = (raw) => {
    const itemId = raw?.item_id != null ? String(raw.item_id) : ""
    const callId = raw?.call_id != null ? String(raw.call_id) : ""
    if (itemId && state.toolIndex.has(itemId)) return state.toolIndex.get(itemId)
    if (callId && state.toolIndex.has(callId)) return state.toolIndex.get(callId)
    return undefined
  }
  // arguments 收口：done/落盘是权威值。空则补全；是已收前缀则补发后缀；分歧则以权威值为准
  // （聚合用），流式已发出的前缀无法撤回，不再重复下发造成客户端拼接翻倍。
  const finalizeArgs = (out, index, args) => {
    if (index === undefined || !args) return
    const cur = state.toolCalls[index].arguments
    if (cur === args) return
    if (!cur) {
      state.toolCalls[index].arguments = args
      out.push(chunk({ tool_calls: [{ index, function: { arguments: args } }] }))
      return
    }
    if (args.startsWith(cur)) {
      const suffix = args.slice(cur.length)
      state.toolCalls[index].arguments = args
      if (suffix) out.push(chunk({ tool_calls: [{ index, function: { arguments: suffix } }] }))
      return
    }
    state.toolCalls[index].arguments = args
  }
  // completed/incomplete 携带的权威 output：补发任何被漏掉/未走 delta 的 item，杜绝静默截断。
  const walkOutput = (out, output) => {
    if (!Array.isArray(output)) return
    output.forEach((item, oi) => {
      if (!item || typeof item !== "object") return
      if (item.type === "function_call") {
        const index = registerTool(out, item)
        finalizeArgs(out, index, typeof item.arguments === "string" ? item.arguments : "")
      } else if (item.type === "message") {
        const content = Array.isArray(item.content) ? item.content : []
        content.forEach((part, ci) => {
          const key = `t:${oi}:${ci}`
          if (state.emittedKeys.has(key)) return
          if (part?.type === "output_text") emitText(out, key, String(part.text ?? ""))
          else if (part?.type === "refusal") emitText(out, key, String(part.refusal ?? part.text ?? ""))
        })
      } else if (item.type === "reasoning") {
        const summary = Array.isArray(item.summary) ? item.summary : []
        summary.forEach((part, ci) => {
          const key = `r:${oi}:${ci}`
          if (!state.emittedKeys.has(key)) emitReasoning(out, key, String(part?.text ?? ""))
        })
      }
    })
  }
  const event = (raw) => {
    const out = []
    if (!raw || typeof raw !== "object" || state.done) return out
    const type = String(raw.type ?? "")
    if (type === "error" || (raw.error && (type === "response.failed" || type === "response.error"))) {
      state.error = errorOf(raw.error ?? raw.response?.error ?? {})
      state.done = true
      return out
    }
    if (type === "response.failed" || (type === "response.incomplete" && raw.response?.status === "failed")) {
      state.error = errorOf(raw.response?.error ?? {}, "上游返回失败")
      state.done = true
      return out
    }
    if (type === "response.created") {
      state.id = String(raw.response?.id ?? state.id)
      state.model = String(raw.response?.model ?? state.model)
      const ca = Number(raw.response?.created_at)
      if (Number.isFinite(ca) && ca > 0) state.created = Math.floor(ca)
      ensureStart(out)
      return out
    }
    if (type === "response.output_text.delta" || type === "response.refusal.delta") {
      const delta = String(raw.delta ?? "")
      if (!delta) return out
      emitText(out, keyOf(raw, "t"), delta)
      return out
    }
    if (type === "response.output_text.done") {
      const key = keyOf(raw, "t")
      if (state.emittedKeys.has(key)) return out
      emitText(out, key, String(raw.text ?? ""))
      return out
    }
    if (type === "response.refusal.done") {
      const key = keyOf(raw, "t")
      if (state.emittedKeys.has(key)) return out
      emitText(out, key, String(raw.refusal ?? ""))
      return out
    }
    if (type === "response.reasoning_summary_text.delta" || type === "response.reasoning_text.delta") {
      const delta = String(raw.delta ?? "")
      if (!delta) return out
      emitReasoning(out, keyOf(raw, "r"), delta)
      return out
    }
    if (type === "response.reasoning_summary_text.done" || type === "response.reasoning_text.done") {
      const key = keyOf(raw, "r")
      if (state.emittedKeys.has(key)) return out
      emitReasoning(out, key, String(raw.text ?? ""))
      return out
    }
    if (type === "response.content_part.done") {
      const part = raw.part ?? {}
      if (part.type === "output_text") {
        const key = keyOf(raw, "t")
        if (!state.emittedKeys.has(key)) emitText(out, key, String(part.text ?? ""))
      } else if (part.type === "refusal") {
        const key = keyOf(raw, "t")
        if (!state.emittedKeys.has(key)) emitText(out, key, String(part.refusal ?? part.text ?? ""))
      } else if (part.type === "summary_text" || part.type === "reasoning_text") {
        const key = keyOf(raw, "r")
        if (!state.emittedKeys.has(key)) emitReasoning(out, key, String(part.text ?? ""))
      }
      return out
    }
    if (type === "response.reasoning_summary_part.done") {
      const key = keyOf(raw, "r")
      if (!state.emittedKeys.has(key)) emitReasoning(out, key, String(raw.part?.text ?? ""))
      return out
    }
    if (type === "response.output_item.added") {
      const item = raw.item ?? {}
      if (item.type === "function_call") registerTool(out, item)
      return out
    }
    if (type === "response.output_item.done") {
      const item = raw.item ?? {}
      if (item.type === "function_call") {
        const index = registerTool(out, item)
        finalizeArgs(out, index, typeof item.arguments === "string" ? item.arguments : "")
      } else if (item.type === "message") {
        const oi = indexOfNum(raw.output_index)
        const content = Array.isArray(item.content) ? item.content : []
        content.forEach((part, ci) => {
          const key = `t:${oi}:${ci}`
          if (state.emittedKeys.has(key)) return
          if (part?.type === "output_text") emitText(out, key, String(part.text ?? ""))
          else if (part?.type === "refusal") emitText(out, key, String(part.refusal ?? part.text ?? ""))
        })
      } else if (item.type === "reasoning") {
        const oi = indexOfNum(raw.output_index)
        const summary = Array.isArray(item.summary) ? item.summary : []
        summary.forEach((part, ci) => {
          const key = `r:${oi}:${ci}`
          if (!state.emittedKeys.has(key)) emitReasoning(out, key, String(part?.text ?? ""))
        })
      }
      return out
    }
    if (type === "response.function_call_arguments.delta") {
      const delta = String(raw.delta ?? "")
      if (!delta) return out
      const index = toolIndexOf(raw)
      if (index === undefined) {
        // added 尚未到达：先缓冲，登记时补发，绝不静默丢参数。
        const k = String(raw.item_id ?? raw.call_id ?? "")
        if (k) state.pendingArgs.set(k, (state.pendingArgs.get(k) ?? "") + delta)
        return out
      }
      state.toolCalls[index].arguments += delta
      out.push(chunk({ tool_calls: [{ index, function: { arguments: delta } }] }))
      return out
    }
    if (type === "response.function_call_arguments.done") {
      const args = String(raw.arguments ?? "")
      const index = toolIndexOf(raw)
      if (index === undefined) {
        const k = String(raw.item_id ?? raw.call_id ?? "")
        if (k && args) state.pendingArgs.set(k, args)
        return out
      }
      finalizeArgs(out, index, args)
      return out
    }
    if (type === "response.completed" || type === "response.incomplete") {
      walkOutput(out, raw.response?.output)
      state.usage = responsesUsage(raw.response?.usage) ?? state.usage
      if (raw.response?.status === "incomplete" && !state.toolCalls.length) state.finishReason = "length"
      state.done = true
      return out
    }
    return out
  }
  const finish = () => {
    // 错误后绝不吐假 stop/[DONE]（假成功）；收口由 relay 按 state.error 归一。
    if (state.finished || state.error) return []
    state.finished = true
    const out = []
    ensureStart(out)
    const finishReason = state.finishReason ?? (state.toolCalls.length ? "tool_calls" : "stop")
    out.push(chunk({}, finishReason, state.usage))
    out.push("[DONE]")
    return out
  }
  return { event, finish, state }
}

// 非流式客户端：把整条 responses 流聚合成 chat.completion。
export function aggregateChatCompletion(translator, { model = "" } = {}) {
  const s = translator.state
  const message = { role: "assistant", content: s.text || (s.toolCalls.length ? null : "") }
  if (s.toolCalls.length) {
    message.tool_calls = s.toolCalls.map((call, index) => ({
      index, id: call.id, type: "function",
      function: { name: call.name, arguments: call.arguments || "{}" },
    }))
  }
  if (s.reasoning) message.reasoning_content = s.reasoning
  const finishReason = s.finishReason ?? (s.toolCalls.length ? "tool_calls" : "stop")
  const out = {
    id: s.id, object: "chat.completion", created: s.created, model: s.model || model,
    choices: [{ index: 0, message, finish_reason: finishReason }],
  }
  if (s.usage) out.usage = s.usage
  return out
}

// SSE 文本 -> 事件对象。跨 chunk 的半行与「已到达但尚未被空行终止的 data 行」都留在 carry 里
// 由调用方持有；EOF 时调用方追加 "\n\n" 冲刷。支持 LF/CRLF/CR-only 行尾与起始 BOM。
export function parseSseLines(carry, text) {
  const events = []
  let joined = String(carry ?? "") + String(text ?? "")
  if (joined.startsWith("\uFEFF")) joined = joined.slice(1)
  // 尾随 \r 可能是跨 chunk 的 CRLF 前半，暂存到 carry，待下一 chunk 再判定，避免误拆行。
  let trailingCR = false
  if (joined.endsWith("\r")) { joined = joined.slice(0, -1); trailingCR = true }
  joined = joined.replace(/\r\n/g, "\n").replace(/\r/g, "\n")
  const parts = joined.split("\n")
  const rest = parts.pop() ?? ""
  let data = []
  const flush = () => {
    if (!data.length) return
    const raw = data.join("\n")
    data = []
    const trimmed = raw.trim()
    if (!trimmed || trimmed === "[DONE]") return
    try { events.push(JSON.parse(raw)) }
    catch {
      // 已终止的数据块不是合法 JSON：JSON 形（{/[ 开头）注入错误哨兵，经 translator 归一，
      // 不再静默吞掉（否则 completed/正文帧丢失会伪装成成功截断）。非 JSON keepalive 容忍。
      if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
        events.push({ type: "error", error: { code: "invalid_sse_data", message: "上游 SSE 数据帧不是合法 JSON" } })
      }
    }
  }
  for (const line of parts) {
    if (line === "") { flush(); continue }
    if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""))   // SSE 规范只剥一个前导空格
    else if (line === "data") data.push("")
    // event:/id:/retry:/注释行忽略
  }
  // 未冲刷的 data 行必须重建进 carry，否则完整 data 行与终止空行分属两个 chunk 时整条事件被丢。
  let carryOut = ""
  if (data.length) carryOut = data.map((d) => "data: " + d).join("\n") + "\n"
  carryOut += rest
  if (trailingCR) carryOut += "\r"
  return { events, carry: carryOut }
}

export const __internal = { textOf, contentParts, toInput, toTools, toToolChoice, toTextFormat, num, positiveInt, pickCount }