// 同包 tool —— KeyRuo 兑换码：redeem_code（写）/ redeem_history（读）。
//
// 凭据来源：magpie 的 plugin-auth.json（面板登录写在 metadata.panelToken/panelRefresh/
// panelExpiresAt/panelUa）。宿主凭据只读；轮换会话存到插件专属 sidecar。
// 铁律：
//   - 兑换码原样发送（不 trim、不改大小写），只拒全空白/控制字符/超长/sk-、Bearer、JWT 形态；
//   - 结果只回 masked code，服务端 message/notes 也过 scrubCode；
//   - POST 非幂等：网络/5xx/超时/坏 body/发出后取消一律 ambiguous + do_not_retry，绝不自动重发；
//   - 全局 deadline 45s，每跳 min(20s, 剩余)；剩余 < 2s 不再发请求，给 partial/timed_out；
//   - ctx.abort（宿主 55s）透传，发出前已取消则零网络且可安全重试；
//   - execute 返回可 JSON 序列化的普通对象，不抛错。
// 红队修复：
//   R7 注入路径共享去重；生产路径跨进程锁保护独立 sidecar 的刷新事务，
//      持久化失败明确携带 degraded/errors。
//   R8 INVALID_TOKEN / 裸 401 也刷新一次；刷新后仍失败才 fatal。
//   R9 所有面板请求（含刷新）统一 cred.ua，杜绝 UA 漂移导致 session family 被撤销。
//   R10 限额读取/严格成功判定见 panel.mjs；本文件负责 deadline、取消语义与脱敏输出。
//   A4-T1/T2 磁盘路径刷新共享核心不带调用方 signal：取消只脱离调用方，已发出的一次性
//      RT 轮换跑完并落盘（下次采纳、零再刷）；锁等待阶段取消仍即时终止、零网络。
import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

import { dedupeByToken } from "./auth.mjs"
import { raceAbort, isAbortError } from "./abort.mjs"
import { generationOf, storedSession, rotateStoredSession } from "./panel-store.mjs"
import { PROVIDER } from "./provider.mjs"
import { maskCode, scrubCode, scrubValue } from "./mask.mjs"
import {
  HISTORY_PAGE_SIZE_MAX, MAX_CODE_LENGTH, PANEL_TIMEOUT_MS, PANEL_UA,
  classifyPanelError, fetchMe, fetchRedeemHistory, redeemOnce, refreshPanelSession,
  failureOf,
} from "./panel.mjs"

const DEADLINE_MS = 45_000
const MIN_HOP_MS = 2_000
const DEFAULT_HISTORY_LIMIT = 10

const normCode = (v) => String(v ?? "").trim().toUpperCase().replace(/[\s.-]+/g, "_")
const elapsed = (start) => Math.max(0, Date.now() - start)

const TOKEN_SHAPES = [
  { re: /^sk-/i, label: "sk- 开头的 API key" },
  { re: /^Bearer\s+/i, label: "Bearer 令牌" },
  { re: /^eyJ[A-Za-z0-9_-]{8,}\./, label: "JWT 令牌" },
]

export function magpieConfigDir() {
  return process.env.MAGPIE_CONFIG || join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "magpie")
}

// ctx.directory 是会话工作目录（宿主实证），其下有 plugin-auth.json 才优先用；否则回退 magpie 配置目录。
export function storeDirOf(directory) {
  const dir = String(directory ?? "")
  if (dir && existsSync(join(dir, "plugin-auth.json"))) return dir
  return magpieConfigDir()
}

// 读凭据：区分「文件不存在/空」「损坏」「正常」——损坏绝不能伪装成未登录。
export function readAuthStore(file) {
  if (!existsSync(file)) return { ok: true, exists: false, store: {} }
  let raw
  try {
    raw = readFileSync(file, "utf8").replace(/^\uFEFF/, "")
  } catch (error) {
    return { ok: false, exists: true, corrupt: true, store: {}, error: String(error?.message ?? error) }
  }
  if (raw.trim() === "") return { ok: true, exists: true, store: {} }
  try {
    const store = JSON.parse(raw)
    if (!store || typeof store !== "object" || Array.isArray(store)) {
      return { ok: false, exists: true, corrupt: true, store: {}, error: "顶层不是对象" }
    }
    return { ok: true, exists: true, store }
  } catch (error) {
    return { ok: false, exists: true, corrupt: true, store: {}, error: String(error?.message ?? error) }
  }
}

export function accountRecords(store) {
  return Object.keys(store ?? {})
    .filter((key) => key === PROVIDER || key.startsWith(`${PROVIDER}#`))
    .map((key) => ({ key, auth: store[key] }))
    .filter((rec) => rec.auth && typeof rec.auth === "object")
}

export function credentialOf(auth) {
  const md = auth?.metadata && typeof auth.metadata === "object" ? auth.metadata : {}
  return {
    token: typeof md.panelToken === "string" ? md.panelToken : "",
    refresh: typeof md.panelRefresh === "string" ? md.panelRefresh : "",
    expiresAt: typeof md.panelExpiresAt === "number" && Number.isFinite(md.panelExpiresAt) ? md.panelExpiresAt : null,
    ua: typeof md.panelUa === "string" && md.panelUa.trim() ? md.panelUa.trim() : PANEL_UA,
  }
}

// 多账号：want 为空优先挑有面板登录态的账号；否则按账号键 / 邮箱 / accountId 精确匹配，不静默换号。
export function pickAccountRecord(store, want = "") {
  const all = accountRecords(store)
  const accounts = all.map((rec) => rec.key)
  const w = String(want ?? "").trim()
  if (!w) {
    const withPanel = all.find((item) => credentialOf(item.auth).token)
    return { rec: withPanel ?? all[0] ?? null, accounts }
  }
  const rec = all.find((item) =>
    item.key === w ||
    item.key === `${PROVIDER}#${w}` ||
    String(item.auth?.metadata?.email ?? "") === w ||
    String(item.auth?.accountId ?? "") === w
  ) ?? null
  return { rec, accounts }
}

// 兑换码本地闸：原样发送，只拒全空白 / 控制字符 / 超长 / 明显是凭据的形态。
export function validateRedeemCode(code) {
  if (typeof code !== "string") {
    return { ok: false, code: "INVALID_CODE", message: "兑换码必须是字符串", hint: "把兑换码原样传入 code 字段" }
  }
  if (code.trim() === "") {
    return { ok: false, code: "INVALID_CODE_EMPTY", message: "兑换码不能为空或全空白", hint: "把兑换码原样传入 code 字段" }
  }
  if (/[\u0000-\u001F\u007F]/.test(code)) {
    return { ok: false, code: "INVALID_CODE_CONTROL", message: "兑换码含控制字符", hint: "去掉换行/制表符等控制字符后重试" }
  }
  if (code.length > MAX_CODE_LENGTH) {
    return { ok: false, code: "INVALID_CODE_TOO_LONG", message: `兑换码超过 ${MAX_CODE_LENGTH} 字符`, hint: "核对是否误粘贴了整段文本" }
  }
  for (const shape of TOKEN_SHAPES) {
    if (shape.re.test(code.trimStart())) {
      return {
        ok: false,
        code: "INVALID_CODE_TOKEN_SHAPE",
        message: `这看起来是${shape.label}，不是兑换码`,
        hint: "兑换码请在 KeyRuo 面板的兑换入口复制；sk API key / 登录令牌都不能兑换",
      }
    }
  }
  return { ok: true }
}

// INVALID_TOKEN / 裸 401 也可能是会话过期，先刷新一次再判定。
const shouldRefresh = (failure) => {
  const code = normCode(failure?.code)
  if (code === "TOKEN_EXPIRED" || code === "INVALID_TOKEN") return true
  if (code === "SESSION_BINDING_MISMATCH" || code === "TOKEN_REVOKED" || code === "USER_INACTIVE") return false
  return Number(failure?.httpStatus ?? failure?.http_status) === 401
}

const isAuthish = (failure) => {
  const code = normCode(failure?.code)
  if (code === "TOKEN_EXPIRED" || code === "INVALID_TOKEN") return true
  if (code === "SESSION_BINDING_MISMATCH" || code === "TOKEN_REVOKED" || code === "USER_INACTIVE") return true
  const status = Number(failure?.httpStatus ?? failure?.http_status)
  return status === 401
}

// 兑换成功 data 的白名单：只放行可公开的活动字段，code 类字段一律不进来。
const ACTIVITY_KEYS = [
  "type", "value", "amount", "unit", "currency", "plan", "plan_name", "duration_days", "days",
  "balance_delta", "concurrency_delta", "new_balance", "new_concurrency",
  "redeemed_at", "used_at", "expires_at", "expires_in", "status", "note", "notes", "message",
]

function activityOf(data, code) {
  const out = {}
  const src = data && typeof data === "object" && !Array.isArray(data) ? data : {}
  for (const key of ACTIVITY_KEYS) {
    if (src[key] === undefined || src[key] === null) continue
    out[key] = scrubValue(src[key], code)
  }
  return out
}

// 去重键必须取脱敏前的原始 code/used_at/status（pick 优先级与 maskItem 一致）：
// maskCode 把 ≤8 位短码全遮成 ******、长码只留首尾，不同码会得到相同 mask，
// 按 code_masked 去重会把同时间同状态的不同兑换记录静默丢行。
// 原始值只进本函数局部 Set，绝不进返回值/日志。
const rawHistoryKey = (item) => {
  const src = item && typeof item === "object" ? item : {}
  const pick = (...keys) => {
    for (const key of keys) if (src[key] !== undefined && src[key] !== null) return src[key]
    return null
  }
  const code = textOf(pick("code", "redeem_code", "redeemCode"))
  // 缺码记录没有可靠身份，不据空串合并；JSON 数组编码避免字段中 NUL 引起拼接碰撞。
  if (!code) return null
  return JSON.stringify([
    code,
    textOf(pick("used_at", "usedAt", "redeemed_at", "redeemedAt")),
    textOf(pick("status", "state")),
  ])
}

const numOf = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null)

const deltaOf = (before, after) => {
  if (before === null || after === null) return null
  const d = Math.round((after - before) * 1e6) / 1e6
  return Object.is(d, -0) ? 0 : d
}

const serverMessage = (result, code, fallback) => {
  const raw = result?.json?.message
  const text = typeof raw === "string" && raw.trim() && raw.trim().toLowerCase() !== "success" ? raw.trim() : fallback
  return scrubCode(text, code).slice(0, 500)
}

const textOf = (v) => (typeof v === "string" ? v : typeof v === "number" && Number.isFinite(v) ? String(v) : "")
const valueOf = (v) => {
  if (typeof v === "number" && Number.isFinite(v)) return v
  if (typeof v === "string") return v
  if (v && typeof v === "object") {
    const inner = v.amount ?? v.value
    if (typeof inner === "number" && Number.isFinite(inner)) return inner
    if (typeof inner === "string") return inner
    return null
  }
  return null
}

const maskItem = (item) => {
  const src = item && typeof item === "object" ? item : {}
  const pick = (...keys) => {
    for (const key of keys) if (src[key] !== undefined && src[key] !== null) return src[key]
    return null
  }
  const raw = textOf(pick("code", "redeem_code", "redeemCode"))
  const value = valueOf(pick("value", "amount"))
  return {
    code_masked: maskCode(raw),
    type: scrubCode(textOf(pick("type", "kind")), raw),
    value: typeof value === "string" ? scrubCode(value, raw) : value,
    status: scrubCode(textOf(pick("status", "state")), raw),
    used_at: scrubCode(textOf(pick("used_at", "usedAt", "redeemed_at", "redeemedAt")), raw),
    group: scrubCode(textOf(pick("group", "group_name", "groupName")), raw),
  }
}

// limit 只接受数字/数字字符串；null、""、空白都回默认 10（绝不吞成 0 再夹成 1）。
function limitOf(raw) {
  if (raw === null || raw === undefined) return DEFAULT_HISTORY_LIMIT
  if (typeof raw === "string" && raw.trim() === "") return DEFAULT_HISTORY_LIMIT
  const n = Number(raw)
  if (!Number.isFinite(n)) return DEFAULT_HISTORY_LIMIT
  return Math.min(HISTORY_PAGE_SIZE_MAX, Math.max(1, Math.floor(n)))
}

export function createKeyRuoTools({
  fetchImpl = globalThis.fetch,
  timeoutMs = PANEL_TIMEOUT_MS,
  deadlineMs = DEADLINE_MS,
  storeDir = undefined,
  readStore = undefined,
  writeStore = undefined,
} = {}) {
  const hopCapMs = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Math.floor(Number(timeoutMs)) : PANEL_TIMEOUT_MS
  const budgetMs = Number.isFinite(Number(deadlineMs)) && Number(deadlineMs) > 0 ? Math.floor(Number(deadlineMs)) : DEADLINE_MS
  const loadStore = (ctx) => {
    if (typeof readStore === "function") return { ok: true, exists: true, store: readStore() ?? {}, file: "" }
    const dir = storeDir ?? storeDirOf(ctx?.directory)
    const file = join(dir, "plugin-auth.json")
    return { ...readAuthStore(file), file }
  }

  const accountOf = (ctx, want) => {
    const loaded = loadStore(ctx)
    if (!loaded.ok) return { loaded, storeError: true, accounts: [], accountKey: PROVIDER, cred: null }
    const { rec, accounts } = pickAccountRecord(loaded.store, want)
    if (!rec) return { loaded, rec: null, accounts, accountKey: PROVIDER, cred: null }
    const generation = generationOf(rec.auth)
    const original = credentialOf(rec.auth)
    try {
      const cred = loaded.file ? storedSession(loaded.file, rec.key, generation, original) : original
      return { loaded, rec, accounts, accountKey: rec.key, cred, generation }
    } catch {
      return { loaded, rec, accounts, accountKey: rec.key, cred: original, sessionError: true }
    }
  }

  const storeCorrupt = (accountKey, started) => ({
    success: false,
    error_category: "SERVER",
    code: "STORE_CORRUPT",
    message: "凭据文件 plugin-auth.json 解析失败（可能被写坏），无法读取面板登录态",
    http_status: null,
    retryable: false,
    fatal: true,
    hint: "先修复或用面板账号重新登录；不要在损坏的文件上直接覆盖其他账号凭据",
    account: accountKey,
    elapsed_ms: elapsed(started),
  })

  const signInFailure = (accountKey, accounts, reason, code = "PANEL_SIGN_IN_REQUIRED") => ({
    success: false,
    error_category: "AUTH",
    code,
    message: reason,
    http_status: null,
    retryable: false,
    fatal: true,
    hint: "先在 magpie 里用「KeyRuo 面板账号（邮箱+密码）」登录；sk API key 不能兑换兑换码",
    account: accountKey,
    ...(accounts?.length ? { accounts } : {}),
  })

  // 注入路径保留 writeStore；生产刷新由独立 sidecar 磁盘事务持久化。
  const persistSession = async (file, accountKey, renewed) => {
    const patch = {
      account: accountKey,
      panelToken: renewed.accessToken,
      panelRefresh: renewed.refreshToken,
      panelExpiresAt: renewed.expiresAt,
    }
    if (typeof writeStore === "function") {
      try {
        const saved = await writeStore(patch)
        return { ok: saved !== false && saved?.ok !== false }
      } catch {
        return { ok: false }
      }
    }
    return { ok: renewed.persisted === true }
  }

  const persistWithDiagnostics = async (file, accountKey, renewed, diagnostics, errors) => {
    const saved = await persistSession(file, accountKey, renewed)
    if (!saved.ok) {
      errors.push("SESSION_PERSIST_FAILED: 面板会话已轮换但未能持久化，下次可能需重新登录")
      diagnostics.degraded = true
      diagnostics.errors = errors
    }
  }

  // 模块级 dedupeByToken 跨工厂实例共享；测试使用独立 RT 隔离，不隔离生产实例。
  const refreshShared = async (accountKey, cred, signal, hopTimeoutMs, loaded, generation, remainingMs) => {
    if (loaded.file && typeof writeStore !== "function") {
      const work = rotateStoredSession({ hostFile: loaded.file, account: accountKey, generation, credential: cred,
        signal, timeoutMs: remainingMs,
        // 刷新 POST 是共享核心，不带调用方 signal：取消只让调用方脱离等待（raceAbort），
        // 已发出的一次性 RT 轮换必须跑完并落盘——否则下一次刷新拿已烧掉的 RT 必败（AE10）。
        // 锁等待阶段仍接 signal：未发出任何网络请求时取消即终止，不留后台僵尸。
        refresh: (remaining) => refreshPanelSession({ refreshToken: cred.refresh, ua: cred.ua, fetchImpl,
          timeoutMs: Math.min(hopCapMs, remaining) }),
      })
      if (!signal) return work
      try { return await raceAbort(work, signal) }
      catch (error) {
        if (isAbortError(error)) return { ok: false, aborted: true, message: "刷新已取消" }
        throw error
      }
    }
    const key = JSON.stringify(["keyruo-panel", accountKey, cred.refresh])
    const shared = dedupeByToken(key, async () => {
      const out = await refreshPanelSession({
        refreshToken: cred.refresh,
        ua: cred.ua,
        fetchImpl,
        timeoutMs: hopTimeoutMs,
      })
      if (!out.ok) throw Object.assign(new Error(out.message || "面板会话刷新失败"), { refreshOut: out })
      return out
    }).catch((error) => {
      const out = error?.refreshOut ?? {}
      return { ok: false, aborted: out.aborted === true, failure: out.failure, message: out.message ?? String(error?.message ?? error) }
    })
    // 共享刷新不携带首个调用方的 signal：一方取消只让该方立即返回，绝不毒化搭车方。
    if (!signal) return shared
    try { return await raceAbort(shared, signal) }
    catch (error) {
      if (isAbortError(error)) return { ok: false, aborted: true, message: "刷新已取消" }
      throw error
    }
  }

  return {
    redeem_code: {
      description:
        "用 KeyRuo 面板账号（JWT）兑换兑换码。sk API key 不能兑换。code 原样发送（不 trim、不改大小写）。" +
        "这是非幂等写操作：网络错误/5xx/超时/请求发出后被取消都返回 ambiguous:true 与 do_not_retry:true，绝不要直接重提；先用 redeem_history 确认是否已到账。",
      args: {
        type: "object",
        properties: {
          code: {
            type: "string",
            minLength: 1,
            maxLength: MAX_CODE_LENGTH,
            description: "兑换码，原样发送（不要手动去空格或改大小写）",
          },
          account: {
            type: "string",
            description: "多账号时选哪个（账号键如 keyruo#邮箱、邮箱或 accountId；缺省用第一个面板账号）",
          },
        },
        required: ["code"],
        additionalProperties: false,
      },
      async execute(args, ctx = {}) {
        const started = Date.now()
        const deadlineAt = started + budgetMs
        const remaining = () => deadlineAt - Date.now()
        const hasBudget = () => remaining() >= MIN_HOP_MS
        const hopTimeout = () => Math.max(1, Math.min(hopCapMs, remaining()))

        const code = args?.code
        const masked = maskCode(typeof code === "string" ? code : "")
        const { loaded, storeError, sessionError, generation, accountKey, accounts, cred } = accountOf(ctx, args?.account)
        const base = { account: accountKey, redeemed_code_masked: masked }
        if (sessionError) return { ...base, success: false, code: "PANEL_SESSION_STORE_CORRUPT", error_category: "SERVER", retryable: false, message: "插件面板会话文件损坏，请恢复备份后重试" }

        const local = validateRedeemCode(code)
        if (!local.ok) {
          return {
            ...base, success: false, error_category: "INVALID", code: local.code, message: local.message,
            http_status: null, retryable: false, fatal: false, hint: local.hint, elapsed_ms: elapsed(started),
          }
        }
        if (storeError) return { ...base, ...storeCorrupt(accountKey, started) }
        if (!cred?.token) {
          return { ...base, ...signInFailure(accountKey, accounts, "当前账号没有 KeyRuo 面板登录态（只有 sk API key，不能兑换）"), elapsed_ms: elapsed(started) }
        }
        const signal = ctx?.abort
        if (signal?.aborted) {
          return { ...base, success: false, cancelled: true, message: "请求已取消（未发出任何网络请求）", elapsed_ms: elapsed(started) }
        }
        if (!hasBudget()) {
          return {
            ...base, success: false, error_category: "NETWORK", code: "DEADLINE",
            message: `面板请求预算（${budgetMs}ms）不足，未发出兑换请求`, http_status: null,
            retryable: false, timed_out: true, partial: true, hint: "未发出兑换，可安全重试",
            elapsed_ms: elapsed(started),
          }
        }

        const errors = []
        let token = cred.token
        let refreshed = false

        const snapshot = async (label) => {
          if (!hasBudget()) { errors.push(`${label}: DEADLINE`); return null }
          if (signal?.aborted) { errors.push(`${label}: ABORTED`); return null }
          const me = await fetchMe({ token, ua: cred.ua, fetchImpl, signal, timeoutMs: hopTimeout() })
          if (me.ok) return me
          errors.push(`${label}: ${scrubCode(String(me.failure?.code ?? "ME_FAILED"), code)}`)
          return null
        }

        const abortedAfterSend = () => ({
          ...base, success: false, error_category: "NETWORK", code: "ABORTED_AFTER_SEND",
          message: "兑换请求已发出后被取消，服务端是否执行未知", http_status: null,
          retryable: false, ambiguous: true, do_not_retry: true, partial: true, timed_out: false,
          hint: "请求可能已执行：先用 redeem_history 确认是否到账，不要直接重提兑换",
          ...(refreshed ? { refreshed: true } : {}),
          elapsed_ms: elapsed(started),
        })

        const before = await snapshot("balance_before")
        if (signal?.aborted) {
          return { ...base, success: false, cancelled: true, message: "请求已取消（未发出兑换请求）", elapsed_ms: elapsed(started) }
        }
        if (!hasBudget()) {
          return {
            ...base, success: false, error_category: "NETWORK", code: "DEADLINE",
            message: "前置查询后预算不足，未发出兑换请求", http_status: null,
            retryable: false, timed_out: true, partial: true, hint: "未发出兑换，可安全重试",
            elapsed_ms: elapsed(started),
          }
        }
        let result = await redeemOnce({ code, token, ua: cred.ua, fetchImpl, signal, timeoutMs: hopTimeout() })
        if (result?.aborted) return { ...base, ...abortedAfterSend() }
        let failure = failureOf(result)

        let refreshAttempted = false
        if (failure && shouldRefresh(failure) && cred.refresh) {
          if (!hasBudget()) {
            return {
              ...base, success: false, error_category: "NETWORK", code: "DEADLINE",
              message: "面板会话已过期但预算不足，未刷新会话", http_status: null,
              retryable: false, timed_out: true, partial: true,
              hint: "首个兑换请求被 401 拒绝（未执行）；可安全重试", elapsed_ms: elapsed(started),
            }
          }
          refreshAttempted = true
          const renewed = await refreshShared(accountKey, cred, signal, hopTimeout(), loaded, generation, remaining())
          if (renewed.ok) {
            token = renewed.accessToken
            refreshed = true
            // 立即尝试落盘；失败诊断随 base 保留到成功、失败、取消及预算早退结果。
            await persistWithDiagnostics(loaded?.file, accountKey, renewed, base, errors)
            if (signal?.aborted) {
              return { ...base, success: false, cancelled: true, message: "兑换已取消（首个请求被 401 拒绝，未执行）", refreshed: true, elapsed_ms: elapsed(started) }
            }
            if (!hasBudget()) {
              return {
                ...base, success: false, error_category: "NETWORK", code: "DEADLINE",
                message: "刷新会话后预算不足，未重发兑换请求", http_status: null,
                retryable: false, timed_out: true, partial: true, refreshed: true,
                hint: "首个兑换请求被 401 拒绝（未执行）；可稍后重试", elapsed_ms: elapsed(started),
              }
            }
            result = await redeemOnce({ code, token, ua: cred.ua, fetchImpl, signal, timeoutMs: hopTimeout() })
            if (result?.aborted) return { ...base, ...abortedAfterSend() }
            failure = failureOf(result)
          } else if (renewed.aborted) {
            return { ...base, success: false, cancelled: true, message: "兑换已取消（首个请求被 401 拒绝，未执行）", elapsed_ms: elapsed(started) }
          } else {
            const cls = renewed.failure ?? { error_category: "AUTH", code: "REFRESH_FAILED", message: "面板会话刷新失败", http_status: null, retryable: false, fatal: true, hint: "请重新用面板账号登录" }
            return {
              ...base, success: false, ...cls,
              message: scrubCode(`面板会话已过期，刷新失败：${renewed.message ?? "未知原因"}`, code),
              hint: cls.hint ?? "请重新用面板账号登录",
              refreshed: false,
              elapsed_ms: elapsed(started),
            }
          }
        }

        if (failure) {
          const cls = classifyPanelError(failure, { method: "POST" })
          if (refreshAttempted && isAuthish(failure)) {
            cls.fatal = true
            cls.hint = "刷新面板会话后仍被拒绝，请重新用面板账号登录"
          }
          return {
            ...base, success: false, ...cls,
            message: scrubCode(cls.message || "兑换失败", code),
            hint: scrubCode(cls.hint || "", code),
            ...(refreshed ? { refreshed: true } : {}),
            elapsed_ms: elapsed(started),
          }
        }

        const after = await snapshot("balance_after")
        const balanceBefore = before?.balance ?? null
        const balanceAfter = after?.balance ?? null
        const concurrencyBefore = before?.concurrency ?? null
        const concurrencyAfter = after?.concurrency ?? null
        const degraded = before === null || after === null
        return {
          ...base,
          success: true,
          message: serverMessage(result, code, "兑换成功"),
          activity: activityOf(result.json?.data, code),
          balance_before: balanceBefore,
          balance_after: balanceAfter,
          balance_delta: deltaOf(balanceBefore, balanceAfter),
          concurrency_before: concurrencyBefore,
          concurrency_after: concurrencyAfter,
          concurrency_delta: deltaOf(concurrencyBefore, concurrencyAfter),
          ...(refreshed ? { refreshed: true } : {}),
          ...(degraded ? { degraded: true } : {}),
          ...(errors.length ? { errors } : {}),
          elapsed_ms: elapsed(started),
        }
      },
    },

    redeem_history: {
      description:
        "只读查询 KeyRuo 兑换历史（面板账号 JWT）。返回最近 limit 条，兑换码一律脱敏；同码同时间的重复记录会收敛。" +
        "redeem_code 返回 ambiguous 时先用它确认是否已到账，不要直接重提兑换。",
      args: {
        type: "object",
        properties: {
          limit: {
            type: "integer",
            minimum: 1,
            maximum: HISTORY_PAGE_SIZE_MAX,
            default: DEFAULT_HISTORY_LIMIT,
            description: "返回条数（1..20，默认 10；null/空串按默认值）",
          },
          account: {
            type: "string",
            description: "多账号时选哪个（账号键如 keyruo#邮箱、邮箱或 accountId；缺省用第一个面板账号）",
          },
        },
        additionalProperties: false,
      },
      async execute(args, ctx = {}) {
        const started = Date.now()
        const deadlineAt = started + budgetMs
        const remaining = () => deadlineAt - Date.now()
        const hasBudget = () => remaining() >= MIN_HOP_MS
        const hopTimeout = () => Math.max(1, Math.min(hopCapMs, remaining()))

        const { loaded, storeError, sessionError, generation, accountKey, accounts, cred } = accountOf(ctx, args?.account)
        if (sessionError) return { success: false, items: [], code: "PANEL_SESSION_STORE_CORRUPT", error_category: "SERVER", retryable: false, message: "插件面板会话文件损坏，请恢复备份后重试" }
        const limit = limitOf(args?.limit)
        const diagnostics = {}
        const errors = []
        if (storeError) return { success: false, ...storeCorrupt(accountKey, started), items: [] }
        if (!cred?.token) {
          return { success: false, ...signInFailure(accountKey, accounts, "当前账号没有 KeyRuo 面板登录态（只有 sk API key，不能查兑换历史）"), items: [], elapsed_ms: elapsed(started) }
        }
        const signal = ctx?.abort
        if (signal?.aborted) {
          return { success: false, cancelled: true, message: "请求已取消（未发出任何网络请求）", account: accountKey, items: [], elapsed_ms: elapsed(started) }
        }
        if (!hasBudget()) {
          return {
            success: false, error_category: "NETWORK", code: "DEADLINE",
            message: `面板请求预算（${budgetMs}ms）不足，未发出查询`, http_status: null,
            retryable: false, timed_out: true, partial: true, hint: "未发出查询，可安全重试",
            account: accountKey, items: [], elapsed_ms: elapsed(started),
          }
        }

        let token = cred.token
        let refreshed = false
        let refreshAttempted = false
        let out = await fetchRedeemHistory({ token, ua: cred.ua, limit, fetchImpl, signal, timeoutMs: hopTimeout() })

        if (!out.ok && out.failure && shouldRefresh(out.failure) && cred.refresh) {
          if (!hasBudget()) {
            return {
              success: false, error_category: "NETWORK", code: "DEADLINE",
              message: "面板会话已过期但预算不足，未刷新会话", http_status: null,
              retryable: false, timed_out: true, partial: true,
              hint: "未查询到结果，可安全重试", account: accountKey, items: [], elapsed_ms: elapsed(started),
            }
          }
          refreshAttempted = true
          const renewed = await refreshShared(accountKey, cred, signal, hopTimeout(), loaded, generation, remaining())
          if (renewed.ok) {
            token = renewed.accessToken
            refreshed = true
            await persistWithDiagnostics(loaded?.file, accountKey, renewed, diagnostics, errors)
            if (signal?.aborted) {
              return { ...diagnostics, success: false, cancelled: true, message: "查询已取消", account: accountKey, items: [], refreshed: true, elapsed_ms: elapsed(started) }
            }
            if (!hasBudget()) {
              return {
                success: false, error_category: "NETWORK", code: "DEADLINE",
                ...diagnostics,
                message: "刷新会话后预算不足，未重发查询", http_status: null,
                retryable: false, timed_out: true, partial: true, refreshed: true,
                account: accountKey, items: [], elapsed_ms: elapsed(started),
              }
            }
            out = await fetchRedeemHistory({ token, ua: cred.ua, limit, fetchImpl, signal, timeoutMs: hopTimeout() })
          } else {
            out = renewed
          }
        }

        if (!out.ok) {
          if (signal?.aborted) {
            return { ...diagnostics, success: false, cancelled: true, message: "请求已取消", account: accountKey, items: [], ...(refreshed ? { refreshed: true } : {}), elapsed_ms: elapsed(started) }
          }
          const cls = out.failure ?? classifyPanelError({ kind: "network", message: out.message }, { method: "GET" })
          if (refreshAttempted && out.failure && isAuthish(out.failure)) {
            cls.fatal = true
            cls.hint = "刷新面板会话后仍被拒绝，请重新用面板账号登录"
          }
          return {
            success: false,
            ...cls,
            ...diagnostics,
            message: scrubCode(cls.message || "读取兑换历史失败", ""),
            hint: cls.hint ?? "",
            account: accountKey,
            items: [],
            ...(refreshed ? { refreshed: true } : {}),
            elapsed_ms: elapsed(started),
          }
        }

        // 收敛：同原始 code + used_at + status 只留一条（服务端可能因分页/重试给重复行）。
        // 绝不能用 code_masked 做键：不同码可能同 mask（短码全 ******、长码只留首尾），会误丢行。
        const seen = new Set()
        const items = []
        for (const row of out.items) {
          const item = maskItem(row)
          if (!item.code_masked && !item.type && !item.status) continue
          const key = rawHistoryKey(row)
          if (key !== null) {
            if (seen.has(key)) continue
            seen.add(key)
          }
          items.push(item)
          // 上游可能无视 page_size 超发：去重后仍按 limit 截断，守住「最近 limit 条」契约。
          if (items.length >= limit) break
        }
        return {
          success: true,
          ...diagnostics,
          account: accountKey,
          page: 1,
          limit,
          count: items.length,
          items,
          ...(refreshed ? { refreshed: true } : {}),
          elapsed_ms: elapsed(started),
        }
      },
    },
  }
}
