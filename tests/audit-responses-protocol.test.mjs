// 协议审计回归：src/responses.mjs 的请求/响应映射、多内容索引、工具调用去重、
// usage、畸形输入、SSE 多行/CRLF/CR-only/BOM/EOF。重点证明「假成功 / 静默截断」被修复。
// 每个用例都直接 import 真实源码；对旧实现这些断言会红（见报告 red→green 证明）。
import { test } from "node:test"
import assert from "node:assert/strict"
import {
  chatToResponses, createTranslator, aggregateChatCompletion, parseSseLines,
  responsesUsage, isResponsesPlatform, __internal,
} from "../src/responses.mjs"

const framesOf = (tr, events) => {
  const frames = []
  for (const ev of events) frames.push(...tr.event(ev))
  return frames
}
const contentOf = (frames) => frames
  .filter((f) => f !== "[DONE]")
  .map((f) => JSON.parse(f))
  .map((c) => c.choices?.[0]?.delta?.content ?? "")
  .join("")
const reasoningOf = (frames) => frames
  .filter((f) => f !== "[DONE]")
  .map((f) => JSON.parse(f))
  .map((c) => c.choices?.[0]?.delta?.reasoning_content ?? "")
  .join("")
const toolDeltas = (frames) => frames
  .filter((f) => f !== "[DONE]")
  .map((f) => JSON.parse(f))
  .flatMap((c) => c.choices?.[0]?.delta?.tool_calls ?? [])

// ── 1. 请求映射 / 畸形输入 ────────────────────────────────────────────────────
test("P1 chatToResponses 拒绝数组/标量 body，不产出伪请求", () => {
  assert.equal(chatToResponses([]), null)
  assert.equal(chatToResponses([{ role: "user" }]), null)
  assert.equal(chatToResponses("x"), null)
  assert.equal(chatToResponses(null), null)
  assert.equal(chatToResponses(5), null)
  assert.ok(chatToResponses({ model: "m", messages: [{ role: "user", content: "x" }] }))
})

test("P2 NaN/Infinity temperature/top_p 不得经 JSON 变 null 毒化上游", () => {
  const base = { model: "m", messages: [{ role: "user", content: "x" }] }
  assert.equal(chatToResponses({ ...base, temperature: NaN }).temperature, undefined)
  assert.equal(chatToResponses({ ...base, temperature: Infinity }).temperature, undefined)
  assert.equal(chatToResponses({ ...base, top_p: NaN }).top_p, undefined)
  assert.equal(chatToResponses({ ...base, temperature: 0.3, top_p: 0.9 }).temperature, 0.3)
  assert.equal(chatToResponses({ ...base, temperature: 0 }).temperature, 0)
  // 序列化后不得出现 null 温度
  assert.equal(JSON.parse(JSON.stringify(chatToResponses({ ...base, temperature: NaN }))).temperature, undefined)
})

test("P3 reasoning_effort 只认非空字符串，对象/数字不编造 effort", () => {
  const base = { model: "m", messages: [{ role: "user", content: "x" }] }
  assert.equal(chatToResponses({ ...base, reasoning_effort: {} }).reasoning, undefined)
  assert.equal(chatToResponses({ ...base, reasoning_effort: 5 }).reasoning, undefined)
  assert.equal(chatToResponses({ ...base, reasoning_effort: "" }).reasoning, undefined)
  assert.deepEqual(chatToResponses({ ...base, reasoning_effort: "high" }).reasoning, { effort: "high" })
})

test("P4 max_tokens 畸形值不编造正整数；数字串/有限正数才接受", () => {
  const base = { model: "m", messages: [{ role: "user", content: "x" }] }
  assert.equal(chatToResponses({ ...base, max_tokens: true }).max_output_tokens, undefined)
  assert.equal(chatToResponses({ ...base, max_tokens: [5] }).max_output_tokens, undefined)
  assert.equal(chatToResponses({ ...base, max_tokens: 0 }).max_output_tokens, undefined)
  assert.equal(chatToResponses({ ...base, max_tokens: -3 }).max_output_tokens, undefined)
  assert.equal(chatToResponses({ ...base, max_tokens: "abc" }).max_output_tokens, undefined)
  assert.equal(chatToResponses({ ...base, max_tokens: "256" }).max_output_tokens, 256)
  assert.equal(chatToResponses({ ...base, max_tokens: 256.9 }).max_output_tokens, 256)
  assert.equal(chatToResponses({ ...base, max_tokens: 9, max_completion_tokens: 32 }).max_output_tokens, 32)
  assert.equal(__internal.positiveInt(true), undefined)
  assert.equal(__internal.positiveInt("  "), undefined)
})

test("P5 tools.parameters 数组/标量回落空 schema，不当合法参数转发", () => {
  const out = chatToResponses({
    model: "m", messages: [{ role: "user", content: "x" }],
    tools: [
      { type: "function", function: { name: "a", parameters: [] } },
      { type: "function", function: { name: "b", parameters: "nope" } },
      { type: "function", function: { name: "c", parameters: { type: "object", properties: { q: { type: "string" } } } } },
    ],
  })
  assert.deepEqual(out.tools[0].parameters, { type: "object", properties: {} })
  assert.deepEqual(out.tools[1].parameters, { type: "object", properties: {} })
  assert.deepEqual(out.tools[2].parameters, { type: "object", properties: { q: { type: "string" } } })
})

test("P6 assistant 正文在工具调用之前；无名调用/无 call_id 工具结果跳过", () => {
  const out = chatToResponses({
    model: "m",
    messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: "让我查一下", tool_calls: [
        { id: "c1", type: "function", function: { name: "f", arguments: "{}" } },
        { id: "c2", type: "function", function: { arguments: "{}" } },        // 无名 → 跳过
        null,
      ] },
      { role: "tool", tool_call_id: "c1", content: "ok" },
      { role: "tool", content: "孤儿结果" },                                  // 无 call_id → 跳过
    ],
  })
  assert.deepEqual(out.input[1], { role: "assistant", content: [{ type: "output_text", text: "让我查一下" }] })
  assert.equal(out.input[2].type, "function_call")
  assert.equal(out.input[2].name, "f")
  assert.equal(out.input[3].type, "function_call_output")
  assert.equal(out.input.length, 4, "无名调用与孤儿工具结果不得入 input")
})

test("P7 image_url 必须是真实字符串，对象/空值不当图片转发", () => {
  const parts = __internal.contentParts([
    { type: "image_url", image_url: { url: "https://x/i.png" } },
    { type: "image_url", image_url: { url: {} } },
    { type: "image_url", image_url: "" },
    { type: "input_image", image_url: "https://x/j.png" },
  ], "user")
  assert.deepEqual(parts, [
    { type: "input_image", image_url: "https://x/i.png" },
    { type: "input_image", image_url: "https://x/j.png" },
  ])
})

test("P8 response_format 畸形 name/schema 不编造；数组 responseFormat 忽略", () => {
  const base = { model: "m", messages: [{ role: "user", content: "x" }] }
  const out = chatToResponses({ ...base, response_format: { type: "json_schema", json_schema: { name: {}, schema: "bad" } } })
  assert.equal(out.text.format.name, "output")
  assert.deepEqual(out.text.format.schema, {})
  assert.equal(chatToResponses({ ...base, response_format: [] }).text, undefined)
  assert.equal(chatToResponses({ ...base, response_format: { type: "json_object" } }).text.format.type, "json_object")
})

test("P9 tool_choice 数组忽略；字符串枚举与函数名保留", () => {
  const base = { model: "m", messages: [{ role: "user", content: "x" }], tools: [{ type: "function", function: { name: "f" } }] }
  assert.equal(chatToResponses({ ...base, tool_choice: [] }).tool_choice, undefined)
  assert.equal(chatToResponses({ ...base, tool_choice: "required" }).tool_choice, "required")
  assert.deepEqual(chatToResponses({ ...base, tool_choice: { type: "function", function: { name: "f" } } }).tool_choice, { type: "function", name: "f" })
})

// ── 2. usage：不编造 0 ────────────────────────────────────────────────────────
test("P10 空/垃圾/单侧 usage 不编造 0，宁可不报", () => {
  assert.equal(responsesUsage({}), undefined)
  assert.equal(responsesUsage([]), undefined)
  assert.equal(responsesUsage({ input_tokens: "x", output_tokens: 5 }), undefined)
  assert.equal(responsesUsage({ input_tokens: 10 }), undefined)
  assert.equal(responsesUsage({ output_tokens: 10 }), undefined)
  assert.equal(responsesUsage({ input_tokens: null, output_tokens: null }), undefined)
  assert.equal(responsesUsage({ input_tokens: true, output_tokens: true }), undefined)
  assert.equal(responsesUsage({ input_tokens: -1, output_tokens: 5 }), undefined)
})

test("P11 真实 0 与数字串保留；total=prompt+completion", () => {
  assert.deepEqual(responsesUsage({ input_tokens: 0, output_tokens: 0 }), { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 })
  assert.deepEqual(responsesUsage({ input_tokens: "11", output_tokens: "5" }), { prompt_tokens: 11, completion_tokens: 5, total_tokens: 16 })
  assert.deepEqual(responsesUsage({ prompt_tokens: 2, completion_tokens: 3 }), { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 })
})

test("P12 cached/reasoning 细节：垃圾/0 省略，正值保留", () => {
  const u = responsesUsage({ input_tokens: 10, output_tokens: 5, input_tokens_details: { cached_tokens: 3 }, output_tokens_details: { reasoning_tokens: 2 } })
  assert.equal(u.prompt_tokens_details.cached_tokens, 3)
  assert.equal(u.completion_tokens_details.reasoning_tokens, 2)
  const bad = responsesUsage({ input_tokens: 10, output_tokens: 5, input_tokens_details: { cached_tokens: "x" }, output_tokens_details: { reasoning_tokens: 0 } })
  assert.equal(bad.prompt_tokens_details, undefined)
  assert.equal(bad.completion_tokens_details, undefined)
  assert.equal(__internal.pickCount(-2), undefined)
  assert.equal(__internal.pickCount("  "), undefined)
  assert.equal(__internal.pickCount(0), 0)
})

// ── 3. 响应映射：帧头用上游真实 id/model/created ──────────────────────────────
test("P13 流式帧头携带 response.created 的真实 id/model/created_at，不用闭包初值", () => {
  const tr = createTranslator({ id: "local-id", model: "req-model", created: 1000 })
  const frames = framesOf(tr, [
    { type: "response.created", response: { id: "resp_x", model: "up-model", created_at: 1700000000 } },
    { type: "response.output_text.delta", delta: "hi" },
  ])
  const first = JSON.parse(frames[0])
  assert.equal(first.id, "resp_x")
  assert.equal(first.model, "up-model")
  assert.equal(first.created, 1700000000)
  assert.equal(tr.state.id, "resp_x")
  assert.equal(tr.state.model, "up-model")
})

// ── 4. 多内容索引：done-only 第二 item 不再被全局标志吞掉 ──────────────────────
test("P14 两个 message item：item0 delta + item1 done-only 都产出（修全局 emittedText 截断）", () => {
  const tr = createTranslator({ model: "m" })
  const frames = framesOf(tr, [
    { type: "response.output_text.delta", delta: "A", output_index: 0, content_index: 0 },
    { type: "response.output_text.done", text: "B", output_index: 1, content_index: 0 },
  ])
  assert.equal(contentOf(frames), "AB")
  assert.equal(tr.state.text, "AB")
})

test("P15 同索引 done 不重复 delta 已产出的正文", () => {
  const tr = createTranslator({ model: "m" })
  const frames = framesOf(tr, [
    { type: "response.output_text.delta", delta: "A", output_index: 0, content_index: 0 },
    { type: "response.output_text.done", text: "A", output_index: 0, content_index: 0 },
  ])
  assert.equal(contentOf(frames), "A")
})

test("P16 content_part.done / output_item.done 正文兜底（无 output_text 事件也不丢）", () => {
  const a = createTranslator({ model: "m" })
  assert.equal(contentOf(framesOf(a, [{ type: "response.content_part.done", part: { type: "output_text", text: "C" }, output_index: 0, content_index: 0 }])), "C")
  const b = createTranslator({ model: "m" })
  assert.equal(contentOf(framesOf(b, [{ type: "response.output_item.done", item: { type: "message", content: [{ type: "output_text", text: "D" }] }, output_index: 0 }])), "D")
})

test("P17 completed.output 权威兜底：漏掉的正文 item 补发，不静默截断", () => {
  const tr = createTranslator({ model: "m" })
  const frames = framesOf(tr, [
    { type: "response.completed", response: { status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "E" }] }], usage: { input_tokens: 1, output_tokens: 1 } } },
  ])
  assert.equal(contentOf(frames), "E")
  assert.equal(tr.state.text, "E")
})

test("P18 refusal 文本作为正文产出，不被静默丢弃成空回答", () => {
  const a = createTranslator({ model: "m" })
  assert.equal(contentOf(framesOf(a, [{ type: "response.refusal.delta", delta: "R" }])), "R")
  const b = createTranslator({ model: "m" })
  assert.equal(contentOf(framesOf(b, [{ type: "response.refusal.done", refusal: "No" }])), "No")
})

test("P19 reasoning done-only / summary_part.done 兜底产出思考", () => {
  const a = createTranslator({ model: "m" })
  assert.equal(reasoningOf(framesOf(a, [{ type: "response.reasoning_text.done", text: "think", output_index: 0, content_index: 0 }])), "think")
  const b = createTranslator({ model: "m" })
  assert.equal(reasoningOf(framesOf(b, [{ type: "response.reasoning_summary_part.done", part: { text: "sum" }, output_index: 0, content_index: 0 }])), "sum")
})

// ── 5. 工具调用去重 / 别名 / 参数收口 ─────────────────────────────────────────
test("P20 重复 output_item.added 同一 item 只产一个 tool_call（去重）", () => {
  const tr = createTranslator({ model: "m" })
  const added = { type: "response.output_item.added", item: { type: "function_call", id: "i1", call_id: "c1", name: "f" } }
  const frames = framesOf(tr, [added, added, added])
  const calls = toolDeltas(frames).filter((c) => c.id)
  assert.equal(calls.length, 1)
  assert.equal(tr.state.toolCalls.length, 1)
  assert.equal(tr.state.nextTool, 1)
})

test("P21 arguments.delta 按 call_id 别名也能匹配到槽", () => {
  const tr = createTranslator({ model: "m" })
  const frames = framesOf(tr, [
    { type: "response.output_item.added", item: { type: "function_call", id: "i1", call_id: "c1", name: "f" } },
    { type: "response.function_call_arguments.delta", item_id: "c1", delta: '{"a":1}' },
  ])
  assert.equal(tr.state.toolCalls[0].arguments, '{"a":1}')
  assert.equal(toolDeltas(frames).map((c) => c.function?.arguments ?? "").join(""), '{"a":1}')
})

test("P22 output_item.done 携带完整 arguments：无 delta 也补全（done-only 工具）", () => {
  const tr = createTranslator({ model: "m" })
  const frames = framesOf(tr, [
    { type: "response.output_item.done", item: { type: "function_call", id: "i2", call_id: "c2", name: "g", arguments: '{"x":1}' } },
  ])
  assert.equal(tr.state.toolCalls[0].name, "g")
  assert.equal(tr.state.toolCalls[0].arguments, '{"x":1}')
  assert.equal(toolDeltas(frames).map((c) => c.function?.arguments ?? "").join(""), '{"x":1}')
})

test("P23 arguments.done 是已收前缀则补发后缀，不重复整段", () => {
  const tr = createTranslator({ model: "m" })
  const frames = framesOf(tr, [
    { type: "response.output_item.added", item: { type: "function_call", id: "i3", call_id: "c3", name: "h" } },
    { type: "response.function_call_arguments.delta", item_id: "i3", delta: '{"a"' },
    { type: "response.function_call_arguments.done", item_id: "i3", arguments: '{"a":1}' },
  ])
  assert.equal(tr.state.toolCalls[0].arguments, '{"a":1}')
  assert.equal(toolDeltas(frames).map((c) => c.function?.arguments ?? "").join(""), '{"a":1}')
})

test("P24 arguments 分歧时以 done 权威值收口聚合，不拼翻倍", () => {
  const tr = createTranslator({ model: "m" })
  framesOf(tr, [
    { type: "response.output_item.added", item: { type: "function_call", id: "i4", call_id: "c4", name: "k" } },
    { type: "response.function_call_arguments.delta", item_id: "i4", delta: "XX" },
    { type: "response.function_call_arguments.done", item_id: "i4", arguments: "YY" },
  ])
  assert.equal(tr.state.toolCalls[0].arguments, "YY")
  assert.equal(aggregateChatCompletion(tr).choices[0].message.tool_calls[0].function.arguments, "YY")
})

test("P25 先于 added 到达的 arguments 被缓冲并在登记时补发，不丢参数", () => {
  const tr = createTranslator({ model: "m" })
  const frames = framesOf(tr, [
    { type: "response.function_call_arguments.delta", item_id: "i5", delta: '{"p"' },
    { type: "response.output_item.added", item: { type: "function_call", id: "i5", call_id: "c5", name: "k" } },
    { type: "response.function_call_arguments.delta", item_id: "i5", delta: ":1}" },
  ])
  assert.equal(tr.state.toolCalls[0].arguments, '{"p":1}')
  assert.equal(toolDeltas(frames).map((c) => c.function?.arguments ?? "").join(""), '{"p":1}')
})

test("P26 completed.output 的 function_call 补全缺失 arguments", () => {
  const tr = createTranslator({ model: "m" })
  framesOf(tr, [
    { type: "response.output_item.added", item: { type: "function_call", id: "i6", call_id: "c6", name: "m" } },
    { type: "response.completed", response: { status: "completed", output: [{ type: "function_call", id: "i6", call_id: "c6", name: "m", arguments: '{"z":2}' }], usage: { input_tokens: 1, output_tokens: 1 } } },
  ])
  assert.equal(tr.state.toolCalls.length, 1)
  assert.equal(tr.state.toolCalls[0].arguments, '{"z":2}')
})

// ── 6. 错误形状 / finish 假成功守卫 ───────────────────────────────────────────
test("P27 error 后 finish() 返回 []，不吐假 stop/[DONE]；done=true", () => {
  const tr = createTranslator({ model: "m" })
  assert.deepEqual(tr.event({ type: "error", error: { code: "rate_limit", message: "慢点" } }), [])
  assert.deepEqual(tr.state.error, { code: "rate_limit", message: "慢点" })
  assert.equal(tr.state.done, true)
  assert.deepEqual(tr.finish(), [])
})

test("P28 上游 error 带 status 时附加（供 relay 分层）；无 status 严格保持 {code,message}", () => {
  const a = createTranslator({ model: "m" })
  a.event({ type: "error", error: { code: "rate_limit_exceeded", message: "Too many requests", status: 429 } })
  assert.equal(a.state.error.status, 429)
  assert.equal(a.state.error.code, "rate_limit_exceeded")
  const b = createTranslator({ model: "m" })
  b.event({ type: "error", error: { code: "model_not_found", message: "没有这个模型" } })
  assert.deepEqual(b.state.error, { code: "model_not_found", message: "没有这个模型" })
  assert.equal("status" in b.state.error, false)
})

test("P29 response.failed 无 error 字段也归一错误，不装成功", () => {
  const tr = createTranslator({ model: "m" })
  tr.event({ type: "response.failed", response: { status: "failed" } })
  assert.ok(tr.state.error)
  assert.equal(tr.state.error.code, "upstream")
  assert.equal(tr.state.done, true)
  assert.deepEqual(tr.finish(), [])
})

test("P30 正常收口仍出 stop+[DONE]（守卫不过宽）", () => {
  const tr = createTranslator({ model: "m" })
  framesOf(tr, [{ type: "response.output_text.delta", delta: "ok" }, { type: "response.completed", response: { status: "completed", usage: { input_tokens: 1, output_tokens: 1 } } }])
  const frames = tr.finish()
  assert.equal(frames[frames.length - 1], "[DONE]")
  assert.equal(JSON.parse(frames[0]).choices[0].finish_reason, "stop")
})

// ── 7. SSE 解析：跨 chunk / 多行 / CRLF / CR-only / BOM / EOF / 畸形 ────────────
test("P31 完整 data 行与终止空行分属两 chunk：事件不丢（修静默截断）", () => {
  const a = parseSseLines("", 'data: {"type":"response.completed"}\n')
  assert.equal(a.events.length, 0)
  const b = parseSseLines(a.carry, "\n")
  assert.equal(b.events.length, 1)
  assert.equal(b.events[0].type, "response.completed")
  assert.equal(b.carry, "")
})

test("P32 多行 data 跨 chunk 拼接成一条 JSON 事件", () => {
  const a = parseSseLines("", 'data: {"a":\n')
  const b = parseSseLines(a.carry, 'data: 1}\n\n')
  assert.equal(b.events.length, 1)
  assert.equal(b.events[0].a, 1)
})

test("P33 CRLF 与跨 chunk 拆开的 CRLF 都正确解析", () => {
  assert.equal(parseSseLines("", 'data: {"x":1}\r\n\r\n').events[0].x, 1)
  const a = parseSseLines("", 'data: {"x":1}\r')
  const b = parseSseLines(a.carry, "\n\n")
  assert.equal(b.events.length, 1)
  assert.equal(b.events[0].x, 1)
})

test("P34 CR-only 行尾可解析（EOF 冲刷暂存的尾随 CR）", () => {
  const a = parseSseLines("", 'data: {"x":1}\r\r')
  const b = parseSseLines(a.carry, "\n\n")
  assert.equal(b.events.length, 1)
  assert.equal(b.events[0].x, 1)
})

test("P35 起始 BOM 不吞掉首事件", () => {
  const r = parseSseLines("", '\uFEFFdata: {"x":1}\n\n')
  assert.equal(r.events.length, 1)
  assert.equal(r.events[0].x, 1)
})

test("P36 EOF 追加 '\\n\\n' 冲刷无换行尾事件", () => {
  const a = parseSseLines("", 'data: {"type":"response.completed"}')
  assert.equal(a.events.length, 0)
  const b = parseSseLines(a.carry, "\n\n")
  assert.equal(b.events.length, 1)
  assert.equal(b.events[0].type, "response.completed")
})

test("P37 已终止的畸形 JSON 注入错误哨兵；非 JSON keepalive 容忍", () => {
  const bad = parseSseLines("", "data: {bad json}\n\n")
  assert.equal(bad.events.length, 1)
  assert.equal(bad.events[0].type, "error")
  assert.equal(bad.events[0].error.code, "invalid_sse_data")
  assert.deepEqual(parseSseLines("", "data: ping\n\n").events, [])
})

test("P38 EOF 冲刷半截 JSON 报截断错误，不静默当成功", () => {
  const a = parseSseLines("", 'data: {"type":"response.comp')
  const b = parseSseLines(a.carry, "\n\n")
  assert.equal(b.events.length, 1)
  assert.equal(b.events[0].type, "error")
  assert.equal(b.events[0].error.code, "invalid_sse_data")
})

test("P39 [DONE]/注释/event/id 行不产生事件，data 正常", () => {
  assert.deepEqual(parseSseLines("", "data: [DONE]\n\n").events, [])
  const r = parseSseLines("", ': ping\nevent: response.created\nid: 1\ndata: {"x":1}\n\n')
  assert.equal(r.events.length, 1)
  assert.equal(r.events[0].x, 1)
})

test("P40 半行留在 carry，下一 chunk 补全（与旧契约一致）", () => {
  const a = parseSseLines("", 'event: response.created\ndata: {"type":"response.created","x":1}\n\ndata: {"ty')
  assert.equal(a.events.length, 1)
  const b = parseSseLines(a.carry, 'pe":"response.completed"}\n\n')
  assert.equal(b.events.length, 1)
  assert.equal(b.events[0].type, "response.completed")
  assert.equal(b.carry, "")
})

// ── 8. 聚合 / 平台判定 ────────────────────────────────────────────────────────
test("P41 聚合用 state 的真实 id/model/usage，工具参数齐全", () => {
  const tr = createTranslator({ model: "req" })
  framesOf(tr, [
    { type: "response.created", response: { id: "resp_a", model: "up" } },
    { type: "response.output_text.delta", delta: "答" },
    { type: "response.output_item.added", item: { type: "function_call", id: "i", call_id: "c", name: "f" } },
    { type: "response.function_call_arguments.delta", item_id: "i", delta: '{"a":1}' },
    { type: "response.completed", response: { status: "completed", usage: { input_tokens: 2, output_tokens: 3 } } },
  ])
  const out = aggregateChatCompletion(tr, { model: "req" })
  assert.equal(out.id, "resp_a")
  assert.equal(out.model, "up")
  assert.equal(out.choices[0].message.content, "答")
  assert.equal(out.choices[0].message.tool_calls[0].function.arguments, '{"a":1}')
  assert.equal(out.choices[0].finish_reason, "tool_calls")
  assert.equal(out.usage.total_tokens, 5)
})

test("P42 平台判定大小写不敏感", () => {
  assert.equal(isResponsesPlatform("OpenAI"), true)
  assert.equal(isResponsesPlatform("anthropic"), false)
  assert.equal(isResponsesPlatform(null), false)
})