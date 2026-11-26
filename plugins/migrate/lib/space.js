import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { digest, fail } from './files.js';
import { validZone } from './workspace.js';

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
      url = pathToFileURL(require.resolve('@vivic/openclaw-space/lib/' + file));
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

function prepareBlocks(rawBlocks, cardId, isTimestamp, unmapped) {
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
    } else if ((copy.type === 'countdown' || copy.type === 'stages') && Array.isArray(copy.items)) {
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

async function extractMarkdownTodos(rawData, displayProps, otherBlocks) {
  const candidates = [];
  if (typeof rawData === 'string') candidates.push({ source: rawData, kind: 'rawData' });
  if (typeof rawData?.markdown === 'string') candidates.push({ source: rawData.markdown, kind: 'dataMarkdown' });
  if (typeof rawData?.content === 'string') candidates.push({ source: rawData.content, kind: 'dataContent' });
  if (typeof displayProps?.markdown === 'string')
    candidates.push({ source: displayProps.markdown, kind: 'displayPropsMarkdown' });
  for (const [index, block] of otherBlocks.entries()) {
    if (block?.type === 'text' && typeof block.text === 'string' && /(?:^|\n)\s*(?:[-+*]|\d+[.)])\s+\[[ xX]\]/.test(block.text)) {
      candidates.push({ source: block.text, kind: 'textBlock', blockIndex: index });
    }
  }
  if (!candidates.length) return null;
  const { parsePanelSource } = await spaceModule('todo-markdown.js');
  const collected = [];
  const consumedBlockIndices = new Set();
  for (const candidate of candidates) {
    try {
      const parsed = parsePanelSource(candidate.source, true);
      if (parsed.items?.length) {
        collected.push(...parsed.items);
        if (candidate.kind === 'textBlock') consumedBlockIndices.add(candidate.blockIndex);
        else return { items: collected, consumedBlockIndices, sourceKind: candidate.kind };
      }
    } catch {
      /* Not a valid Markdown task list; leave untouched. */
    }
  }
  if (collected.length) return { items: collected, consumedBlockIndices, sourceKind: 'textBlock' };
  return null;
}

async function normalizeTodoCard(row, zone, space, unmapped) {
  const { cardBlocks, checkRich, todoBlocks, repairStoredDates, checkCardTimes, isTimestamp } = space;
  const rawBlocks = Array.isArray(row.blocks) ? row.blocks : [];
  const unorderedLists = [];
  let otherBlocks = [];
  for (const block of rawBlocks) {
    if (block && typeof block === 'object' && block.type === 'list' && !block.ordered) unorderedLists.push(block);
    else otherBlocks.push(block);
  }
  for (const [index, listBlock] of unorderedLists.entries()) {
    if (listBlock.title !== undefined) unmapped.push({ field: `blocks[${index}].title`, value: listBlock.title });
    if (listBlock.id !== undefined) unmapped.push({ field: `blocks[${index}].id`, value: listBlock.id });
    if (listBlock.empty !== undefined && listBlock.empty !== '暂无待办') {
      unmapped.push({ field: `blocks[${index}].empty`, value: listBlock.empty });
    }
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
    rawItems = unorderedLists.flatMap((b) => (Array.isArray(b.items) ? b.items : []));
    sourceKind = 'blocksList';
  } else {
    const markdown = await extractMarkdownTodos(rawData, displayProps, otherBlocks);
    if (markdown) {
      rawItems = markdown.items;
      sourceKind = markdown.sourceKind;
      if (markdown.consumedBlockIndices.size) {
        otherBlocks = otherBlocks.filter((_, index) => !markdown.consumedBlockIndices.has(index));
      }
    } else {
      rawItems = [];
      sourceKind = 'empty';
    }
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
  if (rawData != null && (typeof rawData !== 'object' || Array.isArray(rawData))) {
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

  let preparedExtra = prepareBlocks(otherBlocks, row.id, isTimestamp, unmapped);
  const maxExtra = Math.max(0, 6 - projected.length);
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
  row.blocks = cleanJson(normalizedExtra);
  // Final verification with refresh: null matching openCards' startup validator.
  cardBlocks(row.blocks, row.kind, { type: 'TodoCard', refresh: null, data: row.data });
}

function normalizeStandardCard(row, zone, space, unmapped) {
  const { cardBlocks, checkRich, repairStoredDates, checkCardTimes, isTimestamp } = space;
  const rawBlocks = Array.isArray(row.blocks) ? row.blocks : [];
  let prepared = prepareBlocks(rawBlocks, row.id, isTimestamp, unmapped);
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

async function normalizeCard(row, zone, space) {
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

  if (row.type === 'TodoCard') await normalizeTodoCard(row, zone, space, unmapped);
  else normalizeStandardCard(row, zone, space, unmapped);

  if (unmapped.length) row.vivicloud.unmapped = cleanJson(unmapped);
}

export async function writeCards(rows, ctx) {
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
    const old = view.get(row.id);
    if (old) {
      if (old.status && !old.vivicloud) fail('大屏中已有相同编号的卡片，已保留现有卡片。');
      continue;
    }
    if (!(await cards.registerIfAbsent(row.id, { ...row, version: ++version })))
      fail('大屏资料刚刚变动，请重新预览。');
    changed = true;
  }
  return changed;
}

export async function spaceJob(add, { data, config }, ctx, now) {
  const [{ cardBlocks, checkRich, todoBlocks, repairStoredDates }, { checkCardTimes, isTimestamp }] =
    await Promise.all([spaceModule('blocks.js'), spaceModule('timestamps.js')]);
  const space = { cardBlocks, checkRich, todoBlocks, repairStoredDates, checkCardTimes, isTimestamp };
  const zone = validZone(config?.timezone) ? config.timezone : undefined;

  const meta = new Map(data.card_meta.map((row) => [row.id, row]));
  const deletedProjects = new Set(data.projects.filter((p) => p.deleted_at != null).map((p) => p.id));
  const visible = (row) => !deletedProjects.has(row.project_id);
  const rows = [];
  function card(row, id, base) {
    const m = meta.get(id);
    const panel = base.kind === 'pinned' && id.startsWith('panel:');
    rows.push({
      id,
      projectId: row.project_id ?? null,
      ...base,
      pinned: panel || Boolean(m?.pinned ?? base.pinned),
      saved: Boolean(m?.saved ?? base.saved),
      status: m?.status ?? base.status,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      refresh: null,
      stale: null,
      vivicloud: {
        updatedAt: row.updated_at,
        ...(m && { cardMeta: { ...m } }),
        ...(panel && { position: row.position }),
      },
    });
  }
  for (const r of data.cards.filter(visible))
    card(r, r.id, {
      kind: r.kind,
      title: r.title,
      ...(r.icon && { icon: r.icon }),
      blocks: JSON.parse(r.blocks),
      ...(r.type && { type: r.type, data: JSON.parse(r.data ?? 'null') }),
      status: r.status,
      pinned: r.pinned,
      saved: r.saved,
      expiresAt: r.expires_at,
      origin: { app: r.origin_app, ref: r.origin_ref },
    });
  const panels = data.panels
    .filter(visible)
    .sort((a, b) => a.position - b.position || a.created_at - b.created_at);
  // Space orders the feed by updatedAt. Give panels distinct descending feed
  // times in the old display order; keep each original time above.
  const panelTime = panels.reduce((max, row) => Math.max(row.updated_at, max), 0);
  for (const [i, p] of panels.entries()) {
    card(p, 'panel:' + p.id, {
      kind: 'pinned',
      title: p.title,
      icon: p.icon,
      blocks: JSON.parse(p.blocks),
      pinned: true,
      saved: true,
      status: 'active',
      expiresAt: null,
      origin: { app: 'core', ref: p.id },
    });
    rows.at(-1).updatedAt = panelTime - i;
  }
  for (const t of data.tasks.filter(visible)) {
    const c = JSON.parse(t.card),
      id = 'task:' + t.id,
      m = meta.get(id);
    const expiresAt = t.status === 'done' ? t.updated_at + 86400000 : null;
    card(t, id, {
      kind: 'task',
      title: c.title,
      blocks: c.blocks,
      ...(c.type && { type: c.type, data: c.data ?? null }),
      pinned: false,
      saved: false,
      status: expiresAt && expiresAt <= now && !m?.pinned && !m?.saved ? 'archived' : 'active',
      expiresAt,
      origin: { app: t.caller ? 'client' : 'core', ref: t.caller_ref ?? t.id },
    });
  }
  for (const row of rows) await normalizeCard(row, zone, space);

  const ids = new Set(rows.map((r) => r.id));
  const unmatched = data.card_meta.filter((m) => !ids.has(m.id)).length;
  const message =
    '卡片 ' +
    data.cards.length +
    ' 张、面板 ' +
    data.panels.length +
    ' 个、任务结果卡 ' +
    data.tasks.length +
    ' 张，卡片设置 ' +
    data.card_meta.length +
    ' 条' +
    (unmatched ? '，其中 ' + unmatched + ' 条没有对应卡片，仅备份' : '');
  add('cards', 'workspace', message, rows, rows.length, () => writeCards(rows, ctx));
}
