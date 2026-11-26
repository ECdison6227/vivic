import { setTimeout as sleep } from 'node:timers/promises';
import { listJobs } from './state.mjs';

// OpenClaw adds the dispatch warning on a transport failure after the request was sent.
const sent = error => Boolean(error.runId) || /request was already sent|outcome is unknown|your request may have completed/i.test(error.message);
function unavailable(error) {
    if (/unauthorized|forbidden|pairing required|authentication failed|gateway closed \(1008/i.test(error.message)) return false;
    return error.type === 'gateway_transport_error' || /\bgateway (?:not reachable|unavailable|closed \((?:1000|1001|1006|1012|1013)|timeout after)|^connect (?:ECONNREFUSED|ECONNRESET)|^ECONNREFUSED\b/i.test(error.message) ||
        /(?:couldn't connect to|lost the connection to) OpenClaw/i.test(error.message) ||
        /(?:unknown method:\s*vivic\.space\.cards\.(?!evalCards)\w+|大屏服务尚未启动)/i.test(error.message);
}

function messageText(message) {
    return typeof message.content === 'string' ? message.content :
        message.content?.filter(part => part.type === 'text').map(part => part.text).join('\n');
}

function includesMeasuredTurn(messages, prompt, originalMessageId) {
    if (!originalMessageId) return true;
    // The seed already contains a user and a final reply. Only a later question can start the measured turn.
    const seed = messages.findIndex(m => m.__openclaw?.id === originalMessageId);
    if (seed >= 0) return messages.slice(seed + 1).some(m => m.role === 'user');
    return messages.some(m => m.role === 'user' && messageText(m) === prompt);
}

export function reconnectGateway(host, { signal, pause = () => sleep(3000, undefined, { signal }),
    onWait = () => console.error('网关或面板服务暂不可用，等待恢复后继续当前题。') } = {}) {
    async function retry(operation, replayAfterSend) {
        let previous;
        for (;;) {
            try { return await operation(previous); }
            catch (error) {
                if (!unavailable(error) || (sent(error) && !replayAfterSend)) throw error;
                if (!previous) onWait();
                previous = error;
                signal?.throwIfAborted();
                await pause();
            }
        }
    }

    async function rpc(method, params) {
        const deleting = method === 'cron.remove';
        // Both fixture creates have stable declaration/ref keys; deletes carry original revisions.
        const replayable = ['cron.list', 'sessions.get', 'chat.history', 'chat.message.get', 'agent.wait'].includes(method) ||
            (method === 'vivic.space.cards.evalCards' && (params.action !== 'create' || params.fields?.ref)) ||
            (method === 'sessions.create' && params.idempotencyKey) ||
            (method === 'cron.add' && params.declarationKey) ||
            (method === 'cron.remove' && params.expectedConfigRevision);
        return retry(async previous => {
            if (deleting && previous) {
                const row = (await listJobs(rpc, false)).find(job => job.id === params.id);
                if (!row || row.status === 'deleted') return { removed: true };
            }
            return host.rpc(method, params);
        }, replayable);
    }

    async function turn(sessionId, prompt, key, originalMessageId) {
        let runId;
        try {
            const response = await retry(() => host.agent(sessionId, prompt, key), false);
            if (response.status !== 'in_flight') return { response };
            runId = response.runId;
        } catch (error) {
            if (!sent(error) || (!unavailable(error) && !error.runId)) throw error;
            runId = error.runId;
        }
        // This session has exactly one measured turn. Read its outcome without executing it twice.
        for (;;) {
            signal?.throwIfAborted();
            const terminal = runId && await rpc('agent.wait', { runId, timeoutMs: 10000 }).catch(error => {
                if (!/run (?:was )?not found|unknown run/i.test(error.message)) throw error;
            });
            if (terminal?.status === 'ok' && terminal.terminalReply) {
                const { disposition, text } = terminal.terminalReply;
                // The host can cap terminal text at 4096 code units with a trailing ellipsis.
                if (disposition !== 'visible' || (typeof text === 'string' && !text.endsWith('…')))
                    return { response: { payloads: disposition === 'visible' ? [{ text }] : [] }, source: '运行终态' };
            }
            if (terminal?.status === 'error' && terminal.stopReason !== 'restart') throw new Error(terminal.error || '原运行执行失败');
            const history = await rpc('chat.history', { sessionKey: key, limit: 100 });
            if (terminal?.status === 'pending' || history.sessionInfo?.hasActiveRun || history.inFlightRun) {
                await pause();
                continue;
            }
            const messages = history.messages ?? [];
            const last = messages.at(-1);
            if (includesMeasuredTurn(messages, prompt, originalMessageId) && last?.role === 'assistant' && ['stop', 'end_turn'].includes(last.stopReason) &&
                !last.__openclaw?.truncated && last.phase !== 'commentary') {
                const text = messageText(last);
                if (text?.trim()) return { response: { payloads: [{ text }] }, source: '会话终稿' };
            }
            return { unavailableResult: `重连后未找到原运行${runId ? ' ' + runId : ''}的完整终稿，未重复执行。` };
        }
    }
    return { rpc, turn };
}
