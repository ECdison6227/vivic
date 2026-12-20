# 安装向导和仓库脚本

## 一览

- **做什么**：`bootstrap.sh` 是一行命令安装（`curl -fsSL https://vivic.example.com/install | bash`）在服务器上的那份脚本的源文件：下载 main 的代码包到 `~/Vivic` 并运行其中的 `install.sh`。`install.sh` 在全新的 Mac 上装好 Node.js 24 和 OpenClaw，再打开 10 步安装向导；向导装插件、引导登录模型、写默认设置、重启网关、出手机配对码。另保留独立的大屏发布和素材检查脚本。
- **入口**：`bootstrap.sh` → `../install.sh` → `npm run setup`（`setup.mjs`）→ `lib/setup-steps.mjs` 里的 10 个 `step*` 函数；`npm run pair`（`pair.mjs`）。
- **对外接口**：没有 HTTP。只调用本机 `openclaw` 命令（路径可用环境变量 `OPENCLAW_BIN` 改）和 npm（`NPM_BIN`）。
- **本地跑和测**：`npm run setup -- --dry-run` 只打印命令；`node --test test/setup.test.mjs` 跑向导测试（假的 `openclaw`，不碰本机设置）。要在真环境试，先建一个干净的家目录：`HOME=/tmp/某目录 ./install.sh`。注意这样只隔开了设置文件，后台服务名和端口 18789 仍和本机正式网关相同；本机已经在跑 Vivic 时，用另一个系统账户试装。
- **常改的地方**：见下文「常改的地方」。
- **依赖与版本**：Node.js ≥ 24.16.0（`MIN_NODE_VERSION`）；OpenClaw ≥ 2026.11.10（`MIN_OPENCLAW_VERSION`，向导会自动升级）；根目录依赖 `qrcode`。

## 10 步

| 步 | 函数 | 做什么 |
| --- | --- | --- |
| 1 | `stepInstallDeps` | 在仓库根目录装依赖 |
| 2 | `stepCheckVersion` | 检查 OpenClaw 版本，低于最低版本时升级 |
| 3 | `stepInstallPlugins` | 链接安装 `PLUGIN_DIRS` 里的 6 个插件，装前确认一次（`--yes` 跳过） |
| 4 | `stepRunOnboard` | 选主力模型服务（`MODEL_SERVICES`）并登录，把主模型换成这家推荐的；可再登录别家做备用 |
| 5 | `stepApplyDefaults` | 写默认配置，补齐主助手的中文工作区、默认名字 Vivic，保留已有语音路由并补齐全新 Talk 设置 |
| 6 | `stepConfigureTimezone` | 核对用户时区，第 5 步默认填 Asia/Shanghai |
| 7 | `stepConfigureModels` | 主模型是 OpenAI 时写一组 OpenAI 默认模型（`DEFAULT_OPENAI_MODELS`） |
| 8 | `stepConfigureFallbacks` | 按 `FALLBACK_MODEL_BY_PROVIDER` 的顺序补可用备用模型。按具体接口、主助手账户与轮换顺序核对会员路由，统一处理备用、辅助、决策、媒体模型和全局附件处理，保存后读回核对 |
| 9 | `stepRestartGateway` | 重启网关并等它起来 |
| 10 | `stepShowOwnerQr` | 检查主人手机配对，未配对时出码 |

每一步都能重跑：已完成的会跳过。出错时抛 `SetupStepError`，带上失败的命令、原始输出和给用户看的下一步提示。第 4 步的细节（主助手怎么认、ChatGPT 会员和按量密钥怎么处理）见 [二次开发指南](../docs/dev/README.md#本地安装)。

## 其他脚本

| 脚本 | 用途 |
| --- | --- |
| `bootstrap.sh` | 一行命令安装：下载代码包到 `~/Vivic`（整目录替换，重跑即更新）再运行 `install.sh`；代码包来自你的服务器 |
| `publish-install.sh` | 合并进 main 后运行：把 main 打成代码包、连同 `bootstrap.sh` 一起传到服务器（`/download/vivic.tar.gz` 和 `/install`） |
| `sync-live-plugins.sh` | 原子同步六个插件到 `${VIVIC_LIVE_DIR:-$HOME/Vivic}/plugins/`。六个目录有未提交改动时默认拒绝，显式传入 `--allow-dirty` 可同步工作区版本。`.vivic-release-manifest.json` 记录提交 SHA、实际 `dirty` 状态、时间和插件列表。`--dry-run` 仅预览，可与 `--allow-dirty` 合用。 |
| `pair.mjs` | 给尚未配对的主人手机生成配对码 |
| `check-licensed-assets.mjs` | 扫插件、大屏源码和发布目录，拦住禁用字体和指定指纹的素材 |
| `check-display-dist.mjs` | 大屏构建结果必须和 `plugins/space/space/` 逐文件一致，不一致时打印同步命令 |

## 常改的地方

- 菜单里的模型服务、推荐模型、登录方式：`lib/setup-steps.mjs` 的 `MODEL_SERVICES`。
- 备用模型顺序：`FALLBACK_MODEL_BY_PROVIDER`。
- 要装的插件：`PLUGIN_DIRS` 和 `PLUGIN_CAPABILITIES`（后者是装前给用户看的说明）。
- 默认设置：`DEFAULT_CONFIG_ENTRIES`、`DEFAULT_OPENAI_MODELS`。
- 最低版本：`MIN_OPENCLAW_VERSION`、`MIN_NODE_VERSION`，改了要同步 `install.sh` 和 `docs/install.md`。

改了步骤的行为，同时改 `test/setup.test.mjs` 和 [换皮和配置](../docs/dev/customize.md) 里的表。
