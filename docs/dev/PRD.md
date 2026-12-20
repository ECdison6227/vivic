# Vivic 产品现状

这份文档只写仓库里能对上的事实。每一条都标了看出处的文件。老板口头说的目标若和代码不一致，以代码为准，并在文末列出来。

## 给谁用

仓库里的人设模板把使用者写成普通人，第一批是大学生，助手帮着处理学习、日程和生活琐事（`templates/workspace/AGENTS.md`、`templates/workspace/IDENTITY.md`）。

安装向导第 5 步把四份中文模板写入主助手的工作区，已有同名文件时只替换完整的 OpenClaw 英文初始模板。用户填写和旧版迁入的资料会保留。主助手配置未命名或仍以编号为名，且身份文件也没有用户填写的名字时，默认命名为 Vivic（`scripts/lib/setup-steps.mjs`）。

电脑、手机和大屏都服务同一位主人。

- 主人手机使用完整权限码配对。判断依据是设备平台为 android 或 ios，且权限范围里有 `operator.admin`（`scripts/lib/setup-steps.mjs` 的 `hasOwnerDevice`）。主人可以改设置、批准大屏、给固定面板设数据来源。
- 大屏或网页登录设备：用六位或八位配对码接入，只能看卡片和收指令，不能在大屏上改卡片（`plugins/space/lib/server.js` 对非接口路径以外的写操作返回「显示设备只能查看」或「此操作需要在手机上完成」）。

## 核心场景

这些是代码已经接上的路径，不是愿望清单。

1. 在手机上跟主助手说话，回答以一两条短文字为主，计划、草稿、对比、链接和付款核对才出卡片。规则在 `plugins/replies/lib/hooks.js`，格式在 `docs/cards-protocol.md`。
2. 主人在私聊里明确要求放到首页时，助手用 `vivic_card` 另建一张固定卡，大屏和手机按同一份卡片数据展示。固定面板可以绑记忆文件或网页，按小时或按天刷新（`plugins/space/lib/tools.js`、`plugins/space/README.md`）。
3. 电视或大屏浏览器打开网关上的 `/space/`，屏幕显示配对码，主人在对话里批准（`docs/install.md`、`plugins/space/lib/pairing.js`）。
4. 实时语音：第 5 步为新装的 Talk 或已选 `vivic` 的 Talk 补齐缺失字段，保留已有语音模型、显式与自动选中的提供方和转写模式，插件连到 Vivic Live 的 `/v1/realtime`（`plugins/voice/src/provider.js`）。服务端用流式识别、对话模型和语音合成串起来（`services/vivic-live/README.md`）。

## 电脑

必有。没有单独的电脑图形界面产品，一键安装在电脑上部署 OpenClaw 网关和六个默认 Vivic 插件，清单见 `scripts/lib/setup-steps.mjs` 的 `PLUGIN_DIRS`。

| 能力 | 现状 | 依据 |
| --- | --- | --- |
| 一键安装（自动装 Node.js 和 OpenClaw）、选模型服务并登录、默认网关（局域网、自签证书、令牌）、时区、模型与备用模型、主人配对码 | 已完成 | 一行命令 `curl -fsSL https://vivic.example.com/install \| bash`（`scripts/bootstrap.sh`）→ `install.sh`；`scripts/lib/setup-steps.mjs` 第 1 到 10 步；`docs/install.md` |
| 回答整理 | 已完成 | `plugins/replies/`，自带 `node --test`，另有 `evals/` |
| 卡片存储、刷新、归档 | 已完成 | `plugins/space/lib/cards.js`、`lib/refresh.js`；插件测试是 `scripts/selftest.mjs` |
| 实时语音接入 | 已完成（客户端这一侧） | `plugins/voice/`。默认地址是 `wss://example.com/duplex/v1/realtime`（`plugins/voice/openclaw.plugin.json`），需替换为自己的语音服务地址，见「语音服务」 |
| 电脑上的聊天窗口 | 未做 | 本仓库没有桌面聊天界面。对话走 OpenClaw 自己的渠道。回答插件只在写入和发送前整理文字 |

## 安卓手机

用户拿来扫码、聊天、看卡片的那个 App，源码不在本仓库，在独立仓库 `vivic-android` 的 `vivic-android` 分支（OpenClaw 官方仓库的分支，App 在 `apps/android/`，编译见 [开发者指南](README.md)「手机 App」）。

| 能力 | 现状 | 依据 |
| --- | --- | --- |
| 主人手机配对 | 电脑侧已完成 | `docs/install.md`、`scripts/lib/setup-steps.mjs` 第 10 步。App 侧在 `vivic-android` 分支 |
| 扫码登记电视、局域网遥控与手机推送 | 网关已实现 | [家庭电视与推送契约](../home-inbox-protocol.md) |
| 聊天里的卡片和流式草稿 | 约定已写完，渲染端不在这里 | `docs/cards-protocol.md`「安卓聊天的流式显示」 |
| 看大屏卡片、勾选待办 | 网关方法已完成 | `plugins/space/lib/gateway.js` 的 `vivic.space.cards.list/create/patch/delete`。安卓端的勾选在独立仓库 `vivic-android` |

现状：手机要调用的网关协议已完成；App 在 `vivic-android` 分支上持续改（品牌、翻译、用量和模型使用顺序等），不在本仓库，源码在独立仓库 `vivic-android` 的 `vivic-android` 分支。

## 电视 / 大屏

老板的目标是先做安卓安装包，网页大屏先不做。本仓库的实际情况相反：网页大屏已经做完并打进插件，没有电视安装包。

| 能力 | 现状 | 依据 |
| --- | --- | --- |
| 浏览器打开 `/space/`，六位配对码，配对后看固定卡片和字幕 | 已完成 | `plugins/space/lib/display.js` 的路径 `/space`；页面在 `plugins/space/space/`；源码在 `space-web/apps/web/src/display/` |
| 配对、邀请、看卡片、上报当前视图和诊断 | 已完成 | `plugins/space/lib/server.js`、`lib/pairing.js` |
| 深浅色、天空背景、卡片组件 | 已完成 | `space-web/apps/web/src/components/surface/`、`src/cards/`、`src/stage/` |
| 旧电视浏览器 | 有一份兼容脚本 | 发布目录里同时有带 `legacy` 的脚本（`plugins/space/space/assets/`）。`space-web/apps/web/package.json` 使用了 `@vitejs/plugin-legacy` |
| 官网路径 `/tv/` | 半成品 | 大屏配对逻辑认识 `https://vivic.example.com/tv/`（`space-web/apps/web/src/display/core/pairing.ts`）。本仓库没有 `/tv/` 这个页面 |
| 电视用的安卓安装包 | 未做 | 全仓库没有电视 APK、没有电视工程 |

大屏不改卡片。改卡片在手机或助手工具上做。

## 平板

这里有两件不同的事，不要混。

| 是什么 | 现状 | 依据 |
| --- | --- | --- |
| 用户自己的平板 App | 未做 | 人设模板提到平板（`templates/workspace/IDENTITY.md`）。没有平板工程，没有单独的平板协议 |
| 大屏页面的「卡片模式」 | 已完成（仍是网页） | `space-web/apps/web/src/display/core/main.tsx`：地址带 `mode=card` 时用另一套版式。这是大屏网页的一种视图，不是平板 App |

## 语音服务

| 能力 | 现状 | 依据 |
| --- | --- | --- |
| 全双工会话、打断、工具、委派、文件 | 服务代码已完成 | `services/vivic-live/src/server.ts`、`src/session.ts` |
| 默认识别与合成用火山，对话用 DeepSeek，思考默认关掉 | 已完成，可用环境变量换成 DeepSeek 或本机识别合成 | `services/vivic-live/src/config.ts` |
| 官网三分钟体验 | 代码已完成 | `src/trial.ts`、`docs/website-trial.md` |
| 插件侧接入 | 已完成 | `plugins/voice/` |
| 对外提供语音与试用 | 需自行部署 | 示例中，nginx 把 `https://example.com/duplex/` 转给语音服务，网页通过 `https://vivic.example.com/try/*` 领取体验时长。部署后检查 `/duplex/healthz` 和 `/try/status` |

## 和口头目标不一致的地方

- 口头：底座不改 OpenClaw，我们的东西全是插件。代码符合。安装清单中的六个插件都用 `definePluginEntry`，见各插件的 `index.js`。
- 口头：不接 Claude，用用户自己的 ChatGPT、Kimi Code、DeepSeek 等。代码符合：第 4 步菜单是 ChatGPT 会员、Kimi 会员（Kimi Code 密钥）、DeepSeek、Grok 会员（SuperGrok 网页登录），第 5 项「其他」打开 OpenClaw 原生的完整列表（里面有 Anthropic，属 OpenClaw 自带，向导不推荐）。备用按 OpenAI、Kimi、DeepSeek、xAI 补。会员主模型遇到按量备用时，默认选择只用会员。向导会核对账户路由，处理聊天备用、子助手、辅助、决策及媒体的按量模型，也按各附件接口的认证规则检查图片、音频和视频，包括网关环境中的转写密钥，再读回核验（`stepConfigureFallbacks`）。
- 口头：电视先做安卓安装包，网页大屏暂缓。代码里网页大屏已发布，电视安装包没有。
- 口头：有安卓手机 App。代码符合：协议和网关在本仓库，App 在独立仓库 `vivic-android`。
