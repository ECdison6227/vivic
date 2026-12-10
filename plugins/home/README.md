# Vivic 帮你看过的消息

插件 `vivic-home`（包名 `@vivic/openclaw-home`）接收已登记手机的通知。主人可以在手机上查看收件箱，在登记的电视上查看日常摘要和待回复提醒。[手机与电视调用约定](../../docs/home-inbox-protocol.md)

## 一览

- **做什么**　手机通知经过遮蔽、分类和七天清理。登记电视可以读取摘要或发起问答。
- **入口**　`index.js` 注册方法、安卓节点策略与网关服务。设备身份来自已认证的连接。
- **对外接口**　下表列出十五个网关方法。手机可以遥控指定电视。电视向手机报告输入框焦点，摘要、回答和打开通知按设备定向投递。
- **本地跑和测**　在本目录运行 `node --test`。测试经过注册的方法、真实 SQLite 文件和宿主的配对、命令放行与事件代码。
- **常改的地方**　配置和包名在 `openclaw.plugin.json`；通知分类、投影及存储在 `lib/classify.js`、`lib/protocol.js`、`lib/store.js`；问答、电视配对和节点投递分别在 `lib/ask.js`、`lib/devices.js`、`lib/node-policy.js`。
- **依赖与版本**　使用 Node.js 自带的 SQLite 及 OpenClaw 提供的 SDK。已核对宿主 2026.11.10 和 2026.11.13。运行需要 Node.js 24.16 或受宿主支持的更新版本。

## 安卓系统推送

在插件配置的 `push.fcm.serviceAccountPath` 指定 Firebase 服务帐号 JSON，默认读取 `~/.vivic-secrets/fcm-service-account.json`。该帐号需有目标项目的 FCM 发送权限。插件用独立 HTTPS Agent 获取和缓存 OAuth 令牌，提前五分钟刷新。缺少凭据时启动日志提示一次，手机仍可登记和注销。

回合推送使用原版 `agent_end` 钩子。安装向导默认设置 `plugins.entries.vivic-home.hooks.allowConversationAccess=true`，已有部署需核对该配置。

| 时机与接收手机 | `data.kind` | `data.body` 固定正文 |
| --- | --- | --- |
| 定时任务成功且有可见回复，任务未设为 `delivery.mode = "none"` 时发给主人手机 | `reminder` | Vivic 有一条提醒 |
| 用户回合成功且有可见回复，发起设备确认为主人手机且手机离线时发送 | `reply` | Vivic 回复你了 |
| 电视的 `vivic.tv.confirm.request` 通过身份检查，目标仍有效，手机打开原通知失败（离线或无应答） | `reminder` | Vivic 有一条提醒 |
| `exec.approval.requested` 或 `plugin.approval.requested`，主人手机发起，具有审批权限，且在指定审核设备中（如有） | `approval` | Vivic 需要你确认一下 |

电脑发起的回合、心跳、静默回复和空回复均跳过。每种通知在 60 秒内最多发送一次，电视确认与定时提醒共用提醒额度。FCM 只发送数据消息，`data` 包含 `kind`、固定标题 `title: "Vivic"` 和固定正文 `body`，`android.priority` 为 `HIGH`。安卓端设置通知渠道和标签，并决定显示与去重。[手机与电视消息协议](../../docs/home-inbox-protocol.md#安卓系统推送)

审批订阅使用宿主的本机默认连接。在远端模式或指定 `OPENCLAW_GATEWAY_URL` 时，SDK 不授予这条连接本机审批身份，插件会记录提示。订阅期间宿主会把它计作在线审批客户端，即使个别请求没有匹配的手机，这类请求也可能等到超时。

## 网关方法

| 网关方法 | Scope | 参数 → 成功结果 |
| --- | --- | --- |
| `vivic.inbox.ingest` | `operator.write` | 通知变化 → `{ok:true,iconStored?}`。通知键无效返回 `INVALID`。 |
| `vivic.inbox.list` | `operator.read` | `{}` → `{items:[...]}`，仅本人登记手机。 |
| `vivic.push.register` | `operator.write` | `{token,platform:"fcm"}` → `{ok:true}`，登记或更新本人手机的推送地址，最长 4096。 |
| `vivic.push.unregister` | `operator.write` | `{}` → `{ok:true}`，注销本人手机的推送地址，可重复调用。 |
| `vivic.tv.focus.report` | `operator.read` | 登记电视传 `{focusField}` → `{ok:true}`。失焦传 `null`，获得焦点传 `{fieldSeq,kind,hint?}`。 |
| `vivic.tv.key` | `operator.write` | `{tvId,key,action,repeat?}` → 电视按键应答。 |
| `vivic.tv.text` | `operator.write` | `{tvId,op,text,fieldSeq}` → 电视的布尔应答，`fieldSeq` 原样透传。 |
| `vivic.tv.media` | `operator.write` | `{tvId,op,positionMs?}` → 电视媒体应答。`seek` 必须带 `positionMs`。 |
| `vivic.tv.wifi.list` | `operator.write` | `{tvId}` → 电视扫描到的 Wi-Fi 列表。 |
| `vivic.tv.wifi.join` | `operator.write` | `{tvId,ssid,password}` → 电视连接应答。开放网络的密码传空字符串。 |
| `vivic.tv.digest.list` | `operator.read` | `{}` → `{items:[...]}`，登记电视读取主人的日常和待回复摘要。 |
| `vivic.tv.image.get` | `operator.read` | `{ref}` → PNG 的 base64 字符串。只接受该电视当前可见的应用图标引用。 |
| `vivic.tv.confirm.request` | `operator.read` | `{confirmId}` → `{ok:true}`，由主人手机打开原通知。 |
| `vivic.tv.ask` | `operator.read` | `{text,askId}` → `{askId,accepted:true}`。仅登记电视可发起。 |
| `vivic.tv.state.get` | `operator.read` | `{}` → `{tvId}`。仅已配对的主人手机，遥控前取得家里电视的设备指纹；没有登记电视时返回 `NO_TV`。 |
| `vivic.tv.pair.create` | `operator.write` | `{nonce?}` → `{setupCode,url,tlsFingerprintSha256}`。仅已配对的主人手机。 |

电视问答只把固定提示词和主人所有登记电视共用的最近八轮问答（七天内）交给无会话模型接口。历史存于插件 SQLite。普通聊天列表和历史查询无法读取。模型完成后向发起电视发送一个文字 `delta` 和结束帧。

插件错误码为 `INVALID_REQUEST`（字段无效）、`INVALID`（通知键、焦点或遥控参数无效）、`FORBIDDEN`（设备或目标越权）和 `UNAVAILABLE`（存储、节点、代理或配对条件暂不可用）。网关先检查连接的 scope。问答受理后的错误由回答节点命令传回。

## 登记设备

在 `plugins.entries.vivic-home.config` 的 `pairedDeviceId` 填写主人手机的设备公钥指纹。将完成配对的电视指纹加入 `tvDeviceIds`。下面的两个示例指纹须替换为真实设备的 64 位十六进制指纹。

```json
{
  "pairedDeviceId": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "tvDeviceIds": ["cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"]
}
```

从旧版升级不用改配置：没有填 `pairedDeviceId` 时，沿用旧 `users` 中标为主人的手机和群名单。需要电视提醒群聊问题时，可在顶层填写 `notificationGroups`（群名数组）或 `notificationContacts`（群内联系人名称数组）。默认两份名单均为空。只有安卓明确标为群聊并且名称精确匹配时才生成待回复提醒。私聊保留在手机收件箱。

`packages` 可分别设置 `chat`、`private`、`parcel`、`food`、`travel`、`calendar`、`weather`、`appliance` 包名数组。指定某一类会替换该类的默认名单。发放凭据的通知整条遮蔽。凭据问句后面只要还有非空文本，也整条遮蔽。位于通知文本末尾且未给出值的普通问句可继续分类。快递通知的取件码、取件密码只有在完整值符合数字取件码格式时才可保留。电视摘要显示真实订单进度。取消成功或配送异常即使附带退券也能更新摘要，取消失败后继续配送仍显示配送进度，送达时更新原条目。地址、电话、订单号及自由文本均不进入日常摘要。

## 状态与重连

数据库位于网关状态目录的 `vivic-home/owner.sqlite`。电视首次打开或重连时调用 `vivic.tv.digest.list` 读取完整摘要。应用图标按包名保存，未遮蔽的营销或撤回上报也可首次上传。

升级后收件箱和电视问答从空记录开始。只带过主人手机的推送地址。旧库 `inbox.sqlite` 不改动，换回旧版仍可使用，满七天自动删除。

## 手机遥控和电视焦点

登记电视从自己的 operator 连接上报焦点。`fieldSeq` 为非负安全整数，`kind` 取 `text`、`search`、`password`、`number`，可选 `hint` 最多 80 个 UTF-16 单元。网关以 `operator.read` 广播 `plugin.vivic-home.focus`，载荷仅含 `{tvId,focusField}`。其中 `tvId` 取自认证连接。失焦时 `focusField` 为 `null`。

五个遥控方法只接受登记手机和已登记且在线的目标电视。网关移除 `tvId`，通过本机进程内的 `node.invoke` 向同名节点命令转发其余字段，返回电视的应答。按键路径仅读取内存登记表和在线连接。输入文字和 Wi-Fi 密码只随定向命令传送。手机在密码框只发一次 `commit`，并带上焦点事件中的原始 `fieldSeq`。各键、动作及失败处理见[手机与电视协议](../../docs/home-inbox-protocol.md)。

## 节点放行和本机权限

电视在 node 连接声明七条命令：`vivic.tv.key`、`vivic.tv.text`、`vivic.tv.media`、`vivic.tv.wifi.list`、`vivic.tv.wifi.join`、`vivic.tv.digest.push`、`vivic.tv.answer.push`。手机声明 `vivic.inbox.open`。插件通过 `registerNodeInvokePolicy` 的 `defaultPlatforms: ["android"]` 登记这八条命令。两版宿主的 `resolveNodePairingCommandAllowlist` 和运行时放行表都会纳入这些策略，无需手工追加 `gateway.nodes.commands.allow`。显式 `deny` 仍然有效。升级后若旧配对获准的命令比设备新声明的少，重新连接并按宿主提示批准新增命令。

电视以 voice-node 身份配对，operator 连接只有读和通话权限。手机遥控沿用调用者的 `operator.write`，后台投递通过本机回环申请 `operator.write`。这八条节点命令均校验一次性授权、目标和参数。核对主人手机的配对记录时，回环调用申请 `operator.pairing` 和 `operator.admin`，签发设置码时申请 `operator.admin`。

网关核对主人手机的设备指纹、已授予的管理员权限和有效的管理员令牌。签发设置码要求网关启用 TLS，并监听局域网；响应提供局域网 WSS 地址和当前监听证书的 SHA-256 指纹。
