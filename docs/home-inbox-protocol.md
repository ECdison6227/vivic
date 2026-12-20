# 家庭电视与手机推送契约

手机与电视通过已认证的 operator 连接调用网关。同一设备的 operator 与 node 连接共用设备指纹。主人手机由 `pairedDeviceId` 指定，电视清单合并配置中的 `tvDeviceIds` 和本机数据库中的动态登记。

## 配对与状态

| 网关方法 | 权限 | 参数和应答 |
| --- | --- | --- |
| `vivic.tv.pair.create` | operator.write，主人手机须持有有效管理员令牌 | `{nonce?,tvId?}` → `{setupCode,url,tlsFingerprintSha256?,pairingId?}`。传入 `tvId` 时，签发成功后返回本次待配对记录的唯一 `pairingId`。 |
| `vivic.tv.pair.register` | operator.write，主人手机 | `{tvId}` → `{ok:true,tvId}`。立即正式登记，并清理该电视所有待配对记录。可重复调用。 |
| `vivic.tv.pair.revoke` | operator.write，主人手机 | `{tvId,pairingId?}` → `{ok:true}`。带 `pairingId` 时只取消两个标识都匹配的尝试，已过期或已完成也返回成功。省略时撤销该电视的动态登记及所有待配对记录，静态配置继续生效。 |
| `vivic.tv.state.get` | operator.read，主人手机 | `{tvId?}` → `{tvId,tvIds,online,focusField,lanUrls,tlsFingerprintSha256?}`。无正式或静态登记返回 `NO_TV`。 |
| `vivic.tv.focus.report` | operator.read，已登记或待配对的电视 | `{focusField}` → `{ok:true}`。失焦时传 `null`。待配对的新电视首次有效上报即正式登记。 |

`tvId` 是 64 位十六进制设备指纹，不能与主人手机相同。设置码由本机 OpenClaw 以 `limited` 签发。2026.11.13 此档位授予 node 和 operator 两种角色，operator 可读、写、审批、回答问题及使用通话密钥，无管理员权限。手机和电视在交付设置码时核对扫码随机数。局域网监听返回本机 WSS 地址和证书指纹。使用已配置的远程入口或中继时返回签发器的 WSS 地址，设置码含该端点的证书指纹时一并返回，其他情况由系统验证服务端证书。

每次扫码的待配对记录在网关内存中独立保留 5 分钟，到期或网关重启即失效。手机在重配失败时应携带该次返回的 `pairingId` 撤销。焦点上报按已认证连接的设备指纹匹配待配对电视。转为正式登记后，网关清理该电视所有待配对记录，并在重启后保留正式登记。

查询状态时，指定已登记的 `tvId` 即返回该电视的在线状态和焦点，包括离线电视。省略 `tvId` 或传入格式合法的未登记电视指纹时，优先选择首台在线电视，均离线时取登记列表首台。列表先列静态配置，再按登记时间列动态电视，重复项只列一次。

`lanUrls` 是本机网关监听的私有局域网 WSS 地址数组，无可用端点时为 `[]`。`tlsFingerprintSha256` 取自本机网关证书，返回 64 位小写十六进制，无有效指纹时省略。主人手机可经中继取得这些字段，再连接局域网端点并核验证书以使用遥控。

焦点为 `null` 或 `{fieldSeq,kind,hint?}`，其中 `fieldSeq` 是非负安全整数，`kind` 是 `text/search/password/number` 之一，`hint` 最长 80 个字符。上报发布 `plugin.vivic-home.focus` 事件，载荷为 `{tvId,focusField}`，读取权限为 `operator.read`。电视断连、失焦或网关重启后读取的焦点为 `null`。

## 局域网遥控

主人手机须通过局域网直连，以 `operator.write` 调用下列方法，参数均须加上目标 `tvId`。网关通过当前已连接电视的同名节点命令投递，返回电视应答。经公网或受信任代理调用返回 `FORBIDDEN` 和「仅在家中局域网内可使用电视遥控」。

| 命令 | 参数约定 |
| --- | --- |
| `vivic.tv.key` | `key` 可选 `up`、`down`、`left`、`right`、`select`、`back`、`home`、`playpause`、`menu`、`volup`、`voldown`、`mute`、`mic`。`action` 可选 `down`、`up`、`press`。可选的 `repeat` 是非负 Android Int。仅 `action:"up"` 接受可选布尔字段 `canceled`。 |
| `vivic.tv.text` | `op` 可选 `set`、`commit`、`delete`。三种操作都带字符串 `text` 和原始 `fieldSeq`。密码只在 `commit` 时发送一次。若电视返回 `false`，手机按输入未生效处理。 |
| `vivic.tv.media` | `op` 可选 `play`、`pause`、`seek`。提供的 `positionMs` 是非负整数毫秒，跳转时必填。 |
| `vivic.tv.wifi.list` | 只传 `tvId`，响应为电视返回的扫描结果数组。 |
| `vivic.tv.wifi.join` | `ssid` 为 1 至 32 个 UTF-8 字节，`password` 为字符串，允许空密码。 |

遥控请求含额外字段或字段值无效时返回 `INVALID`。未登记的调用者或目标返回 `FORBIDDEN`，目标离线或节点执行失败返回 `UNAVAILABLE`。文字、Wi-Fi 密码及节点原始错误均不写入插件日志、存储、事件或模型上下文。

网关把按麦绑定到发起按键的手机连接及实际接收按键的电视连接。手机断连或按住满 65 秒时，网关经本机回环向原电视发送一次 `{key:"mic",action:"up",canceled:true}`，电视取消这段录音。正常松键和电视断连都会清理监听与定时器。

## 安卓系统推送

主人手机以 `operator.write` 在首次取得或轮换 FCM 地址后调用 `vivic.push.register({platform:"fcm",token})`，地址最长 4096 个字符。解绑时调用 `vivic.push.unregister({})`。两者成功均返回 `{ok:true}`。离线解绑时，安卓端须使旧 FCM 地址失效，重新绑定后登记新地址。两个方法均核对主人手机身份。地址按设备保存在 `owner.sqlite` 中，重复登记会更新本机地址。服务帐号路径由 `push.fcm.serviceAccountPath` 指定，默认 `~/.vivic-secrets/fcm-service-account.json`。未配置凭据时只保存登记。

首次识别某个主人指纹时，当前库没有推送登记才从旧 `inbox.sqlite` 只读查询该设备的地址及审批设置。无论是否命中，检查都会在当前库 `meta` 中留下 `legacy_push_checked:<deviceId> = '1'`。迁入和标记在同一事务中提交。未配置主人时推迟检查，解绑或清理失效地址后保留标记。

| 时机与接收手机 | `data.kind` | `data.body` 固定正文 |
| --- | --- | --- |
| 定时任务成功且有可见回复，任务未设为 `delivery.mode = "none"` 时发给主人手机 | `reminder` | Vivic 有一条提醒 |
| 用户回合成功且有可见回复，发起设备确认为主人手机且手机离线时发送 | `reply` | Vivic 回复你了 |
| `exec.approval.requested` 或 `plugin.approval.requested`，主人手机发起，具有审批权限，且在指定审核设备中（如有） | `approval` | Vivic 需要你确认一下 |

`chat.send` 从已认证的连接取得本回合的发起设备。电脑、电视、未登记手机发起的回合，以及来源缺失或冲突的回合，均跳过回复推送。定时提醒直接使用配置中的主人手机。未登记推送地址或配对已失效时跳过。

回合钩子需要 `plugins.entries.vivic-home.hooks.allowConversationAccess=true`。仅处理成功回合的最终可见回复，跳过 `heartbeat`、`NO_REPLY`、空回复和仅有工具调用的回合。发送回复前再次查目标手机的节点连接，已重连或无法确认离线时跳过。定时提醒和审批可以发给在线手机。

FCM 只发送数据消息。以下是回复提醒的完整请求体。

```json
{"message":{"token":"<手机推送地址>","data":{"kind":"reply","title":"Vivic","body":"Vivic 回复你了"},"android":{"priority":"HIGH"}}}
```

三种消息都使用固定标题 `Vivic` 和表中的正文。安卓端决定是否显示通知，在本地设置渠道和标签并去重。网关将同一 `kind` 的两次发送尝试间隔限制为至少 60 秒，时间保存在 `owner.sqlite` 中。FCM 确认地址失效时（包括 HTTP 404 且 FCM 错误详情为 `UNREGISTERED`），网关只清理仍与本次发送地址相同的登记。其他错误记录一次，不重试。
