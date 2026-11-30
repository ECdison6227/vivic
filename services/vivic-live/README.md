# Duplex Live

MOSS-Live `/v1/realtime` 兼容的全双工实时语音服务，用级联 API 拼装：

- 流式语音识别：火山引擎 豆包流式语音识别（`volc.bigasr` 或 2.0 `volc.seedasr`）
- 对话模型：任意 OpenAI 兼容接口（默认 DeepSeek `deepseek-flash`，关闭思考）
- 语音合成：火山引擎 豆包语音合成 2.0（`seed-tts-2.0`）

客户端（例如 Vivic Core 的 `voice-relay.ts`）只需把上游地址从 `wss://api.mosi.cn/v1/realtime` 换成本服务地址。

## 运行

```bash
npm install
with-secrets npm start          # 默认 http://127.0.0.1:18790 ，打开即是网页测试台
with-secrets node probes/e2e.ts # 端到端自动测试（模拟 Core）
```

环境变量见 `src/config.ts`。对外暴露时必须设置 `LIVE_API_KEYS`。

## 目录

- `src/session.ts` 会话状态机：协议事件、打断、工具与委派
- `src/providers/` 火山 ASR / TTS、LLM 封装
- `src/turn.ts` 打断判断（移植自 vivic-team 实测策略）
- `web/index.html` 浏览器测试台
- `docs/reference/` MOSS-Live 协议原文、vivic 验收报告
