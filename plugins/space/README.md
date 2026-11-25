# Vivic Space

## 安装和配对

在本目录用 OpenClaw 2026.11.7 安装并启用插件。

```sh
openclaw plugins install --link "$PWD"
```

在大屏浏览器打开 **`http://<电脑>:<Gateway端口>/space/`**。从局域网访问时，填写大屏能访问的电脑地址和 Gateway 监听端口。在所有者的 OpenClaw 对话中给出屏上的六位配对码，让它调用 `vivic_space_pair` 批准。更换地址或端口后，新地址下的浏览器可能需要重新配对。

插件使用 Gateway 的监听设置。升级旧配置时，删除 `plugins.entries.vivic-space.config` 里的 `host` 和 `port`，保留 `enabled: true`。

插件通过 `registerHttpRoute` 注册 `/space`，使用 `match: "prefix"` 和 `auth: "plugin"`。现代浏览器和旧电视使用的脚本、样式、字体和图片都从 `/space/assets/` 加载。大屏配对和状态在 `/space/api/display/*`，卡片快照和事件流在 `/space/api/cards`、`/space/api/cards/stream`，也可使用 `/space/api/core/cards` 前缀。大屏和网页使用原有配对凭证读取卡片。根路径下的接口由 Gateway 继续分发。

大屏分发包附带三款字体、Lucide 图标（含上游 Feather）和各个现代及兼容脚本所用依赖的版权与许可全文。运行中的大屏可通过 `/space/LICENSES.txt` 查看。[随包许可清单](space/LICENSES.txt)

## 安卓端 Gateway 方法

在已经认证的 Gateway 连接上调用。读取使用 `operator.read`，写入使用 `operator.write`，管理员权限包含两者。只有 Gateway 确认的所有者或已配对的操作者可写。参数使用 JSON 对象，成功结果在响应的 `payload` 中。

这四个方法和卡片变更广播只处理主对话卡片。携带项目编号 `projectId` 的卡片不会出现在快照、增量或通知里。写入请求指定项目，或用编号、来源标识命中项目卡时，返回 `404`，错误中不含卡片内容。

| 方法 | 参数 | 成功结果 |
| --- | --- | --- |
| `vivic.space.cards.list` | `{}` 或 `{ since }`，since 为非负整数版本号，最多 15 位 | `{ version, cards, removed }`。快照包含全部活动卡和最近 50 张归档卡。增量包含变更后的整卡，回收站中的卡隐藏正文，彻底清除的卡在 removed 中返回编号 |
| `vivic.space.cards.create` | 必需 `kind, title, blocks`。可选 `icon, type, data, pinned, saved, ref, sources, buttons, refresh` | `{ card }`。手机重复提交同一 ref 返回原卡。若原卡在回收站，用新内容恢复原编号 |
| `vivic.space.cards.patch` | 必需 `id`。可选 `title, blocks, type, data, icon, pinned, saved, status, sources, buttons, refresh, expectedVersion` | `{ card }`。status 可设为 active 或 archived |
| `vivic.space.cards.delete` | 必需 `id`，可选 `expectedVersion` | `{ removed: true }` 表示已移入回收站。卡片不存在或已删除时返回 `{ removed: false }` |

`kind` 为 `reply`、`task`、`pinned` 或 `doc`。`blocks` 是卡片组件数组，富卡片还可提供 `type` 和最多 256 KiB 的 JSON `data`。更新或删除时传入所见卡片的 `version` 作为 `expectedVersion`。版本冲突返回失败响应，`error.details.status` 为 `409`，`error.details.card` 为当前卡。参数有误、找不到要更新的卡和富数据超限分别返回 `400`、`404`、`413`。

新建、按 `ref` 恢复和更新时，`pinned`、`saved` 只接受布尔值。`ref` 可省略，传入时必须是含非空白字符的字符串，最长 100 个 UTF-16 码元，按原值匹配。无效值返回 `400`。恢复和更新时，省略的可选字段保留原值。`data`、`type`、`icon` 可以单独传 `null` 来清空该字段。

订阅 Gateway 连接上的事件 **`plugin.vivic-space.cards-changed`**，载荷为 `{ id, version }`，按 `operator.read` 权限广播。安卓端先监听事件，再取快照。收到比本地游标新的通知或断线重连后，用本地**最后已应用**的版本调用 `list({ since })`。应用本批卡片和移除记录后，将游标更新为响应的 `version`。工具写入、自动归档和回收站清除也会触发通知。

## 常驻面板

建面板前，助手先确认看什么、读哪份数据、怎么用和多久更新。确认后先告知「在建」，调用 `vivic_card` 创建固定卡，成功后按工具返回的 `receipt` 另发首页回执。

组件和卡片字段遵循仓库的《Vivic 卡片约定》第二节。用 `sources: []` 或 `buttons: []` 清空来源标签或按钮。倒计时写目标日期，大屏按服务端给出的绝对截止时刻计算剩余时间。

只有网关确认的所有者或宿主标明 `senderIsOwner === true` 的工具调用可以设置、修改来源和用途，或用 `refresh: null` 移除已有设定。其他操作者可以照常编辑卡片，在已有刷新设定上调整 `rhythm`、`at`、`timezone`。越权写入会返回 403。只有所有者能设置直接发送的提示词按钮，其他操作者提交的提示词按钮一律保存为草稿。卡片回包、快照和事件流只提供显示用的来源标签和刷新状态，网页来源仅显示域名。

服务每分钟检查到期的活动固定卡。每天更新按面板时区的 `at` 执行，省略时为 00:00。每小时更新取 `at` 的分钟部分，省略时为整点。`none` 只接受手动刷新。助手改完来源数据后可调用 `vivic_panel_refresh({ id })` 立即检查。

文件来源填写助手工作区 `memory/` 下的相对路径，例如 `memory/todos.md`。设置和读取时均校验路径及符号链接边界。由网关所有者创建的面板使用宿主默认助手。网页通过宿主的受保护 GET 读取。每次最多读取 256 KiB，超限保留旧卡。与上次成功应用的来源 SHA-256 相同就跳过助手。变化时，刷新助手必须提交完整的 `blocks`，可同时更新 `title`。提交 `data` 会返回 400。成功后才发布新内容并保存哈希，按钮、来源和刷新设定由服务端保留。

刷新按清单块 `id`（省略时按块在整卡中的位置和标题）和条目 `id` 匹配。普通行可以省略编号。已有勾选以手机保存的值为准。只有同一来源清单中同编号条目的布尔值相对上次成功读取确实改变，刷新才会更新它。新增勾选项采用当前来源中明确的布尔值，缺省为未勾选。

服务端只读 JSON 清单的直接条目。来源可用 `blocks` 或清单块指定清单，也可用顶层条目数组、`items` 或 `tasks` 表示归属明确的一张清单。历史、嵌套记录、自由文本和归属不明的条目均保留已有勾选。来源仍有原编号而正文漏掉该项，或疑似换号且来源无法确认替换时，整次写回失败，保留旧卡内容和来源哈希，记录 `failed` 和 `refreshError`。

手机勾选按编号同步 `TodoCard` 详情，条目只写 `id`、完整的 `text` 和 `done`。自动刷新成功时，如果合并后的 `blocks` 有变化，且旧详情里有待办条目副本（`TodoCard` 的 `record.displayProps.items`）或 `record.displayProps.blocks` 中的清单块，服务端把 `type`、`data` 一起置为 `null`。

整卡的 `refreshedAt` 记录最近一次成功应用新正文的时间，`refreshCheckedAt` 记录最近一次检查完成的时间，单位均为毫秒。失败只更新检查时间，来源和正常状态均未变时只推进检查时间，保留当前卡片版本。`refreshStatus` 为 `ok`、`needs_reconnect`（需要重新认证）、`limited`（额度或频率受限）或 `failed`（其他失败）。失败时旧内容继续显示，下次检查重试。

## 去留规则

- 回复卡从创建起 24 小时后归档。
- 任务生产者在 `kind: "task"` 卡的富数据中沿用旧任务的状态。例如，成功时写入 `type: "Task", data: { status: "done", updated_at: 1795500000000 }`。其中 `updated_at` 为成功完成时的毫秒时间戳。省略时，从插件首次收到这次完成状态起算。24 小时后归档。运行、等待、失败、取消或没有完成状态的任务继续保留。
- 固定或保存的卡跳过自动归档。取消保护后，已到期的卡会在下次检查时归档。资料卡和固定类型卡没有自动归档期限。
- 手动把已归档的卡改回 `active` 后，卡片保持活动状态，重启后也保留这个选择。任务上报的完成时间严格晚于已记录的最晚完成时间，或首次上报一个新的执行编号（`data.run_id`，非空字符串）时，重新计算 24 小时归档期限。其余相同或更早的完成上报保留手动恢复状态。
- 删除的卡进入回收站。满 30 天清除内容，保留编号和版本供离线客户端补同步。

卡片、版本和到期时间随 Gateway 插件状态持久化。服务启动时补做离线期间到期的处理，运行中每 10 分钟检查一次。

## 自测

在本目录运行 `npm test`。测试使用进程内 HTTP 连接、可注入的时钟和模拟的助手运行接口。
