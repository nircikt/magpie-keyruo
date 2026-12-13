// 认证与凭据 —— 集中处理"合并 vs 替换""顶层 key""type 最后写""一次性 token 串行"四类致命坑
// 修复记录：
//   B7  dedupeByToken 原先只合并并发——顺序两次调用会执行 2 次，一次性 refresh token 会被
//       宿主 30s 重试二次消费。新增 60s replay 闸。
//   B8  isTerminalExpiry：①嵌套 error 对象（body.error 是 {code:...}）先解包再判（原先 String()
//       成 "[object Object]"，真终局码漏判 → 死循环重试）；②模型级文案绝不判终局
//       （"model requires premium" 是模型级错误，不能标账号死）。

// SKILL §1 铁律 5：老账号兼容读取 key 优先（auth.key ?? auth.access）。
// 用 || 而非 ??：空串 key 不得挡住有效 access（rusherai BUG #405 同族）。
// A5-N4：只认非空字符串 token；数字/对象（{toString:null}）一律回 ""，
// 绝不把非字符串当 token 返回（下游 `Bearer ${token}` 会 TypeError 崩，或 sha256(number) 崩）。
export function tokenOf(auth) {
  const k = auth?.key
  if (typeof k === "string" && k) return k
  const a = auth?.access
  return typeof a === "string" && a ? a : ""
}

export function normalizeToken(raw) {
  return String(raw ?? "").trim().replace(/^Bearer\s+/i, "")
}

// 登录成功项：顶层 key/access，type 最后写（防 recordOf 的 type:"oauth" 覆盖成功项）
export function successOf(creds) {
  const { type: _ignored, ...rest } = creds ?? {}   // 先剔除传入的 type；null/undefined 不崩
  return {
    ...rest,
    type: "success",                       // ← 必须最后写：对象字面量中后者覆盖前者
  }
}

export function failedOf(error) {
  return { type: "failed", error: String(error?.message ?? error ?? "登录失败").slice(0, 500) }
}

// client.auth.set 是整体替换：必须先展开旧记录再覆盖，否则丢 refresh_token/email
export function mergedAuth(oldAuth, fresh) {
  return { ...(oldAuth ?? {}), ...fresh }
}

// 账号级串行锁：官方签名是两参 lock({path:{id}}, fn(stored))，fn 的返回值即 lock 结果。
// accountPath = provider id 或 `${provider}#${accountId}`（账号记录键），不是 refresh token。
export function withAccountLock(client, accountPath, fn) {
  if (typeof client?.auth?.lock !== "function")
    throw new Error("宿主不支持 client.auth.lock，一次性 refresh token 不能安全刷新")
  return client.auth.lock({ path: { id: accountPath } }, async (stored) => fn(stored))
}

// 进程内去重 + replay 闸：以 refresh token（凭据身份）为 key，不是 provider id。
// inflight 合并【并发】调用；replay 缓存结果 60s，防宿主 30s 重试把已轮换的一次性 token 二次消费。
const REPLAY_TTL_MS = 60_000
const REPLAY_MAX = 128
const inflight = new Map()
const replay = new Map()   // key -> { result, at }
export async function dedupeByToken(token, fn) {
  const key = String(token ?? "")
  const hit = replay.get(key)
  if (hit && Date.now() - hit.at < REPLAY_TTL_MS) return hit.result
  if (inflight.has(key)) return inflight.get(key)
  const p = Promise.resolve().then(fn)
  inflight.set(key, p)
  try {
    const result = await p
    replay.set(key, { result, at: Date.now() })
    while (replay.size > REPLAY_MAX) replay.delete(replay.keys().next().value)
    return result
  } finally {
    inflight.delete(key)
  }
}

// 刷新失败是否终局：5xx/抖动保留旧 token；模型级文案绝不判终局；401（refresh 端点）视为终局。
// B8：code 参数可能是嵌套 error 对象（body.error 是 {code:...}），先解包。
const MODELISH = /model|entitle|support|premium|tier|权限|模型/i
const unwrapCode = (c) => (c !== null && typeof c === "object" ? unwrapCode(c.code ?? c.error ?? "") : c)
export function isTerminalExpiry(code, status) {
  if (status >= 500) return false
  const s = String(unwrapCode(code) ?? "")
  if (MODELISH.test(s)) return false
  if (status === 401) return true
  return /invalid_grant|session_expired|token_expired|authorization_revoked/i.test(s)
}
