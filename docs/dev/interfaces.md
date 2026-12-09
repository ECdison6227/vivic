# 接口

插件注册给 OpenClaw 的名字，以各插件的 `index.js` 和旁边的 `openclaw.plugin.json` 为准。手机客户端的完整约定在 [phone-protocol.md](../phone-protocol.md)，这里只补协议没写的注册项。卡片字段的完整约定在 [cards-protocol.md](../cards-protocol.md)。大屏插件 README（`plugins/space/README.md`）和这里若有出入，以本文件引用的代码为准。

工具的返回在 OpenClaw 里都是一段文字加 `details`。下面「返回」写的是 `details` 里的内容。

## vivic-replies

入口 `plugins/replies/index.js`，注册在 `plugins/replies/lib/hooks.js` 的 `registerReplies`。不注册工具。插件编号 `vivic-replies`，随网关启动（`openclaw.plugin.json` 的 `activation.onStartup` 为 true）。配置项为空。

| 钩子 | 什么时候 | 做什么 | 返回 |
| --- | --- | --- | --- |
| `before_tool_call` | 每次工具调用前 | 调用 `restrictCardEvalCall`（`lib/eval-scope.js`）。测评会话里限制能改的卡片 | 由该函数决定，日常会话不拦截 |
| `before_prompt_build` | 组提示词时 | 仅 `agentId === 'main'` 时，把回答规则放进 `prependSystemContext`。时区取 `agents.defaults.userTimezone`，没有则写「Asia/Shanghai」 | `{ prependSystemContext }` 或无 |
| `before_prompt_build`（带 `requiresToolAuthority: true`） | 同上，且宿主能检查本轮工具权限 | 仅主助手、私聊、本轮同时允许 `vivic_card` 和 `vivic_space_pair` 时，追加一句「什么时候才能建首页面板」 | `{ prependContext }` 或无 |
| `before_message_write`（优先级 -100） | 主助手可见回复写入前 | 用 `guardReply` 整理文字。子助手、定时任务、工具调用不改 | `{ message }` 或无 |
| `reply_payload_sending`（优先级 -100） | 频道发出前 | `kind` 为 `tool`，或没有字符串 `text` 时不改。其余载荷（含 `block` 和 `final`）用 `guardReply` 整理文字 | `{ payload }` 或无 |

`plugins/replies/README.md` 还写了钩子 `message_sending`。`lib/hooks.js` 没有注册这个钩子。

客户端把终稿拆成多条消息时，用包 `@vivic/openclaw-replies/messages` 的 `splitReply`（`plugins/replies/package.json` 的 `exports`）。卡片种类和整理规则见卡片约定第一节，不要在客户端再写一套。

安装向导为 `vivic-replies`、`vivic-phone` 和 `vivic-home` 设置 `hooks.allowConversationAccess`。`vivic-replies` 的 README 还要求 `allowPromptInjection: true`，向导不写这一项。

## vivic-space

入口 `plugins/space/index.js`。编号 `vivic-space`，随网关启动。配置对象没有自己的字段（旧的 `host`、`port` 已删除，见插件 README）。

### 工具

定义在 `plugins/space/lib/tools.js` 的 `registerSpaceTools`。

**`vivic_card`**，必填 `action`：`create`、`update`、`delete`。

| 参数 | 说明 |
| --- | --- |
| `id` | 更新或删除时的卡片编号 |
| `kind` | 新建时 `reply`、`task`、`pinned`、`doc`，默认 `reply` |
| `title` | 标题 |
| `blocks` | 1 到 6 个组件。类型：`text`、`sentence`、`stats`、`countdown`、`progress`、`stages`、`list`、`table`、`links`、`mindmap`。字段见 `cardBlockSchema`，展示约定见卡片约定第二节 |
| `pinned`、`saved` | 布尔 |
| `sources` | `{ brand, label? }[]` |
| `buttons` | 最多 2 个。提示词按钮 `{ label, kind:"prompt", prompt, compose }` 或链接按钮 `{ label, kind:"url", url }` |
| `refresh` | `{ rhythm: none\|hourly\|daily, at?, timezone, source: { type: memory_file\|url, ref }, use }`，或 `null` 表示主人移除设定 |
| `icon`、`type` | 字符串或 `null`。`type` 例如 `TodoCard` |
| `data` | 富卡片 JSON。待办写在 `data.record.displayProps.items` |
| `ref` | 新建时的稳定来源标识，最长 100 个 UTF-16 码元 |
| `expectedVersion` | 非负整数 |
| `status` | `active` 或 `archived` |

写卡和下面的立即刷新共用同一套可见性（`lib/tools.js` 的 `cardSession`，会话键规则在 `lib/eval-session.js`）。会话键以 `agent:main:vivic-eval:` 开头时，工具只在主人的私聊里出现：`senderIsOwner` 必须为真，当前会话编号对得上，会话记录的 `chatType` 必须是 `direct`。前缀对、后半段对不上时，工具直接隐藏。普通会话（键不是这个前缀）不做这层判断，工具会出现。非主人仍能写卡，但不能改刷新来源和用途，也不能把提示词按钮设成直接发送（`lib/cards.js` 的 `checkAuthority`）。插件 README 写「只向所有者私聊开放」，和这里不符，见文末。

返回：`{ id, receipt? }`。新建且处于活动并钉住时才有 `receipt`。找不到卡片则失败（`lib/server.js` 的 `editCard`）。

**`vivic_panel_refresh`**，必填 `id`。立刻重读该面板的来源。返回刷新结果（状态在卡片的 `refreshStatus` 上，取值见卡片约定）。

**`vivic_space_pair`**，只有 `senderIsOwner === true` 的调用能看见这个工具。

| 参数 | 说明 |
| --- | --- |
| `action` | `approve`（默认）或 `invite` |
| `code` | 屏幕上的数字，保留前导零 |
| `name` | 设备名，40 字以内 |
| `kind` | `display`（默认）或 `web` |
| `mode` | 邀请连接后的初始视图：`board` 或 `card` |
| `browserChallenge` | 网页配对时的校验值 |

`approve` 返回 `{ display }`，大屏默认名是「电视」（`lib/pairing.js`）。`invite` 返回 `{ invite, expiresAt, kind, browserChallenge }`。邀请码有效 10 分钟，同时最多 5 个未兑换邀请。

**`vivic_space_say`**，必填 `text`。截到 120 个字，发给当前在线或 15 秒内轮询过的大屏。返回 `{ delivered }`，即屏幕数。

### 网关方法

`plugins/space/lib/gateway.js`。读用 `operator.read`，写用 `operator.write`，`evalCards` 用 `operator.admin`。参数必须是对象。服务没起来时返回 `UNAVAILABLE`。

| 方法 | 成功时的 payload |
| --- | --- |
| `vivic.space.cards.list` | `listMainCards(since)` 的结果。只含主对话卡片 |
| `vivic.space.cards.create` | `{ card }` |
| `vivic.space.cards.patch` | `{ card }` |
| `vivic.space.cards.delete` | `{ removed: true 或 false }` |
| `vivic.space.cards.evalCards` | 测评留存空间，见插件 README |

失败时 `error.details.status` 为 HTTP 风格的数字（400、403、404、409、413）。版本冲突时 `error.details.card` 是当前卡。

卡片变化时插件发出 `cards-changed`，载荷 `{ id, version }`，范围 `operator.read`（`gateway.js` 的 `emit`）。OpenClaw 会给插件事件加上 `plugin.<插件编号>.` 前缀，客户端要订阅完整事件名 `plugin.vivic-space.cards-changed`。

### 大屏网页和网关

插件用 `registerHttpRoute` 挂上前缀 `/space`，`match: "prefix"`，`auth: "plugin"`（插件自己验身份）。静态页和配对接口不需要令牌；卡片和屏幕状态要 `Authorization: Bearer <配对令牌>`。

实现：`plugins/space/lib/server.js` 的 `route`。下面的路径都要加上前缀 `/space`。`/api/core/cards` 会先被改写成 `/api/cards`。

| 方法与路径 | 谁能调 | 请求 | 成功返回 |
| --- | --- | --- | --- |
| `GET /health` | 任何人 | 无 | `{ ok:true, app:"vivicloud", version:"0.1.0", name:"OpenClaw" }` |
| `GET /api/health` | 任何人 | 无 | `{ ok:true, app:"vivicloud", version:"0.1.0" }` |
| `GET` 或 `HEAD /`、`/index.html`、`/LICENSES.txt`、`/assets/<文件名>` | 任何人 | 无 | 大屏页面和资源。见 `lib/display.js` |
| `POST /api/display/pair/start` | 未配对的屏 | `{ kind?: "display" 或 "web" }` | `{ code, pollToken, expiresAt, kind }`。大屏 6 位，网页 8 位，10 分钟有效 |
| `POST /api/display/pair/poll` | 持有 pollToken 的屏 | `{ pollToken, kind? }` | 未批准 `{ status:"pending" }`；过期 `{ status:"expired" }`；批准后 `{ status:"approved", display, token, kind }` |
| `POST /api/display/pair/redeem` | 持邀请码的大屏 | `{ invite, kind?, name? }` | 同上，一次作废 |
| `POST /api/display/web-session/redeem` | 同源网页 | 邀请体，另有浏览器校验 | 同上，并写 cookie |
| `GET /api/display/events?ticket=` | 一次性票据 | 无 | 事件流。先 `snapshot`，再 `ready` |
| `GET /api/display/me` | 已配对 | Bearer | `{ display:{id,name}, kind, server }` |
| `GET /api/display/state` | 已配对 | Bearer | 当前快照：活动卡、钉住的编号、字幕、版本、视图 |
| `POST /api/display/stream-token` | 已配对 | Bearer | `{ ticket }`，30 秒有效 |
| `GET /api/display/stream` | 已配对 | Bearer | 事件流 |
| `POST /api/display/view` | 已配对 | `{ mode: board\|card\|ambient, focus, cardIds? }` | `{ ok:true }` |
| `POST /api/display/diagnostics` | 已配对 | 诊断对象，字段见 `server.js` 的 `diagnostic` | `{ ok:true }` |
| `GET /api/cards` | 已配对 | 可选 `since`、`ids`、`include=replyTimes`、`threadId` | 带 `ids`：`{ cards }`（只含未删除的卡，最多 100 个编号）；不带 `ids`：`{ version, cards, removed }`，带 `include=replyTimes` 时另有 `replyTimes`。`ids` 和 `replyTimes` 只给非大屏设备 |
| `GET /api/cards/stream` | 已配对 | 可选 `since` | 先按版本重放 `card` / `removed`，再 `ready` |

配对接口按来源地址限流：开始和兑换每分钟 10 次，轮询每分钟 60 次，超出返回 429（`lib/pairing.js`）。

跨域允许任意来源（响应头 `Access-Control-Allow-Origin: *`）。这是代码事实，不是建议。

服务尚未启动时，整段 `/space` 返回 503，正文 `{ error: "大屏服务尚未启动" }`。

## vivic-phone

入口 `plugins/phone/index.js`。编号 `vivic-phone`，随网关启动。

配置（`openclaw.plugin.json`）：

| 字段 | 默认 | 含义 |
| --- | --- | --- |
| `debugSnapshots` | false | 为 true 时，接管或停看会把节点快照写到状态目录 `vivic-phone/debug/` |
| `idleMinutes` | 15 | 空闲多久后收起设备。允许 1 到 1440 |

客户端方法、错误码、独占画面的请求体，全部以 [phone-protocol.md](../phone-protocol.md) 为准。下面只列协议正文没有写成注册表的部分。

### 工具

**`vivic_phone_task`**（`plugins/phone/index.js` 的 `parameters`）。只出现在可核实的私聊里。必填 `action`：

| action | 其他参数 |
| --- | --- |
| `begin` | `intent`、`plan`（1 到 24 条字符串） |
| `status` | 可选 `taskId` |
| `progress` | `completed`（0 到 24）、`current`；已关联本任务时可省略 `taskId` |
| `request_user` | `reason`：`login`、`password`、`verification_code`、`captcha`、`overlay`、`review`（`lib/control.js`）；以及 `app`、`snapshotId`、`ref` |
| `finish` | `summary`（1 到 320 字） |

返回：任务状态对象。`ok:false` 时看 `error` 里的中文。`begin` 若进入待确认，文字是风险提醒，`details` 仍是状态。

**`vivic_tablet`**（`plugins/phone/lib/mobile.js`）。目录模式 `direct-only`，同一轮按顺序执行。必填 `action`：`observe` 或 `act`。

| 参数 | 说明 |
| --- | --- |
| `node` | 可选。专用平板由插件固定节点，不要拿来选别的设备，除非本任务做过明确授权 |
| `snapshotId` | `act` 时带最近一次观察的编号 |
| `confirmed` | `act` 时为 true |
| `mobileAction` | 必填 `type`：`activate`、`set_text`、`scroll`、`tap`、`global_action`、`wait`。配合 `ref`、`text`、`direction`（`forward` 或 `backward`）、`name`（`back`、`home`、`recents`）、`x`、`y`、`ms` |

返回：观察或动作结果。失败由插件错误码表示，见手机协议。

### 钩子和节点策略

`plugins/phone/index.js` 的 `register`：

| 钩子 | 作用 |
| --- | --- |
| `message_received` | 记下网页这一轮的来源，供私聊核验 |
| `reply_dispatch` | 记下回复派发时的会话类型 |
| `before_tool_call` | 拦住直接 adb、模拟器、对专用节点使用核心 `mobile_ui`、以及用 `gateway` 工具自己确认启用 |
| `agent_end` | 这一轮结束时收回唤醒、停掉没核实完的任务。需要 `allowConversationAccess` |
| `session_end` | 原会话结束且不是压缩时，把进行中的任务标为停止 |

节点调用策略在 `lib/node-policy.js`。它声明了一长串命令名（通知、短信、日历等），以便这些名字不会被别的插件在这台虚拟平板上接手。真正放行的只有带一次性许可的 `mobile.ui.observe` 和 `mobile.ui.act`。其余对这台设备返回禁止，并提示改用 `vivic_tablet`。相机和定位不在声明列表里。

### 协议未单列的网关方法

`vivic.phone.statusAccess`（`lib/gateway.js`）是状态查询内部用的，要求原会话的写权限。手机 App 不要调用。

进度推送的事件名是 `vivic.phone.progress`，协议「原消息和进度」一节已经写了载荷。

独占 HTTP 路径常量是 `/vivic-phone/private`，只接受 JSON 的 POST。请求体和错误码见协议「最小画面与人工输入」。

## vivic-home

入口 `plugins/home/index.js` 使用 `gatewayMethodDispatch: authenticated-request`。电视配对配置为 `voice-node`。手机和电视用同一设备公钥分别建立 operator 与 node 连接。字段细节、增量处理和 PNG 格式见[家庭消息调用约定](../home-inbox-protocol.md)。

| 网关方法 | Scope | 参数 → 成功结果 |
| --- | --- | --- |
| `vivic.inbox.ingest` | `operator.write` | 通知变化 → `{ok:true,iconStored?}`。通知键无效返回 `INVALID`。 |
| `vivic.inbox.list` | `operator.read` | `{}` → `{items:[...]}`，仅本人登记手机。 |
| `vivic.push.register` | `operator.write` | `{token,platform:"fcm"}` → `{ok:true}`，登记或更新本人手机的推送地址，最长 4096。 |
| `vivic.push.unregister` | `operator.write` | `{}` → `{ok:true}`，注销本人手机的推送地址，可重复调用。 |
| `vivic.tv.users.list` | `operator.read` | `{}` → `{users:[{id,name,role,avatarRef,pairedDeviceId}]}`，登记手机和电视均可读。 |
| `vivic.tv.users.switch` | `operator.read` | `{userId,tvId?}` → `{tvId,userId}`。电视只切自身；手机可指定电视。 |
| `vivic.tv.state.get` | `operator.read` | `{tvId?}` → `{tvId,userId}`。首次选择前 `userId` 为 `null`。 |
| `vivic.tv.focus.report` | `operator.read` | 登记电视传 `{focusField}` → `{ok:true}`。失焦传 `null`，获得焦点传 `{fieldSeq,kind,hint?}`。 |
| `vivic.tv.key` | `operator.write` | `{tvId,key,action,repeat?}` → 电视按键应答。 |
| `vivic.tv.text` | `operator.write` | `{tvId,op,text,fieldSeq}` → 电视的布尔应答，`fieldSeq` 原样透传。 |
| `vivic.tv.media` | `operator.write` | `{tvId,op,positionMs?}` → 电视媒体应答。`seek` 必须带 `positionMs`。 |
| `vivic.tv.wifi.list` | `operator.write` | `{tvId}` → 电视扫描到的 Wi-Fi 列表。 |
| `vivic.tv.wifi.join` | `operator.write` | `{tvId,ssid,password}` → 电视连接应答。开放网络的密码传空字符串。 |
| `vivic.tv.digest.list` | `operator.read` | `{userId}` → `{items:[...]}`，只含当前成年人的日常和待回复摘要，其余返回空列表。 |
| `vivic.tv.image.get` | `operator.read` | `{ref}` → PNG 的 base64 字符串。只接受该电视当前可见的应用图标引用。 |
| `vivic.tv.confirm.request` | `operator.read` | `{confirmId}` → `{ok:true}`，由当前成年人的手机打开原通知。 |
| `vivic.tv.ask` | `operator.read` | `{userId,text,askId}` → `{askId,accepted:true}`。仅登记电视；儿童、访客、未选或已注销的当前用户返回 `DISABLED`。 |
| `vivic.tv.devices.list` | `operator.read` | `{}` → `[{deviceId,name,owner}]`。仅当前用户为成年人的登记电视。 |
| `vivic.tv.devices.revoke` | `operator.read` | `{deviceId}` → `{ok:true}`。同上，仅可移除已配对、已登记的非主人手机。 |
| `vivic.tv.pair.create` | `operator.write` | `{nonce?}` → `{setupCode,url,tlsFingerprintSha256}`。仅已配对的主人手机。 |

手机系统推送使用 FCM 数据消息，`message` 形如 `{token,data:{kind,title:"Vivic",body},android:{priority:"HIGH"}}`。安卓端用固定正文显示通知，自行设置渠道、标签并去重。

- `reply` 用于成功且有可见回复的用户回合。`reply_dispatch` 或 `message_received` 记录已认证的发起设备，`agent_end` 仅向发起设备为已登记手机且节点离线的用户推送。电脑发起或设备记录冲突时跳过。仅在没有发起设备记录时按会话归属查找离线手机。
- `reminder` 用于电视确认时手机打开原通知失败，以及成功且有可见回复的定时任务。任务显式设置 `delivery.mode = "none"` 时跳过推送，包括原本应由主人接收的提醒。
- `approval` 只发给网关待审批记录中有审批权限的已登记审核手机或发起手机。固定文案和完整消息示例见[家庭消息协议](../home-inbox-protocol.md#安卓系统推送)。

电视问答只把固定提示词和该用户七天内最近八轮问答交给无会话模型接口。历史存于插件 SQLite。普通聊天列表和历史查询无法读取。模型完成后向发起电视发送一个文字 `delta` 和结束帧。 网关每次按有效的 `operator.admin` 令牌识别主人。登记的成年主人换机后，新手机立即受保护。配置标记 `owner: true` 的手机也受撤销保护。无法确认有效成年主人时，拒绝撤销所有手机。

插件错误码为 `INVALID_REQUEST`（字段或选择无效）、`INVALID`（通知键、焦点或遥控参数无效）、`FORBIDDEN`（设备、用户或目标越权）、`DISABLED`（当前用户禁用电视问答）和 `UNAVAILABLE`（存储、节点、代理或配对条件暂不可用）。网关先检查连接的 scope。问答受理后的错误由回答节点命令传回。

电视节点声明 `vivic.tv.key`、`vivic.tv.text`、`vivic.tv.media`、`vivic.tv.wifi.list`、`vivic.tv.wifi.join`、`vivic.tv.digest.push`、`vivic.tv.answer.push`；手机节点声明 `vivic.inbox.open`。宿主从插件策略自动生成安卓节点默认放行表。状态保存于 SQLite。摘要和回答分别通过定向节点调用发送。

`vivic.tv.users.switch` 在选择已持久化后通过 `ctx.gatewayEvents.emit` 发布短名 `state`，线上事件为 `plugin.vivic-home.state`，scope 为 `operator.read`。手机和电视发起的成功调用均触发广播，载荷只有 `tvId` 和 `userId`。

登记电视通过 `vivic.tv.focus.report` 报告焦点。网关取调用电视的设备编号，以短名 `focus` 发布 `plugin.vivic-home.focus`，scope 为 `operator.read`，载荷为 `{tvId,focusField}`。失焦用 `null`，其余只接受非负整数 `fieldSeq`、`kind`（`text`、`search`、`password`、`number`）和可选字符串 `hint`（最多 80 个 UTF-16 单元）。

五个手机遥控方法使用已认证请求的 `dispatchGatewayMethod('node.invoke', ...)`。按键只查内存中的设备登记和在线连接。网关去掉 `tvId`，原样传递其余字段（含文字操作的 `fieldSeq`），将节点应答直接返回手机。文本和 Wi-Fi 密码仅在这次定向调用中使用。

## vivic-voice

入口 `plugins/voice/index.js`。编号 `vivic-voice`。不随清单声明启动时机（`openclaw.plugin.json` 没有 `activation`）。不注册聊天工具，也不注册钩子。

`registerRealtimeVoiceProvider` 的提供方（`src/provider.js`）：

| 项 | 值 |
| --- | --- |
| 编号 | `vivic` |
| 传输 | 只有 `gateway-relay` |
| 音频 | PCM16 24 kHz，以及 G.711 μ-law 8 kHz（常量来自 OpenClaw） |
| 打断 | `supportsBargeIn` 和 `handlesInputAudioBargeIn` 都为 true |
| 工具 | `supportsToolCalls: true`。工具列表来自这一轮 Talk 交给插件的工具，不是本插件自己定义的 |
| 配好的条件 | 解析后有 `apiKey` |

配置字段（清单 `configSchema`，Talk 里的 `talk.realtime.providers.vivic` 同样这些字段）：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `apiKey` | 无 | 字符串，或 `{ source, provider, id }`。正式密钥优先于试用凭证，同类按 Talk、插件、网关环境变量 `VIVIC_VOICE_KEY` 的顺序选择 |
| `model` | `duplex-live-1` | 写进连接地址的 `model` |
| `url` | `wss://edsionc.top/duplex/v1/realtime` | 依次取 Talk、插件、网关环境变量 `VIVIC_VOICE_URL` 和默认地址。仅正式密钥连接本机回环时允许 `ws` |
| `voice` | 无 | 语气偏好，例如「轻声」，写入角色提示 |
| `speaker` | 无 | 默认合成音色标识，例如 `multi_female_vv_v3_uranus_bigtts`。仅主人可通过网关配置修改。解析顺序为 `raw.speakerId ?? raw.speaker ?? defaults.speaker` |
| `cards` | `true` | 是否在实时语音会话中启用推卡片。通话配置的布尔值优先于插件配置 |

当低优先级的正式密钥替代高优先级的试用凭证时，插件从正式密钥所在层向下取首个显式地址（缺省使用官方入口），若目标地址无效或任一更高层显式地址与其规范化 URL 不一致，插件会在创建 WebSocket 前报错。

`npm run voice-key` 和安装向导第 6 步补填密钥时，共同核对 Talk、插件、展开 `$include` 的配置、终端、网关进程、服务管理器及其环境文件。等价地址按规范化的 `href` 合并。来源可核实且无冲突时，如果所有地址都为空或指向官方入口，向导只更新密钥。Talk 中已有正式密钥和唯一自建地址时，也可在该地址直接更换正式密钥。其余情况须选址。正式密钥可选已有地址、官方入口或手输地址（`wss://`，本机也可用 `ws://`），试用凭证只可确认官方入口。确认后，向导用一次 `config patch --stdin` 同时写入 `talk.realtime.providers.vivic` 的 `apiKey` 和 `url`，写入前先执行同一补丁的预检。回车取消会保留原配置。

第 6 步检测到试用凭证与正式密钥跨层选址冲突时，直接引导换钥和选址，跳过领券及余额查询。非交互模式和 `--yes` 会打印修复命令 `cd ~/Vivic && npm run voice-key`。

连接时请求头 `Authorization: Bearer <apiKey>`，查询参数 `model` 和 `user=vivic-core`。握手后发送 `{ action:"attach_session", delegation:{ type:"client" } }`。收到 `session_attached` 后，若配置了非空 `speaker`，先发送 `{ action:"change_voice", voice_name: speaker }`，随后发送 `session.update`，显式传入 `session.cards`、人设名 `Vivic` 和本轮工具。上行音频被转成 16 kHz、16 位、单声道，每帧 640 字节（20 毫秒）。下行二进制帧交给 OpenClaw 播放。

插件认识的服务端动作包括：`session_attached`、`session.updated`、`session.closing`、`pong`、`input.speech.started`、`input.speech.stopped`、`input.transcript.updated`、`input.transcript.done`、`input.transcript.revised`、`output.transcript.updated`、`output.transcript.done`，以及工具和音频相关事件（`src/bridge.js` 的 `receive`）。`input.transcript.revised` 插件会处理；当前语音服务的 `session.ts` 没有发出这个动作。

收到 `input.speech.started` 时，插件重置用户的临时转写并通知宿主。用户附和后，同一轮音频可以继续播放。服务端通过 `response.audio.stop` 或 `response.interrupted` 确认打断，宿主也可通过 `handleBargeIn()` 主动打断。

合法的 `response.card` 通过 `onTranscript('assistant', text, true)` 将 [panel 回答卡](../cards-protocol.md#一回答卡片对话里) 发给宿主，供手机实时显示并保存到聊天记录。同一通话按 `card_id` 去重。卡片按 `run_id` 暂存，在同轮口播定稿后按接收顺序写入。无口播时在轮次结束或中断时写卡。手机停止播报后，已收到的卡片可通过独立的纯文字响应写入。直接挂断时保存待写卡片，临时口播转写不进入历史。诊断事件仍只携带方向、类型，以及有值的 `responseId`（来自 `run_id`）和 `itemId`（来自 `card_id`）。围栏超过 8000 字符时只发诊断。`voice_changed` 只触发本地诊断，音色名 `data.name` 为非空字符串时记录在 `detail`。

口头换声仅在当前连接生效。下一通电话重新使用主人的网关配置。若服务端对握手时的 `change_voice` 返回 `invalid_public_request`，插件继续握手，本次通话使用服务端默认音色。

## vivic-migrate

入口 `plugins/migrate/index.js`。编号 `vivic-migrate`。`activation.onStartup` 为 false，没有工具和钩子。

`registerMigrationProvider` 的来源编号是 `vivicloud`，显示名「旧版 Vivic」（`lib/provider.js` 的 `buildProvider`）。检测条件是来源目录里有文件 `vivicloud.db`。默认目录 `~/.vivicloud`。

给人用的命令（OpenClaw 提供界面，插件提供计划）：

```
openclaw migrate vivicloud --dry-run
openclaw migrate vivicloud
openclaw migrate apply vivicloud --yes
```

可选 `--from <目录>`、`--agent <编号>`、`--overwrite`。每类资料去哪，见 `plugins/migrate/README.md`，这里不重复。

## 卡片协议

手机、大屏和插件共用 [cards-protocol.md](../cards-protocol.md)。

- 第一节约定对话里的 `summary`、`template`、`table`、`links`、`confirm` 和语音通话的 `panel` 回答卡，以及安卓如何用终稿替换流式草稿。整理发生在 `plugins/replies`。
- 第二节是首页和大屏上的固定面板：组件、来源、按钮、刷新、待办。写入发生在 `plugins/space`。`space-web/packages/contracts/src/` 是网页侧的同一套校验。

改字段时三处一起改：卡片约定、`plugins/space/lib/tools.js` 与 `lib/blocks.js`、`space-web/packages/contracts`。

## Vivic Live

目录 `services/vivic-live/`。进程入口 `src/server.ts`。协议外形按 MOSS-Live 的 `WSS /v1/realtime`，原文在 `docs/reference/moss-live-realtime-api.txt`。和 MOSS 的差异记录在 `docs/moss-parity.md`（日期 2026-11-20）。

默认监听 `127.0.0.1:18790`（`PORT`、`HOST`）。

### 密钥怎么带

正式接口和 `/v1/realtime`：

- 请求头 `Authorization: Bearer <密钥>`。
- 浏览器建不了这个头时，用 WebSocket 子协议 `["realtime", "bearer.<密钥>"]`。服务要求子协议里有 `realtime`，选中的也是 `realtime`。密钥从 `bearer.` 后面取出。

密钥来自环境变量 `LIVE_API_KEYS`（逗号分隔，每个密钥算一个租户），或数据目录里另行记入的密钥（`store.tenantFor`）。两边都空、且 `LIVE_DEV_OPEN=1`、并且只绑在本机时，才不做校验；同样条件下绑到非本机地址，进程直接退出。没设 `LIVE_DEV_OPEN` 又没有密钥时进程照常监听，正式接口一律返回 401，体验接口不受影响。

`LIVE_API_KEYS` 中的每把密钥按摘要生成独立租户编号，附件和用量按租户查询。

官网体验接口不用这把密钥。它只接受 `TRIAL_ORIGINS` 里的网页来源，令牌放在子协议 `bearer.trial.xxxx`。见 `docs/website-trial.md`。

### HTTP

| 路径 | 说明 |
| --- | --- |
| `GET /healthz` | 不需要密钥。`{ ok:true, sessions, max }`。`max` 默认 10 |
| `GET /`、`GET /index.html` | 不需要密钥。读取 `services/vivic-live/web/index.html`。这个文件当前不存在，见文末 |
| `GET /v1/models` | 需要密钥。唯一模型 `duplex-live-1` |
| `GET /v1/usage` | 需要密钥。该租户用量 |
| `POST /v1/files` | `multipart/form-data`，字段 `file`，`purpose` 只能是 `user_data`。最大 16 MiB |
| `GET /v1/files`、`GET /v1/files/:id`、`GET /v1/files/:id/content`、`DELETE /v1/files/:id` | 需要密钥。文件按租户隔离 |
| `GET /v1/trial/status` | 官网体验余量。返回 `remaining_today`、`site_minutes_left`、`max_seconds` |
| `POST /v1/trial/token` | 发一次性令牌，60 秒内有效。成功体含 `token`、`expires_in`、`max_seconds`、`remaining_today`、`url`、`protocols` |
| `POST /v1/trial/install`、`GET /v1/trial/install/status` | 安装试用领券、查询本券状态。详见下节 |
| 其他 `/v1/*` | 404 |

官网体验的具体限制、错误码和前端写法以 `docs/website-trial.md` 为准，数值默认来自 `src/trial.ts`：单次 180 秒，全站每天 300 分钟，同时 4 路，每人每天默认不限。

带 `Origin` 的正式请求：来源必须在 `LIVE_ALLOWED_ORIGINS` 里，或与 `Host` 相同且是 https（本机也允许 http）。体验来源会自动并进这张允许表。

### 安装试用

公开地址为 `https://edsionc.top/duplex` 加下列路径。领券、查询和使用安装试用凭证的语音握手均拒绝带 `Origin` 的请求（403，`forbidden_origin`）。

| 请求 | 结果 |
| --- | --- |
| `POST /v1/trial/install` | 请求体可为空或最多 4096 字节的 JSON 对象。可选 `install_id` 由 16 至 128 个英文字母、数字、下划线或短横线组成。成功返回 `api_key`、`quota_minutes`、`quota_seconds`、`valid_days`、`expires_at`、`max_session_seconds` 和实时通话 `url` |
| 重复领取或超限 | 同一安装编号的券仍有效且从未建连、没有用量时，重试返回 200 和新密钥，旧密钥立即失效，原券的到期时间、额度和发券计数均保留。其他重复领取返回 409 `already_issued`，附 `status`、`expires_at`、`remaining_seconds`。每个地址每分钟最多请求 5 次，超出返回 429 `rate_limited`。地址或全站领券额度不足时返回 429 `ip_quota_exhausted` 或 `site_quota_exhausted`。格式无效返回 400 `invalid_request`，超长返回 413 |
| `GET /v1/trial/install/status` | 传 `Authorization: Bearer vt_…`。返回 `status`、`active`、`remaining_seconds`、`quota_seconds`、`used_seconds`、`expires_at`（毫秒时间戳）和 `max_session_seconds`。状态依次判定为 `disabled`、`expired`、`exhausted`、`active`。距到期不足一秒计为 `expired`，时长余额不足一秒计为 `exhausted`。凭证无效返回 401 `invalid_api_key` |

领券前，向导还会检查用户服务管理器的环境（Linux 的 systemd 和 macOS 的 launchd）。签发成功只写入 `talk.realtime.providers.vivic.apiKey`。安装试用的所有通话限定在 `wss://edsionc.top/duplex/v1/realtime` 的标准 443 端口。插件添加模型和用户参数前验证入口。

模型流首次返回有效 `choices[0]` 或用量报告时开始计量。仅收到响应头、`: keep-alive`、空行或空 `choices` 时模型用量为零。同批有用量报告时按报告结算。

试用凭证只能查询本券和建立语音通话。通话支持客户端工具、客户端委派和卡片，使用会话记忆和默认识别器。服务端文件、长期记忆、后台委派、正式用量和模型接口须使用正式密钥。官网继续使用 `trial.*` 一次性令牌。

语音握手用 `X-Vivic-Error-Code` 指明原因。401 对应 `trial_invalid`，402 对应 `trial_expired`、`trial_exhausted`，429 对应 `trial_concurrent_limit`（同券正在通话）、`trial_rate_limited`（每小时建连上限）、`trial_site_exhausted`（全站时长用完）或 `trial_busy`（并发已满）。通话中先发 `session.closing`，其中 `data` 含 `code`、`reason` 和 `reconnect: false`，再以 1000 正常关闭。单次到时但券还有余额为 `trial_session_limit`，其他原因沿用失效、到期、耗尽或全站时长错误码。

| 服务端环境变量 | 默认值 | 用途 |
| --- | --- | --- |
| `INSTALL_TRIAL_QUOTA_MINUTES` | 15 | 单券累计通话分钟数 |
| `INSTALL_TRIAL_VALID_DAYS` | 14 | 自签发起有效天数 |
| `INSTALL_TRIAL_MAX_SESSION_SECONDS` | 300 | 单次最长秒数 |
| `INSTALL_TRIAL_MAX_COST_YUAN` | 3 | 单券累计估算成本上限，人民币元 |
| `INSTALL_TRIAL_MAX_SEARCHES` | 15 | 单券累计联网搜索次数 |
| `INSTALL_TRIAL_ISSUES_PER_IP_DAY` | 2 | 每个地址北京时间每日领取数 |
| `INSTALL_TRIAL_ISSUES_PER_IP_MONTH` | 5 | 每个地址滚动 30 天领取数 |
| `INSTALL_TRIAL_SITE_ISSUES_PER_DAY` | 100 | 全站北京时间每日领取数 |
| `INSTALL_TRIAL_SITE_MINUTES` | 300 | 全站每日通话分钟数，含在途预占 |
| `INSTALL_TRIAL_MAX_CONCURRENT` | 3 | 全站安装试用并发通话数 |
| `INSTALL_TRIAL_HOURLY_CONNECTS` | 20 | 单券滚动一小时建连数 |


### WebSocket `/v1/realtime`

查询参数 `model` 必填，否则握手被拒。`user` 可选，最长 128。全进程同时会话默认 10，每个密钥默认 5，超出 429。单场最长 1 小时；体验会话按 `TRIAL_SECONDS`。正式与官网会话空闲 90 秒关闭，安装试用会话空闲 60 秒关闭。

客户端发来的文本消息都是 `{ action, ... }`。连接后除 `ping` 外必须先 `attach_session`。`src/session.ts` 的 `onText` 接受：

| action | 作用 |
| --- | --- |
| `attach_session` | 进入会话。`delegation.type` 为 `none`、`server` 或 `client`。体验会话忽略委派和文件 |
| `session.update` | 人设、指令、工具。`persona.name` 会同步更新换声提示词中的自称（不写死 `Vivic`）。过长指令会失败。`session.cards` 控制内置推卡工具 `show_card`。服务端初始为开启，省略则保留当前设置。OpenClaw 语音插件默认显式传 `true`，配置 `cards: false` 时传 `false` 关闭推卡。句中 `[cue:...]` 板书标记默认自动剥离并推送；可选布尔值 `session.cues`（别名 `session.marks`）显式传 `true` 时额外在系统提示词注入标记写法并兼容 `{{...}}`，传 `false` 关闭标记提取，显式传参后 `session.updated` 回传 `cues` 与 `marks` |
| `change_voice` | `voice_name` 为合成音色标识，最长 128。插件在握手时使用网关配置的 `speaker` 设置音色 |
| `media.mode` | `binary_protocol: "tagged-v1"` 时，二进制帧第一字节为 0 才当作音频。视频帧被丢掉 |
| `media.configure` | 输出采样率只允许 48000、24000、16000 |
| `media.output.configure` | 音量、语速 |
| `client_context.update` | 时区。非法时区会被拒绝。清空时回到 `Asia/Shanghai` |
| `mic_state` | `enabled: false` 时仍接收音频，但当成静音 |
| `ping` | 服务回 `pong` |
| `playback.chunk.completed`、`playback.completed`、`playback.stopped` | 播放回执，用于打断后截断已说出的内容 |
| `conversation.item.create` | 补工具结果等 |
| `response.create` | 工具结果提交后让助手接着回答，必须带 `response.call_ids`（已提交结果的工具调用编号），否则报 `invalid_public_request` |
| `session.thinking.append`、`session.commentary.append`、`session.instructions.append` | 追加委派过程中的文字 |
| `session.delegation.submit`、`session.delegation.list`、`session.delegation.cancel` | 后台任务 |
| `session.files.attach` | 把已上传的文件挂到会话 |
| `video.state`、`video.stream_focus` | 收到后不做任何事 |

二进制帧是 16 kHz、16 位、小端、单声道 PCM。默认下行 48 kHz PCM。

服务发出的主要动作：`session_attached`、`session.updated`、`voice_changed`、`media.configured`、`media.output.configured`、`client_context.updated`、`input.speech.started`、`input.speech.stopped`、`input.transcript.updated`、`input.transcript.done`、`output.transcript.updated`、`output.transcript.checkpoint`、`output.transcript.done`、`response.audio.started`、`response.audio.context`、`response.audio.done`、`response.audio.stop`、`response.card`、`response.cue`、`response.cue.cut`、`response.interrupted`、`response.ended`、`response.function_call_arguments.done`、`response.done`、`session.delegation.*`、`session.files.attached`、`conversation.item.created`、`pong`、`error`。字段以 `session.ts` 里对应的 `emit` 为准。MOSS 原文里有、这里没列出的动作，服务会回 `unsupported_action`。

本版语音插件按句保存普通口播，要求 `vivic-live` 支持 `response.audio.context.char_offset` 和 `output.transcript.checkpoint`。一句的最后一个音频块在 `response.audio.context` 的 `data.char_offset` 中给出该句在可见转写中的 UTF-16 结束偏移，可直接用作字符串切片的右边界。如果发出音频块后才得知该句合成结束，服务通过 `output.transcript.checkpoint` 补发同一 `run_id`、`turn_id`、`chunk_id` 的 `char_offset` 和累计 `audio_ms`。手机回执确认音频连续播至该块后，插件才能在挂断时保存对应前缀。

发布时先升级默认线上和自建的语音服务。用本版插件验证两句普通口播，手机只确认播完首句就挂断，检查聊天历史恰好保留第一句。验证通过后再升级插件或发布一键安装包。

`response.card` 的 `data` 含 `run_id`、`turn_id`、`card_id` 和 `card`。前两个编号与本轮语音一致，`card_id` 标识这张卡片。客户端可立即展示，无需发送 `response.create`。`card` 含最长 40 字的 `title`、可选图标名 `icon` 和 1 到 4 个 `blocks`，序列化后最多 6144 字节。组件字段沿用 Vivic Space 的 `cardBlockSchema`，支持 `text`、`sentence`、`stats`、`countdown`、`progress`、`stages`、`list`、`table`、`links`。客户端必须用纯文本渲染所有文字字段（`textContent`），图标按名称查表，链接只放行 `http`/`https`。

按句板书标记通道默认开启：模型在句首或句中输出的 `[cue:动作:参数]`（大小写不敏感前缀 `[cue:`，字符集 `[A-Za-z0-9_ .:=,#+@-/>]` 并自动归一全角 `，`、`：`、`→`，最长 96 字符；显式设置 `session.cues: true` 或 `session.marks: true` 时额外支持 `{{...}}`）在切句前被剥离，不会送入语音合成或出现在字幕中；对应音频块下发前推送 `response.cue`（`run_id`、`turn_id`、`seq`、`cue`、`cues`、`offset`、`char_offset`、`chunk_id`、`audio_ms`，其中 `offset`/`char_offset` 为可见纯文本 UTF-16 字符偏移）。若该轮已下发过标记且被用户打断或播报失败，紧随 `response.interrupted` 推送幂等的撤回事件 `response.cue.cut`（`run_id`、`turn_id`、`kept_seq`、`revoked`、`heard_audio_ms`、`char_offset`、`exact`，不含 `cue`/`cues` 字段）；收到客户端 `playback.stopped` 精确播放进度后会补推一次 `exact: true`，会话历史仅保留 `seq <= kept_seq` 的 `[cue:...]` 已展示标记，长期记忆与后台任务上下文自动剥离标记。

### 环境变量

来自 `src/config.ts`、`src/server.ts`、`src/trial.ts`。未写默认的表示空着就用右边那一列。

| 变量 | 默认 | 作用 |
| --- | --- | --- |
| `PORT` | 18790 | 监听端口 |
| `HOST` | 127.0.0.1 | 监听地址 |
| `LIVE_API_KEYS` | 空 | 逗号分隔的正式密钥。对外必须设 |
| `LIVE_DEV_OPEN` | 非 1 | 设为 `1` 且没有任何密钥且只绑本机时，跳过校验 |
| `LIVE_MAX_SESSIONS` | 10 | 同时会话上限 |
| `LIVE_MAX_SESSIONS_PER_KEY` | 5 | 每个密钥的同时会话 |
| `LIVE_ALLOWED_ORIGINS` | 空 | 额外允许的浏览器来源，逗号分隔 |
| `LIVE_ASR_PROVIDER` | volc | `volc`、`deepseek`、`local` 或 `bailian` |
| `DASHSCOPE_API_KEY` | 空 | 百炼语音识别密钥，选择 `bailian` 时必填 |
| `LIVE_BAILIAN_ASR_MODEL` | `fun-asr-realtime` | `fun-asr-realtime`（0.00033 元/秒）或 `paraformer-realtime-v2`（0.00024 元/秒），其他值会导致启动失败 |
| `LIVE_BAILIAN_VOCABULARY_ID` | 空 | 可选的百炼热词表 ID |
| `VOLC_ASR_API_KEY` | 否则用 `VOLC_API_KEY` 或 `VOLC_TTS_API_KEY` | 火山识别密钥 |
| `VOLC_ASR_RESOURCE_ID` | `volc.seedasr.sauc.duration` | 火山识别资源 |
| `VOLC_ASR_URL` | `wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_async` | 火山识别地址 |
| `LIVE_ASR_END_WINDOW_MS` | 500 | 静音多久算一句结束 |
| `LOCAL_ASR_URL` | `ws://127.0.0.1:6006` | 本机识别 |
| `LIVE_TTS_PROVIDER` | volc | `volc`、`deepseek` 或 `local` |
| `VOLC_TTS_API_KEY` | 否则用 `VOLC_API_KEY` | 火山合成密钥 |
| `VOLC_TTS_RESOURCE_ID` | `doubao-seed-tts-3.0` | 火山合成模型/资源（支持 `VOLC_TTS_MODEL_ID` 覆盖；仅显式设为 `seed-tts-2.0` 时走旧版 SSE） |
| `VOLC_TTS_URL` | `https://voice.cn-beijing.volces.com/api/v3/text-to-speech` | 火山合成地址（3.0 自动拼接 `/{voice_id}/streaming`） |
| `LIVE_TTS_SPEAKER` | 火山默认 `multi_female_vv_v3_uranus_bigtts`；DeepSeek 默认 `stella`；本机默认 `0` | 默认音色（兼容自动映射旧版 2.0 音色 ID） |
| `LOCAL_TTS_URL` | `http://127.0.0.1:6007` | 本机合成 |
| `LIVE_LLM_PROFILE` | 基址像 DeepSeek 时为 `deepseek`，否则为 `openai-compatible` | 推理后端档案：`deepseek`、`openai-compatible` 或 `sglang`（详见 [local-inference.md](local-inference.md)） |
| `LIVE_LLM_BASE_URL` | `sglang` 为 `http://127.0.0.1:30000/v1`，否则 `DEEPSEEK_BASE_URL`，再否则 `https://api.deepseek.com` | 对话接口，要兼容 OpenAI 的写法 |
| `LIVE_LLM_API_KEY` | `sglang` 默认空，否则 `DEEPSEEK_API_KEY` | 对话密钥。`sglang` 档案及本机回环地址可以不设 |
| `LIVE_LLM_MODEL` | `deepseek` 为 `deepseek-flash`；`sglang` 留空时启动探测 `/v1/models`；其余用 `DEEPSEEK_MODEL` | 模型名 |
| `LIVE_LLM_EXTRA_BODY` | `deepseek` 为 `{"thinking":{"type":"disabled"}}`，否则 `{}` | 合并进每次对话请求的 JSON |
| `LIVE_LLM_FIRST_TOKEN_TIMEOUT_MS` | `sglang` 为 `15000`，其余不设 | 首字响应超时（毫秒，`0` 关闭） |
| `LIVE_LLM_REQUEST_TIMEOUT_MS` | `sglang` 为 `60000`，其余不设 | 单次请求总超时（毫秒，`0` 关闭） |
| `LIVE_LLM_IDLE_TIMEOUT_MS` | `20000` | 流式读取空闲超时（毫秒，`0` 关闭） |
| `LIVE_LLM_TOOL_MODE` | `sglang` 为 `auto`，其余 `native` | `native`、`auto`（失败一次自动降级并记日志）、`prompt`（提示词约束 `<tool_call>`）或 `off` |
| `LIVE_LLM_TOOL_FALLBACK` | `prompt` | `LIVE_LLM_TOOL_MODE=auto` 降级时的目标模式：`prompt` 或 `off` |
| `DEEPSEEK_API_KEY` | 空 | 同时用于对话（在上面没设时）和 DeepSeek 的识别、合成、搜索 |
| `DEEPSEEK_TOOLS_BASE_URL` | `https://api.deepseek.com` | DeepSeek 工具接口 |
| `DEEPSEEK_BASE_URL`、`DEEPSEEK_MODEL` | 空 | 上面两个 LLM 变量的后备 |
| `LIVE_SEARCH_PROVIDER` | `sglang` 固定为 `off`；其余有 DeepSeek 密钥时用 deepseek，否则看博查、Tavily，最后是 bing | `deepseek`、`bing`、`bocha`、`tavily`、`off` |
| `BOCHA_API_KEY`、`TAVILY_API_KEY` | 空 | 对应搜索 |
| `LIVE_USAGE_LOG` | `logs/usage.jsonl` | 用量日志 |
| `LIVE_DATA_DIR` | `data` | SQLite 和上传文件 |
| `LIVE_TRANSCRIPT_LOG` | 不写 | 调试用，会把带正文的事件追加到这个文件 |
| `TRIAL_SECONDS` | 180 | 单次体验秒数 |
| `TRIAL_PER_PERSON` | 0 | 0 表示每人每天不限 |
| `TRIAL_SITE_MINUTES` | 300 | 全站每天体验分钟 |
| `TRIAL_MAX_CONCURRENT` | 4 | 同时体验路数 |
| `TRIAL_ORIGINS` | `https://vivic.edsionc.top,https://edsionc.top,https://www.edsionc.top` | 允许领体验令牌的网页来源 |

火山识别、火山合成、以及非本机对话，缺了对应密钥时进程启动即退出。

## 文档和代码不一致

- `plugins/replies/README.md` 写了 `message_sending` 钩子；`lib/hooks.js` 只注册了 `reply_payload_sending`。
- 安装向导不设置 `allowPromptInjection`，回答插件 README 要求设置。
- `plugins/voice/README.md` 和 `package.json` 写 OpenClaw 2026.9.5；其余插件声明 2026.11.7；安装向导要求 2026.11.10。
- `plugins/space/README.md` 写：聊天里的 `vivic_card` 只向所有者私聊开放，群聊和频道写不了卡。`plugins/space/lib/tools.js` 只在测评会话（键以 `agent:main:vivic-eval:` 开头）里做了私聊和主人判断。普通会话仍会注册这个工具。非主人的限制是不能改刷新来源、不能设直接发送按钮（`lib/cards.js`）。
- `plugins/space/lib/server.js` 的健康检查版本是 `0.1.0`，插件 `package.json` 是 `0.1.2`。健康检查里的应用名是 `vivicloud`。
- `server.ts` 读 `src` 上一级的 `web/index.html` 当首页。仓库里只有 `services/vivic-live/test/web/index.html`，没有 `web/index.html`。不设置密钥直接打开首页时，测试页会 404。
