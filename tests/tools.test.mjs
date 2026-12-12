// 工具 schema 必测：命名正则 / JSON Schema 结构 / execute 形状 / 短 key 不加前缀
// 测的是真实 fixture 模块（tests/fixtures/sample-tool.mjs = 用户复制进插件的源码），
// 不是测试文件内联字面量（内联自测 = 覆盖率 0，SKILL §8B.1 明令禁止）。
// 若插件带 tool 字段，把 fixture 内容放进 hooks.tool 后改 import 路径跑同样断言。
import { test } from "node:test"
import assert from "node:assert/strict"
import { sampleTool } from "./fixtures/sample-tool.mjs"

const TOOL_NAME_RE = /^[A-Za-z0-9_-]{1,48}$/

test("工具名符合宿主正则，且是短 key（宿主自动加前缀，具体形态随版本而异）", () => {
  for (const name of Object.keys(sampleTool)) {
    assert.match(name, TOOL_NAME_RE)
    assert.ok(!name.startsWith("magpie-"), "源码里不要写全名前缀")
  }
})

test("每个工具有 description / args / execute", () => {
  for (const [name, tool] of Object.entries(sampleTool)) {
    assert.ok(tool.description, `${name} 缺 description`)
    assert.equal(typeof tool.execute, "function", `${name} 缺 execute`)
    assert.equal(tool.args.type, "object", `${name} args 必须是 object schema`)
  }
})

test("args 写全 required / additionalProperties / 约束", () => {
  const args = sampleTool.synthesize_speech.args
  assert.ok(Array.isArray(args.required) && args.required.length > 0)
  assert.equal(args.additionalProperties, false)
  assert.equal(args.properties.text.minLength, 1)
  assert.equal(args.properties.speed.maximum, 2)
})

test("execute 返回可 JSON 序列化对象，且不抛", async () => {
  const out = await sampleTool.synthesize_speech.execute({ text: "hi" }, { abort: { throwIfAborted() {} } })
  assert.deepEqual(JSON.parse(JSON.stringify(out)), { node_id: "demo" })
})
