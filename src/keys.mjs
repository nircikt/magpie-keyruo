// 一个面板账号可以有多把分组 key（claude专线 / gpt专线 …），每把 key 的 /v1/models 只返回本组模型。
// 实测 2026-12-13：面板 /api/v1/keys 返回 2 把 active 明文 key，
//   claude专线(platform=anthropic, rate 1.5) → 16 个 claude-* 模型
//   gpt专线(platform=openai,   rate 0.75) → 1 个 gpt-6.1-sol
// 只取第一把 key = 卡片永远只有一种模型（本模块存在的理由）。
// 凭据只在内存/宿主凭据文件里流转：本模块不打日志、不返回给页面。
import { SK_KEY_RE } from "./panel.mjs"

const PLATFORMS = new Set(["anthropic", "openai", "google", "deepseek", "qwen", "moonshot", "zhipu", "minimax"])

const textOf = (v) => (typeof v === "string" && v.trim() ? v.trim() : "")
const platformOf = (v) => {
  const p = textOf(v).toLowerCase()
  return PLATFORMS.has(p) ? p : ""
}
const numberOf = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null)

// 账号记录 → 可用 key 列表（账号自身 key 优先，其余按面板返回顺序）。
// 只认未脱敏、形状合法的 sk- key；重复 key 去重；损坏/缺失 metadata 不抛错。
export function apiKeyRecords(auth) {
  const out = []
  const seen = new Set()
  const push = (rawKey, meta = {}) => {
    const key = textOf(rawKey)
    if (!key || seen.has(key) || key.includes("*") || !SK_KEY_RE.test(key)) return
    seen.add(key)
    out.push({
      key,
      name: textOf(meta.name),
      groupId: numberOf(meta.groupId),
      groupName: textOf(meta.groupName),
      platform: platformOf(meta.platform),
      rate: numberOf(meta.rate),
    })
  }
  const list = Array.isArray(auth?.metadata?.apiKeys) ? auth.metadata.apiKeys : []
  const primary = textOf(auth?.key) || textOf(auth?.access)
  const primaryMeta = list.find((it) => it && typeof it === "object" && textOf(it.key) === primary)
  push(primary, primaryMeta ?? {})
  for (const it of list) if (it && typeof it === "object") push(it.key, it)
  return out
}

// 模型 id → 平台（只在目录索引缺失时作兜底，不覆盖实测归属）。
export function platformOfModel(modelId) {
  const id = textOf(modelId).toLowerCase()
  if (!id) return ""
  if (id.startsWith("claude-")) return "anthropic"
  if (/^(gpt-|chatgpt-|o[1345](-|$)|text-|davinci)/.test(id)) return "openai"
  if (id.startsWith("gemini-")) return "google"
  if (id.startsWith("deepseek-")) return "deepseek"
  if (id.startsWith("qwen")) return "qwen"
  if (id.startsWith("kimi-") || id.startsWith("moonshot-")) return "moonshot"
  if (id.startsWith("glm-")) return "zhipu"
  if (id.startsWith("minimax-")) return "minimax"
  return ""
}

// 选 key：目录实测归属 > 分组 platform 匹配；旧单 key 保留直通，多 key 未知归属不猜。
// owner 来自 catalog 的 model→key 索引；它必须仍在本账号的 key 列表里才采用（防串号）。
export function chooseKey(records, modelId, owner = "") {
  const list = Array.isArray(records) ? records.filter((r) => r && textOf(r.key)) : []
  if (!list.length) return ""
  const owned = textOf(owner)
  if (owned && list.some((r) => r.key === owned)) return owned
  const platform = platformOfModel(modelId)
  if (platform) {
    const hit = list.find((r) => r.platform === platform)
    if (hit) return hit.key
    if (list.every(r => r.platform)) return ""
  }
  return list.length === 1 ? list[0].key : ""
}

// 请求体里的 model 字段（chat/completions 与 responses 同名）；坏 JSON 一律返回空串。
// CF-K1..K4：剥 BOM（与 readJson 同口径）；未解析模板串（${X}/{{X}}）、控制字符、
// 超长（>256）model 不是模型名——透传会污染路由/缓存键/日志，一律空串走缺 model 闸。
const MODEL_ID_MAX = 256
export function modelOfBody(body) {
  if (typeof body !== "string" || !body) return ""
  try {
    const parsed = JSON.parse(body.replace(/^\uFEFF/, ""))
    const model = textOf(parsed?.model)
    if (!model || model.length > MODEL_ID_MAX) return ""
    if (/\$\{|\{\{/.test(model)) return ""
    if (/[\u0000-\u001f\u007f]/.test(model)) return ""
    return model
  } catch {
    return ""
  }
}
