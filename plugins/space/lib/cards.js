import { randomBytes } from 'node:crypto';
import { cardBlocks, checkRich } from './blocks.js';
import { writeQueue } from './storage.js';
import { SpaceError } from './errors.js';

const day = 86_400_000;
const kinds = ['reply', 'task', 'pinned', 'doc'];

export function isMainCard(card) {
    return card?.projectId == null;
}

function titleOf(value) {
    if (typeof value !== 'string' || !value.trim()) throw new SpaceError(400, '需要标题');
    return value.trim().slice(0, 60);
}

function checkedFields(input, previous) {
    const fields = {};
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

function outward({ manuallyActive, lastCompletion, ...card }) {
    if (manuallyActive) card.expiresAt = null;
    if (card.status !== 'deleted') return card;
    const { icon, type, data, ...rest } = card;
    return { ...rest, title: '', blocks: [] };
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

export async function openCards(store, publish, now) {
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
        const card = outward(row);
        publish(row.status ? { card } : { removed: row });
        return card;
    }

    function make(input, app) {
        const kind = input.kind;
        if (!kinds.includes(kind)) throw new SpaceError(400, 'kind 只能是 reply / task / pinned / doc');
        if (!isMainCard(input)) throw new SpaceError(400, '卡片需属于主对话');
        const ref = input.ref;
        const previous = ref && [...rows.values()].find(c => c.origin?.app === app && c.origin.ref === ref);
        if (!isMainCard(previous)) throw new SpaceError(404, '卡片不存在');
        const fields = checkedFields(input, previous);
        if (previous && previous.status !== 'deleted') return previous;
        const at = now();
        const { type, data, icon, pinned = kind === 'pinned', saved = kind === 'doc' } = { ...previous, ...fields };
        return {
            id: previous?.id ?? 'c_' + randomBytes(9).toString('base64url'), projectId: null, kind,
            title: titleOf(input.title), icon, type, data,
            blocks: cardBlocks(input.blocks, kind, type, data, previous?.blocks), pinned, saved,
            refresh: null, stale: null, status: 'active', origin: { app, ref: ref ?? null },
            createdAt: previous?.createdAt ?? at, updatedAt: at,
            ...(kind === 'task' ? taskTiming(data, at, previous?.kind === 'task' ? previous : undefined)
                : { expiresAt: kind === 'reply' ? at + day : null }),
        };
    }

    function change(action, input) {
        if (typeof input.id !== 'string' || !input.id) throw new SpaceError(400, '需要卡片 id');
        const card = rows.get(input.id);
        if (!card?.status || card.status === 'deleted') {
            if (action === 'delete') return null;
            throw new SpaceError(404, '卡片不存在');
        }
        if (input.expectedVersion !== undefined && input.expectedVersion !== card.version)
            throw new SpaceError(409, '卡片已被别处改过，请按最新版本再改', outward(card));
        if (action === 'delete') return { ...card, status: 'deleted', updatedAt: now() };
        const patch = checkedFields(input, card);
        if (input.title !== undefined) patch.title = titleOf(input.title);
        if (input.status !== undefined) {
            if (!['active', 'archived'].includes(input.status)) throw new SpaceError(400, 'status 只能改成 active 或 archived');
            patch.status = input.status;
        }
        if (input.blocks !== undefined || input.type !== undefined) {
            const { type = card.type, data = card.data } = patch;
            const { blocks = card.blocks } = input;
            patch.blocks = cardBlocks(blocks, card.kind, type, data, card.blocks);
        }
        if (!Object.keys(patch).length) return card;
        const at = now();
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
        write(action, input, { app = 'openclaw', assertCurrent, mainOnly = false } = {}) {
            if (!['create', 'update', 'delete'].includes(action)) throw new SpaceError(400, '请选择新建、更新或删除');
            return queue.run(() => {
                assertCurrent?.();
                if (mainOnly && (!isMainCard(input) || !isMainCard(rows.get(input.id))))
                    throw new SpaceError(404, '卡片不存在');
                const card = action === 'create' ? make(input, app) : change(action, input);
                if (!card) return null;
                if (rows.get(card.id) === card) return outward(card);
                return commit(card, assertCurrent);
            });
        },
        get(id) {
            const row = rows.get(id);
            return row && outward(row);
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
