# Vivic Live

全双工实时语音服务（包名 `duplex-live`）：边听边想边说，能被打断。对外是 MOSS-Live 兼容的 `/v1/realtime`，内部用三段云服务拼起来：

- 流式语音识别：火山引擎豆包流式语音识别 2.0（`volc.seedasr`），可换 DeepSeek 或本地模型
- 对话模型：任意 OpenAI 兼容接口，默认 DeepSeek `deepseek-flash`，关闭思考
- 语音合成：火山引擎豆包语音合成 3.0（`doubao-seed-tts-3.0`），可换 DeepSeek 或本地模型

## 一览

- **做什么**：接收客户端的语音流，识别、判断要不要打断、调对话模型、合成语音回传；带工具调用、后台委派（`src/sandbox/agent.ts`：查网页、读附件、整理成文件）、按句板书标记同步（默认识别句中 `[cue:...]` 并在对应音频块前推送 `response.cue`，`session.update` 传 `cues: true` 时额外注入标记规则并兼容 `{{...}}`）、自定义角色名（`persona.name`）、长期记忆和按密钥计量。官网首页的语音体验也走它。
- **入口**：`src/server.ts`（HTTP 和 WebSocket）→ `src/session.ts`（一次通话的状态机：协议事件、打断、工具与委派）。配置 `src/config.ts`，打断判断 `src/turn.ts`，数据（密钥、用量、记忆、文件，SQLite）`src/store.ts`，官网体验限额 `src/trial.ts`，安装试用限额和记账 `src/installTrial.ts`。
- **对外接口**（鉴权都是 `Authorization: Bearer <密钥>`，浏览器可用 WebSocket 子协议 `["realtime", "bearer.<密钥>"]`；每把密钥是一个独立租户）：
  - `WSS /v1/realtime?model=…&user=…`：实时语音，协议见 `docs/reference/moss-live-realtime-api.txt`
  - `/v1/files`：上传（multipart，`file` + `purpose=user_data`）、列出、读取、下载内容、删除
  - `GET /v1/models`、`GET /v1/usage`
  - `GET /v1/trial/status`、`POST /v1/trial/token`：官网体验领时长，规则见 [docs/website-trial.md](docs/website-trial.md)
  - `GET /healthz`：健康检查，返回当前通话数和上限
  - 客户端是 [vivic-voice 插件](../../plugins/voice/README.md)，它默认连 `wss://example.com/duplex/v1/realtime`。
- **本地跑和测**：`npm install` 后 `npm start`（默认 `http://127.0.0.1:18790`）；`npm test` 跑单元测试，`npm run typecheck` 查类型；`node probes/e2e.ts` 连着跑起来的服务做端到端测试（模拟客户端）。这个服务不在仓库根目录的 `npm test` 里。
- **常改的地方**：换识别、合成、对话模型的服务商：`src/providers/` 和 `src/config.ts`；打断和附和词：`src/turn.ts`；助手能用的工具：`src/session.ts`、`src/tools/web.ts`、`src/sandbox/agent.ts`；体验时长和名额：`src/trial.ts` 的环境变量。
- **依赖与版本**：Node.js ≥ 24（直接跑 TypeScript，用自带的 `node:sqlite`）；唯一运行依赖 `ws`。需要火山引擎和 DeepSeek（或其他兼容接口）的密钥。

## 环境变量

全部在 `src/config.ts`、`src/server.ts`、`src/trial.ts`、`src/installTrial.ts` 里读取，密钥只从环境变量来，不写进日志。常用的：

| 变量 | 作用 | 默认 |
| --- | --- | --- |
| `PORT`、`HOST` | 监听地址 | `18790`、`127.0.0.1` |
| `LIVE_API_KEYS` | 允许的密钥，逗号分隔；对外开放时必须设置 | 空 |
| `LIVE_PREVIOUS_API_KEYS` | 升级前完整的环境密钥列表，逗号分隔。服务启动或执行 `legacy migrate` 时用于核实旧数据归属 | 空 |
| `LIVE_TARGET_API_KEY` | 逐项恢复文件或记忆时指定的目标环境密钥 | 取 `LIVE_API_KEYS` 中唯一的密钥 |
| `LIVE_ROLLBACK_API_KEY` | 回退目标，必须与 `LIVE_API_KEYS` 中仅保留的原密钥一致 | 取 `LIVE_API_KEYS` 中唯一的密钥 |
| `VOLC_API_KEY`（或分开的 `VOLC_ASR_API_KEY`、`VOLC_TTS_API_KEY`） | 火山引擎语音识别和合成 | — |
| `LIVE_LLM_PROFILE` | 对话模型后端档案：`deepseek`、`openai-compatible`、`sglang`（设为 `sglang` 时默认连本机 `:30000/v1`、允许无密钥、自动探测 `/v1/models`、锁定本地语音并禁用外网搜索，详见 [本地推理指南](../../docs/dev/local-inference.md)） | 按地址自动推断 |
| `LIVE_OFFLINE_ALLOW_CLIENT_TOOLS` | 离线会话默认忽略客户端工具（如 `openclaw_agent_consult`）与客户端委派。可照常使用卡片和服务端文件委派。确认宿主机、插件及其模型全部离线后，显式设为 `1` 才会向客户端派发 | `0` |
| `LIVE_LLM_BASE_URL`、`LIVE_LLM_API_KEY`、`LIVE_LLM_MODEL` | 对话模型地址、密钥与模型名。显式选用 `openai-compatible` 或 `sglang` 时只使用 `LIVE_LLM_API_KEY` | DeepSeek、`deepseek-flash`（`sglang` 档案默认 `http://127.0.0.1:30000/v1`、无密钥、自动探测模型名） |
| `LIVE_LLM_FIRST_TOKEN_TIMEOUT_MS`、`LIVE_LLM_REQUEST_TIMEOUT_MS`、`LIVE_LLM_IDLE_TIMEOUT_MS` | 首字响应超时、单次请求总超时、流式分片空闲超时（毫秒，`0` 关闭） | `sglang` 默认 `15000`、`60000`、`20000`；其余默认不限、不限、`20000` |
| `LIVE_LLM_TOOL_MODE`、`LIVE_LLM_TOOL_FALLBACK` | 工具调用策略（`native`、`auto`、`prompt`、`off`）及 `auto` 失败后的降级目标（`prompt`、`off`） | `sglang` 默认 `auto` + `prompt`；其余默认 `native` |
| `DEEPSEEK_API_KEY` | DeepSeek 的搜索、识别、合成工具 | — |
| `LIVE_ASR_PROVIDER` | `volc`、`deepseek`、`local` 或 `bailian` | `volc` |
| `DASHSCOPE_API_KEY` | 选择百炼识别时必填 | 空 |
| `LIVE_BAILIAN_ASR_MODEL` | `fun-asr-realtime`（0.00033 元/秒）或 `paraformer-realtime-v2`（0.00024 元/秒） | `fun-asr-realtime` |
| `LIVE_BAILIAN_VOCABULARY_ID` | 百炼热词表 ID | 空 |
| `LIVE_TTS_PROVIDER` | `volc`、`deepseek` 或 `local` | `volc` |
| `LIVE_TTS_SPEAKER` | 音色 | `multi_female_vv_v3_uranus_bigtts` |
| `LIVE_SEARCH_PROVIDER` | `deepseek`、`bing`、`bocha`、`tavily`、`off` | 有 DeepSeek 密钥时用 DeepSeek（`sglang` 档案固定 `off`） |
| `LIVE_MAX_SESSIONS`、`LIVE_MAX_SESSIONS_PER_KEY` | 同时通话上限（总数、每把密钥） | `10`、`5` |
| `LIVE_ALLOWED_ORIGINS` | 允许直连的网页来源 | 空 |
| `TRIAL_SECONDS`、`TRIAL_SITE_MINUTES`、`TRIAL_MAX_CONCURRENT`、`TRIAL_PER_PERSON`、`TRIAL_ORIGINS` | 官网体验：单次时长、全站每天总分钟、同时体验人数、每人次数（0 不限）、允许的网页 | `180`、`300`、`4`、`0`、官网三个域名 |
| `LIVE_DATA_DIR` | SQLite 和文件存放目录 | `data` |

在本目录运行 `node scripts/asr-bench.ts test/fixtures/utt0.pcm deepseek,bailian` 可依次实测两家服务，使用各自的密钥并产生识别费用。16 kHz 单声道 PCM16LE 裸流和同格式 WAV 可直接使用，其他 WAV 编码或采样率用本机已有的 ffmpeg 转换。每家输出一行 JSON，含识别全文、从开始送音频到首个中间结果的毫秒数，以及从最后一个有声帧到末句定稿的毫秒数。有声帧按 20 ms 音频的均方根幅度至少为 0.015 判定。文件播完即结束输入，缺少对应事件时延迟为 `null`。

## 安装试用

安装向导通过 `POST /v1/trial/install` 领券，通过 `GET /v1/trial/install/status` 查余额。凭证以 `vt_` 开头，数据库只保存 SHA-256 摘要。向导只写密钥，插件只向 `wss://example.com/duplex/v1/realtime` 发送该凭证。若首次保存失败，同一安装编号可在首次建连前换发密钥。旧密钥立即失效，额度和到期日期沿用原券。安装试用使用单独的每日计数与并发名额，按北京时间划分日期。服务每 15 秒保存通话进度，断开时结清，每次成功连接至少扣 3 秒，最多扣到券内剩余额度。跨北京时间零点的预占和已用毫秒按各自所属日期计算。默认每券最多搜索 15 次，累计估算成本达到 3 元时结束试用。收到首个模型选择（含只有助手角色的首包）时，服务按请求和输出的 UTF-8 字节保守估算费用，真实用量报告优先。同批先核对报告再判断是否触顶。推理已开始的轮次如果在收到报告前中断，按已发生的估算结算。通话在排队期间结束时，响应头、保活注释、空行和空选择列表产生的模型费用为零。已经发生的语音识别费用照常结算。账单按 `itr_` 开头的编号保存在用量表。

在本服务目录，运行 `node src/admin.ts trials list` 查看各券用量，`node src/admin.ts trials stats` 查看每日领取数和通话毫秒数，`node src/admin.ts trials disable <id>` 停用指定券。已连接的会话在下一次记账时检查停用状态。安装试用参数均以 `INSTALL_TRIAL_` 开头。各参数默认值、握手响应头和通话关闭原因见[安装试用接口](../../docs/dev/interfaces.md#安装试用)。

## 密钥和用量

```sh
node src/admin.ts keys create "客户名"   # 新建密钥，只显示这一次
node src/admin.ts keys list
node src/admin.ts keys disable <租户编号>
node src/admin.ts usage [租户编号]
```

### 从共享 default 租户升级

管理命令在本服务目录执行，`LIVE_DATA_DIR` 须指向服务实际使用的数据目录。普通密钥首次访问时，如有旧数据，会在该目录留存数据库快照 `duplex-live.pre-tenant-migration.db`。文件内容继续保存在原有的 `files/` 目录。当前仅剩一把密钥时，该密钥仍只能读取自己租户的记录。

1. 从升级前的部署配置核实当时使用的**完整**密钥列表，包括升级时停用的密钥。通过部署环境注入 `LIVE_PREVIOUS_API_KEYS` 和当前的 `LIVE_API_KEYS`。无法核实历史列表时，留空 `LIVE_PREVIOUS_API_KEYS`，旧数据继续隔离。升级前先等旧版在途会话结算并停止旧版写入，再让新版接管数据目录。
2. 配置了历史列表时，新版服务启动会自动核实归属，也可手动执行 `node src/admin.ts legacy migrate`。历史上只有一把密钥且当前仍启用时，结果为 `migrated`，旧文件、用量和目标租户尚未记录的用户记忆归入该租户。同一用户已有新版记忆时，新版继续使用原记录，旧记忆留在 `default`。管理命令列出仍待处理的用户名，供管理员逐项确认。唯一旧密钥已停用时，数据继续隔离。
3. 历史上有多把密钥时，结果为 `quarantined_multi_key`。即使以后缩短列表，共享记录仍保留在 `default`。核实某个文件或某位用户的记忆属于哪把密钥后，把目标密钥放入 `LIVE_TARGET_API_KEY`，再执行对应命令。共享用量继续留在 `default`。

```sh
node src/admin.ts legacy assign-file <文件编号>
node src/admin.ts legacy assign-memory <用户标识>
```

逐项恢复只处理仍在 `default` 的指定记录。如果目标租户已有同名用户的记忆，命令会提示冲突，两份记录均保留。确认后，在 `assign-memory <用户标识>` 末尾加一个选项再执行：

- `--merge` 先取目标租户条目，再补入旧条目，按文本去重，最多保留 100 条。
- `--keep-target` 只保留目标租户的记忆。
- `--use-legacy` 用旧记忆替换目标租户的记忆。

选定策略并成功写入后，命令会移除 `default` 中该用户的旧行。如果曾运行过按当前单把密钥自动迁移的候选版本，且已执行的迁移与核实出的历史归属冲突，先按下述回退条件将原迁移目标归回 `default`，再按核实后的历史列表迁移或隔离。

### 保留升级期间数据的回退

1. 切换旧版前，停止接入新会话，等待最后一笔用量和记忆写入完成并停下新版服务。移除新版启动配置中的 `LIVE_PREVIOUS_API_KEYS`，保持同一份 `LIVE_DATA_DIR` 和 `files/`，使用新版管理工具执行回退。
2. 在旧版服务将实际使用的部署配置中，将 `LIVE_API_KEYS` 收窄为原唯一密钥，并让回退命令读取同一配置。若设置了 `LIVE_ROLLBACK_API_KEY`，两者须为同一把密钥。其他已停用密钥的文件、记忆和用量继续保存在各自的 `env_*` 租户中。
3. 执行 `node src/admin.ts legacy rollback`，将目标租户的文件、记忆和用量迁回 `default`，包括升级后新增的记录。文件编号和内容原样保留。同一用户取更新时间较晚的记忆，时间相同时取升级版租户的记录。
4. 旧版会向有效环境密钥开放整个 `default`。若其中仍有归属未明的历史共享记录，保持服务离线，直至确认原密钥有权读取全部记录。以同一数据目录和仅含原密钥的配置启动旧版，用原密钥验证旧附件和新增附件的下载，并确认已停用的乙密钥访问同一下载地址返回 401。直接用升级前快照覆盖数据库会丢失升级后的记录。

## 线上部署

以下使用占位域名。部署时可以用 `duplex-live.service` 运行服务，nginx 把 `https://example.com/duplex/` 转给它，官网体验走 `https://vivic.example.com/try/*`。部署示例见 [产品现状](../../docs/dev/PRD.md) 的「语音服务」。

## 目录

- `src/`：服务本体，见「一览」
- `src/providers/`：火山引擎、DeepSeek、本地模型的识别和合成，对话模型封装 `llm.ts`
- `test/`：单元测试；`test/web/index.html` 是浏览器测试页（服务的根路径 `/` 找的是 `web/index.html`，仓库里没有，所以根路径返回 404）
- `probes/`：连真实服务的探针和测速脚本
- `local/`：本地识别、合成模型的服务（Python），配合 `LIVE_*_PROVIDER=local`
- `deploy/spark/`：在一台带显卡的 Windows 电脑上本地部署的记录（仍有少量外网请求，见文内）
- `bin/`：早期在 Mac 上常驻运行、经隧道对外的脚本，线上已不用
- `docs/`：协议原文、验收报告、测速和方案记录
