# Vivic 家庭电视与推送

`vivic-home` 让主人手机扫码登记电视、查看在线状态和输入焦点，并在家中遥控按键、输入文字、控制媒体或设置电视网络；同时也向主人开放 `vivic_set_timer` 与 `vivic_set_alarm` 工具，经一次性节点授权直接调用手机系统时钟创建倒计时或闹钟。开启安卓推送后，主人手机也能接收定时提醒、离线回复和审批提醒。[网关方法、权限与应答](../../docs/home-inbox-protocol.md)

## 配置

旧配置可直接升级。未填写 `pairedDeviceId` 时，插件沿用 `users` 中标记为 `owner: true` 的手机指纹。旧通知名单和包名规则可留在配置里，插件会忽略它们。

在 `plugins.entries.vivic-home.config` 中填写主人手机的 `pairedDeviceId`。扫码时手机保存这一次返回的 `pairingId`。新电视须在 5 分钟内连上网关并上报焦点（失焦可报 `null`），网关随即保存正式登记。扫码失败时手机用原 `tvId` 和 `pairingId` 取消本次尝试，已有电视仍可使用。主人也可以显式登记电视，或在 `tvDeviceIds` 中配置固定电视。

手机通过 `vivic.tv.state.get({tvId})` 可查看指定电视的在线状态和输入焦点。经公网中继查询时也能取得网关的 `lanUrls` 和可用的本机证书指纹 `tlsFingerprintSha256`，手机可据此在家建立局域网遥控连接。

`push.fcm.serviceAccountPath` 是本机 Firebase 服务帐号文件路径，默认 `~/.vivic-secrets/fcm-service-account.json`。缺少文件时仍可登记手机地址。回合推送需要 `plugins.entries.vivic-home.hooks.allowConversationAccess=true`。FCM 数据消息仅包含类型、固定标题和提醒文字。[安卓系统推送](../../docs/home-inbox-protocol.md#安卓系统推送)

设备登记、推送地址和限频记录保存在网关状态目录的 `vivic-home/owner.sqlite`。首次识别每部主人手机时，插件优先使用当前库的推送登记，缺少登记才从同目录的旧 `inbox.sqlite` 只读迁入该设备的地址和审批设置。先升级、后补主人指纹也能迁入。检查结果按设备记录，解绑或地址失效后重启也不会恢复旧地址。已有 `owner.sqlite` 中的旧表及数据保留，供回退使用。

输入焦点及按麦状态只保存在内存中。运行 `npm --prefix plugins/home test` 可验证网关、设备和推送契约。

## 手机查看与接手浏览器

只连接本机 OpenClaw 受控浏览器的 `127.0.0.1` 调试端口。优先使用插件配置 `browserCdpPort`，其次为环境变量 `VIVIC_BROWSER_CDP_PORT`，默认 `18800`。手机不能指定主机或端口。五个新方法都校验主人手机，只有画面轮询使用 `operator.read`，其余使用 `operator.write`。

- `vivic.browser.handoff.frame` 用 `targetId` 查找页面。页面已关时只读预览可切到最近的普通网页，后续请求使用响应中的实际 `targetId`。用上次的 `seq` 作为 `afterSeq` 轮询，`unchanged` 为真时保留原图。连续 12 秒没有轮询就关闭连接。
- `vivic.browser.handoff.takeover` 传 `active: true` 取得本页、本连接的 `takeoverToken`，初始有效期 120 秒。每次合法输入续期，连续 60 秒无输入、连接断开或传 `active: false` 即失效。
- `vivic.browser.handoff.input` 携带目标和令牌，接受 `tap`、`scroll`、`text`、`key`、`back`、`reload`，每页每秒最多 30 次。点按和滚动用画面内 0 到 1 的相对坐标。付款、发送、删除和提交表单的最后一步都由本人点击确认。
- `vivic.browser.handoff.stop` 关闭指定目标，省略 `targetId` 关闭全部。

## 手机实况

`vivic.context.update` 把本次时间、位置、今日日程和待办整份替换到网关状态目录的 `vivic-device-context.json`，文件权限为 `0600`。只有 `precision: "precise"` 保留街道、坐标与精度，`"city"` 只保留城市和区县，`"off"` 清空所有位置字段。语音和文字对话只读取最近六小时的实况。
