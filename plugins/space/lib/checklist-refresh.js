import { checklistKey, checkRich } from './blocks.js';
import { ChecklistMatchError } from './errors.js';

const checkable = item => typeof item?.done === 'boolean';

function indexLists(blocks, refreshing) {
    const byList = new Map(), byItem = new Map();
    blocks.forEach((block, index) => {
        if (block.type !== 'list') return;
        const key = checklistKey(block, index);
        if (refreshing && byList.has(key)) throw new ChecklistMatchError('清单块编号重复');
        const rows = new Map();
        byList.set(key, rows);
        for (const item of block.items) {
            if (!item.id) {
                if (refreshing && checkable(item)) throw new ChecklistMatchError('勾选项缺少稳定编号');
                continue;
            }
            const matches = byItem.get(item.id) ?? [];
            if (refreshing && rows.has(item.id)) throw new ChecklistMatchError('清单内的条目编号重复');
            if (refreshing && !block.id && matches.some(row => !row.block.id && row.block.title === block.title &&
                (checkable(item) || checkable(row.item))))
                throw new ChecklistMatchError('同名或无标题清单中有相同条目编号，请给清单设置不同的块 id');
            rows.set(item.id, item);
            matches.push({ key, block, item });
            byItem.set(item.id, matches);
        }
    });
    return { byList, byItem };
}

// Only direct members of a current list can attest identity or completion.
// Never search nested history, metadata, or prose for an item ID or a checkbox.
function sourceLists(content, keys) {
    const lists = new Map();
    let source;
    try { source = JSON.parse(content); } catch { return lists; }

    function add(key, items) {
        if (!keys.has(key) || !Array.isArray(items)) return;
        if (lists.has(key)) {
            lists.set(key, undefined); // More than one candidate for this list.
            return;
        }
        const rows = new Map();
        let completeIds = true;
        for (const item of items) {
            if (typeof item?.id !== 'string' || !item.id) {
                if (checkable(item)) completeIds = false;
                continue;
            }
            if (rows.has(item.id)) {
                completeIds = false;
                rows.set(item.id, undefined);
            } else rows.set(item.id, checkable(item) ? item.done : undefined);
        }
        lists.set(key, { rows, completeIds });
    }
    const blocks = Array.isArray(source) && source.some(row => row?.type === 'list') ? source : source?.blocks;
    if (Array.isArray(blocks)) {
        blocks.forEach((block, index) => {
            if (block?.type === 'list') add(checklistKey(block, index), block.items);
        });
    } else if (source?.type === 'list') {
        add(checklistKey(source, 0), source.items);
    } else if (source && typeof source === 'object' && source.type === undefined) {
        const flat = Array.isArray(source);
        const names = ['items', 'tasks'].filter(name => Array.isArray(source[name]));
        if (!flat && names.length !== 1) return lists;
        const name = names[0];
        let key;
        if (source.id !== undefined) key = 'id:' + source.id;
        else if (name === 'tasks' && keys.has('id:tasks')) key = 'id:tasks';
        else if (keys.size === 1) [key] = keys;
        add(key, flat ? source : source[name]);
    }
    return lists;
}

function validateRetainedIds(old, next, blocks, source) {
    const additions = blocks.flatMap((block, index) => {
        if (block.type !== 'list') return [];
        const key = checklistKey(block, index);
        return block.items.filter(item => !old.byList.get(key)?.has(item.id)).map(item => ({ key, item }));
    });
    for (const [key, rows] of old.byList) {
        const current = source.get(key);
        for (const [id, item] of rows) {
            if (!checkable(item) || next.byList.get(key)?.has(id)) continue;
            if (current?.rows.has(id))
                throw new ChecklistMatchError(`来源中的原条目「${id}」仍在，刷新结果缺少该编号，请沿用原编号`);
            const candidates = additions.filter(row => (row.key === key || !old.byList.has(row.key) || row.item.id === id) &&
                (checkable(row.item) || row.item.title === item.title));
            if (candidates.length && !(current?.completeIds && candidates.every(row =>
                !row.item.id || source.get(row.key)?.rows.has(row.item.id))))
                throw new ChecklistMatchError(`原勾选项「${id}」缺少稳定编号或已换号，来源无法确认条目已替换`);
        }
    }
}

// This is the only decision about a row's done value. An existing checkbox
// belongs to the user until its own source reports a verified transition.
function checklistDone(saved, item, writer, sourceDone, previousSourceDone) {
    if (writer === 'phone') return item.done;
    if (writer !== 'refresh') return checkable(saved) ? saved.done : item.done;
    if (!saved) return checkable(item) ? sourceDone ?? false : undefined;
    if (checkable(saved) && sourceDone !== undefined && previousSourceDone !== undefined && sourceDone !== previousSourceDone)
        return sourceDone;
    return saved.done;
}

function syncTodoDetails(previous, card, next) {
    const props = card.data?.record?.displayProps;
    if (card.type !== 'TodoCard' || !Array.isArray(props?.items)) return;
    const saved = previous.data?.record?.displayProps?.items;
    const fullText = new Map(Array.isArray(saved) ? saved.map(item => [item?.id, item?.text]) : []);
    const items = props.items.map(detail => {
        if (!detail?.id) return detail;
        const matches = next.byItem.get(detail.id)?.filter(row => !row.block.ordered && checkable(row.item)) ?? [];
        if (matches.length > 1) throw new ChecklistMatchError(`待办详情中的编号「${detail.id}」对应多个勾选项`);
        const row = matches[0]?.item;
        const text = detail.text ?? fullText.get(detail.id) ?? detail.title ?? row?.title;
        return { id: detail.id, text, done: row?.done ?? detail.done };
    });
    card.data = checkRich(card.type, { ...card.data, record: { ...card.data.record, displayProps: { ...props, items } } }).data;
}

export function mergeChecklist(previous, staged, writer, content) {
    const refreshing = writer === 'refresh';
    const next = indexLists(staged.blocks, refreshing);
    if (previous.blocks === staged.blocks) return syncTodoDetails(previous, staged, next);
    const old = indexLists(previous.blocks, refreshing);
    const source = refreshing ? sourceLists(content, new Set([...old.byList.keys(), ...next.byList.keys()])) : new Map();
    const baseline = new Map(staged.refreshChecklistStates);
    const states = [];
    if (refreshing) validateRetainedIds(old, next, staged.blocks, source);
    for (const [id, matches] of next.byItem) {
        for (const { key, block, item } of matches) {
            const saved = old.byList.get(key)?.get(id);
            if (refreshing && !saved && old.byItem.get(id)?.some(row =>
                (checkable(row.item) || checkable(item)) && (!row.block.id || !block.id)))
                throw new ChecklistMatchError('没有块 id 的清单位置或标题已改变');
            const scopedId = JSON.stringify([key, id]);
            const done = source.get(key)?.rows.get(id);
            const lastDone = baseline.get(scopedId);
            item.done = checklistDone(saved, item, writer, done, lastDone);
            const confirmed = refreshing ? done : lastDone;
            if (checkable(item) && confirmed !== undefined) states.push([scopedId, confirmed]);
        }
    }
    staged.refreshChecklistStates = states.length ? states : undefined;
    if (!refreshing) syncTodoDetails(previous, staged, next);
}
