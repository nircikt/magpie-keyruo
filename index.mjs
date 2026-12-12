// 生产级装配骨架 —— index 只做接线，协议细节全在 src/
// 复制后按需增删 auth / tool / usage / checkin / refresh
// 修复记录：
//   B4  refresh 对 200 响应零校验曾把坏 body（缺 access_token / NaN / 200 错误信封）合并进账号
//       —— 一次上游抖动就毁凭据。现在 200 也过业务码检查，缺 access_token 不合并，
//       expires 仅在 Number.isFinite 时给出；且锁内 CAS（stored.refresh 已轮换就不二次消费）。
//   B11 动态目录 parse 合并 MODEL_DEFS 静态元数据——上游 /models 不带模态信息，
//       原实现刷新后把多模态/推理模型静默降级成纯文本。
//   B12 refresh/usage 的 fetch 带 UA（裸 node UA 比自造更易 403）；usage 透传宿主 signal + 10s 超时
//       （原显式 signal: undefined 会永挂）。
//   P3  删死 import / try{throw}catch 噪音 / 双重静态兜底 / UA 版本双真源。
import { createRequire } from "node:module"
import {
  PROVIDER, PROVIDER_NAME, BASE, ICON, SDK,
  modelsForConfig, modelsForProvider, modelEntry, MODEL_DEFS,
} from "./src/provider.mjs"
import { tokenOf, successOf, failedOf, withAccountLock, dedupeByToken, isTerminalExpiry } from "./src/auth.mjs"
import { createRelay } from "./src/relay.mjs"
import { createCatalogReader } from "./src/catalog.mjs"
import { errorResponse, asApiError } from "./src/errors.mjs"

const VERSION = createRequire(import.meta.url)("./package.json").version
const log = (...args) => { /* 挂到 ctx.client.app.log；token 绝不进日志 */ }
// ⚠ UA 必须按真实客户端抓包替换：自造 UA 会被上游 403 TM.00000001（网络繁忙，静默不可查）
// P3：版本号单一真源用 package.json 的 VERSION，不再手写双真源
const USER_AGENT = `magpie-keyruo/${VERSION}`
const TOKEN_TTL_MS = 90 * 24 * 3600_000   // 换成上游真实 TTL（B14 提示：真实 TTL 短时必须同步收紧 refreshLead）
const USAGE_TIMEOUT_MS = 10_000           // B12：usage 也不能永挂

export const KeyRuoPlugin = async (input, options) => {
  const fetchImpl = typeof options?.fetch === "function" ? options.fetch : globalThis.fetch

  const catalog = createCatalogReader({
    fetchImpl,
    endpoint: `${BASE}/models`,
    // B11：以上游字段覆盖静态 def——静态表声明的多模态/推理/reasoning 不因目录刷新静默降级
    parse: (payload) => {
      const staticDefs = Object.fromEntries(MODEL_DEFS.map((d) => [d.id, d]))
      return Object.fromEntries(
        (payload.data ?? payload.models ?? []).map((m) => {
          const base = staticDefs[m.id] ?? {}
          const def = {
            ...base,
            id: m.id,
            name: m.name ?? base.name,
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

  const makeRelay = (getAuth) => createRelay({
    fetchImpl,
    getAuth,
    tokenOf,
    getHeaders: () => ({ "user-agent": USER_AGENT }),
  })

  return {
    config: async (cfg) => {
      // 宿主在插件选项未配置时可能给 null（KNOWN_ISSUES: readOptions(null) 实测）；null 上写属性 = 抛 TypeError 炸宿主
      if (cfg == null || typeof cfg !== "object") return
      cfg.provider ??= {}
      cfg.provider[PROVIDER] ??= {
        name: PROVIDER_NAME,
        npm: SDK,
        api: BASE,
        models: modelsForConfig(),          // 未登录也有静态模型
        searches: false,
      }
    },

    auth: {
      provider: PROVIDER,
      icon: ICON,
      maxConcurrency: 1,
      // G13：lead 必须 clamp，否则短 TTL token 会「永远该刷新」。min(TTL/3, 40min)
      // B14 提示：TOKEN_TTL_MS 是占位值，换成真实 TTL 后这里自动跟随
      refreshLead: Math.min(TOKEN_TTL_MS / 3, 40 * 60_000),

      methods: [
        {
          type: "api",
          label: "KeyRuo API key",
          placeholder: "sk-…",
          validate: (v) => (String(v ?? "").trim().length >= 10 ? undefined : "key 太短"),
          // 无 authorize：magpie 原样存 {type:"api",key}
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
        const a = await getAuth()               // G16：不存模块级 getAuthRef，避免多账号串号
        const base = { baseURL: BASE, headers: { "user-agent": USER_AGENT } }
        if (!tokenOf(a)) {
          // V4：未登录必须显式 401 + X-Magpie-Sign-In: expired + 词表业务码（返回 {} = 宿主拿占位 key 直连上游）
          return { ...base, fetch: () => errorResponse(401, "sign_in_required", "请先登录 KeyRuo", { "x-magpie-sign-in": "expired" }) }
        }
        return { ...base, fetch: makeRelay(getAuth) }
      },

      async refresh(auth, provider) {
        if (!auth?.refresh) return            // 无需续期
        const accountPath = auth.accountId ? `${PROVIDER}#${auth.accountId}` : PROVIDER
        // F1：账号级 lock（两参，fn 在锁内运行）+ 进程内 replay 闸，双保险防一次性 token 被消费两次
        return withAccountLock(input.client, accountPath, async (stored) => {
          // B7：锁内 CAS——宿主记录里的 refresh 已被轮换（别的进程/上次刷新已消费）就不二次消费
          if (stored?.refresh && auth.refresh && stored.refresh !== auth.refresh) return stored
          return dedupeByToken(auth.refresh, async () => {
            // B12：带 UA（自造都 403，裸 node UA 更糟）；网络错误直接上抛，宿主 30s 后重试，保留旧 token
            const res = await fetchImpl(`${BASE}/oauth/token`, {
              method: "POST",
              headers: { "content-type": "application/json", "user-agent": USER_AGENT },
              body: JSON.stringify({ refresh_token: auth.refresh }),
            })
            if (!res.ok) {
              // G12：终局码从【响应体】读，不是账号记录字段；只有明确终局才标 expired
              const body = await res.json().catch(() => ({}))
              // B8：取码链补嵌套 error 对象；isTerminalExpiry 自身也解包
              if (isTerminalExpiry(body.code ?? body.error, res.status)) {
                const err = new Error("会话已过期，请重新登录")
                err.signIn = "expired"
                throw err
              }
              return                          // 5xx/抖动：保留旧 token，宿主下次重试
            }
            const fresh = await res.json()
            // B4：200 也可能带业务错误信封（new-api 栈常见）；refresh 路径也要过业务码检查
            const code = fresh?.code ?? fresh?.error_code ?? fresh?.error?.code
            if (code !== undefined && code !== 0 && code !== 200 && !/^(ok|success)$/i.test(String(code))) {
              if (isTerminalExpiry(fresh.error ?? code, res.status)) {
                const err = new Error("会话已过期，请重新登录")
                err.signIn = "expired"
                throw err
              }
              return                          // 抖动：保留旧 token
            }
            if (!fresh?.access_token) return  // B4：坏 body 绝不合并——undefined/NaN 进账号 = 毁凭据
            // refresh 返回值是【合并】到旧账号；只给新字段；expires 仅在有限数时给出（B4）
            return {
              access: fresh.access_token,
              ...(fresh.refresh_token ? { refresh: fresh.refresh_token } : {}),
              ...(Number.isFinite(fresh.expires_in) ? { expires: Date.now() + fresh.expires_in * 1000 } : {}),
            }
          })
        })
      },

      async usage(getAuth, _provider, opts = {}) {
        const a = await getAuth()
        if (!tokenOf(a)) return { windows: [] }
        // O4/参数归一：默认值 `= {}` 只兜 undefined，兜不住 null；解构 null 会抛裸 TypeError（宿主无法分类）
        const signal = opts?.signal
        // B12 + C3/C5：带 UA + 合并宿主 signal + 10s 超时；超时真正 abort 底层 fetch，
        // 且 race 覆盖【整个读取过程】（headers 后的 body 读也在预算内，不再只 race fetch）
        const ctrl = new AbortController()
        const merged = signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal
        let timer
        const timeout = new Promise((_, reject) => {
          timer = setTimeout(() => { ctrl.abort(new Error("usage timeout")); reject(new Error("usage timeout")) }, USAGE_TIMEOUT_MS)
        })
        const work = (async () => {
          const res = await fetchImpl(`${BASE}/usage`, {
            headers: { authorization: `Bearer ${tokenOf(a)}`, "user-agent": USER_AGENT }, signal: merged,
          })
          // F2：401 先看 body 是否只在说"模型不可用"（裸 401 例外），别一律标 expired
          if (res.status === 401) {
            const body = await res.json().catch(() => ({}))
            const e = asApiError(401, body)
            if (e.code === "model_unavailable") return { error: e.message, windows: [] }
            return { signIn: "expired", windows: [] }
          }
          if (!res.ok) return { error: `KeyRuo ${res.status}`, windows: [] }
          const u = await res.json()
          return {
            plan: u.plan,
            // G15：used 必须是有限数；厂商没说就省略（绝不送 0），否则额度条永远 100%
            windows: [{ name: "5h", ...(Number.isFinite(u.used_pct) ? { used: u.used_pct } : {}),
                        ...(Number.isFinite(u.used_pct) ? {} : { display: String(u.used_text ?? "—") }),
                        resetsAt: u.reset_at, span: 18000 }],
          }
        })()
        try {
          return await Promise.race([work, timeout])
        } catch (error) {
          return { error: String(error?.message ?? error), windows: [] }
        } finally {
          clearTimeout(timer)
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
          // catalog.read 内部已有静态兜底（live 为 null/空时返回 modelsForProvider），无需双重判断
          return catalog.read(tokenOf(auth))
        }
        // 回退必须用动态形态（顶层 toolcall）；provider.models 是 config 静态形态（tool_call），别直接返回
        return modelsForProvider()
      },
    },

    // tool 钩子：加进插件本身——同一工厂返回值里 tool 与 provider 并列（不建独立 tools 插件包，也不多导出函数）
    // tool: { my_tool: { description, args, async execute(args, ctx) { ... } } },

    _internal: { PROVIDER, BASE, VERSION, modelsForConfig, modelsForProvider, successOf, failedOf },
  }
}
