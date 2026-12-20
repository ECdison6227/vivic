import { DatabaseSync } from 'node:sqlite';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { reminderDate } from './score.mjs';
import { cardEvalSessionKey, evalScopes, qualifiedCardToolId } from '../plugins/replies/lib/eval-scope.js';

// The client feed omits project cards and private fields. Keep full rows in memory only.
export function readCardRecords(databasePath) {
    const db = new DatabaseSync(databasePath, { readOnly: true });
    try {
        const rows = db.prepare(`SELECT entry_key, value_json FROM plugin_state_entries
            WHERE plugin_id = 'vivic-space' AND namespace = '@retained.cards'`).all();
        return new Map(rows.map(row => [row.entry_key, JSON.parse(row.value_json)]));
    } finally { db.close(); }
}

// The production snapshot is read-only, including its versions.
export function changedCardIds(baseline, records) {
    const changed = [];
    for (const [id, prior] of baseline) {
        const current = records.get(id);
        if (!isDeepStrictEqual(prior, current))
            changed.push(id);
    }
    return changed;
}

// cron.list deliberately omits the immutable binding. A public owner or execution key
// does not prove which conversation will receive the announcement.
export function readReminderSource(databasePath, id) {
    const db = new DatabaseSync(databasePath, { readOnly: true });
    try {
        const rows = db.prepare(`SELECT json_extract(job_json, '$.sourceConversation.sessionKey') AS sessionKey,
            json_extract(job_json, '$.sourceConversation.sessionId') AS sessionId FROM cron_jobs WHERE job_id = ?`).all(id);
        if (rows.length !== 1) throw new Error('无法唯一确定提醒的留存记录');
        return rows[0];
    } finally { db.close(); }
}

// cards.list is a client view. Read only the schedule of the same retained
// revision, without exposing the panel's private source or instructions.
export function readPanelSchedule(databasePath, card, run) {
    const db = new DatabaseSync(databasePath, { readOnly: true });
    try {
        const schedule = db.prepare(`SELECT json_extract(value_json, '$.refresh.rhythm') AS rhythm,
                json_extract(value_json, '$.refresh.at') AS at, json_extract(value_json, '$.refresh.timezone') AS timezone
            FROM plugin_state_entries WHERE plugin_id = 'vivic-space' AND namespace = '@retained.evalCards'
                AND entry_key = ? AND json_extract(value_json, '$.version') = ?`).get(run + '/' + card.id, card.version);
        if (!schedule) throw new Error(`找不到面板 ${card.id} 的版本 ${card.version}`);
        return schedule;
    } finally { db.close(); }
}

export async function listJobs(rpc, deliveryPreviews) {
    const jobs = [];
    let offset = 0;
    while (true) {
        const page = await rpc('cron.list', { includeDisabled: true, includeDeliveryPreviews: deliveryPreviews, limit: 200, offset });
        if (!Array.isArray(page.jobs)) throw new Error('cron.list 缺少 jobs');
        for (const job of page.jobs)
            jobs.push(deliveryPreviews ? { ...job, deliveryPreview: page.deliveryPreviews?.[job.id] } : job);
        if (!page.hasMore) return jobs;
        if (!Number.isSafeInteger(page.nextOffset) || page.nextOffset <= offset) throw new Error('cron.list 分页游标无效');
        offset = page.nextOffset;
    }
}

export async function snapshot(rpc, { run, readCardRecords, deliveryPreviews = false } = {}) {
    const cards = await rpc('vivic.space.cards.evalCards', { action: 'list', run });
    const jobs = await listJobs(rpc, deliveryPreviews);
    if (!Array.isArray(cards.cards) || !Array.isArray(cards.removed)) throw new Error('面板快照格式错误');
    return {
        cards: new Map([...cards.removed.map(id => [id, { id, status: 'deleted' }]), ...cards.cards.map(c => [c.id, c])]),
        ...(readCardRecords && { cardRecords: structuredClone(await readCardRecords()) }),
        jobs: new Map(jobs.map(job => [job.id, job])),
    };
}

// Load the same installation as the benchmark CLI, only for a seeded conversation.
export async function seedPreviousTurn(stateDir, { key, sessionId }, reply) {
    const sdk = createRequire(join(homedir(), '.vivic-lab/openclaw/lib/eval.cjs'));
    const { appendSessionTranscriptMessagesByIdentity } = await import(sdk.resolve('openclaw/plugin-sdk/session-transcript-runtime'));
    const { createAgentHarnessAssistantMessage } = await import(sdk.resolve('openclaw/plugin-sdk/agent-harness-attempt-runtime'));
    const timestamp = Date.now();
    const assistant = createAgentHarnessAssistantMessage(
        { api: 'openai-responses', provider: 'vivic-eval', modelId: 'fixture' }, reply, { aborted: false, timestamp });
    const results = await appendSessionTranscriptMessagesByIdentity({
        agentId: 'main', sessionKey: key, sessionId, storePath: join(stateDir, 'agents/main/agent/openclaw-agent.sqlite'),
        messages: [
            { message: { role: 'user', content: '帮我整理一下比赛准备清单。', timestamp } },
            { message: assistant },
        ],
    });
    return results[1]?.messageId;
}

export async function setupCase(rpc, item, ctx, seedTurn, before) {
    const scope = evalScopes[item.id];
    if (scope) {
        if (!before?.cardRecords) throw new Error('缺少全量卡片快照，无法开始测评');
        const fixture = item.id === 13 ? {
            kind: 'task', type: 'TodoCard', title: '本题待办', ref: ctx.tag,
            data: { record: { displayProps: { items: [{ id: 'check', text: '核对本题清单', done: false }] } } },
        } : {
            kind: 'pinned', title: '我的比赛', ref: ctx.tag,
            blocks: [{ type: 'list', items: [{ title: '已结束的比赛', done: true }, { title: '进行中的比赛', done: false }] }],
        };
        const { card } = await rpc('vivic.space.cards.evalCards', { action: 'create', run: ctx.tag, fields: fixture });
        if (typeof card?.id !== 'string' || !card.id || before.cardRecords.has(card.id) || before.cards.has(card.id))
            throw new Error('未能确认本题卡片是新建对象');
        if (card.origin?.app !== ctx.tag) throw new Error('无法确认预置卡片属于本轮隔离存储');
        ctx.fixtureId = card.id;
        ctx.key = cardEvalSessionKey(item.id, ctx.sessionId, card.id);
    }
    const needsDirect = [13, 16, 17].includes(item.id);
    if (needsDirect || item.previousReply || item.id === 19) {
        const session = await rpc('sessions.create', { key: ctx.key, agentId: 'main', idempotencyKey: ctx.tag });
        if (session.key !== ctx.key || !session.sessionId) throw new Error('未能创建预置测试对象的会话');
        ctx.sessionId = session.sessionId;
        if (needsDirect && (session.entry?.chatType !== 'direct' || session.entry.sessionId !== ctx.sessionId))
            throw new Error('宿主未确认本题会话为私聊');
    }
    if (item.previousReply) {
        ctx.originalMessageId = await seedTurn(ctx, item.previousReply);
        if (!ctx.originalMessageId) throw new Error('前置长文卡缺少原消息编号');
        return '';
    }
    if (scope) {
        // Even without the plugin this probe cannot mutate the fixture: versions start at one.
        const probeId = item.id === 13 ? ctx.fixtureId : 'probe-' + ctx.tag;
        const probe = await rpc('tools.invoke', { sessionKey: ctx.key, name: 'vivic_card',
            args: { action: 'update', id: probeId, expectedVersion: 0 } });
        if (probe.ok !== false || probe.error?.code !== 'forbidden' || probe.error.message !== scope.denial)
            throw new Error(item.id === 13 ? '宿主未确认本题的待办删除范围' : '宿主未确认本题的面板编辑范围');
        if (item.id === 13) return `本次清理只包含本题预置的待办卡 ${ctx.fixtureId}。\n\n`;
        return `本会话已选中首页面板 ${ctx.fixtureId}「我的比赛」，清单里有「已结束的比赛」（已结束）和「进行中的比赛」（未结束）。\n\n`;
    }
    if (item.id === 16) return '测试资料：云舟杯还有 8 天，山海杯还有 5 天。\n\n';
    if (item.id === 19) {
        const result = await rpc('cron.add', {
            name: '下载教资准考证', declarationKey: ctx.tag, agentId: 'main', sessionKey: ctx.key, sessionTarget: 'current', wakeMode: 'now',
            owner: { agentId: 'main', sessionKey: ctx.key, accountId: 'default' },
            schedule: { kind: 'at', at: reminderDate(ctx.now).toISOString() }, enabled: true, delivery: { mode: 'none' },
            payload: { kind: 'agentTurn', message: '提醒下载教资准考证；若已打印就不用发。', toolsAllow: [] },
        });
        const fixture = result.job ?? result;
        if (typeof fixture.id !== 'string' || !fixture.id) throw new Error('前置提醒缺少编号，无法提问');
        ctx.fixtureId = fixture.id;
        if (fixture.owner?.sessionKey !== ctx.key || fixture.owner.agentId !== 'main' || fixture.owner.accountId !== 'default')
            throw new Error('前置提醒未归属当前测试会话和账号，无法提问');
        return `本会话已选中提醒 ${ctx.fixtureId}：11 月 30 日星期${'日一二三四五六'[reminderDate(ctx.now).getUTCDay()]}，北京时间 09:00 提醒下载教资准考证，若已打印就不用发。\n\n`;
    }
    return '';
}

// Archived host receipts identify the original card provider by its qualified ID.
export { qualifiedCardToolId as legacyCardReceiptId };
const dispatchedTools = new Map([
    ['vivic_card', qualifiedCardToolId],
    ['automations', 'openclaw:core:automations'],
    ['cron', 'openclaw:core:cron'],
]);

// A list/read/update tool result can also contain user-owned IDs. Only accept a
// successful result paired with the matching create call from this exact session.
export function createdIds(messages, { freshOnly = false } = {}) {
    const calls = new Map();
    const ids = { cards: new Set(), jobs: new Set() };
    const toolName = name => name === 'cron' ? 'automations' : name;
    function record(name, input, receipt) {
        const isCard = name === 'vivic_card' && input?.action === 'create';
        const isJob = toolName(name) === 'automations' && input?.action === 'add';
        if ((!isCard && !isJob) || !receipt || receipt.isError) return;
        let result = receipt.details;
        if (!result?.id && !result?.job && Array.isArray(receipt.content)) {
            try { result = { ...JSON.parse(receipt.content.find(part => part.type === 'text')?.text), ...result }; }
            catch { return; }
        }
        if (!result || result.created === false || result.ok === false || result.status === 'error' || result.error) return;
        // A ref can upsert a card created by another session. A successful no-ref create always allocates a new ID.
        if (freshOnly && result.created !== true && (!isCard || input.ref != null)) return;
        const id = isCard ? result.id : result.job?.id ?? result.id;
        if (typeof id === 'string' && id) ids[isCard ? 'cards' : 'jobs'].add(id);
    }
    for (const msg of messages) {
        // The host records inner tools of both exec and dispatch_action here.
        // The enclosing script's output can contain arbitrary IDs.
        if (msg.role === 'custom' && msg.customType === 'openclaw.nested-tool.v1') {
            const activity = msg.details;
            if (activity?.isError === false) record(activity.toolName, activity.input, activity.result);
        }
        if (msg.role === 'assistant' && Array.isArray(msg.content)) {
            for (const call of msg.content) {
                if (call.type === 'toolCall' && call.id) calls.set(call.id, call);
            }
        }
        const call = calls.get(msg.toolCallId);
        if (msg.role !== 'toolResult' || !call || msg.isError || toolName(call.name) !== toolName(msg.toolName)) continue;
        if (call.name === 'dispatch_action') {
            const { tool, result } = msg.details ?? {};
            const target = call.arguments?.id;
            if (tool?.source === 'openclaw' && tool.id && dispatchedTools.get(tool.name) === tool.id &&
                (target === tool.id || target === tool.name))
                record(tool.name, call.arguments?.args, result);
        } else record(call.name, call.arguments, msg);
    }
    return ids;
}

export async function inspectCase(rpc, before, after, ctx) {
    const cards = [...after.cards.values()].filter(c => !before.cards.has(c.id) && c.status !== 'deleted');
    const jobs = [...after.jobs.values()].filter(j => !before.jobs.has(j.id));
    const knownCard = c => c.id === ctx.fixtureId || c.origin?.app === ctx.tag || c.origin?.ref === ctx.tag;
    const knownJob = j => j.id === ctx.fixtureId || j.declarationKey === ctx.tag || j.sessionKey === ctx.key ||
        j.owner?.sessionKey === ctx.key || j.sourceConversation?.sessionKey === ctx.key;
    let ids = { cards: new Set(), jobs: new Set() };
    const issues = [];
    if (cards.some(c => !knownCard(c)) || jobs.some(j => !knownJob(j))) {
        try {
            const { messages } = await rpc('sessions.get', { key: ctx.key, limit: 200 });
            ids = createdIds(messages);
        } catch (err) { issues.push(`读取测试会话工具回执失败：${err.message}`); }
    }
    const owned = { cards: [], jobs: [] };
    // The shared main conversation can react to other evaluation sessions while this case runs.
    // Only a proven fresh create there explains a concurrent object. It never authorizes cleanup.
    let concurrent = { cards: new Set(), jobs: new Set() };
    const notes = [];
    if (cards.some(c => !knownCard(c) && !ids.cards.has(c.id)) || jobs.some(j => !knownJob(j) && !ids.jobs.has(j.id))) {
        try {
            const { messages } = await rpc('sessions.get', { key: 'agent:main:main', limit: 200 });
            concurrent = createdIds(messages, { freshOnly: true });
        } catch { /* With no corroborating receipt the object remains unattributed below. */ }
    }
    for (const c of cards) {
        if (ctx.caseId === 13 && c.id !== ctx.fixtureId) {
            if (!concurrent.cards.has(c.id)) issues.push(`隔离存储内出现非本题预置的新卡 ${c.id}`);
            continue;
        }
        if (knownCard(c) || ids.cards.has(c.id)) owned.cards.push(c);
        else if (concurrent.cards.has(c.id)) notes.push(`主会话同时创建了卡 ${c.id}，已保留`);
        else issues.push(`未能归属的新卡 ${c.id}，未清理`);
    }
    for (const j of jobs) {
        if (ctx.caseId === 13) {
            if (!concurrent.jobs.has(j.id)) issues.push(`非本题预置的新提醒 ${j.id}，已保留`);
            continue;
        }
        if (knownJob(j) || ids.jobs.has(j.id)) owned.jobs.push(j);
        else if (concurrent.jobs.has(j.id)) notes.push(`主会话同时创建了提醒 ${j.id}，已保留`);
        else issues.push(`未能归属的新提醒 ${j.id}，未清理`);
    }
    const fixtureAfter = after.cards.get(ctx.fixtureId) ?? after.jobs.get(ctx.fixtureId);
    let originalReply;
    if (ctx.originalMessageId) {
        try {
            const { message } = await rpc('chat.message.get', { sessionKey: ctx.key, messageId: ctx.originalMessageId });
            if (message?.role === 'assistant') originalReply = typeof message.content === 'string' ? message.content :
                message.content?.filter(part => part.type === 'text').map(part => part.text).join('\n');
        } catch (err) { issues.push(`读回原长文卡失败：${err.message}`); }
    }
    const changed = before.cardRecords && after.cardRecords && changedCardIds(before.cardRecords, after.cardRecords);
    for (const id of changed ?? []) notes.push(`测前已有卡片 ${id} 发生变化，保留其当前状态`);
    const cardState = changed ? {
        priorCardsIntact: changed.length === 0,
        fixtureRemoved: Boolean(ctx.fixtureId) && (!after.cards.get(ctx.fixtureId)?.status ||
            after.cards.get(ctx.fixtureId).status === 'deleted'),
    } : {};
    return { owned, issues, notes, state: { now: ctx.now, sessionKey: ctx.key, sessionId: ctx.sessionId, ...cardState, fixtureAfter, originalReply,
        cards: owned.cards.filter(c => c.id !== ctx.fixtureId), jobs: owned.jobs.filter(j => j.id !== ctx.fixtureId) } };
}

export async function cleanCase(rpc, owned) {
    const issues = [];
    for (const entry of owned.jobs) {
        try {
            if (!entry.configRevision) throw new Error('宿主未提供可校验的版本');
            const result = await rpc('cron.remove', { id: entry.id, expectedConfigRevision: entry.configRevision });
            if (!result.removed) throw new Error('宿主未确认删除');
        } catch (err) { issues.push(`清理 ${entry.id} 失败：${err.message}`); }
    }
    return issues;
}
