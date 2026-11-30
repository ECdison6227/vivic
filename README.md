# Vivic

Vivic 是装在 OpenClaw 上的一套插件、网页和语音服务：人在手机上跟助手说话、看卡片，电视或大屏浏览器上看首页，电脑上跑 OpenClaw 网关，助手还能在一台专用的虚拟安卓平板里替用户点应用。模型用用户自己订阅或配好的服务，语音走单独部署的 Vivic Live。

这个仓库不改 OpenClaw 核心：宿主做不到的，用插件自己的工具、OpenClaw 原有的钩子或安卓端约定解决。

## 快速开始

用户安装（macOS，会自动装 Node.js 24 和 OpenClaw，然后打开 11 步安装向导）：

```sh
./install.sh
```

已有 Node.js 24 的开发者：

```sh
npm ci
(cd space-web && pnpm install)        # 大屏网页单独用 pnpm 12.11.2
git config core.hooksPath .githooks   # 提交前自动跑 npm test
npm run setup                          # 安装向导，--dry-run 只打印命令
npm run pair                           # 再加一台手机
npm test                               # 全部检查，见下文「测试」
```

详细步骤见 [docs/install.md](docs/install.md)。

## 模块

每个模块目录都有自己的 README，开头的「一览」固定写六件事：做什么、入口、对外接口、本地跑和测、常改的地方、依赖与版本。

| 模块 | 目录 | 一句话 |
| --- | --- | --- |
| 安装向导 | [scripts/](scripts/README.md) | 一条命令装好 OpenClaw、5 个插件、模型登录和手机配对 |
| 大屏插件 vivic-space | [plugins/space/](plugins/space/README.md) | 存卡片、定时刷新、大屏配对和字幕，给大屏网页和手机提供接口 |
| 大屏网页 | [space-web/](space-web/README.md) | 电视和浏览器上显示的首页，构建后放进大屏插件 |
| 回答整理 vivic-replies | [plugins/replies/](plugins/replies/README.md) | 让主助手的回答短而准，必要时收成卡片 |
| 虚拟平板 vivic-phone | [plugins/phone/](plugins/phone/README.md) | 在电脑上开一台安卓平板，助手看屏幕、点控件，敏感步骤交给真人 |
| 语音插件 vivic-voice | [plugins/voice/](plugins/voice/README.md) | 把 OpenClaw 的实时语音接到 Vivic Live |
| 语音服务 Vivic Live | [services/vivic-live/](services/vivic-live/README.md) | 全双工语音：边听边想边说，部署在服务器上 |
| 旧资料迁移 vivic-migrate | [plugins/migrate/](plugins/migrate/README.md) | 把旧版 Vivic 的记忆、卡片、对话搬进 OpenClaw |
| 助手文案模板 | [templates/workspace/](templates/workspace/README.md) | 助手的名字、说话方式、工作规范、用户档案 |
| 回答测评 | [evals/](evals/README.md) | 离线回放和连真实网关的回答质量测评 |
| 手机 App | 私有仓库 `vivic-android` | OpenClaw 安卓 App 的 Vivic 分支，见下文 |

```
手机 App ──扫码配对──▶ 电脑上的 OpenClaw 网关（至少 2026.11.10）
                          ├── vivic-replies   回答整理
                          ├── vivic-space     卡片和大屏接口 ──▶ /space/ 大屏网页
                          ├── vivic-phone     虚拟安卓平板
                          ├── vivic-voice     实时语音 ──▶ Vivic Live（服务器）
                          └── vivic-migrate   旧资料迁移
```

## 手机 App

安卓 App 是 OpenClaw 官方仓库的一个分支（`vivic-android`），单独放在私有仓库 `vivic-android`，App 在 `apps/android/`。Vivic 的改动（品牌、界面文字与翻译、用量和模型使用顺序等）都提交在这个分支上。

```sh
cd apps/android
./gradlew :app:assembleThirdPartyDebug   # 要 JDK 21 和安卓 SDK
```

必须编 thirdParty 版，play 版关掉了虚拟平板要用的无障碍控制。在这个分支提交时加 `--no-verify`，上游的提交前检查是给 OpenClaw 官方用的。正式签名密钥不在任何仓库里。手机和网关之间的约定见 [手机协议](docs/phone-protocol.md) 和 [卡片约定](docs/cards-protocol.md)。

## 测试

根目录 `npm test`（提交前钩子也跑它）依次做：

1. `scripts/check-licensed-assets.mjs`：拦住禁用字体和指定指纹的素材。
2. `npm run test:display`：大屏网页类型检查、测试、构建。
3. `scripts/check-display-dist.mjs`：构建结果必须和 `plugins/space/space/` 逐文件相同。
4. `test/setup.test.mjs`：安装向导。
5. 五个插件各自的测试。

语音服务不在根目录测试里，进 `services/vivic-live/` 单独跑 `npm test` 和 `npm run typecheck`。

## 开发约定

- 分支开发，合并进 `main` 前要过代码审查；已定的产品决定和不审的目录写在 [审查已定.md](审查已定.md)。
- 密钥只放在环境变量或本机 `~/.vivic/secrets`，不进仓库。
- 插件最低支持 OpenClaw 2026.11.7，安装向导要求 2026.11.10（OpenAI 推荐模型从这一版起才有）。

## 更多文档

- [二次开发指南](docs/dev/README.md)：安装向导每一步做什么、全局约定
- [产品现状](docs/dev/PRD.md)：功能、用户路径、线上部署
- [接口](docs/dev/interfaces.md)：工具、网关方法、HTTP、钩子
- [换皮和配置](docs/dev/customize.md)：改名字、默认模型、地址
- [安装](docs/install.md)、[手机协议](docs/phone-protocol.md)、[卡片约定](docs/cards-protocol.md)
