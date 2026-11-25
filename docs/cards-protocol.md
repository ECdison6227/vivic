# Vivic 卡片约定

手机、平板、电视大屏和电脑端插件共用这份约定。改它要同时改渲染端和插件。

## 一、回答卡片（对话里）

一次回答拆成若干条消息依次发出。多数回答只有一两条短文字（每条不超过 120 字左右），只有内容本身需要时才出卡片：

| 卡片 | 什么时候用 | 写法 |
|---|---|---|
| 文字 | 结论、回执、追问、确认（默认） | 普通文字，不加标题 |
| summary 长文 | 计划、调研、清单等长内容，默认折叠 | ```` ```card summary title="标题" ```` + Markdown 正文 + ```` ``` ```` |
| template 草稿 | 要用户整段复制拿去发的内容（文案、通知、提示词、口令） | ```` ```card template label="小红书正文" ```` + 纯文本 + ```` ``` ```` |
| table 表格 | 多个对象按几列对比 | ```` ```card table title="标题" ```` + GFM 表格 + ```` ``` ```` |
| links 链接 | 要用户点开的链接（授权、来源、报名） | ```` ```card links ```` + 每行 `标题 \| 网址` 或只有网址 + ```` ``` ```` |
| confirm 确认 | 花钱、对外提交前给用户核对 | ```` ```card confirm title="标题" ```` + 每行 `项目 \| 值`，末行可为 `合计 \| 值` + ```` ``` ```` |

一条消息里最多一张卡片；卡片前后的说明各自是独立的短消息。渲染端不认识的 `card` 类型按普通 Markdown 代码块显示。

## 二、常驻面板（首页 / 卡片页 / 大屏）

面板就是 `pinned` 卡，内容由 `blocks` 组成。在现有组件（text、stats、countdown、progress、stages、list、table、links、mindmap）之外新增或扩展：

- `sentence`：`{ type: "sentence", runs: [{ text, secondary? }], aside? }`。一句话说重点，`secondary` 的字淡显；`aside` 是一段文字（120 字内），显示为句子下方的小字备注。
- `stats` 每项可带 `suffix`（如「当前」）。
- `list` 项可带 `done`（布尔值）、`value`（右侧文字）、`lines`（副行数组）、`day`（YYYY-MM-DD）、`url`。大屏把 HTTP 或 HTTPS 网址显示为域名链接，点击在新标签页打开。无条目时显示块上的 `empty`。清单块的 `id` 在卡内唯一，条目 `id` 在块内唯一。普通可勾选清单更新时，省略 `id` 的条目能唯一对应到原条目就沿用原编号，其余分配新编号。
- 配有 `refresh` 的面板在回包中带 `readonlyChecklist: true`，包括仅手动刷新的面板。手机和大屏只显示勾选状态，清单行本身不响应点击，行内网址可单独打开。客户端用顶层 `blocks` 显示来源决定的整份正文。
- `TodoCard` 的待办条目只存于 `data.record.displayProps.items`。每项含唯一 `id`、完整 `text` 和布尔值 `done`。服务端按详情顺序生成顶层清单，每块最多 12 项，长文字仅在显示标题中截短。创建时可省略 `blocks`，另传的组件放在清单之后。普通待办勾选时按编号修改详情中的 `done`，提交完整 `data` 和所见的 `expectedVersion`。
- 卡片级 `sources: [{ brand, label? }]`：数据来源，显示在标题旁。`brand` 和 `label` 中的 HTTP(S) 网址即使嵌在文字中，保存和返回时也只显示域名。
- 卡片级 `buttons`（最多 2 个）：提示词按钮默认填入草稿（`compose: true`）。只有所有者能创建直接发送动作，例如 `{"kind":"prompt","label":"查看进度","prompt":"汇报进度","compose":false,"targetSessionKey":"agent:main:main"}`。服务端为主对话卡（`projectId: null`）绑定网关解析出的规范主会话键 `targetSessionKey`，通常为 `agent:<助手编号>:<配置的主会话名>`，全局会话模式为 `global`。写入请求不能指定其他会话。归属或绑定无法确认时，服务端返回 `compose: true` 并省略目标键。安卓点击时仅在 `compose === false` 且绑定键与网关已确认的主会话键完全一致时，才将该键作为 `chat.send` 的 `sessionKey` 发送。缺键、过期、不一致或需要先选择助手时，只填入草稿，禁止回退到当前选中的对话。`{ label, kind: "url", url }` 打开网页。
- 卡片级 `refresh`（面板自动更新的设定）：`{ rhythm: "none" | "hourly" | "daily", at?: "HH:mm", timezone, source: { type: "memory_file" | "url", ref }, use }`。`use` 记录用户怎么用它（如「只看一眼」）。只有所有者能设置或修改 `source`、`use` 或移除已有设定。服务端在卡片顶层返回 `refreshStatus`，取值为 `ok`（检查成功）、`needs_reconnect`（需要重新认证）、`limited`（额度或频率受限）、`failed`（其他失败）。首次检查前此字段可缺省。卡片顶层的 `refreshCheckedAt` 是最近一次检查完成的时间，`refreshedAt` 是最近一次成功应用新标题或正文的时间，均为 Unix 毫秒时间戳。未应用过新内容时省略 `refreshedAt`。网关拒绝模型许可时记为 `failed`，卡片和立即刷新结果的 `refreshError` 说明原因。来源网址不得内嵌用户名或密码。文件来源在设置时绑定通过校验的助手，刷新始终读取该助手的工作区。助手不存在时返回 `failed` 并在 `refreshError` 说明原因。刷新模型为待办卡返回完整 `items`，可选新 `title` 和其他组件。每个刷新条目只允许 `id`、`text`、`done`。服务端校验回包格式后，以模型按当前来源生成的整份清单替换已有条目，包括编号、顺序、全文和勾选状态。旧条目的附加详情随清单替换而移除，卡片已有待办而模型返回空数组时，整次刷新失败。原清单也为空时可接受空数组。刷新失败时保留原内容和来源指纹，可重试。其余卡片返回完整 `blocks` 和可选 `title`。任务可单独上报执行状态。内容未变时只记检查时间和来源指纹。更改面板时区后，即使来源未变也会重新生成，按新时区换算本地日期。

倒计时、剩余天数一律由渲染端按用户时区现算，不写死在内容里。
