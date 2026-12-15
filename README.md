# magpie-keyruo

KeyRuo 的 magpie provider 插件。Provider id：`keyruo`；支持 API key 或面板账号（邮箱 + 密码）登录，自动同步分组模型、额度和 SSE 对话。OpenAI 专线通过 Responses API 桥接，客户端版本自动协商。不注册 MCP 工具。

安装：

```powershell
magpie plugin add github:nircikt/magpie-keyruo
magpie provider on keyruo
magpie plugin login keyruo
```

验证：`magpie plugin list`、`magpie providers`、`magpie models keyruo`、`magpie provider test keyruo`。模型数量和可用性以 KeyRuo 上游为准。

兑换与签到：**供应商 → KeyRuo → 兑换码**。兑换需要面板账号登录；仅 API key 无法兑换。结果不明确时先查「兑换历史」，不要重复提交。「每日签到」打开 Telegram 机器人，仍需在机器人内完成签到。面板默认仅监听本机 `127.0.0.1:3499`，可通过插件选项 `uiPort` 改端口、`ui:false` 关闭。

Development: `node scripts/check.mjs && node --test --test-timeout=20000 tests/*.test.mjs`

首字节超时默认 75 秒，可通过 `KEYRUO_TTFB_MS` 调整（5000–300000 毫秒）。凭据及其快照请勿分享。更新记录见 [GitHub Releases](https://github.com/nircikt/magpie-keyruo/releases)。
