import { checkRich } from './blocks.js';

// The same ID can appear in two lists. Conflicting values do not establish a state.
function recordState(states, id, done) {
    if (id && typeof done === 'boolean')
        states.set(id, states.has(id) && states.get(id) !== done ? undefined : done);
}

function sourceStates(content, ids) {
    const states = new Map();
    let source;
    try { source = JSON.parse(content); }
    catch {
        // Markdown task lists can supply explicit block IDs (^id) or anchors ({#id}).
        // Titles and line numbers cannot identify a task across edits.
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
            if (anchor) {
                const id = anchor[1] ?? anchor[2];
                if (ids.has(id)) recordState(states, id, task[1] !== ' ');
            }
        }
        return states;
    }
    const pending = [source];
    while (pending.length) {
        const node = pending.pop();
        if (!node || typeof node !== 'object') continue;
        if (ids.has(node.id)) recordState(states, node.id, node.done);
        for (const value of Object.values(node))
            if (value && typeof value === 'object') pending.push(value);
    }
    return states;
}

export function mergeRefreshChecklist(previous, staged, content) {
    // cardBlocks has already validated the rows and resolved their stable IDs.
    const lists = staged.blocks.filter(block => block.type === 'list');
    const ids = new Set(lists.flatMap(list => list.items.map(item => item.id)).filter(Boolean));
    if (!ids.size) return { ...staged, refreshSourceDone: undefined };
    const current = sourceStates(content, ids);
    const baseline = new Map(previous.refreshSourceDone);
    const oldLists = previous.blocks.filter(block => block.type === 'list');
    const saved = new Map();
    for (const list of oldLists)
        for (const { id, done } of list.items) recordState(saved, id, done);
    const merged = new Map();
    lists.forEach((list, index) => {
        // IDs are unique within a list. Disambiguate repeats across lists by their block.
        const titled = oldLists.filter(old => old.title === list.title);
        const old = titled.length === 1 ? titled[0] : oldLists[index];
        for (const item of list.items) {
            const state = current.get(item.id);
            const changed = state !== undefined && baseline.has(item.id) && baseline.get(item.id) !== state;
            const local = item.id && old?.items.find(row => row.id === item.id)?.done;
            item.done = changed ? state : local ?? saved.get(item.id) ?? state ?? item.done;
            recordState(merged, item.id, item.done);
        }
    });
    // A native TodoCard can also carry the same rows in its rich representation.
    let data = staged.data;
    const props = staged.type === 'TodoCard' && data?.record?.displayProps;
    if (Array.isArray(props?.items)) {
        const rows = props.items.map(row => {
            const done = merged.get(row?.id);
            return done === undefined || row.done === done ? row : { ...row, done };
        });
        if (rows.some((row, index) => row !== props.items[index])) {
            const updated = { ...data, record: { ...data.record, displayProps: { ...props, items: rows } } };
            data = checkRich(staged.type, updated).data;
        }
    }
    const snapshot = [...current].filter(([, done]) => done !== undefined);
    return { ...staged, data, refreshSourceDone: snapshot.length ? snapshot : undefined };
}
