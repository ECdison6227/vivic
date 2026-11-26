import assert from 'node:assert/strict';
import { spawn, spawnSync, fork } from 'node:child_process';
import { once } from 'node:events';
import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fixture, ignored } from '../test-data/fixture.mjs';
import { buildProvider, sourcePlan } from '../lib/provider.js';
import { digest, fileHash, walk } from '../lib/files.js';
import { inventory } from '../lib/source.js';
import { spaceJob } from '../lib/space.js';
import { openCards } from '../../space/lib/cards.js';
import { localStores } from '../../space/lib/storage.js';

const plugin = path.resolve(import.meta.dirname, '..');
async function setup(t) {
  const root = await fs.mkdtemp(path.join(plugin, '.test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const ctx = { config: {}, stateDir: root + '/state', source: root + '/source' };
  const targets = {
    stateDir: ctx.stateDir,
    workspaceDir: root + '/workspace',
    agentDir: ctx.stateDir + '/agents/main/agent',
  };
  return { root, ctx, targets, provider: buildProvider(() => targets) };
}
async function tree(root) {
  const rows = [];
  for (const { rel, info } of await walk(root))
    rows.push([rel, info.mode, info.mtimeMs, info.isFile() && (await fileHash(path.join(root, rel)))]);
  return rows;
}

test('在线旧库的预览和整包备份保留日志中的提交，源文件逐字节不变', async (t) => {
  const { ctx, provider, root } = await setup(t);
  const writer = fork(path.join(plugin, 'test-data/fixture.mjs'), [ctx.source], {
    execArgv: [],
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  t.after(async () => {
    if (writer.connected) {
      const closed = once(writer, 'exit');
      writer.disconnect();
      await closed;
    }
  });
  await once(writer, 'message');
  const before = await tree(ctx.source);
  assert(before.some(([rel]) => rel === 'vivicloud.db-wal'));
  assert.equal((await provider.detect(ctx)).found, true);
  const plan = await provider.plan(ctx);
  const report = await provider.apply({ ...ctx, dryRun: true }, plan);
  assert.deepEqual(report, plan);
  const cli = spawnSync(
    process.execPath,
    [path.resolve(plugin, '../../scripts/plan-snapshot.mjs'), ctx.source],
    { encoding: 'utf8' },
  );
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /记忆 3 条，其中 1 条已过期/);
  assert.match(cli.stdout, /需要重新扫码配对手机/);
  assert.doesNotMatch(cli.stdout, /synthetic-only|合成用户|聊天内容/);
  assert.deepEqual(await fs.readdir(root), ['source']);
  assert.deepEqual(await tree(ctx.source), before);

  // CLI --item can omit the backup item but must still get the source snapshot.
  const result = await provider.apply(ctx, { ...plan, items: plan.items.filter((i) => i.id === 'memories') });
  assert.equal(result.summary.errors, 0);
  const backup = result.metadata.sourceBackup;
  const db = new DatabaseSync(path.join(backup, 'vivicloud.db'), { readOnly: true });
  try {
    assert.equal(db.prepare('SELECT count(*) AS n FROM memories').get().n, 3);
  } finally {
    db.close();
  }
  assert.deepEqual((await fs.readdir(backup)).sort(), [
    'attachments',
    'config.json',
    'extra-file',
    'vault.key',
    'vivicloud.db',
  ]);
  assert.equal(await fileHash(backup + '/attachments/att'), await fileHash(ctx.source + '/attachments/att'));
  assert.deepEqual(await tree(ctx.source), before);
});

for (const [name, marker, keepKey, status] of [
  ['无标记也无密钥时跳过', undefined, false, 'skipped'],
  ['标记为假且无密钥时跳过', false, false, 'skipped'],
  ['已初始化却缺密钥时报错', true, false, 'error'],
  ['仍有密钥时保留密钥', true, true, 'planned'],
]) {
  test('没有密码条目的密码库：' + name, async (t) => {
    const { ctx, provider } = await setup(t);
    const db = await fixture(ctx.source);
    try {
      db.exec('DELETE FROM vault_entries');
      if (marker !== undefined) {
        db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(
          'vault.key.initialized.v1',
          JSON.stringify(marker),
        );
      }
    } finally {
      db.close();
    }
    if (!keepKey) await fs.unlink(ctx.source + '/vault.key');
    const plan = await provider.plan(ctx);
    const vault = plan.items.find((item) => item.id === 'vault');
    assert.equal(vault.status, status);
    assert.equal(plan.summary.errors, status === 'error' ? 1 : 0);
    if (status === 'skipped') assert.equal(vault.message, '密码库：没用过，跳过');
    if (status === 'error') assert.match(vault.reason, /缺少 vault\.key/);
  });
}

test('密码库缺钥只中止这一项，补回密钥后可重跑', async (t) => {
  const { ctx, provider, targets } = await setup(t);
  (await fixture(ctx.source)).close();
  const key = await fs.readFile(ctx.source + '/vault.key');
  await fs.unlink(ctx.source + '/vault.key');
  const plan = await provider.plan(ctx);
  assert.equal(plan.items.find((i) => i.id === 'vault').status, 'error');
  const selected = {
    ...plan,
    items: plan.items.filter((i) => ['vault', 'attachments', 'memories', 'manual-records'].includes(i.id)),
  };
  const result = await provider.apply(ctx, selected);
  assert.equal(result.summary.errors, 1);
  assert.equal(result.summary.migrated, 2);
  assert.match(result.items.find((i) => i.id === 'vault').reason, /缺少 vault.key/);
  await assert.rejects(fs.stat(ctx.stateDir + '/vivic-migrate/vivic-vault'), { code: 'ENOENT' });
  assert.deepEqual(await fs.readFile(targets.workspaceDir + '/attachments/att'), Buffer.from([0, 2, 255]));
  await fs.writeFile(ctx.source + '/vault.key', key);
  const retry = await provider.plan(ctx);
  assert.equal(retry.items.find((i) => i.id === 'memories').status, 'skipped');
  const recovered = await provider.apply(ctx, {
    ...retry,
    items: retry.items.filter((i) => i.id === 'vault'),
  });
  assert.equal(recovered.summary.migrated, 1);
  for (const file of ['vault.key', 'vault_entries.json']) {
    assert.equal((await fs.stat(ctx.stateDir + '/vivic-migrate/vivic-vault/' + file)).mode & 0o777, 0o600);
  }
});

test('确认后变更的资料不写入，目标不能指回旧目录', async (t) => {
  const { ctx, provider, targets } = await setup(t);
  (await fixture(ctx.source)).close();
  const plan = await provider.plan(ctx);
  const db = new DatabaseSync(ctx.source + '/vivicloud.db');
  db.exec("UPDATE memories SET content='确认后新增的资料' WHERE id='permanent'");
  db.close();
  const result = await provider.apply(ctx, { ...plan, items: plan.items.filter((i) => i.id === 'memories') });
  assert.equal(result.summary.errors, 1);
  await assert.rejects(fs.stat(targets.workspaceDir), { code: 'ENOENT' });
  await fs.mkdir(targets.workspaceDir);
  await fs.symlink(ctx.source, targets.workspaceDir + '/memory');
  const next = await provider.plan(ctx);
  const blocked = await provider.apply(ctx, {
    ...next,
    items: next.items.filter((i) => i.id === 'memories'),
  });
  assert.equal(blocked.summary.errors, 1);
  await assert.rejects(fs.stat(ctx.source + '/imports'), { code: 'ENOENT' });
});

test('没有旧时区的重复提醒列入未迁移，一次性任务按绝对时间保留', async (t) => {
  const { ctx, provider } = await setup(t);
  (await fixture(ctx.source)).close();
  await fs.writeFile(ctx.source + '/config.json', '{}');
  const plan = await provider.plan(ctx);
  assert.match(plan.items.find((i) => i.id === 'schedules-remind').message, /1 个缺少有效的旧时区/);
  assert.equal(plan.items.find((i) => i.id === 'schedules-task').status, 'planned');
});

async function runHost(t, scenario = 'full') {
  const { root, ctx, targets } = await setup(t);
  (await fixture(ctx.source)).close();
  await fs.mkdir(ctx.stateDir);
  await fs.mkdir(root + '/tmp');
  await fs.writeFile(
    ctx.stateDir + '/openclaw.json',
    JSON.stringify(scenario === 'full' ? {
      agents: { defaults: { workspace: targets.workspaceDir, model: 'existing/chat', utilityModel: 'existing/utility' } },
      models: { providers: { existing: { baseUrl: 'https://target.invalid/v1', api: 'openai-completions',
        models: [{ id: 'chat', name: 'chat', cost: { input: 5, output: 8, cacheRead: 2, cacheWrite: 3 } }] } } },
    } : { agents: { defaults: { workspace: targets.workspaceDir } } }),
  );
  const run = spawnSync(process.execPath, [path.join(plugin, 'test-data/host.mjs'), root, scenario], {
    env: {
      ...process.env,
      OPENCLAW_HOME: root + '/home',
      OPENCLAW_STATE_DIR: ctx.stateDir,
      OPENCLAW_CONFIG_PATH: ctx.stateDir + '/openclaw.json',
      TMPDIR: root + '/tmp',
      NODE_DISABLE_COMPILE_CACHE: '1',
    },
    encoding: 'utf8',
    timeout: 90000,
  });
  assert.equal(run.status, 0, [run.error, run.stdout, run.stderr].join('\n'));
  return { root, ctx, targets };
}

test('从注册入口迁入时区、定时任务和大屏资料，保留目标模型、价格和凭据', async (t) => {
  const { ctx, targets } = await runHost(t);
  const files = (await walk(targets.workspaceDir)).map((row) => row.rel);
  assert(files.includes('skills/vivic-learned-example-org/SKILL.md'));
  assert.equal(files.filter((p) => p.endsWith('SKILL.md')).length, 2);
  const skill = await fs.readFile(
    targets.workspaceDir + '/skills/vivic-learned-example-org/SKILL.md',
    'utf8',
  );
  assert.match(skill, /name: vivic-learned-example-org/);
  assert.match(skill, /原来的步骤/);
  assert.match(skill, /第一步/);
  const raw = new DatabaseSync(ctx.source + '/vivicloud.db', { readOnly: true });
  const readTable = (name) =>
    JSON.parse(JSON.stringify(raw.prepare('SELECT * FROM ' + name + ' ORDER BY 1').all()));
  try {
    assert(files.includes('memory/imports/vivicloud/permanent.md'));
    assert(!files.includes('memory/imports/vivicloud/future.md'));
    assert(!files.includes('memory/imports/vivicloud/past.md'));
    assert.equal(
      JSON.parse(await fs.readFile(ctx.stateDir + '/vivic-migrate/archive/expired-memories/past.json'))
        .content,
      '过期资料',
    );
    const archive = files.filter((p) => /^memory\/vivic-archive\/\d{4}-\d{2}-\d{2}\.md$/.test(p));
    assert.equal(archive.length, 2);
    const text = (
      await Promise.all(archive.map((p) => fs.readFile(targets.workspaceDir + '/' + p, 'utf8')))
    ).join('\n');
    for (const entry of ['回复内容', '聊天内容', '没有消息', '已聊的事情'])
      assert.equal(text.split(entry).length, 2);
    for (const table of ['meetings', 'model_usage', 'attachments'])
      assert.deepEqual(
        JSON.parse(await fs.readFile(targets.workspaceDir + '/vivic-archive/' + table + '.json')),
        readTable(table),
      );
    assert.deepEqual(
      JSON.parse(await fs.readFile(ctx.stateDir + '/vivic-migrate/vivic-vault/vault_entries.json')),
      readTable('vault_entries'),
    );
    assert.equal(
      await fileHash(ctx.stateDir + '/vivic-migrate/vivic-vault/vault.key'),
      await fileHash(ctx.source + '/vault.key'),
    );
    for (const table of ignored) assert.equal(readTable(table).length, 1);
  } finally {
    raw.close();
  }
});

test('整包备份失败时，所有迁入项目都保持未写入', async (t) => {
  const { ctx, provider, targets } = await setup(t);
  (await fixture(ctx.source)).close();
  const plan = await provider.plan(ctx);
  await fs.mkdir(ctx.stateDir);
  await fs.writeFile(ctx.stateDir + '/backups', '原有文件');
  await assert.rejects(provider.apply(ctx, plan), /完整备份失败/);
  assert.equal(await fs.readFile(ctx.stateDir + '/backups', 'utf8'), '原有文件');
  assert.deepEqual(await fs.readdir(ctx.stateDir), ['backups']);
  await assert.rejects(fs.stat(targets.workspaceDir), { code: 'ENOENT' });
});

test('模型设置只列服务名和型号，包含密钥或确认覆盖也只迁时区', async (t) => {
  const { ctx, provider } = await setup(t);
  (await fixture(ctx.source)).close();
  const file = ctx.source + '/config.json';
  const old = JSON.parse(await fs.readFile(file));
  old.models.chat.baseUrl = 'https://user:private-auth@host.example:9000/path-secret?key=query-secret#fragment-secret';
  old.pricing = { 'test-chat': { input: 789123 } };
  await fs.writeFile(file, JSON.stringify(old));
  ctx.config = { agents: { defaults: { model: 'other/chat', utilityModel: 'other/utility', userTimezone: 'UTC' } } };
  for (const flags of [{}, { includeSecrets: true, overwrite: true }]) {
    const plan = await provider.plan({ ...ctx, ...flags });
    const notice = plan.items.find((i) => i.id === 'manual-models');
    assert.equal(notice.message, '模型设置不搬，请在安装向导里重新选择模型；旧版的服务地址和型号如下：host.example:9000（test-chat）、Codex CLI（gpt-6-astra）');
    assert.equal(notice.status, 'skipped');
    assert.deepEqual(plan.items.filter((i) => ['secret', 'config'].includes(i.kind)).map((i) => i.id), ['config-timezone']);
    assert.equal(plan.items.find((i) => i.id === 'config-timezone').status, flags.overwrite ? 'planned' : 'conflict');
    assert.doesNotMatch(JSON.stringify(plan), /synthetic-only|private-auth|path-secret|query-secret|fragment-secret|789123/);
  }
});

test('旧待办卡和含清单面板转为 Space 新结构后读回一致，搬两次不重复', async (t) => {
  const { root, ctx } = await setup(t);
  const db = await fixture(ctx.source);
  const now = Date.now();
  try {
    db.prepare(
      'INSERT INTO cards VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    ).run(
      'c_todo_flat',
      'doc',
      '扁平待办',
      '[]',
      null,
      'TodoCard',
      JSON.stringify({ items: ['纯文字待办', { title: '已完成项', completed: 1, note: '旧字段' }] }),
      0,
      1,
      'active',
      'old',
      'todo-flat',
      now - 1000,
      now,
      null,
    );
    db.prepare(
      'INSERT INTO cards VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    ).run(
      'c_todo_md',
      'doc',
      'Markdown待办',
      JSON.stringify([{ type: 'text', text: '- [ ] 准备材料\n- [x] 发回执' }]),
      null,
      'TodoCard',
      null,
      0,
      1,
      'active',
      'old',
      'todo-md',
      now - 1000,
      now,
      null,
    );
  } finally {
    db.close();
  }

  const collectRows = async () => {
    let rows;
    await spaceJob(
      (id, _kind, _msg, data) => {
        if (id === 'cards') rows = data;
      },
      await inventory(ctx.source),
      ctx,
      now,
    );
    return rows;
  };

  const firstRows = await collectRows();
  const secondRows = await collectRows();
  assert.deepEqual(secondRows, firstRows);

  const stores = await localStores(path.join(root, 'space-store'));
  t.after(() => stores.close());

  const writeInto = async (rows) => {
    const warnings = [];
    const view = await openCards(stores.cards, () => {}, Date.now, undefined, {
      ...console,
      warn: (msg) => warnings.push(msg),
    });
    assert.deepEqual(warnings, []);
    let version = view.feed().version,
      written = 0;
    for (const row of rows) {
      if (view.get(row.id)) continue;
      assert.equal(stores.cards.registerIfAbsent(row.id, { ...row, version: ++version }), true);
      written++;
    }
    return written;
  };

  assert.equal(await writeInto(firstRows), firstRows.length);
  assert.equal(await writeInto(secondRows), 0);

  const warnings = [];
  const space = await openCards(stores.cards, () => {}, Date.now, undefined, {
    ...console,
    warn: (msg) => warnings.push(msg),
  });
  assert.deepEqual(warnings, []);
  assert.equal(space.feed().cards.length, firstRows.length);
  assert.equal(space.feed().version, firstRows.length);

  // Rich old TodoCard: single source of truth, extra text block kept, unmapped fields recorded.
  const rich = space.get('c_todo');
  assert.deepEqual(
    rich.blocks[0].items.map(({ id, done }) => [id, done]),
    [
      ['todo_1', false],
      ['todo_2', true],
    ],
  );
  assert.equal(rich.blocks[1].text, '周五前汇总');
  assert.equal(rich.data.record.displayProps.blocks, undefined);
  assert(stores.cards.lookup(rich.id).vivicloud.unmapped.some((u) => u.field === 'data.record.displayProps.blocks'));
  assert(stores.cards.lookup(rich.id).vivicloud.unmapped.some((u) => u.field === 'blocks[0].title'));
  assert.deepEqual(stores.cards.lookup('c_todo').blocks, [{ type: 'text', text: '周五前汇总' }]);

  // Legacy blocks-only TodoCard.
  const blocksOnly = space.get('c_todo_blocks');
  assert.deepEqual(
    blocksOnly.blocks[0].items.map(({ title, done }) => [title, done]),
    [
      ['买牛奶', false],
      ['交水电费', true],
    ],
  );
  assert.deepEqual(stores.cards.lookup('c_todo_blocks').blocks, []);

  // Flat data.items TodoCard.
  const flat = space.get('c_todo_flat');
  assert.deepEqual(
    flat.data.record.displayProps.items.map(({ text, done, note }) => ({
      text,
      done,
      ...(note && { note }),
    })),
    [
      { text: '纯文字待办', done: false },
      { text: '已完成项', done: true, note: '旧字段' },
    ],
  );
  assert.deepEqual(
    flat.blocks[0].items.map(({ title, done }) => [title, done]),
    [
      ['纯文字待办', false],
      ['已完成项', true],
    ],
  );

  // Markdown task-list TodoCard parsed via Space's todo-markdown.js.
  const md = space.get('c_todo_md');
  assert.deepEqual(
    md.data.record.displayProps.items.map(({ text, done }) => [text, done]),
    [
      ['准备材料', false],
      ['发回执', true],
    ],
  );
  assert.deepEqual(
    md.blocks[0].items.map(({ title, done }) => [title, done]),
    [
      ['准备材料', false],
      ['发回执', true],
    ],
  );
  assert.deepEqual(stores.cards.lookup('c_todo_md').blocks, []);

  // Panel with checklist items gets valid deterministic IDs and matching checked states.
  const checklist = space.get('panel:checklist');
  assert.deepEqual(
    checklist.blocks[0].items.map(({ title, done }) => [title, done]),
    [
      ['晨跑', true],
      ['背单词', false],
    ],
  );
  assert(checklist.blocks[0].items.every((item) => /^[A-Za-z0-9_-]{1,64}$/.test(item.id)));
});

async function convertedCards(ctx) {
  let cards;
  await spaceJob((_id, _kind, message, rows) => { cards = { message, rows }; }, await inventory(ctx.source), ctx, Date.now());
  return cards;
}

function selected(plan, ...ids) {
  return { ...plan, items: plan.items.filter((item) => ids.includes(item.id)) };
}

test('项目卡片、置顶面板和任务结果卡仅备份', async (t) => {
  const { ctx, provider } = await setup(t);
  const db = await fixture(ctx.source);
  try {
    db.exec(`
      INSERT INTO projects VALUES ('active', 0, NULL), ('trash', 0, 1);
      ALTER TABLE cards ADD COLUMN project_id TEXT;
      ALTER TABLE panels ADD COLUMN project_id TEXT;
      ALTER TABLE tasks ADD COLUMN project_id TEXT;
      UPDATE cards SET project_id='active' WHERE id='c_todo';
      UPDATE panels SET project_id='trash' WHERE id='z';
      UPDATE tasks SET project_id='project';
    `);
  } finally { db.close(); }
  const { rows, message } = await convertedCards(ctx);
  assert.deepEqual(rows.map((r) => r.id).sort(), ['c_1', 'c_todo_blocks', 'panel:a', 'panel:checklist']);
  assert.match(message, /3 张项目卡片.*对应设置仅备份/);
  assert.match((await provider.plan(ctx)).items.find((i) => i.id === 'cards').message, /大屏无法保留项目访问范围/);
});

test('项目对话和回收站消息仅备份，关联附件和会议不进入工作区', async (t) => {
  const { ctx, targets, provider } = await setup(t);
  const db = await fixture(ctx.source);
  try {
    db.exec(`
      ALTER TABLE threads ADD COLUMN kind TEXT;
      INSERT INTO projects VALUES ('live', 0, NULL), ('trash', 0, 1);
      INSERT INTO threads VALUES ('project:live', '', '项目私有摘要', 1, 'project'),
        ('project:trash', '', '回收站摘要', 1, NULL), ('alternate', '', '项目摘要', 1, 'project');
      INSERT INTO messages VALUES ('hidden', 'project:trash', 'user', '回收站正文', '{}', 1),
        ('hidden2','alternate','assistant','其他项目正文','{}',1),
        ('orphan','project:missing','user','未知项目正文','{}',1),
        ('voice','main','assistant','旧版隐藏正文','{"voice":{"recordId":"hidden"}}',1);
      ALTER TABLE meetings ADD COLUMN thread_id TEXT;
      INSERT INTO meetings VALUES ('private', '项目会议原文', 'project:trash');
      INSERT INTO attachments VALUES ('private', '私有附件', 'hidden');
    `);
  } finally { db.close(); }
  for (const suffix of ['', '.thumb', '.txt']) await fs.writeFile(ctx.source + '/attachments/private' + suffix, '项目文件');
  const plan = await provider.plan(ctx);
  assert.match(plan.items.find((i) => i.id === 'conversations').message, /仅备份：3 个对话、3 条消息/);
  assert.match(plan.items.find((i) => i.id === 'conversations').message, /1 条旧版隐藏的语音记录仅备份/);
  const result = await provider.apply(ctx, selected(plan, 'conversations', 'meetings', 'attachments'));
  assert.equal(result.summary.errors, 0);
  for (const { rel, info } of await walk(targets.workspaceDir)) {
    if (!info.isFile()) continue;
    assert(!rel.includes('private'));
    assert.doesNotMatch(await fs.readFile(path.join(targets.workspaceDir, rel), 'utf8'), /私有|项目正文|项目摘要|回收站|项目会议原文|旧版隐藏正文/);
  }
  const backup = new DatabaseSync(result.metadata.sourceBackup + '/vivicloud.db', { readOnly: true });
  try { assert.equal(backup.prepare("SELECT content FROM messages WHERE id='hidden'").get().content, '回收站正文'); }
  finally { backup.close(); }
});

test('项目提醒和项目定时任务不会进入调度器', async (t) => {
  await runHost(t, 'project-schedules');
});

test('没有明确收件人的定时任务关闭自动投递', async (t) => {
  await runHost(t, 'delivery');
});

test('待办勾选项与说明分开显示，无法转换的原文记入卡片', async (t) => {
  const { ctx } = await setup(t);
  const db = await fixture(ctx.source);
  const original = '操作前先核对[说明](https://example.invalid/manual)\n\n- [x] 签字\n\n签字后归档。';
  const longNote = '完整操作说明'.repeat(80);
  try {
    db.prepare("UPDATE cards SET data=NULL, blocks=? WHERE id='c_todo'").run(JSON.stringify([
      { type: 'text', text: original }, { type: 'text', text: '第二组\n\n- [ ] 寄回' }, { type: 'text', text: longNote },
    ]));
    db.prepare("UPDATE cards SET data=?, blocks='[]' WHERE id='c_todo_blocks'").run(JSON.stringify({ markdown: original }));
  } finally { db.close(); }
  const { rows } = await convertedCards(ctx);
  for (const id of ['c_todo', 'c_todo_blocks']) {
    const card = rows.find((r) => r.id === id);
    assert.deepEqual(card.data.record.displayProps.items.map((i) => [i.text, i.done]),
      id === 'c_todo' ? [['签字', true], ['寄回', false]] : [['签字', true]]);
    assert.match(card.blocks[0].text, /操作前先核对说明[\s\S]*签字后归档。/);
    assert(!card.blocks[0].text.includes('[x]'));
    assert(card.vivicloud.unmapped.some((u) => u.value === original));
    if (id === 'c_todo') assert(card.vivicloud.unmapped.some((u) => u.value === longNote));
  }
});

test('限时记忆按原失效时间备份，到期前后都不进入检索', async (t) => {
  const { ctx, targets, provider } = await setup(t);
  const db = await fixture(ctx.source);
  const until = db.prepare("SELECT valid_until FROM memories WHERE id='future'").get().valid_until;
  db.close();
  const plan = await provider.plan(ctx);
  assert.match(plan.items.find((i) => i.id === 'memories').message, /1 条尚未到期的限时记忆仅备份/);
  const result = await provider.apply(ctx, selected(plan, 'memories'));
  assert.equal(result.summary.errors, 0);
  const snapshot = new DatabaseSync(result.metadata.sourceBackup + '/vivicloud.db', { readOnly: true });
  try { assert.equal(snapshot.prepare("SELECT valid_until FROM memories WHERE id='future'").get().valid_until, until); }
  finally { snapshot.close(); }
  const { listMemoryFiles } = await import('openclaw/plugin-sdk/memory-core-host-runtime-files');
  for (const now of [until - 1, until + 1]) {
    t.mock.timers.enable({ apis: ['Date'], now });
    try {
      const indexed = await listMemoryFiles(targets.workspaceDir);
      assert(indexed.some((file) => file.endsWith('/permanent.md')));
      assert(!indexed.some((file) => file.endsWith('/future.md') || file.endsWith('/past.md')));
    } finally { t.mock.timers.reset(); }
  }
  const onlyTimed = new DatabaseSync(ctx.source + '/vivicloud.db');
  let legacyText;
  try {
    onlyTimed.exec("DELETE FROM memories WHERE id != 'future'");
    const { content, ...meta } = onlyTimed.prepare('SELECT * FROM memories').get();
    legacyText = ['---', 'vivicloud: ' + JSON.stringify(meta), '---', '', content, ''].join('\n');
  } finally { onlyTimed.close(); }
  assert.equal(selected(await provider.plan(ctx), 'memories').items[0].status, 'skipped');
  const oldFile = targets.workspaceDir + '/memory/imports/vivicloud/future.md';
  await fs.writeFile(oldFile, legacyText);
  const cleanup = selected(await provider.plan(ctx), 'memories');
  assert.equal(cleanup.items[0].status, 'skipped');
  assert.match(cleanup.items[0].message, /future.*手动移出检索/);
  assert.equal((await provider.apply(ctx, cleanup)).summary.errors, 0);
  assert.equal(await fs.readFile(oldFile, 'utf8'), legacyText);
});

test('重新迁移比较目标任务内容，确认后改期并防止覆盖确认后的编辑', async (t) => {
  await runHost(t, 'reschedule');
  const { ctx, provider } = await setup(t);
  (await fixture(ctx.source)).close();
  const plan = await provider.plan({ ...ctx, config: { database: { families: { state: { engine: 'postgres' } } } } });
  for (const item of selected(plan, 'schedules-remind', 'schedules-task').items) {
    assert.equal(item.status, 'skipped');
    assert.match(item.message, /仅备份.*无法只读核对 PostgreSQL 目标任务/);
  }
});

test('倒计时超范围时用文字保留原截止日，正常日期仍可倒计时', async (t) => {
  const { ctx, provider } = await setup(t);
  const db = await fixture(ctx.source);
  const late = Date.UTC(2101, 0, 2);
  const dates = ['2101-01-01', late, { at: late, allDay: true }];
  try {
    db.prepare("UPDATE cards SET blocks=? WHERE id='c_1'").run(JSON.stringify([{ type: 'countdown', items: [
      { label: '正常', date: '2030-01-05' }, ...dates.map((date, i) => ({ label: '超范围' + i, date })),
    ] }]));
  } finally { db.close(); }
  const { rows } = await convertedCards(ctx);
  const card = rows.find((r) => r.id === 'c_1');
  assert.deepEqual(card.blocks[0].items.map((r) => r.label), ['正常']);
  assert.equal(card.blocks[0].items[0].date.allDay, true);
  assert.match(card.blocks[1].text, /原截止日：2101-01-01/);
  assert.match(card.blocks[1].text, /原截止日：2101-01-02/);
  assert.deepEqual(card.vivicloud.unmapped.filter((u) => u.reason === '倒计时日期无法转换').map((u) => u.value), dates);
  assert.match((await provider.plan(ctx)).items.find((i) => i.id === 'cards').message, /3 个倒计时日期无法转换/);
});

for (const [name, scenario] of [
  ['提醒仅备份并列出本地重建方法，调度器和模型均不接收原文', 'reminder-delivery'],
  ['向导暂存阶段零写入，正式阶段备份并登记回执，重试可确认完成', 'wizard'],
  ['多助手无默认标记时按显式目标写入工作区和任务', 'explicit-agent'],
  ['按回执列出旧版已删除的任务，确认后仅停用同来源任务', 'deleted-schedules'],
  ['旧任务整批回执经备份核实后可确认停用已删除提醒', 'legacy-deleted'],
]) {
  test(name, async (t) => { await runHost(t, scenario); });
}

test('待办按编号合并清单说明和日期，歧义及冲突原值记入搬家记录', async (t) => {
  const { ctx } = await setup(t);
  const db = await fixture(ctx.source);
  const details = [{ id: 'a', text: '完整正文', done: true, tag: '详情标签' }, { id: 'b', text: '另一项' }];
  const extra = { id: 'missing', title: '没有详情' };
  const list = { type: 'list', items: [
    { id: 'b', title: '另一项', note: '乙', done: true },
    { id: 'a', title: '截短', done: false, note: '甲', date: '2026-12-01', tag: '原标签', custom: 17 }, extra,
  ] };
  const duplicate = { type: 'list', items: [{ id: 'a', note: '歧义甲' }, { id: 'a', note: '歧义乙' }] };
  for (const [id, data] of [
    ['c_todo', { record: { displayProps: { items: details } } }], ['c_todo_blocks', { items: details }],
  ]) db.prepare('UPDATE cards SET blocks=?, data=? WHERE id=?').run(
    JSON.stringify([{ type: 'text', text: '说明' }, list, duplicate]), JSON.stringify(data), id);
  db.close();
  const { rows } = await convertedCards(ctx);
  for (const id of ['c_todo', 'c_todo_blocks']) {
    const card = rows.find((r) => r.id === id);
    const [a, b] = card.data.record.displayProps.items;
    assert.equal(a.text, '完整正文');
    assert.equal(a.done, true);
    assert.equal(a.note, '甲');
    assert.equal(a.tag, '详情标签');
    assert.equal(a.date.allDay, true);
    assert.equal(b.note, '乙');
    assert.equal(b.done, true);
    assert.equal(card.data.record.displayProps.items.length, 2);
    const originals = Object.fromEntries(card.vivicloud.unmapped.map((u) => [u.field, u.value]));
    assert.equal(originals['blocks[1].items[1].title'], '截短');
    assert.equal(originals['blocks[1].items[1].done'], false);
    assert.equal(originals['blocks[1].items[1].tag'], '原标签');
    assert.equal(originals['blocks[1].items[1].custom'], 17);
    assert.deepEqual(originals['blocks[1].items[2]'], extra);
    assert.deepEqual(originals['blocks[2].items[1]'], duplicate.items[1]);
  }
});

for (const legacy of [false, true]) {
  test(legacy ? '旧整批回执从匹配的备份恢复逐条记忆版本' : '旧记忆修改、设期限或删除逐条提示，只追加新增记忆', async (t) => {
    const { ctx, provider, targets } = await setup(t);
    const db = await fixture(ctx.source);
    for (const id of ['edited', 'removed']) {
      db.prepare("INSERT INTO memories SELECT ?,content,valid_until,kind,updated_at FROM memories WHERE id='permanent'").run(id);
    }
    db.close();
    const apply = async () => provider.apply(ctx, selected(await provider.plan(ctx), 'memories'));
    const first = await apply();
    assert.equal(first.summary.errors, 0);
    const receipts = ctx.stateDir + '/vivic-migrate/receipts';
    const ledger = receipts + '/' + (await fs.readdir(receipts))[0];
    const receipt = JSON.parse(await fs.readFile(ledger));
    const dir = targets.workspaceDir + '/memory/imports/vivicloud';
    const original = await fs.readFile(dir + '/permanent.md', 'utf8');
    assert(receipt.records.memories.permanent);
    if (legacy) {
      delete receipt.records;
      await fs.writeFile(ledger, JSON.stringify(receipt));
    }
    const changed = new DatabaseSync(ctx.source + '/vivicloud.db');
    const until = Date.now() + 3600000;
    try { changed.prepare("UPDATE memories SET valid_until=?, content='旧版后来修改' WHERE valid_until IS NULL").run(until);
      changed.exec("DELETE FROM memories WHERE id IN ('past','removed'); INSERT INTO memories VALUES ('added','新增记忆',NULL,'fact',123)"); }
    finally { changed.close(); }
    await fs.writeFile(dir + '/edited.md', '用户编辑');
    const preview = selected(await provider.plan(ctx), 'memories');
    for (const id of ['permanent', 'edited', 'removed', 'past'])
      assert(preview.items[0].message.includes('旧版有变动，未同步：' + id), preview.items[0].message);
    assert.match(preview.items[0].message, /past（已删除/);
    const second = await apply();
    assert.equal(second.summary.errors, 0);
    assert.equal(await fs.readFile(dir + '/edited.md', 'utf8'), '用户编辑');
    assert.equal(await fs.readFile(dir + '/permanent.md', 'utf8'), original);
    assert.match(await fs.readFile(dir + '/removed.md', 'utf8'), /永久记忆/);
    assert.match(await fs.readFile(dir + '/added.md', 'utf8'), /新增记忆/);
    const again = selected(await provider.plan({ ...ctx, overwrite: true }), 'memories');
    assert.equal(again.items[0].status, 'skipped');
    assert.match(again.items[0].message, /旧版有变动，未同步：past/);
    const backup = new DatabaseSync(second.metadata.sourceBackup + '/vivicloud.db', { readOnly: true });
    try { assert.equal(backup.prepare("SELECT valid_until FROM memories WHERE id='permanent'").get().valid_until, until); }
    finally { backup.close(); }
  });
}

test('旧备份缺失时仍按旧文件回执识别已删除记忆，来源不明的编号提示手动核对', async (t) => {
  const { ctx, provider, targets } = await setup(t);
  (await fixture(ctx.source)).close();
  const first = selected(await provider.plan(ctx), 'memories');
  assert.equal((await provider.apply(ctx, first)).summary.errors, 0);
  const dir = ctx.stateDir + '/vivic-migrate/receipts';
  const ledger = path.join(dir, (await fs.readdir(dir))[0]);
  const done = JSON.parse(await fs.readFile(ledger));
  const file = targets.workspaceDir + '/memory/imports/vivicloud/permanent.md';
  done.memoryFiles = { [digest('permanent')]: await fileHash(file) };
  delete done.records;
  done.backup.path += '-missing';
  await fs.writeFile(ledger, JSON.stringify(done));
  const db = new DatabaseSync(ctx.source + '/vivicloud.db');
  try {
    db.exec("DELETE FROM memories WHERE id='permanent'; INSERT INTO memories VALUES ('unverified','待核实',NULL,'fact',123)");
  } finally { db.close(); }
  const second = selected(await provider.plan(ctx), 'memories');
  assert.equal(second.items[0].status, 'skipped');
  assert.match(second.items[0].message, /旧版有变动，未同步：permanent（已删除/);
  assert.match(second.items[0].message, /unverified：旧回执无法核实是否新增，仅备份/);
  assert.equal(await fileHash(file), done.memoryFiles[digest('permanent')]);
});

test('预览逐项检查大屏接口，缺转换函数时报告升级并保留卡片', async (t) => {
  const { ctx } = await setup(t);
  (await fixture(ctx.source)).close();
  const inventoryData = await inventory(ctx.source);
  for (const missing of ['blockDate', 'splitChecklistSource', 'openCards', 'deletionRecord']) {
    let reported = false;
    const load = async (file) => {
      const api = { ...await import('../../space/lib/' + file) };
      delete api[missing];
      return api;
    };
    await spaceJob((id, kind, message, rows, count, write, options) => {
      reported = true;
      assert.equal(id, 'cards');
      assert.equal(options.status, 'error');
      assert.match(message, /仅备份.*0\.1\.2/);
      assert(message.includes(missing));
      assert.equal(write, undefined);
    }, inventoryData, ctx, Date.now(), load);
    assert(reported, missing);
  }
});

test('附件原件缺失时预览逐项列出，整包备份失败且不写入目标', async (t) => {
  const { ctx, provider, targets } = await setup(t);
  const db = await fixture(ctx.source);
  db.exec("INSERT INTO attachments VALUES ('lost','附件一','m'),('absent','附件二','m')");
  db.close();
  await fs.writeFile(ctx.source + '/attachments/lost.thumb', '仅存缩略图');
  await fs.writeFile(ctx.source + '/attachments/lost.txt', '仅存提取文本');
  const plan = selected(await provider.plan(ctx), 'attachments');
  assert.match(plan.items[0].message, /1 条登记.*2 条原件缺失.*absent、lost/);
  await assert.rejects(provider.apply(ctx, plan), /完整备份失败.*3 次.*absent/);
  assert.deepEqual(await fs.readdir(ctx.stateDir + '/backups'), []);
  await assert.rejects(fs.stat(ctx.stateDir + '/vivic-migrate'), { code: 'ENOENT' });
  await assert.rejects(fs.stat(targets.workspaceDir), { code: 'ENOENT' });
});

test('附件仅复制可见消息登记的原件和衍生文件，清理残留仅备份', async (t) => {
  const { ctx, provider, targets } = await setup(t);
  const db = await fixture(ctx.source);
  db.exec("INSERT INTO attachments VALUES('gone','项目附件','m'),('draft','未绑定',NULL),('unknown','消息缺失','no-message'); DELETE FROM attachments WHERE id='gone'");
  db.close();
  for (const id of ['gone', 'draft', 'unknown', 'att']) {
    for (const suffix of ['', '.thumb', '.txt']) await fs.writeFile(ctx.source + '/attachments/' + id + suffix, id);
  }
  await fs.mkdir(ctx.source + '/attachments/private');
  await fs.writeFile(ctx.source + '/attachments/private/leftover', '残留');
  const plan = selected(await provider.plan(ctx), 'attachments');
  assert.match(plan.items[0].message, /10 个文件没有合格登记或可确认的归属，仅备份/);
  const result = await provider.apply(ctx, plan);
  assert.equal(result.summary.errors, 0);
  assert.deepEqual(await fs.readdir(targets.workspaceDir + '/attachments'), ['att', 'att.thumb', 'att.txt']);
  assert.equal(await fs.readFile(result.metadata.sourceBackup + '/attachments/gone.txt', 'utf8'), 'gone');
});

test('对话和会议的后续完成与删除逐条列为未同步，新增消息仍可追加', async (t) => {
  const { ctx, provider, targets } = await setup(t);
  const db = await fixture(ctx.source);
  db.exec("ALTER TABLE messages ADD COLUMN status TEXT; UPDATE messages SET status='streaming' WHERE id='n'; ALTER TABLE meetings ADD COLUMN status TEXT; UPDATE meetings SET status='recording'");
  db.close();
  const workspace = targets.workspaceDir;
  async function migrate() {
    return provider.apply(ctx, selected(await provider.plan(ctx), 'conversations', 'meetings'));
  }
  assert.equal((await migrate()).summary.errors, 0);
  const reader = () => fs.readFile(workspace + '/vivic-archive/meetings.json','utf8');
  const firstMeeting = JSON.parse(await reader())[0];
  const file = new DatabaseSync(ctx.source + '/vivicloud.db');
  try {
    file.exec("UPDATE messages SET content='最终回复', status='done' WHERE id='n'; DELETE FROM messages WHERE id='m'; UPDATE threads SET summary='最终摘要' WHERE id='main'; DELETE FROM threads WHERE id='empty'; UPDATE meetings SET status='done', segments='完整会议'; INSERT INTO meetings VALUES('new-meeting','新会议','done')");
    file.prepare("INSERT INTO messages SELECT 'new-message',thread_id,role,'追加的消息',meta,created_at,status FROM messages WHERE id='n'").run();
  } finally { file.close(); }
  const plan = await provider.plan({ ...ctx, overwrite: true });
  const conversations = selected(plan, 'conversations').items[0].message;
  for (const id of ['对话 main','对话 empty','消息 m','消息 n']) assert(conversations.includes('旧版有变动，未同步：' + id));
  assert.match(selected(plan, 'meetings').items[0].message, /旧版有变动，未同步：meet.*手动/);
  assert.equal((await migrate()).summary.errors, 0);
  assert.deepEqual(JSON.parse(await reader()), [firstMeeting, {id:'new-meeting',segments:'新会议',status:'done'}]);
  const archive = workspace + '/memory/vivic-archive';
  const text = (await Promise.all((await fs.readdir(archive)).map((name) => fs.readFile(archive + '/' + name,'utf8')))).join('\n');
  assert.match(text, /回复内容/);
  assert.match(text, /追加的消息/);
  assert.doesNotMatch(text, /最终回复|最终摘要/);
  const again = await migrate();
  assert.equal(again.summary.migrated, 0);
  assert.match(again.items[0].message, /旧版有变动，未同步/);
});

test('整包备份记录并跳过 Unix 套接字和命名管道，保留服务状态', { skip: process.platform === 'win32' }, async (t) => {
  const { ctx, provider } = await setup(t);
  (await fixture(ctx.source)).close();
  // The relative IPC name stays within sockaddr_un's length limit.
  const socketFile = path.join(ctx.source, 'tailscaled.sock');
  const child = spawn(process.execPath, ['-e', `
    const server = require('node:net').createServer();
    server.on('error', e => process.send(e.code));
    process.on('disconnect', () => server.close());
    server.listen('tailscaled.sock', () => process.send('ready'));
  `], { cwd: ctx.source, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  t.after(async () => {
    if (child.connected) {
      const closed = once(child, 'exit');
      child.disconnect();
      await closed;
    }
  });
  const [status] = await once(child, 'message');
  if (status !== 'ready') {
    // A restricted sandbox may forbid local IPC. Model only this stat result.
    assert(['EPERM', 'EACCES'].includes(status), status);
    await fs.writeFile(socketFile, '');
    const lstat = fs.lstat;
    const socketStat = t.mock.method(fs.default, 'lstat', async (file, ...options) => {
      const info = await lstat(file, ...options);
      if (file === socketFile) info.mode = constants.S_IFSOCK | 0o600;
      return info;
    });
    syncBuiltinESMExports();
    t.after(() => { socketStat.mock.restore(); syncBuiltinESMExports(); });
  }
  assert((await fs.lstat(socketFile)).isSocket());
  assert.equal(spawnSync('mkfifo', ['control.pipe'], { cwd: ctx.source }).status, 0);
  await fs.writeFile(ctx.source + '/tailscaled.state', '持久状态');
  await fs.writeFile(ctx.source + '/normal.sock', '普通文件');
  const plan = await provider.plan(ctx);
  const backup = selected(plan, 'backup').items[0];
  assert.match(backup.message, /跳过运行时通信文件.*control.pipe.*tailscaled.sock/);
  assert.equal((await sourcePlan(ctx.source))[0].message, backup.message);
  const result = await provider.apply(ctx, selected(plan, 'backup', 'memories'));
  assert.equal(result.summary.errors, 0);
  assert.deepEqual(result.metadata.skippedRuntimeFiles, ['control.pipe','tailscaled.sock']);
  assert.equal(await fs.readFile(result.metadata.sourceBackup + '/tailscaled.state','utf8'), '持久状态');
  assert.equal(await fs.readFile(result.metadata.sourceBackup + '/normal.sock','utf8'), '普通文件');
  for (const rel of result.metadata.skippedRuntimeFiles)
    await assert.rejects(fs.lstat(result.metadata.sourceBackup + '/' + rel), {code:'ENOENT'});
  const receipts = ctx.stateDir + '/vivic-migrate/receipts';
  const done = JSON.parse(await fs.readFile(receipts + '/' + (await fs.readdir(receipts))[0]));
  assert.deepEqual(done.backup.skippedRuntimeFiles, result.metadata.skippedRuntimeFiles);
});

for (const [name, scenario] of [
  ['定时任务只允许读取工具，外发和写操作须重新授权', 'read-only'],
  ['已导入卡片的勾选、编辑和删除逐张提示，仅新增卡片写入大屏', 'card-changes'],
  ['单卡超限或格式错误按编号仅备份，其余卡片和记忆继续迁入', 'card-errors'],
]) test(name, async (t) => { await runHost(t, scenario); });

test('暂停记忆只备份永久记忆，恢复后可导入，确认后暂停也不会写入检索', async (t) => {
  const { ctx, targets, provider } = await setup(t);
  const db = await fixture(ctx.source);
  const setPaused = db.prepare("INSERT OR REPLACE INTO settings VALUES ('memory.paused',?)");
  const plan = async () => selected(await provider.plan(ctx), 'memories');
  try {
    const before = await plan();
    setPaused.run('true');
    assert.equal((await provider.apply(ctx, before)).summary.errors, 1);
    const paused = await plan();
    assert.match(paused.items[0].message, /旧版已暂停记忆，1 条永久记忆仅备份.*恢复记忆.*重新迁移/);
    const report = await provider.apply(ctx, paused);
    assert.equal(report.summary.errors, 0);
    const { listMemoryFiles } = await import('openclaw/plugin-sdk/memory-core-host-runtime-files');
    assert(!(await listMemoryFiles(targets.workspaceDir)).some((p) => p.includes('permanent.md')));
    const backup = new DatabaseSync(report.metadata.sourceBackup + '/vivicloud.db', {readOnly:true});
    try { assert.equal(backup.prepare("SELECT content FROM memories WHERE id='permanent'").get().content, '永久记忆'); }
    finally { backup.close(); }
    setPaused.run('false');
    assert.equal((await provider.apply(ctx, await plan())).summary.errors, 0);
    assert((await listMemoryFiles(targets.workspaceDir)).some((p) => p.endsWith('/permanent.md')));
    setPaused.run('true');
    assert.match((await plan()).items[0].message, /已有同编号文件.*手动移出检索范围.*permanent/);
  } finally { db.close(); }
});

test('带调用方限制的任务结果卡和设置仅备份，公开结果卡照常迁入', async (t) => {
  const { ctx, provider } = await setup(t);
  const db = await fixture(ctx.source);
  try {
    db.exec(`
      ALTER TABLE tasks ADD COLUMN caller TEXT;
      INSERT INTO tasks SELECT 'public',status,card,created_at,updated_at,NULL FROM tasks WHERE id='result';
      UPDATE tasks SET caller='app-A',card='private-invalid' WHERE id='result';
      INSERT INTO tasks VALUES ('copy','done',NULL,1,2,'app-B');
      UPDATE cards SET id='task:copy' WHERE id='c_1';
    `);
  } finally { db.close(); }
  const { rows, message } = await convertedCards(ctx);
  assert.match(message, /任务结果卡及设置仅备份.*调用方访问限制/);
  for (const id of ['task:result', 'task:copy']) {
    assert(message.includes(id));
    assert(!rows.some((r) => r.id === id));
  }
  assert(rows.some((r) => r.id === 'task:public'));
  assert(!message.includes('旧版卡片数据格式无法解析'));
  const onlyRestricted = new DatabaseSync(ctx.source + '/vivicloud.db');
  try {
    onlyRestricted.exec("DELETE FROM tasks WHERE id='public'; DELETE FROM panels; DELETE FROM cards WHERE id <> 'task:copy'");
  } finally { onlyRestricted.close(); }
  const plan = selected(await provider.plan(ctx), 'cards');
  assert.equal(plan.items[0].status, 'skipped');
  const result = await provider.apply(ctx, plan);
  assert.equal(result.summary.migrated, 0);
  const backup = new DatabaseSync(result.metadata.sourceBackup + '/vivicloud.db', { readOnly: true });
  try {
    assert.equal(backup.prepare("SELECT card FROM tasks WHERE id='result'").get().card, 'private-invalid');
    assert.equal(backup.prepare("SELECT saved FROM card_meta WHERE id='task:result'").get().saved, 1);
  } finally { backup.close(); }
});

test('技能冲突按旧编号列出，其余新增技能当次写入，重试保留用户文件', async (t) => {
  const { ctx, provider, targets } = await setup(t);
  (await fixture(ctx.source)).close();
  const plan = async () => selected(await provider.plan(ctx), 'skills');
  assert.equal((await provider.apply(ctx, await plan())).summary.errors, 0);
  const original = targets.workspaceDir + '/skills/vivic-learned-example-org/SKILL.md';
  await fs.writeFile(original, '用户保留的版本');
  const db = new DatabaseSync(ctx.source + '/vivicloud.db');
  try {
    db.exec("UPDATE recipes SET content='旧版修改' WHERE id='r'; INSERT INTO recipes VALUES ('z-new','last.example','新增','新步骤'),('a-first','example.org','同网站新增','同网站的新步骤')");
  } finally { db.close(); }
  const approved = await plan();
  assert.match(approved.items[0].message, /技能冲突（旧编号：r）/);
  assert.match(approved.items[0].message, /可新增（旧编号：a-first、z-new）/);
  const result = await provider.apply({ ...ctx, overwrite: true }, approved);
  assert.equal(result.summary.conflicts, 1);
  assert.match(result.items[0].reason, /已写入（旧编号：a-first、z-new）/);
  assert.match(await fs.readFile(targets.workspaceDir + '/skills/vivic-learned-last-example/SKILL.md', 'utf8'), /新步骤/);
  assert.match(await fs.readFile(targets.workspaceDir + '/skills/vivic-learned-example-org-' + digest('a-first').slice(0, 12) + '/SKILL.md', 'utf8'), /同网站的新步骤/);
  assert.equal((await plan()).items[0].status, 'conflict');
  assert.equal(await fs.readFile(original, 'utf8'), '用户保留的版本');
});

for (const [name, scenario] of [
  ['任务编号隔离来源和助手，覆盖仍拒绝其他所有者', 'schedule-owners'],
  ['旧编号任务经确认后改用所属助手的新编号，只保留一个定时器', 'schedule-rekey'],
]) test(name, async (t) => { await runHost(t, scenario); });

test('迁入待办的搬家原文只留内部存储，增量、删除通知和清理记录仅返回同步字段', async (t) => {
  const { root, ctx } = await setup(t);
  const db = await fixture(ctx.source);
  const markdown = '旧版勾选原文\n\n- [x] 签字';
  db.prepare("UPDATE cards SET data=NULL, blocks=? WHERE id='c_todo'").run(JSON.stringify([{ type:'text', text:markdown }]));
  db.close();
  const row = (await convertedCards(ctx)).rows.find((r) => r.id === 'c_todo');
  assert(row.vivicloud.unmapped.some((field) => field.value === markdown));
  const stores = await localStores(root + '/space-store');
  t.after(() => stores.close());
  stores.cards.register(row.id, { ...row, version: 1 });
  const events = [];
  const cards = await openCards(stores.cards, (event) => events.push(event), Date.now);
  for (const change of [cards.get(row.id), ...cards.feed(0).cards, ...cards.list(0, true).cards]) {
    assert.equal(change.vivicloud, undefined);
    assert(!JSON.stringify(change).includes('- [x]'));
  }
  const { version } = cards.feed();
  await cards.write('delete', { id: row.id });
  const tombstone = { id: row.id, version: version + 1, status: 'deleted' };
  assert.deepEqual(cards.feed(version).cards, [tombstone]);
  assert.deepEqual(cards.get(row.id), tombstone);
  assert.deepEqual(events.at(-1), { card: tombstone });
  assert.deepEqual(stores.cards.lookup(row.id).vivicloud, row.vivicloud);
  await cards.sweep(Date.now() + 31 * 86400000);
  const removed = { id: row.id, version: version + 2 };
  assert.deepEqual(cards.feed(tombstone.version).removed, [removed]);
  assert.deepEqual(events.at(-1), { removed });
});

test('暂停记忆后聊天归档保留正文和卡片引用，消息记忆变更及损坏的元数据只在备份中', async (t) => {
  const { ctx, targets, provider } = await setup(t);
  const db = await fixture(ctx.source);
  t.after(() => db.close());
  const meta = JSON.stringify({ cards:['c_1'], memory:[{ op:'add', memory:{ content:'仅备份的记忆' } }] });
  db.prepare("UPDATE messages SET meta=? WHERE id='n'").run(meta);
  db.prepare("UPDATE messages SET meta=? WHERE id='m'").run('{"memory":"损坏记录"');
  const plan = async () => selected(await provider.plan(ctx), 'conversations');
  const before = await plan();
  db.exec("INSERT INTO settings VALUES ('memory.paused','true')");
  assert.equal((await provider.apply(ctx, before)).summary.errors, 1);
  await assert.rejects(fs.stat(targets.workspaceDir), { code:'ENOENT' });
  const reviewed = await plan();
  assert.match(reviewed.items[0].message, /暂停记忆，2 条消息.*仅备份.*正文照常归档/);
  const result = await provider.apply(ctx, reviewed);
  assert.equal(result.summary.errors, 0);
  const archive = targets.workspaceDir + '/memory/vivic-archive';
  const text = (await Promise.all((await fs.readdir(archive)).map((file) => fs.readFile(path.join(archive, file), 'utf8')))).join('\n');
  for (const value of ['回复内容', '聊天内容', 'c_1']) assert(text.includes(value));
  assert.doesNotMatch(text, /仅备份的记忆|损坏记录/);
  const backup = new DatabaseSync(result.metadata.sourceBackup + '/vivicloud.db', { readOnly:true });
  try { assert.equal(backup.prepare("SELECT meta FROM messages WHERE id='n'").get().meta, meta); }
  finally { backup.close(); }
  // When memory is enabled, a new message retains its original metadata.
  db.exec("UPDATE settings SET value='false' WHERE key='memory.paused'");
  db.prepare("INSERT INTO messages SELECT 'new',thread_id,role,content,?,created_at FROM messages WHERE id='n'")
    .run(JSON.stringify({ memory:[{ memory:{ content:'启用后的变更' } }] }));
  assert.equal((await provider.apply(ctx, await plan())).summary.errors, 0);
  const updated = (await Promise.all((await fs.readdir(archive)).map((file) => fs.readFile(path.join(archive, file), 'utf8')))).join('\n');
  assert.match(updated, /启用后的变更/);
  assert.doesNotMatch(updated, /仅备份的记忆|损坏记录/);
});

for (const [name, continuous] of [
  ['只迁时区时备份中途新增附件，重新取完整副本并登记成功那次的摘要', false],
  ['备份期间持续新增附件，三次失败后没有时区写入、完整备份或回执', true],
]) test(name, async (t) => {
  const { ctx, provider } = await setup(t);
  const db = await fixture(ctx.source);
  t.after(() => db.close());
  ctx.configRuntime = { mutateConfigFile({ mutate }) { mutate(ctx.config); } };
  const plan = selected(await provider.plan(ctx), 'config-timezone');
  const copyFile = fs.copyFile;
  let attempts = 0;
  const mock = t.mock.method(fs.default, 'copyFile', async (from, to, ...options) => {
    await copyFile(from, to, ...options);
    if (from !== path.join(ctx.source, 'extra-file')) return;
    attempts++;
    if (continuous || attempts === 1) {
      const id = 'late-' + attempts;
      await fs.writeFile(path.join(ctx.source, 'attachments', id), '新原件' + attempts);
      db.prepare('INSERT INTO attachments VALUES (?,?,?)').run(id, '上传中', null);
    }
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  if (continuous) {
    await assert.rejects(provider.apply(ctx, plan), /完整备份失败.*3 次.*late-3/);
    assert.equal(attempts, 3);
    assert.deepEqual(ctx.config, {});
    assert.deepEqual(await fs.readdir(ctx.stateDir + '/backups'), []);
    await assert.rejects(fs.stat(ctx.stateDir + '/vivic-migrate/receipts'), { code:'ENOENT' });
    return;
  }
  const result = await provider.apply(ctx, plan);
  assert.equal(result.summary.errors, 0);
  assert.equal(attempts, 2);
  assert.equal(ctx.config.agents.defaults.userTimezone, 'Pacific/Honolulu');
  const dest = result.metadata.sourceBackup;
  assert.deepEqual(await fs.readdir(ctx.stateDir + '/backups'), [path.basename(dest)]);
  const backup = new DatabaseSync(dest + '/vivicloud.db', { readOnly:true });
  try { assert(backup.prepare("SELECT id FROM attachments WHERE id='late-1'").get()); }
  finally { backup.close(); }
  assert.equal(await fs.readFile(dest + '/attachments/late-1', 'utf8'), '新原件1');
  const receiptDir = ctx.stateDir + '/vivic-migrate/receipts';
  const receipt = JSON.parse(await fs.readFile(path.join(receiptDir, (await fs.readdir(receiptDir))[0])));
  const [backupItem] = selected(await provider.plan(ctx), 'backup').items;
  assert.equal(backupItem.status, 'skipped');
  assert.equal(receipt.backup.path, dest);
  assert.equal(receipt.backup.revision, backupItem.details.revision);
});

test('附件按登记大小和内容摘要核对，同大小的错误原件也不能完成备份', async (t) => {
  const { ctx, provider } = await setup(t);
  const db = await fixture(ctx.source);
  t.after(() => db.close());
  const file = ctx.source + '/attachments/att';
  const expected = await fs.readFile(file);
  db.exec('ALTER TABLE attachments ADD COLUMN size INTEGER; ALTER TABLE attachments ADD COLUMN sha256 TEXT');
  db.prepare("UPDATE attachments SET size=?, sha256=? WHERE id='att'").run(expected.length, await fileHash(file));
  for (const invalid of [Buffer.alloc(expected.length), Buffer.alloc(expected.length + 1)]) {
    await fs.writeFile(file, invalid);
    const plan = selected(await provider.plan(ctx), 'backup');
    await assert.rejects(provider.apply(ctx, plan), /完整备份失败.*3 次.*att/);
    assert.deepEqual(await fs.readdir(ctx.stateDir + '/backups'), []);
  }
  await fs.writeFile(file, expected);
  const result = await provider.apply(ctx, selected(await provider.plan(ctx), 'backup'));
  assert.equal(result.summary.migrated, 1);
  assert.deepEqual(await fs.readFile(result.metadata.sourceBackup + '/attachments/att'), expected);
});

test('重新执行已确认的备份计划时重新核对来源，旧回执不能掩盖新登记缺少原件', async (t) => {
  const { ctx, provider } = await setup(t);
  const db = await fixture(ctx.source);
  t.after(() => db.close());
  const plan = selected(await provider.plan(ctx), 'backup');
  const first = await provider.apply(ctx, plan);
  assert.equal(first.summary.migrated, 1);
  db.exec("INSERT INTO attachments VALUES ('missing','上传中',NULL)");
  const current = await provider.plan(ctx);
  assert.match(selected(current, 'attachments').items[0].message, /原件缺失.*missing/);
  await assert.rejects(provider.apply(ctx, plan), /完整备份失败.*3 次.*missing/);
  assert.deepEqual(await fs.readdir(ctx.stateDir + '/backups'), [path.basename(first.metadata.sourceBackup)]);
});
