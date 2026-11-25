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
- `list`：项带 `done`（true/false）时画勾选框、可点切换，不带 `done` 的是普通行。每项可带 `value`（右侧状态或数值）、`lines`（灰色副行，字符串数组）、`day`（YYYY-MM-DD）、`url`（点开）；整块可带 `empty`（没有内容时显示的话）。清单块可带卡片内唯一的稳定 `id`，勾选项的 `id` 在块内唯一。刷新按块和条目编号匹配，没有块编号时使用该块在整张卡里的位置和标题。普通行可省略编号。勾选按条目编号保存，手机勾选会同步 `TodoCard` 详情里同编号条目的 `done`，保留完整 `text`。刷新仅在明确属于该清单的来源条目相对上次成功读取改变了布尔值时更新已有勾选。新增勾选项取当前来源的布尔值，缺省为未勾选。若来源仍有原编号而正文遗漏，或疑似换号且无法确认替换，整次写回失败，保留原卡内容并记为 `failed`。自动刷新提交完整的 `blocks` 和可选的 `title`；若合并后的正文有变化且旧详情含清单副本，服务端将 `type` 和 `data` 同时置为 `null`。
- 卡片级 `sources: [{ brand, label? }]`：数据来源，显示在标题旁。
- 卡片级 `buttons`（最多 2 个）：`{ label, kind: "prompt", prompt, compose }` 点了把 `prompt` 填进输入框。只有所有者能设 `compose: false` 直接发送，其他操作者写入的提示词按钮一律保存为 `compose: true` 草稿。`{ label, kind: "url", url }` 打开网页。
- 卡片级 `refresh`（面板自动更新的设定）：`{ rhythm: "none" | "hourly" | "daily", at?: "HH:mm", timezone, source: { type: "memory_file" | "url", ref }, use }`。`use` 记录用户怎么用它（如「只看一眼」）。只有所有者能设置或修改 `source`、`use` 或移除已有设定。服务端在卡片顶层返回 `refreshStatus`，取值为 `ok`（检查成功）、`needs_reconnect`（需要重新认证）、`limited`（额度或频率受限）、`failed`（其他失败）。首次检查前此字段可缺省。卡片顶层的 `refreshCheckedAt` 是最近一次检查完成的时间，`refreshedAt` 是最近一次成功应用新正文的时间，均为 Unix 毫秒时间戳。未应用过新正文时省略 `refreshedAt`。失败时用 `refreshCheckedAt` 显示「8:00 检查失败」，卡片可带 `refreshError` 说明清单匹配失败的原因。来源未变时仅推进检查时间，正常状态下不推送新版本。

倒计时、剩余天数一律由渲染端按用户时区现算，不写死在内容里。
