import { createHash } from 'node:crypto';
import { parts } from './blocks.js';
import { MissingSourceAgentError, SpaceError } from './errors.js';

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
            const digest = createHash('sha256').update(source).digest('hex');
            if (manual || digest !== card.refreshHash) {
                const assertCurrent = () => {
                    signal.throwIfAborted();
                    if (cards.panel(id) !== card) throw new SpaceError(409, '面板已被改动');
                };
                const text = source.toString('utf8');
                const todo = card.type === 'TodoCard';
                const response = await host.renderPanel({ agentId, title: card.title, use: card.refresh.use,
                    content: text, todo, signal, assertCurrent });
                const taskCounts = todo ? await host.markdownTaskCounts(text) : undefined;
                assertCurrent();
                content = cards.prepareRefresh(card, JSON.parse(response), taskCounts);
                hash = digest;
            }
        } catch (error) {
            if (error instanceof MissingSourceAgentError) {
                status = 'failed';
                refreshError = error.message;
            } else if (error?.code === 'LLM_COMPLETION_NOT_AUTHORIZED') {
                status = 'failed';
                refreshError = /allowlist/i.test(error.message)
                    ? '刷新模型不在网关的模型许可名单内'
                    : '网关未授权插件使用所选助手或模型';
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
        // Each manual request gets a fresh read and generation, after any in-flight check.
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
