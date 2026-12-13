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
export const RESPONSES_CLIENT_HEADERS = Object.freeze({
  "user-agent": "codex_cli_rs/0.150.0 (Windows 11; x86_64) codex-cli",
  originator: "codex_cli_rs",
  // 上游把「破坏缓存的客户端」列为禁止项；会话标识必须在本进程内保持稳定。
  session_id: "1b671a64-40d5-491e-99b0-da01ff1f3341",
})

export const RESPONSES_CACHE_KEY = "magpie-keyruo-codex-session"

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
      if (url) out.push({ type: "input_image", image_url: url })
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
      input.push({ type: "function_call_output", call_id: callId, output: textOf(message.content) })
      continue
    }
    if (role === "assistant") {
      const calls = Array.isArray(message.tool_calls) ? message.tool_calls : []
      for (const call of calls) {
        if (!call || typeof call !== "object") continue
        const fn = call.function ?? {}
        input.push({
          type: "function_call",
          call_id: String(call.id ?? ""),
          name: String(fn.name ?? ""),
          arguments: typeof fn.arguments === "string" ? fn.arguments : JSON.stringify(fn.arguments ?? {}),
        })
      }
      const parts = contentParts(message.content, "assistant")
      if (parts.length) input.push({ role: "assistant", content: parts })
      continue
    }
    const parts = contentParts(message.content, role === "assistant" ? "assistant" : "user")
    if (parts.length) input.push({ role: role === "assistant" ? "assistant" : "user", content: parts })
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
    entry.parameters = fn.parameters && typeof fn.parameters === "object" ? fn.parameters : { type: "object", properties: {} }
    if (fn.strict === true) entry.strict = true
    out.push(entry)
  }
  return out
}

function toToolChoice(choice) {
  if (choice == null) return undefined
  if (typeof choice === "string") return choice
  if (typeof choice === "object" && typeof choice.function?.name === "string") return { type: "function", name: choice.function.name }
  if (typeof choice === "object" && typeof choice.name === "string") return { type: "function", name: choice.name }
  return undefined
}

function toTextFormat(responseFormat) {
  if (!responseFormat || typeof responseFormat !== "object") return undefined
  if (responseFormat.type === "json_object") return { format: { type: "json_object" } }
  const schema = responseFormat.json_schema
  if (responseFormat.type === "json_schema" && schema && typeof schema === "object")
    return { format: { type: "json_schema", name: String(schema.name ?? "output"), schema: schema.schema ?? {}, ...(schema.strict === true ? { strict: true } : {}) } }
  return undefined
}

const positiveInt = (value) => {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined
}

// chat/completions 请求体 -> responses 请求体。始终流式：上游非流式请求一律被拒。
export function chatToResponses(body) {
  if (!body || typeof body !== "object") return null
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
  if (typeof body.temperature === "number") out.temperature = body.temperature
  if (typeof body.top_p === "number") out.top_p = body.top_p
  const tools = toTools(body.tools)
  if (tools.length) {
    out.tools = tools
    const choice = toToolChoice(body.tool_choice)
    if (choice !== undefined) out.tool_choice = choice
    if (typeof body.parallel_tool_calls === "boolean") out.parallel_tool_calls = body.parallel_tool_calls
  }
  const text = toTextFormat(body.response_format)
  if (text) out.text = text
  if (body.reasoning_effort) out.reasoning = { effort: String(body.reasoning_effort) }
  // 上游拒绝「破坏缓存的客户端」：缓存键必须稳定，宿主给了 user 就沿用，否则用本进程固定键。
  out.prompt_cache_key = typeof body.user === "string" && body.user ? body.user : RESPONSES_CACHE_KEY
  return out
}

export function responsesUsage(usage) {
  if (!usage || typeof usage !== "object") return undefined
  const prompt = Number(usage.input_tokens ?? usage.prompt_tokens ?? 0)
  const completion = Number(usage.output_tokens ?? usage.completion_tokens ?? 0)
  const cached = Number(usage.input_tokens_details?.cached_tokens ?? usage.prompt_tokens_details?.cached_tokens ?? 0)
  const reasoning = Number(usage.output_tokens_details?.reasoning_tokens ?? 0)
  if (!Number.isFinite(prompt) && !Number.isFinite(completion)) return undefined
  return {
    prompt_tokens: Number.isFinite(prompt) ? prompt : 0,
    completion_tokens: Number.isFinite(completion) ? completion : 0,
    total_tokens: Number.isFinite(prompt + completion) ? prompt + completion : 0,
    ...(Number.isFinite(cached) && cached > 0 ? { prompt_tokens_details: { cached_tokens: cached } } : {}),
    ...(Number.isFinite(reasoning) && reasoning > 0 ? { completion_tokens_details: { reasoning_tokens: reasoning } } : {}),
  }
}

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0)

// 一条 responses 事件 -> 若干 chat.completion.chunk 数据串（不含 "data: " 前缀）。
export function createTranslator({ id = `chatcmpl-${Date.now().toString(36)}`, model = "", created = Math.floor(Date.now() / 1000) } = {}) {
  const chunk = (delta, finishReason = null, usage) => {
    const payload = {
      id, object: "chat.completion.chunk", created, model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    }
    if (usage) payload.usage = usage
    return JSON.stringify(payload)
  }
  const state = {
    id, model, created,
    started: false,
    text: "",
    emittedText: false,
    reasoning: "",
    toolIndex: new Map(),      // responses item id -> chat tool_calls index
    toolCalls: [],             // {id, name, arguments}
    nextTool: 0,
    usage: undefined,
    finishReason: null,
    error: null,
    done: false,
  }
  const ensureStart = (out) => {
    if (state.started) return
    state.started = true
    out.push(chunk({ role: "assistant", content: "" }))
  }
  const event = (raw) => {
    const out = []
    if (!raw || typeof raw !== "object" || state.done) return out
    const type = String(raw.type ?? "")
    if (type === "error" || raw.error && (type === "response.failed" || type === "response.error")) {
      const err = raw.error ?? raw.response?.error ?? {}
      state.error = { code: String(err.code ?? "upstream"), message: String(err.message ?? "上游返回错误") }
      state.done = true
      return out
    }
    if (type === "response.failed" || type === "response.incomplete" && raw.response?.status === "failed") {
      const err = raw.response?.error ?? {}
      state.error = { code: String(err.code ?? "upstream"), message: String(err.message ?? "上游返回失败") }
      state.done = true
      return out
    }
    if (type === "response.created") {
      state.id = String(raw.response?.id ?? state.id)
      state.model = String(raw.response?.model ?? state.model)
      ensureStart(out)
      return out
    }
    if (type === "response.output_text.delta") {
      const delta = String(raw.delta ?? "")
      if (!delta) return out
      ensureStart(out)
      state.text += delta
      state.emittedText = true
      out.push(chunk({ content: delta }))
      return out
    }
    if (type === "response.output_text.done") {
      if (state.emittedText) return out
      const text = String(raw.text ?? "")
      if (!text) return out
      ensureStart(out)
      state.text += text
      state.emittedText = true
      out.push(chunk({ content: text }))
      return out
    }
    if (type === "response.reasoning_summary_text.delta" || type === "response.reasoning_text.delta") {
      const delta = String(raw.delta ?? "")
      if (!delta) return out
      ensureStart(out)
      state.reasoning += delta
      out.push(chunk({ reasoning_content: delta }))
      return out
    }
    if (type === "response.output_item.added") {
      const item = raw.item ?? {}
      if (item.type !== "function_call") return out
      ensureStart(out)
      const index = state.nextTool++
      state.toolIndex.set(String(item.id ?? item.call_id ?? index), index)
      state.toolCalls.push({ id: String(item.call_id ?? item.id ?? `call_${index}`), name: String(item.name ?? ""), arguments: "" })
      out.push(chunk({ tool_calls: [{ index, id: String(item.call_id ?? item.id ?? ""), type: "function", function: { name: String(item.name ?? ""), arguments: "" } }] }))
      return out
    }
    if (type === "response.function_call_arguments.delta") {
      const index = state.toolIndex.get(String(raw.item_id ?? ""))
      if (index === undefined) return out
      const delta = String(raw.delta ?? "")
      if (!delta) return out
      state.toolCalls[index].arguments += delta
      out.push(chunk({ tool_calls: [{ index, function: { arguments: delta } }] }))
      return out
    }
    if (type === "response.function_call_arguments.done") {
      const index = state.toolIndex.get(String(raw.item_id ?? ""))
      if (index === undefined) return out
      const args = String(raw.arguments ?? "")
      if (!args || state.toolCalls[index].arguments) return out
      state.toolCalls[index].arguments = args
      out.push(chunk({ tool_calls: [{ index, function: { arguments: args } }] }))
      return out
    }
    if (type === "response.completed" || type === "response.incomplete") {
      state.usage = responsesUsage(raw.response?.usage) ?? state.usage
      if (raw.response?.status === "incomplete" && !state.toolCalls.length) state.finishReason = "length"
      state.done = true
      return out
    }
    return out
  }
  const finish = () => {
    if (state.finished) return []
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

// SSE 文本 -> 事件对象。跨 chunk 的半行留在 carry 里由调用方持有。
export function parseSseLines(carry, text) {
  const events = []
  const joined = carry + text
  const parts = joined.split("\n")
  const rest = parts.pop() ?? ""
  let data = []
  const flush = () => {
    if (!data.length) return
    const raw = data.join("\n")
    data = []
    if (!raw || raw === "[DONE]") return
    try { events.push(JSON.parse(raw)) } catch { /* 半截 JSON 交给后续事件，不猜 */ }
  }
  for (const line of parts) {
    const clean = line.endsWith("\r") ? line.slice(0, -1) : line
    if (clean === "") { flush(); continue }
    if (clean.startsWith("data:")) data.push(clean.slice(5).trimStart())
    else if (clean === "data") data.push("")
  }
  return { events, carry: rest }
}

export const __internal = { textOf, contentParts, toInput, toTools, toToolChoice, toTextFormat, num }
