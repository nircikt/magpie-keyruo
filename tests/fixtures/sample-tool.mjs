// 工具 schema 范例 fixture —— 这是用户复制进自己插件的【真实源码】，不是测试内联字面量。
// 若插件带 tool 字段，把本文件内容放进 hooks.tool 再跑 tests/tools.test.mjs 同样断言。
export const sampleTool = {
  synthesize_speech: {
    description: "Single TTS for one spoken-audio asset.",
    args: {
      type: "object",
      properties: {
        text: { type: "string", minLength: 1 },
        voice_id: { type: "string" },
        speed: { type: "number", minimum: 0.5, maximum: 2 },
      },
      required: ["text"],
      additionalProperties: false,
    },
    async execute(args, ctx) {
      ctx?.abort?.throwIfAborted()
      return { node_id: "demo" }
    },
  },
}
