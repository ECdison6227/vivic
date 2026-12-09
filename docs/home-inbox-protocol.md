# 帮你看过的消息 · 手机与电视调用约定

手机仅启用 Vivic 自己的通知监听器，保持原版 `notifications.changed` 转发关闭。使用已配对手机的 operator 连接调用网关方法。同一设备的节点连接与 operator 连接共用设备公钥。网关从认证连接读取 `deviceId`，再查本机登记表取得 `userId`。

## 网关方法和权限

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

插件错误码为 `INVALID_REQUEST`（字段或选择无效）、`INVALID`（通知键、焦点或遥控参数无效）、`FORBIDDEN`（设备、用户或目标越权）、`DISABLED`（当前用户禁用电视问答）和 `UNAVAILABLE`（存储、节点、代理或配对条件暂不可用）。网关先检查连接的 scope。问答受理后的错误由回答节点命令传回。

## 安卓系统推送

手机在首次取得或轮换 FCM 地址后调用 `vivic.push.register`。解绑时调用 `vivic.push.unregister`。离线解绑时，安卓端须使旧 FCM 地址失效，重新绑定后登记新地址。两个方法与收件箱写入共用手机身份校验。地址按设备保存在收件箱 SQLite 中，重复登记会更新本机地址。地址被另一台设备占用时返回 `INVALID_REQUEST`。服务帐号路径由 `push.fcm.serviceAccountPath` 指定，默认 `~/.vivic-secrets/fcm-service-account.json`。未配置凭据时只保存登记。

| 时机与接收手机 | `data.kind` | `data.body` 固定正文 |
| --- | --- | --- |
| 定时任务成功且有可见回复，任务未设为 `delivery.mode = "none"` 时发给所属用户的手机，归属未知时发给主人 | `reminder` | Vivic 有一条提醒 |
| 用户回合成功且有可见回复，只发给已登记且离线的发起手机。仅在没有发起设备记录时按会话归属查找离线手机 | `reply` | Vivic 回复你了 |
| 电视的 `vivic.tv.confirm.request` 通过身份检查，目标仍有效，手机打开原通知失败（离线或无应答） | `reminder` | Vivic 有一条提醒 |
| `exec.approval.requested` 或 `plugin.approval.requested`，网关待审批记录绑定了有审批权限的审核手机或发起手机 | `approval` | Vivic 需要你确认一下 |

`chat.send` 从已认证的连接取得本回合的发起设备。电脑等其他设备发起的回合跳过推送，设备记录冲突时也跳过。按会话归属查找时，安卓默认会话 `agent:<agentId>:node-<设备指纹前12位>` 须唯一匹配登记手机。其他会话按宿主记录的人类所有者或创建者匹配 `users[].id`。独立定时任务还可从任务记录的来源会话定位用户。归属未知时，仅定时提醒可以转给最早配对、当前仍有有效管理员权限的登记成年主人。收件人已知但未登记 FCM 地址时跳过。

回合钩子需要 `plugins.entries.vivic-home.hooks.allowConversationAccess=true`。仅处理成功回合的最终可见回复，跳过 `heartbeat`、`NO_REPLY`、空回复和仅有工具调用的回合。发送回复前再次查目标手机的节点连接，已重连或无法确认离线时跳过。定时提醒和审批可以发给在线手机。

FCM 只发送数据消息。以下是回复提醒的完整请求体。

```json
{"message":{"token":"<手机推送地址>","data":{"kind":"reply","title":"Vivic","body":"Vivic 回复你了"},"android":{"priority":"HIGH"}}}
```

三种消息都使用固定标题 `Vivic` 和表中的正文。安卓端决定是否显示通知，在本地设置渠道和标签并去重。网关将每位用户同一 `kind` 的两次发送尝试间隔限制为至少 60 秒，时间保存在收件箱 SQLite 中。电视打开失败仍返回 `UNAVAILABLE`。FCM 确认地址失效时（包括 HTTP 404 且 FCM 错误详情为 `UNREGISTERED`），网关只清理仍与本次发送地址相同的登记。其他错误记录一次，不重试。

## 手机写入和读取

`vivic.inbox.ingest` 要求 `operator.write`。一次请求描述一个安卓通知变化。成功返回 `{"ok":true}`，手机可移出本地待发队列。带 `iconPng` 时回执另含布尔值 `iconStored`，收到 `true` 再记为本包图标已上传；收到 `false` 时在后续普通通知中再带一次图标。电视离线不影响已经提交的收件箱。手机按发生顺序补发。

| 字段 | 约定 |
| --- | --- |
| `change`、`key`、`packageName` | 必填。变化为 `posted` 或 `removed`。`key` 为手机为本次通知分配的不透明随机 UUID v4，更新和撤回沿用首次分配值。包名取自通知来源应用。更新和撤回使用同一用户、包名和键。 |
| `appName`、`postedAt` | 新增和更新必填。名称使用系统应用标签，最长 256 个 UTF-16 单元。时间使用安卓的 Unix 毫秒整数。手机时钟超前网关五分钟以上时需先校时。 |
| `title`、`text` | 普通 `posted` 必填，取不到时传空字符串，每项最多 65536 个 UTF-16 单元。手机先对完整通知判断验证码，再截取。 |
| `masked` | 手机判为验证码、登录、重置或认证链接时传 `true`，仅附来源、时间、键和变化。网关对其他上报再次检查，包括标题、分组名和链接参数。遮蔽条目仅保留 `id,userId,packageName,appName,postedAt,kind:"private",masked:true`。 |
| `isGroup`、`isMessagingStyle`、`conversationTitle`、`category` | 可选。检测到 Android MessagingStyle 时可传 `isMessagingStyle:true`。群聊状态使用安卓的明确标记，无法确认时省略。群名最长 4096 个 UTF-16 单元，通知类别最长 256 个。 |
| `iconPng` | 任一未遮蔽上报可带系统应用图标，含私密、营销、忽略和撤回。建议 96 × 96 像素，传标准 base64 字符串，解码后最多 65536 字节。网关按包名缓存一份。遮蔽上报省略图标。 |

日常上报示例。

```json
{"change":"posted","key":"c7c5270f-3b44-4dea-8306-cfeb72e9dbcd","packageName":"com.cainiao.wireless","appName":"菜鸟","postedAt":1796781600000,"title":"包裹到站","text":"您的包裹已到站，取件码 3-28-1946"}
```

手机已经遮蔽的示例。

```json
{"change":"posted","key":"ed4712b8-916d-41aa-85bb-9835a6091527","packageName":"com.android.mms","appName":"短信","postedAt":1796781600000,"masked":true}
```

撤回只需 `change:"removed"`、`key`、`packageName`，也可沿用安卓上报中的来源及时间字段。撤回会删除整条记录。超过七天的补发直接丢弃。营销上报可补齐图标，同键旧条目保持可见。公开条目转为私密时，电视收到移除通知。

发放、重置或明确给出密码、PIN、访问码、密钥等凭据时，网关整条遮蔽。网关按标题、正文（含通过 `text` 上报的展开正文）的顺序检查。凭据问句之后只要还有非空文本，即使只有一个符号，也整条遮蔽。“今天练习的口令是什么？”位于通知文本末尾且未给出值时，可按聊天处理。会话名和通知类别单独检查敏感内容，不计作回答。手机在上报前还须检查未随请求发送的其他通知文本。[共享遮蔽用例](inbox-mask-cases.json)

“取件码”和“取件密码”都校验标点或字段末尾前的完整值。快递应用可在摘要中保留 3–8 位数字，或由连字符分隔的两至三段数字（每段 1–4 位）。值中夹有空格、字母或其他符号，或同条另有登录、Wi-Fi 等凭据时，网关整条遮蔽。

聊天应用、会话元数据、Android 的 `msg` 类别和 MessagingStyle 都优先走聊天规则。已登记家庭群里询问餐厅推荐或练习口令的消息属于待回复提醒。外卖和快递应用报告接单、配送、退款、退券或改价等实际进度时，网关用固定文字生成摘要。只有明确取消成功才显示“订单已取消”。取消失败后继续配送会显示配送进度，同一通知送达时更新原条目。付款、银行等私密通知只回本人手机。单纯的优惠券到账、会员促销或取消后退券的活动说明会被忽略。[共享分类用例](inbox-classification-cases.json)

**通知键的生命周期**　手机在本地持久保存安卓原始通知键与随机 UUID v4 的对应关系，出手机的 `key` 始终使用该 UUID。包含包名和 `|` 分隔符的安卓键、原始标签或其他格式会得到 `INVALID`。网关可在重启后用同一随机值更新、撤回消息或请手机打开通知。遮蔽条目的 `id` 直接使用这个随机值，数据库只留上述七个字段。普通条目和遮蔽条目互转时，条目 `id` 可以改变。

`vivic.inbox.list` 要求 `operator.read`，参数为 `{}`，返回 `{items:[...]}`，按 `postedAt` 从新到旧排列。每条含 `id,userId,packageName,appName,postedAt,kind`，普通条目另含 `title,text`，遮蔽条目仅另含 `masked:true`。用户编号由网关确定。

## 电视当前用户及摘要

每台登记电视用自己的 operator 连接取得名单，直接选择用户。名单最多六人，`role` 为 `adult`、`child` 或 `guest`，`avatarRef` 首版为 `null`，未登记手机的用户 `pairedDeviceId` 为 `null`。手机可通过 `tvId` 指定电视，家里只有一台登记电视时可省略。当前选择由网关写入 SQLite，网关重启沿用选择。电视切换时清除上一人的画面和问答，在读到新状态后拉取新用户的摘要。儿童、访客、未登记用户均无摘要。

手机和电视在 operator 连接上监听 `plugin.vivic-home.state`（`operator.read`）。每次 `vivic.tv.users.switch` 成功都会广播 `{tvId,userId}`，包括再次选择当前用户。电视按自己的 `tvId` 筛选事件，手机按正在控制的 `tvId` 筛选。重连后用 `vivic.tv.state.get` 读取当前选择。

电视节点声明并处理 `vivic.tv.digest.push({op,item})`。`op` 为 `added`、`updated` 或 `removed`。`item` 只含 `id,kind,appPackage,appName,appIconRef,postedAt,title,body`。待回复条目另有 `confirm:{id,summary}`。新增与更新都按 `item.id` 替换；撤回按 `item.id` 删除，撤回载荷中的标题和正文为空。断线期间的增量不排队，首次打开、重连和切换用户后以完整列表为准。标题和正文只经指定设备的请求应答或节点命令传递。

## 输入焦点和手机遥控

登记电视以 `operator.read` 调用 `vivic.tv.focus.report`。获得焦点时传 `{"focusField":{"fieldSeq":12,"kind":"search","hint":"搜索影片"}}`，失焦时传 `{"focusField":null}`。`fieldSeq` 必须是非负安全整数，`kind` 可选 `text`、`search`、`password`、`number`，`hint` 可省略或传最多 80 个 UTF-16 单元的控件提示。提示较长时，电视可省略该字段；网关收到超长提示会返回 `INVALID`。顶层只接受 `focusField`，输入框对象只接受上述三个字段。多传 `tvId`、已输入的 `text` 等字段会返回 `INVALID`。

网关从认证连接取得 `tvId`，通过插件事件接口以短名 `focus`、权限 `operator.read` 广播 `{tvId,focusField}`。手机监听 `plugin.vivic-home.focus`，按正在控制的 `tvId` 打开或收起键盘，并记下当前 `fieldSeq`。

登记手机调用五个遥控方法时都要带 `tvId` 和 `operator.write`。网关核对在线连接，移除 `tvId`，只向该电视的同名节点命令转发一次，其余字段原样保留。

| 命令 | 参数约定 |
| --- | --- |
| `vivic.tv.key` | `key` 可选 `up`、`down`、`left`、`right`、`select`、`back`、`home`、`playpause`、`menu`、`volup`、`voldown`、`mute`、`mic`。`action` 可选 `down`、`up`、`press`。可选的 `repeat` 是非负 Android Int。 |
| `vivic.tv.text` | `op` 可选 `set`、`commit`、`delete`。三种操作都带字符串 `text` 和原始 `fieldSeq`。密码只在 `commit` 时发送一次。若电视返回 `false`，手机按输入未生效处理。 |
| `vivic.tv.media` | `op` 可选 `play`、`pause`、`seek`。提供的 `positionMs` 是非负整数毫秒，跳转时必填。 |
| `vivic.tv.wifi.list` | 只传 `tvId`，响应为电视返回的扫描结果数组。 |
| `vivic.tv.wifi.join` | `ssid` 为 1 至 32 个 UTF-8 字节，`password` 为字符串，允许空密码。 |

遥控请求含额外字段或字段值无效时返回 `INVALID`。未登记的调用者或目标返回 `FORBIDDEN`，目标离线或节点执行失败返回 `UNAVAILABLE`。文字、Wi-Fi 密码及节点原始错误均不写入插件日志、存储、事件或模型上下文。

## 电视问答、签发设置码和撤销手机

电视生成 `askId`，传当前 `userId` 和文字。方法立即返回受理结果。电视问答只把固定提示词和该用户七天内最近八轮问答交给无会话模型接口。历史存于插件 SQLite。普通聊天列表和历史查询无法读取。模型完成后向发起电视发送一个文字 `delta` 和结束帧。该电视要实现节点命令 `vivic.tv.answer.push`，按 `askId` 拼接 `delta`，收到 `done:true` 结束，失败时另带 `error:"UNAVAILABLE"`。`card` 是可选字段。切走用户时丢弃旧画面的在途回答。

主人手机扫码后调用 `vivic.tv.pair.create`。将响应中的设置码、`wss://<局域网 IP>:<网关端口>` 和 64 位十六进制证书指纹经局域网交给电视。手机和电视在交付时核对二维码的随机数。网关复用 `device.pair.setupCode` 的 `voice-node` 配置，设置码内也含电视解码器使用的 `tlsFingerprint`。若签发器配置优先公布公网、远端或 Tailscale 地址，会返回 `UNAVAILABLE`。电视通过设置码取得 node 和 operator 两种角色，operator 只有 `operator.read` 和 `operator.talk`。

成年用户在电视看到的是家庭登记与网关实际已配对手机的交集。撤销成功后网关移除手机配对，原凭据失效。网关每次按有效的 `operator.admin` 令牌识别主人。登记的成年主人换机后，新手机立即受保护。配置标记 `owner: true` 的手机也受撤销保护。无法确认有效成年主人时，拒绝撤销所有手机。

安卓电视节点另声明 `vivic.tv.key`、`vivic.tv.text`、`vivic.tv.media`、`vivic.tv.wifi.list`、`vivic.tv.wifi.join`。与两条电视推送和一条手机打开命令合计八条，均由插件策略自动进入安卓节点配对与运行时的默认放行表。

## 手机打开原通知

手机在安卓节点命令表中声明并处理 `vivic.inbox.open`。收到命令后核对 `packageName`，按 `key` 找到本机仍在的原通知并执行其打开动作；通知已消失则打开来源应用。用户自己输入回复并按发送。节点成功回空对象，失败使用固定错误信息，日志和回执都省略通知内容。

```json
{"itemId":"0b65d20c-36ec-4de1-8b48-b6303cda5bf7","key":"b4aaebb2-ca14-4311-9ac3-bd45d0933a3d","packageName":"com.tencent.mm"}
```

网关与手机共用遮蔽样例，每项含 `title`、`text` 和布尔期望值 `masked`。[验证码测试样例](inbox-mask-cases.json)
