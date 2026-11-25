# Vivic 虚拟平板客户端协议

协议适用于手机端和大屏客户端。OpenClaw 网关承载控制请求与任务变更通知。设备显示名称统一为「虚拟平板」。插件标识 `vivic-phone`、工具 `vivic_phone_task` 和网关前缀 `vivic.phone.*` 沿用原名。一个插件实例拥有一台专用虚拟平板，并且同一时刻最多运行一个任务。所有客户端请求使用原对话的 `sessionKey`，除查询当前任务以外还要指定 `taskId`。网关要求已认证的真人操作者连接、`operator.write`、原会话写权限和该会话的虚拟平板工具权限。控制权和帧在服务端校验。

## 首次启用

`vivic.phone.status` 在空闲和有任务时都返回 `activation`。首次 `begin` 创建任务，保留意图与计划，返回 `phase:"awaiting_activation"`、`owner:"waiting_user"` 和如下状态。此时设备未启动，客户端展示提醒和确认按钮，不请求画面或接管。

```json
{
  "status": "required",
  "version": 2,
  "notice": "启用后将安装 Vivic 安卓 App，开启无障碍控制，并向本网关配对这台专用平板。在虚拟平板上登录第三方账号可能触发平台风控，导致登录受限，甚至封号。能否与真手机同时在线由第三方平台决定，请自行判断是否启用。"
}
```

在原任务展示服务端返回的完整 `activation.notice`。用户点「我已了解风险，启用虚拟平板」才调用 `vivic.phone.confirmActivation`，传原 `sessionKey`、`taskId`、展示的 `version` 和 `accepted:true`。返回任务状态，`activation` 变为 `{"status":"confirmed","version":2}`。该方法还依赖确认者的网关管理及配对权限。该请求涵盖冷启动、安装 APK、连接网关以及指定节点的无障碍能力批准。客户端应显示正在启用并允许冷启动所需时间。请求成功时节点已通过网关核验；客户端可等 `ready` 事件或刷新状态。连接超时后从原任务查询状态，需要时重试同一确认。原对话会收到继续执行的通知。

用户关闭提醒时保留待确认任务，可重新打开，也可叫停或按既有流程二次确认取消。取消后旧按钮失效。首次启用确认与登录介入、支付和发送确认分别处理。启用记录属于本机这一台专用虚拟平板，跨对话、服务重启有效。后续任务直接启动。

## 原消息和进度

助手的 `vivic_phone_task.begin` 提供意图与有序计划。客户端在 `originRunId` 对应的原消息下展示任务。准备时显示意图占位，设备就绪后开始取帧。收起时保留标题与当前动作，大图关闭后回到原消息。计划完成数、设备上的当前动作、任务完结是三个独立字段。

打开任务视图时调用 `vivic.phone.status` 并传入 `subscribe:true`。此连接随即收到定向事件 `vivic.phone.progress`，每条都携带完整状态、动作类别 `kind` 和版本号。成功完结事件另有 `finalSnapshot`，内容是最后截图的帧结构。等待介入时的事件只携带状态与介入入口。连接关闭或会话权限撤销会停止投递，`subscribe:false` 主动结束订阅。一条连接同一时刻订阅一个对话。

另有轻量通知 `plugin.vivic-phone.progress`，供未打开视图的客户端发现更新。其载荷示例为

```json
{"taskId":"<任务标识>","revision":4,"kind":"action_required"}
```

`kind` 可能为 `activation_required`、`started`、`ready`、`progress`、`action_required`、`control`、`resumed`、`confirmation`、`approved`、`completed`、`cancelled`、`stopped`。同一任务的 `revision` 单调递增。收到轻量通知后，客户端以原会话权限读取状态；首次连接、重连或漏序也这样处理。其他会话查询该标识会被拒绝。广播不携带任务正文或图像。处于其他会话的客户端可以只在回到原对话时补查。

```json
{
  "taskId":"<任务标识>", "originRunId":"<启动任务的对话运行标识>",
  "intent":"查看上海的天气", "plan":["打开天气应用","查看上海"],
  "completed":1, "current":"打开应用 示例天气",
  "owner":"agent", "phase":"running", "revision":4,
  "activation":{"status":"confirmed","version":2}
}
```

| 字段 | 客户端处理 |
| --- | --- |
| `device`、`app` | 当前设备可能为 `starting`、`ready`、`stopping`、`off`。已有正常观察时，`app` 标识最近观察的应用。 |
| `nodeId`、`explicitlyAllowedNode` | 前者为专用平板的完整配对 ID，后者仅在用户明确授权另一节点时出现。省略目标的模型调用始终使用专用平板。 |
| `activation` | `required` 时展示当前版本提醒，`confirmed` 表示用户已接受该版本。待启用阶段没有节点 ID 或介入令牌。 |
| `owner` | `agent`、`user`、`waiting_user`。终态以 `phase` 为准。 |
| `phase` | `idle` 表示这个会话没有任务。`awaiting_activation` 表示本任务等待首次启用确认。其余为 `running`、`completed`、`cancelled`、`stopped`。 |
| `intervention` | 仅等待登录等人工介入期间有 `{id,app,reason,nodeId}`。原因有 `login`、`password`、`verification_code`、`captcha`。显示「需要采取行动」、具体站点或应用和原因。 |
| `confirmationRequired`、`confirmation` | 被拦动作的核对类别为 `payment`、`send` 或 `review`。有待确认回答卡时返回 `{id,card}`。按原对话的回答卡规范渲染，点明确的确认按钮才调用 `confirm`。 |
| `summary`、`finalFrame` | 仅成功完结提供摘要和 `finalFrame:true`。以同一标识调用 `frame` 取得最后截图，用该静态图替代动画。结果文字和表格仍由原对话交付。 |

服务在内存中保留最近 16 项任务和它们的完成截图。过期或服务重启后，入口失效。普通模型观察可包含图片；面板的独占帧通过私有接口传输。客户端可将正常完成摘要保留在原消息，敏感画面禁止缓存。

## 网关方法

下表均省略共有的 `sessionKey`、`taskId`。跨连接接管、过期介入编号、旧任务、过期帧和权限不足会返回网关错误，错误信息可直接展示。

| 方法 | 额外参数 | 成功结果 |
| --- | --- | --- |
| `vivic.phone.status` | 可省略 `taskId` 查询此会话最近任务，可传 `subscribe:true/false` 开关定向进度 | 任务状态，或带 `activation` 的 `idle` 状态 |
| `vivic.phone.confirmActivation` | `accepted:true`、`version` | 原任务状态。仅原任务的已认证真人连接可确认。按版本确认并完成绑定设备的配对，重复请求共用同一进行中的启用流程。 |
| `vivic.phone.allowNode` | 用户选定的完整 `nodeId`、`confirmed:true` | 先通过 `node.describe` 核验是在线且支持 mobile_ui 的安卓节点，再返回含 `explicitlyAllowedNode` 的状态。授权限当前任务，接管、介入及终态会撤销。 |
| `vivic.phone.frame` | 无 | 助手控制时的一帧；已完成时为最后截图。其他状态拒绝普通旁观。 |
| `vivic.phone.takeover` | 等待介入时必须带 `interventionId` | 状态、`token` 和 `privatePath`。停止接受助手动作，等已派发步骤结束后开放独占入口。 |
| `vivic.phone.release` | `safeToResume:true` | 普通接管者确认画面安全后交还。状态变为 `agent`，通知原对话先执行新的 `mobile_ui.observe` 再继续。 |
| `vivic.phone.completeIntervention` | `interventionId`、`safeToResume:true` | 独占连接确认已离开含凭据画面后恢复。原介入入口失效。 |
| `vivic.phone.stop` | 无 | 立即叫停，撤销入口并中断设备，将停止通知发给这个任务的对话运行。 |
| `vivic.phone.cancel` | 第一次不带 `challenge`。第二次带返回的 `challenge` | 第一次返回 `{confirmationRequired:true,challenge}`。显示「取消任务？」和「继续」「取消任务」。同一连接须在 60 秒内提交第二次请求，才进入 `cancelled`。 |
| `vivic.phone.confirm` | `confirmationId` | `{ok:true}`。只执行卡片绑定的一个设备动作，通知助手截图核实执行结果。 |

`intervention.nodeId` 如与专用 `nodeId` 不同，客户端应显示目标设备，让用户直接在那台设备输入，再用原介入编号完成交还；此时私有平板帧不可用。

等待期间关闭独占表单或断线，任务仍暂停。关闭表单时断开专用网关连接，旧令牌即时失效；重新打开时用新的连接和同一介入编号取得新令牌。取消、叫停、交还、服务停止也会作废旧入口。客户端应清空敏感帧、禁用旧卡片，并在付款或发送成功回执到达前显示等待。叫停无法撤回已经在目标应用中生效的操作。通知原对话失败时，服务端会说明设备侧是否已经生效，客户端可以使用同一请求重试。

## 最小画面与人工输入

正常画面在面板可见时每秒请求一次 `vivic.phone.frame`。等待前一请求返回后再发下一次；设备繁忙时跳过本次刷新。专用设备像素变化会触发新的节点语义检查，使旧的模型元素引用失效。画面仍在变化、发现凭据或等待确认卡时可以收到暂缓刷新的错误，客户端按状态清理或暂停。进入用户控制或等待介入时立即清除小窗最后一帧，普通大屏只显示状态。用户打开表单后，应选用一条与该表单生命周期相同的网关连接做接管。

独占请求是对 `privatePath` 的同源 HTTPS POST。令牌只放在 `Authorization: Bearer <token>`，请求体为 JSON，所有响应为 `Cache-Control: no-store`。本机回环允许 HTTP。反向代理需在公网入口终止 TLS，并禁止记录请求体、Authorization 和响应图像。独占接口不使用对话或模型工具。

| 请求体 | 返回 |
| --- | --- |
| `{"action":"frame"}` | `{format,base64,width,height,screenIndex:0,capturedAtMs,displayFrameId}`。普通和最后截图也使用此结构。 |
| `{"action":"left_click","displayFrameId":"…","x":100,"y":200}` | `{ok:true}` |
| `{"action":"left_click_drag","displayFrameId":"…","fromX":100,"fromY":300,"x":100,"y":80,"durationMs":350}` | `{ok:true}`。时长范围 50 至 1200 毫秒。 |
| `{"action":"key","displayFrameId":"…","keys":"Back"}` | `{ok:true}`。可用 Back、Home、Enter、Recent。 |

虚拟平板的默认横屏原生尺寸为 2560 × 1600。默认截图按长边 1280 像素等比缩放，横屏为 1280 × 800，竖屏为 800 × 1280。客户端始终读取返回帧的实际 `width`、`height`，旋转后重新取帧。点按和滑动坐标以该位图左上为原点。`mobile_ui` 界面树的 `bounds:[left,top,right,bottom]`、模型 `tap/swipe` 均使用原生屏幕像素。模型通过当前 `snapshotId` 下元素的 `ref` 执行 `activate/set_text/scroll`。客户端换算显示缩放与留白后提交整像素，使用屏上当前这帧的编号。每次人工输入后重新取帧。密码、验证码及其他人工文字直接在画面内的安卓软键盘上点按；客户端不设文字转发表单，不传剪贴板，不把敏感画面存入聊天、分析事件或日志。受安卓安全窗口保护的内容可能是黑屏。完成按钮应写清「已离开含密码或验证码的画面，交还助手」。

## 核对回答卡

插件沿用 Vivic 的 `card confirm` 格式。示例金额和对象仅用于说明。

````markdown
```card confirm title="确认虚拟平板操作"
应用 | 示例商店
对象 | 示例商店的订单
操作 | 购买一张车票
支付方式 | 余额
合计 | 人民币 10 元
```
````

卡片只含核对所需的公开交易信息。付款要显示对象、金额、币种与支付方式。发送要写明收件人和拟发送内容。已认证用户的确认会向原节点提交卡片绑定的原始 snapshotId 和单步动作，由安卓无障碍服务验证快照代次并执行一次。页面变化时需要重新观察并生成新卡；助手无法用工具参数自行批准。回答卡的通用格式见[卡片约定](cards-protocol.md)。
