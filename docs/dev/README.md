# Vivic 开发者指南

Vivic 是挂在 OpenClaw 上的一套插件和网页：人在手机上跟助手说话、看卡片，电视或大屏浏览器上看首页，电脑上跑网关，助手还能在一台专用的虚拟安卓平板里替用户点应用。模型用用户自己订阅或配好的服务（安装向导第 4 步的菜单：ChatGPT 会员、Kimi 会员、DeepSeek、Grok 会员，或「其他」打开 OpenClaw 完整列表），语音走单独的 Vivic Live。OpenClaw 本体不在这个仓库里，这里的代码都不改它的核心。

读者按下面顺序看就行：这份指南 → [产品现状](PRD.md) → [接口](interfaces.md) → [换皮和配置](customize.md) → [本地推理与断网部署](local-inference.md)。已有协议不要在这里重写：[安装](../install.md)、[手机协议](../phone-protocol.md)、[卡片约定](../cards-protocol.md)。

## 开发环境

要 Node.js 24：

```sh
npm ci
(cd space-web && pnpm install)        # 大屏网页单独用 pnpm 12.11.2
git config core.hooksPath .githooks   # 提交前自动跑 npm test
npm run setup                          # 安装向导，--dry-run 只打印命令
npm run pair                           # 再加一台手机
npm test                               # 全部检查，见下文「测试」
```

## 模块

每个模块目录都有自己的 README，开头的「一览」固定写六件事：做什么、入口、对外接口、本地跑和测、常改的地方、依赖与版本。

| 模块 | 目录 | 一句话 |
| --- | --- | --- |
| 安装向导 | [scripts/](../../scripts/README.md) | 一条命令装好 OpenClaw、7 个插件、模型登录和手机配对 |
| 大屏插件 vivic-space | [plugins/space/](../../plugins/space/README.md) | 存卡片、定时刷新、大屏配对和字幕，给大屏网页和手机提供接口 |
| 大屏网页 | [space-web/](../../space-web/README.md) | 电视和浏览器上显示的首页，构建后放进大屏插件 |
| 回答整理 vivic-replies | [plugins/replies/](../../plugins/replies/README.md) | 让主助手的回答短而准，必要时收成卡片 |
| 虚拟平板 vivic-phone | [plugins/phone/](../../plugins/phone/README.md) | 在电脑上开一台安卓平板，助手看屏幕、点控件，敏感步骤交给真人 |
| 家庭消息 vivic-home | [plugins/home/](../../plugins/home/README.md) | 手机收件箱与电视遥控、输入焦点、用户切换、定向摘要与问答、家庭设备配对和撤销 |
| 语音插件 vivic-voice | [plugins/voice/](../../plugins/voice/README.md) | 把 OpenClaw 的实时语音接到 Vivic Live |
| 语音服务 Vivic Live | [services/vivic-live/](../../services/vivic-live/README.md) | 全双工语音：边听边想边说，部署在服务器上 |
| 旧资料迁移 vivic-migrate | [plugins/migrate/](../../plugins/migrate/README.md) | 把旧版 Vivic 的记忆、卡片、对话搬进 OpenClaw |
| 助手文案模板 | [templates/workspace/](../../templates/workspace/README.md) | 助手的名字、说话方式、工作规范、用户档案 |
| 回答测评 | [evals/](../../evals/README.md) | 离线回放和连真实网关的回答质量测评 |
| 手机 App | 私有仓库 `vivic-android` | OpenClaw 安卓 App 的 Vivic 分支，见下文「手机 App 源码」 |

```
手机 App ──扫码配对──▶ 电脑上的 OpenClaw 网关（至少 2026.11.10）
                          ├── vivic-replies   回答整理
                          ├── vivic-space     卡片和大屏接口 ──▶ /space/ 大屏网页
                          ├── vivic-phone     虚拟安卓平板
                          ├── vivic-voice     实时语音 ──▶ Vivic Live（服务器）
                          └── vivic-migrate   旧资料迁移
```

## 本地安装

步骤以 [docs/install.md](../install.md) 为准，这里不重复。要点：

- 用户用一行命令 `curl -fsSL https://vivic.edsionc.top/install | bash` 安装：它运行 `scripts/bootstrap.sh`，把 main 分支的代码包下载到 `~/Vivic`（整目录替换，所以重跑就是更新），再运行里面的 `./install.sh`。服务器上那份要和仓库里的 `scripts/bootstrap.sh` 保持一致。
- 在仓库根目录运行 `./install.sh`。它会自动装 Node.js 24 和 OpenClaw（要求不低于 `MIN_OPENCLAW_VERSION`，即 2026.11.10，因为 OpenAI 推荐模型 gpt-6.2-astra 从这一版起才有；插件自己声明的最低版本仍是 2026.11.7；npm 全局目录不可写时装到 `~/.vivic/node`），然后打开 11 步的安装向导。已有 Node.js 24 的也可直接 `npm run setup`。中断后重跑会跳过已完成的步骤；`--dry-run` 只打印命令，`--yes` 跳过插件安装确认和试用结束后的语音密钥提问。
- 第 4 步选主力模型服务（`MODEL_SERVICES`），登录后把默认主模型换成这家的推荐模型（同一家的旧模型也换，因为它可能只走按量付费的密钥）；主聊天助手（按 OpenClaw 规则，编号不分大小写：`agents.defaults.systemAgent.agentId`，其次旧的 `default: true` 标记，再次唯一的助手，最后 `main`）单独设了模型的，也一起换，保存后读回核对。选 ChatGPT 会员（或 Grok 会员）而 OpenAI（或 xAI）下还存着按量密钥时，把这个助手在这家的账户顺序限定为会员登录（`models auth order set`），已有对话自动记住的密钥也随之不用；对话里用 `/model …@账户` 手动选定的不受影响，向导会提示在那个对话里发 `/model <会员模型>@<会员账户> -s` 切回会员（`/new` 不清这个选定）。配置里直接填了这家按量密钥的（`models.providers` 下名字不分大小写等于 `openai` 的 `apiKey`；Grok 是整个 `xai` 项，因为登录会重写它的地址、请求头和密钥，另外还查 `plugins.entries.xai.config.webSearch.apiKey`，搜索和代码执行工具会用它），向导在登录之前就停下，原来的主模型不动，并按配置里的实际写法说明怎么删，不替用户删。还可以再登录别家做备用；备用那家配置里直接填着按量密钥的就跳过（登录会改掉它）。菜单里预设的几家用 `onboard --auth-choice … --skip-ui`，不进 OpenClaw 的“已有 AI”检测，登录完也不打开它的聊天界面；「其他」用 `onboard --classic --skip-ui`（新版向导检测 Codex 出错时会一直停着）。
- 第 6 步把四份中文模板写入主助手工作区缺失或仍为 OpenClaw 原版的同名文件。主助手配置和身份文件都没有用户起的名字时，默认叫 Vivic。目录由 OpenClaw 原生函数解析。实时语音全新配置或已选 Vivic 时才逐项补默认值。引导前按 OpenClaw 的实时提供方选择函数检查自动路由，同时保留 Talk 的朗读提供方、语音模型、转写配置和已有模式。向导识别 `agents.entries` 和旧版 `agents.list` 两种名单。若 OpenClaw 在读取配置时已拒绝旧格式，需先按它的提示迁移名单。
- 第 8 步只在主模型是 OpenAI 且没选「保持现在的设置」时写入一组 OpenAI 默认模型。第 9 步按 OpenAI、Kimi、DeepSeek、xAI 的顺序补可用备用。向导按主助手的实际凭据来源、账户类型、配置与账户轮换顺序核对会员路由，同时核对 OpenAI 模型实际允许的接口以及指定账户。单独存在的终端密钥不会使锁定的会员聊天模型变成按量模型。发现按量或无法确认的路由时询问一次。回车会过滤聊天备用，并处理默认和主助手的子助手、辅助及媒体模型。辅助主模型改用已核实的会员主聊天模型。媒体优先提升同用途已有的会员备用，没有则清空。会自行选择付费服务的图片、PDF 或生成工具在主助手失去最后一个显式模型时停用。决策模型按决策接口核对，无法使用会员时写入空字符串停用。全局 `tools.media.models` 同时影响图片、音频和视频；删除可能按量的条目后，按附件类型核对自动发现，必要时写入对应的 `enabled: false`。转写单独检查条目绑定的账户和网关可用的平台密钥。保存后逐项核对模型、附件、工具和账户路由，有不符即中止。输入 `n` 保留已有列表，按原规则补入候选。具体值见 [customize.md](customize.md)。
- 第 4 步借 OpenClaw 原版设置登录时跳过它的聊天频道、搜索和技能设置（不跳钩子，保留默认的会话记忆），登录完直接回到向导。
- 第 10 步电脑上还没有网关服务、网关也没在终端里运行，且网关密码、令牌和代理没有只放在当前终端里时，向导自己运行 `openclaw gateway install` 装好并启动；装不上才请用户在终端运行 `openclaw gateway run`。
- 第 11 步出主人配对码；再加手机用 `npm run pair`，得到普通权限码。

自定义 OpenClaw 命令时设环境变量 `OPENCLAW_BIN`。自定义 npm 时设 `NPM_BIN`。状态目录默认是 `openclaw config file` 所在目录，否则是 `~/.openclaw`。

安装向导配置本机的实时语音插件。Vivic Live 服务单独部署。线上已部署一份，见 [PRD.md](PRD.md)「语音服务」。要在本机跑，进入 `services/vivic-live/`，自己装依赖后 `npm start`（默认 `http://127.0.0.1:18790`）。对外必须设置 `LIVE_API_KEYS`。详见该目录的 `README.md` 和 [interfaces.md](interfaces.md)。

## 手机 App 源码

安卓 App 是 OpenClaw 官方仓库的一个分支（`vivic-android`），单独放在私有仓库 `vivic-android`，App 在 `apps/android/`。Vivic 的改动（品牌、界面文字与翻译、用量和模型使用顺序等）都提交在这个分支上。

```sh
cd apps/android
./gradlew :app:assembleThirdPartyDebug   # 要 JDK 21 和安卓 SDK
```

必须编 thirdParty 版，play 版关掉了虚拟平板要用的无障碍控制。在这个分支提交时加 `--no-verify`，上游的提交前检查是给 OpenClaw 官方用的。正式签名密钥不在任何仓库里。手机和网关之间的约定见 [手机协议](../phone-protocol.md) 和 [卡片约定](../cards-protocol.md)。

## 测试

根目录 `npm test`（提交前钩子也跑它）依次做：

1. `scripts/check-licensed-assets.mjs`：拦住禁用字体和指定指纹的素材。
2. `npm run test:display`：大屏网页类型检查、测试、构建。
3. `scripts/check-display-dist.mjs`：构建结果必须和 `plugins/space/space/` 逐文件相同。
4. `test/setup.test.mjs`：安装向导。
5. 工作区内各插件的测试。

语音服务不在根目录测试里，进 `services/vivic-live/` 单独跑 `npm test` 和 `npm run typecheck`。

插件自己的测试命令（各自 `package.json`）：

- `plugins/space`：`npm test`，实际是 `node scripts/selftest.mjs`。
- `plugins/voice`、`plugins/replies`、`plugins/phone`、`plugins/home`、`plugins/migrate`：`node --test`。
- 语音插件另有手动自测：`node scripts/selftest.mjs <一段 wav>`，要本机能读到 `VIVIC_VOICE_KEY`。说明见 `plugins/voice/README.md`。
- `services/vivic-live`：在该目录 `npm test`、`npm run typecheck`。根目录的 `npm test` 不包含它。
- 只看一份旧资料快照会搬多少：仓库根目录 `node scripts/plan-snapshot.mjs`（只读）。
- 回答整理的离线回放：`node evals/replay.mjs`。连真实网关的测评：`node evals/run.mjs`。后者要本机测评环境和账号，见 `plugins/replies/README.md`。

大屏单独调试：在 `space-web/apps/web` 运行 `pnpm dev`，页面从 `display.html` 打开。配对和事件默认转到 `http://127.0.0.1:18789/space/api/`。网关不在这个地址时，先设 `SPACE_PLUGIN_ORIGIN`。见 `space-web/README.md`。

## 开发约定

- 分支开发，合并进 `main` 前要过代码审查；已定的产品决定和不审的目录写在 [审查已定.md](../../审查已定.md)。
- 密钥只放在环境变量或本机 `~/.vivic/secrets`，不进仓库。
- 插件最低支持 OpenClaw 2026.11.7，安装向导要求 2026.11.10（OpenAI 推荐模型从这一版起才有）。
