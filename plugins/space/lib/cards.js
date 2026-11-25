import { randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { cardBlocks, checkRich, migrateLegacyTodoCard, panelFields, sourceBadgeText, todoBlocks } from './blocks.js';
import { writeQueue } from './storage.js';
import { SpaceError, TodoIdentityError } from './errors.js';

export { migrateLegacyTodoCard };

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

function todoBindings(previous, refresh, agentId) {
    // null keeps the old body readable until the first successful refresh of
    // the new source, without using that body to identify the new items.
    return previous?.refresh && !sameSource(previous, refresh, agentId) ? null : previous?.refreshTodoIds;
}

function titleOf(value) {
    if (typeof value !== 'string' || !value.trim()) throw new SpaceError(400, '需要标题');
    return value.trim().slice(0, 60);
}

function checkedFields(input, previous, isOwner) {
    const fields = panelFields(input, previous?.refresh, isOwner);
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

export function outward({ manuallyActive, lastCompletion, refreshHash, refreshAgentId, refreshSince, refreshTodoIds, refresh, ...card }) {
    if (manuallyActive) card.expiresAt = null;
    if (card.status === 'deleted') {
        const { icon, type, data, sources, buttons, refreshStatus, refreshError, refreshCheckedAt, refreshedAt, ...rest } = card;
        return { ...rest, ...(refresh !== undefined && { refresh: null }), title: '', blocks: [] };
    }
    if (card.type === 'TodoCard') {
        const lists = todoBlocks(card.data, refresh?.timezone);
        card.blocks = [...JSON.parse(JSON.stringify(lists)), ...card.blocks];
    }
    if (refresh) card.readonlyChecklist = true;
    if (refresh === null) card.refresh = null;
    if (card.sources) {
        // Older cards may have stored a full source address as a badge.
        card.sources = card.sources.map(({ brand, label }) => ({
            brand: sourceBadgeText(brand), ...(label !== undefined && { label: sourceBadgeText(label) }),
        }));
    }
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
    return Number.isSafeInteger(data?.updated_at) && data.updated_at >= 0 ? data.updated_at : undefined;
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
        return { expiresAt: previous.completedAt + day, lastCompletion: previous, manuallyActive: card.manuallyActive };
    // A new execution may have an older timestamp. Its own time sets the
    // deadline, but it cannot lower the timestamp used to detect replays.
    return {
        expiresAt: completedAt + day, manuallyActive: undefined,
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

// An explicit ID in the source can establish identity across text edits and
// simultaneous removals/additions. A model-generated ID alone cannot do that.
function numberedSource(source) {
    let body;
    try { body = JSON.parse(source); } catch { return; }
    const items = Array.isArray(body) ? body : body?.items;
    if (!Array.isArray(items)) return;
    const ids = new Map();
    for (const item of items) {
        if (typeof item?.id !== 'string' || !item.id.trim()) continue;
        if (ids.has(item.id)) throw new TodoIdentityError();
        ids.set(item.id, item);
    }
    const byText = Map.groupBy(items.filter(item => typeof item?.text === 'string'), item => item.text.trim());
    return { ids, byText, allNumbered: ids.size === items.length };
}

function checkMarkdownTasks(source, items) {
    let fence;
    let remaining;
    for (const raw of source.split(/\r\n?|\n/)) {
        const line = raw.replace(/^(?:[ \t]*>[ \t]?)+/, '').trimStart();
        const marker = /^(`{3,}|~{3,})(.*)$/.exec(line);
        if (marker) {
            if (!fence) fence = marker[1];
            else if (marker[1].startsWith(fence) && !marker[2].trim()) fence = undefined;
            continue;
        }
        if (fence) continue;
        const task = /^(?:[-*+]|\d{1,9}[.)])[ \t]+\[([ xX])\](?:[ \t]+(.*))?$/s.exec(line);
        if (!task) continue;
        const text = (task[2] ?? '').trim();
        const done = task[1] !== ' ';
        remaining ??= items.slice();
        const index = remaining.findIndex(item => item.text.trim() === text && item.done === done);
        if (index < 0) throw new TodoIdentityError();
        remaining.splice(index, 1);
    }
    if (remaining?.length) throw new TodoIdentityError();
}

function matchTodoItems(card, items, source = '') {
    todoBlocks({ record: { displayProps: { items } } }, card.refresh.timezone);
    const sourceList = numberedSource(source);
    if (!sourceList) checkMarkdownTasks(source, items);
    const previous = card.refreshTodoIds === null ? [] : card.data.record.displayProps.items;
    const byId = new Map(previous.map(item => [item.id, item]));
    const byText = Map.groupBy(previous, item => item.text.trim());
    const incoming = Map.groupBy(items, item => item.text.trim());
    const numbered = sourceList?.ids ?? new Map();
    const known = new Map(card.refreshTodoIds);
    const previousSources = new Map([...known].map(([sourceId, id]) => [id, sourceId]));
    const bindings = new Map(), retained = new Set(), added = [];
    const merged = items.map(item => {
        if (Object.keys(item).some(key => !['id', 'text', 'done'].includes(key)))
            throw new SpaceError(400, '待办刷新条目只允许 id、text 和 done');
        const text = item.text.trim();
        const sourceText = numbered.get(item.id)?.text;
        if (typeof sourceText === 'string' && sourceText.trim() !== text) throw new TodoIdentityError();
        const sourceMatches = sourceList?.byText.get(text);
        const candidateId = sourceMatches?.length === 1 ? sourceMatches[0].id : undefined;
        const sourceId = numbered.has(item.id) ? item.id : numbered.has(candidateId) ? candidateId : undefined;
        if (!sourceId && (sourceList?.allNumbered || sourceMatches?.length > 1)) throw new TodoIdentityError();
        const sourceDone = numbered.get(sourceId)?.done;
        if (typeof sourceDone === 'boolean' && sourceDone !== item.done) throw new TodoIdentityError();
        let old = byId.get(known.get(sourceId));
        if (!old) {
            const sameId = byId.get(sourceId ?? item.id);
            const sameText = byText.get(text) ?? [];
            if (sameId && !sameText.includes(sameId)) throw new TodoIdentityError();
            if (sameText.length && (sameText.length > 1 || incoming.get(text).length > 1) && !(sourceId && sameId))
                throw new TodoIdentityError();
            old = sameId ?? sameText[0];
        }
        if (old) {
            if (retained.has(old.id)) throw new TodoIdentityError();
            if (sourceId && previousSources.has(old.id) && previousSources.get(old.id) !== sourceId) throw new TodoIdentityError();
            retained.add(old.id);
        } else {
            added.push(sourceId);
        }
        const id = old?.id ?? item.id;
        if (sourceId !== undefined) {
            if (bindings.has(sourceId)) throw new TodoIdentityError();
            bindings.set(sourceId, id);
        }
        return { ...old, id, text: item.text, done: item.done };
    });
    if (bindings.size !== numbered.size) throw new TodoIdentityError();
    if (added.length && retained.size < previous.length) {
        // A replacement and a rename look identical when both ID and text
        // change. Accept a replacement only when both sources identify it.
        const removed = new Set([...known].filter(([id]) => !numbered.has(id)).map(([, id]) => id));
        if (added.includes(undefined) || previous.some(item => !retained.has(item.id) && !removed.has(item.id)))
            throw new TodoIdentityError();
    }
    return { items: merged, bindings: [...bindings] };
}

function validateStoredCard(key, card) {
    if (card.id !== key) throw new Error();
    if (card.status === undefined) {
        if (Object.keys(card).some(field => !['id', 'version', 'projectId'].includes(field))) throw new Error();
        return;
    }
    if (!Number.isSafeInteger(card.updatedAt) || !Number.isSafeInteger(card.createdAt)) throw new Error();
    if (card.status === 'deleted') return;
    if (!['active', 'archived'].includes(card.status) || !kinds.includes(card.kind) || !Array.isArray(card.blocks))
        throw new Error();
    if (card.expiresAt != null && !Number.isSafeInteger(card.expiresAt)) throw new Error();
    if (card.lastCompletion && !Number.isSafeInteger(card.lastCompletion.completedAt)) throw new Error();
    titleOf(card.title);
    checkedFields(card, undefined, true);
    cardBlocks(card.blocks, card.kind, card);
}

export async function openCards(store, publish, now, panelHost, logger = console) {
    // Purged rows keep their ID, version and conversation scope for delta replay.
    const rows = new Map();
    const migrations = [];
    let version = 0, mainVersion = 0;
    for (const { key, value } of await store.entries()) {
        try {
            if (!Number.isSafeInteger(value?.version) || value.version < 1 || value.version > maxVersion) throw new Error();
            // Keep issued versions reserved even when the body is unreadable.
            version = Math.max(version, value.version);
            if (isMainCard(value)) mainVersion = Math.max(mainVersion, value.version);
            if (value.status === 'deleted') {
                // A broken legacy body must not suppress an otherwise valid deletion in the delta feed.
                validateStoredCard(key, value);
                rows.set(key, value);
            }
            const card = migrateLegacyTodoCard(value);
            validateStoredCard(key, card);
            rows.set(key, card);
            if (card !== value) migrations.push(card);
        } catch {
            logger.warn(`跳过格式无效的卡片 ${key}`);
        }
    }
    const queue = writeQueue();

    async function commit(value, assertCurrent) {
        // Component validation leaves absent optional fields undefined. SDK
        // state accepts exactly JSON values, as does the Vivic wire format.
        const row = JSON.parse(JSON.stringify({ ...value, version: version + 1 }));
        const event = row.status ? { card: outward(row) } : { removed: row };
        await store.register(row.id, row, assertCurrent ? { assertCurrent } : undefined);
        rows.set(row.id, row);
        version = row.version;
        if (isMainCard(row)) mainVersion = version;
        publish(event);
        return row;
    }

    // Assign versions after reading every old cursor so offline clients also
    // receive the converted details and checklist on their next delta.
    for (const card of migrations) await commit(card);

    function make(input, app, agentId, previous, isOwner) {
        const kind = input.kind;
        if (!kinds.includes(kind)) throw new SpaceError(400, 'kind 只能是 reply / task / pinned / doc');
        if (!isMainCard(input)) throw new SpaceError(400, '卡片需属于主对话');
        const ref = input.ref;
        if (!isMainCard(previous)) throw new SpaceError(404, '卡片不存在');
        const fields = checkedFields(input, previous, isOwner);
        if (previous && previous.status !== 'deleted') return previous;
        const at = now();
        const { type, data, icon, pinned = kind === 'pinned', saved = kind === 'doc', sources, buttons, refresh = null } = { ...previous, ...fields };
        const refreshAgentId = sourceAgent(input, previous, agentId);
        const blocks = cardBlocks(input.blocks === undefined && type === 'TodoCard' ? previous?.blocks : input.blocks, kind, { type, refresh, data });
        if (previous?.refresh && refresh)
            checkPanelBodyWrite(previous, { blocks: JSON.parse(JSON.stringify(blocks)), type, data }, true);
        return {
            id: previous?.id ?? 'c_' + randomBytes(9).toString('base64url'), projectId: null, kind,
            title: titleOf(input.title), icon, type, pinned, saved, data, blocks,
            sources, buttons, refresh, refreshAgentId,
            refreshTodoIds: type === 'TodoCard' ? todoBindings(previous, refresh, refreshAgentId) : undefined,
            refreshSince: refresh ? at : undefined,
            stale: null, status: 'active', origin: { app, ref: ref ?? null },
            createdAt: previous?.createdAt ?? at, updatedAt: at,
            ...(kind === 'task' ? taskTiming(data, at, previous?.kind === 'task' ? previous : undefined)
                : { expiresAt: kind === 'reply' ? at + day : null }),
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
            throw new SpaceError(409, '卡片已被别处改过，请按最新版本再改', outward(card));
        if (action === 'delete') return { ...card, status: 'deleted', updatedAt: now() };
        input = taskReport(card, input);
        checkPanelBodyWrite(card, input);
        const patch = checkedFields(input, card, isOwner);
        if (input.title !== undefined) patch.title = titleOf(input.title);
        if (input.status !== undefined) {
            if (!['active', 'archived'].includes(input.status)) throw new SpaceError(400, 'status 只能改成 active 或 archived');
            patch.status = input.status;
        }
        const next = { ...card, ...patch };
        const replacesBlocks = input.blocks !== undefined || input.type !== undefined;
        if (replacesBlocks || (next.type === 'TodoCard' && input.data !== undefined)) {
            const previousBlocks = card.type === 'TodoCard' && next.type !== card.type ? outward(card).blocks : card.blocks;
            const blocks = cardBlocks(input.blocks === undefined ? previousBlocks : input.blocks, card.kind, next);
            if (replacesBlocks) patch.blocks = blocks;
        }
        if (!Object.keys(patch).length) return card;
        const at = now();
        const refreshAgentId = sourceAgent(input, card, agentId);
        if (input.refresh !== undefined && (JSON.stringify(card.refresh) !== JSON.stringify(patch.refresh) || refreshAgentId !== card.refreshAgentId)) {
            patch.refreshSince = at;
            const sourceChanged = !sameSource(card, patch.refresh, refreshAgentId);
            if (sourceChanged || card.refresh?.use !== patch.refresh?.use) {
                if (next.type === 'TodoCard') patch.refreshTodoIds = todoBindings(card, patch.refresh, refreshAgentId);
                patch.refreshHash = patch.refreshStatus = patch.refreshError = undefined;
                if (!patch.refresh) patch.refreshedAt = patch.refreshCheckedAt = undefined;
            }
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
            return { version: cursor, cards: ordered.filter(c => c.status === 'active' || ++archived <= 50).map(outward), removed: [] };
        }
        const delta = all.filter(c => c.version > since).sort((a, b) => a.version - b.version);
        return { version: cursor, cards: delta.filter(c => c.status).map(outward),
            removed: delta.filter(c => !c.status).map(({ id, version }) => ({ id, version })) };
    }

    return {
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
            return row && outward(row);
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
        prepareRefresh(card, input, source) {
            const todo = card.type === 'TodoCard';
            const allowed = todo ? ['title', 'items', 'blocks'] : ['title', 'blocks'];
            if (!input || !Array.isArray(todo ? input.items : input.blocks) || Object.keys(input).some(key => !allowed.includes(key)))
                throw new SpaceError(400, todo ? '待办刷新需要完整的 items' : '刷新需要完整的 blocks 和可选的 title');
            const title = input.title === undefined ? card.title : titleOf(input.title);
            const patch = title === card.title ? {} : { title };
            let data = card.data, bindings;
            if (todo) {
                const { record } = data;
                const matched = matchTodoItems(card, input.items, source);
                const items = matched.items;
                bindings = matched.bindings;
                data = checkRich(card.type, { ...data, record: { ...record, displayProps: { ...record.displayProps, items } } }).data;
                if (!isDeepStrictEqual(data, card.data)) patch.data = data;
            }
            const blocks = cardBlocks(input.blocks === undefined ? card.blocks : input.blocks, card.kind, { ...card, data });
            const normalized = JSON.parse(JSON.stringify(blocks));
            if (!isDeepStrictEqual(normalized, card.blocks)) patch.blocks = normalized;
            return { content: Object.keys(patch).length ? patch : null, bindings };
        },
        finishRefresh(card, content, refreshStatus, hash, assertCurrent, refreshError, bindings) {
            return queue.run(async () => {
                assertCurrent();
                if (rows.get(card.id) !== card) throw new SpaceError(409, '面板已被改动，本次刷新已放弃');
                const refreshCheckedAt = now();
                const row = { ...card, ...content, refreshStatus, refreshHash: hash, refreshCheckedAt };
                if (bindings) row.refreshTodoIds = bindings;
                if (refreshError) row.refreshError = refreshError;
                else delete row.refreshError;
                if (!content && refreshStatus === 'ok' && card.refreshStatus === 'ok') {
                    await store.register(card.id, row, { assertCurrent });
                    rows.set(card.id, row);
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
                        ? recordedCompletion(card).completedAt + day : card.expiresAt;
                    if (expiresAt != null && expiresAt <= at && !card.saved && !card.pinned)
                        await commit({ ...card, expiresAt, status: 'archived', updatedAt: at });
                    else if (expiresAt !== card.expiresAt)
                        await commit({ ...card, expiresAt });
                }
            });
        },
        drain: queue.drain,
    };
}
