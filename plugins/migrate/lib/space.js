import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { digest, fail } from './files.js';
import { validZone } from './workspace.js';
import { trackRecords } from './records.js';

const VALID_ID = /^[A-Za-z0-9_-]{1,64}$/;
const LIST_ITEM_KEYS = new Set(['id', 'title', 'note', 'tag', 'tone', 'date', 'done', 'value', 'lines', 'day', 'url']);
const OPTIONAL_TODO_DISPLAY_KEYS = ['date', 'day', 'url', 'lines', 'note', 'tag', 'value', 'tone'];
const FALLBACK_TIME = Date.UTC(2000, 0, 1);

const cleanJson = (value) => JSON.parse(JSON.stringify(value));

const modules = new Map();
async function spaceModule(file) {
  if (!modules.has(file)) {
    const require = createRequire(import.meta.url);
    let url;
    try {
      url = new URL('lib/' + file, pathToFileURL(require.resolve('@vivic/openclaw-space/package.json')));
    } catch (error) {
      if (error.code !== 'MODULE_NOT_FOUND') throw error;
      url = new URL('../../space/lib/' + file, import.meta.url);
    }
    modules.set(file, import(url.href));
  }
  return modules.get(file);
}

function deterministicId(prefix, cardId, seed, used) {
  let attempt = 0;
  while (true) {
    const candidate = prefix + '_' + digest([cardId, seed, attempt]).slice(0, 16);
    if (!used.has(candidate)) {
      used.add(candidate);
      return candidate;
    }
    attempt++;
  }
}

function coerceDone(raw) {
  if (typeof raw.done === 'boolean') return raw.done;
  if (typeof raw.done === 'number') return Boolean(raw.done);
  if (typeof raw.completed === 'boolean' || typeof raw.completed === 'number') return Boolean(raw.completed);
  if (typeof raw.checked === 'boolean' || typeof raw.checked === 'number') return Boolean(raw.checked);
  if (typeof raw.status === 'string') return raw.status === 'done' || raw.status === 'completed';
  return false;
}

function validateTodoItems(items, zone, todoBlocks, unmapped) {
  try {
    return todoBlocks({ record: { displayProps: { items } } }, zone);
  } catch {
    for (const [index, item] of items.entries()) {
      try {
        todoBlocks({ record: { displayProps: { items: [item] } } }, zone);
      } catch {
        for (const field of OPTIONAL_TODO_DISPLAY_KEYS) {
          if (item[field] === undefined) continue;
          try {
            todoBlocks(
              { record: { displayProps: { items: [{ id: item.id, text: item.text, done: item.done, [field]: item[field] }] } } },
              zone,
            );
          } catch {
            unmapped.push({ field: `items[${index}].${field}`, value: item[field] });
            delete item[field];
          }
        }
      }
    }
    return todoBlocks({ record: { displayProps: { items } } }, zone);
  }
}

function originalDate(value, zone) {
  const at = value && typeof value === 'object' ? value.at : value;
  if (typeof at === 'string') return at;
  if (typeof at === 'number' && Number.isFinite(new Date(at).getTime())) {
    if (value?.allDay) return new Intl.DateTimeFormat('sv-SE', { timeZone: zone, dateStyle: 'short' }).format(at);
    return new Date(at).toISOString();
  }
  return JSON.stringify(value) ?? '缺失';
}

function prepareBlocks(rawBlocks, cardId, space, zone, unmapped, limit = 6) {
  const { isTimestamp, blockDate } = space;
  let spare = Math.max(0, limit - rawBlocks.length);
  const blocks = [];
  const usedBlockIds = new Set();
  for (const [blockIdx, rawBlock] of rawBlocks.entries()) {
    if (!rawBlock || typeof rawBlock !== 'object' || Array.isArray(rawBlock)) {
      unmapped.push({ field: `blocks[${blockIdx}]`, value: rawBlock });
      continue;
    }
    if (rawBlock.type === 'image') {
      unmapped.push({ field: `blocks[${blockIdx}]`, reason: '新大屏不支持图片组件', value: rawBlock });
      continue;
    }
    const copy = structuredClone(rawBlock);
    if (copy.type === 'list') {
      if (copy.id !== undefined) {
        if (typeof copy.id === 'string' && VALID_ID.test(copy.id) && !usedBlockIds.has(copy.id)) {
          usedBlockIds.add(copy.id);
        } else {
          unmapped.push({ field: `blocks[${blockIdx}].id`, value: copy.id });
          delete copy.id;
        }
      }
      if (Array.isArray(copy.items)) {
        if (copy.items.length > 12) {
          unmapped.push({ field: `blocks[${blockIdx}].items.overflow`, value: copy.items.slice(12) });
          copy.items = copy.items.slice(0, 12);
        }
        const usedItemIds = new Set();
        for (const [itemIdx, item] of copy.items.entries()) {
          if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
          for (const key of Object.keys(item)) {
            if (!LIST_ITEM_KEYS.has(key)) {
              unmapped.push({ field: `blocks[${blockIdx}].items[${itemIdx}].${key}`, value: item[key] });
              delete item[key];
            }
          }
          if (typeof item.done === 'number') item.done = Boolean(item.done);
          if (item.id !== undefined) {
            if (typeof item.id === 'string' && VALID_ID.test(item.id) && !usedItemIds.has(item.id)) {
              usedItemIds.add(item.id);
            } else {
              unmapped.push({ field: `blocks[${blockIdx}].items[${itemIdx}].id`, value: item.id });
              delete item.id;
            }
          }
          if (!copy.ordered && typeof item.done === 'boolean' && item.id === undefined) {
            item.id = deterministicId('check', cardId, [blockIdx, itemIdx, item.title ?? ''], usedItemIds);
          }
          if (typeof item.date === 'number') {
            if (isTimestamp(item.date)) item.date = { at: item.date, allDay: false };
            else {
              unmapped.push({ field: `blocks[${blockIdx}].items[${itemIdx}].date`, value: item.date });
              delete item.date;
            }
          }
        }
      }
    } else if (copy.type === 'countdown' && Array.isArray(copy.items)) {
      const valid = [], invalid = [];
      for (const [index, item] of copy.items.entries()) {
        try {
          const value = typeof item.date === 'number' ? { at: item.date } : item.date;
          item.date = blockDate(value, '倒计时', true, zone);
          valid.push(item);
        } catch {
          unmapped.push({ field: `blocks[${blockIdx}].items[${index}].date`, reason: '倒计时日期无法转换', value: rawBlock.items[index].date });
          invalid.push(item);
        }
      }
      if (invalid.length) {
        if (valid.length && !spare) {
          // A full card cannot fit a second block. A dated list can display
          // both representable dates and the original text in the same slot.
          blocks.push({ type: 'list', ordered: true, title: copy.title, items: copy.items.map((item) => ({
            title: item.label, note: item.note, ...(valid.includes(item)
              ? { date: item.date } : { value: '原截止日：' + originalDate(item.date, zone) }),
          })) });
        } else {
          if (valid.length) {
            blocks.push({ ...copy, items: valid });
            spare--;
          }
          const lines = invalid.map((item) => `${item.label} · 原截止日：${originalDate(item.date, zone)}`);
          blocks.push({ type: 'text', text: [copy.title, ...lines].filter(Boolean).join('\n') });
          // Notes and the original grouping also belong to the legacy card.
          unmapped.push({ field: `blocks[${blockIdx}]`, value: rawBlock });
        }
        continue;
      }
    } else if (copy.type === 'stages' && Array.isArray(copy.items)) {
      for (const [itemIdx, item] of copy.items.entries()) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        if (typeof item.date === 'number') {
          if (isTimestamp(item.date)) item.date = { at: item.date, allDay: false };
          else {
            unmapped.push({ field: `blocks[${blockIdx}].items[${itemIdx}].date`, value: item.date });
            delete item.date;
          }
        }
      }
    }
    blocks.push(copy);
  }
  return blocks;
}

function recordRepairedCardTimes(row, checkCardTimes, unmapped) {
  const taskUpdatedAt = row.kind === 'task' ? row.data?.updated_at : undefined;
  const todoSnapshots =
    row.type === 'TodoCard' && Array.isArray(row.data?.record?.displayProps?.items)
      ? row.data.record.displayProps.items.map((item) => ({ id: item.id, due: item.due, remind: item.remind }))
      : [];
  checkCardTimes(row, true);
  if (row.kind === 'task' && taskUpdatedAt != null && row.data?.updated_at == null) {
    unmapped.push({ field: 'data.updated_at', value: taskUpdatedAt });
  }
  if (todoSnapshots.length) {
    const items = row.data.record.displayProps.items;
    for (const [index, snap] of todoSnapshots.entries()) {
      for (const field of ['due', 'remind']) {
        if (snap[field] != null && items[index][field] == null) {
          unmapped.push({ field: `items[${index}].${field}`, value: snap[field] });
        }
      }
    }
  }
}

function extractMarkdownTodos(rawData, displayProps, blocks, unmapped, splitChecklistSource) {
  function split(source, field) {
    if (typeof source !== 'string') return;
    try {
      const parsed = splitChecklistSource(source);
      if (parsed.items.length) {
        // The Space projection is plain text. Keep the exact Markdown, including
        // formatting, link targets and any content its parser cannot represent.
        unmapped.push({ field, reason: '待办已转为清单，保留原文', value: source });
        return parsed;
      }
    } catch {
      unmapped.push({ field, reason: '待办原文无法转换', value: source });
    }
  }
  for (const [source, field] of [
    [rawData, 'data'], [rawData?.markdown, 'data.markdown'], [rawData?.content, 'data.content'],
    [displayProps?.markdown, 'data.record.displayProps.markdown'],
  ]) {
    const parsed = split(source, field);
    if (parsed) {
      const extra = parsed.content ? [{ type: 'text', text: parsed.content }, ...blocks] : blocks;
      return { items: parsed.items, blocks: extra };
    }
  }
  const items = [], extra = [];
  for (const [index, block] of blocks.entries()) {
    const parsed = block?.type === 'text' && split(block.text, `blocks[${index}].text`);
    if (!parsed) extra.push(block);
    else {
      items.push(...parsed.items);
      if (parsed.content) extra.push({ ...block, text: parsed.content });
    }
  }
  return { items, blocks: extra };
}

function mergeTodoLists(details, lists, unmapped) {
  const items = structuredClone(details);
  const byId = new Map();
  for (const item of items) {
    if (typeof item?.id === 'string' && VALID_ID.test(item.id))
      byId.set(item.id, byId.has(item.id) ? null : item);
  }
  for (const { block, field } of lists) {
    if (!Array.isArray(block.items)) {
      if (block.items !== undefined) unmapped.push({ field: field + '.items', value: block.items });
      continue;
    }
    const seen = new Set(), duplicates = new Set();
    for (const item of block.items) {
      if (seen.has(item?.id)) duplicates.add(item?.id);
      seen.add(item?.id);
    }
    for (const [index, item] of block.items.entries()) {
      const prefix = field + '.items[' + index + ']';
      const target = byId.get(item?.id);
      if (!target || duplicates.has(item.id)) {
        unmapped.push({ field: prefix, value: item });
        continue;
      }
      for (const [key, value] of Object.entries(item)) {
        if (key === 'id') continue;
        if (OPTIONAL_TODO_DISPLAY_KEYS.includes(key) && target[key] === undefined) target[key] = value;
        else if (key === 'done' && !['done', 'checked', 'completed', 'status'].some((k) => k in target)
          && ['boolean', 'number'].includes(typeof value)) target.done = value;
        else if (key === 'title' && !(target.text ?? target.title ?? target.label)) target.title = value;
        else {
          const existing = key === 'title' ? target.text ?? target.title ?? target.label : target[key];
          if (key === 'done' && ['boolean', 'number'].includes(typeof value) && Boolean(value) === coerceDone(target)) continue;
          if (!LIST_ITEM_KEYS.has(key) || !isDeepStrictEqual(value, existing))
            unmapped.push({ field: prefix + '.' + key, value });
        }
      }
    }
  }
  return items;
}

function normalizeTodoCard(row, zone, space, unmapped) {
  const { cardBlocks, checkRich, todoBlocks, repairStoredDates, checkCardTimes, isTimestamp } = space;
  const rawBlocks = Array.isArray(row.blocks) ? row.blocks : [];
  const unorderedLists = [];
  let otherBlocks = [];
  for (const [index, block] of rawBlocks.entries()) {
    if (block?.type === 'list' && !block.ordered) unorderedLists.push({ block, field: 'blocks[' + index + ']' });
    else otherBlocks.push(block);
  }
  for (const { block, field } of unorderedLists) {
    for (const [key, value] of Object.entries(block))
      if (!['items', 'type', 'ordered'].includes(key) && !(key === 'empty' && value === '暂无待办'))
        unmapped.push({ field: field + '.' + key, value });
  }

  const rawData = row.data;
  const displayProps = rawData?.record?.displayProps;
  if (displayProps && Object.hasOwn(displayProps, 'blocks')) {
    unmapped.push({ field: 'data.record.displayProps.blocks', value: displayProps.blocks });
  }

  let rawItems, sourceKind;
  if (Array.isArray(displayProps?.items)) {
    rawItems = displayProps.items;
    sourceKind = 'displayProps';
  } else if (Array.isArray(rawData?.items)) {
    rawItems = rawData.items;
    sourceKind = 'dataItems';
  } else if (unorderedLists.length) {
    rawItems = unorderedLists.flatMap(({ block }) => (Array.isArray(block.items) ? block.items : []));
    sourceKind = 'blocksList';
  } else {
    const markdown = extractMarkdownTodos(rawData, displayProps, otherBlocks, unmapped, space.splitChecklistSource);
    rawItems = markdown.items;
    otherBlocks = markdown.blocks;
  }

  if (sourceKind === 'displayProps' || sourceKind === 'dataItems') {
    const nestedLists = (Array.isArray(displayProps?.blocks) ? displayProps.blocks : []).flatMap((block, i) =>
      block?.type === 'list' && !block.ordered ? [{ block, field: `data.record.displayProps.blocks[${i}]` }] : []);
    rawItems = mergeTodoLists(rawItems, [...unorderedLists, ...nestedLists], unmapped);
  }
  const usedIds = new Set();
  const items = [];
  for (const [index, raw] of rawItems.entries()) {
    if (typeof raw === 'string') {
      const text = raw.trim();
      if (!text) {
        unmapped.push({ field: `items[${index}]`, value: raw });
        continue;
      }
      items.push({ id: deterministicId('todo', row.id, [index, text], usedIds), text, done: false });
      continue;
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      unmapped.push({ field: `items[${index}]`, value: raw });
      continue;
    }
    const textSource = raw.text ?? raw.title ?? raw.label;
    const text =
      typeof textSource === 'string' || typeof textSource === 'number' ? String(textSource).trim() : '';
    if (!text) {
      unmapped.push({ field: `items[${index}]`, value: raw });
      continue;
    }
    let id;
    if (typeof raw.id === 'string' && VALID_ID.test(raw.id) && !usedIds.has(raw.id)) {
      id = raw.id;
      usedIds.add(id);
    } else {
      if (raw.id !== undefined) unmapped.push({ field: `items[${index}].id`, value: raw.id });
      id = deterministicId('todo', row.id, [index, text], usedIds);
    }
    const done = coerceDone(raw);
    const item = { ...raw, id, text, done };
    if (raw.text === undefined && Object.hasOwn(item, 'title')) delete item.title;
    if (raw.text === undefined && raw.title === undefined && Object.hasOwn(item, 'label')) delete item.label;
    if (raw.done === undefined && Object.hasOwn(item, 'completed')) delete item.completed;
    if (raw.done === undefined && Object.hasOwn(item, 'checked')) delete item.checked;
    if (typeof item.date === 'number') {
      if (isTimestamp(item.date)) item.date = { at: item.date, allDay: false };
      else {
        unmapped.push({ field: `items[${index}].date`, value: item.date });
        delete item.date;
      }
    }
    items.push(item);
  }

  if (items.length > 72) {
    unmapped.push({ field: 'items.overflow', value: items.slice(72) });
    items.length = 72;
  }

  const baseData = rawData && typeof rawData === 'object' && !Array.isArray(rawData) ? { ...rawData } : {};
  if (rawData != null && (typeof rawData !== 'object' || Array.isArray(rawData)) &&
      !unmapped.some((entry) => entry.field === 'data')) {
    unmapped.push({ field: 'data', value: rawData });
  }
  if (sourceKind === 'dataItems') delete baseData.items;
  const baseRecord =
    baseData.record && typeof baseData.record === 'object' && !Array.isArray(baseData.record)
      ? { ...baseData.record }
      : {};
  const baseDisplayProps =
    baseRecord.displayProps && typeof baseRecord.displayProps === 'object' && !Array.isArray(baseRecord.displayProps)
      ? { ...baseRecord.displayProps }
      : {};
  delete baseDisplayProps.blocks;

  const projected = validateTodoItems(items, zone, todoBlocks, unmapped);
  const projectedItems = projected.flatMap((block) => block.items);
  for (const [index, item] of items.entries()) {
    if (typeof item.date === 'string' && projectedItems[index]?.date) {
      item.date = projectedItems[index].date;
    }
  }

  const nextData = checkRich('TodoCard', {
    ...baseData,
    record: { ...baseRecord, displayProps: { ...baseDisplayProps, items } },
  }).data;

  const maxExtra = Math.max(0, 6 - projected.length);
  let preparedExtra = prepareBlocks(otherBlocks, row.id, space, zone, unmapped, maxExtra);
  if (preparedExtra.length > maxExtra) {
    unmapped.push({ field: 'blocks.overflow', value: preparedExtra.slice(maxExtra) });
    preparedExtra = preparedExtra.slice(0, maxExtra);
  }

  row.data = nextData;
  row.blocks = preparedExtra;
  repairStoredDates(row, row.updatedAt);
  recordRepairedCardTimes(row, checkCardTimes, unmapped);

  const normalizedExtra = cardBlocks(row.blocks, row.kind, {
    type: 'TodoCard',
    refresh: zone ? { timezone: zone } : null,
    data: row.data,
  });
  const visibleText = new Set(normalizedExtra.filter((b) => b.type === 'text').map((b) => b.text));
  for (const [index, block] of rawBlocks.entries()) {
    if (block?.type !== 'text' || visibleText.has(block.text)) continue;
    const field = `blocks[${index}].text`;
    if (!unmapped.some((entry) => entry.field === field))
      unmapped.push({ field, reason: '保留未完整显示的待办原文', value: block.text });
  }
  row.blocks = cleanJson(normalizedExtra);
  // Final verification with refresh: null matching openCards' startup validator.
  cardBlocks(row.blocks, row.kind, { type: 'TodoCard', refresh: null, data: row.data });
}

function normalizeStandardCard(row, zone, space, unmapped) {
  const { cardBlocks, checkRich, repairStoredDates, checkCardTimes } = space;
  const rawBlocks = Array.isArray(row.blocks) ? row.blocks : [];
  let prepared = prepareBlocks(rawBlocks, row.id, space, zone, unmapped);
  if (prepared.length > 6) {
    unmapped.push({ field: 'blocks.overflow', value: prepared.slice(6) });
    prepared = prepared.slice(0, 6);
  }
  if (!prepared.length) {
    prepared = [{ type: 'text', text: row.title }];
  }
  if (row.type !== undefined || row.data !== undefined) {
    Object.assign(row, checkRich(row.type, row.data));
  }
  row.blocks = prepared;
  repairStoredDates(row, row.updatedAt);
  recordRepairedCardTimes(row, checkCardTimes, unmapped);
  const normalized = cardBlocks(row.blocks, row.kind, {
    type: row.type,
    refresh: zone ? { timezone: zone } : null,
    data: row.data,
  });
  row.blocks = cleanJson(normalized);
  cardBlocks(row.blocks, row.kind, { type: row.type, refresh: null, data: row.data });
}

function normalizeCard(row, zone, space) {
  const { isTimestamp } = space;
  const unmapped = [];
  const fallback = [row.updatedAt, row.createdAt].find(isTimestamp) ?? FALLBACK_TIME;
  for (const key of ['createdAt', 'updatedAt']) {
    if (!isTimestamp(row[key])) {
      unmapped.push({ field: key, value: row[key] });
      row[key] = fallback;
    }
  }
  if (row.status === 'deleted') {
    if (unmapped.length) row.vivicloud.unmapped = unmapped;
    return;
  }
  if (row.expiresAt != null && !isTimestamp(row.expiresAt)) {
    unmapped.push({ field: 'expiresAt', value: row.expiresAt });
    row.expiresAt = null;
  }
  const rawTitle = typeof row.title === 'string' ? row.title.trim() : '';
  if (!rawTitle) {
    unmapped.push({ field: 'title', value: row.title });
    row.title = row.id.slice(0, 60);
  } else if (rawTitle.length > 60) {
    unmapped.push({ field: 'title', value: rawTitle });
    row.title = rawTitle.slice(0, 60);
  } else {
    row.title = rawTitle;
  }
  if (row.icon !== undefined && row.icon !== null) {
    if (typeof row.icon !== 'string') {
      unmapped.push({ field: 'icon', value: row.icon });
      delete row.icon;
    } else if (row.icon.length > 24) {
      unmapped.push({ field: 'icon', value: row.icon });
      row.icon = row.icon.slice(0, 24);
    } else if (!row.icon) {
      delete row.icon;
    }
  }

  if (row.type === 'TodoCard') normalizeTodoCard(row, zone, space, unmapped);
  else normalizeStandardCard(row, zone, space, unmapped);

  if (unmapped.length) row.vivicloud.unmapped = cleanJson(unmapped);
}

export async function writeCards(rows, ctx, checkpoint, revisions) {
  const { pluginStores } = await spaceModule('storage.js');
  const { openCards } = await spaceModule('cards.js');
  const { createPluginStateKeyedStoreV2 } = await import('openclaw/plugin-sdk/plugin-state-store-runtime');
  const { cards } = pluginStores({
    openKeyedStoreV2: (opts) =>
      createPluginStateKeyedStoreV2('vivic-space', opts, {
        assertCurrent: () => ctx.signal?.throwIfAborted(),
      }),
  });
  // Space's editor assigns new ids, timestamps and expiry times. Keep the old
  // ids (also referenced in chats) using its retained store and its feed cursor.
  const view = await openCards(cards, () => {}, Date.now);
  let version = view.feed().version,
    changed = false;
  for (const row of rows) {
    const old = await cards.lookup(row.id);
    const sourceRevision = revisions?.get(row.id);
    if (old) {
      if (!old.vivicloud || old.vivicloud.sourceRevision !== sourceRevision)
        fail('大屏中已有相同编号的卡片，已保留现有卡片：' + row.id);
    } else {
      const stored = { ...row, vivicloud: { ...row.vivicloud, sourceRevision }, version: ++version };
      if (!(await cards.registerIfAbsent(row.id, stored))) fail('大屏资料刚刚变动，请重新预览。');
      changed = true;
    }
    await checkpoint?.(row.id);
  }
  return changed;
}

export async function spaceJob(add, { data, config, callerRestrictedTaskIds }, ctx, now, load = spaceModule, done = {}) {
  const zone = validZone(config?.timezone) ? config.timezone : undefined;

  const meta = new Map(data.card_meta.map((row) => [row.id, row]));
  const visible = (row) => row.project_id == null;
  const rows = [], failures = [];
  const revisions = new Map();
  function card(row, id, convert) {
    const m = meta.get(id);
    revisions.set(id, digest([row, m]));
    try {
      const { feedTime, ...base } = convert();
      const panel = base.kind === 'pinned' && id.startsWith('panel:');
      rows.push({
        id, projectId: row.project_id ?? null, ...base,
        pinned: panel || Boolean(m?.pinned ?? base.pinned),
        saved: Boolean(m?.saved ?? base.saved),
        status: m?.status ?? base.status,
        createdAt: row.created_at,
        updatedAt: feedTime ?? row.updated_at,
        refresh: null, stale: null,
        vivicloud: {
          updatedAt: row.updated_at,
          ...(m && { cardMeta: { ...m } }),
          ...(panel && { position: row.position }),
        },
      });
    } catch {
      failures.push({ id, reason: '旧版卡片数据格式无法解析' });
    }
  }
  // The old client API checks the task's caller by card id (including card_meta).
  const privateIds = new Set((callerRestrictedTaskIds ?? data.tasks.filter((t) => t.caller).map((t) => t.id))
    .map((id) => 'task:' + id));
  const restricted = new Set([...data.cards, ...data.card_meta].map((r) => r.id).filter((id) => privateIds.has(id)));
  for (const t of data.tasks) if (t.caller) restricted.add('task:' + t.id);
  for (const r of data.cards.filter((r) => visible(r) && !restricted.has(r.id)))
    card(r, r.id, () => ({
      kind: r.kind, title: r.title, ...(r.icon && { icon: r.icon }),
      blocks: JSON.parse(r.blocks),
      ...(r.type && { type: r.type, data: JSON.parse(r.data ?? 'null') }),
      status: r.status, pinned: r.pinned, saved: r.saved, expiresAt: r.expires_at,
      origin: { app: r.origin_app, ref: r.origin_ref },
    }));
  const panels = data.panels.filter(visible)
    .sort((a, b) => a.position - b.position || a.created_at - b.created_at);
  const panelTime = panels.reduce((max, row) => Math.max(row.updated_at, max), 0);
  for (const [i, p] of panels.entries()) {
    card(p, 'panel:' + p.id, () => ({
      kind: 'pinned', title: p.title, icon: p.icon, blocks: JSON.parse(p.blocks),
      pinned: true, saved: true, status: 'active', expiresAt: null,
      origin: { app: 'core', ref: p.id }, feedTime: panelTime - i,
    }));
  }
  for (const t of data.tasks.filter((t) => visible(t) && !t.caller)) {
    const id = 'task:' + t.id;
    card(t, id, () => {
      const c = JSON.parse(t.card), m = meta.get(id);
      const expiresAt = t.status === 'done' ? t.updated_at + 86400000 : null;
      return {
        kind: 'task', title: c.title, blocks: c.blocks, ...(c.type && { type: c.type, data: c.data ?? null }),
        pinned: false, saved: false,
        status: expiresAt && expiresAt <= now && !m?.pinned && !m?.saved ? 'archived' : 'active',
        expiresAt, origin: { app: 'core', ref: t.caller_ref ?? t.id },
      };
    });
  }

  const projectIds = new Set([
    ...data.cards.filter((r) => !visible(r)).map((r) => r.id),
    ...data.panels.filter((r) => !visible(r)).map((r) => 'panel:' + r.id),
    ...data.tasks.filter((r) => !visible(r)).map((r) => 'task:' + r.id),
  ]);
  const ids = new Set(revisions.keys());
  const unmatched = data.card_meta.filter((m) => !ids.has(m.id) && !projectIds.has(m.id) && !restricted.has(m.id)).length;
  let message =
    '卡片 ' +
    data.cards.length +
    ' 张、面板 ' +
    data.panels.length +
    ' 个、任务结果卡 ' +
    data.tasks.length +
    ' 张，卡片设置 ' +
    data.card_meta.length +
    ' 条' +
    (projectIds.size ? `，其中 ${projectIds.size} 张项目卡片（含面板、任务结果卡及回收站项目）和对应设置仅备份，大屏无法保留项目访问范围` : '') +
    (restricted.size ? '。以下任务结果卡及设置仅备份，新大屏无法保留旧版的调用方访问限制：' +
      [...restricted].join('、') + '。如果前版已经迁入，请按这些编号从大屏手动移除' : '') +
    (unmatched ? '，其中 ' + unmatched + ' 条没有对应卡片，仅备份' : '');
  const tracking = trackRecords(done, 'cards', revisions, '请在新大屏核对并手动勾选、编辑或删除对应卡片。');
  const failureNotes = () => failures.map(({ id, reason }) =>
    '\n卡片 ' + id + '：' + reason + '，仅保留在备份中。').join('');
  const space = {};
  const required = {
    'blocks.js': ['cardBlocks', 'checkRich', 'todoBlocks', 'repairStoredDates', 'blockDate'],
    'timestamps.js': ['checkCardTimes', 'isTimestamp'],
    'todo-markdown.js': ['splitChecklistSource'],
    'storage.js': ['pluginStores'],
    'cards.js': ['openCards', 'deletionRecord'],
  };
  for (const [file, names] of rows.length ? Object.entries(required) : []) {
    const api = await load(file).catch(() => ({}));
    const missing = names.filter((name) => typeof api[name] !== 'function');
    if (missing.length) {
      const reason = message + '。卡片仅备份，请安装 Vivic Space 0.1.2 或兼容新版再迁移。缺少接口：' +
        missing.join('、') + failureNotes() + tracking.notes;
      add('cards', 'workspace', reason, [], 0, undefined, {
        status: 'error', reason, details: { failedCardIds: failures.map((f) => f.id), requiresSourceBackup: true },
      });
      return;
    }
    for (const name of names) space[name] = api[name];
  }
  const converted = [];
  for (const row of rows) {
    try {
      normalizeCard(row, zone, space);
      converted.push(row);
    } catch (error) {
      const reason = error.message?.includes('256KB') ? '详情超过新大屏 256 KB 上限' : '组件或详情不符合新大屏格式';
      failures.push({ id: row.id, reason });
    }
  }
  const invalidDates = converted.flatMap((r) => r.vivicloud.unmapped ?? []).filter((u) => u.reason === '倒计时日期无法转换').length;
  if (invalidDates) message += `，${invalidDates} 个倒计时日期无法转换，原截止日保留为文字并记入卡片搬家记录`;
  const fresh = converted.filter((r) => tracking.fresh(r.id));
  message += `。本次新增导入 ${fresh.length} 张。` + failureNotes() + tracking.notes;
  add('cards', 'workspace', message, converted, fresh.length, (saveReceipt) =>
    writeCards(fresh, ctx, async (id) => {
      tracking.remember([id]);
      await saveReceipt();
    }, revisions), {
    baseline: converted.map((r) => [r.id, revisions.get(r.id)]),
    details: { targetRevision: digest([...revisions]), failedCardIds: failures.map((f) => f.id),
      ...(restricted.size > 0 && { requiresSourceBackup: true }) },
  });
}
