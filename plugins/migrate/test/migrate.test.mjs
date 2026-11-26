import assert from 'node:assert/strict';
import { spawnSync, fork } from 'node:child_process';
import { once } from 'node:events';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fixture, ignored } from '../test-data/fixture.mjs';
import { buildProvider } from '../lib/provider.js';
import { fileHash, walk } from '../lib/files.js';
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

test('OpenClaw 2026.11.7 从注册入口迁入后，从实际模型凭据、定时任务和大屏存储读回', async (t) => {
  const { root, ctx, targets } = await setup(t);
  (await fixture(ctx.source)).close();
  await fs.mkdir(ctx.stateDir);
  await fs.mkdir(root + '/tmp');
  await fs.writeFile(
    ctx.stateDir + '/openclaw.json',
    JSON.stringify({ agents: { defaults: { workspace: targets.workspaceDir } } }),
  );
  const run = spawnSync(process.execPath, [path.join(plugin, 'test-data/host.mjs'), root], {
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
    const memory = await fs.readFile(targets.workspaceDir + '/memory/imports/vivicloud/future.md', 'utf8');
    assert.match(memory, /限时记忆/);
    assert(
      memory.includes('"valid_until":' + readTable('memories').find((r) => r.id === 'future').valid_until),
    );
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

test('现有模型设置冲突在确认前显示，未选凭据的计划不带密钥', async (t) => {
  const { ctx, provider } = await setup(t);
  (await fixture(ctx.source)).close();
  ctx.config = { agents: { defaults: { model: '其他服务/模型', userTimezone: 'UTC' } } };
  const plan = await provider.plan(ctx);
  assert.equal(plan.items.find((i) => i.id === 'config-chat').status, 'conflict');
  assert.equal(plan.items.find((i) => i.id === 'config-timezone').status, 'conflict');
  assert.equal(plan.items.find((i) => i.id === 'secret-chat').status, 'skipped');
  assert(!JSON.stringify(plan).includes('synthetic-only'));
  const override = await provider.plan({ ...ctx, overwrite: true });
  assert.equal(override.summary.conflicts, 0);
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
  assert(rich.vivicloud.unmapped.some((u) => u.field === 'data.record.displayProps.blocks'));
  assert(rich.vivicloud.unmapped.some((u) => u.field === 'blocks[0].title'));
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
