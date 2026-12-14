# magpie-keyruo

KeyRuo（KEY RUO / api.keyruo.com）的 magpie provider 插件：把该站点的 OpenAI 兼容 API 接入 magpie。

- 上游：`https://api.keyruo.com/v1`
- Provider id：`keyruo`（凭据按 provider id 存，上线后不变）
- 显示名：KeyRuo
- 登录：两种方式
  1. **API key**：在 KeyRuo 控制台创建 API key，粘贴为 `Bearer` key（静态 key，插件不暴露 `auth.refresh`）。
  2. **面板账号（邮箱+密码）**：`POST https://keyruo.com/api/v1/auth/login` 取面板 JWT，再 `GET /api/v1/keys` 读取全部 active 的 sk key 与专线分组，第一把作为主 key，完整列表存入 `metadata.apiKeys`；面板 JWT 与固定 UA 存进凭据 `metadata.panelToken/panelRefresh/panelExpiresAt/panelUa`，供兑换面板使用。密码只在登录请求里出现一次，不写入元数据/日志。若登录成功但取不到 sk key，登录直接失败并提示「面板登录成功但未找到 sk API key」。
- 面板域名：`https://keyruo.com`（面板 API）；`api.keyruo.com` 的 sk key 不能兑换兑换码（实测 401 `INVALID_TOKEN`）。
- 模型目录：逐把分组 key 并发请求 `/v1/models` 并取并集，保留真实上游 id；模型名优先取 `display_name`（去空白）→ `name` → 静态兜底。聊天按目录实测归属选 key，目录临时失败时按面板平台兜底，不把 Claude key 误用于 GPT。**同一模型 id 出现在多个分组时确定性地归第一把 key（其倍率生效）——这是有意设计，不是 bug。**旧面板账号自动补读 keys，并只读采纳同登录代际的已轮换面板会话；首次升级时若原会话和轮换会话均已过期且没有快照，需要重新面板登录；读取成功后在配置目录保存 `keyruo-keys-acct-<账号哈希>.json` 凭据快照（每账号一个稳定文件，登录代际写在文件内，重新登录原子覆盖不留孤儿；本账号旧代际命名的快照与已删除账号的快照会被尽力清理），JWT 过期仍可用已获取的 API keys；不改宿主凭据文件。快照含凭据，按凭据文件管理，不分享。宿主取消信号全链穿透：取消的请求不发上游包、已在途的共享目录请求不被单个调用方取消毒化；补全类端点缺 `model` 字段返回 400（不是 404）。
- 直连诊断（2026-12-13）：GPT 专线返回 `gpt-6.1-sol`，聊天 HTTP 200；Claude Haiku 5.5 / Opus 5.5 的直连聊天均 HTTP 503 `No available accounts`。目录可见不代表上游账号池可用，插件如实保留 503，不自动重发 POST。
- 请求转发：`/v1/chat/completions`、`/v1/models` 等 OpenAI 兼容路径透传；SSE 首事件错误预检 → 真 401/429 + `x-magpie-error` 头（无 200 假绿）、后续错误帧优先、未终止单行/单事件 1MiB（UTF-8 字节）护栏，完整小帧累计不受此上限限制、首事件 120s 预算与正文 120s 空闲看门狗、200 JSON 错误信封归一、429 `Retry-After` 透传、POST 不重试
- 首字节超时（TTFB）预算默认 75s（既有实测平均 55.9s 是请求总耗时，未单独测量 TTFB），可用环境变量 `KEYRUO_TTFB_MS` 调整（clamp 5_000–300_000；非法值回退 75s）；也可在插件工厂选项传 `ttfbMs`（测试注入，下限 1ms）覆盖；超时返回 504，POST 不重试

## 额度字段

`/v1/usage` 真实字段：`balance` / `remaining` / `unit` / `planName` / `isValid`。

- 成功响应不返回 `signIn`/`error`；只有 `isValid === false` 才标 `expired`
- `balance` 窗口 `aside: true`，只带 `balance`/`unit`，不伪造 `used=0`
- 空串/null/false/非数字不参与窗口（不会被 `Number()` 吞成 0）；`unit` 只在字符串时给出
- `daily_usage` 语义未经实测确认：只给 `aside` 的 display（如「3 次」），不给 `used`
- 401 + 精确认证码（`API_KEY_REQUIRED` / `INVALID_API_KEY` / `API_KEY_DISABLED`）→ `signIn:"expired"`；401 非认证码只给 error；403/5xx/额度不可读 → `signIn:"kept"`，绝不标 expired
- 200 失败信封（`success:false` / `ok:false` / 字符串或对象 `error` / 非成功业务码）与 relay 同口径归一为 error，不伪装余额卡片
- 凭据读取器抛错/宿主取消 → `kept`（取消带 `cancelled:true`），不裸抛、不废账号；body 读取限时限量（1MiB 帽）
- 超时（默认 15s，可注入）只给 `error`，不标 `expired`

## v0.4.5 更新

修复上游客户端门禁抬版导致的 GPT 全线 403。2026-12-14 起 KeyRuo 的 OpenAI 专线只放行「最新官方交互式编程客户端」：实测 `codex_cli_rs/0.150.0`（旧硬编码）与 `0.160.0` 均 `403 client_not_allowed`（请升级客户端至最新版本后重试），`0.170.0` 起 200。现在客户端版本不再硬编码：基线提到 `0.177.4`（npm `@openai/codex` 当日最新），每次桥接前向 npm registry 协商真实最新版，取 `max(基线, 远端)`——成功缓存 10min、失败 30s 节流、并发共享同一 inflight、5s `Promise.race` deadline（不假设 fetch 响应 AbortSignal）、超时迟到的 body 主动 cancel；协商期间调用方取消立即 499 且不毒化共享缓存，registry 不可达回退基线不阻断聊天。Claude 专线门禁认 body 的 Claude Code system 标识（不认 UA 版本），且上游账号池仍空（503），本版不动。测试 699/699（新增 `tests/version-negotiation.test.mjs` V1–V9）、check 463/463；活体 relay 200 SSE、出站 UA `codex_cli_rs/0.177.4`、`[DONE]` 收尾、无 error 帧。

## v0.4.4 更新

精简掉 MCP 工具面：插件不再在工厂返回值里声明 `tool` 钩子，宿主不会往每轮请求注入 `redeem_code` / `redeem_history` 的工具定义，智能体侧也看不到 `magpie-keyruo_*` 工具。兑换能力没有减少——`src/tools.mjs` 的实现原样保留，只由回环兑换面板（`POST /api/redeem`、`GET /api/history`）调用，测试改从 `_internal.tools` 取；`scripts/check.mjs` 把「必须有 tool 钩子」换成「必须没有 tool 钩子 + 面板要用的实现仍在」，`tests/redeem.test.mjs`、`tests/ui-integration.test.mjs` 同步改成反向断言，删除已无对象的通用工具 schema 测试（`tests/tools.test.mjs` 与 `tests/fixtures/sample-tool.mjs`）。

## v0.4.3 更新

修复 provider 卡片点「面板」后仍像「localhost 拒绝连接」的问题。服务其实在监听，`3499/health` 返回 0.4.2；真正的失败是同源 GET 的 `Origin` 头缺失被门禁当外部来源 403（Chromium 对同源 GET 不发 `Origin`，Wails 沙箱 iframe 发 `Origin: null`）。现在放行「无 Origin」这一正常形态，外部具名 origin 仍拒绝，64-hex token 与 Host 门禁不变；同时修掉「点面板拒绝连接」的第二个成因：服务只监听 `127.0.0.1`，而 Windows 上 `localhost` 先解析到 `::1`，不做回退的客户端（Wails/WebView2 面板）直接显示 `ERR_CONNECTION_REFUSED`。现在 IPv4 绑定成功后再尽力绑定 `::1`（无 IPv6 栈时静默跳过），Host/CSP/Origin 三处都接受 `[::1]:port`，仍只在本机回环。测试 694/694、check 483/483。

## v0.4.2 更新

把 magpie-omniai 的那套面板视觉体系搬到 KeyRuo 上：入口卡与 3499 服务页共用一份 zinc 令牌（`--primary:#27272a` / 8px 圆角 / 禁用 45% 不透明度 / 暗色同族），旧的 27px 高、7px 圆角体系整体删除。

**入口卡（provider 卡片里那张）**
- 重排成 omniai 的两行几何：第一行是宽的密码输入框 + 描边「兑换」，第二行是主色「每日签到」+ ghost「面板」。一行只留一个实心控件，禁用态是淡出而不是发灰的一块。
- 「兑换」把输入框里粘贴的码带进服务页深链 `?view=redeem&code=…`；空输入时只开视图不带空 `code`。Enter 等同点「兑换」。
- 「每日签到」仍然是 `<a href="https://t.me/keyruobot">` 兜底链接（无 JS 也能手点），点击后被脚本接管走 3499 的 `/checkin`；服务不可用/端口非法时仍只提示手动地址，绝不导航到死端口。
- 高度按两行实测值上报宿主（34–180px 夹紧），不再写死 260。

**服务页（localhost:3499）**
- 承接深链：`?code=` 预填兑换码并聚焦到输入框，随后把 `code` 从地址栏抹掉（`view` 保留），不留明文码在历史/截图里。仍然要显式点「兑换」，不自动认领。
- 控件换成 omniai 语言：「兑换」（原「确认兑换」）实心主色、「兑换历史」描边、「重新载入」ghost、「每日签到」主色链接按钮；`#history` 变成带边框的软底块，`footnote` 收细到 11px。
- 令牌/来源/Host 门禁、`submitted:false` 语义、待核实锁、日志与账本一律未动。

**测试**：新增 `tests/ui-omniai-style.test.mjs` 5 条回归锁（两行几何、zinc 令牌与旧样式残留、入口深链编码、空输入深链、服务页预填+抹除）。688 → 693 全绿；`scripts/check.mjs` 483 项全过。

## v0.4.1 更新

0.4.0 只补了 `/v1/responses` 桥，其它模块从未做过体系化审计。本轮四路独立审计 + 主控自审，先复现再修（新增 5 个审计套件 120 条用例，全部先红后绿）。**不改任何导出名/签名，宿主侧无迁移动作。**

**桥接传输（`src/relay.mjs` 单主重写）**
- 预检与正文原来各用一个 `TextDecoder`：跨阶段的多字节 UTF-8、半截 SSE 事件会静默丢字。现在整个生命周期一个 reader + 一个 decoder + carry 跨阶段保留，EOF 冲刷 `"\n\n"`，16 MiB 硬上限。
- EOF 缺 `response.completed` 不再当成功（原来回 200 空回答）→ `502 上游流提前结束，缺少完成事件`。
- `completed` 到达后立即取消上游（原来继续读，白烧额度）；下游 `cancel` 反向传导到上游；`pull` 在已 `settled` 后不再入队（否则取消后抛未处理异常）。
- 空闲预算改成全局累计：keepalive 注释与碎片不再无限续期（单字节切分也不会拖死）。
- 错误分层：迟到 429 保 429 + `retry-after`（原来降级 502），精确认证码/裸 401 升 401 `session_expired`，模型级文案绝不误标账号失效。
- **上游改回整包 JSON 也能翻**：原来直接漏 `object:"response"` 给 chat 客户端（内容与形状全错），现在 SSE/JSON 两路都翻译，流式客户端照旧拿 `chat.completion.chunk` + `[DONE]`。
- 客户端 `stream:"true"` 字符串按 truthy 归一（原来当非流式，客户端等 SSE 等到空回答）。

**Responses 协议（`src/responses.mjs`，32 处）**
- SSE 解析：未冲刷 data 行跨 chunk 保真（原来完整 data 行与终止空行分属两个 chunk 时整条事件被丢）、CR-only 行尾、BOM、CRLF 跨 chunk；已终止的畸形 JSON 注入 `invalid_sse_data` 哨兵，不再伪装成功。
- 响应翻译：多内容索引按 `(output_index,content_index)` 去重（原来全局 `emittedText` 吞掉第二个输出项正文）；工具调用按 `item_id/call_id` 双别名去重与收口（`output_item.done(function_call)` 原来被忽略 → 参数丢失；`arguments.done` 有片段就跳过 → 截断参数当成功）；`refusal`/`reasoning` done-only 兜底；`chunk()` 用真实上游 `id/model/created`。
- 请求映射：数组 body、NaN `temperature/top_p`、`reasoning_effort` 对象、`max_output_tokens` 布尔/数组、`tools.parameters` 非对象、无名 tool_call/无 `call_id` 孤儿子调用、非字符串 image_url 等畸形输入全部闸掉。
- `usage` 不再把 `{}`/垃圾/负数编造成 0（毒化路由与空回答闸）。

**账号/目录/工具（`index.mjs`、`src/catalog.mjs`、`src/panel.mjs`、`src/tools.mjs`）**
- 面板 `fetch` 忽略 abort 时超时永挂 → `raceSignal`；`usage` 超时/取消现在连 body reader 一起 cancel（原来泄漏）。
- catalog 缓存深克隆（原来按引用外泄，改一处污染所有账号）；`code:0,data:[]` 空列表权威成功、非列表形状判 `bad_body`。
- 超时旋钮 >2^31-1 被 Node 夹成 1ms 的健康请求误判 → 统一上夹 `2_147_483_647`。
- 敌意 JSON `{toString:null,valueOf:null}` 不再崩登录/工具（`safeText` 取代可达的裸 `String()`）。

**基础层（`keys/errors/abort/provider/key-directory/mask`）**
- `modelOfBody` 剥 BOM，模板串/控制字符/>256 字符一律空串走 400 闸（原来原样进路由、缓存键、日志）。
- `errorResponseOf(null)` 不再 TypeError，`retry-after: NaN` 不再写出；`isAuthCode` 补 `Invalid API key` / `Incorrect API key provided` 词序变体（200 信封里的会话失效原来降级成 400）。
- `abort.mjs` 支持信号数组合并、鸭子类型 signal 不再同步 TypeError；`provider.mjs` 的 `rate:"0.75"`/`toolcall:"false"`/`input:"text"`（字符串展开污染五模态）等漏进注册表的脏值全部闸掉；`key-directory.mjs` 一个敌意 `accountId` 不再连坐跳过所有正常账号的轮换采纳。
- `mask.mjs`：sk-/Bearer/JWT/手机号（含 +86/空格/短横变体）无条件脱敏，短码分隔符弹性不再把 `abracadabra` 血洗成 `******racad******ra`。

**UI 兑换（`src/redeem-ui.mjs`）**
- 写操作双闸：origin 白名单（`null`/本端口 loopback）+ 64-hex 令牌。伪造 `Origin: https://evil.example` 带正确令牌 → 403，另一回环端口 → 403，`null` + 错令牌 → 403（原来只要拿到令牌就能跨站写）。
- `close` 等前代永不 binding 的 8s 挂起修掉（启动期可取消、返回注册表同一句柄）。
- 签到 referrer 校验改精确等于本站 `/`（`origin+'9/'`、`'@evil/'` 原来都能自动唤起），并给显式手动唤起按钮；`referrer-policy: same-origin`。

**实测**（本机 2026-12-13）
- `node --test 'tests/*.test.mjs'` → **688/688 通过**（0.4.0 时 588 条里已有 4 红）；`node scripts/check.mjs` → **477/477 通过**。
- 活体（源码直连真 key，OpenAI 专线）：非流式 `200 content:"pong"`；流式 `200` 4 帧 + `[DONE]` 无错误帧；带 `tools` `200 finish_reason:"tool_calls"` + `get_weather{"city":"Beijing"}`。
- 网关 E2E（`POST /v1/chat/completions`）：`200 pong`；SSE 10 帧 + `[DONE]`、无 error。

## v0.4.0 更新

**KeyRuo 停用了 `/v1/chat/completions`（OpenAI 专线）**，直接调用返回 `400 chat_completions_disabled`，要求改用 `/v1/responses`；并且只接受「交互式编程客户端」形状的请求（非流式请求一律 `400 请求被拒绝`，缺客户端标识则 `403 client_not_allowed`）。旧版本因此在面板「测试模型」和任何 chat 调用上直接报错。

- 新增 `src/responses.mjs` 双向桥：chat 请求翻成 responses（system/developer → `instructions`、`tool` → `function_call_output`、`tools`/`tool_choice`/`response_format` 逐一映射、`max_tokens` → `max_output_tokens`），上游 SSE 再翻回 `chat.completion.chunk`。
- 上游恒流式：桥统一发 `stream:true` + `store:false` + 稳定 `prompt_cache_key` + `session_id`；客户端要非流式时由桥聚合成整包 `chat.completion`（含 `usage`、`tool_calls`）。
- 工具调用完整往返：`output_item.added` / `function_call_arguments.delta` → `tool_calls` 分片，`finish_reason: "tool_calls"`。
- 只在命中的专线平台是 `openai` 时启用；`anthropic` 专线仍原样走 `chat/completions`。上游错误（400/403/429）原样归一，不被桥改写。
- 修掉两个真机才暴露的坑：上游发完 `response.completed` 后连接不立刻关（等 EOF 会变成 idle 超时错误帧），以及同 chunk 内的 `response.completed` 会被预检提前返回吞掉。

实测（真机，gpt-6.1-sol）：非流式 `200` 返回 `content:"hi"` + `usage`；流式 `200` 以 `finish_reason:"stop"` + `usage` + `[DONE]` 收尾；带 `tools` 的请求返回 `finish_reason:"tool_calls"` 与 `get_weather` 参数。测试 566/566。

## v0.3.13 更新

- **关掉最后一个「远端页面能弹 Telegram」的口子**：0.3.11 让 `GET /checkin` 不再直接唤起，但该页自身在加载后就带令牌 `POST /api/checkin`——任何远端页面用顶层导航（`location = 'http://localhost:3499/checkin'`）把用户带过来，页面照样自动发起唤起。现在该页只在 `document.referrer` 属于本服务时自动 POST；从外部页面/直接粘贴地址进入时只显示「请从兑换页点击「每日签到」」与手动 `https://t.me/keyruobot` 链接，不唤起。测试覆盖 `https://evil.example/…`、空 referrer、异端口三种进入方式（0 次唤起）与正常路径（恰好 1 次）。

## v0.3.12 更新

- **修掉 0.3.11 引入的假告警**：令牌文件权限检查在 Windows 上每次都报 `KeyRuoUIWarning: 兑换页面令牌文件在当前平台可被其他用户读取（0600 未生效）`——Windows 的 POSIX mode 位是合成值（普通文件读作 `0o666`），实际由 NTFS ACL 管权限，位测试必然假阳。现只在非 Windows 平台做该检查（`warnTokenMode` 可注入平台，测试覆盖 Windows 静默 / POSIX 告警两条路径）。

## v0.3.11 更新

全面自检（3 路审计 + 复现脚本，P1 3 项 / P2 11 项）后的修复版。核心一条：0.3.10 的置前脚本**在冷启动时直接放弃**。

- **P1 冷启动不再放弃（真正的「点了签到没弹窗口」根因）**：0.3.10 的置前脚本第一步就是 `Get-Process Telegram | Where MainWindowHandle -ne 0`，没有窗口就 `exit 0`；冷启动（Telegram 未运行）时 900/2600ms 两次尝试都撞在窗口还没建出来的瞬间，脚本早已退出，之后再没人管。现改为**一个有界 worker**（最多 8s）：每 400ms 轮询，等窗口出现；托盘态（有进程无主窗口）再用 `Start-Process 'tg://resolve?domain=keyruobot'` 走一次 ShellExecute 把它唤回来；拿到窗口后按「最小化 / 前台仍是 magpie / Telegram 进程是本轮点击后才启动」三者之一才置前，绝不从用户正用的其他应用抢焦点。真机对照：冷启动点击后 `t+0 fg=magpie telegram=none` → `t+3s fg=Telegram window:Telegram`（0.3.10 同一场景 11s 后前台仍是宿主）。
- **P1 `GET /checkin` 不再直接唤起**：过去该 GET 会直接 spawn 深链，任何网页放一个 `<img src="http://127.0.0.1:3499/checkin">` 就能让用户机器弹 Telegram（CSRF 式骚扰，且无冷却）。现在 GET 只返回确认页，页面加载后自己带令牌 `POST /api/checkin`；POST 仍是 Origin + `x-keyruo-ui-token` 双闸，忽略客户端传的 URL。
- **P1 热重载不再把 GUI 钉在旧版本**：`index.mjs` 过去丢弃 `startRedeemUI` 的关闭句柄，插件升级后同端口同配置的旧实例仍在监听，面板一直是旧页面（还叠加 1s follower 累积）。现在回环服务有进程内注册表：同 store+端口的旧实例被新实例**主动关闭**，follower 不再叠加；`close()` 同时取消待执行的置前定时器并结束已 spawn 的 PowerShell worker。
- **P2**：`uiPort` 未就绪时点签到不再导航到死端口（提示「正在初始化」）；`ui:false` / 非法端口只给手动地址；spawn 一律 `windowsHide` 且失败只 warn 一次（不再静默）；令牌文件权限过宽（group/other 可读）打 `KeyRuoUIWarning`；`index.mjs` 的日志从空实现接到宿主日志并脱敏 `sk-*` / `Bearer` / JWT；relay 超时与网络错误按 `name`/`code` 分类（不再用 `message` 正则误判），POST 连接失败统一 503 `errorResponse`（取消仍即时 499，不毒化共享 inflight），`opaqueredirect` 单独诊断；`scripts/check.mjs` 秘密扫描纳入 `.js`。
- **测试**：548/548（新增 `tests/audit6-lifecycle.test.mjs` 10 项、`tests/audit6-relay.test.mjs` 11 项、`tests/checkin-focus.test.mjs` 5 项、`tests/checkin-link.test.mjs` 扩充），`node scripts/check.mjs` 435/435。

## v0.3.10 更新

- **换成 ShellExecute 路径唤起**：Windows 改用 `cmd /c start "" tg://resolve?domain=keyruobot`（ShellExecute），而不是 `explorer.exe`。实测：Telegram 最小化时，`explorer.exe` 只把链接交过去、窗口仍旧最小化；`start` 会激活处理程序窗口，**已有窗口**时 1 秒内恢复并到前台（冷启动不在 0.3.10 的覆盖范围内，见 v0.3.11）。
- 0.3.9 的 PowerShell 置前脚本保留为兜底（非前台进程的 `SetForegroundWindow` 会被前台锁拒绝，因此只作补充，不作为主路径）。
- 回环服务签到、令牌闸、固定目标、手动 https 出口与测试不变。

## v0.3.9 更新

- **真机复测发现 0.3.8 的置前无效**：签到深链确实把 Telegram 切到 @keyruobot（窗口标题变化），但焦点仍在 magpie 面板：`SetForegroundWindow` 从非前台进程调用被 Windows 前台锁拒绝。现改为 `ShowWindow(SW_RESTORE)` + `BringWindowToTop` + `SwitchToThisWindow(hwnd, true)`，再兜底 `SetForegroundWindow`；独立复现中该组合可把最小化/后台的 Telegram 切到前台。
- Windows only；v0.3.7 的回环服务签到、令牌闸、固定目标与手动链接出口保持不变。

## v0.3.8 更新

- **修复「签到已唤起但 Telegram 窗口没弹出来」**：`tg://resolve?domain=keyruobot` 实际已让 Telegram 切到 @keyruobot 会话（真机窗口标题从 `TelegramDesktop` 变成 `keyruo – (579818)`），但该窗口处于最小化/后台时不会自动到前台。v0.3.8 在唤起深链后 800/2200/5000ms 三次尝试恢复并置前 Telegram 主窗口（Windows 用隐藏 PowerShell 调 `ShowWindow(SW_RESTORE)` + `SetForegroundWindow`），macOS/Linux 保持系统自身行为。
- 置前是 best-effort：无 Telegram 窗口/置前被系统拒绝时，签到页仍显示手动访问 `https://t.me/keyruobot` 的链接与「返回兑换页」。
- 测试与行为不变：`GET /checkin`、`POST /api/checkin` 的令牌闸与注入 `openCheckin` 接口照旧。

## v0.3.7 更新

- **修复「点了签到不跳转，卡住」**：v0.3.6 在 `window.open` 被沙箱拦下后让面板 iframe 自己导航到 `https://t.me/keyruobot`，而 Telegram 禁止被 iframe 嵌入（frame-ancestors/X-Frame-Options），面板就停在一片空白灰块上。现在签到改走本机回环服务：入口页点击导航到 `http://localhost:<uiPort>/checkin`，服务页点击 `POST /api/checkin`（带 `x-keyruo-ui-token`），由服务进程用系统 shell 唤起 `tg://resolve?domain=keyruobot`，在 Telegram 桌面客户端里直接打开机器人会话。
- **固定目标，不接受客户端 URL**：`/checkin` 与 `/api/checkin` 只唤起写死的 `@keyruobot`，请求体里的任何 URL 字段都被忽略；`/api/checkin` 仍在 Origin + 令牌闸之后，未带令牌返回 403 且不唤起。
- **可测的唤起点**：`startRedeemUI({ openCheckin })` 可注入替身，测试不会真的打开 Telegram。
- **失败仍有出口**：唤起后页面提示「若没有窗口弹出，请手动访问 https://t.me/keyruobot」，`<a>` 链接保留供右键复制；签到页另有「返回兑换页」。
- 测试：`tests/checkin-link.test.mjs` 扩到 7 例（入口页只导航 `/checkin` 且永不导航 t.me、uiPort 生效、`GET /checkin` 唤起一次、`POST /api/checkin` 无令牌 403 且忽略客户端 URL、服务页点击后停留原页）。

## v0.3.6 更新

- **面板「每日签到」入口**：兑换入口页与兑换页面都加了「每日签到」链接，指向 `https://t.me/keyruobot`（`target="_blank" rel="noopener noreferrer"`）。签到本身在 Telegram 机器人内完成：打开后点机器人键盘上的「每日签到」即可（每天 +100 积分，连签 3 天起每次 +300）。
- 宿主面板 iframe 可能不带 `allow-popups`，所以点击时先 `window.open`，被拦下就改为让面板自身导航到该地址并提示手动访问，点击不会静默失效；签到链接不受兑换 busy 状态禁用，也不参与 `controls()`。
- 测试：新增 `tests/checkin-link.test.mjs` 6 例（入口页/服务页链接形状、popup 成功与失败两条分支），旧页面桩补 `checkin` 元素（仅补桩，不改断言）。

## v0.3.5 更新

- **令牌锁崩溃回收（复审回归修复）**：`keyruo-ui-token.json.lock` 内写 owner.json（pid/ts/token，fsync）；死 pid（`kill(0)` 仅 ESRCH 判死，其余视活）与 ownerless 残留锁（mtime 30s 宽限）原子 rename 搬走，搬后复读 raw+ino+mtime 重判 stale、不符即恢复，释放精确比对 owner。首写窗口进程被杀不再让该配置目录的持久令牌永久退化为进程内随机值；valid-token 快路径保留。
- **租约/时间戳安全数值闸（复审回归修复）**：panel-store `lockIsStale` 的 `leaseMs` 与同族 `ts` 统一 `safeNum`（只认有限 number/非空白数字 string，其余回退默认）——敌意 owner.json（`{toString:null,valueOf:null}`，JSON.parse 可产出）不再裸抛 TypeError 跳过死 pid 回收、永久 `PANEL_SESSION_STORE_ERROR`；活持有者租约保护、负 age 宽限、rename 原子搬走/复读放回语义不变。

## v0.3.4 更新

- **持久门禁令牌（陷阱 #533 落地）**：UI 令牌持久化到配置目录 `keyruo-ui-token.json`（wx 首写者赢 + fsync；损坏文件在目录互斥锁内临时文件 rename 原子替换；目录不可写退化进程内令牌；有效令牌快路径不抢锁）。热接管/宿主重载后**已打开的旧页无需重新载入即可继续兑换**；仅令牌文件被替换或配置目录改变时才返回 `UI_TOKEN_STALE` 提示重载。令牌必须是真实字符串（`{"token":["64hex"]}` 这类类型混淆一律 403）。
- 页面 CSP `connect-src` 从通配端口收紧为**精确端口白名单**（`127.0.0.1:<port>` 与 `localhost:<port>`）。
- 兑换页错误分流：带业务 code 的 403 保留上游文案，不再误报「页面已更新」；`submitted:false` 明确提示未提交；结果未知先查历史。uncertain 扫描覆盖全部未决 claim。
- 转发层：`redirect:"manual"`，上游 3xx 归一 502 `upstream_error`（带 location 诊断），Bearer 不再随重定向跨源；请求体与 200 重包**字节保真**（0xFF/gbk/BOM 逐位相等，无损往返才走字符串组帧）；`{error:{}}`/`{error:{type}}` 空错误对象一律按错误信封 fail-closed；200/SSE 数字业务码（401/500，含字符串 "401"）升格真实状态，非 HTTP 数字夹 502。
- 面板会话锁：owner.json 记录 `leaseMs`，陈旧阈值 `max(30s, 租约)`——慢刷新持有者不再被误回收双刷；时钟回拨/未来 ts 的负 age 宽限退回目录 mtime，死 pid 锁不再永久瘫痪。
- `panelRequest` 响应体读取限时（随取消终止）+ 无 reader 回退限量截断 + 未读完一律 cancel；敌意 `timeoutMs/deadlineMs/httpStatus/retryAfter/limit`（`toString:null` 对象、bool）统一安全数值闸 fail-closed 回退默认，不再裸崩；`tokenOf` 只认非空字符串。
- 装配面：敌意 `usageTimeoutMs/panelTimeoutMs` 选项安全数值闸（0/敌意→默认），插件注册不再被单个坏选项炸掉。

## v0.3.3 更新

- 转发按 MIME essence 分路：`application/json; profile="image/png"` 不再被当二进制、`text/plain; note="text/event-stream"` 不再被当 SSE；敌意 code/message 对象（`toString:null`）安全提取 fail-closed，不再裸崩或吞成成功正文；嵌套 code 深度闸防爆栈。
- 重新组帧后统一剥离 framing/hop-by-hop 头（content-length/transfer-encoding/connection 等 11 个），入站谎报头不再走私给上下游；TTFB/取消后迟到的响应 body 主动 cancel，上游不再继续计费。
- usage 200 失败信封与 relay 同口径；getAuth 抛错给 kept error（loader 给 401 kept）；取消 race reader 并主动 cancel；目录 fetch 总预算覆盖 headers+body，超时真正取消悬挂 reader。
- key 快照/宿主凭据读取剥 UTF-8 BOM，与 panel-store 同口径：BOM 不再让过期 JWT 账号丢分组 key、不再挡住已轮换会话采纳。
- 模型限额只认正有限数字（NaN/Infinity/负数回退保守静态值）；非 free 的 cost 只保留有限数字字段，敌意形状不炸插件注册；冻结宿主 draft 静默降级。
- 面板会话陈旧锁回收：owner.json（pid/ts/token）+ 超龄/死 pid 判定，rename 原子搬走 + 复读确认 + token 比对释放，崩溃残留锁不再永久瘫痪刷新。
- 磁盘路径刷新共享核心不带调用方 signal：取消只脱离等待，已发出的一次性 refresh token 轮换跑完落盘，下次采纳零再刷（锁等待阶段取消仍即时终止）。
- 脱敏：短码大小写不敏感字面量变体（小写回显不再泄漏）；深度闸只截容器不放行（超深字符串叶子仍脱敏）；上游 `__proto__` 键按自有数据属性写入。
- 兑换 UI：畸形请求行/越界 status/不可序列化结果不再崩宿主；`submitted:false` 仅由写路径零工具执行次数证明（只读 history 不再误带）；body 读取 15s 限时→408 零执行；持久 claim 存 opaque 账号 id，uncertain 锁跨重载还原、切号清历史；门禁 403 机器码区分 Host/Origin/token 失效；工具源错误文案不再原样回显。
- 面板信封：敌意 code/message 对象安全提取（MALFORMED_ENVELOPE fail-closed）；`success:"FALSE"` 大小写不敏感拒绝。

## v0.3.2 更新

- 字符串 `error` 信封（`{"error":"..."}`，JSON 与 SSE）归一为真实错误，不再当成功正文；认证/额度文案照常升格。
- 错误体 `message`/`code` 为嵌套对象时解包取文本（`{message:{text:...}}` / `{code:{code:...}}`），诊断不丢、文案分类不漏、兜底 code 不变 `[object Object]`。
- 兑换历史在上游无视 `page_size` 超发时仍按 `limit` 截断（去重后），守住「最近 limit 条」契约。
- 脱敏正则轮改用函数 replacer：掩码首尾含 `$&`/`` $` ``/`$'` 时不再展开回泄码芯。
- 面板会话 sidecar 空文件/纯空白按「无会话」处理、剥 UTF-8 BOM，与宿主读取层同口径，不再误判损坏砖死刷新；Windows 上 0600 未生效时如实告警一次。
- `successOf(null/undefined)` 不再抛 TypeError。
- 动态目录坏行不连坐（null/非对象/非字符串 id 跳过），原型名 id（constructor/`__proto__`）不继承静态基表。
- key 快照写回加世代守卫：重登后旧代际 inflight 不得覆盖新登录快照。
- 兑换 UI 前置拒绝超长/空码（工具零执行、`submitted:false`），工具结果递归脱敏并附统一 `code_masked`；输入/下拉高度对齐宿主 27px。

## v0.3.1 更新

- SSE 首事件等待响应取消与超时；统一解析首分片和后续分片，检查同分片多个事件、半帧、EOF 末帧，支持 LF/CRLF/CR 与 `data:` 无空格。
- 错误响应体最多读取 64KiB，读取期间空闲超时后取消上游；200 JSON 正文同样响应取消与空闲超时，不再永久挂起。宿主取消统一返回 499，POST 保持单次发送。
- JSON/SSE 中显式 `success:false` / `ok:false` 返回真实错误，不冒充成功。
- 兑换历史按脱敏前的代码、时间、状态内部去重，避免不同兑换码得到相同掩码后误删记录；输出仍只含脱敏码。
- 注入路径的并发会话刷新不再由首个调用方的取消信号毒化：取消只影响该调用方，搭车方继续拿到共享刷新结果。

## v0.2.3 更新

- 兑换入口和表单共用样式：对齐宿主字体、灰阶、细边框、按钮尺寸与间距。
- 去掉重复粗标题和固定大块留白，反馈和历史按内容展开。
- 历史记录使用普通字体，余额/已兑换状态中文显示，保留脱敏码。
- 兑换、账号选择、会话刷新和持久防重复提交逻辑保持不变。
- 验证：181 项测试通过，真实桌面账号选择与历史读取通过；未消费兑换码。

## 设置页兑换入口（v0.2.2 起）

在 **供应商 → KeyRuo → 兑换码 → 输入兑换码** 中，选择已经登录的面板账号，粘贴兑换码并点击「确认兑换」。结果直接显示在原设置窗口，成功后显示余额变化并通知宿主刷新额度；「兑换历史」仅展示脱敏记录。

- 复用现有登录态；API key 登录的账号需要先使用面板账号登录方式。
- 页面过期时点击「重新载入」；不会自动重提兑换请求。提交结果未知时先查询历史。
- 仅监听本机 `127.0.0.1:3499`，桌面 iframe 使用 `http://localhost:3499/`。可通过插件选项 `uiPort` 调整端口，`ui:false` 关闭页面服务。
- 宿主 GUI 的 provider context 为 `keyruo-plugin`；凭据的 provider id 仍是 `keyruo`。面板只注册到本插件的供应商设置中。
- 旧插件宿主退出后，新实例自动接管同版本、同配置目录的监听端口，无需重启 magpie。门禁令牌持久化在配置目录（v0.3.4 起），接管后已打开的旧页令牌仍有效，无需重新载入。
- **热重载（v0.3.11 起）**：插件升级后，同一配置目录 + 同一端口的旧实例会被新实例主动关闭，面板立即是新版本；旧版本只在宿主重启前继续服务。`close()` 会取消待执行的置前 worker。
- **签到（「每日签到」按钮）**：点「每日签到」→ 面板内页导航到 `http://localhost:<uiPort>/checkin` → 该页自动带令牌 `POST /api/checkin` → 服务进程用 `cmd /c start` 唤起 `tg://resolve?domain=keyruobot` → 一个 8s 有界 worker 等窗口并置前。签到本身在机器人里点它自己的「每日签到」键盘按钮完成。
- **签到的已知限制**：① 系统里没有 `tg:` 协议处理程序（未装 Telegram 桌面版）时不会打开任何窗口，页面始终显示手动地址 `https://t.me/keyruobot`；② 置前是 best-effort——若点击后你已经切到别的应用，worker 不会把焦点抢回来（这是有意的）；③ 托盘态依赖 ShellExecute 二次唤起，某些 Telegram 版本仍会只闪一下任务栏。
- 提交前在插件自有 `keyruo-ui-submissions/` 中原子记录账号/代码组合的 SHA-256 指纹。记录不含原码、凭据或上游文案；成功与待核实记录跨热重载保留，不按时间自动解锁。明确失败才释放；普通历史查询不会解除待核实提交的防重保护。

## 兑换码（回环面板，不注册 MCP 工具）

插件不声明 `tool` 钩子：宿主不会往每轮请求里注入工具定义，智能体侧也没有 `redeem_code` / `redeem_history` 可调。兑换能力只在插件自起的回环面板里（provider 设置页的「兑换码」），面板把请求交给同一份内部实现（`POST /api/redeem` → `redeem_code`，`GET /api/history` → `redeem_history`），与插件登录态共用 `plugin-auth.json` 里的面板凭据。

- 需要**面板账号 JWT**（`metadata.panelToken`）。只有 sk API key 时返回 `error_category:"AUTH"` 并提示改用面板账号登录；`api.keyruo.com` 的 sk key 实测 401 `INVALID_TOKEN`，不能兑换。
- **严格成功判定**：必须 `code===0` 且 `data` 为非空对象；空 body、非 JSON、`success:false`/`ok:false`、缺业务码、`data` 为空一律失败；200 信封里的数字业务码（401/429/5xx）按 http_status 升格分类。响应体读取上限 1 MiB，超限给 `PANEL_RESPONSE_TOO_LARGE`。
- `code` 原样发送：不 trim、不改大小写；本地只拒全空白/控制字符/超过 256 字符，以及 sk-/Bearer/JWT 形态的「误把凭据当兑换码」。
- 成功返回 `success/message/redeemed_code_masked/activity/balance_before|after|delta/concurrency_before|after|delta/account/elapsed_ms`。余额快照失败给 `null` 并 `degraded:true` + `errors`，绝不填 0。
- **POST 非幂等**：网络错误/5xx/超时/坏响应体/**请求发出后被取消**一律 `ambiguous:true` + `do_not_retry:true`，面板不自动重发；先点「兑换历史」确认是否已到账。发出前取消返回 `cancelled:true`（零网络、可安全重试）。
- `REDEEM_CODE_LOCKED` 视为「处理中」：`ambiguous:true` + `do_not_retry:true` + `retry_after_sec:10`，先查历史再决定；`TOKEN_EXPIRED`/`INVALID_TOKEN`/裸 401 自动刷新一次并重发一次（401 表示未执行），刷新后仍失败才 `fatal:true`；`SESSION_BINDING_MISMATCH`/`TOKEN_REVOKED` 等直接 fatal。
- 全局 deadline 45s，每跳取 `min(20s, 剩余)`；剩余不足 2s 不再发请求，返回 `partial:true`/`timed_out:true`。
- **独立会话存储**：面板只读宿主 `plugin-auth.json`，轮换会话写入同配置目录的插件专属 `keyruo-panel-sessions.json`。按账号和初始登录代际（原 refresh/token 指纹）绑定，新实例优先采用该代际的新会话；重新登录后旧代际会话不再采纳。配置目录级磁盘锁跨进程串行保护「读最新→刷新→原子落盘」，搭车调用采纳已轮换值而不重复刷新，所有账号合并写入避免互相覆盖；锁等待响应取消及剩余预算。已有 sidecar 写前备份，备份失败停止覆盖；坏文件给明确错误且保留原件。写回失败返回 `degraded:true` + `errors[]` 提示重新登录风险，已成功兑换仍保留 `success:true`。所有面板请求统一使用凭据里的 `panelUa`。
- POST 的 429 / `REDEEM_RATE_LIMITED` 返回 `retryable:false` + `do_not_retry:true`，避免直接重提同一码放大限流；GET 历史/余额查询保留可重试语义。凭据形态识别在副本上移除前导空白，合法兑换码仍原样发送。
- **脱敏**：服务端 message/notes 回显整码也会被替换为 mask（大小写/分隔符变体都覆盖），结果 JSON 永不包含完整兑换码；兑换历史每条只给 `code_masked/type/value/status/used_at/group`，同码同时间的重复行会收敛。
- 会话绑定 `sha256(IP+UA)`：面板请求固定 UA 常量，不要与浏览器共用 token。
- 凭据文件损坏（非法 JSON）与「空文件/未登录」区分：损坏返回 `STORE_CORRUPT` 且不覆盖原文件。
- 面板登录要求 sk key 为**未脱敏明文**且匹配 `^sk-[A-Za-z0-9_-]{16,}$`；`sk-****1234` 这类展示值不会被当成凭据。

## 安装

```powershell
magpie plugin add github:nircikt/magpie-keyruo#<sha>
magpie provider on keyruo
magpie provider test keyruo
```

`<sha>` 是仓库 main 分支的真实 pushed commit SHA（40 位十六进制），不是标签名也不是占位字面量；安装 spec 必须指向真实存在的 commit。

## 验证

```powershell
node --test --test-timeout=20000 tests/*.test.mjs
node scripts/check.mjs
node scripts/verify-release.mjs . v0.3.11 github:nircikt/magpie-keyruo#<sha>
```

## 逆向依据

- `https://keyruo.com/dashboard` 的 `window.__APP_CONFIG__.api_base_url` 指向 `https://api.keyruo.com`
- 未带 key 的 `/v1/models` 返回 `401 {"code":"API_KEY_REQUIRED",...}`；带无效 key 返回 `401 {"code":"INVALID_API_KEY",...}`
- `/v1/chat/completions` 为 OpenAI 兼容路径；KeyRuo 文档片段显示 `/v1/usage` 用 `Authorization: Bearer <apiKey>`
