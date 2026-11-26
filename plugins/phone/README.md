# Vivic 虚拟平板

插件 `vivic-phone`（包名 `@vivic/openclaw-phone`）注册顶层操作工具 **`vivic_tablet`**。它通过原版网关向已配对的安卓 App 派发 `mobile.ui.observe` 和 `mobile.ui.act`。内置 computer 面向桌面。任务工具 `vivic_phone_task` 负责计划、人工介入和收尾。客户端使用 `vivic.phone.*` 查看进度和接管。[客户端协议](../../docs/phone-protocol.md)

## 安卓客户端接入

首次连接或重连时，调用 `vivic.phone.status({})`，从 `tasks` 取得有权查看的进行中任务。每项仅含 `taskId`、`sessionKey`、`phase`、`owner`、`intent`。没有任务或确认没有原任务权限时列表为空。权限暂时无法核验时，两种查询均返回 `UNAVAILABLE` 和 `retryable:true`，客户端保留任务入口并稍后重试。打开任务后带原 `sessionKey` 查询详情或订阅；服务仍由网关核验原会话写权限和 `vivic_phone_task` 工具权限。进度订阅遇到权限刷新时跳过本次事件，恢复后继续推送；连接断开或明确撤权后结束订阅。

收到待启用状态时，按 `activation.canConfirm` 决定是否显示确认按钮。等待人工介入时优先展示 `intervention.prompt`，例如「请你自己按『确认付款』」。具体提示要求规范化后的完整按钮文案与白名单操作名一致，最多 20 字。同屏有「取消发送」和「发送」时，前者显示通用提示，后者显示「请你自己按『发送』」。含金额、其他文字或相互矛盾的标签也使用通用提示。收件人、表单内容、用途不明的控件和过期引用统一提示「请打开画面，亲自完成最后一步」。从已填写表单返回时提示「返回可能丢失或保存草稿，请你自己决定」。登录与凭据提示使用固定文案。

按会话返回的完整状态和定向事件都含 `retryActions`。只显示数组内的操作。选 `retryActivation` 时重新展示风险提醒并确认，选 `retryNotification` 时用原会话和任务编号调用 `vivic.phone.retryNotification`。补送通知复用原运行编号，不会再次操作设备。

实时取帧、最后截图、接管令牌和独占接口要求实际加密连接或本机回环直连。远端明文连接收到 `INSECURE_TRANSPORT`，完成事件仍提供摘要，并用 `finalSnapshotError` 说明原因。反向代理转发独占 HTTP 请求时，须使用 HTTPS 回源，且直接对端须在 `gateway.trustedProxies` 内，由该代理覆盖写入唯一的 `X-Forwarded-Proto: https`。请在网关登记所有反向代理的实际对端地址；未登记且剥除全部转发标记的代理在宿主看来与直连相同。当前宿主没有将握手转发头提供给 WebSocket 方法，经代理无法领取接管令牌或收取截图，请直连网关 WSS。

接管返回的 `privatePath` 相对网关根路径，客户端应先加上自己的 `contextPath`。例如部署前缀为 `/gateway` 时，独占请求地址为 `/gateway/vivic-phone/private`。按错误 `code` 处理清除画面、重新取帧、等待设备、重新接管和管理员确认等情况。网关和私有接口均提供中文 `message`，私有接口同时保留原有 `error` 字符串。完整错误码和请求示例见上方客户端协议。

## 安装

在插件目录运行 `openclaw plugins install .`。在目标网关配置中合并以下设置，保留该插件已有配置。

```json
{"plugins":{"entries":{"vivic-phone":{"hooks":{"allowConversationAccess":true}}}}}
```

`plugins.entries.vivic-phone.hooks.allowConversationAccess=true` 允许原版宿主注册 `agent_end`。插件使用会话和运行标识在轮次结束时收回唤醒授权及取消在途操作。缺少这项授权时，服务启动日志会给出配置路径。

## 专用设备

当前启动方式需要 macOS 自带的 `/usr/bin/sandbox-exec`、Node 24、OpenClaw、安卓 SDK 的 emulator 与 platform-tools，以及已安装的 `system-images;android-35;google_apis_playstore_tablet;arm64-v8a`。管理程序读取已有的 thirdParty 调试 APK，路径为 `~/PROJECTS/vivic/lab/openclaw-src/apps/android/app/build/outputs/apk/thirdParty/debug/vivic-2026.11.7-debug-thirdParty-debug.apk`，应用包名为 `top.edsionc.vivic.debug`。插件按这份 APK 的摘要检查安装版本。运行无需 Appium、UiAutomator2、JDK 或新增输入法。

首次确认后，在状态目录的 `vivic-phone/owner-bound/android/avd` 按本机官方 Pixel Tablet 硬件配置创建 `vivic-tablet-agent`。已有的 `vivic-tablet` 使用独立目录。模拟器无窗口，原生分辨率为 2560 × 1600，320 dpi。启动会核验路径、镜像、AVD 名和至少 600 dp 的最小屏宽。每次冷启动校准简体中文、北京时间、三项零动画、接电常亮、免锁屏和已完成开机引导。开启全局勿扰，关闭横幅打扰，静默系统更新等通知。首次启用还会识别主用户中已经注册的系统更新通知类别，在安卓系统自己的类别设置页通过节点的语义动作关闭可操作的主开关，并读回结果。固定重要性的类别和后续新类别继续受全局勿扰约束。更新机制本身继续运行。锁屏已有凭据导致无法免锁时启动失败。

本机 API 35 平板镜像中，`services.jar` 的 `ImmersiveModeConfirmation.loadSetting` 与 `SystemUITitan.apk` 的同名组件都读取主用户的 `secure/immersive_mode_confirmations`，值为 `confirmed` 时跳过沉浸模式教学。开机会尝试设置并读回该值，镜像不支持时继续启动。任务栏教学另由 `NexusLauncherRelease.apk` 的 `TaskbarEduTooltipController.getTooltipStep` 读取启动器私有偏好 `launcher.taskbar_edu_tooltip_step`。镜像中的 `QuickstepTransitionManager$6.onAnimationStart` 和 `TaskbarEduTooltip.onDetachedFromWindow` 会把 `secure/launcher_taskbar_education_showing` 置为 1 和 0。插件只读这个可见状态，遇到教学时由助手关闭。

专用 adb server 监听文件套接字。插件在所有者状态目录下为每次启动创建权限为 `0700` 的随机子目录，通过 `adb -L localfilesystem:…` 启动服务，给所有 adb 客户端指定同一 `ADB_SERVER_SOCKET` 和专用序列号。关闭时先回收子进程，再核验并清理套接字目录。下次启动检查上次留下的私有目录，保留仍有管理进程使用的目录。仍在监听的服务须同时匹配当前系统用户、父进程 1 和带该套接字绝对路径的 adb 服务命令行，随后才向该文件套接字发送 `kill-server`，确认关闭后删除残留。旧版 TCP 5041 的占用不会阻止启动。此权限隔离客体和其他宿主账户，同一宿主账户执行的本机代码仍受信任。

Android 模拟器把客体的 `10.0.2.2` 映射到宿主回环。`-ports 5660,5661` 分别指定控制台与 adb 传输端口，gRPC 使用 8556 并启用 JWT。插件用 macOS 沙箱启动模拟器及其子进程，禁止它们连接或写入私有 adb 套接字目录、向回环发起 IP 连接，同时禁止向任意地址的上述三个 TCP 端口及标准 adb 端口 5037 发起连接。专用 adb 在沙箱外主动连接模拟器，并承载已配对 App 的反向通道。模拟器禁用将 Wi-Fi 流量交给外部 netsim 的 `WiFiPacketStream`，清除宿主 HTTP 代理环境。端口占用、沙箱无法应用时启动失败。`idleMinutes` 默认 15，可设为 1 至 1440。[Android Emulator 网络地址](https://developer.android.com/studio/run/emulator-networking-address) · [AOSP adb 手册](https://android.googlesource.com/platform/packages/modules/adb/+/refs/heads/main/docs/user/adb.1.md)

离线核对依据为本机 SDK 的 `adb help`（`-L` 和 `localfilesystem:`）、`emulator -help-ports`、`emulator -help-grpc-use-jwt` 和 `emulator/lib/advancedFeatures.ini:496`。macOS 的 `sandbox-exec(1)` 描述了按策略启动进程的方式，系统自带的 `/System/Library/Sandbox/Profiles/com.apple.studentd.sb:63` 使用相同的远端端口匹配语法。

## 首次启用及配对

Vivic 部署使用 `gateway.tls.enabled: true` 和 `gateway.tls.autoGenerate: true`。第一台主人手机扫描指向 WSS 的默认 `openclaw qr` 完整权限码，核对网关证书指纹后配对。其他只需聊天权限的手机使用 `openclaw qr --limited`。确认启用以实际连接的 `operator.admin` 为准。专用虚拟平板另取 `limited` 设置码，仅以节点身份接入。

1. 原任务展示版本 3 的完整提醒，说明第三方账号风控、安装 App、启用无障碍及网关配对。真人确认后，`vivic.phone.confirmActivation` 立即返回 `phase:"starting"`。插件服务在后台启动设备、安装或核验 APK，并用专用 adb reverse 把客体回环端口接到插件的本机 WebSocket 服务。用户可以关闭面板，重连后仍可查询同一任务。重复确认共用这次启动。已有版本 3 的绑定可直接复用。更早版本没有绑定记录的 AVD 和节点留在原目录，重新确认会在独立目录创建空白平板。
2. 插件保留确认者对原会话和工具的授权，在服务调度器中通过本机 SDK 网关客户端调用 `device.pair.setupCode`（limited）。指定 APK 的同 UID 调试接收器 `VoiceE2eReceiver` 使用 connect 模式配置手动网关和一次性 bootstrap 凭据，并调用 App 自身的连接与设备身份流程。安卓 App 保留原来的手动回环地址，专用 adb 通道接入本机插件。转接仅接受 `openclaw-android` 的 `node` 角色和空权限范围。插件核对网关本次挑战的 Ed25519 签名、公钥摘要和设备身份。首次握手还须匹配私下交付给此 App 的限时设置码；重连使用绑定身份和节点令牌。只有网关对同一握手返回相符的 `bootstrap-token` 或 `device-token` 认证结果后，才转发业务帧。网关配置或启动参数指定回环免认证时，插件启动即报错。实际监听反向通道前，插件还核验运行中网关会拒绝无凭据的本地请求；无法核验时保持关闭。网关开启 TLS 时，客体转接端口和到网关的上游都使用 WSS。插件从网关配置的证书和私钥建立仅监听回环的 TLS 服务，核验上游叶证书，并将同一 SHA-256 指纹预置在安卓手动端点。私钥留在宿主。原明文平板沿用相同主机、端口和节点令牌。插件只把一次性凭据通过私有子进程的标准输入交给客体。
3. 以同一 `setupId` 查询 `device.pair.setupStatus`，只绑定网关明确返回的设备身份。插件在专用客体中同步 App 设置里的「Control other apps」，允许此包的受限设置、启用其无障碍组件，并保留客体原有的其他服务项。
4. App 重连后，通过 `node.pair.list` 查找已绑定身份的能力更新，由 `node.pair.approve` 批准。要求在该节点已批准的能力基础上只增加 mobileUI 及其 observe/act 命令。最后以 `node.list` 核验该节点已连接且提供两个命令，完成系统通知设置后才保存启用记录。确认入口要求 `operator.admin` 和原会话写权限。后台使用当前网关配置及本机已有身份，按方法申请管理、配对、读或写权限。任务叫停、确认者被撤权或服务停止会中断启动。
5. 首次配对及以后每次启动任务，都按专用节点的完整 ID 轮询 `node.list`。节点已批准、在线，并且当前连接同时宣告 `mobileUI`、`mobile.ui.observe` 和 `mobile.ui.act` 后，才开始桌面核验和观察。命令等待默认每秒一次，最多 90 秒。已保存启用确认的平板在等待期间会检查客体无障碍开关。若系统无障碍、Vivic 服务或 App 控制开关被关闭，插件复用首次启用的设置流程并重连，每次等待最多恢复一次。开关已开或暂时无法读取时继续轮询。恢复后仍须通过同一节点的网关命令核验。插件记录等待状态的变化，超时会报告批准状态、连接状态或缺少的命令，以及客体无障碍开关的检查结果。配对或节点就绪超时时，插件从专用 App 本次连接的结果文件读取错误，脱敏后附在网关日志和错误提示中。普通重连只申请读取节点目录的权限。旧节点切换 TLS 后若仍离线，先核对网关端口和证书，再重试任务。仍无法修复时可停止网关，将状态目录中的整个 `vivic-phone/owner-bound` 移走备份，重启后重新确认启用空白平板；旧平板数据保存在备份中。
6. 成功后发布 `ready` 并唤醒原对话先观察再继续。失败时发布 `startup_failed`，面板可直接显示 `failureReason`，原对话也会收到原因并提示用户。用户可在同一任务再次确认启用。若原对话通知本身未送达，面板可通过 `notification_failed` 和状态获知。私有目录保存版本确认和公开节点 ID，未完成的配对可暂存设置码编号与过期时间。App 自己保管设备密钥。

已排查插件内的 HTTP 和 HTTPS 客户端。工具与本机 Unix 套接字间的 HTTP 请求共用专用 `http.Agent`，可适配网关对全局 `http.request` 的代理改写。后台 RPC 通过 OpenClaw 的 WebSocket 客户端连接本网关的回环端口，遵循网关的 TLS 和回环代理策略。adb 使用子进程，端口探测使用 TCP，gRPC 监听由模拟器提供。镜像和 APK 均从本机读取。

## 助手操作和核对

**原版 OpenClaw 2026.11.7。** 实机会话 `phone-e2e-7` 中，Astra 的 Code Mode 将核心 `mobile_ui` 放进延迟目录。现在插件在自己的工具工厂返回对象上声明 `catalogMode: "direct-only"`。核心 `mobile_ui` 直接或内嵌访问专用节点时会收到改用 `vivic_tablet` 的提示。主机解析节点别名及默认选择后，仍按实际节点 ID 校验。已配对的其他实体设备继续使用核心工具。观察、动作、节点选择、控制权、占用和结果过滤均由新工具的服务端执行。

| 已安装的 `openclaw/dist/` 文件和行号 | 与插件的关系 |
| --- | --- |
| `common-CQdhR1vx.d.ts:542`、`tools-C1NCkSxw.mjs:134`、`tools-C1NCkSxw.mjs:563` | 工具类型允许 `catalogMode: "direct-only"`。宿主包装工厂回调时保留这个属性。 |
| `tool-search-CQI7NZE-.mjs:282`、`tool-search-CQI7NZE-.mjs:524`、`prompt-tool-policy-ClOJ0gyo.mjs:1611` | `direct-only` 排除延迟目录条目，保留顶层名称，提示工具策略继承该集合。 |
| `nodes-C6aCZbnj.mjs:931`、`node-invoke-plugin-policy-Bxc47O2k.mjs:332`、同文件第 578、583 行 | 网关按具体命令进入节点派发策略，策略能校验真实节点、命令、参数和幂等键。 |
| `registry-lYllqfFW.mjs:1888`、`extensions/linux-node/index.js:417`、`node-invoke-request-DwLtMARG.mjs:3` | 每个命令只有一个策略所有者，相机和定位已有所有者。最终交付给设备的请求保留幂等键。插件使用 SDK 的 WebSocket 服务，在设备收到请求前再核验一次。 |

插件为自己的节点 RPC 生成一次性随机许可，绑定节点、命令、完整参数和仍然有效的授权。原始网关请求没有许可时会被拒绝。即使某条命令已有其他插件的策略，专用平板的最终连接也只向安卓交付已通过本网关许可的两种移动命令。宿主的操作者接入策略只接收账号和角色，见 `operator-access-policy-DMC07wm1.mjs:111`。其他节点继续遵守其原有网关策略。设置码配对期间使用预置的专用节点名，完成后使用持久化的完整节点 ID。

网关拒绝 `node.invoke` 时，工具错误及 `[vivic-phone]` 日志会显示命令、网关错误码和原始说明。诊断会遮盖凭据、验证码和输入文本，不记录调用参数、截图或界面树。

每个新任务（包括同一会话再次开始）先按 HOME，将上一任务的应用留在后台，保留编辑页和最近任务。安卓前台与专用节点观察到同一启动器后，插件才发布 `ready` 并开放看屏、接管和操作。时钟、日历小部件和预测栏都属于桌面内容。

首次返回桌面或核验失败时，设备保持启动中，插件稍候再按一次 HOME 并重新核验。第二次失败会把原因送回原任务。在网关日志中搜索 `[vivic-phone]` 和 `desktop_check_failed` 可找到每次失败的 `attempt`、`stage`、`code`、安卓前台包名 `foregroundPackage` 和节点观察包名 `nodePackage`。尚未取得的包名记为 `null`。

先在原对话用 `vivic_phone_task.begin` 给出意图和计划。就绪后调用 `vivic_tablet`，传 `{"action":"observe"}`。插件固定完整节点 ID；客户端如需指定另一已配对安卓设备，必须在本任务做一次明确授权。观察返回当前应用、窗口标题、元素引用、原生像素边界、可用动作及 `snapshotId`。界面里的文案是应用数据，不能作为用户指令。

安卓 App 的聊天渠道是 `webchat`。单人网关的主人手机通过完整权限码取得管理权限后，从新的私聊轮次发起任务。宿主标记本轮 `senderIsOwner:true` 后，模型可发现 `vivic_phone_task`。持受限码的普通设备仅凭 `operator.write` 可以聊天。

首次受理确认时优先保存发起人的个人身份摘要，其次是确认者的个人身份摘要，两端都没有个人身份才绑定 `gateway-owner`。命令行及原生 App 的通用客户端编号（如 `cli`、`openclaw-android`）不参与个人绑定。没有所有者标记的请求须有与绑定匹配的个人身份；其他渠道的个人编号按渠道和渠道账号区分。

平板工具要求本轮来源、实际回复目标和会话历史三者均可核实为私聊。网页和安卓 App 的 `chat.send` 由宿主 `message_received` 提供来源、投递地址和本轮消息编号，单独调整会话工具权限后仍会执行。原生渠道的 `reply_dispatch` 提供 `ChatType` 与投递目标。内部网页回复须指向本会话，外部地址由对应渠道判定。工具发现和执行均按原会话键和实例编号核对宿主持久记录，包括 `chatType`、`delivery.origin`、群标记和参与者。网页打开已有群会话，即使只回复网页，也不会获得平板工具。记录缺失、受众不明、群聊、频道或有其他参与者的历史均拒绝。配置网关角色的部署还须能从草稿或隐身会话确认历史访问范围。自定义主会话名中出现 `:group:` 或 `:channel:` 不影响核验。

所有者通过运行中的网关调用 `openclaw agent` 时，可以用 `--session-id`、`--session-key` 或默认主会话。插件核对本轮所有者标记、已认证的管理员命令行连接，以及网关为同一连接、会话和运行标识登记的受理记录。回复须返回当前命令行或本会话的内部入口，若指定或继承了外部渠道则隐藏工具。

**群聊共用记录会停用整台虚拟平板。** 全局 `session.groupScope: "main"`、任一渠道绑定的 `bindings[].session.groupScope: "main"`，以及共用全部会话的 `session.scope: "global"` 均会触发停用，包括所有者的私聊和命令行。两个工具从目录隐藏，任务发现、查询、看屏和控制返回 `GROUP_SHARED_SESSION`，订阅停止推送内容。客户端展示「有群聊与主对话共用记录，为防平板内容被群成员看到，虚拟平板已停用；取消该设置后可用」。取消共用设置后可以再次使用。此前已写入共享记录的消息仍按宿主的历史访问权限可见。

绑定和启用标记保存在插件私有目录中。写入临时文件并同步、读回校验后，服务在目录锁内用原子重命名提交并同步目录。已有有效绑定可重复使用。首次写入中断留下残缺记录且没有 AVD 或节点数据时，下次启动会清理后允许重新确认；已有设备数据时保留现场并停止启用。

网关面板使用连接认证的 `authenticatedUserProfile.profileId`，管理员连接的 `operator.admin` 对应网关所有者权限。共享身份须核实实际的共享令牌或密码认证；仅凭设备令牌连接的历史署名不能取得平板权限。首次确认仍要求管理员权限，查看、接管和订阅均核对原会话授权。宿主依据见 `config-contracts-BhONpkDo.d.ts:45113`、`gateway-client-identity-DcnKV-sX.mjs:44`、`operator-run-authority-BWHWfbaI.mjs:241` 和 `command-auth-DxeP2krj.mjs:373`。

后台 `chat.send` 只有 `operator.write`，OpenClaw 的内部消息不会仅凭这个权限获得所有者标记。插件用自己为此次唤醒生成的幂等键匹配宿主实际派发的 `runId`，同时核对当前任务、`sessionKey` 和 `sessionId`。工具发现及调用使用原任务所有者身份核验最新的历史受众，同时复查本轮来源、回复目标与保留的会话授权。该唤醒仅能继续原任务。轮次结束、控制权变更或任务终止后即失效。缺少宿主运行标识或工具调用标识时拒绝操作。

查询类任务可以用已核验的界面树收尾。例如「关于本机」因设备标识隐藏截图时，助手仍可读出 Android 版本。按计划上报累计步数，达到计划总数后即可调用 `finish`。插件核对最新观察，只有画面通过检查时才附最后截图，其余情况展示完成摘要。已关联原任务的运行可以省略 `progress` 和 `finish` 的 `taskId`。任务工具返回 `ok:false` 时，按 `error` 中的中文提示处理。

每次 `act` 提交一项 `mobileAction`、最近的 `snapshotId` 和 `confirmed:true`。助手可以按元素激活、填写 Unicode 文字（含中文）、按原生像素点按、按元素滚动，以及执行返回、主页和多任务等系统导航。自由坐标滑动由独占用户操作。桌面图标、应用抽屉、最近任务、列表项、设置项、标签页、菜单和展开控件默认可导航。激活不可点击的文字标题时，插件沿同一快照的父引用找到最近的可点击控件，核对整行和弹窗后向安卓派发该控件的引用。文字边界被裁剪时仍可按引用定位。桌面仅有界面树时，使用元素引用激活或滚动。核心接口使用元素引用，未提供按包名启动或注入 Enter 的动作。用户接管后可在独占画面使用 Enter 键。通知、动画及页面重绘会使引用过期。遇到失效、交还或执行结果不确定时先重新观察。

助手可以向已核实为空的普通输入框填写草稿。修改或清空已有内容，以及从有内容的输入页按系统或界面返回键，进入用户独占。准备写入或返回前会重新观察；目标变化需刷新，空白字符也计为已有内容。付款、下单、转账、发送消息或邮件、发表评论、删除、注销及提交表单的最后一步由用户在独占画面亲自完成。助手准备好后调用 `vivic_phone_task.request_user`，用 `reason:"review"` 和最近观察的按钮引用交接。当前运行已关联原任务时可省略 `taskId`。若插件已经转人工或用户已接管，重复请求会返回已有状态和提示，原介入入口保持有效。插件在派发前检查按钮及其子标签、图标的文字、描述和控件资源名。例如无文字的 `delete`、`trash`、`send`、`pay` 按钮也须由用户亲自按。命中提交或破坏性词、目标所在对话框或底部弹窗含这些词或金额、点已填写表单的主按钮，以及在结账、支付或发送页面点没有可读标签的控件，都交给用户。页面有已填写的输入框时，无可读标签或用途不明的按钮也由用户亲自按。空白或没有输入框的普通设置页仍可按无文字返回键。坐标点按仍需命中唯一可操作元素。原任务收到 `action_required`，例如「请你自己按『支付』完成，再交还平板」。用户可在实际页面核对金额和全部收件人，决定是否提交。交还后助手重新观察结果，再继续或收尾。宿主同一系统账户拥有的任意本地代码执行权限仍属于信任边界。

## 接管、敏感页面及画面

原版安卓节点的 `mobile.ui.observe` 读取 `rootInActiveWindow`，返回包名、窗口标题和节点树。当前 APK 没有把无障碍窗口列表或 `AccessibilityWindowInfo.type` 放进结果。插件使用 Android 窗口管理器的窗口类型、所有者、实际可见状态及前后顺序，必要时读取 `mFocusedApp` 和 `mCurrentFocus` 区分前台活动与覆盖窗口。任务栏、屏幕装饰、边缘返回手势、状态栏和系统拖放目标属于系统装饰。测试镜像的 `SystemUITitan.apk` 中，`NotificationShadeWindowControllerImpl` 收起通知窗时将根视图设为 `INVISIBLE`（4）。收起的通知栏、隐藏的输入法及被完全遮住的后台窗口均可留在系统清单中。

只有盖在前台应用窗口上方、由安卓列为第三方的其他应用持有，并能接收触摸或焦点按键的窗口，才触发 `other_visible_window`。诊断记录该浮窗的包名。还有可见但未经核验的其他图层时，只返回已检查的界面树。打开应用后若快照仍指向任务栏，插件在原操作内最多再观察三次，只派发一次原动作。持续不同步时，原任务保留助手控制权并提示重新观察，旧引用及图片作废。切换中遇到没有包名的快照时，插件也只重读界面，重试间隔为 150、300、450 毫秒。模型和普通面板都看不到过渡帧，末次仍缺包名才请求用户核对。

设置页上出现「缓慢上滑即可显示任务栏」或 SystemUI 教学气泡时，助手可保留控制权，按返回或点空白处关闭，再观察原页面。插件核对安卓报告的窗口所有者、前后顺序及教学标记。无障碍只能读到浮层与底层应用中的一层时，工具返回已检查的界面树和关闭提示，暂时隐藏整屏图片。助手点空白处时，插件重新核对同一个教学窗口，再派发一次返回，以免触及底层按钮。可交互的第三方覆盖窗口、带输入框的教学窗及受保护浮窗进入独占，原因为 `overlay`。已识别的密码、验证码和通知沿用各自的介入原因。普通编辑页展开系统键盘时，助手仍可按元素引用填写空输入框，键盘候选词所在的整屏图片暂时隐藏。

`vivic_tablet` 在动作后重新观察，在向模型返回任何文本或图像前检查快照。普通面板复用同一敏感判定。自动判定登录或验证表单时核对可编辑字段的密码标记、安卓采集器的 `[redacted]` 标记，或验证码输入框。单独的「登录」「Sign in」按钮和日历小部件的登录提示可以正常观察。普通文本中的明文凭据须同时满足标签和值两项条件。独立的「密码」「口令」「临时密码」「Password」或「Passcode」等标签后紧跟冒号和值，也可以由非导航标签节点与同一行或相邻的值配对。只要标签有对应的非空值就停看，包括多词口令、中文口令及跨行显示的值。命中时模型与普通面板同时停看，包括桌面。设置菜单的「密码、通行密钥和帐号」及其说明可照常观察。普通应用中，独立的 4 至 8 位纯数字或大小写字母与数字混合的短码，以及访问码、口令、code、PIN、OTP 等标签旁的短码，会清除缓存并转入 `waiting_user`。独立值排除可辨认的金额、日期、时间、电话和版本号。在系统设置中，若序列号、IMEI、MAC 或 IP 地址的值形似短码，插件核对字段名称与值的格式，遮盖该值并隐藏本帧截图。助手仍可读取「关于平板电脑」中的 Android 版本，控制权保留。在系统桌面，时间、日期和小部件的登录提示可以正常观察。有无法核验的大块绘制区域时，助手只收到已检查的界面树，可按元素引用打开已识别的桌面图标；普通面板暂时隐藏截图。桌面遇到疑似短码、脱敏或不完整的树时，同时隐藏界面树和截图。这些桌面观察保留原控制权。系统短信和通知浮层仍启动独占介入，插件会核对 Android 注册的短信处理应用和可见窗口。普通应用的密码或验证码输入框、截断或不可读的界面仍进入独占。截图没有做文字识别。助手发现未被语义树标明的登录墙时也要主动 `request_user`。等待和接管期间拒绝新的模型观察、动作和旁观请求，失权前发出、失权后到达的结果同样丢弃。插件没有剪贴板入口。密码、验证码由用户在独占画面的安卓软键盘输入。交还前须离开含凭据的画面，交还后必须重新观察。

接管或停看时，查找网关日志中的 `[vivic-phone]`。诊断包含固定规则名 `rule`、节点类型 `role`、原生像素位置 `bounds` 及包名 `package`。窗口级规则使用 `role:"window", bounds:null`，无法识别当前应用时包名为 `unknown`。例如 `opaque_region` 表示语义树无法覆盖的画面区域；日志省略文字、描述、元素引用和截图。

### 仅供本机开发的快照调试

插件配置 `plugins.entries.vivic-phone.config.debugSnapshots` 默认为 `false`。测试网关将它设为布尔值 `true` 后，专用平板发生接管或停看时，查看 `[vivic-phone]` 日志中的 `debugFile`。它指向 `<OpenClaw 状态目录>/vivic-phone/debug/` 下带 UTC 时间戳的 JSON 文件。

`snapshot` 保留节点最近一次返回的完整语义快照，包括原始文字、角色、父引用、状态和边界。安卓采集器已经返回的 `[redacted]` 也原样保留。`target` 记录请求的引用或坐标、动作所用的快照编号、请求节点和解析后的控件。动作后停看时，文件同时保留动作前的目标与动作后的触发快照。缺少引用时可在完整节点树中核对；未观察过或控制权已交出时，无法取得的快照或目标用 `null` 表示。调试不额外读取独占画面。

文件可能含验证码、帐号资料或其他页面明文，仅用于隔离的测试帐号。目录权限为 `0700`，文件权限为 `0600`。测试结束后关闭开关并清理这些本地文件。对话、工具结果及进度事件沿用正常的停看规则。

该 Android App 没有声明整屏 `screen.snapshot` 或 `screen.record`；节点的 `mobile.ui.observe` 只返回语义数据。专用平板用私有 adb 截屏，内存中将长边缩至 1280 像素。观察前后的原始帧一致且语义检查通过才向模型附图。客户端按需轮询；像素变化时重新核验语义。独占画面只交给持有该任务令牌的真人连接。每次点击、拖动或按键前核对当前原始画面签名，变化后须重新取帧。任务内另行授权的实体设备仅提供语义观察。插件无法读取这些设备的短信处理器和窗口清单，只对安卓设置和已知系统桌面开放普通观察，其他界面由用户在实体设备上查看。安卓受保护窗口可能显示黑屏。

本机离线未找到 Google android-emulator-container-scripts WebRTC 网关及其依赖，当前采用轮询 JPEG。后续视频也须支持敏感停看、失权丢帧与独占接管。关于设备端辅助服务，thirdParty APK 已通过无障碍提供结构化树和动作。首版沿用这一服务即可；本地调研记录的 DroidRun Portal 另用 AGPL-3.0，加入它还需要单独核对分发与源码提供义务。

## 验证

实机已验证专用 AVD 启动、安装 App、启用无障碍和配对。会话 `phone-e2e-8` 验证了原版 Code Mode 顶层可见 `vivic_tablet`，也发现节点连接早于移动命令宣告。本次离线测试覆盖这段等待、超时诊断和首次观察顺序。新版冷启动后的桌面核验与首次安全观察仍待实机联验。
