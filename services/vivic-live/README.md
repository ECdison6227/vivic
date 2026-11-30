# Vivic Live

全双工实时语音服务（包名 `duplex-live`）：边听边想边说，能被打断。对外是 MOSS-Live 兼容的 `/v1/realtime`，内部用三段云服务拼起来：

- 流式语音识别：火山引擎豆包流式语音识别 2.0（`volc.seedasr`），可换 DeepSeek 或本地模型
- 对话模型：任意 OpenAI 兼容接口，默认 DeepSeek `deepseek-flash`，关闭思考
- 语音合成：火山引擎豆包语音合成 2.0（`seed-tts-2.0`），可换 DeepSeek 或本地模型

## 一览

- **做什么**：接收客户端的语音流，识别、判断要不要打断、调对话模型、合成语音回传；带工具调用、后台委派（`src/sandbox/agent.ts`：查网页、读附件、整理成文件）、长期记忆和按密钥计量。官网首页的语音体验也走它。
- **入口**：`src/server.ts`（HTTP 和 WebSocket）→ `src/session.ts`（一次通话的状态机：协议事件、打断、工具与委派）。配置 `src/config.ts`，打断判断 `src/turn.ts`，数据（密钥、用量、记忆、文件，SQLite）`src/store.ts`，官网体验限额 `src/trial.ts`。
- **对外接口**（鉴权都是 `Authorization: Bearer <密钥>`，浏览器可用 WebSocket 子协议 `["realtime", "bearer.<密钥>"]`；每把密钥是一个独立租户）：
  - `WSS /v1/realtime?model=…&user=…`：实时语音，协议见 `docs/reference/moss-live-realtime-api.txt`
  - `/v1/files`：上传（multipart，`file` + `purpose=user_data`）、列出、读取、下载内容、删除
  - `GET /v1/models`、`GET /v1/usage`
  - `GET /v1/trial/status`、`POST /v1/trial/token`：官网体验领时长，规则见 [docs/website-trial.md](docs/website-trial.md)
  - `GET /healthz`：健康检查，返回当前通话数和上限
  - 客户端是 [vivic-voice 插件](../../plugins/voice/README.md)，它默认连 `wss://edsionc.top/duplex/v1/realtime`。
- **本地跑和测**：`npm install` 后 `npm start`（默认 `http://127.0.0.1:18790`）；`npm test` 跑单元测试，`npm run typecheck` 查类型；`node probes/e2e.ts` 连着跑起来的服务做端到端测试（模拟客户端）。这个服务不在仓库根目录的 `npm test` 里。
- **常改的地方**：换识别、合成、对话模型的服务商：`src/providers/` 和 `src/config.ts`；打断和附和词：`src/turn.ts`；助手能用的工具：`src/session.ts`、`src/tools/web.ts`、`src/sandbox/agent.ts`；体验时长和名额：`src/trial.ts` 的环境变量。
- **依赖与版本**：Node.js ≥ 24（直接跑 TypeScript，用自带的 `node:sqlite`）；唯一运行依赖 `ws`。需要火山引擎和 DeepSeek（或其他兼容接口）的密钥。

## 环境变量

全部在 `src/config.ts`、`src/server.ts`、`src/trial.ts` 里读取，密钥只从环境变量来，不写进日志。常用的：

| 变量 | 作用 | 默认 |
| --- | --- | --- |
| `PORT`、`HOST` | 监听地址 | `18790`、`127.0.0.1` |
| `LIVE_API_KEYS` | 允许的密钥，逗号分隔；对外开放时必须设置 | 空 |
| `VOLC_API_KEY`（或分开的 `VOLC_ASR_API_KEY`、`VOLC_TTS_API_KEY`） | 火山引擎语音识别和合成 | — |
| `LIVE_LLM_BASE_URL`、`LIVE_LLM_API_KEY`、`LIVE_LLM_MODEL` | 对话模型 | DeepSeek、`deepseek-flash` |
| `DEEPSEEK_API_KEY` | DeepSeek 的搜索、识别、合成工具 | — |
| `LIVE_ASR_PROVIDER`、`LIVE_TTS_PROVIDER` | `volc`、`deepseek` 或 `local` | `volc` |
| `LIVE_TTS_SPEAKER` | 音色 | `zh_female_vv_uranus_bigtts` |
| `LIVE_SEARCH_PROVIDER` | `deepseek`、`bing`、`bocha`、`tavily` | 有 DeepSeek 密钥时用 DeepSeek |
| `LIVE_MAX_SESSIONS`、`LIVE_MAX_SESSIONS_PER_KEY` | 同时通话上限（总数、每把密钥） | `10`、`5` |
| `LIVE_ALLOWED_ORIGINS` | 允许直连的网页来源 | 空 |
| `TRIAL_SECONDS`、`TRIAL_SITE_MINUTES`、`TRIAL_MAX_CONCURRENT`、`TRIAL_PER_PERSON`、`TRIAL_ORIGINS` | 官网体验：单次时长、全站每天总分钟、同时体验人数、每人次数（0 不限）、允许的网页 | `180`、`300`、`4`、`0`、官网三个域名 |
| `LIVE_DATA_DIR` | SQLite 和文件存放目录 | `data` |

## 密钥和用量

```sh
node src/admin.ts keys create "客户名"   # 新建密钥，只显示这一次
node src/admin.ts keys list
node src/admin.ts keys disable <租户编号>
node src/admin.ts usage [租户编号]
```

## 线上部署

服务器上以 `duplex-live.service` 运行，nginx 把 `https://edsionc.top/duplex/` 转给它，官网体验走 `https://vivic.edsionc.top/try/*`。具体位置和核对方法见 [产品现状](../../docs/dev/PRD.md) 的「语音服务」。

## 目录

- `src/`：服务本体，见「一览」
- `src/providers/`：火山引擎、DeepSeek、本地模型的识别和合成，对话模型封装 `llm.ts`
- `test/`：单元测试；`test/web/index.html` 是浏览器测试页（服务的根路径 `/` 找的是 `web/index.html`，仓库里没有，所以根路径返回 404）
- `probes/`：连真实服务的探针和测速脚本
- `local/`：本地识别、合成模型的服务（Python），配合 `LIVE_*_PROVIDER=local`
- `deploy/spark/`：在一台带显卡的 Windows 电脑上本地部署的记录（仍有少量外网请求，见文内）
- `bin/`：早期在 Mac 上常驻运行、经隧道对外的脚本，线上已不用
- `docs/`：协议原文、验收报告、测速和方案记录
