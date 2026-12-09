# Vivic 产品现状

这份文档只写仓库里能对上的事实。每一条都标了看出处的文件。老板口头说的目标若和代码不一致，以代码为准，并在文末列出来。

## 给谁用

仓库里的人设模板把使用者写成普通人，第一批是大学生，助手帮着处理学习、日程和生活琐事（`templates/workspace/AGENTS.md`、`templates/workspace/IDENTITY.md`）。

安装向导第 6 步把四份中文模板写入主助手的工作区，已有同名文件时只替换完整的 OpenClaw 英文初始模板。用户填写和旧版迁入的资料会保留。主助手配置未命名或仍以编号为名，且身份文件也没有用户填写的名字时，默认命名为 Vivic（`scripts/lib/setup-steps.mjs`）。

代码里能确认的使用者分三种：

- 主人：第一台用完整权限码配对的安卓或 iOS 设备。判断依据是设备平台为 android 或 ios，且权限范围里有 `operator.admin`（`scripts/lib/setup-steps.mjs` 的 `hasOwnerDevice`）。主人可以改设置、确认启用虚拟平板、批准大屏、给固定面板设数据来源。
- 其他手机：`npm run pair` 给出的普通权限码，安装说明写明不能改设置（`docs/install.md`、`scripts/pair.mjs`）。
- 大屏或网页登录设备：用六位或八位配对码接入，只能看卡片和收指令，不能在大屏上改卡片（`plugins/space/lib/server.js` 对非接口路径以外的写操作返回「显示设备只能查看」或「此操作需要在手机上完成」）。

## 核心场景

这些是代码已经接上的路径，不是愿望清单。

1. 在手机上跟主助手说话，回答以一两条短文字为主，计划、草稿、对比、链接和付款核对才出卡片。规则在 `plugins/replies/lib/hooks.js`，格式在 `docs/cards-protocol.md`。
2. 主人在私聊里明确要求放到首页时，助手用 `vivic_card` 另建一张固定卡，大屏和手机按同一份卡片数据展示。固定面板可以绑记忆文件或网页，按小时或按天刷新（`plugins/space/lib/tools.js`、`plugins/space/README.md`）。
3. 电视或大屏浏览器打开网关上的 `/space/`，屏幕显示配对码，主人在对话里批准（`docs/install.md`、`plugins/space/lib/pairing.js`）。
4. 主人在私聊里让助手操作手机里办不到、需要一台安卓界面的事。助手在电脑上的专用虚拟平板里看屏幕、点控件；付款、发送、删除和登录由真人在独占画面里自己按（`plugins/phone/index.js`、`docs/phone-protocol.md`）。
5. 实时语音：第 6 步为新装的 Talk 或已选 `vivic` 的 Talk 补齐缺失字段，保留已有语音模型、显式与自动选中的提供方和转写模式，插件连到 Vivic Live 的 `/v1/realtime`（`plugins/voice/src/provider.js`）。服务端用流式识别、对话模型和语音合成串起来（`services/vivic-live/README.md`）。
6. 从旧版 Vivic（目录默认 `~/.vivicloud`）把记忆、非项目卡片、对话等搬进新系统。提醒默认只备份，不自动变成会叫醒模型的定时任务（`plugins/migrate/README.md`）。

## 电脑

必有。没有单独的电脑图形界面产品，一键安装在电脑上部署 OpenClaw 网关和七个 Vivic 插件，清单见 `scripts/lib/setup-steps.mjs` 的 `PLUGIN_DIRS`。

| 能力 | 现状 | 依据 |
| --- | --- | --- |
| 一键安装（自动装 Node.js 和 OpenClaw）、选模型服务并登录、默认网关（局域网、自签证书、令牌）、时区、模型与备用模型、主人配对码 | 已完成 | 一行命令 `curl -fsSL https://vivic.edsionc.top/install \| bash`（`scripts/bootstrap.sh`）→ `install.sh`；`scripts/lib/setup-steps.mjs` 第 1 到 11 步；`docs/install.md` |
| 再配一台普通权限的手机 | 已完成 | `scripts/pair.mjs` 只发 `--limited` 配对码 |
| 回答整理 | 已完成 | `plugins/replies/`，自带 `node --test`，另有 `evals/` |
| 卡片存储、刷新、归档 | 已完成 | `plugins/space/lib/cards.js`、`lib/refresh.js`；插件测试是 `scripts/selftest.mjs` |
| 旧资料搬家 | 已完成（命令行） | `plugins/migrate/`。网关必须先退出，见该目录 README |
| 实时语音接入 | 已完成（客户端这一侧） | `plugins/voice/`。默认地址是 `wss://edsionc.top/duplex/v1/realtime`（`plugins/voice/openclaw.plugin.json`），这台服务器已部署并可通话，见「语音服务」 |
| 虚拟平板 | 半成品 | 插件、协议和大量测试在 `plugins/phone/`。启动条件写明要 macOS 的 `sandbox-exec`、Node 24、安卓 SDK 和一块 API 35 平板镜像，并读取一份不在本仓库的调试安装包（`plugins/phone/README.md`「专用设备」）。同一篇 README 写：实机验证过模拟器启动、安装、无障碍和配对；新版冷启动后的桌面核验与首次安全观察仍待实机联验 |
| 电脑上的聊天窗口 | 未做 | 本仓库没有桌面聊天界面。对话走 OpenClaw 自己的渠道。回答插件只在写入和发送前整理文字 |

虚拟平板不是给用户抱在手里的那台平板，是这台电脑里的一台无窗口安卓模拟器，分辨率 2560×1600（`plugins/phone/README.md`）。

## 安卓手机

用户拿来扫码、聊天、看卡片、接管虚拟平板的那个 App，源码不在本仓库，在私有仓库 `vivic-android` 的 `vivic-android` 分支（OpenClaw 官方仓库的分支，App 在 `apps/android/`，编译见 [开发者指南](README.md)「手机 App」）。

| 能力 | 现状 | 依据 |
| --- | --- | --- |
| 配对、主人与普通权限 | 电脑侧已完成 | `docs/install.md`、`scripts/lib/setup-steps.mjs` 第 11 步。App 侧在 `vivic-android` 分支 |
| 聊天里的卡片和流式草稿 | 约定已写完，渲染端不在这里 | `docs/cards-protocol.md`「安卓聊天的流式显示」 |
| 看大屏卡片、勾选待办 | 网关方法已完成 | `plugins/space/lib/gateway.js` 的 `vivic.space.cards.list/create/patch/delete`。安卓端的勾选在私有仓库 `vivic-android` |
| 虚拟平板的任务面板、看画面、接管 | 协议和网关已完成 | `docs/phone-protocol.md`、`plugins/phone/lib/gateway.js` |
| `plugins/phone/android/` | 不是手机 App | `AppLabel.java` 在模拟器里读应用名；`SettingsPane.java` 配合设置页。用户手机 App 的界面、清单和打包脚本都不在本目录 |

现状：手机要调用的网关协议已完成；App 在 `vivic-android` 分支上持续改（品牌、翻译、用量和模型使用顺序等），不在本仓库，源码在私有仓库 `vivic-android` 的 `vivic-android` 分支。

## 电视 / 大屏

老板的目标是先做安卓安装包，网页大屏先不做。本仓库的实际情况相反：网页大屏已经做完并打进插件，没有电视安装包。

| 能力 | 现状 | 依据 |
| --- | --- | --- |
| 浏览器打开 `/space/`，六位配对码，配对后看固定卡片和字幕 | 已完成 | `plugins/space/lib/display.js` 的路径 `/space`；页面在 `plugins/space/space/`；源码在 `space-web/apps/web/src/display/` |
| 配对、邀请、看卡片、上报当前视图和诊断 | 已完成 | `plugins/space/lib/server.js`、`lib/pairing.js` |
| 深浅色、天空背景、卡片组件 | 已完成 | `space-web/apps/web/src/components/surface/`、`src/cards/`、`src/stage/` |
| 旧电视浏览器 | 有一份兼容脚本 | 发布目录里同时有带 `legacy` 的脚本（`plugins/space/space/assets/`）。`space-web/apps/web/package.json` 使用了 `@vitejs/plugin-legacy` |
| 官网路径 `/tv/` | 半成品 | 大屏配对逻辑认识 `https://vivic.edsionc.top/tv/`（`space-web/apps/web/src/display/core/pairing.ts`）。本仓库没有 `/tv/` 这个页面 |
| 电视用的安卓安装包 | 未做 | 全仓库没有电视 APK、没有电视工程 |

大屏不改卡片。改卡片在手机或助手工具上做。

## 平板

这里有两件不同的事，不要混。

| 是什么 | 现状 | 依据 |
| --- | --- | --- |
| 用户自己的平板 App | 未做 | 人设模板提到平板（`templates/workspace/IDENTITY.md`）。没有平板工程，没有单独的平板协议 |
| 电脑里的虚拟平板 | 半成品 | 见上面「电脑」一节。它是助手的手，不是一块卖给用户的平板 |
| 大屏页面的「卡片模式」 | 已完成（仍是网页） | `space-web/apps/web/src/display/core/main.tsx`：地址带 `mode=card` 时用另一套版式。这是大屏网页的一种视图，不是平板 App |

## 语音服务

| 能力 | 现状 | 依据 |
| --- | --- | --- |
| 全双工会话、打断、工具、委派、文件 | 服务代码已完成 | `services/vivic-live/src/server.ts`、`src/session.ts` |
| 默认识别与合成用火山，对话用 DeepSeek，思考默认关掉 | 已完成，可用环境变量换成 DeepSeek 或本机识别合成 | `services/vivic-live/src/config.ts` |
| 官网三分钟体验 | 代码已完成 | `src/trial.ts`、`docs/website-trial.md` |
| 插件侧接入 | 已完成 | `plugins/voice/` |
| 部署在服务器上、现在可通话 | 已上线 | 语音服务器上的 `duplex-live.service`，监听本机 18797；nginx 把 `https://edsionc.top/duplex/` 转给它（插件默认连这里），官网首页的体验区通过 `https://vivic.edsionc.top/try/*` 领体验时长。11-30 核对：`/duplex/healthz` 正常，`/try/status` 正常。对话模型用 DeepSeek |

## 和口头目标不一致的地方

- 口头：底座不改 OpenClaw，我们的东西全是插件。代码符合。安装清单中的七个插件都用 `definePluginEntry`，见各插件的 `index.js`。
- 口头：不接 Claude，用用户自己的 ChatGPT、Kimi Code、DeepSeek 等。代码符合：第 4 步菜单是 ChatGPT 会员、Kimi 会员（Kimi Code 密钥）、DeepSeek、Grok 会员（SuperGrok 网页登录），第 5 项「其他」打开 OpenClaw 原生的完整列表（里面有 Anthropic，属 OpenClaw 自带，向导不推荐）。备用按 OpenAI、Kimi、DeepSeek、xAI 补。会员主模型遇到按量备用时，默认选择只用会员。向导会核对账户路由，处理聊天备用、子助手、辅助、决策及媒体的按量模型，也按各附件接口的认证规则检查图片、音频和视频，包括网关环境中的转写密钥，再读回核验（`stepConfigureFallbacks`）。
- 口头：电视先做安卓安装包，网页大屏暂缓。代码里网页大屏已发布，电视安装包没有。
- 口头：有安卓手机 App。代码符合：协议和网关在本仓库，App 在私有仓库 `vivic-android`。
