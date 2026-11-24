import { createHash, randomUUID } from 'node:crypto';
import { parts } from './blocks.js';
import { ChecklistMatchError, SpaceError } from './errors.js';

const minute = 60_000;
const sessionPrefix = 'subagent:vivic-panel-';
export function isRefreshSession(key) {
    return typeof key === 'string' && /(?:^|:)subagent:vivic-panel-/.test(key);
}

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
    const active = new Map(), sessions = new Map();
    const lifetime = new AbortController();
    const current = () => lifetime.signal.throwIfAborted();

    async function update(id) {
        current();
        const card = cards.panel(id);
        let hash = card.refreshHash, staged, status = 'ok', sessionKey, session, refreshError;
        try {
            const agentId = card.refreshAgentId ?? await host.defaultAgentId();
            const source = await host.readSource(card.refresh.source, agentId, lifetime.signal);
            current();
            const digest = createHash('sha256').update(source).digest('hex');
            if (digest !== hash) {
                sessionKey = `agent:${agentId}:${sessionPrefix}${randomUUID()}`;
                session = { card, content: source.toString('utf8') };
                sessions.set(sessionKey, session);
                const message = JSON.stringify({ id, title: card.title, blocks: card.blocks, type: card.type, data: card.data,
                    use: card.refresh.use, content: session.content });
                await host.runAgent({ sessionKey, message, signal: lifetime.signal, assertCurrent() {
                    current();
                    if (cards.panel(id) !== card) throw new SpaceError(409, '面板已被改动');
                } });
                if (session.failure) throw session.failure;
                if (!session.staged) throw new Error('助手没有更新指定的面板');
                staged = session.staged;
                hash = digest;
            }
        } catch (error) {
            if (session?.failure) {
                status = 'failed';
                refreshError = session.failure.message;
            } else status = failureStatus(error);
        } finally {
            if (sessionKey) sessions.delete(sessionKey);
        }
        const { refreshedAt, refreshCheckedAt } = await cards.finishRefresh(card, staged, status, hash, current, refreshError);
        return { id, refreshStatus: status, refreshCheckedAt, ...(refreshedAt !== undefined && { refreshedAt }),
            ...(refreshError && { refreshError }), updated: Boolean(staged) };
    }

    function refresh(id, manual = false) {
        const pending = active.get(id);
        if (pending) {
            // A manual request can follow a data edit after this check read the source.
            if (manual && !pending.recheck) {
                const recheck = () => refresh(id);
                pending.recheck = pending.work.then(recheck, recheck);
            }
            return pending.recheck ?? pending.work;
        }
        const work = update(id).finally(() => active.delete(id));
        active.set(id, { work });
        return work;
    }

    return {
        refreshNow: id => refresh(id, true),
        async tick() {
            const at = now();
            await Promise.all(cards.panels().filter(card => !active.has(card.id) && due(card, at)).map(card => refresh(card.id)));
        },
        stage(sessionKey, input) {
            current();
            const session = sessions.get(sessionKey);
            if (!session || input.action !== 'update' || input.id !== session.card.id)
                throw new SpaceError(403, '刷新助手只能更新本次指定的面板');
            const allowed = ['action', 'id', 'expectedVersion', 'title', 'blocks', 'data'];
            if (Object.keys(input).some(key => !allowed.includes(key)) || input.blocks === undefined)
                throw new SpaceError(400, '刷新必须提交完整的新 blocks，只可同时更新 title 和 data');
            if (input.expectedVersion !== undefined && input.expectedVersion !== session.card.version)
                throw new SpaceError(409, '面板版本不符');
            if (session.failure) throw session.failure;
            try { session.staged = cards.prepareRefresh(session.card, input, session.content); }
            catch (error) {
                if (error instanceof ChecklistMatchError) session.failure = error;
                throw error;
            }
            return { id: input.id };
        },
        stop() { lifetime.abort(); },
    };
}
