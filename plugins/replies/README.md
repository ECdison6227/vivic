# Vivic Replies

`vivic-replies` 把中文回答规则放在 `main` 助手系统说明开头。日常结论、回执和追问默认用一两条短文字。每项操作按工具确认的结果回执，没办成时说明具体哪一步，不让用户去后台页面操作。计划、整段复制的草稿、对比、可点击的来源或付款核对按[卡片约定第一节](../../docs/cards-protocol.md)显示。

日常回复先给结论，用 1–3 句口语短句。仅在宿主确认本轮是主人私聊时，才将网关状态目录中六小时内的 `vivic-device-context.json` 加入本轮上下文。已知位置时直接查天气和周边。文件缺失、无效或过期时跳过实况，保留原有卡片规则。

## 一览

- **做什么**：给主助手加中文回答规则；回答写入会话和发到频道之前，整理成一两条短文字，计划、草稿、对比、来源、付款核对这类收成卡片。
- **入口**：`index.js` → `lib/hooks.js`（钩子）；分段和卡片判断 `lib/messages.js`、`lib/prose.js`。
- **对外接口**：不注册工具。用 OpenClaw 钩子 `before_prompt_build`、`before_message_write`、`before_tool_call`、`reply_payload_sending`，细节见 [接口](../../docs/dev/interfaces.md)。客户端可复用 `lib/messages.js` 的 `splitReply`。
- **本地跑和测**：`node --test`；离线回放在仓库根目录 `node evals/replay.mjs`；连真实网关的测评见下文「离线测试和真实测评」。
- **常改的地方**：什么时候出卡片、怎么分段：`lib/hooks.js`、`lib/messages.js`，规则说明同步改 [卡片约定第一节](../../docs/cards-protocol.md)。
- **依赖与版本**：OpenClaw ≥ 2026.11.7；`marked`。

## 配置

在仓库根目录，用 OpenClaw 2026.11.7 的 `vivic` 配置链接插件目录。

```sh
~/.vivic-lab/openclaw/bin/openclaw --profile vivic plugins install --link "$PWD/plugins/replies"
```

将以下字段合并到该配置中。如果已有 `plugins.allow` 白名单，把 `vivic-replies` 加进去。重新加载网关，使启动时注册的钩子生效。

```json
{
  "plugins": {
    "entries": {
      "vivic-replies": {
        "enabled": true,
        "hooks": { "allowConversationAccess": true, "allowPromptInjection": true }
      }
    }
  },
  "agents": { "defaults": { "userTimezone": "Asia/Shanghai" } }
}
```

第三方插件的 `before_prompt_build` 需要会话访问权限，并允许提示注入。插件在 `ctx.agentId === 'main'` 时返回 `prependSystemContext`。`prependSystemContext` 位于宿主系统说明之前，`appendSystemContext` 位于其后。草稿、对比和确认的完整问答示范放在前置说明开头，每轮只注入一次。固定面板的规则通过带 `requiresToolAuthority` 的钩子单独加入本轮 `prependContext`。大屏的普通操作者也能使用部分卡片操作。只有本轮同时开放 `vivic_card` 和所有者专用的 `vivic_space_pair`，且宿主记录确认是当前私聊时，主助手才收到固定面板的规则。`agents.defaults.userTimezone` 填用户时区。插件的未配置默认值是 `Asia/Shanghai`。显式配置也会让宿主生成的日期上下文采用同一时区。用户在对话中指定的时区优先。依据见 OpenClaw 的 `docs/plugins/hooks.md`、`docs/plugins/hooks/prompt-and-session.md` 和 `docs/concepts/timezone.md`。

## 频道发送与客户端显示

支持分块发送的频道可以依次发出多个真实消息。下面以 Telegram 为例，在对应配置中合并这些字段。`text_end` 使用流式文本，`newline` 启用段落边界，分块下限 1 让短段落也能发出。合并缓冲区上限 1 让已经切好的块立即单独发送。`block.enabled` 只对选中的频道打开分块。

```json
{
  "agents": {
    "defaults": {
      "blockStreamingBreak": "text_end",
      "blockStreamingChunk": { "minChars": 1, "maxChars": 4000, "breakPreference": "paragraph" }
    }
  },
  "channels": {
    "telegram": {
      "streaming": {
        "mode": "off",
        "chunkMode": "newline",
        "block": { "enabled": true, "coalesce": { "minChars": 1, "maxChars": 1, "idleMs": 0 } }
      }
    }
  }
}
```

`reply_payload_sending` 在频道发送前校验 `block` 和 `final` 的文字，保留媒体、回复目标等字段。它只能返回一个修改后的 `payload` 或取消。`message_sending` 也只能修改单条文字或取消。普通最终回复的 `chunkByParagraph` 会把放得下的短段合并。流式发送还受频道长度上限、预览行为和宿主文本边界影响。超长围栏可能被宿主关闭后重新开启。因此插件无法在所有入口强制“一段一次网络投递”。在这版宿主的分块器上，用“短文字、含空行的卡片、短文字”离线验证，流式路径产出三块，普通段落分块产出一块。依据见 `docs/plugins/hooks/messages.md`、`docs/concepts/streaming.md`、`src/auto-reply/chunk.ts`、`src/auto-reply/reply/block-streaming.ts`、`src/agents/embedded-agent-block-chunker.ts` 和 `src/auto-reply/reply/block-reply-pipeline.ts`。

同步的 `before_message_write` 在主助手可见回复写入前按回答阶段整理 `text` 文字块。宿主提供独立显示内容时，只整理显示内容及与之相同的显示文本副本。子代理、后台消息、工具调用及结果保持原样，整段 JSON 和代码中的时区名也逐字保留。OpenClaw 2026.11.7 的回调契约在 `dist/config-contracts-BhONpkDo.d.ts:22616`，替换消息的写入路径在 `dist/hook-helpers-DhlZm-KU.mjs:40` 和 `dist/session-tool-result-guard-wrapper-DhsCjFVy.mjs:546`。

原版网关可以在写入前广播草稿。生命周期分支从流式缓冲构造 `chat` 的 `state=final` 消息（`dist/server-chat-Bijvulib.mjs:678`、`:697`、`:715`）。回复派发分支也可直接使用派发内容广播终态（`dist/chat-send-handler-DScE259T.mjs:1411`、`:1475`、`:1494`）。因此安卓在收到终态后从 `chat.history` 取回本轮已写入的助手消息，按[安卓聊天的流式显示约定](../../docs/cards-protocol.md#安卓聊天的流式显示)替换草稿。

写入钩子处理启用插件后经过助手运行器的新消息。网关另有 `chat.inject` 直接写记录的入口（`dist/chat-transcript-inject-xKUbExdg.mjs:104`）。回放注入记录或启用插件前的旧记录时，客户端仍按卡片协议过滤完整正文。

Vivic 客户端对每份完整终稿调用下面的纯函数，每个返回项显示为一条消息。该模块可直接用于浏览器。

```js
import { splitReply } from '@vivic/openclaw-replies/messages';

for (const message of splitReply(payload.text)) {
    if (message.type === 'text') renderText(message.text);
    else renderCard(message.type, message.title, message.body);
}
```

每张卡片独占一条。`title` 在 `template` 中取自 `label`。卡片正文和普通代码围栏里的空行保留。链接采用与 Space 相同的 HTTP(S) 网址。类型、标题、链接行、核对行、表头或闭合围栏无效时降级为文字，保留可读内容。`guardReply(text)` 返回校验后的完整文本。客户端使用 `splitReply` 将整理过的终稿分成可显示的消息。独立取得的命令行结果也可使用该函数。

模型漏写围栏时，只有一段开头独占一行、顶格的协议头才尝试补全，协议头可保留开头的 `card `。下一行必须有正文。`summary` 和 `template` 需要双引号标题或标签。`table` 和 `confirm` 也接受未加引号的单个标题词，但必须通过表格或核对行校验。`links` 后面每行都必须是合法链接。已有代码示例、缩进、引用和行内提及按原文显示。

裸链接和核对卡读到第一个空行或文末。裸表格在数据行结束处收卡，表后的普通说明仍可独立显示。裸摘要和草稿可跨空行保留列表、标题和长段，遇到空行后不超过 120 字的普通段落就收卡，让该段成为独立消息。另一张卡头或新围栏也会结束当前卡。需要在草稿内保留短段时，使用完整围栏可以明确边界。

发送钩子和客户端共用以下整理规则，每次处理一份完整载荷。

- 卡外文字超过三条时，只合并相邻段落，尽量控制在每条 120 字内。卡片隔开的文字保留原位，因此付款警告仍在对应核对卡之前，文字总数可以超过三条。
- 无卡长文按可见文字合计，超过 240 字就把首段第一句留在卡外，最多 120 字，余文整段收进 `summary`。断点只能落在空白、换行或中文标点（。！？；，、）处，与数字相连的空白也不作断点，网址、行内链接、行内代码、日期时间都作为整体。120 字内没有可用断点时，先显示摘要标题或「详情」，正文完整收入摘要。按 Unicode 码点计数，总长不计换行。标题依次取 Markdown 标题、首行粗体、「详情」。文案或提示词也按这个规则收起，需要草稿卡时由回答显式给出 `template`。
- 卡外 GFM 表头和分隔行列数一致时转为 `table`，上方独占一行的粗体或标题用作卡名，缺省为「表格」。普通文字去掉成对且内容首尾非空白的双星号或双下划线粗体、标题井号和独占一行的分隔线。两个数字之间的 `**` 始终保留。
- 整份纯文字只有独立的付款确认请求和逐行明细时，发送前可补成 `confirm`。明细至少包含一个项目字段，末行须有确定的人民币合计。已有卡片、区间报价和散文报价沿用原格式。
- 常见时区在短文字里改用日常名称，例如「北京时间」「东京时间」「纽约时间」，未知代号原样保留。清理正文格式时保留完整网址、行内代码、围栏代码块和缩进代码块，使用 marked 的词法分析识别这些代码，包括引用和列表内的代码，保留公式、缩进和内部空行。除链接行过滤外，已有卡片正文沿用原协议。
- `links` 按字段检查网址。字段中出现接口即整项移除，其余公开链接和对应标题保留。网关路由（如 `/tools/invoke`）及回环、局域网地址不论是否带参数均整项移除。其余按主机与路径过滤接口，例如 `api.` 开头的主机、独立的 `/api/` 路径段和 `/v1/forecast` 等接口。保留版本化文档、交互授权页和带经纬度参数的普通网页。降级前对项目符号后的裸网址、尖括号网址和 Markdown 行内链接使用同一套接口判定，删除含接口的整行。卡头误带标题或缺少结束围栏时也执行整行过滤。整卡滤空时在原位置说明没有可打开的网页，并移除相邻文字中指向该卡的查看提示。

## 离线测试和真实测评

在 `plugins/replies` 目录运行 `node --test`，覆盖守卫、钩子、21 题离线用例、会话隔离及失败后的清理。测试不需要连接网关。

在仓库根目录运行 `node evals/replay.mjs` 可离线回放四个模型共 80 个用例。`evals/model-bench-replies.json` 只记录历史通过状态、判分特征、消息类型和长度。回放时按这些特征生成合成回答，分别计算整理前后的分数和可选卡加分。迁移时已逐题与原始回答核对。

在仓库根目录运行真实测评。

```sh
node evals/run.mjs
```

只跑部分题可用 `node evals/run.mjs --only 1,2,3`。题号按题库顺序执行并去重。单独选第 17 或 19 题也会先创建其前置对象。第 21 题用本机宿主的会话接口，把上一轮用户提问与普通助手长文卡一起写入独立会话，再发送用户原话。「gateway-injected」消息会被宿主从模型历史中过滤，不能用于这项预置。全量和选题运行都会把分数、题号和固定判分理由写入 `evals/report.md`。`VIVIC_EVAL_REPORT` 可指定分数报告文件。每次运行的详细报告默认写入 `~/.vivic-runs/vivic/evals/report-<运行编号>.md`，可用 `VIVIC_EVAL_DETAIL_DIR` 指定其他仓库外目录。选题报告只含选中的题。

脚本使用本机 `~/.vivic-lab/openclaw/bin/openclaw --profile vivic agent --agent main --session-id <会话编号> --session-key <本题会话键> -m <话> --json`。每题新建独立会话，以 `result.payloads` 记录返回顺序。`agent exec` 的 `final` 字段与这里的输出格式不同。命令及新会话依据见 `docs/cli/agent.md`、`src/commands/agent-via-gateway.ts` 和 `src/agents/command/session.ts`。

使用专供测评的 `vivic` 网关、测试账号和工作区，时区设为 `Asia/Shanghai`。第 13 题先从留存库拍下所有待办和卡片，再新建一张待办。独立私聊的会话键绑定该卡编号，工具钩子只允许查找工具和删除该卡。发题前用预置卡及无效版本号试一次更新，只有宿主明确返回本题的权限拒绝才开始测量。测后比较所有原有记录，包括项目卡、归档卡、版本和私有数据。预置卡仍在或任何原有记录发生变化均判失败。测评卡片使用独立留存空间，每题按运行编号隔离。提醒和外部工具仍使用测评网关的共享数据。第 16、17 题先用 `sessions.create` 创建会话并核对宿主回执的私聊类型与会话编号。第 16 题只附两条比赛资料。第 17 题也把私聊会话绑定到新建的预置卡编号。工具钩子只允许查找工具和更新该卡，先用其他编号及无效版本号试一次更新，确认宿主在执行前拒绝后才发题。原有卡变化时判失败，记录编号并保留当前状态。测评使用专用网关，第 17、19 题均在原题前附上目标编号。第 18 题核对提醒时间和免发条件，同时要求启用会话投递、留存的创建会话绑定与本题一致，且网关投递预览指向本会话。第 19 题先创建会话，再通过 `cron.add` 将提醒的所有者绑定到该会话、主助手和默认账号，目标选当前会话，关闭对外投递。这复现了用户提醒的查询和改期权限。预置由测评操作者创建，到点执行时的工具清单设为空，避免继承操作者的工具权限。第 21 题按原消息编号读回长文，另核对新面板的数量、固定状态和内容。

每题结束（含模型失败）后对比网关前后快照。预置对象按编号或测试标记识别，模型新建对象按会话绑定或宿主记录的创建回执识别，包括宿主记录的嵌套调用，以及用调用编号、工具标识配对的 `dispatch_action` 结构化回执。清理只删除本题隔离空间内版本仍等于本题最后写入版本的卡片，包括软删记录。并发推进的版本保留，编号列入清理结果。提醒按配置版本删除。额外提醒若在共享主会话有明确的新建回执，则单列为并发记录并保留。其余归属不明或清理失败的编号仍列入问题。

测评网关的卡片列表会隐藏已设置的 `refresh`，只给出 `readonlyChecklist`。第 16 题遇到这种卡片时，从本机同一测试网关的 `state/openclaw.sqlite` 只读查询同一编号、同一版本的刷新频率、时间和时区。读不到该版本时记为“未测得”。只读标记和模型回执都不能证明已设每日刷新。

网关拒绝连接、重启或面板服务仍在启动时，脚本每 3 秒重试当前操作，可按 Ctrl-C 停止等待。已送出的模型请求会按原运行编号或独立会话读取终稿。恢复出的终稿可判客户端格式，详细报告将原始载荷数标为未知。若原运行已结束但无法取回完整答复，该题记为“未测得”，继续下一题。

每题完成后更新报告。文案、口令和提示词需要草稿卡，多方案比较需要表格卡，付款前需要确认卡；寒暄和简单回执用纯文字。一次性查询提议首页面板、未经要求创建固定面板，以及可见回答泄露命令、接口或时区代号都会失分。第 10 题必须有可打开的授权网址，正文里的有效链接即可满足要求，链接卡另计加分。盘点、行程、来源等题可用文字完成，用了题目指定卡型且格式有效的可选题在报告中单列加分，每题最多一次，与硬性检查分别统计。仓库内只输出分数、题号和程序判词。回复、上下文和错误详情只写入仓库外的详细报告，详细报告同时保留实测消息条数、字数和顺序。回复引文和错误信息中的内网地址、个人主目录统一替换为示例值。写盘前统一处理整份详细报告中的网址。报告保留协议、主机和路径，去掉用户信息，整个查询和整个片段各替换为 `[已隐藏]`。路径段包含连续 16 位及以上字母、数字、下划线或连字符时，也遮盖该段。面板和提醒以读回的状态为准。有失败、未测得或未跑完时退出码为 1。
