# 旧版 Vivic 资料迁移

插件编号为 `vivic-migrate`，迁移来源名为 `vivicloud`。OpenClaw 2026.11.7 通过插件提供的计划显示数量并确认写入。运行命令时，OpenClaw 网关需已退出，以便命令独占本机状态。大屏数据使用同版 Vivic Space 插件的存储接口。

```sh
openclaw migrate vivicloud --dry-run
openclaw migrate vivicloud
```

默认读取 `~/.vivicloud`。可用 `--from <目录>` 选择旧资料，用 `--agent <编号>` 选择目标助手。交互模式会单独询问是否导入模型密钥。无人值守导入全部资料的命令为 `openclaw migrate apply vivicloud --include-secrets --yes`。终端的确认按钮和栏目标题由 OpenClaw 提供。

## 资料去向

下表中的工作区属于选定的助手。状态目录由当前 OpenClaw 配置决定。

| 旧资料 | 迁入位置与核对方式 |
| --- | --- |
| 旧目录整包 | 状态目录的 `backups/vivicloud-<时间>-<后缀>/`。每个 SQLite 数据库通过在线备份合并已提交的日志。其余文件和符号链接按原目录结构保留。 |
| 记忆 | 永久记忆进入工作区 `memory/imports/vivicloud/*.md`。OpenClaw 文件记忆不能自动失效，尚未到期的限时记忆只留在整包备份中，保留原失效时间。已过期记忆另存于状态目录 `vivic-migrate/archive/expired-memories/`。两类限时记忆均在检索范围外。 |
| 提醒和定时任务 | 非项目提醒进入主会话，非项目任务使用独立会话。旧任务没有新系统可识别的收件人，迁入后关闭自动投递。项目提醒和任务仅备份。预览列出过期、停用及缺少有效时区的项目。可在自动化列表核对执行时间、旧时区和紧急标记。一次性任务保留原绝对时间。旧任务若需使用已保存的模型凭据，OpenClaw 可能要求在自动化设置中选择账户。 |
| 卡片、卡片设置和面板 | `vivic-space` 的 `cards` 存储保留非项目卡片的旧编号、面板顺序和任务结果卡的设置。项目卡片、面板和任务结果卡连同设置仅备份，大屏无法保留项目访问范围。旧版面板刷新计划也只备份。待办卡显示勾选项和说明。超范围的倒计时显示原截止日文字。无法转换的原文和日期保存在卡片的 `vivicloud.unmapped` 中。 |
| 网站经验和专长 | 工作区 `skills/vivic-learned-*/SKILL.md`。同一旧编号的经验和专长合成一个技能，保留网站、适用条件、步骤和工具。可用 `openclaw skills list` 核对。 |
| 配置和模型密钥 | 对话及后台模型分别对应助手的 `model` 和 `utilityModel`，用户时区写入 `agents.defaults.userTimezone`。兼容接口先迁入服务设置，选择迁移密钥且凭据成功写入后才切换模型。跳过密钥会保留当前模型。Codex 订阅保留 Codex 运行方式，旧版未指定型号时选用该版 OpenClaw 的默认型号。Grok 命令行订阅、旧登录状态以及其他没有对应项的设置会列在「未迁移」中。 |
| 密码库 | 状态目录 `vivic-migrate/vivic-vault/` 下的 `vault_entries.json` 和 `vault.key`，均为仅当前用户可读写的文件。可逐行核对密文字段和密钥文件字节。从未用过的密码库会跳过。已有密码条目或已初始化时缺少密钥，报告会标记这一项失败，其余项继续写入。 |
| 对话和消息 | 工作区 `memory/vivic-archive/YYYY-MM-DD.md` 按旧时区分日，缺少时区时按世界协调时分日。非项目对话的摘要和消息可供检索。项目对话（含回收站项目）及归属不明的消息仅备份。 |
| 会议、用量和附件 | 工作区 `vivic-archive/{meetings,model_usage,attachments}.json` 保留迁入的表行。附件文件和缩略图位于工作区 `attachments/`。属于未迁对话的会议、项目附件和未迁消息的附件仅备份。 |
| 旧设备和运行记录 | 仅保留在整包备份中，计划列出数量。需要重新扫码配对手机。 |

确认后先完成整包备份，再从备份写入各项资料。可在本次 OpenClaw 迁移报告目录的 `summary.md` 和 `report.json` 核对结果。插件将成功记录写入状态目录 `vivic-migrate/receipts/`。再次导入时，提醒和定时任务会核对目标库中的配置。同编号配置不同会在预览中报冲突，用 `--overwrite` 确认后更新。若目标任务在确认后又被编辑，需要重新预览。其他已完成且源资料相同的项目会跳过。资料在预览与备份之间发生变化时，相关项目会要求重新预览。

默认的 SQLite 状态库支持预览并确认任务冲突。使用 PostgreSQL 状态库时，当前插件无法只读核对已有任务，提醒和定时任务仅备份，预览会列明原因。

## 离线验收

在仓库根运行 `npm test`。测试自行生成旧库，通过本地 OpenClaw 的迁移注册入口、定时任务库、凭据库、记忆文件扫描和 Space 卡片接口核对结果。

只看真实快照的计划，可从仓库根运行 `node scripts/plan-snapshot.mjs`。默认快照为 `~/.agent-runs/vivic/vivicloud-snapshot/`，也可在脚本名后传入其他目录。此脚本只读源目录，打印各类数量、未迁移项目和缺钥等问题。
