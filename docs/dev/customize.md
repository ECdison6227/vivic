# 换皮和配置

能写进配置或环境变量的，不要改代码。下面「改配置」做完后重启 OpenClaw 网关，或按该项注明的方式重启语音服务。配置文件是 OpenClaw 的那份，向导用 `openclaw config get` / `config set` / `config patch` 读写，路径以 `openclaw config file` 的输出为准。

安装向导第 5 步从 `templates/workspace/` 补齐名字、性格、工作规范和用户档案。已有文件只替换完整的 OpenClaw 英文初始模板。要定制已经装好的助手，编辑其工作区中的文件。

## 品牌名

| 想改的 | 怎么改 |
| --- | --- |
| 助手怎么自我介绍 | 现有助手改工作区的 `IDENTITY.md` 和主助手的 `identity.name`。全新安装的模板原文在 `templates/workspace/IDENTITY.md`，向导默认命名为 Vivic |
| 大屏浏览器标题 | 目前要改代码：`space-web/apps/web/display.html:8`（`Vivic Space`）。改完要重新构建并同步到 `plugins/space/space/`，见 [README.md](README.md) 的测试一节 |
| 加载时的那句「正在打开 Vivic Space…」 | 目前要改代码：`space-web/apps/web/display.html:11` |
| 语音会话里的人设名 | 目前要改代码：`plugins/voice/src/bridge.js:136`，对象是 `persona.name`，写死为 `Vivic` |
| 配对成功后大屏的默认设备名「电视」、网页的「网页」 | 目前要改代码：`plugins/space/lib/pairing.js:104` |
| 健康检查里的旧名 `vivicloud` | 目前要改代码：`plugins/space/lib/server.js:12`。这是接口字段 `app`，不是给用户看的标题 |

插件在 OpenClaw 插件列表里的显示名来自各目录的 `openclaw.plugin.json` 字段 `name`。那是给安装的人看的，不是给最终用户看的。

本仓库没有应用图标文件。卡片上的小图标是数据字段 `icon`，一个名字字符串（`plugins/space/lib/tools.js`），不是一张换皮图片。大屏用的图标来自依赖 `lucide-react`（`space-web/apps/web/package.json`）。

## 颜色和字体

大屏颜色是 CSS 变量，没有配置项。

| 想改的 | 位置 |
| --- | --- |
| 浅色、深色的文字、底、成功、警告、错误 | 目前要改代码：`space-web/apps/web/src/components/surface/theme-tokens.css:2`（浅色）和同文件第 3 行（深色） |
| 界面实际用的前景、画布、强调色 | 目前要改代码：`space-web/apps/web/src/components/surface/surface.css:360` 起。强调色 `--vh-accent` 在第 366 行，现为 `#2b729e` |
| 配对页的深蓝底和白字 | 目前要改代码：`space-web/apps/web/src/display/core/pair.css:7` 起。配对码数字颜色在第 51 行 |
| 还没加载完时的底色 | 目前要改代码：`space-web/apps/web/display.html:11`，背景 `#120b24`，字 `#cbbcf5`。浏览器主题色在第 7 行，`#000000` |
| 天空背景四张图 | `space-web/apps/web/src/components/surface/assets/sky-dawn.webp`、`sky-day.webp`、`sky-dusk.webp`、`sky-night.webp`。替换同名文件后再构建。许可说明在 `space-web/LICENSES.md` |

字体是 Inter、Instrument Serif、JetBrains Mono，声明在 `surface.css` 第 360 到 362 行，文件来自 `@fontsource/*`。独立素材检查会拒绝另一套旧字体（`scripts/check-licensed-assets.mjs`）。换字体要同时改 CSS、依赖和这道检查，不能只换文件名。

手机 App 和电视安装包的颜色不在本仓库。

## 默认模型

向导在第 4 步按所选服务切换主模型，第 7 步补默认组合，第 8 步按用户选择处理备用列表（`scripts/lib/setup-steps.mjs`）。

| 配置路径 | 何时写入 | 写入的值 |
| --- | --- | --- |
| `plugins.deny` | 第 5 步补默认清单。重跑第 4 步选择「其他」时，先修正含 Ollama 的旧版默认清单，保留自定义清单 | 新装默认清单保留 `anthropic`、`canvas` 和两个已退役的 Vivic 插件等停用项。Ollama 及向导提供的四家模型服务均可切换 |
| `agents.defaults.model.primary`，以及主聊天助手的 `agents.entries.<编号>.model` | 第 4 步：选了某家且当前值不等于这家推荐模型 | 这家的推荐模型（`MODEL_SERVICES` 的 `fallbackModel`，例如 `kimi/kimi-for-coding`） |
| 主聊天助手的 OpenAI / xAI 账户顺序（OpenClaw 账户库，不在配置文件里） | 第 4 步：选 ChatGPT 会员（或 Grok 会员），且这家下除会员登录外还有别的账户（如按量密钥） | 只留会员登录；恢复用向导打印的那条命令（ChatGPT：`openclaw models auth order clear --provider openai --agent <助手编号>`；Grok 把 `openai` 换成 `xai`）。对话里手动选定的账户不受影响（向导会提示）；配置里直接填的这家按量密钥（`models.providers.<openai，不分大小写>.apiKey`；Grok 是整个 `models.providers.<xai>` 和工具用的 `plugins.entries.xai.config.webSearch.apiKey`）向导不删，登录前发现就停下，什么都不改 |
| `agents.defaults.model.primary` | 第 7 步：当前主模型已经以 `openai/` 开头，子助手和辅助模型都还没设，且第 4 步没选「保持现在的设置」 | `openai/gpt-6.2-astra` |
| `agents.defaults.subagents.model` | 同上 | 主模型 `openai/gpt-6.2-sol` |
| `agents.defaults.utilityModel` | 同上 | 主模型 `openai/gpt-6-luna` |
| 上面三项的 `fallbacks` | 第 8 步：该项是对象、已有主模型、还没有 `fallbacks` 字段 | 聊天备用按 OpenAI、Kimi、DeepSeek、xAI（`FALLBACK_MODEL_BY_PROVIDER`）：`openai/gpt-6.2-astra`、`kimi/kimi-for-coding`、`deepseek/deepseek-v4-pro`、`xai/grok-4.7`，跳过和主模型相同的那项，且只有 `openclaw models list` 里 `available === true` 的才写入。子助手和辅助模型把聊天主模型放在这些之前。选「只用会员额度」会核对主助手的账户来源和轮换顺序，过滤按量候选与已有备用。已配置的子助手、辅助、压缩摘要、决策及媒体主模型也在检查范围内。媒体工具缺少安全路由时会提示并停用，名单在主助手的 `tools.deny`。重新配置合适的媒体模型后，可从该名单移除对应工具 |

想改默认组合，直接改 OpenClaw 配置里的这几项，不要改向导，除非你希望下次全新安装也变。主模型若是一个字符串而不是对象，向导不会给它补备用，避免把环境变量引用写死。

附件处理使用全局的 `tools.media.models`。条目可以给多个附件类型共用。各类型的 `preferredModel` 只用于排序。清空最后一个显式条目会触发自动选择，向导会关闭仍有按量风险的类型。

OpenAI 官方音频转写可用平台密钥，也可用支持转写的 ChatGPT OAuth 账户。转写条目的 `profile` 锁定账户，`preferredProfile` 只调整尝试顺序。主聊天的账户顺序只约束账户库里的候选，附件仍可能取到网关环境或提供方配置中的平台密钥。向导读不到运行中网关的环境时，也会列出无法排除按量密钥的附件路由。图片按具体模型支持的接口核对，通用音视频还会检查提供方密钥和环境密钥轮换。保存后，向导重新读取附件配置和凭据来源。

决策槽位 `decisionModel` 接受空字符串表示停用；此版本的 OpenAI 决策接口要求平台密钥。

OpenClaw 2026.11.10 把 `imageModel` 和 `pdfModel` 放在 `agents.defaults`，在 `agents.entries.<id>` 写这两个键会被配置校验拒绝。向导也检查运行版本实际返回的助手专属媒体槽位。

语音对话用的模型不是上面这项。它在 Vivic Live：`LIVE_LLM_MODEL`，不设且基址是 DeepSeek 时用 `deepseek-flash`（`services/vivic-live/src/config.ts:93`）。思考开关在 `LIVE_LLM_EXTRA_BODY`，DeepSeek 默认关掉。

实时语音的连接模型名是另一项：配置 `model`，默认 `duplex-live-1`（`plugins/voice/openclaw.plugin.json:27`）。这是 Vivic Live 对外的会话模型，不是 DeepSeek 的模型名。

## 语音音色和地址

两套名字不要混。

| 想改的 | 怎么改 |
| --- | --- |
| 插件连哪台语音服务 | 配置 `plugins.entries.vivic-voice.config.url`，或 Talk 里 `talk.realtime.providers.vivic.url`，或环境变量 `VIVIC_VOICE_URL`。默认 `wss://example.com/duplex/v1/realtime` |
| 语音密钥 | 配置 `apiKey`，或环境变量 `VIVIC_VOICE_KEY`。示例见 `plugins/voice/README.md` |
| 说话风格（快慢、语气） | 配置字段 `voice`，一段文字。插件只把它写进人设提示，不把它当成火山音色编号 |
| 服务端默认音色编号 | 环境变量 `LIVE_TTS_SPEAKER`。不设时：火山 `multi_female_vv_v3_uranus_bigtts`，DeepSeek `stella`，本机 `0`（`src/config.ts`） |
| 通话中途换音色 | 客户端发 `change_voice`，字段 `voice_name`（`src/session.ts`）。没有配置文件项 |

识别和合成分别用 `LIVE_ASR_PROVIDER`、`LIVE_TTS_PROVIDER` 选择，两者都支持 `volc`、`deepseek`、`local`。语音识别还支持 `bailian`，需要配置 `DASHSCOPE_API_KEY`。其余变量见[接口配置表](interfaces.md)。

## 大屏和网关

| 想改的 | 怎么改 |
| --- | --- |
| 网关监听、证书、令牌 | `gateway.bind`、`gateway.tls.enabled`、`gateway.tls.autoGenerate`、`gateway.auth`。向导只填空着的项 |
| 用户时区 | `agents.defaults.userTimezone`。向导默认填 Asia/Shanghai，保留已有时区。回答插件未配置时，提示词里的默认时区是 Asia/Shanghai（`plugins/replies/lib/hooks.js`） |
| 固定面板用的辅助模型 | `plugins.entries.vivic-space.llm` 下的 `allowModelOverride`、`allowedModels`。要换助手时再加 `allowAgentIdOverride`。说明在 `plugins/space/README.md`「辅助模型授权」 |
| 大屏绑到哪个端口、哪台机器 | 不能在插件配置里写 `host` 或 `port`。它跟网关的监听走。旧配置里这两项要删掉 |

回答规则的正文（什么时候用表格、什么时候用短句）没有配置项。目前要改代码：`plugins/replies/lib/hooks.js:39` 的 `instructions`。

## 语音服务对外地址

体验令牌返回的 WebSocket 地址写死为 `wss://example.com/duplex/v1/realtime?model=duplex-live-1`（`services/vivic-live/src/server.ts`）。换域名时同步更新 `src/installTrial.ts`、`plugins/voice/src/trial-endpoint.js`、`scripts/lib/setup-steps.mjs` 和 `TRIAL_ORIGINS`。大屏配对逻辑里的官网地址同样写死为 `https://vivic.example.com`（`space-web/apps/web/src/display/core/pairing.ts:9`）。这两处都没有环境变量。
