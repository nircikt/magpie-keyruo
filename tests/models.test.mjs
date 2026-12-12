// 模型字段必测：toolcall/tool_call 两位置、五模态布尔、api.id、free 语义
import { test } from "node:test"
import assert from "node:assert/strict"
import { modelEntry, modelsForConfig, modelsForProvider, TEXT_ONLY } from "../src/provider.mjs"

const def = { id: "upstream-id", name: "Upstream", free: false, rate: 0 }

test("动态模型顶层用 toolcall，config 静态用 tool_call", () => {
  const dyn = modelEntry(def, { dynamic: true })
  const stat = modelEntry(def)
  assert.ok("toolcall" in dyn && !("tool_call" in dyn))
  assert.ok("tool_call" in stat && !("toolcall" in stat))
})

test("capabilities 内恒为 toolcall（G8 回归）", () => {
  for (const dynamic of [true, false]) {
    const m = modelEntry(def, { dynamic })
    assert.ok("toolcall" in m.capabilities)
    assert.ok(!("tool_call" in m.capabilities))
  }
})

test("五模态布尔齐全，image 必须是布尔（防静默多模态误判）", () => {
  const m = modelEntry(def)
  for (const k of ["text", "image", "audio", "video", "pdf"])
    assert.equal(typeof m.capabilities.input[k], "boolean", `input.${k}`)
  assert.equal(m.capabilities.input.image, false)
  assert.equal(typeof TEXT_ONLY.image, "boolean")
})

test("上游 id 放 api.id，不产生旧字段 apiId（F4 回归）", () => {
  const m = modelEntry({ id: "display", upstreamId: "real-upstream" })
  assert.equal(m.api.id, "real-upstream")
  assert.ok(!("apiId" in m))
})

test("free 只认厂商声明，rate:0 不等于免费", () => {
  assert.equal(modelEntry({ id: "x", rate: 0 }).free, false)
  assert.equal(modelEntry({ id: "x", rate: 0, free: true }).free, true)
})

test("静态/动态工厂都产出非空模型表", () => {
  assert.ok(Object.keys(modelsForConfig()).length > 0)
  assert.ok(Object.keys(modelsForProvider()).length > 0)
})
