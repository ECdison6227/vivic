import { checklistKey } from './blocks.js';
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

// The next blocks are newly validated for this write. Only the stored card
// can supply the done state of an existing row, including a missing checkbox.
export function mergeRefreshChecklist(previous, next) {
    const hasChecks = blocks => blocks.some(b => b.type === 'list' && b.items.some(item => typeof item.done === 'boolean'));
    if (!hasChecks(previous) && !hasChecks(next)) return;
    const old = indexLists(previous);
    for (const [id, matches] of indexLists(next, old).byItem) {
        const previousMatches = old.byItem.get(id) ?? [];
        for (const { key, block, item } of matches) {
            const saved = old.byList.get(key)?.get(id);
            if (saved) item.done = saved.done;
            else if (previousMatches.some(row => !row.block.id || !block.id))
                throw new ChecklistMatchError('没有块 id 的清单位置或标题已改变');
        }
    }
}
