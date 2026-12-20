import { randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { cardBlocks, checkRich, displaySources, identifyMarkdownTodos, panelFields, repairStoredDates, todoBlocks } from './blocks.js';
import { writeQueue } from './storage.js';
import { checkCardTimes, isTimestamp, timestamp } from './timestamps.js';
import { SpaceError } from './errors.js';

const day = 86_400_000;
const maxVersion = 999_999_999_999_999;
const kinds = ['reply', 'task', 'pinned', 'doc'];

export function isMainCard(card) {
    return card?.projectId == null;
}

function isPanel(card) {
    return isMainCard(card) && card?.status === 'active' && card.pinned && card.refresh;
}

function sourceAgent(input, previous, agentId) {
    if (input.refresh === null) return undefined;
    return input.refresh?.source && agentId ? agentId : previous?.refreshAgentId;
}

function sameSource(previous, refresh, agentId) {
    const old = previous?.refresh?.source;
    return old?.type === refresh?.source?.type && old?.ref === refresh?.source?.ref && previous?.refreshAgentId === agentId;
}

function titleOf(value) {
    if (typeof value !== 'string' || !value.trim()) throw new SpaceError(400, '需要标题');
    return value.trim().slice(0, 60);
}

function checkedFields(input, previous, isOwner, target) {
    const fields = panelFields(input, previous?.refresh, isOwner, target);
    if (input.ref !== undefined && (typeof input.ref !== 'string' || !input.ref.trim() || input.ref.length > 100))
        throw new SpaceError(400, 'ref 需要非空字符串，最长 100 个字符');
    for (const key of ['pinned', 'saved']) {
        const value = input[key] === undefined ? previous?.[key] : input[key];
        if (value !== undefined && typeof value !== 'boolean') throw new SpaceError(400, key + ' 需要布尔值');
        if (input[key] !== undefined) fields[key] = value;
    }
    if (input.icon !== undefined) {
        if (input.icon !== null && typeof input.icon !== 'string') throw new SpaceError(400, 'icon 需要文字或 null');
        fields.icon = input.icon === null ? null : input.icon.slice(0, 24) || undefined;
    }
    if (input.type !== undefined || input.data !== undefined) {
        const { type = previous?.type, data = previous?.data } = input;
        Object.assign(fields, checkRich(type, data));
    }
    return fields;
}

// A deletion carries only its identity, cursor and scope. Retained source
// material can still be used internally to restore or reconcile a card.
export function deletionRecord({ id, version, status, projectId }) {
    return { id, version, ...(status && { status }), ...(projectId != null && { projectId }) };
}

export function outward({ vivicloud, manuallyActive, lastCompletion, refreshHash, refreshAgentId, refreshSince, refresh, ...card }, mainTarget) {
    if (!card.status || card.status === 'deleted') return deletionRecord(card);
    if (manuallyActive) card.expiresAt = null;
    if (card.type === 'TodoCard') {
        const lists = todoBlocks(card.data, refresh?.timezone);
        card.blocks = [...JSON.parse(JSON.stringify(lists)), ...card.blocks];
    }
    if (refresh) card.readonlyChecklist = true;
    if (refresh === null) card.refresh = null;
    if (card.buttons) card.buttons = card.buttons.map(button => {
        if (button.kind !== 'prompt') return button;
        const { targetSessionKey, agentId, ...draft } = button;
        if (button.compose === false && card.projectId === null && mainTarget &&
            targetSessionKey === mainTarget.targetSessionKey && agentId === mainTarget.agentId) return button;
        return { ...draft, compose: true };
    });
    if (card.sources) card.sources = displaySources(card.sources);
    if (refresh?.source?.type === 'url' && URL.canParse(refresh.source.ref)) {
        const domain = new URL(refresh.source.ref).hostname;
        if (domain && !card.sources?.some(s => s.brand === domain || s.label === domain))
            card.sources = [...(card.sources ?? []), { brand: domain }];
    }
    return card;
}

// Old Core used Task.status and Task.updated_at (milliseconds). With native
// Space task cards the producer carries that task state in the existing rich data.
function reportedTime(data) {
    return isTimestamp(data?.updated_at) ? data.updated_at : undefined;
}

function reportedRun(data) {
    if (typeof data?.run_id === 'string' && data.run_id.trim()) return data.run_id;
}

function recordedCompletion(card) {
    if (card?.lastCompletion || card?.data?.status !== 'done') return card?.lastCompletion;
    // Earlier rows recorded completion as their deadline, before run IDs were tracked.
    const at = card.expiresAt != null ? card.expiresAt - day : reportedTime(card.data) ?? card.updatedAt;
    const run = reportedRun(card.data);
    return { completedAt: at, latestAt: at, runIds: run === undefined ? [] : [run] };
}

function taskTiming(data, at, card) {
    const previous = recordedCompletion(card);
    if (data?.status !== 'done')
        return { expiresAt: null, lastCompletion: previous, manuallyActive: card?.manuallyActive };
    const runId = reportedRun(data);
    const runIds = previous?.runIds ?? [];
    const newRun = runId !== undefined && !runIds.includes(runId);
    const replay = !newRun && (card?.data?.status === 'done' || runId !== undefined);
    const completedAt = reportedTime(data) ?? (replay && previous ? previous.completedAt : at);
    if (previous && !newRun && completedAt <= previous.latestAt)
        return { expiresAt: timestamp(previous.completedAt + day, 'expiresAt'), lastCompletion: previous, manuallyActive: card.manuallyActive };
    // A new execution may have an older timestamp. Its own time sets the
    // deadline, but it cannot lower the timestamp used to detect replays.
    return {
        expiresAt: timestamp(completedAt + day, 'expiresAt'), manuallyActive: undefined,
        lastCompletion: {
            completedAt, latestAt: Math.max(previous?.latestAt ?? completedAt, completedAt),
            runIds: newRun ? [...runIds, runId] : runIds,
        },
    };
}

// Keep execution reports independent of display edits, including reports echoing an older record.
const executionKeys = ['status', 'run_id', 'updated_at'];
function taskBody(data) {
    if (data == null) return {};
    if (typeof data !== 'object' || Array.isArray(data)) return data;
    const { status, run_id, updated_at, ...body } = data;
    return body;
}

function taskReport(card, input) {
    const data = input.data;
    if ((!card.refresh && card.type !== 'TodoCard') || card.kind !== 'task' || !data || typeof data !== 'object' || Array.isArray(data)) return input;
    const state = Object.fromEntries(executionKeys.filter(key => Object.hasOwn(data, key)).map(key => [key, data[key]]));
    if (!Object.keys(state).length) return input;
    const onlyState = !Object.keys(taskBody(data)).length;
    if (!onlyState && card.type === 'TodoCard') return input;
    if (!onlyState && !Object.keys(state).some(key => state[key] !== card.data?.[key])) return input;
    const base = Object.hasOwn(state, 'status') ? taskBody(card.data) : card.data;
    return { ...input, data: { ...base, ...state } };
}

function checkPanelBodyWrite(card, { type, data, blocks }, restoring = false) {
    if (!card?.refresh) return;
    const writesBlocks = blocks !== undefined && (!restoring || !isDeepStrictEqual(blocks, card.blocks));
    const writesData = data !== undefined && (card.kind === 'task'
        ? !isDeepStrictEqual(taskBody(data), taskBody(card.data)) : !isDeepStrictEqual(data, card.data));
    if (writesBlocks || writesData || (type !== undefined && type !== card.type))
        throw new SpaceError(403, '自动更新的面板不能直接勾选，请告诉助手或改数据来源');
}

function repairStoredTimes(value, now) {
    if (!value.status) return value;
    const card = structuredClone(value);
    const fallback = [card.updatedAt, card.createdAt, now].find(isTimestamp);
    for (const key of ['createdAt', 'updatedAt']) {
        if (typeof card[key] === 'number' && !isTimestamp(card[key])) card[key] = fallback;
    }
    for (const key of ['refreshSince', 'refreshedAt', 'refreshCheckedAt']) {
        if (card[key] != null && !isTimestamp(card[key])) delete card[key];
    }
    repairStoredDates(card, fallback);
    checkCardTimes(card, true);

    const done = card.kind === 'task' && card.data?.status === 'done';
    const canExpire = time => isTimestamp(time) && isTimestamp(time + day);
    if (done && card.data.updated_at != null && !canExpire(card.data.updated_at)) card.data.updated_at = null;
    const completion = card.lastCompletion;
    const fromDeadline = isTimestamp(card.expiresAt) ? card.expiresAt - day : undefined;
    const completedAt = [completion?.completedAt, reportedTime(card.data), fromDeadline, card.updatedAt, card.createdAt, now].find(canExpire);
    const repairCompletion = completion && !canExpire(completion.completedAt);
    if (completion) {
        completion.completedAt = completedAt;
        if (!canExpire(completion.latestAt) || completion.latestAt < completedAt) completion.latestAt = completedAt;
    }
    if (done && (!canExpire(fromDeadline) || repairCompletion)) card.expiresAt = completedAt + day;
    else if (card.expiresAt != null && !isTimestamp(card.expiresAt))
        card.expiresAt = card.kind === 'reply' ? (canExpire(card.createdAt) ? card.createdAt : completedAt) + day : null;
    return card;
}

function validateStoredCard(key, card) {
    if (card.id !== key) throw new Error();
    if (card.status === undefined) {
        if (Object.keys(card).some(field => !['id', 'version', 'projectId'].includes(field))) throw new Error();
        return;
    }
    if (!isTimestamp(card.updatedAt) || !isTimestamp(card.createdAt)) throw new Error();
    if (card.status === 'deleted') return;
    if (!['active', 'archived'].includes(card.status) || !kinds.includes(card.kind) || !Array.isArray(card.blocks))
        throw new Error();
    if (card.expiresAt != null && !isTimestamp(card.expiresAt)) throw new Error();
    if (card.lastCompletion && !isTimestamp(card.lastCompletion.completedAt)) throw new Error();
    titleOf(card.title);
    checkedFields(card, undefined, true);
    cardBlocks(card.blocks, card.kind, card);
}

export async function openCards(store, publish, now, panelHost, logger = console, resolveMainSessionTarget) {
    // Purged rows keep their ID, version and conversation scope for delta replay.
    const rows = new Map();
    const repairs = [];
    let version = 0, mainVersion = 0;
    for (const { key, value } of await store.entries()) {
        try {
            if (!Number.isSafeInteger(value?.version) || value.version < 1 || value.version > maxVersion) throw new Error();
            // Keep issued versions reserved even when the body is unreadable.
            version = Math.max(version, value.version);
            if (isMainCard(value)) mainVersion = Math.max(mainVersion, value.version);
            const row = repairStoredTimes(value, now());
            validateStoredCard(key, row);
            rows.set(key, row);
            if (!isDeepStrictEqual(row, value)) repairs.push(row);
        } catch {
            logger.warn(`跳过格式无效的卡片 ${key}`);
        }
    }
    const queue = writeQueue();

    function buttonTarget(buttons) {
        if (!Array.isArray(buttons) || !buttons.some(b => b?.kind === 'prompt' && b.compose === false)) return;
        try {
            return resolveMainSessionTarget?.();
        } catch { /* The gateway has no unambiguous main session. */ }
    }
    const present = card => outward(card, buttonTarget(card.buttons));

    async function save(row, assertCurrent) {
        if (row.sources) row.sources = displaySources(row.sources);
        await store.register(row.id, row, assertCurrent ? { assertCurrent } : undefined);
        rows.set(row.id, row);
    }

    async function commit(value, assertCurrent) {
        // Component validation leaves absent optional fields undefined. SDK
        // state accepts exactly JSON values, as does the Vivic wire format.
        const row = JSON.parse(JSON.stringify({ ...value, version: version + 1 }));
        const event = row.status ? { card: present(row) } : { removed: deletionRecord(row) };
        await save(row, assertCurrent);
        version = row.version;
        if (isMainCard(row)) mainVersion = version;
        publish(event);
        return row;
    }

    // Reserve all issued versions before publishing repairs to delta readers.
    for (const row of repairs) await commit(row);

    function make(input, app, agentId, previous, isOwner) {
        const kind = input.kind;
        if (!kinds.includes(kind)) throw new SpaceError(400, 'kind 只能是 reply / task / pinned / doc');
        if (!isMainCard(input)) throw new SpaceError(400, '卡片需属于主对话');
        const ref = input.ref;
        if (!isMainCard(previous)) throw new SpaceError(404, '卡片不存在');
        const fields = checkedFields(input, previous, isOwner, buttonTarget(input.buttons));
        if (previous && previous.status !== 'deleted') return previous;
        const at = now();
        const { type, data, icon, pinned = kind === 'pinned', saved = kind === 'doc', sources, buttons, refresh = null } = { ...previous, ...fields };
        const refreshAgentId = sourceAgent(input, previous, agentId);
        const blocks = cardBlocks(input.blocks === undefined && type === 'TodoCard' ? previous?.blocks : input.blocks, kind, { type, refresh, data }, previous?.blocks);
        if (previous?.refresh && refresh)
            checkPanelBodyWrite(previous, { blocks: JSON.parse(JSON.stringify(blocks)), type, data }, true);
        return {
            id: previous?.id ?? 'c_' + randomBytes(9).toString('base64url'), projectId: null, kind,
            title: titleOf(input.title), icon, type, pinned, saved, data, blocks,
            sources, buttons, refresh, refreshAgentId,
            refreshSince: refresh ? at : undefined,
            stale: null, status: 'active', origin: { app, ref: ref ?? null },
            createdAt: previous?.createdAt ?? at, updatedAt: at,
            ...(kind === 'task' ? taskTiming(data, at, previous?.kind === 'task' ? previous : undefined)
                : { expiresAt: kind === 'reply' ? timestamp(at + day, 'expiresAt') : null }),
        };
    }

    function change(action, input, { agentId, isOwner }) {
        if (typeof input.id !== 'string' || !input.id) throw new SpaceError(400, '需要卡片 id');
        const card = rows.get(input.id);
        if (!card?.status || card.status === 'deleted') {
            if (action === 'delete') return null;
            throw new SpaceError(404, '卡片不存在');
        }
        if (input.expectedVersion !== undefined && input.expectedVersion !== card.version)
            throw new SpaceError(409, '卡片已被别处改过，请按最新版本再改', present(card));
        if (action === 'delete') return { ...card, status: 'deleted', updatedAt: now() };
        input = taskReport(card, input);
        checkPanelBodyWrite(card, input);
        const patch = checkedFields(input, card, isOwner, card.projectId === null ? buttonTarget(input.buttons) : undefined);
        if (input.title !== undefined) patch.title = titleOf(input.title);
        if (input.status !== undefined) {
            if (!['active', 'archived'].includes(input.status)) throw new SpaceError(400, 'status 只能改成 active 或 archived');
            patch.status = input.status;
        }
        const next = { ...card, ...patch };
        const replacesBlocks = input.blocks !== undefined || input.type !== undefined;
        if (replacesBlocks || (next.type === 'TodoCard' && input.data !== undefined)) {
            const previousBlocks = card.type === 'TodoCard' && next.type !== card.type ? outward(card).blocks : card.blocks;
            const blocks = cardBlocks(input.blocks === undefined ? previousBlocks : input.blocks, card.kind, next, previousBlocks);
            if (replacesBlocks) patch.blocks = blocks;
        }
        if (!Object.keys(patch).length) return card;
        const at = now();
        const refreshAgentId = sourceAgent(input, card, agentId);
        if (input.refresh !== undefined && (JSON.stringify(card.refresh) !== JSON.stringify(patch.refresh) || refreshAgentId !== card.refreshAgentId)) {
            patch.refreshSince = at;
            const sourceChanged = !sameSource(card, patch.refresh, refreshAgentId);
            if (sourceChanged || card.refresh?.use !== patch.refresh?.use) {
                patch.refreshHash = patch.refreshStatus = patch.refreshError = undefined;
                if (!patch.refresh) patch.refreshedAt = patch.refreshCheckedAt = undefined;
            }
            if (card.refresh?.timezone !== patch.refresh?.timezone) patch.refreshHash = undefined;
            patch.refreshAgentId = refreshAgentId;
        }
        if (card.kind === 'task' && input.data !== undefined) Object.assign(patch, taskTiming(patch.data, at, card));
        if (patch.status === 'active' && card.status === 'archived') patch.manuallyActive = true;
        if (patch.status === 'archived') patch.manuallyActive = undefined;
        return { ...card, ...patch, updatedAt: at };
    }

    function feed(since, mainOnly = false) {
        const stored = [...rows.values()];
        const all = mainOnly ? stored.filter(isMainCard) : stored;
        const cursor = mainOnly ? mainVersion : version;
        if (since === undefined) {
            const ordered = all.filter(c => c.status && c.status !== 'deleted').sort((a, b) => b.updatedAt - a.updatedAt);
            let archived = 0;
            return { version: cursor, cards: ordered.filter(c => c.status === 'active' || ++archived <= 50).map(present), removed: [] };
        }
        const delta = all.filter(c => c.version > since).sort((a, b) => a.version - b.version);
        return { version: cursor, cards: delta.filter(c => c.status).map(present),
            removed: delta.filter(c => !c.status).map(({ id, version }) => ({ id, version })) };
    }

    return {
        present,
        write(action, input, { app = 'openclaw', assertCurrent, mainOnly = false, agentId } = {}) {
            if (!['create', 'update', 'delete'].includes(action)) throw new SpaceError(400, '请选择新建、更新或删除');
            return queue.run(async () => {
                const previous = action === 'create'
                    ? input.ref && [...rows.values()].find(c => c.origin?.app === app && c.origin.ref === input.ref)
                    : rows.get(input.id);
                const ownerRefresh = input.refresh === null ? Boolean(previous?.refresh)
                    : input.refresh && typeof input.refresh === 'object' && !Array.isArray(input.refresh) &&
                        Object.keys(input.refresh).some(key => !['rhythm', 'at', 'timezone'].includes(key));
                function checkAuthority(directSend = false) {
                    const isOwner = assertCurrent?.() === true;
                    if (!isOwner && ownerRefresh)
                        throw new SpaceError(403, '只有所有者能设置、修改或移除刷新来源和用途，其他操作者只能调整刷新频率、时间和时区');
                    if (!isOwner && directSend) throw new SpaceError(403, '只有所有者能设置直接发送按钮');
                    return isOwner;
                }
                const isOwner = checkAuthority();
                if (mainOnly && (!isMainCard(input) || !isMainCard(rows.get(input.id))))
                    throw new SpaceError(404, '卡片不存在');
                if (input.refresh?.source?.type === 'memory_file' && !agentId)
                    agentId = await panelHost.defaultAgentId();
                const kind = action === 'create' ? input.kind : previous?.kind;
                const { type = previous?.type, data = previous?.data } = input;
                checkCardTimes({ ...input, kind, type, data });
                const card = action === 'create' ? make(input, app, agentId, previous, isOwner)
                    : change(action, input, { agentId, isOwner });
                if (!card) return null;
                if (rows.get(card.id) === card) return card;
                if (card.refresh?.source?.type === 'memory_file' && (action === 'create' || input.refresh?.source !== undefined))
                    await panelHost.validateMemoryFile(card.refresh.source.ref, card.refreshAgentId);
                const directSend = action !== 'delete' && input.buttons !== undefined && card.buttons.some(b => b.kind === 'prompt' && !b.compose);
                return commit(card, () => checkAuthority(directSend));
            });
        },
        get(id) {
            const row = rows.get(id);
            return row && present(row);
        },
        panels() {
            return [...rows.values()].filter(isPanel);
        },
        panel(id) {
            const card = rows.get(id);
            if (!isPanel(card))
                throw new SpaceError(404, '没有可刷新的固定面板');
            return card;
        },
        prepareRefresh(card, input, fromMarkdown) {
            const todo = card.type === 'TodoCard';
            const allowed = todo ? ['title', 'items', 'blocks'] : ['title', 'blocks'];
            if (!input || !Array.isArray(todo ? input.items : input.blocks) || Object.keys(input).some(key => !allowed.includes(key)))
                throw new SpaceError(400, todo ? '待办刷新需要完整的 items' : '刷新需要完整的 blocks 和可选的 title');
            const title = input.title === undefined ? card.title : titleOf(input.title);
            const patch = title === card.title ? {} : { title };
            let data = card.data;
            if (todo) {
                const { record } = data;
                const { items } = input;
                if (fromMarkdown) {
                    // Parsed sources only replace items. Equal rows keep their stored IDs, even for duplicate text.
                    const previous = record.displayProps.items;
                    if (items.length === previous.length &&
                        items.every((item, index) => item.text === previous[index].text && item.done === previous[index].done))
                        return null;
                    identifyMarkdownTodos(items, previous);
                } else if (!items.length && record.displayProps.items.length)
                    throw new SpaceError(400, '刷新返回空待办，已保留原清单');
                if (input.blocks !== undefined && !Array.isArray(input.blocks))
                    throw new SpaceError(400, '待办刷新中的 blocks 需要数组');
                if (items.some(item => !item || typeof item !== 'object' || Array.isArray(item) ||
                    Object.keys(item).some(key => !['id', 'text', 'done'].includes(key))))
                    throw new SpaceError(400, '待办刷新条目只允许 id、text 和 done');
                data = checkRich(card.type, { ...data, record: { ...record, displayProps: { ...record.displayProps, items } } }).data;
                if (!isDeepStrictEqual(data, card.data)) patch.data = data;
            }
            const blocks = cardBlocks(input.blocks === undefined ? card.blocks : input.blocks, card.kind, { ...card, data });
            const normalized = JSON.parse(JSON.stringify(blocks));
            if (!isDeepStrictEqual(normalized, card.blocks)) patch.blocks = normalized;
            return Object.keys(patch).length ? patch : null;
        },
        finishRefresh(card, content, refreshStatus, hash, assertCurrent, refreshError) {
            return queue.run(async () => {
                assertCurrent();
                if (rows.get(card.id) !== card) throw new SpaceError(409, '面板已被改动，本次刷新已放弃');
                const refreshCheckedAt = now();
                const row = { ...card, ...content, refreshStatus, refreshCheckedAt };
                if (refreshStatus === 'ok' && hash !== undefined) row.refreshHash = hash;
                if (refreshError) row.refreshError = refreshError;
                else delete row.refreshError;
                if (!content && refreshStatus === 'ok' && card.refreshStatus === 'ok') {
                    await save(row, assertCurrent);
                    return row;
                }
                if (content) row.refreshedAt = row.updatedAt = refreshCheckedAt;
                return commit(row, assertCurrent);
            });
        },
        feed,
        list(since, mainOnly) {
            if (since !== undefined && (!Number.isSafeInteger(since) || since < 0 || since > maxVersion))
                throw new SpaceError(400, 'since 要是版本号');
            const snapshot = feed(since, mainOnly);
            return { ...snapshot, removed: snapshot.removed.map(row => row.id) };
        },
        sweep(at = now()) {
            return queue.run(async () => {
                for (const card of rows.values()) {
                    if (card.status === 'deleted' && card.updatedAt + 30 * day <= at) {
                        await commit(isMainCard(card) ? { id: card.id } : { id: card.id, projectId: card.projectId });
                        continue;
                    }
                    if (card.status !== 'active' || card.manuallyActive || !['task', 'reply'].includes(card.kind)) continue;
                    // Task cards saved before the lifecycle migration have no deadline.
                    const expiresAt = card.kind === 'task' && card.expiresAt == null && card.data?.status === 'done'
                        ? timestamp(recordedCompletion(card).completedAt + day, 'expiresAt') : card.expiresAt;
                    const oneTimeReply = card.kind === 'reply' && !card.refresh;
                    if (expiresAt != null && expiresAt <= at && !card.saved && (!card.pinned || oneTimeReply))
                        await commit({ ...card, expiresAt, status: 'archived', updatedAt: at });
                    else if (expiresAt !== card.expiresAt)
                        await commit({ ...card, expiresAt });
                }
            });
        },
        drain: queue.drain,
    };
}
