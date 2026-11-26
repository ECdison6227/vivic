import * as fs from 'node:fs/promises';
import { hash } from 'node:crypto';
import path from 'node:path';
import { domainToASCII } from 'node:url';
import { atomicFile, digest, fail, fileHash, json, putText, readJson, safePath, stat } from './files.js';
import { trackRecords } from './records.js';

const component = (id) => (/^[a-z0-9_-]{1,100}$/i.test(id) ? id : digest(id));
export function validZone(value) {
  if (typeof value !== 'string' || !value.trim()) return false;
  try {
    new Intl.DateTimeFormat('zh', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

// Keep the legacy message itself and any unrelated structured metadata.
function withoutMemoryChanges(row) {
  if (row.meta == null) return row;
  try {
    const meta = JSON.parse(row.meta);
    if (meta && typeof meta === 'object' && !Array.isArray(meta)) {
      if (!Object.hasOwn(meta, 'memory')) return row;
      delete meta.memory;
      return { ...row, meta: JSON.stringify(meta) };
    }
  } catch { /* Unreadable metadata stays in the source backup. */ }
  return { ...row, meta: null };
}

// Daily files are append-only. Stable source ids allow later imports on the
// same day without replacing edits or duplicating already archived messages.
async function saveConversations(workspace, threads, messages, zone, tracking, saveReceipt) {
  const fmt = new Intl.DateTimeFormat('sv-SE', {
    timeZone: validZone(zone) ? zone : 'UTC',
    dateStyle: 'short',
  });
  const days = new Map(),
    names = new Map(threads.map((row) => [row.id, row.title || row.id]));
  function add(kind, row, title, body) {
    const id = (kind === 'thread' ? '对话 ' : '消息 ') + row.id;
    if (!tracking.fresh(id)) return;
    const day = fmt.format(row.created_at);
    if (!days.has(day)) days.set(day, []);
    const marker = '<!-- vivicloud-' + digest([kind, row.id]) + ' -->';
    const { content, summary, ...metadata } = row;
    days.get(day).push({
      id, marker,
      time: row.created_at,
      text: [
        marker,
        '## ' + title,
        new Date(row.created_at).toISOString(),
        '',
        body,
        '',
        '<details><summary>旧版记录</summary>',
        '',
        '```json',
        json(metadata).trimEnd(),
        '```',
        '</details>',
        '',
      ].join('\n'),
    });
  }
  for (const row of threads) add('thread', row, '对话 · ' + names.get(row.id), row.summary);
  for (const row of messages)
    add(
      'message',
      row,
      (row.role === 'user' ? '用户' : '助手') + ' · ' + (names.get(row.thread_id) || row.thread_id),
      row.content,
    );
  let changed = false;
  for (const [day, entries] of days) {
    const file = await safePath(workspace, 'memory/vivic-archive/' + day + '.md');
    const exists = await stat(file);
    const header = '# Vivic 对话 · ' + day + '\n';
    const old = exists ? await fs.readFile(file, 'utf8') : header;
    if (!old.startsWith(header)) fail('当天已有其他对话归档，已保留原文件。');
    const archived = new Set(old.match(/^<!-- vivicloud-[a-f0-9]{64} -->$/gm));
    const extra = entries.sort((a, b) => a.time - b.time).filter((entry) => !archived.has(entry.marker));
    if (extra.length) await atomicFile(
      file,
      (temp) => fs.writeFile(temp, old + '\n' + extra.map((e) => e.text).join('\n'), { mode: 0o600 }),
      !!exists,
    );
    changed ||= Boolean(extra.length);
    tracking.remember(entries.map((e) => e.id));
    await saveReceipt();
  }
  return changed;
}

async function archiveRows(file, rows, field) {
  const old = await readJson(file, []);
  if (!Array.isArray(old) || old.some((row) => !row || typeof row[field] !== 'string'))
    fail('归档中已有其他格式的资料。');
  const ids = new Set(old.map((row) => row[field]));
  const fresh = rows.filter((row) => !ids.has(row[field]));
  if (!fresh.length) return false;
  await atomicFile(
    file,
    (tmp) => fs.writeFile(tmp, json([...old, ...fresh]), { mode: 0o600 }),
    !!(await stat(file)),
  );
  return true;
}

function skills(recipes, specialties, importedNames = {}) {
  const byId = new Map();
  for (const r of recipes) byId.set(r.id, { id: r.id, topic: r.site, title: r.title, body: r.content });
  for (const row of specialties) {
    const s = JSON.parse(row.data),
      recipe = byId.get(row.id);
    const body = [
      recipe?.body,
      s.trigger,
      s.tools?.length ? '工具或网站：' + s.tools.join('、') : '',
      ...s.steps.map((step, i) => i + 1 + '. ' + step),
    ]
      .filter(Boolean)
      .join('\n\n');
    byId.set(row.id, {
      id: row.id,
      topic: recipe?.topic || s.name,
      title: s.name,
      description: s.trigger,
      body,
    });
  }
  const used = new Set(Object.values(importedNames));
  return [...byId.values()]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((s) => {
      const slug =
        (domainToASCII(s.topic.replace(/\s+/g, '-')) || s.topic)
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-+|-+$/g, '')
          .slice(0, 45)
          .replace(/-+$/, '') || digest(s.topic).slice(0, 12);
      let name = Object.hasOwn(importedNames, s.id) ? importedNames[s.id] : 'vivic-learned-' + slug;
      if (!Object.hasOwn(importedNames, s.id) && used.has(name)) name = name.slice(0, 49) + '-' + digest(s.id).slice(0, 12);
      used.add(name);
      const description = (s.description || s.title || s.topic).replace(/\s+/g, ' ').slice(0, 159);
      return {
        id: s.id, name,
        text: [
          '---',
          'name: ' + name,
          'description: ' + JSON.stringify(description),
          '---',
          '',
          '# ' + (s.title || s.topic),
          '',
          s.body,
          '',
        ].join('\n'),
      };
    });
}

function memoryText(row) {
  const { content, ...meta } = row;
  return ['---', 'vivicloud: ' + JSON.stringify(meta), '---', '', content, ''].join('\n');
}

export async function workspaceJobs(add, source, targets, now, done) {
  const { data, config, root } = source;
  const workspace = targets.workspaceDir, state = targets.stateDir;
  const permanent = data.memories.filter((r) => r.valid_until == null);
  const expired = data.memories.filter((r) => r.valid_until != null && r.valid_until <= now);
  const limited = data.memories.length - permanent.length;
  // R2 stored the hash of the rendered memory under a hash of its source id.
  // The same representation lets even a partially saved R2 receipt prove a
  // version. Existing filenames can identify deleted source rows.
  const memoryVersions = new Map(data.memories.map((r) => [r.id, hash('sha256', memoryText(r))]));
  const known = new Map();
  if (workspace && done.memoryFiles) {
    const ids = new Set(memoryVersions.keys());
    const dir = await safePath(workspace, 'memory/imports/vivicloud');
    if ((await stat(dir))?.isDirectory()) {
      for (const file of await fs.readdir(dir)) {
        if (file.endsWith('.md')) ids.add(file.slice(0, -3));
      }
    }
    for (const id of ids) {
      const prior = done.memoryFiles[digest(id)];
      if (prior) known.set(id, prior);
    }
  }
  const memories = trackRecords(done, 'memories', memoryVersions, '请在新系统核对、编辑或移出检索范围。', known);
  const eligible = source.memoryPaused ? expired : [...permanent, ...expired];
  const fresh = eligible.filter((r) => memories.fresh(r.id));
  const timedInWorkspace = [];
  const pausedInWorkspace = [];
  if (workspace && source.memoryPaused) {
    for (const r of permanent) {
      const file = await safePath(workspace, 'memory/imports/vivicloud/' + component(r.id) + '.md');
      if (await stat(file)) pausedInWorkspace.push(r.id);
    }
  }
  if (workspace && (done.memories || done.memoryFiles)) {
    for (const r of data.memories.filter((row) => row.valid_until != null)) {
      const file = await safePath(workspace, 'memory/imports/vivicloud/' + component(r.id) + '.md');
      if (await stat(file)) timedInWorkspace.push(r.id);
    }
  }
  add(
    'memories', 'memory',
    `记忆 ${data.memories.length} 条，其中 ${expired.length} 条已过期，仅归档；` +
      `${limited - expired.length} 条尚未到期的限时记忆仅备份。新系统不能自动失效，本次新增导入 ${fresh.length} 条。` +
      (source.memoryPaused ? `旧版已暂停记忆，${permanent.length} 条永久记忆仅备份。需要恢复检索时，请先在旧版恢复记忆，再重新迁移。` : '') +
      (pausedInWorkspace.length ? '目标工作区已有同编号文件，请手动移出检索范围（旧编号：' + pausedInWorkspace.join('、') + '）。' : '') + memories.notes +
      timedInWorkspace.map((id) => '\n限时记忆 ' + id + ' 的旧文件仍在工作区，请手动移出检索范围。').join(''),
    [data.memories, expired.map((r) => r.id), ...(source.memoryPaused ? ['paused'] : [])], fresh.length,
    async (saveReceipt) => {
      let changed = false;
      for (const row of fresh) {
        const file = row.valid_until == null
          ? await safePath(workspace, 'memory/imports/vivicloud/' + component(row.id) + '.md')
          : await safePath(state, 'vivic-migrate/archive/expired-memories/' + component(row.id) + '.json');
        changed = (await putText(file, row.valid_until == null ? memoryText(row) : json(row))) || changed;
        memories.remember([row.id]);
        await saveReceipt();
      }
      return changed;
    },
    { baseline: eligible.map((r) => [r.id, memoryVersions.get(r.id)]),
      details: { requiresSourceBackup: Boolean(source.memoryPaused && permanent.length) } },
  );
  const learned = skills(data.recipes, data.specialties, done.skillNames);
  const skillSummary = `网站经验 ${data.recipes.length} 条、专长 ${data.specialties.length} 项，合成 ${learned.length} 个技能`;
  async function inspectSkills(write) {
    const conflicts = [], fresh = [];
    const imported = new Map(Object.entries(done.skillNames ?? {}));
    for (const s of learned) {
      if (!workspace) { fresh.push(s.id); continue; }
      try {
        const file = await safePath(workspace, 'skills/' + s.name + '/SKILL.md');
        const info = await stat(file);
        if (info) {
          if (!info.isFile() || await fs.readFile(file, 'utf8') !== s.text) {
            conflicts.push(s.id);
            continue;
          }
        } else if (imported.has(s.id)) {
          conflicts.push(s.id);
          continue;
        } else if (!write || await putText(file, s.text)) fresh.push(s.id);
        if (write) imported.set(s.id, s.name);
      } catch {
        // One occupied or inaccessible destination must not block other skills.
        conflicts.push(s.id);
      }
    }
    if (write) done.skillNames = Object.fromEntries(imported);
    return { conflicts, fresh, message: skillSummary +
      (fresh.length ? (write ? '。已写入' : '。可新增') + '（旧编号：' + fresh.join('、') + '）' : '') +
      conflicts.map((id) => '\n技能冲突（旧编号：' + id + '），目标文件已修改、移除或无法访问，请手动核对。').join('') };
  }
  const skillPlan = await inspectSkills(false);
  add('skills', 'skill', skillPlan.message, learned.map(({ name, text }) => ({ name, text })), skillPlan.fresh.length, async () => {
    const result = await inspectSkills(true);
    return { changed: result.fresh.length > 0, message: result.message,
      ...(result.conflicts.length && { status: 'conflict', reason: result.message }) };
  }, { baseline: learned.map((s) => [s.id, s.name]),
    ...(!skillPlan.fresh.length && skillPlan.conflicts.length && { status: 'conflict', reason: skillPlan.message }) });
  const threads = data.threads.filter((r) =>
    r.kind !== 'project' && r.project_id == null && !r.id.startsWith('project:'));
  const threadIds = new Set(threads.map((r) => r.id));
  const scoped = data.messages.filter((r) => r.project_id == null && threadIds.has(r.thread_id));
  const messages = scoped.filter((r) => {
    // Mirrors the legacy visible_messages view, including malformed metadata.
    try { return !Object.hasOwn(JSON.parse(r.meta)?.voice ?? {}, 'recordId'); }
    catch { return true; }
  });
  const conversationEntries = [
    ...threads.map((r) => ['对话 ' + r.id, digest(r)]),
    ...messages.map((r) => ['消息 ' + r.id, digest(r)]),
  ];
  const conversations = trackRecords(done, 'conversations', conversationEntries, '请对照旧版完整记录，手动补入对应日期的对话归档。');
  const archivedMessages = source.memoryPaused ? messages.map(withoutMemoryChanges) : messages;
  const withheld = archivedMessages.filter((row, index) => row !== messages[index]);
  const newConversationCount = conversationEntries.filter(([id]) => conversations.fresh(id)).length;
  add(
    'conversations',
    'session',
    `对话 ${threads.length} 个、消息 ${messages.length} 条，按日期归档。` +
      `项目对话（含回收站）及无法确认归属的消息仅备份：${data.threads.length - threads.length} 个对话、${data.messages.length - scoped.length} 条消息，新系统无法保留原访问范围` +
      (scoped.length > messages.length ? `。另有 ${scoped.length - messages.length} 条旧版隐藏的语音记录仅备份` : '') +
      (withheld.length ? `。旧版已暂停记忆，${withheld.length} 条消息的记忆变更或无法解析的元数据仅备份，聊天正文照常归档` : '') +
      (withheld.length && done.conversations ? '。如果先前迁入过完整消息，请手动核对旧归档中的记忆变更记录' : '') +
      `。本次新增导入 ${newConversationCount} 条。` + conversations.notes,
    [threads, messages, config.timezone],
    newConversationCount,
    (saveReceipt) => saveConversations(workspace, threads, archivedMessages, config.timezone, conversations, saveReceipt),
    { baseline: conversationEntries, ...(withheld.length && { details: { targetRevision: 'paused-memory-metadata' } }) },
  );
  for (const [name, field, label] of [
    ['meetings', 'id', '会议'],
    ['model_usage', 'request_id', '模型用量'],
  ]) {
    const rows = name === 'meetings'
      ? data.meetings.filter((r) => r.thread_id == null || threadIds.has(r.thread_id))
      : data[name];
    const entries = rows.map((r) => [r[field], digest(r)]);
    const tracking = name === 'meetings' && trackRecords(done, name, entries, '请对照旧版最终记录，手动补入工作区会议归档。');
    const fresh = tracking ? rows.filter((r) => tracking.fresh(r[field])) : rows;
    add(
      name,
      'archive',
      label + '记录 ' + rows.length + ' 条' +
        (rows.length < data[name].length ? `，另有 ${data[name].length - rows.length} 条属于未迁对话，仅备份` : '') + (tracking ? `。本次新增导入 ${fresh.length} 条。` + tracking.notes : ''),
      rows,
      fresh.length,
      async () => {
        const changed = await archiveRows(await safePath(workspace, 'vivic-archive/' + name + '.json'), fresh, field);
        if (tracking) tracking.remember(fresh.map((r) => r[field]));
        return changed;
      },
      tracking ? { baseline: entries } : {},
    );
  }
  const messageIds = new Set(messages.map((r) => r.id));
  const registered = new Set(data.attachments.map((row) => row.id));
  const eligibleAttachments = data.attachments.filter((r) =>
    r.project_id == null && messageIds.has(r.message_id) && typeof r.id === 'string' && /^[\w-]+$/.test(r.id));
  const excludedCount = data.attachments.length - eligibleAttachments.length;
  const files = new Set(source.attachments.map(({ rel }) => rel));
  const missing = data.attachments.filter((r) => !files.has(r.id));
  const attachmentRows = eligibleAttachments.filter((r) => files.has(r.id));
  const allowed = new Set(attachmentRows.flatMap(({ id }) =>
    [id, ...[id + '.thumb', id + '.txt'].filter((name) => !registered.has(name))]));
  const attachments = source.attachments.filter(({ rel }) => allowed.has(rel));
  const leftover = source.attachments.length - attachments.length;
  add(
    'attachments',
    'file',
    '附件 ' + attachmentRows.length + ' 条登记、' + attachments.length + ' 个文件' +
      (missing.length ? `，${missing.length} 条原件缺失，整包备份需补齐原件（旧编号：${missing.map((r) => r.id).join('、')}）` : '') +
      (excludedCount ? `，另有 ${excludedCount} 条项目、未迁消息或归属不明的附件仅备份` : '') +
      (leftover ? `。${leftover} 个文件没有合格登记或可确认的归属，仅备份` : ''),
    [attachments, attachmentRows, missing.map((r) => r.id)],
    attachmentRows.length,
    async () => {
      let changed = false;
      for (const { rel, hash } of attachments) {
        const file = await safePath(workspace, path.join('attachments', rel));
        if (await stat(file)) {
          if ((await fileHash(file)) !== hash) fail('工作区有同名但内容不同的附件，已保留原件。');
        } else {
          await atomicFile(file, (temp) => fs.copyFile(path.join(root, 'attachments', rel), temp));
          changed = true;
        }
      }
      return (
        (await archiveRows(
          await safePath(workspace, 'vivic-archive/attachments.json'),
          attachmentRows,
          'id',
        )) || changed
      );
    },
  );
  const rows = data.vault_entries,
    count = rows.length;
  const vaultUsed = count > 0 || source.vaultInitialized || Boolean(source.keyHash);
  add(
    'vault',
    'archive',
    vaultUsed ? '密码库 ' + count + ' 条，保留原加密内容' : '密码库：没用过，跳过',
    [source.keyHash, rows],
    count || source.keyHash,
    async () => {
      const folder = await safePath(state, 'vivic-migrate/vivic-vault');
      const key = await safePath(state, 'vivic-migrate/vivic-vault/vault.key');
      const entries = await safePath(state, 'vivic-migrate/vivic-vault/vault_entries.json');
      if ((await stat(key)) && (await fileHash(key)) !== source.keyHash)
        fail('目标密码库使用了另一把密钥，已保留原库。');
      if ((await stat(entries)) && !(await stat(key))) fail('目标密码库缺少自己的密钥，请先核对。');
      await fs.mkdir(folder, { recursive: true, mode: 0o700 });
      let changed = false;
      if (!(await stat(key))) {
        await atomicFile(key, (temp) => fs.copyFile(path.join(root, 'vault.key'), temp));
        changed = true;
      }
      if (!(await stat(entries))) changed = (await putText(entries, json(rows))) || changed;
      else changed = (await archiveRows(entries, rows, 'id')) || changed;
      for (const file of [key, entries]) {
        if (((await stat(file)).mode & 0o777) !== 0o600) {
          // A pre-existing file could be hard-linked back to the source.
          await atomicFile(file, (temp) => fs.copyFile(file, temp), true);
          changed = true;
        }
      }
      return changed;
    },
    vaultUsed && !source.keyHash
      ? { status: 'error', reason: '旧密码库缺少 vault.key，无法迁移这一项。其他资料可以继续。' }
      : {},
  );
}
