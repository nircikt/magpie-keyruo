# magpie-keyruo

KeyRuo（KEY RUO / api.keyruo.com）的 magpie provider 插件：把该站点的 OpenAI 兼容 API 接入 magpie。

- 上游：`https://api.keyruo.com/v1`
- Provider id：`keyruo`（凭据按 provider id 存，上线后不变）
- 显示名：KeyRuo
- 登录：在 KeyRuo 控制台创建 API key，粘贴为 `Bearer` key；静态 API key，无 OAuth／刷新令牌需求，插件不暴露 `auth.refresh`
- 模型目录：从 `/v1/models` 动态拉取，模型名优先取 `display_name`（去空白）→ `name` → 静态兜底；模型 id 保持 `gpt-6.1-sol`
- 请求转发：`/v1/chat/completions`、`/v1/models` 等 OpenAI 兼容路径透传；SSE 首事件错误预检 → 真 401/429 + `x-magpie-error` 头（无 200 假绿）、后续错误帧优先、1MiB 仅未终止残留 carry 才护栏、空闲看门狗、200 JSON 错误信封归一、429 `Retry-After` 透传、POST 不重试
- 首字节超时（TTFB）：KeyRuo 实测平均 55.9s，默认 75s，可用环境变量 `KEYRUO_TTFB_MS` 调整（clamp 5_000–300_000；非法值回退 75s）；也可在插件工厂选项传 `ttfbMs`（测试注入，下限 1ms）覆盖；超时返回 504，POST 不重试

## 额度字段

`/v1/usage` 真实字段：`balance` / `remaining` / `unit` / `planName` / `isValid`。

- 成功响应不返回 `signIn`/`error`；只有 `isValid === false` 才标 `expired`
- `balance` 窗口 `aside: true`，只带 `balance`/`unit`，不伪造 `used=0`
- 空串/null/false/非数字不参与窗口（不会被 `Number()` 吞成 0）；`unit` 只在字符串时给出
- `daily_usage` 语义未经实测确认：只给 `aside` 的 display（如「3 次」），不给 `used`
- 401 + 精确认证码（`API_KEY_REQUIRED` / `INVALID_API_KEY` / `API_KEY_DISABLED`）→ `signIn:"expired"`；401 非认证码只给 error；403/5xx/额度不可读 → `signIn:"kept"`，绝不标 expired
- 超时（默认 15s，可注入）只给 `error`，不标 `expired`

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
node scripts/verify-release.mjs . v0.2.0 github:nircikt/magpie-keyruo#<sha>
```

## 逆向依据

- `https://keyruo.com/dashboard` 的 `window.__APP_CONFIG__.api_base_url` 指向 `https://api.keyruo.com`
- 未带 key 的 `/v1/models` 返回 `401 {"code":"API_KEY_REQUIRED",...}`；带无效 key 返回 `401 {"code":"INVALID_API_KEY",...}`
- `/v1/chat/completions` 为 OpenAI 兼容路径；KeyRuo 文档片段显示 `/v1/usage` 用 `Authorization: Bearer <apiKey>`
