# Vivic 虚拟平板客户端协议

协议适用于手机端和大屏客户端。OpenClaw 网关承载控制请求与任务变更通知。设备显示名称统一为「虚拟平板」。插件标识 `vivic-phone`、工具 `vivic_phone_task` 和网关前缀 `vivic.phone.*` 沿用原名。一个插件实例拥有一台专用虚拟平板，并且同一时刻最多运行一个任务。所有客户端请求使用原对话的 `sessionKey`，除查询当前任务以外还要指定 `taskId`。网关要求已认证的真人操作者连接、`operator.write`、原会话写权限和该会话的虚拟平板工具权限。控制权和帧在服务端校验。

## 首次启用

`vivic.phone.status` 在空闲和有任务时都返回 `activation`。首次 `begin` 创建任务，保留意图与计划，返回 `phase:"awaiting_activation"`、`owner:"waiting_user"` 和如下状态。此时设备未启动，客户端展示提醒和确认按钮，不请求画面或接管。

```json
{
  "status": "required",
  "version": 3,
  "notice": "虚拟平板供本网关所有者使用。首次启用时优先绑定个人身份，没有个人身份时绑定网关所有者身份。启用后将安装 Vivic 安卓 App，开启无障碍控制，并向本网关配对这台专用平板。在虚拟平板上登录第三方账号可能触发平台风控，导致登录受限，甚至封号。能否与真手机同时在线由第三方平台决定，请自行判断是否启用。"
}
```

在原任务展示服务端返回的完整 `activation.notice`。用户点「我已了解风险，启用虚拟平板」才调用 `vivic.phone.confirmActivation`，传原 `sessionKey`、`taskId`、展示的 `version` 和 `accepted:true`。确认者须使用已认证的真人 operator 连接，具备 `operator.admin` 和原会话写权限。客户端无需提交所有者编号，服务端使用对话与连接的认证身份。首次受理时优先绑定发起人的个人身份，其次是确认者的个人身份，两端均无个人身份时绑定 `gateway-owner`。

单人网关中，命令行或安卓 App 的 `senderIsOwner:true` 无个人编号对话、共享令牌的 `gateway-owner` 连接和已验证的个人所有者均可使用这台平板。没有所有者标记且个人身份与绑定不匹配的请求会被拒绝。上述规则同样用于任务状态、进度订阅、看屏和接管，各入口仍需原会话权限。已有版本 3 的个人绑定继续有效。更早版本没有绑定记录的数据保留在原目录，重新启用会创建空白平板。

服务受理后立即返回下列字段，客户端显示「正在启动虚拟平板并配对」，停用确认按钮，等待进度事件或重查状态。

```json
{"phase":"starting","owner":"waiting_user","device":"starting","activation":{"status":"starting","version":3}}
```

冷启动、APK 安装和指定节点的配对在后台执行。确认请求超时或客户端断开后，用同一会话和任务标识重查状态。启动中重复确认共用同一后台任务。完成后发布 `ready`，状态变为 `running`、`agent`、`ready`，`activation.status` 变为 `confirmed`。原对话收到继续执行的通知，助手先观察再操作。

唤醒授权由插件绑定到原会话实例、当前任务及插件签发的运行标识，客户端无需提交身份或运行标识。权限限于继续原任务，用户接管或该轮结束后收回。后续所有者消息可通过查询原任务状态继续操作。

启动或配对失败时发布 `startup_failed` 并回到 `awaiting_activation`，面板展示可读的 `failureReason`，原对话收到同一原因并提示用户。明确重试时再提交同一版本的确认。原对话按发起时的会话标识和会话实例定位，同一次通知重试使用同一幂等键。若通知投递失败，面板收到 `notification_failed`，重连后也可读取 `notificationError` 和设备实际状态。设备已就绪时再次确认可补发通知。叫停、取消、用户权限撤销或插件服务停止会中断后台工作。

用户关闭提醒时保留待确认任务，可重新打开，也可叫停或按既有流程二次确认取消。取消后旧按钮失效。首次启用确认与登录介入、支付和发送确认分别处理。启用记录属于本机这一台专用虚拟平板，跨对话、服务重启有效。后续任务复用启用记录。节点重连后保持 `starting`，直至绑定节点获批、在线且网关同时列出 `mobileUI` 和 observe/act 两条命令。默认等待最多 90 秒。已确认启用的平板若在等待期间发现无障碍被关闭，会自动恢复一次并继续等待，期间仍为 `starting`，沿用原就绪期限。超时后，普通任务进入 `stopped`，`failureReason` 说明当前缺项及无障碍开关状态。每项新任务都先回到桌面、结束前台第三方应用并清空最近任务。设备与节点均核验通过后才开放取帧和接管。

## 原消息和进度

助手的 `vivic_phone_task.begin` 提供意图与有序计划。客户端在 `originRunId` 对应的原消息下展示任务。准备时显示意图占位，设备就绪后开始取帧。收起时保留标题与当前动作，大图关闭后回到原消息。计划完成数、设备上的当前动作、任务完结是三个独立字段。

桌面日历小部件的登录提示或普通应用的「登录」按钮可以正常观察。密码或验证码输入框、短信、通知和普通应用中显示的疑似短码会启动独占介入。桌面只有小部件文字含疑似码时，观察和普通取帧返回内容已隐藏的错误，控制权保持原状态。客户端可刷新或由用户主动接管，错误结果不含屏幕文字或截图。

打开任务视图时调用 `vivic.phone.status` 并传入 `subscribe:true`。此连接随即收到定向事件 `vivic.phone.progress`，每条都携带完整状态、动作类别 `kind` 和版本号。成功完结事件另有 `finalSnapshot`，内容是最后截图的帧结构。等待介入时的事件只携带状态与介入入口。连接关闭或会话权限撤销会停止投递，`subscribe:false` 主动结束订阅。一条连接同一时刻订阅一个对话。

另有轻量通知 `plugin.vivic-phone.progress`，供未打开视图的客户端发现更新。其载荷示例为

```json
{"taskId":"<任务标识>","revision":4,"kind":"action_required"}
```

`kind` 可能为 `activation_required`、`started`、`ready`、`startup_failed`、`progress`、`action_required`、`control`、`resumed`、`confirmation`、`approved`、`confirmation_failed`、`notification_failed`、`completed`、`cancelled`、`stopped`。同一任务的 `revision` 单调递增。收到轻量通知后，客户端以原会话权限读取状态；首次连接、重连或漏序也这样处理。其他会话查询该标识会被拒绝。广播不携带任务正文或图像。处于其他会话的客户端可以只在回到原对话时补查。

```json
{
  "taskId":"<任务标识>", "originRunId":"<启动任务的对话运行标识>",
  "intent":"查看上海的天气", "plan":["打开天气应用","查看上海"],
  "completed":1, "current":"打开应用 示例天气",
  "owner":"agent", "phase":"running", "revision":4,
  "activation":{"status":"confirmed","version":3}
}
```

| 字段 | 客户端处理 |
| --- | --- |
| `device`、`app` | 当前设备可能为 `starting`、`ready`、`stopping`、`off`。已有正常观察时，`app` 标识最近观察的应用。 |
| `nodeId`、`explicitlyAllowedNode` | 前者为专用平板的完整配对 ID，后者仅在用户明确授权另一节点时出现。省略目标的模型调用始终使用专用平板。 |
| `activation` | `required` 时展示当前版本提醒，`starting` 表示已受理确认，`confirmed` 表示该版本启用记录已保存。待启用阶段没有节点 ID 或介入令牌。 |
| `owner` | `agent`、`user`、`waiting_user`。终态以 `phase` 为准。 |
| `phase` | `idle` 表示这个会话没有任务。`awaiting_activation` 表示等待确认或重试，`starting` 表示正在启动、配对或清理桌面。等待 ready 后才开放观察、接管与普通帧。其余为 `running`、`completed`、`cancelled`、`stopped`。 |
| `failureReason`、`notificationError` | 分别为启动失败原因、原对话通知投递失败的提示，可直接显示。在状态仍有失败原因时保留重试入口。 |
| `intervention` | 仅等待登录等人工介入期间有 `{id,app,reason,nodeId}`。原因有 `login`、`password`、`verification_code`、`captcha`，以及系统限制观察或无法核验画面、交易字段或动作时的 `review`。显示「需要采取行动」、具体站点或应用和原因。 |
| `confirmationRequired`、`confirmation` | 可核验的付款和发送分别返回 `payment` 和 `send`。需要人工操作时见 `intervention`。有待确认回答卡时返回 `{id,card}`。按原对话的回答卡规范渲染，点明确的确认按钮才调用 `confirm`。 |
| `confirmationOutcome` | 本次核对的 `{id,status}`。`pending` 表示已受理，`approved` 表示节点已接受操作，业务结果仍须重新观察。`failed` 表示节点执行未获证实，旧卡失效。 |
| `summary`、`finalFrame` | 仅成功完结提供摘要和 `finalFrame:true`。以同一标识调用 `frame` 取得最后截图，用该静态图替代动画。结果文字和表格仍由原对话交付。 |

服务在内存中保留最近 16 项任务。开始下一任务时撤下上项任务的完成截图。过期或服务重启后，入口失效。普通模型观察可包含图片；面板的独占帧通过私有接口传输。客户端可将正常完成摘要保留在原消息，敏感画面禁止缓存。

## 网关方法

下表均省略共有的 `sessionKey`、`taskId`。跨连接接管、过期介入编号、旧任务、过期帧和权限不足会返回网关错误，错误信息可直接展示。

| 方法 | 额外参数 | 成功结果 |
| --- | --- | --- |
| `vivic.phone.status` | 可省略 `taskId` 查询此会话最近任务，可传 `subscribe:true/false` 开关定向进度 | 任务状态，或带 `activation` 的 `idle` 状态 |
| `vivic.phone.confirmActivation` | `accepted:true`、`version` | 首次受理立即返回启动中状态。仅原任务的已认证真人连接可确认。重复请求返回当前状态，最终结果见 `ready` 或 `startup_failed`。 |
| `vivic.phone.allowNode` | 用户选定的完整 `nodeId`、`confirmed:true` | 先通过 `node.describe` 核验是在线且支持 mobile.ui.observe/act 的安卓节点，再返回含 `explicitlyAllowedNode` 的状态。授权限当前任务，接管、介入及终态会撤销。 |
| `vivic.phone.frame` | 无 | 助手控制时的一帧；已完成时为最后截图。其他状态拒绝普通旁观。 |
| `vivic.phone.takeover` | 等待介入时必须带 `interventionId` | 立即返回状态、`token` 和 `privatePath`，同步撤回助手控制权。如有 `controlPending:true`，已派发步骤仍在收尾；使用同一令牌重试独占取帧，取得新帧后才允许输入。 |
| `vivic.phone.release` | `safeToResume:true` | 普通接管者确认画面安全后交还。立即返回 `owner:"agent"`，后台通知原对话先调用 `vivic_tablet` 重新观察。 |
| `vivic.phone.completeIntervention` | `interventionId`、`safeToResume:true` | 独占连接确认已离开含凭据画面后恢复。原介入入口失效。 |
| `vivic.phone.stop` | 无 | 立即叫停并撤销入口，返回 `stopped`。后台中断这个任务已记录的对话运行。二次确认取消同样在进入终态后执行中断。 |
| `vivic.phone.cancel` | 第一次不带 `challenge`。第二次带返回的 `challenge` | 第一次返回 `{confirmationRequired:true,challenge}`。显示「取消任务？」和「继续」「取消任务」。同一连接须在 60 秒内提交第二次请求，才进入 `cancelled`。 |
| `vivic.phone.confirm` | `confirmationId` | 首次返回 `{ok:true,status:"pending"}`。仅派发卡片绑定的一个动作。等待 `approved` 或 `confirmation_failed`，断线后查 `confirmationOutcome`。同一卡片重复确认返回已知结果。 |

`intervention.nodeId` 如与专用 `nodeId` 不同，客户端应显示目标设备，让用户直接在那台设备输入，再用原介入编号完成交还；此时私有平板帧不可用。

等待期间关闭独占表单或断线，任务仍暂停。关闭表单时断开专用网关连接，旧令牌即时失效；重新打开时用新的连接和同一介入编号取得新令牌。取消、叫停、交还、服务停止也会作废旧入口。客户端应清空敏感帧、禁用旧卡片，并在付款或发送成功回执到达前显示等待。叫停无法撤回已经在目标应用中生效的操作。通知原对话失败时，服务端会说明设备侧是否已经生效，客户端可以使用同一请求重试。

## 最小画面与人工输入

就绪和交还通知要求助手在原会话直接调用顶层 `vivic_tablet`。观察传 `{"action":"observe"}`，一步动作传 `{"action":"act","snapshotId":"…","confirmed":true,"mobileAction":{"type":"activate","ref":"n1"}}`。原版 Code Mode 将此工具保留在顶层。核心 `mobile_ui` 的顶层和目录入口访问专用节点时均提示改用新工具，其他已配对设备沿用宿主策略。

正常画面在面板可见时每秒请求一次 `vivic.phone.frame`。等待前一请求返回后再发下一次；设备繁忙时跳过本次刷新。专用设备像素变化会触发新的节点语义检查，使旧的模型元素引用失效。画面仍在变化、发现凭据或等待确认卡时可以收到暂缓刷新的错误，客户端按状态清理或暂停。疑似短码、短信及通知栏画面进入 `waiting_user`，普通面板和模型均收不到文本或图像。破坏性点击或无法核验的操作触发 `intervention.reason:"review"`。进入用户控制或等待介入时立即清除小窗最后一帧，普通大屏只显示状态。用户打开表单后，应选用一条与该表单生命周期相同的网关连接做接管。

独占请求是对 `privatePath` 的同源 HTTPS POST。令牌只放在 `Authorization: Bearer <token>`，请求体为 JSON，所有响应为 `Cache-Control: no-store`。本机回环允许 HTTP。反向代理需在公网入口终止 TLS，并禁止记录请求体、Authorization 和响应图像。独占接口不使用对话或模型工具。

| 请求体 | 返回 |
| --- | --- |
| `{"action":"frame"}` | `{format,base64,width,height,screenIndex:0,capturedAtMs,displayFrameId}`。普通和最后截图也使用此结构。 |
| `{"action":"left_click","displayFrameId":"…","x":100,"y":200}` | `{ok:true}` |
| `{"action":"left_click_drag","displayFrameId":"…","fromX":100,"fromY":300,"x":100,"y":80,"durationMs":350}` | `{ok:true}`。时长范围 50 至 1200 毫秒。 |
| `{"action":"key","displayFrameId":"…","keys":"Back"}` | `{ok:true}`。可用 Back、Home、Enter、Recent。 |

虚拟平板的默认横屏原生尺寸为 2560 × 1600。默认截图按长边 1280 像素等比缩放，横屏为 1280 × 800，竖屏为 800 × 1280。客户端始终读取返回帧的实际 `width`、`height`，旋转后重新取帧。点按和滑动坐标以该位图左上为原点。`vivic_tablet` 界面树的 `bounds:[left,top,right,bottom]`、模型 `tap/swipe` 均使用原生屏幕像素。模型通过当前 `snapshotId` 下元素的 `ref` 执行 `activate/set_text/scroll`。客户端换算显示缩放与留白后提交整像素，使用屏上当前这帧的编号。每次人工输入派发前，服务端重新读取当前画面签名。发生变化时拒绝操作，客户端刷新画面并让用户重新选择目标。每次输入后重新取帧。密码、验证码及其他人工文字直接在画面内的安卓软键盘上点按；客户端不设文字转发表单，不传剪贴板，不把敏感画面存入聊天、分析事件或日志。受安卓安全窗口保护的内容可能是黑屏。完成按钮应写清「已离开含密码或验证码的画面，交还助手」。

## 核对回答卡

插件沿用 Vivic 的 `card confirm` 格式。示例金额和对象仅用于说明。

````markdown
```card confirm title="确认虚拟平板操作"
应用 | com.example.shop
对象 | 示例商店的订单
操作 | 购买一张车票
支付方式 | 余额
合计 | 人民币 10 元
```
````

卡片只含核对所需的公开交易信息。付款要显示对象、金额、币种与支付方式。发送要写明收件人和拟发送内容。助手传入的金额、对象和描述不作为卡片依据。生成卡片时重新观察设备页面。确认受理后预留设备操作权，暂停面板刷新，再次观察并核对完整界面和目标，向原节点提交最新 `snapshotId` 和这一步动作。页面变化使旧卡失效，客户端等待新卡。字段必须是目标按钮所在表单内可明确关联的可编辑字段。金额、对象、支付方式或待发正文缺失、重复或归属不明确时，客户端展示人工介入卡。回答卡的通用格式见[卡片约定](cards-protocol.md)。
