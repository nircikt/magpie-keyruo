// 生产级装配骨架 —— index 只做接线，协议细节全在 src/
// 修复记录：
//   B11 动态目录 parse 合并 MODEL_DEFS 静态元数据——上游 /models 不带模态信息，
//       原实现刷新后把多模态/推理模型静默降级成纯文本。
//   B12 usage 的 fetch 带 UA（裸 node UA 比自造更易 403）；透传宿主 signal + 可注入超时
//       （原显式 signal: undefined 会永挂）。
//   KR  去掉伪 refresh / refreshLead / TOKEN_TTL_MS：KeyRuo 是静态 API key，
//       auth 只保留 provider/icon/maxConcurrency/methods/loader/usage。
//   KR  usage 读真实 /v1/usage 字段（balance/remaining/unit/planName/isValid/daily_usage）；
//       空串/null/false 不再被 Number() 吞成 0。
//   P3  删死 import / try{throw}catch 噪音 / 双重静态兜底 / UA 版本双真源。
import { createRequire } from "node:module"
import {
  PROVIDER, PROVIDER_NAME, BASE, ICON, SDK,
  modelsForConfig, modelsForProvider, modelEntry, MODEL_DEFS,
} from "./src/provider.mjs"
import { tokenOf } from "./src/auth.mjs"
import { createKeyDirectory } from "./src/key-directory.mjs"
import { chooseKey } from "./src/keys.mjs"
import { createRelay } from "./src/relay.mjs"
import { createCatalogReader } from "./src/catalog.mjs"
import { errorResponse, asApiError, isAuthCode, isCreditCode, isModelCode, messageTextOf } from "./src/errors.mjs"
import { PANEL_BASE, PANEL_TIMEOUT_MS, classifyPanelError, panelSignIn } from "./src/panel.mjs"
import { createKeyRuoTools, storeDirOf } from "./src/tools.mjs"
import { startRedeemUI } from "./src/redeem-ui.mjs"
import { maskCode, scrubCode } from "./src/mask.mjs"

const VERSION = createRequire(import.meta.url)("./package.json").version
// Diagnostics must reach the host log when it offers one; a no-op sink hid every catalog and
// key-directory failure. Credentials are redacted on the way out (callers already log key hashes).
const redactLogText = (text) => text
  .replace(/sk-[A-Za-z0-9_-]{6,}/g, "sk-***")
  .replace(/Bearer\s+[A-Za-z0-9._~+/-]{6,}=*/gi, "Bearer ***")
  .replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}/g, "eyJ***")
const makeLog = (input, options) => {
  const sink = typeof options?.log === "function" ? options.log
    : typeof input?.client?.app?.log === "function" ? input.client.app.log
      : typeof input?.magpie?.log === "function" ? input.magpie.log : null
  if (!sink) return () => {}
  return (...args) => { try { sink(...args.map((a) => (typeof a === "string" ? redactLogText(a) : a))) } catch { /* a broken host logger must not break the plugin */ } }
}
// ⚠ UA 必须按真实客户端抓包替换：自造 UA 会被上游 403 TM.00000001（网络繁忙，静默不可查）
// P3：版本号单一真源用 package.json 的 VERSION，不再手写双真源
const USER_AGENT = `magpie-keyruo/${VERSION}`
const USAGE_TIMEOUT_MS = 15_000           // KeyRuo /v1/usage 实测较慢；仍真正 abort 底层 fetch
// 空串/null/布尔不得被 Number() 吞成 0（O4）；0 只在厂商明确报数字 0 时才算。
const numOrNull = (v) => {
  if (typeof v === "number") return Number.isFinite(v) ? v : null
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v)
    return Number.isFinite(n) ? n : null
  }
  return null
}
const pickText = (...values) => {
  for (const v of values) if (typeof v === "string" && v.trim()) return v.trim()
  return undefined
}
// 0/负/NaN 一律回退默认（0 = 禁用超时是另一种语义，不在这里打开）。
// A5：只认 string/finite number——敌意宿主选项 {toString:null,valueOf:null}（JSON.parse 可产出）
//     裸 Number(v) 抛 TypeError 炸整个插件注册；布尔 true 也不得被吞成 1ms。一律 fail-closed 回退。
const positiveMs = (v, fallback) => {
  const n = typeof v === "number" ? v : (typeof v === "string" && v.trim() !== "" ? Number(v) : NaN)
  // AG6：>2^31-1 的 setTimeout 会被 Node 夹成 1ms，健康 usage 请求被误判超时；统一上夹。
  return Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), 2_147_483_647) : Math.min(fallback, 2_147_483_647)
}

export const KeyRuoPlugin = async (input, options) => {
  const log = makeLog(input, options)
  const fetchImpl = typeof options?.fetch === "function" ? options.fetch : globalThis.fetch
  // 超时可注入：工厂 options.usageTimeoutMs 或每次调用 opts.timeoutMs（测试不再真等 15s）。
  const usageTimeoutMs = positiveMs(options?.usageTimeoutMs, USAGE_TIMEOUT_MS)
  // 面板请求超时（登录/刷新/me/兑换/历史共用）；0/负/NaN 回退默认 20s。
  const panelTimeoutMs = positiveMs(options?.panelTimeoutMs, PANEL_TIMEOUT_MS)

  const catalog = createCatalogReader({
    fetchImpl,
    endpoint: `${BASE}/models`,
    // B11：以上游字段覆盖静态 def——静态表声明的多模态/推理/reasoning 不因目录刷新静默降级
    // A3-4：坏行不连坐——null/非对象/非字符串 id 的行跳过，绝不因一行畸形丢掉整个实测目录；
    //       静态基表只认 own 属性（constructor/__proto__ 等原型名 id 不得继承 Object.prototype）。
    parse: (payload) => {
      const staticDefs = Object.fromEntries(MODEL_DEFS.map((d) => [d.id, d]))
      const rows = (payload?.data ?? payload?.models ?? [])
      return Object.fromEntries(
        (Array.isArray(rows) ? rows : [])
          .filter((m) => m && typeof m === "object" && typeof m.id === "string" && m.id.trim())
          .map((m) => {
            const base = Object.hasOwn(staticDefs, m.id) ? staticDefs[m.id] : {}
            const def = {
              ...base,
              id: m.id,
              name: pickText(m.display_name, m.name, base.name),
              context: m.context ?? base.context,
              output: m.output ?? base.output,
            }
            return [m.id, modelEntry(def, { dynamic: true })]
          }),
      )
    },
    log,
    getHeaders: () => ({ "user-agent": USER_AGENT }),   // 与 relay 共用一套公共头，UA 只在上方一处
  })

  const resolveKeys = createKeyDirectory({ fetchImpl, timeoutMs: panelTimeoutMs, log,
    storeDir: options?.storeDir ?? (input?.magpie ? storeDirOf(input.directory) : undefined) })
  const makeRelay = (getAuth) => createRelay({
    fetchImpl,
    getAuth,
    tokenOf,
    // D4：宿主取消信号全链穿透（key 列表 GET 与目录 GET 都在启动前检查取消）。
    resolveModels: async (auth, signal) => (await catalog.readMany(await resolveKeys(auth, { signal }), { signal })).models,
    resolveToken: async (auth, model, signal) => {
      const records = await resolveKeys(auth, { signal })
      if (!records.length) return ""
      if (records.length === 1 && !records[0].platform) return records[0].key
      const { owners } = await catalog.readMany(records, { signal })
      return chooseKey(records, model, owners.get(model))
    },
    // 与 resolveToken 同一套选路，但把命中的专线平台一并带出：
    // OpenAI 专线已经停用 chat/completions，relay 据此把请求翻成 /v1/responses。
    resolveRoute: async (auth, model, signal) => {
      const records = await resolveKeys(auth, { signal })
      if (!records.length) return { token: "", platform: "" }
      if (records.length === 1 && !records[0].platform) return { token: records[0].key, platform: "" }
      const { owners } = await catalog.readMany(records, { signal })
      const token = chooseKey(records, model, owners.get(model))
      const record = records.find((r) => r.key === token)
      return { token, platform: String(record?.platform ?? "") }
    },
    ttfbMs: options?.ttfbMs,
    getHeaders: () => ({ "user-agent": USER_AGENT }),
  })

  const tools = createKeyRuoTools({
    fetchImpl, timeoutMs: panelTimeoutMs, deadlineMs: options?.panelDeadlineMs,
    storeDir: options?.storeDir, readStore: options?.readStore, writeStore: options?.writeStore,
  })
  // Provider settings panel stays inside magpie; only the plugin host serves its loopback UI.
  // No listener during imports, OpenCode loads, or ordinary unit tests.
  let uiError = ""
  let uiHandle = null
  if (input?.magpie && options?.ui !== false) {
    try {
      uiHandle = await startRedeemUI({ port: options?.uiPort ?? 3499, tools,
        storeDir: options?.storeDir ?? storeDirOf(input?.directory), version: VERSION })
    } catch (error) {
      uiError = String(error?.message ?? "兑换面板启动失败")
    }
  }

  return {
    config: async (cfg) => {
      // 宿主在插件选项未配置时可能给 null（KNOWN_ISSUES: readOptions(null) 实测）；null 上写属性 = 抛 TypeError 炸宿主
      if (cfg == null || typeof cfg !== "object") return
      try {
        cfg.provider ??= {}
        if (cfg.provider == null || typeof cfg.provider !== "object") return
        cfg.provider[PROVIDER] ??= {
          name: PROVIDER_NAME,
          npm: SDK,
          api: BASE,
          models: modelsForConfig(),          // 未登录也有静态模型
          searches: false,
        }
      } catch { /* 冻结/敌意宿主 draft 不能炸掉其他插件注册；已有用户配置保持原样 */ }
    },

    auth: {
      provider: PROVIDER,
      icon: ICON,
      maxConcurrency: 1,
      methods: [
        {
          type: "api",
          label: "KeyRuo API key",
          placeholder: "sk-…",
          validate: (v) => (String(v ?? "").trim().length >= 10 ? undefined : "key 太短"),
          // 无 authorize：magpie 原样存 {type:"api",key}
        },
        {
          type: "api",
          label: "KeyRuo 面板账号（邮箱+密码）",
          // 宿主 keyAsked() 判定：type==="api" && prompts 含 password && 有 authorize。
          // 不声明 password prompt 时宿主会自己再弹 key 框，authorize 只拿到空答案。
          placeholder: "面板邮箱 + 密码",
          prompts: [
            {
              type: "text",
              key: "email",
              message: "KeyRuo 面板邮箱",
              placeholder: "name@example.com",
              validate: (v) => (String(v ?? "").trim().includes("@") ? undefined : "请输入邮箱地址"),
            },
            {
              type: "password",
              key: "password",
              message: "KeyRuo 面板密码（只用于登录，不写入元数据/日志）",
              placeholder: "面板密码",
            },
          ],
          // 内嵌契约 apiKey() 对 api 型 authorize 只认 {type:"success"|"failed"}，没有独立 callback 钩子；
          // 这里把网络动作整体放进一次性的 panelSignIn（一次 POST 登录 + 一次 GET keys，无轮询，秒回形状）。
          authorize: (inputs, ctx = {}) => panelSignIn({
            inputs,
            fetchImpl,
            signal: ctx?.signal,
            timeoutMs: panelTimeoutMs,
          }),
        },
        // OAuth 范例：
        // {
        //   type: "oauth", label: "Sign in with KeyRuo",
        //   async authorize(inputs, { signal } = {}) {
        //     const flow = await startDeviceFlow(fetchImpl)   // 秒回，不轮询
        //     return {
        //       url: flow.verificationUri, method: "auto", instructions: flow.instructions,
        //       callback: async () => successOf(await waitForToken(flow, { signal, fetchImpl })),
        //     }
        //   },
        // },
      ],

      async loader(getAuth) {
        // 宿主异常态可能不给凭据读取器：返回显式 401，不抛裸 TypeError（V4 同口径）
        if (typeof getAuth !== "function") {
          return {
            baseURL: BASE, headers: { "user-agent": USER_AGENT },
            fetch: () => errorResponse(401, "sign_in_required", "请先登录 KeyRuo", { "x-magpie-sign-in": "expired" }),
          }
        }
        const base = { baseURL: BASE, headers: { "user-agent": USER_AGENT } }
        // A4/W12：getAuth 抛错（宿主重载/IPC 窗口）是瞬态读取失败，不是 key 吊销。
        // 裸抛会让宿主把插件错误当 503 烧账号冷却；给显式 401 + kept 让宿主稍后重试。
        let a
        try { a = await getAuth() }
        catch {
          return { ...base, fetch: () => errorResponse(401, "sign_in_required", "KeyRuo 凭据暂不可读，请稍后重试", { "x-magpie-sign-in": "kept" }) }
        }
        if (!tokenOf(a)) {
          // V4：未登录必须显式 401 + X-Magpie-Sign-In: expired + 词表业务码（返回 {} = 宿主拿占位 key 直连上游）
          return { ...base, fetch: () => errorResponse(401, "sign_in_required", "请先登录 KeyRuo", { "x-magpie-sign-in": "expired" }) }
        }
        return { ...base, fetch: makeRelay(getAuth) }
      },

      async usage(getAuth, _provider, opts = {}) {
        // A4：凭据读取器临时异常不是 key 吊销，不能让卡片 Promise 裸抛。
        let a
        try { a = typeof getAuth === "function" ? await getAuth() : null }
        catch (error) { return { signIn: "kept", error: String(error?.message ?? "凭据暂不可读"), windows: [] } }
        if (!tokenOf(a)) return { windows: [] }
        const signal = opts?.signal
        const timeoutMs = positiveMs(opts?.timeoutMs, usageTimeoutMs)
        const ctrl = new AbortController()
        const merged = signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal
        // A4：res.text() 会忽略 fetch signal；取消必须 race reader 并主动 cancel，
        // 否则 headers 已到、body 永挂时 work 继续占资源，返回值也丢 cancelled 语义。
        const cancelled = new Promise((_, reject) => {
          if (signal?.aborted) reject(new Error("usage cancelled"))
          else signal?.addEventListener("abort", () => reject(new Error("usage cancelled")), { once: true })
        })
        cancelled.catch(() => {})
        let timer
        let timedOut = false
        const timeout = new Promise((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true
            ctrl.abort(new Error("usage timeout"))
            reject(new Error("usage timeout"))
          }, timeoutMs)
        })
        const work = (async () => {
          let res
          try {
            res = await fetchImpl(`${BASE}/usage`, {
              headers: { authorization: `Bearer ${tokenOf(a)}`, "user-agent": USER_AGENT }, signal: merged,
            })
          } catch (error) {
            // 宿主主动取消 vs 内部超时：前者给 cancelled，后者只给 error（都不标 expired）。
            if (signal?.aborted) return { signIn: "kept", cancelled: true, error: "请求已取消", windows: [] }
            throw error
          }
          // 所有状态码先读 body 一次：200 也可能是错误信封，非 JSON 也要留诊断文本。
          // usage 是小型 JSON；1MiB 帽防止错误页/无限正文拖垮卡片，超帽仍保留前缀诊断。
          let raw = ""
          let reader
          let capped = false
          // A4：res.text()/reader.read() 都不接 fetch signal。宿主取消或内部超时后
          // 必须把「读 body」这一步也 race 掉并主动 cancel，否则 headers 已到、body 永挂时
          // work 继续占着上游连接与 reader（取消/超时只是让调用方提前返回的假象）。
          const abortedBody = new Promise((_, reject) => {
            const fail = () => reject(Object.assign(new Error("usage body aborted"), { name: "AbortError" }))
            if (merged.aborted) fail()
            else merged.addEventListener("abort", fail, { once: true })
          })
          abortedBody.catch(() => {})
          try {
            reader = res.body?.getReader()
            if (reader) {
              const chunks = []
              let bytes = 0
              while (bytes < 1024 * 1024) {
                const { value, done } = await Promise.race([reader.read(), abortedBody])
                if (done) break
                if (value?.byteLength) {
                  const part = value.subarray(0, 1024 * 1024 - bytes)
                  chunks.push(part)
                  bytes += part.byteLength
                }
              }
              capped = bytes >= 1024 * 1024
              const joined = new Uint8Array(bytes)
              let offset = 0
              for (const chunk of chunks) { joined.set(chunk, offset); offset += chunk.byteLength }
              raw = new TextDecoder().decode(joined)
            } else raw = await res.text()
          } catch (error) {
            if (signal?.aborted || merged.aborted) throw error
            raw = ""
          } finally {
            if (reader) {
              if (capped || signal?.aborted || merged.aborted) { try { await reader.cancel() } catch {} }
              try { reader.releaseLock() } catch {}
            }
          }
          let u
          try { u = JSON.parse(raw) } catch { u = null }
          const envelope = u && typeof u === "object" ? u : { message: raw?.slice(0, 200) }
          const err = asApiError(res.status, envelope)
          // A3-2：message 可能是对象（{text:...}），解包取文本，绝不 String() 成 [object Object]
          const msg = messageTextOf(envelope?.message) || err.message || "KeyRuo usage 不可用"
          if (res.status !== 200 || u === null) {
            if (err.code === "session_expired") return { signIn: "expired", error: msg, windows: [] }
            if (err.code === "model_unavailable") return { error: msg, windows: [] }
            if (res.status === 403 || res.status >= 500 || (res.status === 200 && u === null)) {
              return { signIn: "kept", error: msg, windows: [] }
            }
            return { signIn: "kept", error: `KeyRuo ${res.status}${msg ? `: ${msg}` : ""}`.slice(0, 240), windows: [] }
          }
          // A4：usage 与 relay 对 HTTP 200 失败信封必须同口径。否则 success:false / ok:false /
          // 字符串 error / 非成功 code 会与 balance 共存，错误被伪装成可用余额卡片。
          const rawCode = envelope?.code ?? envelope?.error?.code ?? envelope?.error_code
          const failureCode = typeof rawCode === "number" || typeof rawCode === "string"
            ? String(rawCode).trim() : ""
          const failureEnvelope = envelope?.success === false || envelope?.ok === false ||
            (typeof envelope?.error === "string" && envelope.error.trim() !== "") ||
            (envelope?.error && typeof envelope.error === "object" &&
              !!(envelope.error.message || envelope.error.code || envelope.error.type)) ||
            (failureCode !== "" && !["0", "200", "ok", "success"].includes(failureCode.toLowerCase()))
          if (failureEnvelope) {
            if (err.code === "session_expired") return { signIn: "expired", error: msg, windows: [] }
            return { signIn: "kept", error: msg || "KeyRuo usage 返回失败信封", windows: [] }
          }
          // HTTP 200 业务码也走同一错误层：认证码必须 expired，额度码给 error，模型码不标账号。
          if (err.code === "session_expired") return { signIn: "expired", error: msg, windows: [] }
          if (err.code === "rate_limited" || err.code === "concurrent") return { error: msg, windows: [] }
          if (err.code === "model_unavailable") return { error: msg, windows: [] }
          if (isAuthCode(envelope?.code ?? envelope?.error?.code, envelope?.message)) return { signIn: "expired", error: msg, windows: [] }
          if (isCreditCode(envelope?.code ?? envelope?.error?.code, envelope?.message)) return { error: msg, windows: [] }
          if (isModelCode(envelope?.code ?? envelope?.error?.code, envelope?.message)) return { error: msg, windows: [] }
          if (envelope?.isValid === false) return { signIn: "expired", error: "KeyRuo API key 已失效", windows: [] }
          const u2 = envelope
          // 真实字段：balance 优先，remaining 兜底；只有有限数字才进窗口。
          const balanceNum = numOrNull(u2?.balance) ?? numOrNull(u2?.remaining)
          const windows = []
          if (balanceNum !== null) {
            const unit = pickText(u2?.unit)
            // aside 窗口：只给 balance/unit，绝不带 used（0 会被 UI 当"已用 0"）。
            windows.push({
              name: "余额",
              balance: balanceNum,
              ...(unit ? { unit } : {}),
              aside: true,
              display: unit ? `${balanceNum} ${unit}` : `${balanceNum}`,
            })
          }
          // daily_usage 语义未经实测确认：只给 aside display，不给 used，避免把请求数当额度已用。
          const daily = Array.isArray(u2?.daily_usage) ? u2.daily_usage.find((d) => d && typeof d === "object") : null
          if (daily) {
            const dailyNum = numOrNull(daily.requests) ?? numOrNull(daily.count) ?? numOrNull(daily.usage) ?? numOrNull(daily.total) ?? numOrNull(daily.tokens)
            if (dailyNum !== null) windows.push({ name: "今日请求", aside: true, display: `${dailyNum} 次` })
          }
          return {
            plan: pickText(u2?.planName, u2?.plan) ?? "KeyRuo",
            renew: "off",
            windows,
          }
        })()
        try {
          return await Promise.race([work, timeout, cancelled])
        } catch (error) {
          // 超时/网络失败：只给 error，绝不标 expired（否则一次抖动就废掉账号）。
          if (timedOut) return { error: "usage timeout", windows: [] }
          if (signal?.aborted) return { signIn: "kept", cancelled: true, error: "请求已取消", windows: [] }
          return { error: String(error?.message ?? error), windows: [] }
        } finally {
          clearTimeout(timer)
          // 外层先返回取消/超时也要停止底层 body，不能只让 Promise.race 假装结束。
          if (signal?.aborted || timedOut) {
            try { ctrl.abort() } catch {}
          }
        }
      },
      // 签到（可选）：无公开端点就返回 inactive，别谎报到账
      // async checkin(getAuth) {
      //   const a = await getAuth()
      //   if (!tokenOf(a)) return { outcome: "inactive" }
      //   ... 以流水证据为准，查当日 GRANT 才 claimed
      // },
    },

    provider: {
      id: PROVIDER,
      async models(provider, ctx = {}) {
        // 同 usage：`{ auth } = {}` 兜不住 null 第二参
        const auth = ctx?.auth
        if (auth && tokenOf(auth)) {
          const records = await resolveKeys(auth)
          return (await catalog.readMany(records)).models
        }
        // 回退必须用动态形态（顶层 toolcall）；provider.models 是 config 静态形态（tool_call），别直接返回
        return modelsForProvider()
      },
    },

    // 不再注册 tool 钩子：宿主不会往每轮请求里注入工具面，智能体侧也看不到 redeem_code/redeem_history。
    // 兑换实现仍在本进程内，只由回环兑换面板（/api/redeem、/api/history）调用；测试从 _internal.tools 取。
    _internal: {
      PROVIDER, BASE, PANEL_BASE, VERSION, uiError,
      tools,
      modelsForConfig, modelsForProvider,
      maskCode, scrubCode, classifyPanelError,
      // The host has no unload hook for this factory; expose the listener handle so a reload
      // (or a test) can shut the service down instead of leaking it for the process lifetime.
      closeUI: async () => { if (uiHandle) { const handle = uiHandle; uiHandle = null; await handle.close() } },
    },
  }
}
