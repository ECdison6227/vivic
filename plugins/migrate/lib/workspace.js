import * as fs from 'node:fs/promises';
import { hash } from 'node:crypto';
import path from 'node:path';
import { domainToASCII } from 'node:url';
import { atomicFile, digest, fail, fileHash, json, putText, readJson, safePath, stat } from './files.js';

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

// Daily files are append-only. Stable source ids allow later imports on the
// same day without replacing edits or duplicating already archived messages.
async function saveConversations(workspace, threads, messages, zone) {
  const fmt = new Intl.DateTimeFormat('sv-SE', {
    timeZone: validZone(zone) ? zone : 'UTC',
    dateStyle: 'short',
  });
  const days = new Map(),
    names = new Map(threads.map((row) => [row.id, row.title || row.id]));
  function add(kind, row, title, body) {
    const day = fmt.format(row.created_at);
    if (!days.has(day)) days.set(day, []);
    const marker = '<!-- vivicloud-' + digest([kind, row.id]) + ' -->';
    const { content, summary, ...metadata } = row;
    days.get(day).push({
      marker,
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
    if (!extra.length) continue;
    await atomicFile(
      file,
      (temp) => fs.writeFile(temp, old + '\n' + extra.map((e) => e.text).join('\n'), { mode: 0o600 }),
      !!exists,
    );
    changed = true;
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

function skills(recipes, specialties) {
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
  const used = new Set();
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
      let name = 'vivic-learned-' + slug;
      if (used.has(name)) name = name.slice(0, 49) + '-' + digest(s.id).slice(0, 12);
      used.add(name);
      const description = (s.description || s.title || s.topic).replace(/\s+/g, ' ').slice(0, 159);
      return {
        name,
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

// Older receipts only attest to the whole memory batch. Recover individual
// hashes from its sealed backup only when that batch digest also matches.
export function restoreMemoryReceipt(done, rows, now) {
  const expired = rows.filter((r) => r.valid_until != null && r.valid_until <= now);
  if (digest([rows, expired.map((r) => r.id)]) !== done.memories) return;
  done.memoryFiles = Object.fromEntries(rows.filter((r) => r.valid_until == null)
    .map((r) => [digest(r.id), hash('sha256', memoryText(r))]));
}

export async function workspaceJobs(add, source, targets, now, done) {
  const { data, config, root, attachmentDirs } = source;
  const workspace = targets.workspaceDir,
    state = targets.stateDir;
  const permanent = data.memories.filter((row) => row.valid_until == null);
  const expired = data.memories.filter((row) => row.valid_until != null && row.valid_until <= now);
  const limited = data.memories.length - permanent.length;
  const memoryPath = (row) => safePath(workspace, 'memory/imports/vivicloud/' + component(row.id) + '.md');
  let memoryWrites = permanent.length + expired.length;
  const editedTimed = [];
  let needsRemoval = false;
  if (workspace && (!memoryWrites || done.memories || done.memoryFiles)) {
    for (const row of data.memories.filter((r) => r.valid_until != null)) {
      // Old releases could leave timed memories in the searchable directory.
      const previous = done.memoryFiles?.[digest(row.id)];
      const file = await memoryPath(row);
      if (!(await stat(file))) continue;
      memoryWrites++;
      needsRemoval = true;
      if (await fileHash(file) !== (previous ?? hash('sha256', memoryText(row)))) editedTimed.push(row.id);
    }
  }
  add(
    'memories',
    'memory',
    `记忆 ${data.memories.length} 条，其中 ${expired.length} 条已过期，仅归档；` +
      `${limited - expired.length} 条尚未到期的限时记忆仅备份。新系统不能自动失效，只有 ${permanent.length} 条永久记忆进入检索` +
      (limited && done.memories && !done.memoryFiles ? '。旧回执与可用备份无法核对，工作区中来源不明的文件须手动核对' : '') +
      (editedTimed.length ? `。工作区内 ${editedTimed.length} 条限时记忆有用户编辑，须手动移出检索（旧编号：${editedTimed.join('、')}）` : ''),
    [data.memories, expired.map((row) => row.id)],
    memoryWrites,
    async (saveReceipt) => {
      let changed = false;
      const edited = [];
      done.memoryFiles ??= {};
      for (const row of data.memories) {
        const file = await memoryPath(row);
        const text = memoryText(row);
        const next = hash('sha256', text);
        const key = digest(row.id);
        const previous = done.memoryFiles?.[key];
        const actual = (await stat(file)) && await fileHash(file);
        const matches = row.valid_until != null && previous ? actual === previous : actual === next || actual === previous;
        if (actual && !matches) {
          edited.push(row.id);
        } else if (row.valid_until == null) {
          if (actual !== next) {
            await atomicFile(file, (tmp) => fs.writeFile(tmp, text, { mode: 0o600 }), Boolean(actual));
            changed = true;
          }
          if (previous !== next) {
            done.memoryFiles[key] = next;
            await saveReceipt();
          }
        } else {
          if (actual) {
            await fs.unlink(file);
            changed = true;
          }
          if (previous) {
            delete done.memoryFiles[key];
            await saveReceipt();
          }
        }
        if (row.valid_until != null && row.valid_until <= now) {
          const target = await safePath(state, 'vivic-migrate/archive/expired-memories/' + component(row.id) + '.json');
          changed = (await putText(target, json(row))) || changed;
        }
      }
      if (edited.length) fail('记忆文件与上次写入不同，已保留用户编辑，请手动核对（旧编号：' + edited.join('、') + '）。');
      return changed;
    },
    { details: { needsRemoval } },
  );
  const learned = skills(data.recipes, data.specialties);
  add(
    'skills',
    'skill',
    '网站经验 ' +
      data.recipes.length +
      ' 条、专长 ' +
      data.specialties.length +
      ' 项，合成 ' +
      learned.length +
      ' 个技能',
    learned,
    learned.length,
    async () => {
      let changed = false;
      for (const s of learned)
        changed =
          (await putText(await safePath(workspace, 'skills/' + s.name + '/SKILL.md'), s.text)) || changed;
      return changed;
    },
  );
  const threads = data.threads.filter((r) =>
    r.kind !== 'project' && r.project_id == null && !r.id.startsWith('project:'));
  const threadIds = new Set(threads.map((r) => r.id));
  const scoped = data.messages.filter((r) => r.project_id == null && threadIds.has(r.thread_id));
  const messages = scoped.filter((r) => {
    // Mirrors the legacy visible_messages view, including malformed metadata.
    try { return !Object.hasOwn(JSON.parse(r.meta)?.voice ?? {}, 'recordId'); }
    catch { return true; }
  });
  add(
    'conversations',
    'session',
    `对话 ${threads.length} 个、消息 ${messages.length} 条，按日期归档。` +
      `项目对话（含回收站）及无法确认归属的消息仅备份：${data.threads.length - threads.length} 个对话、${data.messages.length - scoped.length} 条消息，新系统无法保留原访问范围` +
      (scoped.length > messages.length ? `。另有 ${scoped.length - messages.length} 条旧版隐藏的语音记录仅备份` : ''),
    [threads, messages, config.timezone],
    threads.length + messages.length,
    () => saveConversations(workspace, threads, messages, config.timezone),
  );
  for (const [name, field, label] of [
    ['meetings', 'id', '会议'],
    ['model_usage', 'request_id', '模型用量'],
  ]) {
    const rows = name === 'meetings'
      ? data.meetings.filter((r) => r.thread_id == null || threadIds.has(r.thread_id))
      : data[name];
    add(
      name,
      'archive',
      label + '记录 ' + rows.length + ' 条' +
        (rows.length < data[name].length ? `，另有 ${data[name].length - rows.length} 条属于未迁对话，仅备份` : ''),
      rows,
      rows.length,
      async () =>
        archiveRows(await safePath(workspace, 'vivic-archive/' + name + '.json'), rows, field),
    );
  }
  const messageIds = new Set(messages.map((r) => r.id));
  const excludedAttachments = new Set(data.attachments.filter((r) =>
    r.project_id != null || (r.message_id != null && !messageIds.has(r.message_id))).map((r) => r.id));
  const files = new Set(source.attachments.map(({ rel }) => rel));
  const eligible = data.attachments.filter((r) => !excludedAttachments.has(r.id));
  const missing = eligible.filter((r) => !files.has(r.id));
  const attachmentRows = eligible.filter((r) => files.has(r.id));
  const excludedFiles = new Set([...excludedAttachments, ...missing.map((r) => r.id)]
    .flatMap((id) => [id, id + '.thumb', id + '.txt']));
  const attachments = source.attachments.filter(({ rel }) => !excludedFiles.has(rel));
  const directories = missing.length && !attachments.length && !attachmentRows.length ? [] : attachmentDirs;
  add(
    'attachments',
    'file',
    '附件 ' + attachmentRows.length + ' 条登记、' + attachments.length + ' 个文件' +
      (missing.length ? `，${missing.length} 条原件缺失，登记及衍生文件仅备份（旧编号：${missing.map((r) => r.id).join('、')}）` : '') +
      (excludedAttachments.size ? `，另有 ${excludedAttachments.size} 条项目或未迁消息的附件仅备份` : ''),
    [attachments, directories, attachmentRows, missing.map((r) => r.id)],
    directories.length + attachments.length + attachmentRows.length,
    async () => {
      let changed = false;
      for (const rel of directories) {
        const dir = await safePath(workspace, path.join('attachments', rel));
        if (!(await stat(dir))) {
          await fs.mkdir(dir, { recursive: true, mode: 0o700 });
          changed = true;
        }
      }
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
