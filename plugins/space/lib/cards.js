import { randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { cardBlocks, checkRich, panelFields, sourceBadgeText } from './blocks.js';
import { writeQueue } from './storage.js';
import { SpaceError } from './errors.js';

const day = 86_400_000;
const kinds = ['reply', 'task', 'pinned', 'doc'];

export function isMainCard(card) {
    return card?.projectId == null;
}

function isPanel(card) {
    return isMainCard(card) && card?.status === 'active' && card.pinned && card.refresh;
}

function sourceAgent(input, previous, agentId) {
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

export function outward({ manuallyActive, lastCompletion, refreshHash, refreshAgentId, refreshSince, refresh, ...card }) {
    if (manuallyActive) card.expiresAt = null;
    if (card.status === 'deleted') {
        const { icon, type, data, sources, buttons, refreshStatus, refreshError, refreshCheckedAt, refreshedAt, ...rest } = card;
        return { ...rest, ...(refresh !== undefined && { refresh: null }), title: '', blocks: [] };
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

const todoList = block => block.type === 'list' && !block.ordered;
const todoRows = blocks => blocks.filter(todoList).flatMap(block => block.items);
function detailTitle(item) {
    const text = item?.text ?? item?.title;
    if (typeof text !== 'string') return;
    const title = text.trim();
    return title.length > 40 ? title.slice(0, 39) + '…' : title;
}

// IDs take priority. A shortened title can link two legacy rows only when both sides are unique.
function matchTodoItems(rows, items) {
    const rowsById = Map.groupBy(rows, row => row.id);
    const detailsById = Map.groupBy(items, item => item?.id);
    const rowsByTitle = Map.groupBy(rows, row => row.title);
    const detailsByTitle = Map.groupBy(items, detailTitle);
    return rows.map(row => {
        const identified = row.id && detailsById.get(row.id);
        if (identified) return identified.length === 1 && rowsById.get(row.id).length === 1 ? identified[0] : undefined;
        const named = detailsByTitle.get(row.title);
        if (named?.length !== 1 || rowsByTitle.get(row.title).length !== 1) return;
        const detail = named[0];
        if (!detail?.id || (!row.id && !rowsById.has(detail.id))) return detail;
    });
}

function withTodoItems(data, items, props = data.record.displayProps) {
    return { ...data, record: { ...data.record, displayProps: { ...props, items } } };
}

function identifyLegacyItems(items, previousRows) {
    if (!previousRows.length || items.every(item => item?.id)) return items;
    const ids = new Map();
    matchTodoItems(previousRows, items).forEach((item, i) => {
        if (item && !item.id && previousRows[i].id) ids.set(item, previousRows[i].id);
    });
    return items.map(item => ids.has(item) ? { ...item, id: ids.get(item) } : item);
}

// A source-owned list may omit IDs. Materialize shared IDs when it becomes editable.
function unlockTodo(card) {
    const props = card.data?.record?.displayProps;
    if (!Array.isArray(props?.items)) return {};
    const rows = todoRows(card.blocks);
    const ids = new Map();
    matchTodoItems(rows, props.items).forEach((detail, i) => {
        const row = rows[i];
        if (!detail || row.id) return;
        const id = detail.id ?? 'check_' + randomBytes(9).toString('base64url');
        if (typeof id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(id)) {
            ids.set(row, id);
            ids.set(detail, id);
        }
    });
    if (!ids.size) return {};
    const identify = item => ids.has(item) ? { ...item, id: ids.get(item) } : item;
    const blocks = card.blocks.map(block => todoList(block) ? { ...block, items: block.items.map(identify) } : block);
    const data = withTodoItems(card.data, props.items.map(identify), Array.isArray(props.blocks) ? { ...props, blocks } : props);
    return { blocks, data: checkRich(card.type, data).data };
}

// Only an explicitly changed checkbox takes precedence over an incoming rich detail.
function syncTodo(data, blocks, previousBlocks, writesBlocks) {
    const props = data?.record?.displayProps;
    if (!Array.isArray(props?.items)) return { data, blocks };
    const previous = todoRows(previousBlocks);
    const items = identifyLegacyItems(props.items, previous);
    const identified = items.filter(item => item?.id);
    const details = new Map(identified.map(item => [item.id, item]));
    if (details.size !== identified.length) throw new SpaceError(400, '待办详情中的条目 id 不能重复');
    const oldFlags = new Map(previous.map(item => [item.id, item.done]));
    const done = new Map();
    for (const item of todoRows(blocks)) {
        const detail = details.get(item.id);
        if (!detail || done.has(item.id)) throw new SpaceError(400, '待办正文与详情需使用相同且唯一的条目 id');
        const changed = writesBlocks && typeof item.done === 'boolean' && item.done !== oldFlags.get(item.id);
        const flag = changed ? item.done : detail.done ?? false;
        if (typeof flag !== 'boolean') throw new SpaceError(400, '待办详情的 done 需要布尔值');
        done.set(item.id, flag);
    }
    const withFlag = item => done.has(item?.id) ? { ...item, done: done.get(item.id) } : item;
    return {
        blocks: blocks.map(block => todoList(block) ? { ...block, items: block.items.map(withFlag) } : block),
        data: checkRich('TodoCard', withTodoItems(data, items.map(withFlag))).data,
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

function panelTaskReport(card, input) {
    const data = input.data;
    if (!card.refresh || card.kind !== 'task' || !data || typeof data !== 'object' || Array.isArray(data)) return input;
    const state = Object.fromEntries(executionKeys.filter(key => Object.hasOwn(data, key)).map(key => [key, data[key]]));
    if (!Object.keys(state).length) return input;
    const onlyState = !Object.keys(taskBody(data)).length;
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

// A shortened checkbox echo is not a replacement for the saved rich record.
function todoUpdateData(card, blocks, data) {
    const savedItems = card.data?.record?.displayProps?.items;
    const sentItems = data?.record?.displayProps?.items;
    if (!Array.isArray(savedItems) || !Array.isArray(sentItems)) return data;
    const sent = new Map(sentItems.map(item => [item?.id, item]));
    const saved = new Map(savedItems.map(item => [item?.id, item]));
    const missingFields = (previous, next) => Object.keys(previous).some(key => !Object.hasOwn(next, key));
    let shortened = missingFields(card.data, data) || missingFields(card.data.record, data.record) ||
        missingFields(card.data.record.displayProps, data.record.displayProps);
    const projected = card.blocks.map((block, i) => {
        if (block.type !== 'list' || block.ordered) return block;
        return { ...block, items: block.items.map((item, j) => {
            const detail = sent.get(item.id);
            const full = saved.get(item.id);
            if (!detail || (full && (missingFields(full, detail) ||
                (detail.text === item.title && detail.text !== full.text)))) shortened = true;
            return { ...item, done: blocks[i]?.items?.[j]?.done };
        }) };
    });
    if (!shortened || !isDeepStrictEqual(projected, blocks)) return data;
    const items = identifyLegacyItems(savedItems, todoRows(card.blocks)).map(item => {
        const flag = sent.get(item?.id)?.done;
        return typeof flag === 'boolean' ? { ...item, done: flag } : item;
    });
    return withTodoItems(card.data, items);
}

function refreshedTodoItems(items, previous, next) {
    if (isDeepStrictEqual(previous, next)) return items;
    const details = identifyLegacyItems(items, previous);
    const old = matchTodoItems(previous, details);
    const current = matchTodoItems(next, details);
    const updates = new Map();
    const visible = next.map((row, i) => {
        const detail = current[i];
        const textKey = detail?.title !== undefined && detail.text === undefined ? 'title' : 'text';
        const item = { ...detail, ...(row.id && { id: row.id }), done: row.done === true,
            [textKey]: detailTitle(detail) === row.title ? detail[textKey] : row.title };
        if (detail) updates.set(detail, item);
        return item;
    });
    if (updates.size === next.length && old.length === current.length && old.every((item, i) => item === current[i]))
        return details.map(item => updates.get(item) ?? item);
    const projected = new Set([...old, ...current]);
    const oldIds = new Set(previous.filter(row => row.id).map(row => row.id));
    const oldTitles = new Set(previous.filter(row => !row.id).map(row => row.title));
    const hidden = details.filter(item => !projected.has(item) && !oldIds.has(item?.id) && !oldTitles.has(detailTitle(item)));
    return [...visible, ...hidden];
}

export async function openCards(store, publish, now, validateMemoryFile) {
    // Purged rows keep their ID, version and conversation scope for delta replay.
    const rows = new Map();
    let version = 0;
    for (const { key, value } of await store.entries()) {
        rows.set(key, value);
        version = Math.max(version, value.version);
    }
    const queue = writeQueue();

    async function commit(value, assertCurrent) {
        // Component validation leaves absent optional fields undefined. SDK
        // state accepts exactly JSON values, as does the Vivic wire format.
        const row = JSON.parse(JSON.stringify({ ...value, version: version + 1 }));
        await store.register(row.id, row, assertCurrent ? { assertCurrent } : undefined);
        rows.set(row.id, row);
        version = row.version;
        publish(row.status ? { card: outward(row) } : { removed: row });
        return row;
    }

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
        const blocks = cardBlocks(input.blocks, kind, { type, refresh, data });
        if (previous?.refresh && refresh)
            checkPanelBodyWrite(previous, { blocks: JSON.parse(JSON.stringify(blocks)), type, data }, true);
        return {
            id: previous?.id ?? 'c_' + randomBytes(9).toString('base64url'), projectId: null, kind,
            title: titleOf(input.title), icon, type, pinned, saved,
            ...(type === 'TodoCard' && !refresh ? syncTodo(data, blocks, previous?.blocks ?? [], true) : { data, blocks }),
            sources, buttons, refresh, refreshAgentId,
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
        input = panelTaskReport(card, input);
        checkPanelBodyWrite(card, input);
        const patch = checkedFields(input, card, isOwner);
        if (input.title !== undefined) patch.title = titleOf(input.title);
        if (input.status !== undefined) {
            if (!['active', 'archived'].includes(input.status)) throw new SpaceError(400, 'status 只能改成 active 或 archived');
            patch.status = input.status;
        }
        const next = { ...card, ...patch };
        if (card.refresh && patch.refresh === null && next.type === 'TodoCard') {
            Object.assign(patch, unlockTodo(next));
            Object.assign(next, patch);
        }
        if (input.blocks !== undefined || input.type !== undefined)
            patch.blocks = cardBlocks(input.blocks === undefined ? next.blocks : input.blocks, card.kind, next);
        if (!next.refresh && next.type === 'TodoCard' && (input.blocks !== undefined || input.type !== undefined || input.data !== undefined)) {
            const data = input.data !== undefined && input.blocks !== undefined && card.type === 'TodoCard'
                ? todoUpdateData(card, JSON.parse(JSON.stringify(patch.blocks)), next.data) : next.data;
            Object.assign(patch, syncTodo(data, patch.blocks ?? card.blocks, card.blocks, input.blocks !== undefined));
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
        const cursor = mainOnly ? all.reduce((max, row) => Math.max(max, row.version), 0) : version;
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
                const card = action === 'create' ? make(input, app, agentId, previous, isOwner)
                    : change(action, input, { agentId, isOwner });
                if (!card) return null;
                if (rows.get(card.id) === card) return card;
                if (card.refresh?.source?.type === 'memory_file' && (action === 'create' || input.refresh?.source !== undefined))
                    await validateMemoryFile(card.refresh.source.ref, card.refreshAgentId);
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
        prepareRefresh(card, input) {
            if (!input || !Array.isArray(input.blocks) || Object.keys(input).some(key => !['title', 'blocks'].includes(key)))
                throw new SpaceError(400, '刷新需要完整的 blocks 和可选的 title');
            const title = input.title === undefined ? card.title : titleOf(input.title);
            const blocks = JSON.parse(JSON.stringify(cardBlocks(input.blocks, card.kind, card)));
            if (isDeepStrictEqual(blocks, card.blocks)) return title === card.title ? null : { title };
            const patch = { title, blocks };
            const props = card.data?.record?.displayProps;
            const hasTodoItems = card.type === 'TodoCard' && Array.isArray(props?.items);
            if (!hasTodoItems && !Array.isArray(props?.blocks)) return patch;
            const displayProps = { ...props };
            if (Array.isArray(props.blocks)) displayProps.blocks = blocks;
            if (hasTodoItems)
                displayProps.items = refreshedTodoItems(props.items, todoRows(card.blocks), todoRows(blocks));
            if (!isDeepStrictEqual(displayProps, props))
                patch.data = checkRich(card.type, { ...card.data, record: { ...card.data.record, displayProps } }).data;
            return patch;
        },
        finishRefresh(card, content, refreshStatus, hash, assertCurrent, refreshError) {
            return queue.run(async () => {
                assertCurrent();
                if (rows.get(card.id) !== card) throw new SpaceError(409, '面板已被改动，本次刷新已放弃');
                const refreshCheckedAt = now();
                const row = { ...card, ...content, refreshStatus, refreshHash: hash, refreshCheckedAt };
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
            if (since !== undefined && (!Number.isSafeInteger(since) || since < 0 || since > 999_999_999_999_999))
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
