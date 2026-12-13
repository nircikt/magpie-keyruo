// provider 事实与模型工厂 —— 不放协议细节
// 修复记录：
//   B9  def.output 恒为【token 上限数字】；模态能力只走 def.outputCaps / def.outputModalities。
//       原先 def.output 一个字段两种语义，模态对象会污染 limit.output（P5 探针实测）。
//   B10 cost 契约形状是 {input,output,...} 对象；free 给全零对象而非标量 0。
//   P3  删除 apiId 旧别名（全新模板无旧调用方）、OUT_TEXT 与 TEXT_ONLY 合一。
import { createRequire } from "node:module"

export const PROVIDER = "keyruo"
export const PROVIDER_NAME = "KeyRuo"       // 只是本插件的 JS 常量，不是 magpie 契约；改名时与 package.json magpie.name 同步
export const BASE = "https://api.keyruo.com/v1"
export const SDK = "@ai-sdk/openai-compatible"
// F4/G11：图标从 package.json 读，与 magpie.icon 保持一处真源
export const ICON = createRequire(import.meta.url)("../package.json").magpie.icon

// capabilities.input/output 五类布尔；只写 {text:true} 不算厂商表态，会被 models.dev 投票误判
export const TEXT_ONLY = { text: true, image: false, audio: false, video: false, pdf: false }

// 静态兜底模型（动态目录拉不到时用）
// def.id = 上游真正接受的 id；外层 key（展示 id）可与之一致或不同。
// context/output 目前无实测证据，保守沿用旧值作为兜底，避免凭印象调大/调小（D6：模型目录以实测为准）。
export const MODEL_DEFS = [
  { id: "gpt-6.1-sol", name: "GPT-6.1 Sol (KeyRuo)", context: 200000, output: 32000, reasoning: false, free: false, rate: 1 },
]

// 统一产模型条目：静态(config)与动态(provider.models)共用，避免两处字段漂移。
// F4：上游 id 用 api.id 表达（0.1.5560 契约）。
// G8：顶层工具字段按位置选 toolcall(动态)/tool_call(静态)；capabilities 内恒为 toolcall。
// CF-P1..P6：rate/toolcall/attachment/name/modalities/caps 全部形状守卫——
// 上游畸形值（字符串布尔/NaN/对象/字符串模态）不得漏进宿主注册与 UI。
const boolOr = (v, fallback) => (typeof v === "boolean" ? v : fallback)
const finiteRate = (v) => (Number.isFinite(v) && v >= 0 ? v : undefined)
const capsOf = (v) => (v && typeof v === "object" && !Array.isArray(v)
  ? Object.fromEntries(Object.entries(v).filter(([, x]) => typeof x === "boolean"))
  : {})
const stringList = (v) => Array.isArray(v) && v.every((i) => typeof i === "string")
export function modelEntry(def, { dynamic = false } = {}) {
  const topToolKey = dynamic ? "toolcall" : "tool_call"
  const upstreamId = def.upstreamId ?? def.id
  // B9/A4：limit 必须是正有限数字。typeof NaN/Infinity 也是 number，不能漏进宿主；
  // 上游负数/非数字/0 不得改变压缩预算，回退已知静态保守值。
  const positiveLimit = (value, fallback) => Number.isFinite(value) && value > 0 ? value : fallback
  const contextLimit = positiveLimit(def.context, 200000)
  const outputLimit = positiveLimit(def.output, positiveLimit(def.outputLimit, 32000))
  // AE1：非 free 的 cost 只能给有限数字字段；上游畸形对象/字符串不能炸掉整批插件注册。
  const cost = def.cost && typeof def.cost === "object" && !Array.isArray(def.cost)
    ? Object.fromEntries(Object.entries(def.cost).filter(([, value]) => Number.isFinite(value)))
    : undefined
  const toolcall = boolOr(def.toolcall, true)
  const attachment = def.attachment === true
  const name = typeof def.name === "string" && def.name.trim() ? def.name : def.id
  const modalities = def.modalities && typeof def.modalities === "object" && !Array.isArray(def.modalities)
    && stringList(def.modalities.input) && stringList(def.modalities.output)
    ? { input: [...def.modalities.input], output: [...def.modalities.output] }
    : {
        input: stringList(def.inputModalities) ? [...def.inputModalities] : ["text"],
        output: stringList(def.outputModalities) ? [...def.outputModalities] : ["text"],
      }
  return {
    id: def.id,
    name,
    api: { id: upstreamId, url: def.url ?? BASE, npm: SDK },
    status: "active",
    limit: { context: contextLimit, output: outputLimit },
    [topToolKey]: toolcall,
    attachment,
    free: def.free === true,               // 只认厂商声明，不从 rate 反推
    rate: finiteRate(def.rate),
    // B10：契约形状 cost:{input,output,...}；free 给全零对象，非 free 无数据整个省略
    cost: def.free ? { input: 0, output: 0 } : cost,
    capabilities: {
      reasoning: boolOr(def.reasoning, false),
      attachment,
      toolcall,                            // capabilities 内恒为 toolcall
      input: { ...TEXT_ONLY, ...capsOf(def.inputCaps ?? def.input) },
      output: { ...TEXT_ONLY, ...capsOf(def.outputCaps) },
    },
    modalities,
  }
}

export const modelsForConfig = () => Object.fromEntries(MODEL_DEFS.map((d) => [d.id, modelEntry(d)]))
export const modelsForProvider = () => Object.fromEntries(MODEL_DEFS.map((d) => [d.id, modelEntry(d, { dynamic: true })]))
