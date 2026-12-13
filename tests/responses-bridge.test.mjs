// Responses API 桥：KeyRuo 的 OpenAI 专线已停用 /v1/chat/completions，
// 只收 /v1/responses（且只接受流式 + 客户端标识）。这里覆盖请求翻译、
// 流式/非流式响应翻译、工具调用、用量与错误归一。
import { test } from "node:test"
import assert from "node:assert/strict"
import { createRelay } from "../src/relay.mjs"
import { chatToResponses, createTranslator, aggregateChatCompletion, parseSseLines, responsesUsage, isResponsesPlatform } from "../src/responses.mjs"

for (const k of ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "DUCKAI_PROXY",
  "https_proxy", "http_proxy", "all_proxy", "duckai_proxy"]) process.env[k] = ""

const CHAT = "https://api.keyruo.invalid/v1/chat/completions"
const sse = (events) => events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("")
const sseRes = (text) => new Response(text, { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } })

const mkRelay = (fetchImpl, opts = {}) => createRelay({
  fetchImpl,
  getAuth: async () => ({ key: "sk-audit6-fixture" }),
  tokenOf: (a) => a.key,
  resolveRoute: async () => ({ token: "sk-audit6-fixture", platform: "openai" }),
  getHeaders: () => ({ "user-agent": "bridge-test/1.0" }),
  ttfbMs: 5000, idleMs: 1000, ...opts,
})

const textEvents = (text = "你好", usage = { input_tokens: 11, output_tokens: 5, input_tokens_details: { cached_tokens: 3 } }) => [
  { type: "response.created", response: { id: "resp_1", model: "gpt-6.1-sol" } },
  { type: "response.output_text.delta", delta: text },
  { type: "response.completed", response: { id: "resp_1", status: "completed", usage } },
]

// ---- 1. 请求翻译 -------------------------------------------------------------
test("R1 chat 请求翻成 responses：system 进 instructions、流式强制、store=false", () => {
  const out = chatToResponses({
    model: "gpt-6.1-sol",
    messages: [
      { role: "system", content: "你是助手" },
      { role: "developer", content: [{ type: "text", text: "额外约束" }] },
      { role: "user", content: "你好" },
    ],
    max_tokens: 256,
    temperature: 0.3,
  })
  assert.equal(out.model, "gpt-6.1-sol")
  assert.equal(out.stream, true, "上游拒绝非流式请求，必须恒为 true")
  assert.equal(out.store, false)
  assert.equal(out.instructions, "你是助手\n\n额外约束")
  assert.equal(out.max_output_tokens, 256)
  assert.equal(out.temperature, 0.3)
  assert.deepEqual(out.input, [{ role: "user", content: [{ type: "input_text", text: "你好" }] }])
})

test("R2 工具调用往返：tools/tool_choice/工具结果都翻成 responses 形状", () => {
  const out = chatToResponses({
    model: "gpt-6.1-sol",
    messages: [
      { role: "user", content: "查天气" },
      { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "weather", arguments: '{"city":"上海"}' } }] },
      { role: "tool", tool_call_id: "call_1", content: "晴 26 度" },
    ],
    tools: [{ type: "function", function: { name: "weather", description: "查天气", parameters: { type: "object", properties: { city: { type: "string" } } } } }],
    tool_choice: { type: "function", function: { name: "weather" } },
    parallel_tool_calls: false,
  })
  assert.deepEqual(out.tools, [{ type: "function", name: "weather", description: "查天气", parameters: { type: "object", properties: { city: { type: "string" } } } }])
  assert.deepEqual(out.tool_choice, { type: "function", name: "weather" })
  assert.equal(out.parallel_tool_calls, false)
  assert.deepEqual(out.input[1], { type: "function_call", call_id: "call_1", name: "weather", arguments: '{"city":"上海"}' })
  assert.deepEqual(out.input[2], { type: "function_call_output", call_id: "call_1", output: "晴 26 度" })
})

test("R3 response_format 翻成 text.format，user 翻成 prompt_cache_key", () => {
  const out = chatToResponses({
    model: "m",
    messages: [{ role: "user", content: "x" }],
    response_format: { type: "json_schema", json_schema: { name: "out", schema: { type: "object" }, strict: true } },
    user: "session-1",
  })
  assert.deepEqual(out.text, { format: { type: "json_schema", name: "out", schema: { type: "object" }, strict: true } })
  assert.equal(out.prompt_cache_key, "session-1")
  assert.equal(chatToResponses({ model: "m", messages: [{ role: "user", content: "x" }], response_format: { type: "json_object" } }).text.format.type, "json_object")
})

// ---- 2. 响应翻译 -------------------------------------------------------------
test("R4 文本流翻译成 chat.completion.chunk，末尾带 usage 与 [DONE]", () => {
  const tr = createTranslator({ model: "gpt-6.1-sol" })
  const frames = []
  for (const ev of textEvents("你好")) frames.push(...tr.event(ev))
  frames.push(...tr.finish())
  const parsed = frames.filter((f) => f !== "[DONE]").map((f) => JSON.parse(f))
  assert.equal(parsed[0].choices[0].delta.role, "assistant")
  assert.equal(parsed.filter((c) => c.choices[0].delta.content).map((c) => c.choices[0].delta.content).join(""), "你好")
  const last = parsed[parsed.length - 1]
  assert.equal(last.choices[0].finish_reason, "stop")
  assert.equal(last.usage.prompt_tokens, 11)
  assert.equal(last.usage.completion_tokens, 5)
  assert.equal(last.usage.total_tokens, 16)
  assert.equal(last.usage.prompt_tokens_details.cached_tokens, 3)
  assert.equal(frames[frames.length - 1], "[DONE]")
})

test("R5 工具调用流：output_item.added + arguments.delta 翻成 tool_calls 分片", () => {
  const tr = createTranslator({ model: "gpt-6.1-sol" })
  const frames = [
    ...tr.event({ type: "response.created", response: { id: "resp_2" } }),
    ...tr.event({ type: "response.output_item.added", item: { type: "function_call", id: "item_1", call_id: "call_9", name: "weather" } }),
    ...tr.event({ type: "response.function_call_arguments.delta", item_id: "item_1", delta: '{"city"' }),
    ...tr.event({ type: "response.function_call_arguments.delta", item_id: "item_1", delta: ':"上海"}' }),
    ...tr.event({ type: "response.completed", response: { status: "completed", usage: { input_tokens: 4, output_tokens: 6 } } }),
  ]
  frames.push(...tr.finish())
  const parsed = frames.filter((f) => f !== "[DONE]").map((f) => JSON.parse(f))
  const calls = parsed.flatMap((c) => c.choices[0].delta.tool_calls ?? [])
  assert.equal(calls[0].id, "call_9")
  assert.equal(calls[0].function.name, "weather")
  assert.equal(calls.map((c) => c.function?.arguments ?? "").join(""), '{"city":"上海"}')
  assert.equal(parsed[parsed.length - 1].choices[0].finish_reason, "tool_calls")
})

test("R6 非流式聚合：message.content / tool_calls / usage 齐全", () => {
  const tr = createTranslator({ model: "gpt-6.1-sol" })
  for (const ev of [
    { type: "response.output_text.delta", delta: "答" },
    { type: "response.output_item.added", item: { type: "function_call", id: "i2", call_id: "call_2", name: "f" } },
    { type: "response.function_call_arguments.delta", item_id: "i2", delta: '{"a":1}' },
    { type: "response.completed", response: { status: "completed", usage: { input_tokens: 2, output_tokens: 3 } } },
  ]) tr.event(ev)
  const out = aggregateChatCompletion(tr, { model: "gpt-6.1-sol" })
  assert.equal(out.object, "chat.completion")
  assert.equal(out.choices[0].message.content, "答")
  assert.equal(out.choices[0].message.tool_calls[0].function.name, "f")
  assert.equal(out.choices[0].message.tool_calls[0].function.arguments, '{"a":1}')
  assert.equal(out.choices[0].finish_reason, "tool_calls")
  assert.equal(out.usage.total_tokens, 5)
})

test("R7 只发 done 不发 delta 的上游也能拿到正文；错误事件标记 state.error", () => {
  const tr = createTranslator({ model: "m" })
  const frames = [...tr.event({ type: "response.output_text.done", text: "整段" }), ...tr.finish()]
  assert.match(frames.join(""), /整段/)
  const bad = createTranslator({ model: "m" })
  assert.deepEqual(bad.event({ type: "error", error: { code: "rate_limit", message: "慢点" } }), [])
  assert.deepEqual(bad.state.error, { code: "rate_limit", message: "慢点" })
})

test("R8 SSE 解析跨 chunk 的半行留在 carry 里", () => {
  const a = parseSseLines("", 'event: response.created\ndata: {"type":"response.created","x":1}\n\ndata: {"ty')
  assert.equal(a.events.length, 1)
  assert.equal(a.events[0].type, "response.created")
  const b = parseSseLines(a.carry, 'pe":"response.completed"}\n\n')
  assert.equal(b.events.length, 1)
  assert.equal(b.events[0].type, "response.completed")
  assert.equal(b.carry, "")
})

test("R9 平台判定与 usage 形状", () => {
  assert.equal(isResponsesPlatform("openai"), true)
  assert.equal(isResponsesPlatform("OpenAI"), true)
  assert.equal(isResponsesPlatform("anthropic"), false)
  assert.equal(responsesUsage(undefined), undefined)
  assert.deepEqual(responsesUsage({ input_tokens: 1, output_tokens: 2 }), { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 })
})

// ---- 3. relay 集成 -----------------------------------------------------------
test("R10 relay 把 openai 专线的 chat 请求改发 /v1/responses 并聚合成 chat.completion", async () => {
  const seen = []
  const relay = mkRelay(async (url, init) => {
    seen.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) })
    return sseRes(sse(textEvents("聚合答案")))
  })
  const res = await relay(CHAT, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-6.1-sol", messages: [{ role: "user", content: "hi" }], max_tokens: 32 }),
  })
  assert.equal(res.status, 200)
  assert.equal(seen.length, 1)
  assert.match(seen[0].url, /\/v1\/responses$/)
  assert.equal(seen[0].headers.get("originator"), "codex_cli_rs")
  assert.match(seen[0].headers.get("user-agent"), /^codex_cli_rs\//)
  assert.equal(seen[0].body.stream, true)
  assert.equal(seen[0].body.store, false)
  assert.equal(seen[0].body.max_output_tokens, 32)
  const out = await res.json()
  assert.equal(out.object, "chat.completion")
  assert.equal(out.choices[0].message.content, "聚合答案")
  assert.equal(out.usage.total_tokens, 16)
})

test("R11 relay 流式客户端拿到 chat.completion.chunk 帧并以 [DONE] 结尾", async () => {
  const relay = mkRelay(async () => sseRes(sse(textEvents("流式答案"))))
  const res = await relay(CHAT, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-6.1-sol", stream: true, messages: [{ role: "user", content: "hi" }] }),
  })
  assert.equal(res.status, 200)
  assert.match(res.headers.get("content-type"), /text\/event-stream/)
  const text = await res.text()
  const frames = text.split("\n\n").map((f) => f.replace(/^data: /, "").trim()).filter(Boolean)
  assert.equal(frames[frames.length - 1], "[DONE]")
  const parsed = frames.filter((f) => f !== "[DONE]").map((f) => JSON.parse(f))
  assert.equal(parsed.every((c) => c.object === "chat.completion.chunk"), true)
  assert.match(parsed.map((c) => c.choices[0].delta.content ?? "").join(""), /流式答案/)
})

test("R12 上游 SSE 首事件即错误 → 502 + x-magpie-error，不装成功", async () => {
  const relay = mkRelay(async () => sseRes(sse([{ type: "error", error: { code: "model_not_found", message: "没有这个模型" } }])))
  const res = await relay(CHAT, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-6.1-sol", messages: [{ role: "user", content: "hi" }] }),
  })
  assert.equal(res.status, 502)
  assert.equal(res.headers.get("x-magpie-error"), "1")
  const body = await res.json()
  assert.match(body.error.message, /没有这个模型/)
})

test("R13 anthropic 专线不走桥：请求路径与 body 原样转发", async () => {
  const seen = []
  const relay = createRelay({
    fetchImpl: async (url, init) => { seen.push({ url: String(url), body: init.body }); return Response.json({ ok: true }) },
    getAuth: async () => ({ key: "k" }),
    tokenOf: () => "k",
    resolveRoute: async () => ({ token: "k", platform: "anthropic" }),
    getHeaders: () => ({}), ttfbMs: 5000, idleMs: 1000,
  })
  const res = await relay(CHAT, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "claude-x", messages: [{ role: "user", content: "hi" }] }) })
  assert.equal(res.status, 200)
  assert.match(seen[0].url, /\/v1\/chat\/completions$/)
  assert.equal(JSON.parse(seen[0].body).stream, undefined)
})

test("R14 上游 400 chat_completions_disabled 原样归一（桥不改写真实错误）", async () => {
  const relay = mkRelay(async () => Response.json({ error: { code: "chat_completions_disabled", message: "已停用" } }, { status: 400 }))
  const res = await relay(CHAT, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "gpt-6.1-sol", messages: [{ role: "user", content: "hi" }] }) })
  assert.equal(res.status, 400)
  const body = await res.json()
  assert.match(body.error.message, /已停用/)
})

// 真机形态：completed 之后连接不立刻关（实测上游如此）。等 EOF 会变成 idle 超时错误帧。
const openEndedStream = (events) => new Response(new ReadableStream({
  start(controller) {
    for (const ev of events) controller.enqueue(new TextEncoder().encode(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`))
  }, // 故意不 close
}), { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } })

test("R15 completed 后连接保持打开：流正常收尾出 [DONE]，不混入 idle 错误帧", async () => {
  const relay = mkRelay(async () => openEndedStream(textEvents("收尾")))
  const res = await relay(CHAT, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-6.1-sol", stream: true, messages: [{ role: "user", content: "hi" }] }),
  })
  const text = await res.text()
  assert.match(text, /data: \[DONE\]/)
  assert.equal(text.includes("空闲超时"), false, "completed 之后不得再等 EOF")
  assert.match(text, /收尾/)
})

test("R16 非流式客户端在 completed 后立即返回，不等连接关闭", async () => {
  const relay = mkRelay(async () => openEndedStream(textEvents("聚合")))
  const started = Date.now()
  const res = await relay(CHAT, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-6.1-sol", messages: [{ role: "user", content: "hi" }] }),
  })
  const out = await res.json()
  assert.equal(out.choices[0].message.content, "聚合")
  assert.ok(Date.now() - started < 900, `不该耗满 idle 预算，实际 ${Date.now() - started}ms`)
})
