# Vivic 二次开发总览

Vivic 是挂在 OpenClaw 上的一套插件和网页：人在手机上跟助手说话、看卡片，电视或大屏浏览器上看首页，电脑上跑网关，助手还能在一台专用的虚拟安卓平板里替用户点应用。模型用用户自己订阅或配好的服务（安装向导第 4 步的菜单：ChatGPT 会员、Kimi 会员、DeepSeek，或「其他」打开 OpenClaw 完整列表），语音走单独的 Vivic Live。OpenClaw 本体不在这个仓库里，这里的代码都不改它的核心。

读者按下面顺序看就行：这份总览 → [产品现状](PRD.md) → [接口](interfaces.md) → [换皮和配置](customize.md)。已有协议不要在这里重写：[安装](../install.md)、[手机协议](../phone-protocol.md)、[卡片约定](../cards-protocol.md)。

## 整体结构

```
用户的手机 App（源码在 lab/openclaw-src 的 vivic-android 分支，见下文）
        │  扫码配对，走 OpenClaw 网关
        ▼
电脑上的 OpenClaw 网关（必有，安装向导要求至少 2026.11.10）
        │
        ├── vivic-replies   整理主助手的回答，写成短文字或卡片
        ├── vivic-space     存卡片，给大屏网页和手机提供接口
        ├── vivic-phone     在这台电脑上开一台虚拟安卓平板，替用户操作
        ├── vivic-voice     把实时语音接到 Vivic Live
        └── vivic-migrate   把旧版 ~/.vivicloud 的资料搬进来
                │
                ├── /space/          大屏网页（space-web 构建后放进插件）
                └── wss://…/v1/realtime   Vivic Live（services/vivic-live，默认同另一台服务器）
```

根目录 `package.json` 的工作区只有 `plugins/*`。大屏网页在 `space-web/`，用 pnpm，不在这个工作区里。语音服务在 `services/vivic-live/`，也是单独的包。

## 模块清单

| 模块 | 做什么 | 目录 | 入口 | 对外接口 | 依赖谁 |
| --- | --- | --- | --- | --- | --- |
| 安装向导 | 装依赖、检查 OpenClaw、装 5 个插件、引导登录、可选搬家、写默认设置、重启网关、出手机配对码 | `scripts/setup.mjs`、`scripts/lib/setup-steps.mjs`、`scripts/pair.mjs` | `npm run setup`、`npm run pair` | 无 HTTP。调用本机 `openclaw` 命令 | OpenClaw、npm、根目录依赖 `qrcode` |
| 大屏插件 | 卡片的增删改、定时刷新、大屏配对、字幕 | `plugins/space/` | `plugins/space/index.js` 注册工具和网关 | 工具 `vivic_card`、`vivic_panel_refresh`、`vivic_space_pair`、`vivic_space_say`；HTTP 前缀 `/space`；网关方法 `vivic.space.cards.*` | OpenClaw ≥ 2026.11.7；运行依赖 `marked`、`entities`、`htmlparser2`（`plugins/space/package.json`） |
| 大屏网页 | 配对页、卡片、字幕、舞台背景 | `space-web/apps/web/`，数据结构在 `space-web/packages/contracts/` | 开发：`display.html` → `src/display/core/main.tsx`。发布后的文件在 `plugins/space/space/` | 浏览器访问网关的 `/space/`，接口见 [interfaces.md](interfaces.md) | pnpm 12.11.2（`space-web/package.json`）。构建结果必须和 `plugins/space/space/` 逐文件一致 |
| 回答整理 | 给主助手加回答规则；写入会话和发到频道之前，把长文收成卡片 | `plugins/replies/` | `plugins/replies/index.js` → `lib/hooks.js` | 不注册工具。钩子见接口文档。客户端可用 `lib/messages.js` 的 `splitReply` | OpenClaw ≥ 2026.11.7；`marked` |
| 虚拟平板 | 在电脑上跑一台专用安卓模拟器，助手通过工具看屏幕、点控件；真人用手机接管敏感步骤 | `plugins/phone/` | `plugins/phone/index.js` | 工具 `vivic_phone_task`、`vivic_tablet`；网关方法 `vivic.phone.*`；独占画面 `POST /vivic-phone/private` | OpenClaw ≥ 2026.11.7；macOS 自带沙箱、安卓模拟器和 platform-tools、一份不在本仓库的调试安装包。详见 `plugins/phone/README.md` |
| 语音插件 | 让 OpenClaw 的实时语音使用 Vivic 这一路 | `plugins/voice/` | `plugins/voice/index.js` → `src/provider.js` | 注册实时语音提供方，编号 `vivic`。不注册聊天工具 | OpenClaw（本插件声明 ≥ 2026.9.5，安装向导要求 2026.11.10）；环境变量或配置里的语音密钥 |
| 语音服务 | 全双工：听一句、想一句、说一句。接口外形兼容 MOSS-Live 的 `/v1/realtime` | `services/vivic-live/` | `src/server.ts` | `/v1/realtime`、`/v1/trial/*`、`/healthz`，另有文件和用量接口 | Node ≥ 24。默认识别和合成走火山，对话走 DeepSeek。密钥只来自环境变量（`src/config.ts`） |
| 旧资料迁移 | 预览并搬入旧版 Vivic 的记忆、卡片、对话等 | `plugins/migrate/` | `plugins/migrate/index.js` | 不注册聊天工具。向 OpenClaw 注册迁移来源 `vivicloud`，命令是 `openclaw migrate vivicloud` | OpenClaw ≥ 2026.11.7，以及大屏插件 0.1.2（`plugins/migrate/package.json`） |
| 助手文案模板 | 名字、说话方式、工作规范、用户档案 | `templates/workspace/` | 四个 Markdown | 无 | 安装向导不读取这个目录，见 [customize.md](customize.md) |
| 回答测评 | 离线回放和连本机网关的真实测评 | `evals/` | `evals/replay.mjs`、`evals/run.mjs` | 无 | 真实测评要本机有一套专供测评的 OpenClaw。日常改功能不必跑 |

`plugins/phone/android/` 里是模拟器上用的两个小程序（读应用显示名、读设置页），不是用户手里的手机 App。

## 本地安装

步骤以 [docs/install.md](../install.md) 为准，这里不重复。要点：

- 在仓库根目录运行 `./install.sh`。它会自动装 Node.js 24 和 OpenClaw（要求不低于 `MIN_OPENCLAW_VERSION`，即 2026.11.10，因为 OpenAI 推荐模型 gpt-6.2-astra 从这一版起才有；插件自己声明的最低版本仍是 2026.11.7；npm 全局目录不可写时装到 `~/.vivic/node`），然后打开 11 步的安装向导。已有 Node.js 24 的也可直接 `npm run setup`。中断后重跑会跳过已完成的步骤；`--dry-run` 只打印命令，`--yes` 只跳过装插件前那一次确认。
- 第 4 步选主力模型服务（`MODEL_SERVICES`），登录后把默认主模型换成这家的推荐模型（同一家的旧模型也换，因为它可能只走按量付费的密钥）；主聊天助手（按 OpenClaw 规则，编号不分大小写：`agents.defaults.systemAgent.agentId`，其次旧的 `default: true` 标记，再次唯一的助手，最后 `main`）单独设了模型的，也一起换，保存后读回核对。选 ChatGPT 会员而 OpenAI 下还存着按量密钥时，把这个助手的 OpenAI 账户顺序限定为会员登录（`models auth order set`），已有对话自动记住的密钥也随之不用；对话里用 `/model …@账户` 手动选定的不受影响，向导会提示在那个对话里切回会员或发 `/new`。配置里直接填了 `models.providers.openai.apiKey` 的，向导停下并说明怎么删，不替用户删。还可以再登录别家做备用。第 8 步只在主模型是 OpenAI 且没选「保持现在的设置」时写入一组 OpenAI 默认模型；第 9 步按 OpenAI、Kimi、DeepSeek、xAI 的顺序（`FALLBACK_MODEL_BY_PROVIDER`）补备用，只用 OpenClaw 判定可用的，已有备用列表不改。具体值见 [customize.md](customize.md)。
- 第 11 步出主人配对码；再加手机用 `npm run pair`，得到普通权限码。

自定义 OpenClaw 命令时设环境变量 `OPENCLAW_BIN`。自定义 npm 时设 `NPM_BIN`。状态目录默认是 `openclaw config file` 所在目录，否则是 `~/.openclaw`。

语音服务不在安装向导里。线上已部署一份，见 [PRD.md](PRD.md)「语音服务」。要在本机跑，进入 `services/vivic-live/`，自己装依赖后 `npm start`（默认 `http://127.0.0.1:18790`）。对外必须设置 `LIVE_API_KEYS`。详见该目录的 `README.md` 和 [interfaces.md](interfaces.md)。

## 手机 App 源码

不在这个仓库。在本机 `~/PROJECTS/vivic/lab/openclaw-src` 的 `vivic-android` 分支：它是 OpenClaw 官方仓库的分支，安卓 App 在 `apps/android/`，Vivic 的改动（品牌、界面文字与翻译、用量和模型使用顺序等）都提交在这个分支上。编译要 JDK 21 和安卓 SDK：在 `apps/android` 运行 `./gradlew :app:assembleThirdPartyDebug`。必须编 thirdParty 版，play 版关掉了虚拟平板要用的无障碍控制。本分支提交时加 `--no-verify`，上游的提交前检查是给 OpenClaw 官方用的。手机调用的网关协议见 [手机协议](../phone-protocol.md) 和 [卡片约定](../cards-protocol.md)。

## 测试

根目录 `package.json` 的 `npm test` 依次做这些事：

1. `node scripts/check-licensed-assets.mjs`：扫描插件、大屏源码和发布目录，拦住禁用字体和指定指纹。
2. `npm run test:display`：在 `space-web` 里做类型检查，再在 `apps/web` 里跑测试并构建大屏。
3. `node scripts/check-display-dist.mjs`：构建结果 `space-web/apps/web/dist-display/` 必须和 `plugins/space/space/` 逐文件相同。不一致时按脚本提示，在仓库根目录用 rsync 同步。
4. `node --test test/setup.test.mjs`：安装向导的步骤。
5. `npm test --workspaces --if-present`：五个插件各自的测试。

插件自己的测试命令（各自 `package.json`）：

- `plugins/space`：`npm test`，实际是 `node scripts/selftest.mjs`。
- `plugins/voice`、`plugins/replies`、`plugins/phone`、`plugins/migrate`：`node --test`。
- 语音插件另有手动自测：`node scripts/selftest.mjs <一段 wav>`，要本机能读到 `VIVIC_VOICE_KEY`。说明见 `plugins/voice/README.md`。
- `services/vivic-live`：在该目录 `npm test`、`npm run typecheck`。根目录的 `npm test` 不包含它。
- 只看一份旧资料快照会搬多少：仓库根目录 `node scripts/plan-snapshot.mjs`（只读）。
- 回答整理的离线回放：`node evals/replay.mjs`。连真实网关的测评：`node evals/run.mjs`。后者要本机测评环境和账号，见 `plugins/replies/README.md`。

大屏单独调试：在 `space-web/apps/web` 运行 `pnpm dev`，页面从 `display.html` 打开。配对和事件默认转到 `http://127.0.0.1:18789/space/api/`。网关不在这个地址时，先设 `SPACE_PLUGIN_ORIGIN`。见 `space-web/README.md`。

## 改哪里

- 回答怎么分段、什么时候出卡片：`plugins/replies/lib/hooks.js`、`plugins/replies/lib/messages.js`，规则说明在 `docs/cards-protocol.md` 第一节。
- 大屏卡片字段和刷新：`plugins/space/lib/tools.js`、`lib/cards.js`、`lib/blocks.js`、`lib/refresh.js`。
- 大屏页面长什么样：`space-web/apps/web/src/`，改完要重新构建并同步到 `plugins/space/space/`，否则根目录测试会失败。
- 大屏和网关之间的路径：`plugins/space/lib/server.js`。
- 虚拟平板的步骤和安全停看：`plugins/phone/index.js`、`lib/mobile.js`、`lib/gateway.js`、`lib/screen.js`。客户端契约以 `docs/phone-protocol.md` 为准。
- 语音怎么连上服务：`plugins/voice/src/provider.js`、`src/bridge.js`。
- 语音服务的听、想、说：`services/vivic-live/src/server.ts`、`src/session.ts`、`src/config.ts`。
- 旧资料搬到哪：`plugins/migrate/README.md`，实现在 `plugins/migrate/lib/`。
