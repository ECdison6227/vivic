import { checklistData, checklistKey } from './blocks.js';
import { ChecklistMatchError } from './errors.js';

function indexLists(blocks, previous) {
    const byList = new Map(), byItem = new Map();
    blocks.forEach((block, index) => {
        if (block.type !== 'list') return;
        const key = checklistKey(block, index);
        if (byList.has(key)) throw new ChecklistMatchError('清单块编号重复');
        const rows = new Map();
        byList.set(key, rows);
        const hasChecks = block.items.some(item => typeof item.done === 'boolean') ||
            [...(previous?.byList.get(key)?.values() ?? [])].some(item => typeof item.done === 'boolean');
        for (const item of block.items) {
            if (!item.id) {
                if (hasChecks) throw new ChecklistMatchError('勾选清单中的条目缺少稳定编号');
                continue;
            }
            if (rows.has(item.id)) throw new ChecklistMatchError('清单内的条目编号重复');
            const matches = byItem.get(item.id) ?? [];
            if (!block.id && matches.some(row => !row.block.id && row.block.title === block.title))
                throw new ChecklistMatchError('同名或无标题清单中有相同条目编号，请给清单设置不同的块 id');
            rows.set(item.id, item);
            matches.push({ key, block, item });
            byItem.set(item.id, matches);
        }
    });
    return { byList, byItem };
}

function readSourceStates(content, lists) {
    const states = new Map();
    function record(id, done, scope) {
        if (typeof done !== 'boolean') return;
        const matches = lists.byItem.get(id);
        if (!matches) return;
        if (scope === undefined && matches.length > 1)
            throw new ChecklistMatchError('来源中的条目编号属于多个清单，需要清单块 id');
        const list = scope ?? matches[0].key;
        if (!lists.byList.get(list)?.has(id)) {
            // Distinct named lists may legitimately reuse a row ID. With a
            // positional key on either side, a moved list is indistinguishable.
            if (list.startsWith('slot:') || matches.some(row => !row.block.id))
                throw new ChecklistMatchError('来源中的清单位置或标题与正文不符');
            return;
        }
        const key = JSON.stringify([list, id]);
        if (states.has(key)) throw new ChecklistMatchError('来源重复提供了同一条目编号');
        states.set(key, done);
    }

    let source;
    try { source = JSON.parse(content); }
    catch {
        let fence;
        for (const line of content.split(/\r?\n/)) {
            const text = line.trim();
            const boundary = /^(`{3,}|~{3,})/.exec(text)?.[0];
            if (boundary && !fence) { fence = boundary; continue; }
            if (fence) {
                if (boundary?.startsWith(fence) && boundary === text) fence = undefined;
                continue;
            }
            const task = /^(?:[-+*]|\d+[.)])\s+\[([ xX])\]\s/u.exec(text);
            const anchor = task && /\s(?:\^([\w-]{1,64})|\{#([\w-]{1,64})\})$/u.exec(text);
            if (anchor) record(anchor[1] ?? anchor[2], task[1] !== ' ');
        }
        return states;
    }
    const pending = [{ node: source }];
    while (pending.length) {
        const { node, scope, position } = pending.pop();
        if (!node || typeof node !== 'object') continue;
        if (Array.isArray(node)) {
            node.forEach((child, i) => pending.push({ node: child, scope, position: i }));
            continue;
        }
        record(node.id, node.done, scope);
        for (const [name, child] of Object.entries(node)) {
            if (!child || typeof child !== 'object') continue;
            let childScope = scope;
            if (name === 'items' && Array.isArray(child) && (node.type === 'list' || typeof node.id === 'string'))
                childScope = checklistKey(node, position ?? 0);
            pending.push({ node: child, scope: childScope });
        }
    }
    return states;
}

export function mergeRefreshChecklist(previous, staged, content) {
    const hasChecks = blocks => blocks.some(b => b.type === 'list' && b.items.some(item => typeof item.done === 'boolean'));
    if (!hasChecks(previous.blocks) && !hasChecks(staged.blocks))
        return { ...staged, data: checklistData(staged.type, staged.data, staged.blocks), refreshSourceDone: undefined };
    const old = indexLists(previous.blocks), next = indexLists(staged.blocks, old);
    const current = next.byItem.size ? readSourceStates(content, next) : new Map();
    const baseline = new Map(previous.refreshSourceDone);
    for (const [id, matches] of next.byItem) {
        const previousMatches = old.byItem.get(id) ?? [];
        for (const { key, block, item } of matches) {
            const saved = old.byList.get(key)?.get(id);
            if (!saved && previousMatches.some(row => !row.block.id || !block.id))
                throw new ChecklistMatchError('没有块 id 的清单位置或标题已改变');
            const scopedId = JSON.stringify([key, id]);
            const state = current.get(scopedId);
            // Older snapshots used bare item IDs. Only an unambiguous original row can use one.
            const before = baseline.get(scopedId) ?? (saved && previousMatches.length === 1 && matches.length === 1 ? baseline.get(id) : undefined);
            const changed = state !== undefined && before !== undefined && before !== state;
            item.done = changed ? state : saved?.done ?? state ?? item.done;
        }
    }
    return { ...staged, data: checklistData(staged.type, staged.data, staged.blocks),
        refreshSourceDone: current.size ? [...current] : undefined };
}
