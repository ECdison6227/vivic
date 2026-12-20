const REACTIONS = new Set(['👍', '👌', '🎉', '❤️', '🙏', '😊']);
const REACTION_GUIDANCE = '收到用户交代完任务、分享进展或道谢等适合轻互动的消息时，可在正常回答之外调用 message（action="react"）给该用户消息补一个贴切的单表情，只从 👍、👌、🎉、❤️、🙏、😊 中选一个。messageId 使用本轮当前用户消息标识；纯工具执行、错误、敏感或严肃话题、连续闲聊以及需要继续追问时不要加。每条用户消息最多一次，不要为工具调用逐项回表情，不在正文堆砌表情。频道不支持时安静跳过，不影响正常回答。';

export function reactionInstructions() {
  return REACTION_GUIDANCE;
}

export function createReactionGuard() {
    const reacted = new Map();
    const reactedRuns = new Set();
    return function guardReaction(event = {}, ctx = {}) {
        const { toolName } = event;
        const params = toolName === 'dispatch_action' ? event.params?.args : event.params;
        const target = toolName === 'dispatch_action' ? event.params?.id : toolName;
        if (!['message', 'openclaw:message'].includes(target) || params?.action !== 'react') return;
        const emoji = params.emoji;
        const messageId = params.messageId;
        const rawSessionKey = ctx.sessionKey ?? event.sessionKey;
        const sessionKey = typeof rawSessionKey === 'string' && rawSessionKey.trim() ? rawSessionKey.trim() : 'main';
        const agent = ctx.agentId ?? event.agentId ?? /^agent:([^:]+):/i.exec(sessionKey)?.[1];
        if (!REACTIONS.has(emoji) || typeof messageId !== 'string' || !messageId.trim() || params.remove === true ||
            params.clearAll === true || agent !== 'main' || /(?:^|:)(?:subagent|acp|cron):/i.test(sessionKey)) {
            return { block: true, blockReason: '仅允许主助手给指定用户消息添加一个轻互动表情。' };
        }
        const runId = ctx.runId ?? event.runId;
        if (typeof runId === 'string' && runId.trim() && reactedRuns.has(runId.trim())) {
            return { block: true, blockReason: '本轮回复已经回过一次表情，请不要批量刷屏。' };
        }
        const key = `${sessionKey}:${messageId}`;
        if (reacted.has(key)) return { block: true, blockReason: '这条消息已经回过表情，请不要重复。' };
        reacted.set(key, emoji);
        while (reacted.size > 200) reacted.delete(reacted.keys().next().value);
        if (typeof runId === 'string' && runId.trim()) {
            reactedRuns.add(runId.trim());
            while (reactedRuns.size > 200) reactedRuns.delete(reactedRuns.values().next().value);
        }
    };
}
