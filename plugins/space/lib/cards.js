import { randomBytes } from 'node:crypto';
import { cardBlocks, checkRich } from './blocks.js';
import { writeQueue } from './storage.js';
import { SpaceError } from './errors.js';

const day = 86_400_000;
const kinds = ['reply', 'task', 'pinned', 'doc'];

function titleOf(value) {
    if (typeof value !== 'string' || !value.trim()) throw new SpaceError(400, '需要标题');
    return value.trim().slice(0, 60);
}

function outward(card) {
    if (card.status !== 'deleted') return card;
    const { icon, type, data, ...rest } = card;
    return { ...rest, title: '', blocks: [] };
}

// Old Core used Task.status and Task.updated_at (milliseconds). With native
// Space task cards the producer carries that task state in the existing rich data.
function taskExpiry(data, at) {
    if (data?.status !== 'done') return null;
    return (Number.isSafeInteger(data.updated_at) && data.updated_at >= 0 ? data.updated_at : at) + day;
}

export async function openCards(store, publish, now) {
    // After the recycle-bin period only {id, version} survives for delta replay.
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

    function make(input, app) {
        const kind = input.kind;
        if (!kinds.includes(kind)) throw new SpaceError(400, 'kind 只能是 reply / task / pinned / doc');
        if (input.projectId != null) throw new SpaceError(400, '卡片需属于主对话');
        const ref = input.ref == null || !String(input.ref).trim() ? null : String(input.ref);
        if (ref && ref.length > 100) throw new SpaceError(400, 'ref 最长 100 个字符');
        const previous = ref && [...rows.values()].find(c => c.origin?.app === app && c.origin.ref === ref);
        if (previous && previous.status !== 'deleted') return previous;
        const at = now();
        const rich = checkRich(input.type ?? previous?.type, input.data ?? previous?.data);
        const icon = typeof input.icon === 'string' ? input.icon.slice(0, 24) : previous?.icon;
        const pinned = previous ? input.pinned ?? previous.pinned : kind === 'pinned' || input.pinned === true;
        const saved = previous ? input.saved ?? previous.saved : kind === 'doc' || input.saved === true;
        return {
            id: previous?.id ?? 'c_' + randomBytes(9).toString('base64url'), projectId: null, kind,
            title: titleOf(input.title), ...(icon && { icon }),
            blocks: cardBlocks(input.blocks, kind, rich.type, rich.data, previous?.blocks), ...rich, pinned, saved,
            refresh: null, stale: null, status: 'active', origin: { app, ref },
            createdAt: previous?.createdAt ?? at, updatedAt: at,
            expiresAt: kind === 'reply' ? at + day : kind === 'task' ? taskExpiry(rich.data, at) : null,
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
            throw new SpaceError(409, '卡片已被别处改过，请按最新版本再改', card);
        if (action === 'delete') return { ...card, status: 'deleted', updatedAt: now() };
        const patch = {};
        if (input.title !== undefined) patch.title = titleOf(input.title);
        if (typeof input.icon === 'string') patch.icon = input.icon.slice(0, 24) || undefined;
        for (const key of ['pinned', 'saved'])
            if (typeof input[key] === 'boolean') patch[key] = input[key];
        if (input.status !== undefined) {
            if (!['active', 'archived'].includes(input.status)) throw new SpaceError(400, 'status 只能改成 active 或 archived');
            patch.status = input.status;
        }
        if (input.type !== undefined || input.data !== undefined)
            Object.assign(patch, checkRich(input.type ?? card.type, input.data === undefined ? card.data : input.data));
        if (input.blocks !== undefined || input.type !== undefined)
            patch.blocks = cardBlocks(input.blocks ?? card.blocks, card.kind, input.type ?? card.type, input.data ?? card.data, card.blocks);
        if (!Object.keys(patch).length) return card;
        const at = now();
        if (card.kind === 'task' && input.data !== undefined) {
            const completedAt = card.data?.status === 'done' && card.expiresAt != null ? card.expiresAt - day : at;
            patch.expiresAt = taskExpiry(patch.data, completedAt);
        }
        return { ...card, ...patch, updatedAt: at };
    }

    function feed(since) {
        const all = [...rows.values()];
        if (since === undefined) {
            const ordered = all.filter(c => c.status && c.status !== 'deleted').sort((a, b) => b.updatedAt - a.updatedAt);
            let archived = 0;
            return { version, cards: ordered.filter(c => c.status === 'active' || ++archived <= 50), removed: [] };
        }
        const delta = all.filter(c => c.version > since).sort((a, b) => a.version - b.version);
        return { version, cards: delta.filter(c => c.status).map(outward), removed: delta.filter(c => !c.status) };
    }

    return {
        write(action, input, app = 'openclaw', assertCurrent) {
            if (!['create', 'update', 'delete'].includes(action)) throw new SpaceError(400, '请选择新建、更新或删除');
            return queue.run(() => {
                assertCurrent?.();
                const card = action === 'create' ? make(input, app) : change(action, input);
                if (!card || rows.get(card.id) === card) return card;
                return commit(card, assertCurrent);
            });
        },
        get: id => rows.get(id),
        feed,
        list(since) {
            if (since !== undefined && (!Number.isSafeInteger(since) || since < 0 || since > 999_999_999_999_999))
                throw new SpaceError(400, 'since 要是版本号');
            const snapshot = feed(since);
            return { ...snapshot, removed: snapshot.removed.map(row => row.id) };
        },
        sweep(at = now()) {
            return queue.run(async () => {
                for (const card of rows.values()) {
                    if (card.status === 'deleted' && card.updatedAt + 30 * day <= at) {
                        await commit({ id: card.id });
                        continue;
                    }
                    if (card.status !== 'active' || !['task', 'reply'].includes(card.kind)) continue;
                    // Task cards saved before the lifecycle migration have no deadline.
                    const expiresAt = card.kind === 'task' && card.expiresAt == null
                        ? taskExpiry(card.data, card.updatedAt) : card.expiresAt;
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
