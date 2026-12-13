// 发布前自检 —— 动态 import 真调用 + 契约真值断言 + 全源码扫描
// 用法：node scripts/check.mjs   （退出码 0 = 全过）
// 照 magpie-freepi/scripts/check.mjs 的做法：光扫正则抓不到 BUG#3 / 图标引号 / capabilities 布尔。
import { readFileSync, readdirSync, statSync } from "node:fs"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"

const root = dirname(fileURLToPath(import.meta.url)) + "/.."
const pkgPath = join(root, "package.json")
const pkg = JSON.parse(readFileSync(pkgPath, "utf8"))
const problems = []
const ok = []
const check = (cond, label) => (cond ? ok : problems).push(label)

// ---------- 1. manifest ----------
check(pkg.type === "module", "package.json type=module")
check(!!pkg.main && pkg.main === pkg.exports, "main 与 exports 指向同一入口")
check(!!pkg.magpie?.name, "magpie.name 存在（显示名）")
check(!!pkg.magpie?.providers && Object.keys(pkg.magpie.providers).length > 0, "magpie.providers 非空")
check((pkg.engines?.node ?? "") !== "", "engines.node 已声明")
check(/^[a-z0-9@/._-]+$/.test(pkg.name), "package name 是 ASCII slug（可含 scope）")
// V15：files 白名单装得下自检与回归资产；发布工具不入包
check(Array.isArray(pkg.files) && pkg.files.includes("tests"), "V15 files 含 tests（装机后可跑回归）")
check(Array.isArray(pkg.files) && pkg.files.some((f) => f === "scripts" || f.startsWith("scripts/")), "V15 files 含 scripts 自检")
check(!(pkg.files ?? []).some((f) => f.includes("verify-release")), "V15 发布工具不入包")

// ---------- 2. 图标真检查 ----------
const icon = pkg.magpie?.icon ?? ""
let svg = ""
if (icon.startsWith("data:image/svg+xml")) {
  try { svg = Buffer.from(icon.split(",")[1], "base64").toString("utf8") } catch { /* 留空 */ }
  check(svg.includes("<svg") && svg.includes("</svg>"), "SVG 图标可 base64 解码且闭合")
  // 引号按类型计数必须成对；属性值内部不能出现未转义的同类型引号
  const doubleQ = (svg.match(/"/g) ?? []).length
  const singleQ = (svg.match(/'/g) ?? []).length
  check(doubleQ % 2 === 0 && singleQ % 2 === 0, `SVG 引号成对 (":${doubleQ} ',:${singleQ})`)
  check(!/[\w-]+="[^">]*'[^">]*"/.test(svg), "SVG 属性值无混用未转义引号（防 BUG #14 整图失效）")
} else {
  check(icon === "" || icon.startsWith("https://"), "图标是 https 或 data:image")
}

// ---------- 3. 动态 import + 真值断言 ----------
let hooks = null
try {
  const pid = Object.keys(pkg.magpie.providers)[0]
  const entryUrl = new URL(pkg.main ?? "./index.mjs", `file://${root}/`).href
  const mod = await import(entryUrl)
  const factories = Object.entries(mod).filter(([, v]) => typeof v === "function")
  check(factories.length === 1, `入口只导出一个插件工厂（发现 ${factories.length}: ${factories.map(([n]) => n).join(",")}）`)
  hooks = await factories[0][1]({ client: {} }, { fetch: globalThis.fetch })
  check(!!hooks && typeof hooks.config === "function" && !!hooks.auth &&
    typeof hooks.provider === "object" && typeof hooks.provider.models === "function",
    "返回 config/auth/provider 钩子")
  check(hooks.auth?.provider === pid, "auth.provider 与 magpie.providers 的 id 一致")
  check(hooks.provider?.id === Object.keys(pkg.magpie.providers)[0], "provider.id 与 magpie.providers 一致")

  // config 静态模型断言
  const cfg = {}
  await hooks.config(cfg)
  const models = cfg.provider?.[pid]?.models ?? {}
  check(Object.keys(models).length > 0, "config 未登录也有静态模型（否则卡片 0 models）")
  for (const [id, m] of Object.entries(models)) {
    check(!!m.id && typeof m.id === "string", `模型 ${id} 有字符串 id`)
    check(!!m.name, `模型 ${id} 有 name`)
    check(typeof m.free === "boolean", `模型 ${id} free 是布尔（非从 rate 反推）`)
    check(typeof m.capabilities?.input?.image === "boolean", `模型 ${id} capabilities.input.image 是布尔（防多模态误判）`)
    check(Array.isArray(m.modalities?.input), `模型 ${id} modalities.input 是数组`)
    check(!!m.api?.id, `模型 ${id} 有 api.id（上游 id，非旧字段 apiId）`)
    check(!("apiId" in m), `模型 ${id} 无过时字段 apiId`)
    // 假阴性补丁（原版漏检的契约头号坑）
    check(m.tool_call === true || m.toolcall === true, `模型 ${id} 顶层有工具字段（静态应为 tool_call）`)
    check(typeof m.capabilities?.output?.text === "boolean", `模型 ${id} capabilities.output.text 是布尔`)
    check(m.free !== true || (typeof m.cost === "object" && m.cost?.input === 0), `模型 ${id} free 时 cost 是 {input,output} 对象（B10 契约形状）`)
  }

  // provider.models 断言（未登录应回退静态）
  const pm = await hooks.provider.models(cfg.provider[pid], { auth: { type: "api", key: "" } })
  check(Object.keys(pm ?? {}).length > 0, "provider.models 未登录回退非空")
  check("toolcall" in (Object.values(pm)[0] ?? {}), "动态模型顶层用 toolcall（无下划线）")

  // loader 形状断言
  const loader = await hooks.auth.loader(async () => ({ type: "api", key: "" }))
  check(typeof loader.baseURL === "string" && typeof loader.fetch === "function", "loader 至少给 baseURL+fetch")

  // ---------- 3.1 tool 钩子（同包兑换工具）----------
  // 兑换码工具与 config/auth/provider 并列，仍是单工厂单导出；schema 必须是合法 JSON Schema。
  const tool = hooks.tool
  check(!!tool && typeof tool === "object", "返回 tool 钩子（同包兑换工具）")
  const TOOL_NAME_RE = /^[A-Za-z0-9_-]{1,48}$/
  for (const name of ["redeem_code", "redeem_history"]) {
    const t = tool?.[name]
    check(!!t, `tool.${name} 存在`)
    check(TOOL_NAME_RE.test(name), `tool.${name} 名字符合宿主正则（源码写短名）`)
    check(typeof t?.execute === "function", `tool.${name} 有 execute`)
    check(typeof t?.description === "string" && t.description.length > 0, `tool.${name} 有 description`)
    check(t?.args?.type === "object", `tool.${name} args 是 object schema`)
    check(t?.args?.additionalProperties === false, `tool.${name} args 关闭 additionalProperties`)
  }
  check(Array.isArray(tool?.redeem_code?.args?.required) && tool.redeem_code.args.required.includes("code"),
    "redeem_code required 含 code")
  check(tool?.redeem_code?.args?.properties?.code?.type === "string", "redeem_code.code 是 string")
  check(tool?.redeem_history?.args?.properties?.limit?.minimum === 1 &&
    tool?.redeem_history?.args?.properties?.limit?.maximum === 20, "redeem_history.limit 边界 1..20")
  check(/sk API key 不能兑换|sk key 不能兑换/.test(String(tool?.redeem_code?.description ?? "")),
    "redeem_code 描述声明 sk key 不能兑换")

  // ---------- 3.5 运行时行为自检（真调用 relay/usage，stub 注入，非形状扫描）----------
  // 原版只扫形状：6 个高危 bug（重试双计费/错误信封透传/usage 永挂/日志泄 token…）全部漏检
  try {
    const srcUrl = new URL("src/", entryUrl)
    const panelMod = await import(new URL("panel.mjs", srcUrl))
    check(String(panelMod.PANEL_BASE).startsWith("https://"), `PANEL_BASE 是 https（实际 ${panelMod.PANEL_BASE}）`)
    check(panelMod.PANEL_BASE === "https://keyruo.com", "PANEL_BASE 是面板域名 https://keyruo.com（不是 api.keyruo.com）")
    check(!String(panelMod.PANEL_BASE).includes("api.keyruo.com"), "PANEL_BASE 未误用 sk API 域名")
    const { createRelay } = await import(new URL("relay.mjs", srcUrl))
    const mkRelay = (impl) => createRelay({
      fetchImpl: impl,
      getAuth: async () => ({ type: "api", key: "k-check" }),
      tokenOf: (a) => a.key,
      getHeaders: () => ({ "user-agent": "check/1.0" }),
    })

    // B1/A6：POST 连接失败绝不重试（重发 = 双倍计费）。口径变更：过去此处断言裸 throw；
    // 宿主只消费 Response，改为统一 errorResponse（503/504），不新增 submitted 字段
    // （写请求「已提交/未提交」语义沿用上层工具/UI 既有约定）。
    let postCalls = 0
    const relayA = mkRelay(async () => {
      postCalls++
      throw Object.assign(new Error("ECONNRESET"), { code: "ECONNRESET" })
    })
    let postOut = null
    try { postOut = await relayA("https://x/v1/chat/completions", { method: "POST", body: "{}" }) } catch { /* 裸 throw = 回归 */ }
    const postBody = postOut ? await postOut.json().catch(() => ({})) : {}
    check(postOut instanceof Response && postOut.status === 503 &&
      postBody?.error?.code === "upstream_error" && postCalls === 1,
    `relay POST 连接失败不重试且统一 503 errorResponse（status=${postOut?.status} calls=${postCalls}）`)

    // B1：GET 连接失败恰好重试一次
    let getCalls = 0
    const relayB = mkRelay(async () => {
      getCalls++
      if (getCalls === 1) throw new Error("ECONNRESET")
      return new Response('{"data":[]}', { status: 200, headers: { "content-type": "application/json" } })
    })
    await relayB("https://x/v1/models", { method: "GET" })
    check(getCalls === 2, `relay GET 连接失败重试一次（实际 ${getCalls} 次）`)

    // B2：stream 请求收 200 JSON 错误信封 → 归一 404，不得当流透传（A1 头号灾难）
    const relayC = mkRelay(async () => new Response(JSON.stringify({ code: "model_not_found", message: "no" }), {
      status: 200, headers: { "content-type": "application/json" },
    }))
    const outC = await relayC("https://x/v1/chat/completions", { method: "POST", body: JSON.stringify({ stream: true }) })
    check(outC.status === 404, `stream 请求收 JSON 错误信封 → 404（实际 ${outC.status} = 被当流透传）`)

    // B3：字符串成功码不误判 502
    const relayD = mkRelay(async () => new Response(JSON.stringify({ code: "200", data: 1 }), {
      status: 200, headers: { "content-type": "application/json" },
    }))
    const outD = await relayD("https://x/v1/chat/completions", { method: "POST", body: "{}" })
    check(outD.status === 200, `字符串成功码 "200" 不误判（实际 ${outD.status}）`)
    await outD.text()

    // KR：静态 API key 插件不暴露 refresh/refreshLead（删除 OAuth 残留）
    const mkAuth = (impl) => factories[0][1]({ client: {} }, { fetch: impl, usageTimeoutMs: 100 })
    const h = await mkAuth(async () => new Response("{}", { status: 200 }))
    check(h.auth.refresh === undefined && h.auth.refreshLead === undefined, "auth 无 refresh/refreshLead")
    check(!("TOKEN_TTL_MS" in h.auth) && h.auth.methods.every((m) => m.type === "api"),
      "auth 只有 api method（无 oauth/伪 refresh）")

    // B12：usage 上游挂死不永挂（stub 永挂 + 注入超时 → error 返回，不真等 15s）
    const usageOut = await (await mkAuth(() => new Promise(() => {})))
      .auth.usage(async () => ({ type: "api", key: "k" }), {}, {})
    check(!!usageOut?.error, "usage 上游挂死 → error 返回（不再永挂）")

    // A4：usage 200 失败信封不得伪装余额卡片（与 relay 同口径）
    const usageEnv = await (await mkAuth(async () => new Response(JSON.stringify({ success: false, message: "down", balance: 9 }), { status: 200, headers: { "content-type": "application/json" } })))
      .auth.usage(async () => ({ type: "api", key: "k" }), {}, {})
    check(!!usageEnv?.error && (usageEnv.windows ?? []).length === 0, "A4 usage 200 success:false → error 且无余额窗口")

    // A4：凭据读取器临时异常 → kept error，不裸抛也不废账号
    const usageAuthFail = await (await mkAuth(async () => new Response("{}", { status: 200 })))
      .auth.usage(async () => { throw new Error("reader down") }, {}, {})
    check(!!usageAuthFail?.error && usageAuthFail.signIn !== "expired", "A4 usage getAuth 异常 → kept error")

    // B5：catalog 失败日志不泄原始 token
    const { createCatalogReader } = await import(new URL("catalog.mjs", srcUrl))
    const logs = []
    const reader = createCatalogReader({
      fetchImpl: async () => new Response("boom", { status: 503 }),
      endpoint: "https://x/v1/models",
      parse: (j) => j,
      log: (m) => logs.push(m),
    })
    const probeToken = "{{API_KEY_st33zpxa}}"
    await reader.read(probeToken)
    check(!logs.join("\n").includes(probeToken), "catalog 失败日志不泄原始 token（只打 hash）")

    // U2：200 非SSE 归一重包删压缩头（body 已解码却带 gzip 头 = 下游解明文失败）
    const relayU2 = mkRelay(async () => new Response('{"code":200,"data":1}', {
      status: 200, headers: { "content-type": "application/json", "content-encoding": "gzip", "content-length": "99" },
    }))
    const outU2 = await relayU2("https://x/v1/chat/completions", { method: "POST", body: "{}" })
    check(outU2.headers.get("content-encoding") === null && outU2.headers.get("content-length") === null,
      "U2 200 非SSE 重包删压缩头（content-encoding/length）")
    await outU2.text()

    // W2：Request input + 已 abort signal → 499 零上游（取消请求不得打上游计费）
    let w2Calls = 0
    const relayW2 = mkRelay(async () => { w2Calls++; return new Response("{}", { status: 200 }) })
    const w2Ctrl = new AbortController(); w2Ctrl.abort()
    const outW2 = await relayW2(new Request("https://x/v1/chat/completions", { method: "POST", body: "{}" }), { signal: w2Ctrl.signal })
    check(outW2.status === 499 && w2Calls === 0, `W2 已取消 Request 短路 499 零上游（status=${outW2.status} calls=${w2Calls}）`)

    // V4：未登录 loader 显式 401 + X-Magpie-Sign-In + 词表业务码（返回 {} = 宿主拿占位 key 直连）
    const unlogged = await hooks.auth.loader(async () => null)
    const unres = await unlogged.fetch("https://x/v1/chat/completions", {})
    const unbody = await unres.json().catch(() => ({}))
    check(unres.status === 401 && unres.headers.get("x-magpie-sign-in") === "expired" && unbody?.error?.code === "sign_in_required",
      "V4 未登录 401 + X-Magpie-Sign-In: expired + sign_in_required")

    // O9：429 Retry-After 鲁棒解析（数字串不进 Date.parse；缺失/0/负/非法回退 60）
    const { retryAfterSeconds } = await import(new URL("errors.mjs", srcUrl))
    check(retryAfterSeconds("12") === 12 && retryAfterSeconds("120") === 60 && retryAfterSeconds("0") === 60 &&
      retryAfterSeconds("-3") === 60 && retryAfterSeconds("abc") === 60 && retryAfterSeconds(null) === 60,
      "O9 Retry-After 鲁棒解析（12→12 / 120→60 / 0/-3/abc/缺失→60）")

    // tokenOf：SKILL §1 铁律 5 key 优先；空串 key 不挡有效 access
    const { tokenOf } = await import(new URL("auth.mjs", srcUrl))
    check(tokenOf({ key: "K", access: "A" }) === "K" && tokenOf({ key: "", access: "A" }) === "A",
      "tokenOf key 优先且空串 key 回退 access")

    // 兑换工具真调用：结果只回 masked code，服务端 message 回显整码也要 scrub（零真实网络）
    const { createKeyRuoTools } = await import(new URL("tools.mjs", srcUrl))
    const probeCode = "CHECK-REDEEM-CODE-123456"
    const jr = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } })
    const probeTools = createKeyRuoTools({
      timeoutMs: 200,
      readStore: () => ({ keyruo: { type: "api", key: "sk-x", metadata: { panelToken: "t", panelUa: "magpie-keyruo-panel/1.0" } } }),
      fetchImpl: async (url) => {
        if (String(url).endsWith("/api/v1/auth/me")) return jr({ code: 0, data: { balance: 1, concurrency: 1 } })
        return jr({ code: 0, message: `兑换成功 ${probeCode}`, data: { type: "balance", value: 1, code: probeCode } })
      },
    })
    const redeemOut = await probeTools.redeem_code.execute({ code: probeCode }, {})
    check(redeemOut?.success === true, "兑换工具 mock 真调用成功")
    check(!JSON.stringify(redeemOut).includes(probeCode), "兑换工具结果不回显完整兑换码")
    check(typeof redeemOut?.redeemed_code_masked === "string" && redeemOut.redeemed_code_masked !== probeCode,
      "兑换工具返回 masked code")
    check(redeemOut?.activity?.value === 1 && !("code" in (redeemOut.activity ?? {})), "activity 白名单不含 code")

    // 严格成功判定：200 空 body / 非 JSON / success:false 都不能判成功（红队 P0-1）
    check(panelMod.failureOf({ httpStatus: 200, json: null }) !== null, "200 空 body 必须判失败")
    check(panelMod.failureOf({ httpStatus: 200, json: { success: false } }) !== null, "200 success:false 必须判失败")
    check(panelMod.failureOf({ httpStatus: 200, json: { code: 0, data: {} } }) !== null, "code 0 + 空 data 必须判失败")
    check(panelMod.failureOf({ httpStatus: 200, json: { code: 0, data: { ok: 1 } } }) === null, "code 0 + 非空 data 判成功")
    const elevated = panelMod.classifyPanelError({ code: "500", httpStatus: 500 }, { method: "POST" })
    check(elevated.error_category === "SERVER" && elevated.ambiguous === true && elevated.retryable === false,
      "POST 5xx 必须 ambiguous 且 retryable false")
  } catch (error) {
    problems.push(`运行时行为自检失败：${error?.message ?? error}`)
  }
} catch (error) {
  problems.push(`动态 import / 工厂调用失败：${error?.message ?? error}`)
}

// ---------- 4. 全源码扫描（不只入口，覆盖 src/）----------
// 跳过 node_modules/.git：装完依赖后扫进去会把第三方包里的示例 key 报成本插件泄密（假 FAIL 阻断发布）
const sourceFiles = []
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "coverage"])
function walk(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) { if (!SKIP_DIRS.has(name)) walk(p) }
    // A6：与下方编码扫描 TEXT_EXT 同口径，ui/redeem.js 等 .js 也要过秘密/本机路径门禁。
    else if (name.endsWith(".mjs") || name.endsWith(".js")) sourceFiles.push(p)
  }
}
walk(root)
const forbidden = [
  [/D:\\DSH/, "本机路径 D:\\DSH"],
  [/C:\\Users\\/, "本机路径 C:\\Users"],
  [/sk-[A-Za-z0-9]{20,}/, "疑似真 API key"],
  [/eyJ[A-Za-z0-9_-]{20,}/, "疑似 JWT"],
]
for (const file of sourceFiles) {
  const text = readFileSync(file, "utf8")
  for (const [re, label] of forbidden) check(!re.test(text), `${file.replace(root, ".")} 无 ${label}`)
}

// 兑换码纪律：面板/工具/脱敏三个模块不得有任何 console 日志出口（完整码绝不进日志）；
// 工具结果只能通过 redeemed_code_masked 暴露码。
for (const rel of ["src/panel.mjs", "src/tools.mjs", "src/mask.mjs"]) {
  const text = readFileSync(join(root, rel), "utf8")
  check(!/console\.(log|error|warn|info|debug|trace)/.test(text), `${rel} 无 console 日志（兑换码不进日志）`)
  check(!/process\.(stdout|stderr)\.write/.test(text), `${rel} 不直接写 stdout/stderr`)
}
check(/redeemed_code_masked/.test(readFileSync(join(root, "src/tools.mjs"), "utf8")),
  "兑换结果只以 redeemed_code_masked 暴露码")

// ---------- 5. 编码纪律（V16：编辑工具偶发把 CJK 写成 U+FFFD，写完必须机器扫）----------
// 本次实测：模板自身曾出现 2 处 U+FFFD（relay.mjs 注释 + README），当时 check.mjs 无此段 ⇒ 静默漏过。
const TEXT_EXT = [".mjs", ".js", ".md", ".json", ".html", ".py"]
const textFiles = []
function walkText(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) { if (!SKIP_DIRS.has(name)) walkText(p) }
    else if (TEXT_EXT.some((e) => name.endsWith(e))) textFiles.push(p)
  }
}
walkText(root)
for (const file of textFiles) {
  const rel = file.replace(root, ".").replace(/\\/g, "/")
  const text = readFileSync(file, "utf8")
  check(!text.includes("\uFFFD"), `${rel} 无 U+FFFD（编辑损坏）`)
  // 控制字符：允许 \t \n \r，其余（含 NUL）一律拒绝
  const ctrl = text.match(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/)
  check(!ctrl, `${rel} 无控制字符${ctrl ? `（U+${ctrl[0].codePointAt(0).toString(16).toUpperCase().padStart(4, "0")}）` : ""}`)
}

// ---------- 报告 ----------
console.log("PASS:")
ok.forEach((x) => console.log("  ✓", x))
if (problems.length) {
  console.log("\nFAIL:")
  problems.forEach((x) => console.log("  ✗", x))
  process.exit(1)
}
console.log(`\n全部 ${ok.length} 项通过。`)
