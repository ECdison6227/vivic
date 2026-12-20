# Vivic Space

## 一览

- **做什么**：存助手写的卡片（计划、清单、行程等），按来源定时刷新；给电视、浏览器大屏配对；把字幕推到大屏；把大屏网页发布在网关的 `/space/`。
- **入口**：`index.js` 注册工具、网关方法和 HTTP 路由；工具在 `lib/tools.js`，HTTP 在 `lib/server.js`，网关方法在 `lib/gateway.js`。
- **对外接口**：工具 `vivic_card`、`vivic_panel_refresh`、`vivic_space_pair`、`vivic_space_say`；网关方法 `vivic.space.cards.*`；HTTP 前缀 `/space`（网页）和 `/space/api/`（配对、状态、事件流）。字段见 [接口](../../docs/dev/interfaces.md) 和 [卡片约定](../../docs/cards-protocol.md)。
- **本地跑和测**：`npm test`（即 `node scripts/selftest.mjs`）；装到本机网关见下文「安装和配对」。
- **常改的地方**：卡片字段 `lib/cards.js`、`lib/blocks.js`；刷新 `lib/refresh.js`；配对 `lib/pairing.js`；存储 `lib/storage.js`。大屏长什么样不在这里，在 [space-web](../../space-web/README.md)，构建后同步到本目录的 `space/`（不要手改 `space/`）。
- **依赖与版本**：OpenClaw ≥ 2026.11.7；运行依赖 `marked`、`entities`、`htmlparser2`（版本锁在 `package.json`）。

## 安装和配对

在仓库的 `plugins/space` 目录依次运行以下命令，先按锁文件安装运行依赖，再用 OpenClaw 2026.11.7 链接插件。

```sh
npm ci --omit=dev
openclaw plugins install --link "$PWD"
```

网关启动时会检查面板解析依赖。若日志提示缺少依赖，在同一目录重新运行 `npm ci --omit=dev` 并重启网关。依赖缺失期间，大屏和卡片读写仍可用，需要解析来源的刷新会返回 `failed`。

在大屏浏览器打开 **`https://<电脑>:<Gateway端口>/space/`**（网关开启 `gateway.tls` 时；未开启时用 `http://`）。自签证书首次访问需在浏览器确认继续。从局域网访问时，填写大屏能访问的电脑地址和 Gateway 监听端口。在所有者的 OpenClaw 对话中给出屏上的六位配对码，让它调用 `vivic_space_pair` 批准。更换地址或端口后，新地址下的浏览器可能需要重新配对。

聊天中的 `vivic_card` 只向宿主确认的所有者私聊开放。群聊、频道和身份或会话类型不明的请求无法通过这项工具写卡。

插件使用 Gateway 的监听设置。升级旧配置时，删除 `plugins.entries.vivic-space.config` 里的 `host` 和 `port`，保留 `enabled: true`。

**辅助模型授权。** 如果面板使用了助手或 `agents.defaults` 中配置的 `utilityModel`，在网关的 `plugins.entries.vivic-space.llm` 下设置 `allowModelOverride: true`。例如，辅助模型为 `local/panel` 时，该插件条目可以这样写：

```json
{
  "enabled": true,
  "llm": {
    "allowModelOverride": true,
    "allowedModels": ["local/panel"]
  }
}
```

将示例编号替换为实际的 `provider/model`。`allowedModels` 限制插件显式选择的模型。如果已设置 `allowedCompletionModels`，其中也须包含实际模型，这份名单还约束默认模型。只有需要用另一位助手刷新时，才需在同一 `llm` 节点设置 `allowAgentIdOverride: true`。使用网关默认助手和默认模型可以省略覆盖授权。

修改后运行 `openclaw config validate`。配置生效后，对一个需要模型的面板调用 `vivic_panel_refresh({ id })`，确认返回 `refreshStatus: "ok"`。网关拒绝模型选择、助手选择或名单校验时，返回的 `refreshError` 会指出对应配置项。Markdown 待办清单直接解析，不能用来验证模型授权。

插件通过 `registerHttpRoute` 注册 `/space`，使用 `match: "prefix"` 和 `auth: "plugin"`。现代浏览器和旧电视使用的脚本、样式、字体和图片都从 `/space/assets/` 加载。大屏配对和状态在 `/space/api/display/*`，卡片快照和事件流在 `/space/api/cards`、`/space/api/cards/stream`，也可使用 `/space/api/core/cards` 前缀。大屏和网页使用原有配对凭证读取卡片。根路径下的接口由 Gateway 继续分发。

大屏分发包附带三款字体、Lucide 图标（含上游 Feather）和各个现代及兼容脚本所用依赖的版权与许可全文。运行中的大屏可通过 `/space/LICENSES.txt` 查看。[随包许可清单](space/LICENSES.txt)

## 安卓端 Gateway 方法

安卓端的待办勾选和只读面板改动直接在 `openclaw-src` 仓库的 `vivic-android` 分支实现。

在已经认证的 Gateway 连接上调用。读取使用 `operator.read`，写入使用 `operator.write`，管理员权限包含两者。只有 Gateway 确认的所有者或已配对的操作者可写。参数使用 JSON 对象，成功结果在响应的 `payload` 中。

这四个方法和卡片变更广播只处理主对话卡片。携带项目编号 `projectId` 的卡片不会出现在快照、增量或通知里。写入请求指定项目，或用编号、来源标识命中项目卡时，返回 `404`，错误中不含卡片内容。

| 方法 | 参数 | 成功结果 |
| --- | --- | --- |
| `vivic.space.cards.list` | `{}` 或 `{ since }`，since 为非负整数版本号，最多 15 位 | `{ version, cards, removed }`。快照包含全部活动卡和最近 50 张归档卡。增量包含变更后的整卡，回收站中的卡隐藏正文，彻底清除的卡在 removed 中返回编号 |
| `vivic.space.cards.create` | 必需 `kind, title`。普通组件卡另传 `blocks`，`TodoCard` 传待办详情。可选 `icon, type, data, pinned, saved, ref, sources, buttons, refresh` | `{ card }`。手机重复提交同一 ref 返回原卡。若原卡在回收站，用新内容恢复原编号 |
| `vivic.space.cards.patch` | 必需 `id`。可选 `title, blocks, type, data, icon, pinned, saved, status, sources, buttons, refresh, expectedVersion` | `{ card }`。status 可设为 active 或 archived |
| `vivic.space.cards.delete` | 必需 `id`，可选 `expectedVersion` | `{ removed: true }` 表示已移入回收站。卡片不存在或已删除时返回 `{ removed: false }` |

测评脚本通过管理员方法 `vivic.space.cards.evalCards` 访问独立的 `evalCards` 留存空间。每题传 `run=hark-<UUID>`。`action=create` 从 `fields` 建预置卡，`list` 查看该轮卡片，`clean` 清理该轮记录。助手的卡片工具从宿主会话键取得同一运行编号。清理时原子比较最后一次测评写入的版本，冲突的卡保留，编号通过 `conflicts` 返回。普通卡片和大屏订阅使用原有留存空间。

`kind` 为 `reply`、`task`、`pinned` 或 `doc`。`blocks` 是卡片组件数组，富卡片还可提供 `type` 和最多 256 KiB 的 JSON `data`。更新或删除时传入所见卡片的 `version` 作为 `expectedVersion`。版本冲突返回失败响应，`error.details.status` 为 `409`，`error.details.card` 为当前卡。参数有误、找不到要更新的卡和富数据超限分别返回 `400`、`404`、`413`。

新建、按 `ref` 恢复和更新时，`pinned`、`saved` 只接受布尔值。`ref` 可省略，传入时必须是含非空白字符的字符串，最长 100 个 UTF-16 码元，按原值匹配。无效值返回 `400`。恢复和更新时，省略的可选字段保留原值。普通富卡片的 `data`、`type`、`icon` 可传 `null` 清空。保留 `TodoCard` 类型时，用空 `items` 清空待办。

订阅 Gateway 连接上的事件 **`plugin.vivic-space.cards-changed`**，载荷为 `{ id, version }`，按 `operator.read` 权限广播。安卓端先监听事件，再取快照。收到比本地游标新的通知或断线重连后，用本地**最后已应用**的版本调用 `list({ since })`。应用本批卡片和移除记录后，将游标更新为响应的 `version`。工具写入、自动归档和回收站清除也会触发通知。

## 常驻面板

建面板前，助手先确认看什么、读哪份数据、怎么用和多久更新。确认后先告知「在建」，调用 `vivic_card` 创建固定卡，成功后按工具返回的 `receipt` 另发首页回执。

组件和卡片字段遵循仓库的《Vivic 卡片约定》第二节。用 `sources: []` 或 `buttons: []` 清空来源标签或按钮。倒计时写目标日期，大屏按服务端给出的绝对截止时刻计算剩余时间。

只有网关确认的所有者或宿主标明 `senderIsOwner === true` 的工具调用可以设置、修改来源和用途，或用 `refresh: null` 移除已有设定。其他操作者可以照常编辑卡片，在已有刷新设定上调整 `rhythm`、`at`、`timezone`。越权写入会返回 403。只有所有者能设置直接发送的提示词按钮，其他操作者提交的提示词按钮一律保存为草稿。直接发送按钮带服务端绑定的主会话键 `targetSessionKey` 和归属助手编号 `agentId`。安卓发送前须核对网关当前的两项值。即使会话键仍为 `global`，归属助手变化也只填入草稿。缺少绑定值或无法确认归属时同样填入草稿。卡片回包、快照和事件流只提供显示用的来源标签和刷新状态，品牌和标签中出现 `://` 或以 `www.` 开头的网址时，整个字段只保存并返回首个网址的域名。无法取得域名时显示「网页来源」。

服务每分钟检查到期的活动固定卡。每天更新按面板时区的 `at` 执行，省略时为 00:00。每小时更新取 `at` 的分钟部分，省略时为整点。`none` 只接受手动刷新。助手改完来源数据后可调用 `vivic_panel_refresh({ id })` 立即检查。

文件来源填写助手工作区 `memory/` 下的相对路径。设置时保存校验过的助手编号，设置和读取时均校验符号链接边界。更换默认助手后仍读取原助手的文件。助手不存在时记为 `failed`，`refreshError` 提示重新设置来源。网页来源使用受保护的 HTTP(S) GET，保存时拒绝内嵌用户名或密码的网址。每次最多读取 256 KiB。

配置了 `refresh` 的卡片返回 `readonlyChecklist: true`。手机和大屏只展示勾选状态，网关和助手工具拒绝直接写正文和待办详情。按 `ref` 恢复并沿用刷新设定时也须保留原正文。普通 `TodoCard` 仅在 `data.record.displayProps.items` 保存条目，例如 `[{"id":"a","text":"交付完整说明","done":false}]`。服务端在读取和推送时生成显示清单。勾选时按编号修改该项的 `done`，用原卡版本和完整 `data` 提交。待办卡可另传其他正文组件，回包中的显示清单只供读取。

普通可勾选清单更新时可以省略条目编号。服务端优先按清单内的唯一标题沿用编号，同名时再用条目详情区分。新条目或无法唯一对应的条目会分配新编号。

刷新待办卡时，服务端用 `marked` 的 GFM 语法树读取任务顺序和勾选状态，待办全文和各类面板的模型输入共用可见文字提取规则。普通文字和链接文字解码字符实体，行内代码保留字面内容。表格单元格遵循同样的规则。生成待办和向模型发送来源时都会移除 HTML 注释、标签及标签包住的全部内容，包括行内脚本和样式。代码块中的示例不生成待办。多行文字归入对应条目，嵌套任务独立列出。顺序、全文、勾选状态都相同的清单沿用全部编号，包括同名项，重复成功刷新时卡片版本不变。清单有变化时按普通清单规则沿用能唯一对应的编号。

网页来源须返回 HTTP 200 且正文非空。网页按 `Content-Type` 的 `charset` 解码，缺省时用 UTF-8。文件默认用 UTF-8。UTF-8 或 UTF-16 字节序标记（BOM）优先于已支持的声明编码。遇到不支持的编码、非法字节、空正文、只有空白或 BOM、读取中断时，检查失败，原清单和指纹保留。已识别的任务清单删去全部任务后，保留标题或空列表标记即可明确清空。此次刷新只替换待办条目，保留卡片标题和其他组件。

其他待办来源通过网关的无会话接口 `api.runtime.llm.complete` 生成完整的 `items`。每项只允许唯一编号 `id`、全文 `text` 和布尔值 `done`。校验通过后按回包顺序整份替换，旧条目的备注和负责人随之移除。原清单非空而模型返回空数组时刷新失败。模型回包可另带新标题和其他组件。其余卡片返回完整 `blocks` 和可选 `title`。任务可单独上报 `status`、`run_id` 和 `updated_at`。来源全文不进入会话历史。

手动刷新每次重读并处理来源。只有定时刷新会在指纹相同时跳过。刷新失败保留原内容和指纹，可重试。生成内容未变时只记检查时间和来源指纹。修改面板时区后，下次检查按新时区重新换算截止时刻。

`refreshCheckedAt` 记录最近检查时间，`refreshedAt` 记录最近应用新内容的时间，单位均为毫秒。`refreshStatus` 为 `ok`、`needs_reconnect`、`limited` 或 `failed`。正常状态下重复检查相同正文保留原卡片版本。

## 去留规则

- 回复卡从创建起 24 小时后归档。
- 任务生产者在 `kind: "task"` 卡的富数据中沿用旧任务的状态。例如，成功时写入 `type: "Task", data: { status: "done", updated_at: 1795500000000 }`。其中 `updated_at` 为成功完成时的毫秒时间戳。省略时，从插件首次收到这次完成状态起算。24 小时后归档。运行、等待、失败、取消或没有完成状态的任务继续保留。
- 已收藏的卡、置顶的任务卡和置顶且带刷新来源的回复卡跳过自动归档。没有刷新来源的一次性回复即使置顶，也会在到期后归档，除非已收藏或手动恢复。取消保护后，已到期的卡会在下次检查时归档。资料卡和固定类型卡没有自动归档期限。
- 手动把已归档的卡改回 `active` 后，卡片保持活动状态，重启后也保留这个选择。任务上报的完成时间严格晚于已记录的最晚完成时间，或首次上报一个新的执行编号（`data.run_id`，非空字符串）时，重新计算 24 小时归档期限。其余相同或更早的完成上报保留手动恢复状态。
- 删除的卡进入回收站。满 30 天清除内容，保留编号和版本供离线客户端补同步。

卡片、版本和到期时间随 Gateway 插件状态持久化。卡片时间戳须在 UTC 2000-01-01 00:00 至 2100-01-01 00:00 之间（含两端），完成时间加 24 小时得到的归档时间也须在范围内。校验和启动修复仅处理协议规定的时间字段。富卡片的业务数值（例如 `data.points[].at` 的秒数）原样保存。

服务启动时逐张检查卡片。已存卡片的越界提醒、截止时间等可选字段会清空，必需的时间字段用卡片的有效时间或本次启动时间重算，保留正文和编号。服务跳过格式无效的记录，在日志中记录卡片编号，保留存储原文。其余卡片正常加载，并补做离线期间到期的处理。运行中每 10 分钟检查一次。

## 自测

在本目录运行 `npm test`。测试使用进程内 HTTP 连接、可注入的时钟和模拟的无会话模型接口。
