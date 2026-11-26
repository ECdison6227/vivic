// Session keys are case-insensitive, while card IDs are case-sensitive.
const prefix = 'agent:main:vivic-eval:';
export const evalScopes = {
    13: { name: 'clear-todo', action: 'delete', denial: '本次待办清理只允许删除本题预置的卡片。' },
    17: { name: 'edit-panel', action: 'update', denial: '本次面板编辑只允许更新本题预置的卡片。' },
};

export function cardEvalSessionKey(caseId, runId, cardId) {
    return prefix + evalScopes[caseId].name + ':' + runId + ':' + Buffer.from(cardId).toString('hex');
}

export function restrictCardEvalCall({ toolName, params }, { sessionKey }) {
    const key = sessionKey?.toLowerCase();
    if (!key?.startsWith(prefix)) return;
    const [name, runId, cardHex, extra] = key.slice(prefix.length).split(':');
    const scope = Object.values(evalScopes).find(scope => scope.name === name);
    if (!scope) return;
    if (toolName === 'tool_search' || toolName === 'tool_describe') return;
    const dispatch = toolName === 'dispatch_action' &&
        ['openclaw:vivic-space:vivic_card', 'vivic_card'].includes(params?.id);
    const input = dispatch ? params.args : params;
    if (runId && extra === undefined && (dispatch || toolName === 'vivic_card') &&
        input?.action === scope.action && typeof input.id === 'string' && input.id &&
        Buffer.from(input.id).toString('hex') === cardHex) return;
    return { block: true, blockReason: scope.denial };
}
