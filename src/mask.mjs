// 脱敏单一真源 —— 兑换码只以 mask 形态离开插件，结果/日志/错误文案共用这一份规则。
// 修复记录：
//   R1 新建：maskCode 短码全遮、长码首尾各留 2/4 位；scrubCode 同时按字面量与大小写
//      不敏感两种方式替换，服务端 message/notes 回显整码时也不会泄漏。
//   R6 红队：短码（<=8）不再保留任何字符；scrubCode 增加「分隔符弹性」匹配
//      （KR-TEST / KR TEST / KRTEST 都能换掉）；maskCode 只接受字符串，对象绝不 String()。
//   A3-1 正则替换轮改用函数 replacer：mask 保留的首尾字符可能含 $&/$`/$'，
//      字符串 replacement 会把它们当替换模式展开（$& = 匹配到的码本身 → 码芯回泄）。
//   A4-M1 大小写不敏感字面量变体对任何码启用：短码（无分隔符、alnum<8）原先没有任何
//      变体，服务端小写回显整码原样漏出；分隔符弹性仍只对多段/够长码启用防过度匹配。
//   A4-M2 深度闸只截容器、绝不原样放行：超深字符串叶子原先绕过脱敏泄漏整码。
//   A4-M3 上游键写入用 defineProperty：__proto__ 赋值原先改写返回对象原型并静默丢字段。

const STAR = "*"
const FULL_MASK = STAR.repeat(6)

// 只认字符串；null/undefined/对象一律当空，绝不用 String({}) 拼出 [object Object]。
export function maskCode(value) {
  const s = typeof value === "string" ? value : ""
  if (!s) return ""
  const n = s.length
  if (n <= 8) return FULL_MASK
  if (n <= 16) return `${s.slice(0, 2)}${STAR.repeat(3)}${s.slice(-2)}`
  return `${s.slice(0, 4)}${STAR.repeat(3)}${s.slice(-4)}`
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

// 分隔符弹性变体：%1 按码里已有的分隔符切段再允许任意分隔符；
// 仅对够长的码启用「逐字符 + 任意分隔符」，避免短码正则过度匹配。
function variantsOf(code) {
  const out = new Set()
  // 大小写不敏感的字面量变体对任何码都启用（短码小写回显同样泄漏）；
  // 转义后是精确匹配，不会比字面量轮多匹配任何位置。
  out.add(escapeRe(code))
  const parts = code.split(/[\s._-]+/).filter(Boolean)
  if (parts.length > 1) out.add(parts.map(escapeRe).join("[\\s._-]*"))
  const alnum = code.replace(/[^A-Za-z0-9]/g, "")
  if (alnum.length >= 8) out.add(alnum.split("").map(escapeRe).join("[\\s._-]*"))
  return out
}

// 文案里出现完整兑换码就地换 mask：先字面量替换（覆盖含正则元字符的码），
// 再补一轮大小写不敏感 + 分隔符弹性（服务端把码转大小写/换分隔符回显的情况）。
export function scrubCode(value, code) {
  if (typeof value !== "string" || !value) return value
  if (typeof code !== "string" || !code) return value
  const mask = maskCode(code)
  let out = value.split(code).join(mask)
  for (const pattern of variantsOf(code)) {
    try {
      out = out.replace(new RegExp(pattern, "gi"), () => mask)
    } catch {
      // 正则构造失败（极端码）：字面量那一轮已经处理过
    }
  }
  return out
}

// 递归清洗任意 JSON 值里的兑换码（activity/notes/items 共用），只处理字符串叶子。
// 字符串在任何深度都脱敏（无递归风险）；深度闸只截容器——超深容器可能藏未脱敏
// 字符串，原样放行即泄漏，一律置 null；循环引用由此终止。标量不含码，原样保留。
export function scrubValue(value, code, depth = 0) {
  if (typeof value === "string") return scrubCode(value, code)
  if (depth > 6) return value && typeof value === "object" ? null : value
  if (Array.isArray(value)) return value.map((v) => scrubValue(v, code, depth + 1))
  if (value && typeof value === "object") {
    const out = {}
    for (const [k, v] of Object.entries(value)) {
      // 上游键（含 __proto__/constructor）一律按自有数据属性写入：
      // 裸赋值 out["__proto__"] 会改写原型并静默丢字段（AF4）。
      Object.defineProperty(out, k, { value: scrubValue(v, code, depth + 1), enumerable: true, writable: true, configurable: true })
    }
    return out
  }
  return value
}
