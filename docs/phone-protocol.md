# Vivic 虚拟平板客户端协议

协议适用于手机端和大屏客户端。OpenClaw 网关承载控制请求与任务变更通知。设备显示名称统一为「虚拟平板」。插件标识 `vivic-phone`、工具 `vivic_phone_task` 和网关前缀 `vivic.phone.*` 沿用原名。一个插件实例拥有一台专用虚拟平板，并且同一时刻最多运行一个任务。客户端可先用空参数调用 `vivic.phone.status` 发现当前任务，再用返回的 `sessionKey` 查询原会话。查询以外的网关方法还须指定 `taskId`。查看任何任务和接管均要求已认证的真人操作者连接、`operator.write`、原会话写权限和该会话的虚拟平板工具权限。控制权和帧在服务端校验。

## 首次启用

按会话查询 `vivic.phone.status` 时，空闲和有任务都返回 `activation`。首次 `begin` 创建任务，保留意图与计划，返回 `phase:"awaiting_activation"` 和 `owner:"waiting_user"`。此时设备未启动，客户端展示提醒，不请求画面或接管。下例为有确认权限的连接在原会话查询到的启用状态。

```json
{
  "status": "required",
  "version": 3,
  "canConfirm": true,
  "notice": "虚拟平板供本网关所有者使用。首次启用时优先绑定个人身份，没有个人身份时绑定网关所有者身份。启用后将安装 Vivic 安卓 App，开启无障碍控制，并向本网关配对这台专用平板。在虚拟平板上登录第三方账号可能触发平台风控，导致登录受限，甚至封号。能否与真手机同时在线由第三方平台决定，请自行判断是否启用。"
}
```

在原任务展示服务端返回的完整 `activation.notice`。`activation.canConfirm` 表示当前连接是否具备确认权限。仅在 `status:"required"` 且 `canConfirm:true` 时提供启用按钮，其余等待启用的连接可提示请管理员确认。定向进度按各接收连接返回该值，助手工具没有真人连接，返回 `false`。用户点「我已了解风险，启用虚拟平板」才调用 `vivic.phone.confirmActivation`，传原 `sessionKey`、`taskId`、展示的 `version` 和 `accepted:true`。确认者须使用已认证的真人 operator 连接，具备 `operator.admin` 和原会话写权限。客户端无需提交所有者编号，服务端使用对话与连接的认证身份。首次受理时优先绑定发起人的个人身份，其次是确认者的个人身份，两端均无个人身份时绑定 `gateway-owner`。

Vivic 部署使用 `gateway.tls.enabled: true` 和 `gateway.tls.autoGenerate: true`。第一台主人手机扫描指向 WSS 的默认 `openclaw qr` 完整权限码，核对网关证书指纹后配对。其他只需聊天权限的手机使用 `openclaw qr --limited`。确认启用以实际连接的 `operator.admin` 为准。专用虚拟平板另取 `limited` 设置码，仅以节点身份接入。受限配对手机已有某会话的历史读取权限时，可与其他聊天内容一样读取该会话中的平板结果。

专用节点启用和重连均采用网关的协议。TLS 开启时，安卓手动端点为 `wss://127.0.0.1:<网关端口>`，固定网关叶证书 SHA-256 指纹。显式回环地址的设置码可能省略 `tlsFingerprint`，插件从已核验的本机证书补齐。旧明文绑定优先沿用原节点身份、令牌和数据。

单人网关中的安卓 App 通过操作者连接发起 `webchat` 私聊。网关在本轮授予 `senderIsOwner:true`，或发送者的已验证个人编号与平板绑定匹配时，任务目录提供 `vivic_phone_task`，可以创建任务并使用 `vivic_tablet`。在共享身份的默认配置下，安卓连接须获得 `operator.admin` 才会有所有者标记。设置码配对取得的 `operator.write` 足以聊天。App 的通用客户端编号 `openclaw-android`、节点会话名和历史消息署名 `gateway-owner` 均不能证明本轮的所有者身份。

平板工具要求本轮来源、实际回复目标和会话历史三者均可核实为私聊。网页和安卓 App 的 `chat.send` 由宿主 `message_received` 提供来源、投递地址和本轮消息编号，单独调整会话工具权限后仍会执行。原生渠道的 `reply_dispatch` 提供 `ChatType` 与投递目标。内部网页回复须指向本会话，外部地址由对应渠道判定。工具发现和执行均按原会话键和实例编号核对宿主持久记录，包括 `chatType`、`delivery.origin`、群标记和参与者。网页打开已有群会话，即使只回复网页，也不会获得平板工具。记录缺失、受众不明、群聊、频道或有其他参与者的历史均拒绝。配置网关角色的部署还须能从草稿或隐身会话确认历史访问范围。自定义主会话名中出现 `:group:` 或 `:channel:` 不影响核验。

所有者通过运行中的网关调用 `openclaw agent` 时，可以用 `--session-id`、`--session-key` 或默认主会话。插件核对本轮所有者标记、已认证的管理员命令行连接，以及网关为同一连接、会话和运行标识登记的受理记录。回复须返回当前命令行或本会话的内部入口，若指定或继承了外部渠道则隐藏工具。

**群聊共用记录会停用整台虚拟平板。** 全局 `session.groupScope: "main"`、任一渠道绑定的 `bindings[].session.groupScope: "main"`，以及共用全部会话的 `session.scope: "global"` 均会触发停用，包括所有者的私聊和命令行。两个工具从目录隐藏，任务发现、查询、看屏和控制返回 `GROUP_SHARED_SESSION`，订阅停止推送内容。客户端展示「有群聊与主对话共用记录，为防平板内容被群成员看到，虚拟平板已停用；取消该设置后可用」。取消共用设置后可以再次使用。此前已写入共享记录的消息仍按宿主的历史访问权限可见。

网关面板接受已验证的个人绑定、管理员连接，或以网关共享令牌或密码认证的 `gateway-owner` 操作者连接。查询、订阅、看屏和接管还须原会话授权。已有版本 3 的个人绑定继续有效。更早版本没有绑定记录的数据保留在原目录，重新启用会创建空白平板。

服务受理后立即返回下列字段，客户端显示「正在启动虚拟平板并配对」，停用确认按钮，等待进度事件或重查状态。

```json
{"phase":"starting","owner":"waiting_user","device":"starting","activation":{"status":"starting","version":3,"canConfirm":true}}
```

冷启动、APK 安装和指定节点的配对在后台执行。确认请求超时或客户端断开后，用同一会话和任务标识重查状态。启动中重复确认共用同一后台任务。完成后发布 `ready`，状态变为 `running`、`agent`、`ready`，`activation.status` 变为 `confirmed`。原对话收到继续执行的通知，助手先观察再操作。

首次启用和交还后的后台唤醒沿用原任务所有者的身份核验当前会话历史，并复核本轮来源、投递目标和确认或交还时保留的会话授权。授权绑定原 `sessionKey`、`sessionId`、`taskId` 和本次唤醒的 `runId`，客户端无需提交身份或运行标识。权限限于继续原任务，用户接管或该轮结束后收回。后续所有者消息可通过查询原任务状态继续操作。

启动或配对失败时发布 `startup_failed` 并回到 `awaiting_activation`，面板展示可读的 `failureReason`，原对话收到同一原因并提示用户。明确重试时再提交同一版本的确认。原对话按发起时的会话标识和会话实例定位，同一次通知重试使用同一幂等键。若通知投递失败，面板收到 `notification_failed`，重连后也可读取 `notificationError` 和设备实际状态。设备已就绪时再次确认可补发通知。叫停、取消、用户权限撤销或插件服务停止会中断后台工作。

用户关闭提醒时保留待确认任务，可重新打开，也可叫停或按既有流程二次确认取消。取消后旧按钮失效。首次启用须经管理员确认。登录与提交类动作使用任务内的人工介入入口。启用记录属于本机这一台专用虚拟平板，跨对话、服务重启有效。后续任务复用启用记录。节点重连后保持 `starting`，直至绑定节点获批、在线且网关同时列出 `mobileUI` 和 observe/act 两条命令。默认等待最多 90 秒。已确认启用的平板若在等待期间发现无障碍被关闭，会自动恢复一次并继续等待，期间仍为 `starting`，沿用原就绪期限。超时后，普通任务进入 `stopped`，`failureReason` 说明当前缺项及无障碍开关状态。配对或节点就绪超时时，如果专用安卓 App 已写入本次连接错误，网关日志和错误提示会附上脱敏后的原因。每项新任务先按 HOME，已有应用和草稿编辑页保留在最近任务中。安卓前台与专用节点必须观察到同一桌面。首次返回桌面或核验失败时保持 `starting`，自动重试一次。两次都失败时，`failureReason` 包含最后失败的步骤、错误码及已取得的前台和节点包名。核验通过后才开放取帧和接管。

## 原消息和进度

助手的 `vivic_phone_task.begin` 提供意图与有序计划。客户端在 `originRunId` 对应的原消息下展示任务。准备时显示意图占位，设备就绪后开始取帧。收起时保留标题与当前动作，大图关闭后回到原消息。计划完成数、设备上的当前动作、任务完结是三个独立字段。

原会话已关联当前任务的运行可以连续调用 `progress` 和 `finish`，两者均可省略 `taskId`。其他有权访问的原会话运行可用 `status` 取得任务编号。`completed` 是累计完成步数，允许重复汇报同一数值，最大值为 `plan.length`。全部完成后传 `summary` 调用 `finish`。任务工具的失败结果为 `{ok:false,code,message,error}`，其中 `message` 与原有 `error` 均为同一中文说明。收到 `REQUEST_ABORTED` 时，先重查任务再继续。助手尝试需要用户亲手完成的按钮时，操作返回 `ACTION_REQUIRED`，原任务进入等待介入状态。

桌面的时间、日期、日历登录提示和普通应用的「登录」按钮均可观察。在系统桌面发现无法核验的绘制区域时，`observe` 可以仅返回已检查的界面树；普通取帧返回截图已隐藏的错误，客户端清除上一帧。桌面小部件含疑似码、脱敏文字或无法完整读取时，界面树和截图都隐藏。这些情况保持控制权，可刷新或主动接管。短信和可见通知浮层仍触发独占介入。普通应用中的密码或验证码输入框、疑似短码及不可读区域也触发独占介入。明文值须有独立的凭据标签，例如「临时密码：SpringMorning!」，或非导航标签节点「Password」与同一行或相邻的值。标签对应任何非空值都须停看，包括空格分隔的多词口令。命中时，普通应用和桌面均触发 `reason:"password"`，助手及普通面板同时停看。设置项标题和说明可以正常返回。系统设置中可核实的设备标识若形似短码，`observe` 遮盖该值并继续返回其余界面树，普通面板隐藏本帧截图，控制权保持。

设置页上方的常驻系统装饰、收起的通知栏和隐藏的输入法保持 `owner:"agent"`。打开应用后，无障碍快照短暂指向任务栏时，插件自动重新观察前台应用。若仍不同步，工具提示重新 `observe`，面板清除旧帧，任务继续运行。若快照暂时没有包名，插件同样只重读界面，经过 150、300、450 毫秒最多再观察三次。过渡帧的文字和图片都扣住，最后一次仍缺包名才发出 `reason:"review"` 的人工介入请求。客户端应保持原任务视图。可见但不可交互的其他图层可能使普通帧暂时隐藏。

系统教学浮层出现时保持 `owner:"agent"`。任务栏教学和 SystemUI 教学气泡允许按返回或点空白处关闭。教学与底层应用同时可见且只能核验一层时，`observe` 返回该层的界面树和关闭提示，普通面板隐藏上一帧。关闭后重新观察，即可取得通过检查的新帧。其他第三方应用的可交互窗口盖在前台应用上方、教学浮层含普通输入框或窗口受系统保护时，事件为 `action_required`，原因为 `overlay`。识别出密码、验证码或通知内容时仍使用相应的凭据原因。普通编辑页展开系统键盘时，助手仍可按元素引用填写空输入框，键盘候选词所在的整屏图片暂时隐藏。

打开任务视图时调用 `vivic.phone.status` 并传入原会话的 `sessionKey` 和 `subscribe:true`。此连接随即收到定向事件 `vivic.phone.progress`，每条都携带完整状态、动作类别 `kind` 和版本号。成功完结事件提供 `summary`。有经核验的最后截图时，加密或本机回环直连的订阅收到 `finalSnapshot`。其他订阅只收到摘要、状态和 `finalSnapshotError:{code:"INSECURE_TRANSPORT",message:"…"}`，客户端清空旧帧。仅用界面树完结时，客户端清除旧帧并展示摘要。等待介入时的事件只携带状态与介入入口。每次推送前重新核验权限。权限暂时无法核验时跳过本次事件，保留订阅，核验恢复后从下一次事件继续推送。客户端发现版本号有缺口时可重查状态。连接关闭或明确撤权时结束订阅，`subscribe:false` 主动结束订阅。一条连接同一时刻订阅一个对话。

另有轻量通知 `plugin.vivic-phone.progress`，供未打开视图的客户端发现更新。其载荷示例为

```json
{"taskId":"<任务标识>","revision":4,"kind":"action_required"}
```

`kind` 可能为 `activation_required`、`started`、`ready`、`startup_failed`、`progress`、`action_required`、`control`、`resumed`、`notification_failed`、`completed`、`cancelled`、`stopped`。同一任务的 `revision` 单调递增。收到轻量通知后，客户端以原会话权限读取状态；首次连接、重连或漏序也这样处理。其他会话查询该标识会被拒绝。广播不携带任务正文或图像。处于其他会话的客户端可以只在回到原对话时补查。

```json
{
  "taskId":"<任务标识>", "originRunId":"<启动任务的对话运行标识>",
  "intent":"查看上海的天气", "plan":["打开天气应用","查看上海"],
  "completed":1, "current":"打开应用 示例天气",
  "owner":"agent", "phase":"running", "revision":4,
  "activation":{"status":"confirmed","version":3,"canConfirm":true}
}
```

| 字段 | 客户端处理 |
| --- | --- |
| `device`、`app` | 当前设备可能为 `starting`、`ready`、`stopping`、`off`。已有正常观察时，`app` 标识最近观察的应用。 |
| `nodeId`、`explicitlyAllowedNode` | 前者为专用平板的完整配对 ID，后者仅在用户明确授权另一节点时出现。省略目标的模型调用始终使用专用平板。 |
| `activation` | `required` 时展示当前版本提醒，`starting` 表示已受理确认，`confirmed` 表示该版本启用记录已保存。待启用阶段没有节点 ID 或介入令牌。 |
| `owner` | `agent`、`user`、`waiting_user`。终态以 `phase` 为准。 |
| `phase` | `idle` 表示这个会话没有任务。`awaiting_activation` 表示等待确认或重试，`starting` 表示正在启动、配对或核验前台桌面。等待 ready 后才开放观察、接管与普通帧。其余为 `running`、`completed`、`cancelled`、`stopped`。 |
| `failureReason`、`notificationError` | 分别为启动失败原因、原对话通知投递失败的提示，可直接显示。按钮依据 `retryActions` 展示。 |
| `retryActions` | 按会话查询、定向事件及返回完整状态的方法均提供字符串数组。`[]` 表示当前连接无可重试操作。`retryActivation` 允许管理员重新阅读提醒后调用 `confirmActivation`。`retryNotification` 允许调用同名网关方法。任务发现仍只返回五个摘要字段。 |
| `intervention` | 等待用户介入时返回 `{id,app,reason,nodeId,prompt?}`。有 `prompt` 时直接展示，例如「请你自己按『确认付款』」。按钮交接时，将目标按钮的完整文案做 Unicode NFKC 规范化，去除首尾空白、合并内部空白，英文匹配忽略大小写。只有整句等于固定白名单操作名时才引用完整名称，最多 20 字。按钮文字、无障碍描述和所属子标签提供的非空文案须一致。例如「发送」可提示具体按钮，「取消发送」「不发送」「撤销发送」「Pay Alice」或带金额的文案均使用通用提示。收件人、表单内容、用途不明或只有资源标识的控件、过期引用统一返回「请打开画面，亲自完成最后一步」。从已填写表单返回时提示「返回可能丢失或保存草稿，请你自己决定」。登录和凭据介入使用固定中文提示。原因有 `login`、`password`、`verification_code`、`captcha`、可疑浮层的 `overlay`，以及提交类动作、系统限制观察或无法核验操作时的 `review`。显示「需要采取行动」、具体站点或应用和原因；缺少 `prompt` 时显示 `current`。 |
| `summary`、`finalFrame` | 成功完结提供摘要。有最后截图时附 `finalFrame:true`，加密或本机回环直连的客户端可用同一任务标识调用 `frame` 取得静态图。该字段缺省时只展示摘要。结果文字和表格仍由原对话交付。 |

服务在内存中保留最近 16 项任务。开始下一任务时撤下上项任务的完成截图。过期或服务重启后，入口失效。普通模型观察可包含图片；面板的独占帧通过私有接口传输。客户端可将正常完成摘要保留在原消息，敏感画面禁止缓存。

## 网关方法

首次连接或重连，可以用 `vivic.phone.status({})` 发现进行中的任务。成功结果为下例，单台平板最多一项。`awaiting_activation`、`starting`、`running` 都属于进行中。服务按原任务的会话实例、会话写权限、工具权限和平板所有者身份核验，确认连接没有该任务权限、没有任务或任务已结束时，发现查询返回 `{"tasks":[]}`。权限正在刷新或暂时无法核验时，发现查询和带会话查询均返回错误 `UNAVAILABLE` 和 `retryable:true`。客户端保留任务入口，稍后重试原查询。网关在请求进入插件前检查连接是否有权调用状态方法（至少 `operator.read`）。任务列表中的每项只含下列五个字段，发现查询不会建立或取消订阅。客户端使用返回的两个标识再取详情。

```json
{"tasks":[{"taskId":"<任务标识>","sessionKey":"agent:main:main","phase":"running","owner":"agent","intent":"查看上海的天气"}]}
```

下表省略共有的 `sessionKey`、`taskId`。网关失败响应的 `error.code` 用于客户端分支，`error.message` 可直接展示。

| 方法 | 额外参数 | 成功结果 |
| --- | --- | --- |
| `vivic.phone.status` | 省略 `sessionKey` 可发现任务；带 `sessionKey` 时可省略 `taskId` 查该会话最近任务，并可传 `subscribe:true/false` 开关定向进度 | 发现返回 `{tasks:[…]}`；会话查询返回任务状态或带 `activation` 的 `idle` 状态 |
| `vivic.phone.confirmActivation` | `accepted:true`、`version` | 首次受理立即返回启动中状态。仅原任务的已认证真人连接可确认。重复请求返回当前状态，最终结果见 `ready` 或 `startup_failed`。 |
| `vivic.phone.retryNotification` | 无 | 补送原任务的就绪、启用失败、交还或中断通知，复用原运行标识。成功受理返回当前状态，稍后按状态更新按钮。已过期或没有待重试通知时返回 `TASK_NOT_ACTIVE`。 |
| `vivic.phone.allowNode` | 用户选定的完整 `nodeId`、`confirmed:true` | 先通过 `node.describe` 核验是在线且支持 mobile.ui.observe/act 的安卓节点，再返回含 `explicitlyAllowedNode` 的状态。授权限当前任务，接管、介入及终态会撤销。 |
| `vivic.phone.frame` | 无 | 助手控制时返回当前帧。任务已完成且有最后截图时返回该图。仅凭界面树完成时返回中文提示，客户端停止取帧。 |
| `vivic.phone.takeover` | 等待介入时必须带 `interventionId` | 立即返回状态、`token` 和 `privatePath`，同步撤回助手控制权。如有 `controlPending:true`，已派发步骤仍在收尾；使用同一令牌重试独占取帧，取得新帧后才允许输入。 |
| `vivic.phone.release` | `safeToResume:true` | 普通接管者确认画面安全后交还。立即返回 `owner:"agent"`，后台通知原对话先调用 `vivic_tablet` 重新观察。 |
| `vivic.phone.completeIntervention` | `interventionId`、`safeToResume:true` | 独占用户完成或放弃操作、确认画面可交还后恢复。原介入入口失效，助手重新观察核实结果。 |
| `vivic.phone.stop` | 无 | 立即叫停并撤销入口，返回 `stopped`。后台中断这个任务已记录的对话运行。二次确认取消同样在进入终态后执行中断。 |
| `vivic.phone.cancel` | 第一次不带 `challenge`。第二次带返回的 `challenge` | 第一次返回 `{confirmationRequired:true,challenge}`。显示「取消任务？」和「继续」「取消任务」。同一连接须在 60 秒内提交第二次请求，才进入 `cancelled`。 |

`intervention.nodeId` 如与专用 `nodeId` 不同，客户端应显示目标设备，让用户直接在那台设备输入，再用原介入编号完成交还；此时私有平板帧不可用。

等待期间关闭独占表单或断线，任务仍暂停。关闭表单时断开专用网关连接，旧令牌即时失效；重新打开时用新的连接和同一介入编号取得新令牌。取消、叫停、交还、服务停止也会作废旧入口。客户端应清空敏感帧、禁用旧介入入口。叫停无法撤回已经在目标应用中生效的操作。通知原对话失败时，服务端会说明设备侧是否已经生效，客户端按 `retryActions` 展示「重发通知」，重连后也可补送。

## 最小画面与人工输入

就绪和交还通知要求助手在原会话直接调用顶层 `vivic_tablet`。观察传 `{"action":"observe"}`，一步动作传 `{"action":"act","snapshotId":"…","confirmed":true,"mobileAction":{"type":"activate","ref":"n1"}}`。原版 Code Mode 将此工具保留在顶层。核心 `mobile_ui` 的顶层和目录入口访问专用节点时均提示改用新工具，其他已配对设备沿用宿主策略。

正常画面在面板可见时每秒请求一次 `vivic.phone.frame`。等待前一请求返回后再发下一次；设备繁忙时跳过本次刷新。专用设备像素变化会触发新的节点语义检查，使旧的模型元素引用失效。画面仍在变化或发现凭据时可以收到暂缓刷新的错误，客户端按状态清理或暂停。普通应用疑似短码、短信及通知栏画面进入 `waiting_user`，普通面板和模型均收不到文本或图像。提交、破坏性操作及下述需要用户处理的按钮触发 `intervention.reason:"review"`。进入用户控制或等待介入时立即清除小窗最后一帧，普通大屏只显示状态。用户打开表单后，应选用一条与该表单生命周期相同的网关连接做接管。

`privatePath` 的值为 `/vivic-phone/private`，相对网关根路径。客户端在同源网关地址上先拼接自己连接网关时使用的 `contextPath`，去掉末尾的斜杠，再追加 `privatePath`。例如网关对外地址为 `https://example.com/gateway/` 时，独占请求发往 `https://example.com/gateway/vivic-phone/private`；部署在域名根下时直接使用返回路径。反向代理须把带前缀的请求转发到网关注册的原路径。

独占请求使用同源 HTTPS POST。令牌只放在 `Authorization: Bearer <token>`，请求体为 JSON，所有响应为 `Cache-Control: no-store`。主动取帧、领取接管令牌、完成截图和独占请求均要求网关端实际加密或本机回环直连。自签 HTTPS 应校验与 WSS 相同的网关指纹。反向代理的独占 HTTP 请求须使用 HTTPS 回源，直接对端须命中 `gateway.trustedProxies`，并由代理覆盖写入唯一的 `X-Forwarded-Proto: https`。请在网关登记所有反向代理的实际对端地址；未登记且剥除全部转发标记的代理在宿主看来与直连相同。当前宿主的 WebSocket 方法没有提供握手转发头，经过代理的 `frame`、`takeover` 返回 `INSECURE_TRANSPORT`，完成推送仅附 `finalSnapshotError` 和状态摘要。需要画面或接管时请直连网关 WSS。独占接口不使用对话或模型工具。

私有接口失败返回 HTTP 409 和 `{code,message,error}`，保留原有 `error` 字符串，与 `message` 相同。网关和私有接口使用下列分支。

| 错误码 | 客户端处理 |
| --- | --- |
| `GROUP_SHARED_SESSION` | 清除当前展示的帧和控制入口，展示停用说明。管理员取消共用记录的设置后再查询。 |
| `FRAME_HIDDEN` | 清除旧帧。助手控制时可稍后刷新；用户控制或等待介入时暂停普通取帧。已完成任务缺少最后截图时显示摘要。 |
| `INSECURE_TRANSPORT` | 当前连接无法安全传输平板画面或接管令牌。清空画面，改用网关 WSS/HTTPS 直连或本机回环直连后重试。 |
| `STALE_FRAME_ID` | 独占输入引用了旧帧、尚未取帧或像素已变化。重新取帧并让用户重新选择目标。 |
| `SECURE_SCREEN_BLOCKED` | 观察发现敏感或无法核验的页面，已进入人工介入。清除旧帧、停看并查询介入状态。 |
| `TASK_BUSY` | 前一步仍在执行，或平板已被其他任务或连接占用。稍后查询状态；取帧繁忙可跳过本次刷新。 |
| `TAKEOVER_EXPIRED` | 令牌、接管连接或介入编号已失效。清除独占帧与令牌，重查原任务。 |
| `ADMIN_REQUIRED` | 当前连接缺少确认启用所需的管理员权限。 |
| `TASK_NOT_FOUND`、`TASK_NOT_ACTIVE` | 在原会话重查任务；历史任务可查看已有结果。 |
| `CONFIRMATION_EXPIRED` | 取消挑战已失效。如仍要取消，在当前连接重新开始二次确认。 |
| `UNAVAILABLE` | 状态查询暂时无法核验权限，保留当前任务入口并稍后重试。 |
| `FORBIDDEN` | 当前身份、会话权限或安全连接条件不满足，停止该请求。 |
| `INVALID_REQUEST`、`SERVICE_UNAVAILABLE`、`NODE_INVOKE_FAILED` | 分别表示请求未被接受、服务暂不可用、节点调用失败。展示中文说明。 |

| 请求体 | 返回 |
| --- | --- |
| `{"action":"frame"}` | `{format,base64,width,height,screenIndex:0,capturedAtMs,displayFrameId}`。普通和最后截图也使用此结构。 |
| `{"action":"left_click","displayFrameId":"…","x":100,"y":200}` | `{ok:true}` |
| `{"action":"left_click_drag","displayFrameId":"…","fromX":100,"fromY":300,"x":100,"y":80,"durationMs":350}` | `{ok:true}`。时长范围 50 至 1200 毫秒。 |
| `{"action":"key","displayFrameId":"…","keys":"Back"}` | `{ok:true}`。可用 Back、Home、Enter、Recent。 |

虚拟平板的默认横屏原生尺寸为 2560 × 1600。默认截图按长边 1280 像素等比缩放，横屏为 1280 × 800，竖屏为 800 × 1280。客户端始终读取返回帧的实际 `width`、`height`，旋转后重新取帧。点按和滑动坐标以该位图左上为原点。`vivic_tablet` 界面树的 `bounds:[left,top,right,bottom]`、模型 `tap` 均使用原生屏幕像素（模型只能坐标点按，滑动只在用户接管时可用）。模型通过当前 `snapshotId` 下元素的 `ref` 执行 `activate/set_text/scroll`。若 `activate` 引用列表行内的静态文字，插件沿该快照的 `parentRef` 找到最近可点击控件，按原文字及所属控件核验后派发。坐标点按仍须命中可见控件。客户端换算显示缩放与留白后提交整像素，使用屏上当前这帧的编号。每次人工输入派发前，服务端重新读取当前画面签名。发生变化时拒绝操作，客户端刷新画面并让用户重新选择目标。每次输入后重新取帧。密码、验证码及其他人工文字直接在画面内的安卓软键盘上点按；客户端不设文字转发表单，不传剪贴板，不把敏感画面存入聊天、分析事件或日志。受安卓安全窗口保护的内容可能是黑屏。凭据介入的完成按钮应写清「已离开含密码或验证码的画面，交还助手」。提交类介入使用「完成并交还」。

## 提交类动作由用户完成

助手只可直接写入已核实为空的输入框。修改或清空已有内容、从有内容的输入页按返回（含工具栏返回按钮）触发 `reason:"review"`。可执行的写入和返回会先在原任务中重新观察，使用核对后的新快照派发。

准备好草稿或表单后，助手调用 `vivic_phone_task` 的 `request_user`，传入 `reason:"review"`、`app` 和最近观察到的 `snapshotId`、按钮 `ref`。即使助手直接尝试激活或点按，服务也会在派发设备命令前进入同一人工介入流程。付款、下单、转账、发送消息或邮件、发表评论、删除、注销和提交表单均适用。

已关联当前任务的原对话运行可省略 `taskId`。新一轮可用 `status` 取得编号，再带编号请求介入。若服务已自动发出请求或用户已接管，重复的 `request_user` 返回已有任务状态。客户端继续使用原介入入口，优先展示 `intervention.prompt`，缺省时展示 `current`。

助手可从桌面、应用抽屉或最近任务打开应用，也可进入列表项、设置项、菜单、标签页，展开、折叠、返回或滚动。没有已填写输入框的普通页面可使用无文字导航按钮。以下点击或激活需要用户介入。

- 目标的文字、无障碍描述或控件标识（`viewId` 的资源名）含提交或破坏性关键词。可点击行内属于该行的标签和图标也参与判定，例如无文字的 `delete`、`trash`、`send`、`pay` 按钮。
- 目标所在的对话框或底部弹窗含上述关键词或金额。按安卓窗口属性和界面树容器确定范围。
- 页面有已填写的输入框，目标是表单主按钮、没有可读文字或描述，或无法确认其导航用途。例如聊天草稿旁只有箭头的按钮须由用户亲自按。
- 目标没有可读标签，且页面有金额、收件人字段或结账、支付、发送标题。

同页其他位置的危险按钮不会阻止普通导航。动作仍须绑定当前快照和可操作目标。

1. 收到 `action_required` 或重查到 `owner:"waiting_user"` 后，客户端显示 `intervention.app` 和 `intervention.prompt`（如「请你自己按『发送』」），缺少短提示时展示 `current`。目标无法辨认时提示用户在独占画面核对，用户自行决定是否继续。
2. 用户进入原任务，带 `intervention.id` 调用 `vivic.phone.takeover`，在独占画面查看实际金额、所有收件人或表单内容，亲自操作。用户也可以放弃这一步。助手和普通面板在此期间停看。
3. 用户点「完成并交还」后，客户端调用 `vivic.phone.completeIntervention`。助手在原对话重新观察结果，再继续或收尾。交还只恢复控制权，业务是否成功以应用画面为准。
