import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { fail } from './files.js';

async function spaceModule(file) {
  const require = createRequire(import.meta.url);
  let url;
  try {
    url = pathToFileURL(require.resolve('@vivic/openclaw-space/lib/' + file));
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
    url = new URL('../../space/lib/' + file, import.meta.url);
  }
  return import(url.href);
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
  const view = await openCards(cards, () => {});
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

export function spaceJob(add, { data }, ctx, now) {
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
      pinned: false,
      saved: false,
      status: expiresAt && expiresAt <= now && !m?.pinned && !m?.saved ? 'archived' : 'active',
      expiresAt,
      origin: { app: t.caller ? 'client' : 'core', ref: t.caller_ref ?? t.id },
    });
  }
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
