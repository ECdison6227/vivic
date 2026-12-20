import { guardReply } from './messages.js';
import { restrictCardEvalCall } from './eval-scope.js';
import { readDeviceContext, shortReplies } from './device-context.js';
import { createReactionGuard, reactionInstructions } from './reactions.js';

// OpenClaw joins visible blocks with newlines, separately for commentary and the final answer.
// A fence and its body can be in different blocks, even with tool or media blocks between them.
function guardContent(content) {
    if (typeof content === 'string') return guardReply(content);
    if (!Array.isArray(content)) return content;
    const groups = new Map();
    for (const [i, part] of content.entries()) {
        if (part?.type !== 'text' || typeof part.text !== 'string' || !part.text.trim()) continue;
        let phase;
        if (typeof part.textSignature === 'string' && part.textSignature.startsWith('{')) {
            try {
                const signature = JSON.parse(part.textSignature);
                if (signature.v === 1 && ['final_answer', 'commentary'].includes(signature.phase)) phase = signature.phase;
            } catch { /* Legacy opaque signature. */ }
        }
        if (!groups.has(phase)) groups.set(phase, []);
        groups.get(phase).push(i);
    }
    let result = content;
    for (const indices of groups.values()) {
        const texts = indices.map(i => content[i].text);
        const source = texts.join('\n');
        const guarded = guardReply(source);
        if (guarded === source) continue;
        const parts = texts.map(guardReply);
        const separate = parts.join('\n') === guarded;
        if (result === content) result = content.slice();
        indices.forEach((i, n) => {
            const text = separate ? parts[n] : n === 0 ? guarded : '';
            if (text !== content[i].text) result[i] = { ...content[i], text };
        });
    }
    return result;
}

function instructions(timezone) {
    return [
        '回答格式按用途选卡。成品先用一句短文字交代前提，再给卡。消息间留空行，一卡一条。照例保留首尾三个反引号。',
        '回传图片或文件时，MEDIA:<路径> 必须严格独占一行，写在卡片代码围栏外。路径末尾紧跟换行符，严禁在同一行路径后继续写说明文字，严禁包在 ```card 内部。',
        '整段复制的文案、通知、提示词和短口令都用 template。\n用户：写句明早九点开会的通知。\n回答：发群里用这句。\n\n```card template label="通知"\n明早九点开会。\n```',
        '给多个方案让用户选，用 table；表后推荐并请用户回复选择。\n用户：同一段路，步行20分钟、骑车8分钟，怎么选？\n回答：按耗时比较。\n\n```card table title="出行"\n方式 | 用时\n--- | ---\n步行 | 20分钟\n骑车 | 8分钟\n```\n\n赶时间推荐骑车，你选哪个？',
        '花钱或对外提交前用 confirm 核对，等用户确认。合计放末行，价格未知写待核实。\n用户：订一张30元的票，先核对。\n回答：请核对后再确认付款。\n\n```card confirm title="订票"\n票数 | 1张\n合计 | 30元\n```',
        '其余结论、回执、追问默认一两条无标题短文字（每条 15–50 字，不同意思用空行隔开会自动发成独立短气泡，不把多段话堆成一大段）。' + shortReplies + '盘点、分组可用表格。超过约 400 字或行程、调研按需用 card summary title="标题" 写 Markdown。',
        '天气同时说明天等相对日期和具体日期。授权、报名、来源给用户能打开的网页，可用 card links，每行「标题 | 网址」或只写网址。不给接口地址。\n```card links\n活动官网 | https://example.org\n```',
        '用日常说法讲结果、影响和下一步，不提内部工具名、命令、配置项或内部状态。按工具实际结果回执，固定、刷新、提醒改期分别得到确认。失败或结果不明时说清哪一步，不让用户换管理员账号或去后台页面操作。',
        '一次性查询答完就结束。回答卡绝不自动固定。',
        '提醒写全事项和条件，如“下载教资准考证，若已打印就不用发”，改期保留原条件。回执含日期、星期、时间、时区。按用户指定时区，未指定用 ' + timezone + '。用日常名称，如把 Asia/Shanghai 说成“北京时间”。',
        reactionInstructions(),
    ].join('\n');
}

export function registerReplies(api) {
    const guardReaction = createReactionGuard();
    const guardToolCall = (event, ctx) => restrictCardEvalCall(event, ctx) ?? guardReaction(event, ctx);
    api.on('before_tool_call', guardToolCall);
    const rules = instructions(api.config?.agents?.defaults?.userTimezone?.trim() || 'Asia/Shanghai');
    api.on('before_prompt_build', (_event, ctx) => {
        if (ctx.agentId === 'main') return { prependSystemContext: rules };
    });
    // Pairing is owner-only. Card editing also admits other operators, so
    // check both finalized tools and the host's current private session.
    api.on('before_prompt_build', async (_event, ctx) => {
        const { agentId, sessionKey, sessionId, runId } = ctx;
        if (agentId !== 'main' || ctx.memoryAudience?.kind === 'conversation' || !sessionKey || !sessionId) return;
        let entry, panel, device = '';
        try {
            const tools = ctx.toolAuthority;
            if (!tools) return;
            const pair = tools.allows('vivic_space_pair');
            panel = pair && tools.allows('vivic_card');
            // These tools are only registered for the owner. Never trust a claim in the message.
            if ((pair || tools.allows('vivic_set_timer')) && !/(?:^|:)(?:subagent|acp|cron):/i.test(sessionKey))
                device = readDeviceContext(api.runtime?.state?.resolveStateDir?.());
            if (!panel && !device) return;
            const session = api.runtime.agent.session;
            const storePath = session.resolveStorePath(api.config?.session?.store, { agentId });
            const read = { agentId, sessionKey, storePath, readConsistency: 'latest' };
            const getEntry = session.getSessionEntryAsync ?? session.getSessionEntry;
            entry = await getEntry.call(session, read);
        } catch {
            return;
        }
        if (ctx.runId === runId && ctx.sessionKey === sessionKey && ctx.agentId === agentId &&
            ctx.sessionId === sessionId && entry?.chatType === 'direct' && entry.sessionId === sessionId) return {
            prependContext: [device, panel && '只有持续跟踪或反复查看变化才提议首页面板。用户明确要求建面板或说“把这个放到首页”“放到屏幕上”时，先回一句正在建，用 vivic_card（action=create、kind=pinned、pinned=true）从所指内容新建独立面板，保留聊天原卡，不用 show_widget 或看板。成功后说明在首页或大屏上的位置。'].filter(Boolean).join('\n'),
        };
    }, { requiresToolAuthority: true });
    api.on('before_message_write', (event, ctx = {}) => {
        const { message } = event;
        const key = ctx.sessionKey ?? event.sessionKey;
        const agent = ctx.agentId ?? event.agentId ?? /^agent:([^:]+):/i.exec(key)?.[1];
        if (agent !== 'main' || /(?:^|:)(?:subagent|acp|cron):/i.test(key) ||
            message.role !== 'assistant' || message.display === false || message.stopReason === 'toolUse') return;
        let result = message;
        // When the host supplies a display projection, content is a separate model transcript.
        const fields = Array.isArray(message.openclawDisplayContent) ? ['openclawDisplayContent'] : ['content', 'text'];
        if (Array.isArray(message.openclawDisplayContent) && typeof message.text === 'string' &&
            message.openclawDisplayContent.filter(p => p?.type === 'text').map(p => p.text).join('\n') === message.text) fields.push('text');
        for (const key of fields) {
            const content = guardContent(message[key]);
            if (content !== message[key]) {
                if (result === message) result = { ...message };
                result[key] = content;
            }
        }
        if (result !== message) return { message: result };
    }, { priority: -100 });
    api.on('reply_payload_sending', ({ kind, payload }) => {
        if (kind === 'tool' || typeof payload.text !== 'string') return;
        const text = guardReply(payload.text);
        if (text !== payload.text) return { payload: { ...payload, text } };
    }, { priority: -100 });
}
