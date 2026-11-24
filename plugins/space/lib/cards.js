import { randomBytes } from 'node:crypto';
import { cardBlocks, checkRich } from './blocks.js';
import { writeQueue } from './storage.js';

const day = 86_400_000;
const kinds = ['reply', 'task', 'pinned', 'doc'];

function titleOf(value) {
    if (typeof value !== 'string' || !value.trim()) throw new Error('需要标题');
    return value.trim().slice(0, 60);
}

function outward(card) {
    if (card.status !== 'deleted') return card;
    const { icon, type, data, ...rest } = card;
    return { ...rest, title: '', blocks: [] };
}

export async function openCards(store, publish) {
    // After the recycle-bin period only {id, version} survives for delta replay.
    const rows = new Map();
    let version = 0;
    for (const { key, value } of await store.entries()) {
        rows.set(key, value);
        version = Math.max(version, value.version);
    }
    const queue = writeQueue();

    async function commit(value) {
        // Component validation leaves absent optional fields undefined. SDK
        // state accepts exactly JSON values, as does the Vivic wire format.
        const row = JSON.parse(JSON.stringify({ ...value, version: version + 1 }));
        await store.register(row.id, row);
        rows.set(row.id, row);
        version = row.version;
        publish(row.status ? { card: outward(row) } : { removed: row });
        return row;
    }

    function make(input) {
        const kind = input.kind ?? 'reply';
        if (!kinds.includes(kind)) throw new Error('kind 只能是 reply / task / pinned / doc');
        const ref = input.ref == null || !String(input.ref).trim() ? null : String(input.ref);
        if (ref && ref.length > 100) throw new Error('ref 最长 100 个字符');
        const previous = ref && [...rows.values()].find(c => c.origin?.ref === ref);
        if (previous && previous.status !== 'deleted') return previous;
        const at = Date.now();
        const rich = checkRich(input.type ?? previous?.type, input.data ?? previous?.data);
        const icon = typeof input.icon === 'string' ? input.icon.slice(0, 24) : previous?.icon;
        const pinned = previous ? input.pinned ?? previous.pinned : kind === 'pinned' || input.pinned === true;
        const saved = previous ? input.saved ?? previous.saved : kind === 'doc' || input.saved === true;
        return commit({
            id: previous?.id ?? 'c_' + randomBytes(9).toString('base64url'), projectId: null, kind,
            title: titleOf(input.title), ...(icon && { icon }),
            blocks: cardBlocks(input.blocks, kind, rich.type, rich.data, previous?.blocks), ...rich, pinned, saved,
            refresh: null, stale: null, status: 'active', origin: { app: 'openclaw', ref },
            createdAt: previous?.createdAt ?? at, updatedAt: at, expiresAt: kind === 'reply' ? at + day : null,
        });
    }

    function change(input) {
        const card = rows.get(input.id);
        if (!card?.status || card.status === 'deleted') throw new Error('卡片不存在');
        if (input.expectedVersion !== undefined && input.expectedVersion !== card.version)
            throw new Error('卡片已被别处改过，请按最新版本再改');
        if (input.action === 'delete') return commit({ ...card, status: 'deleted', updatedAt: Date.now() });
        const patch = {};
        if (input.title !== undefined) patch.title = titleOf(input.title);
        if (typeof input.icon === 'string') patch.icon = input.icon.slice(0, 24) || undefined;
        for (const key of ['pinned', 'saved'])
            if (typeof input[key] === 'boolean') patch[key] = input[key];
        if (input.status !== undefined) {
            if (!['active', 'archived'].includes(input.status)) throw new Error('status 只能改成 active 或 archived');
            patch.status = input.status;
        }
        if (input.type !== undefined || input.data !== undefined)
            Object.assign(patch, checkRich(input.type ?? card.type, input.data ?? card.data));
        if (input.blocks !== undefined || input.type !== undefined)
            patch.blocks = cardBlocks(input.blocks ?? card.blocks, card.kind, input.type ?? card.type, input.data ?? card.data, card.blocks);
        return Object.keys(patch).length ? commit({ ...card, ...patch, updatedAt: Date.now() }) : card;
    }

    return {
        async edit(input) {
            if (!['create', 'update', 'delete'].includes(input.action)) throw new Error('请选择新建、更新或删除');
            const card = await queue.run(() => input.action === 'create' ? make(input) : change(input));
            return { id: card.id };
        },
        get: id => rows.get(id),
        feed(since) {
            const all = [...rows.values()];
            if (since === undefined) {
                const ordered = all.filter(c => c.status && c.status !== 'deleted').sort((a, b) => b.updatedAt - a.updatedAt);
                let archived = 0;
                return { version, cards: ordered.filter(c => c.status === 'active' || ++archived <= 50), removed: [] };
            }
            const delta = all.filter(c => c.version > since).sort((a, b) => a.version - b.version);
            return { version, cards: delta.filter(c => c.status).map(outward), removed: delta.filter(c => !c.status) };
        },
        sweep(at = Date.now()) {
            return queue.run(async () => {
                for (const card of rows.values()) {
                    if (card.status === 'active' && card.kind === 'reply' && !card.saved && !card.pinned && card.expiresAt < at)
                        await commit({ ...card, status: 'archived', updatedAt: at });
                    else if (card.status === 'deleted' && card.updatedAt < at - 30 * day)
                        await commit({ id: card.id });
                }
            });
        },
        drain: queue.drain,
    };
}
