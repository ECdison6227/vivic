import * as fs from 'node:fs/promises';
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

export function workspaceJobs(add, source, targets, now) {
  const { data, config, root, attachments, attachmentDirs } = source;
  const workspace = targets.workspaceDir,
    state = targets.stateDir;
  const active = [],
    expired = [];
  for (const row of data.memories)
    (row.valid_until != null && row.valid_until <= now ? expired : active).push(row);
  add(
    'memories',
    'memory',
    '记忆 ' + data.memories.length + ' 条，其中 ' + expired.length + ' 条已过期，仅归档',
    [active, expired],
    data.memories.length,
    async () => {
      let changed = false;
      for (const row of [...active, ...expired]) {
        const { content, ...meta } = row;
        const file = await safePath(workspace, 'memory/imports/vivicloud/' + component(row.id) + '.md');
        const text = ['---', 'vivicloud: ' + JSON.stringify(meta), '---', '', content, ''].join('\n');
        if (row.valid_until == null || row.valid_until > Date.now())
          changed = (await putText(file, text)) || changed;
        else {
          const target = await safePath(
            state,
            'vivic-migrate/archive/expired-memories/' + component(row.id) + '.json',
          );
          changed = (await putText(target, json(row))) || changed;
          if (await stat(file)) {
            if ((await fs.readFile(file, 'utf8')) !== text)
              fail('已过期的记忆在新工作区被编辑过，请手动核对。');
            await fs.unlink(file);
            changed = true;
          }
        }
      }
      return changed;
    },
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
  add(
    'conversations',
    'session',
    '对话 ' + data.threads.length + ' 个、消息 ' + data.messages.length + ' 条，按日期归档',
    [data.threads, data.messages, config.timezone],
    data.threads.length + data.messages.length,
    () => saveConversations(workspace, data.threads, data.messages, config.timezone),
  );
  for (const [name, field, label] of [
    ['meetings', 'id', '会议'],
    ['model_usage', 'request_id', '模型用量'],
  ]) {
    add(
      name,
      'archive',
      label + '记录 ' + data[name].length + ' 条',
      data[name],
      data[name].length,
      async () =>
        archiveRows(await safePath(workspace, 'vivic-archive/' + name + '.json'), data[name], field),
    );
  }
  add(
    'attachments',
    'file',
    '附件 ' + data.attachments.length + ' 条登记、' + attachments.length + ' 个文件',
    [attachments, attachmentDirs, data.attachments],
    attachmentDirs.length + attachments.length + data.attachments.length,
    async () => {
      let changed = false;
      for (const rel of attachmentDirs) {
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
          data.attachments,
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
