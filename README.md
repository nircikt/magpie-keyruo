# magpie-keyruo

KeyRuo（KEY RUO / api.keyruo.com）的 magpie provider 插件：把该站点的 OpenAI 兼容 API 接入 magpie。

- 上游：`https://api.keyruo.com/v1`
- Provider id：`keyruo`（凭据按 provider id 存，上线后不变）
- 显示名：KeyRuo
- 登录：在 KeyRuo 控制台创建 API key，粘贴为 `Bearer` key；无 OAuth／刷新令牌需求
- 模型目录：从 `/v1/models` 动态拉取，失败时回退静态兜底
- 请求转发：`/v1/chat/completions`、`/v1/models` 等 OpenAI 兼容路径透传；SSE 空闲看门狗、200 JSON 错误信封归一、429 `Retry-After` 透传、POST 不重试

## 安装

```powershell
magpie plugin add github:nircikt/magpie-keyruo#<sha>
magpie provider on keyruo
magpie provider test keyruo
```

## 验证

```powershell
node --test tests/*.test.mjs
node scripts/check.mjs
node scripts/verify-release.mjs . v0.1.0 github:nircikt/magpie-keyruo#<sha>
```

## 逆向依据

- `https://keyruo.com/dashboard` 的 `window.__APP_CONFIG__.api_base_url` 指向 `https://api.keyruo.com`
- 未带 key 的 `/v1/models` 返回 `401 {"code":"API_KEY_REQUIRED",...}`；带无效 key 返回 `401 {"code":"INVALID_API_KEY",...}`
- `/v1/chat/completions` 为 OpenAI 兼容路径；KeyRuo 文档片段显示 `/v1/usage` 用 `Authorization: Bearer <apiKey>`
