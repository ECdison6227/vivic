import { createHash } from 'node:crypto';
import { parts } from './blocks.js';
import { decodeSource } from './source-text.js';
import { MissingSourceAgentError, SpaceError } from './errors.js';

export async function loadSourceParser() {
    try {
        return await import('./todo-markdown.js');
    } catch (error) {
        if (error.code !== 'ERR_MODULE_NOT_FOUND' && error.code !== 'MODULE_NOT_FOUND') throw error;
        throw new SpaceError(503, '面板解析依赖（marked、htmlparser2）未安装完整，请在仓库的 plugins/space 目录运行 npm ci --omit=dev，然后重启网关');
    }
}

const minute = 60_000;
function dailySlot(p, scheduledMinute) {
    const localDate = Date.UTC(p.y, p.mo - 1, p.d);
    return localDate - (p.h * 60 + p.mi < scheduledMinute ? 86_400_000 : 0);
}

function due(card, now) {
    const { rhythm, at = '00:00', timezone } = card.refresh;
    if (rhythm === 'none') return false;
    const last = Math.max(card.refreshCheckedAt ?? 0, card.refreshSince ?? card.createdAt);
    if (last >= now) return false;
    const [h, m] = at.split(':').map(Number);
    const local = parts(now, timezone);
    if (rhythm === 'hourly') {
        const minutesPastSlot = (local.mi - m + 60) % 60;
        return Math.floor(now / minute) * minute - minutesPastSlot * minute > last;
    }
    return dailySlot(local, h * 60 + m) > dailySlot(parts(last, timezone), h * 60 + m);
}

function failureStatus(error) {
    const status = error?.status ?? error?.statusCode;
    const reason = String(error?.message ?? error);
    if ([402, 429].includes(status) || /\b(?:402|429|quota|billing|rate[ _-]?limit\w*|insufficient[_ ](?:credits?|funds|quota))\b|额度不足/i.test(reason))
        return 'limited';
    if ([401, 403].includes(status) || /\b(?:401|403|unauthorized|unauthenticated|forbidden|authentication\w*|invalid[_ ](?:api[_ ]key|grant)|token[_ ]expired)\b|需要重连/i.test(reason))
        return 'needs_reconnect';
    return 'failed';
}

function completionPermissionError(reason) {
    const policy = 'plugins.entries.vivic-space.llm.';
    if (/allowlist/i.test(reason)) {
        const field = /model override/i.test(reason) ? 'allowedModels' : 'allowedCompletionModels';
        return '刷新模型未获许可，请核对 ' + policy + field + ' 中的模型编号';
    }
    if (/override .*model/i.test(reason)) return '使用辅助模型需要 ' + policy + 'allowModelOverride = true';
    if (/override .*agent/i.test(reason)) return '跨助手刷新需要 ' + policy + 'allowAgentIdOverride = true';
    return '网关未授权此次模型调用，请检查网关日志';
}

export function panelReceipt(card) {
    const { refresh } = card;
    let how = '未设自动更新';
    if (refresh) {
        const at = refresh.at ?? '00:00';
        if (refresh.rhythm === 'daily') how = `每天 ${at}（${refresh.timezone}）检查来源，有变化时更新`;
        if (refresh.rhythm === 'hourly') how = `每小时第 ${at.slice(3)} 分钟（${refresh.timezone}）检查来源，有变化时更新`;
        if (refresh.rhythm === 'none') how = '按需手动刷新';
    }
    return `「${card.title}」已上首页，${how}。`;
}

export function createPanelRefresh(cards, host, now) {
    const active = new Map();
    const lifetime = new AbortController();
    const current = () => lifetime.signal.throwIfAborted();

    async function update(id, signal, manual) {
        current();
        const card = cards.panel(id);
        let hash, content, refreshError, status = 'ok';
        try {
            if (card.refresh.source.type === 'memory_file' && !card.refreshAgentId) throw new MissingSourceAgentError();
            const agentId = card.refreshAgentId ?? await host.defaultAgentId();
            const source = await host.readSource(card.refresh.source, agentId, signal);
            signal.throwIfAborted();
            const todo = card.type === 'TodoCard';
            const text = decodeSource(source.bytes, source.contentType);
            if (!text.trim()) throw new SpaceError(400, '来源正文为空');
            const { items, content: modelSource } = todo || text.includes('<')
                ? (await loadSourceParser()).parsePanelSource(text, todo, card.refreshHash?.startsWith('markdown:'))
                : { content: text };
            // Recheck results from before GFM extraction or HTML removal, even for identical source bytes.
            const format = items !== undefined ? 'markdown:visible:' : modelSource !== text ? 'prose:visible:' : '';
            const digest = format + createHash('sha256').update(text).digest('hex');
            if (manual || digest !== card.refreshHash) {
                const assertCurrent = () => {
                    signal.throwIfAborted();
                    if (cards.panel(id) !== card) throw new SpaceError(409, '面板已被改动');
                };
                assertCurrent();
                const input = items === undefined
                    ? JSON.parse(await host.renderPanel({ agentId, title: card.title, use: card.refresh.use, content: modelSource, todo, signal, assertCurrent }))
                    : { items };
                assertCurrent();
                content = cards.prepareRefresh(card, input, items !== undefined);
                hash = digest;
            }
        } catch (error) {
            if (error instanceof MissingSourceAgentError || (error instanceof SpaceError && error.status === 503)) {
                status = 'failed';
                refreshError = error.message;
            } else if (error?.code === 'LLM_COMPLETION_NOT_AUTHORIZED') {
                status = 'failed';
                refreshError = completionPermissionError(error.message);
            } else status = failureStatus(error);
        }
        const { refreshedAt, refreshCheckedAt } = await cards.finishRefresh(card, content, status, hash, current, refreshError);
        return { id, refreshStatus: status, refreshCheckedAt, ...(refreshedAt !== undefined && { refreshedAt }),
            ...(refreshError && { refreshError }), updated: Boolean(content) };
    }

    function refresh(id, manual = false) {
        const entry = active.get(id) ?? {};
        if (entry.work && !manual) return entry.work;
        const run = () => {
            entry.controller = new AbortController();
            return update(id, AbortSignal.any([lifetime.signal, entry.controller.signal]), manual);
        };
        // Each manual request rereads its source after any in-flight check.
        const work = (entry.work ? entry.work.then(run, run) : run()).finally(() => {
            if (entry.work === work) active.delete(id);
        });
        entry.work = work;
        active.set(id, entry);
        return work;
    }

    return {
        cardChanged(id) { active.get(id)?.controller.abort(); },
        refreshNow: id => refresh(id, true),
        async tick() {
            const at = now();
            await Promise.all(cards.panels().filter(card => !active.has(card.id) && due(card, at)).map(card => refresh(card.id)));
        },
        stop() { lifetime.abort(); },
    };
}
