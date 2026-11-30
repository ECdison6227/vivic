# Vivic 二次开发总览

Vivic 是挂在 OpenClaw 上的一套插件和网页：人在手机上跟助手说话、看卡片，电视或大屏浏览器上看首页，电脑上跑网关，助手还能在一台专用的虚拟安卓平板里替用户点应用。模型用用户自己订阅或配好的服务（安装向导第 4 步的菜单：ChatGPT 会员、Kimi 会员、DeepSeek，或「其他」打开 OpenClaw 完整列表），语音走单独的 Vivic Live。OpenClaw 本体不在这个仓库里，这里的代码都不改它的核心。

读者按下面顺序看就行：这份总览 → [产品现状](PRD.md) → [接口](interfaces.md) → [换皮和配置](customize.md)。已有协议不要在这里重写：[安装](../install.md)、[手机协议](../phone-protocol.md)、[卡片约定](../cards-protocol.md)。

## 模块

模块清单、结构图和每个模块的入口、接口、常改的地方，见仓库根目录的 [README](../../README.md) 和各模块 README 开头的「一览」。这里只写跨模块的安装细节和测试。

## 本地安装

步骤以 [docs/install.md](../install.md) 为准，这里不重复。要点：

- 在仓库根目录运行 `./install.sh`。它会自动装 Node.js 24 和 OpenClaw（要求不低于 `MIN_OPENCLAW_VERSION`，即 2026.11.10，因为 OpenAI 推荐模型 gpt-6.2-astra 从这一版起才有；插件自己声明的最低版本仍是 2026.11.7；npm 全局目录不可写时装到 `~/.vivic/node`），然后打开 11 步的安装向导。已有 Node.js 24 的也可直接 `npm run setup`。中断后重跑会跳过已完成的步骤；`--dry-run` 只打印命令，`--yes` 只跳过装插件前那一次确认。
- 第 4 步选主力模型服务（`MODEL_SERVICES`），登录后把默认主模型换成这家的推荐模型（同一家的旧模型也换，因为它可能只走按量付费的密钥）；主聊天助手（按 OpenClaw 规则，编号不分大小写：`agents.defaults.systemAgent.agentId`，其次旧的 `default: true` 标记，再次唯一的助手，最后 `main`）单独设了模型的，也一起换，保存后读回核对。选 ChatGPT 会员而 OpenAI 下还存着按量密钥时，把这个助手的 OpenAI 账户顺序限定为会员登录（`models auth order set`），已有对话自动记住的密钥也随之不用；对话里用 `/model …@账户` 手动选定的不受影响，向导会提示在那个对话里发 `/model <会员模型>@<会员账户> -s` 切回会员（`/new` 不清这个选定）。配置里直接填了 OpenAI 按量密钥的（`models.providers` 下名字不分大小写等于 `openai` 的 `apiKey`），向导在登录之前就停下，原来的主模型不动，并按配置里的实际写法说明怎么删，不替用户删。还可以再登录别家做备用。第 8 步只在主模型是 OpenAI 且没选「保持现在的设置」时写入一组 OpenAI 默认模型；第 9 步按 OpenAI、Kimi、DeepSeek、xAI 的顺序（`FALLBACK_MODEL_BY_PROVIDER`）补备用，只用 OpenClaw 判定可用的，已有备用列表不改。具体值见 [customize.md](customize.md)。
- 第 11 步出主人配对码；再加手机用 `npm run pair`，得到普通权限码。

自定义 OpenClaw 命令时设环境变量 `OPENCLAW_BIN`。自定义 npm 时设 `NPM_BIN`。状态目录默认是 `openclaw config file` 所在目录，否则是 `~/.openclaw`。

语音服务不在安装向导里。线上已部署一份，见 [PRD.md](PRD.md)「语音服务」。要在本机跑，进入 `services/vivic-live/`，自己装依赖后 `npm start`（默认 `http://127.0.0.1:18790`）。对外必须设置 `LIVE_API_KEYS`。详见该目录的 `README.md` 和 [interfaces.md](interfaces.md)。

## 手机 App 源码

在私有仓库 `vivic-android` 的 `vivic-android` 分支，编译和提交约定见根目录 [README](../../README.md)「手机 App」。

## 测试

根目录 `npm test` 做哪几步见根目录 [README](../../README.md)「测试」。

插件自己的测试命令（各自 `package.json`）：

- `plugins/space`：`npm test`，实际是 `node scripts/selftest.mjs`。
- `plugins/voice`、`plugins/replies`、`plugins/phone`、`plugins/migrate`：`node --test`。
- 语音插件另有手动自测：`node scripts/selftest.mjs <一段 wav>`，要本机能读到 `VIVIC_VOICE_KEY`。说明见 `plugins/voice/README.md`。
- `services/vivic-live`：在该目录 `npm test`、`npm run typecheck`。根目录的 `npm test` 不包含它。
- 只看一份旧资料快照会搬多少：仓库根目录 `node scripts/plan-snapshot.mjs`（只读）。
- 回答整理的离线回放：`node evals/replay.mjs`。连真实网关的测评：`node evals/run.mjs`。后者要本机测评环境和账号，见 `plugins/replies/README.md`。

大屏单独调试：在 `space-web/apps/web` 运行 `pnpm dev`，页面从 `display.html` 打开。配对和事件默认转到 `http://127.0.0.1:18789/space/api/`。网关不在这个地址时，先设 `SPACE_PLUGIN_ORIGIN`。见 `space-web/README.md`。
