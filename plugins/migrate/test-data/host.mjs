// Resolve the installed host SDK in the same way as the Voice workspace tests.
await import('../../voice/scripts/local-sdk.mjs');
const { default: entry } = await import('../index.js');
const { mutateConfigFile } = await import('openclaw/plugin-sdk/config-mutation');
const { runWithLocalStateOwner } = await import('openclaw/plugin-sdk/cli-state-owner');
const { loadCronStore, resolveCronStorePathAsync, saveCronStore } = await import('openclaw/plugin-sdk/cron-store-runtime');
const { loadAuthProfileStoreWithoutExternalProfilesAsync } =
  await import('openclaw/plugin-sdk/agent-runtime');
const { createPluginStateKeyedStoreV2 } = await import('openclaw/plugin-sdk/plugin-state-store-runtime');
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { pluginStores } from '../../space/lib/storage.js';
import { openCards } from '../../space/lib/cards.js';

const root = process.argv[2],
  stateDir = root + '/state';
const current = () => JSON.parse(readFileSync(stateDir + '/openclaw.json'));
let provider;
entry.register({
  runtime: { config: { current, mutateConfigFile } },
  registerMigrationProvider: (p) => (provider = p),
});
assert.equal(provider.id, 'vivicloud');
await runWithLocalStateOwner({
  method: 'migration.apply',
  params: {},
  target: '测试',
  onForeignOwner: 'refuse',
  runLocal: async () => {
    const ctx = {
      config: current(),
      stateDir,
      source: root + '/source',
      reportDir: stateDir + '/migration/test',
      includeSecrets: true,
    };
    async function applyItems(active, plan, ...ids) {
      return provider.apply(active, { ...plan, items: plan.items.filter((i) => ids.includes(i.id)) });
    }
    const item = (plan, id) => plan.items.find((i) => i.id === id);
    const scenario = process.argv[3];
    if (scenario === 'project-schedules' || scenario === 'delivery') {
      if (scenario === 'project-schedules') {
        const db = new DatabaseSync(ctx.source + '/vivicloud.db');
        try {
          db.exec(`
            INSERT INTO projects VALUES ('active', 0, NULL), ('trash', 0, 1);
            UPDATE schedules SET project_id='active' WHERE id='daily';
            UPDATE schedules SET project_id='trash' WHERE id='once';
          `);
        } finally { db.close(); }
      } else ctx.config.cron = { failureAlert: { enabled: true, channel: 'slack', to: 'channel:team' } };
      const plan = await provider.plan(ctx);
      const result = await applyItems(ctx, plan, 'schedules-task', 'schedules-remind', 'backup');
      assert.equal(result.summary.errors, 0);
      const store = await loadCronStore(await resolveCronStorePathAsync());
      if (scenario === 'project-schedules') {
        assert.equal(store.jobs.length, 0);
        assert.match(item(plan, 'schedules-remind').message, /1 个属于项目.*旧版不会触发/);
        assert.match(item(plan, 'schedules-task').message, /2 个属于项目.*旧版不会触发/);
      } else {
        const task = store.jobs.find((j) => j.sessionTarget === 'isolated');
        assert(task.enabled);
        assert.deepEqual(task.delivery, { mode: 'none' });
        assert.equal(task.failureAlert, false);
        assert.match(item(plan, 'schedules-task').message, /1 个没有明确收件人，禁用自动投递/);
      }
      return;
    }
    if (scenario === 'model') {
      await mutateConfigFile({
        base: 'runtime', afterWrite: { mode: 'auto' },
        mutate(draft) { draft.agents.defaults.model = 'other/working'; },
      });
      const skipKey = { ...ctx, config: current(), overwrite: true, includeSecrets: false };
      const skipped = await provider.plan(skipKey);
      assert.match(item(skipped, 'config-chat').message, /仅导入服务设置/);
      assert.equal((await applyItems(skipKey, skipped, 'config-chat', 'secret-chat')).summary.errors, 0);
      assert.equal(current().agents.defaults.model, 'other/working');
      assert(Object.values(current().models.providers).some((p) => p.baseUrl === 'https://example.invalid/v1'));
      const includeKey = { ...skipKey, config: current(), includeSecrets: true };
      const withKey = await provider.plan(includeKey);
      assert.equal((await applyItems(includeKey, withKey, 'config-chat')).summary.errors, 0);
      assert.equal(current().agents.defaults.model, 'other/working');
      await mutateConfigFile({
        base: 'runtime', afterWrite: { mode: 'auto' },
        mutate(draft) { delete draft.models.providers[Object.keys(draft.models.providers)[0]]; },
      });
      assert.equal((await applyItems(includeKey, withKey, 'secret-chat')).summary.errors, 1);
      assert.equal(current().agents.defaults.model, 'other/working');
      await mutateConfigFile({
        base: 'runtime', afterWrite: { mode: 'auto' },
        mutate(draft) { draft.models.providers = includeKey.config.models.providers; },
      });
      assert.equal((await applyItems(includeKey, withKey, 'secret-chat')).summary.errors, 0);
      assert.match(current().agents.defaults.model, /^vivic-chat-.+\/test-chat$/);
      return;
    }
    if (scenario === 'reschedule') {
      const id = 'schedules-remind';
      const first = await provider.plan(ctx);
      assert.equal((await applyItems(ctx, first, id)).summary.errors, 0);
      const key = await resolveCronStorePathAsync();
      const db = new DatabaseSync(ctx.source + '/vivicloud.db');
      const next = Date.now() + 3600_000;
      try { db.prepare("UPDATE schedules SET cron='0 9 * * *', next_run_at=? WHERE id='daily'").run(next); }
      finally { db.close(); }
      const conflict = await provider.plan(ctx);
      assert.equal(item(conflict, id).status, 'conflict');
      assert.equal((await applyItems(ctx, conflict, id)).summary.conflicts, 1);
      assert.equal((await loadCronStore(key)).jobs[0].schedule.expr, '0 8 * * *');
      const overwrite = { ...ctx, overwrite: true };
      const reviewed = await provider.plan(overwrite);
      assert.match(item(reviewed, id).message, /1 个同编号目标任务内容不同/);
      assert.equal((await applyItems(overwrite, reviewed, id)).summary.errors, 0);
      const updated = await loadCronStore(key);
      assert.equal(updated.jobs.length, 1);
      assert.equal(updated.jobs[0].schedule.expr, '0 9 * * *');
      assert.equal(updated.jobs[0].state.nextRunAtMs, next);
      updated.jobs[0].state.lastRunAtMs = Date.now();
      await saveCronStore(key, updated);
      assert.equal(item(await provider.plan(ctx), id).status, 'skipped');
      updated.jobs[0].payload.text = '目标端修改';
      await saveCronStore(key, updated);
      assert.equal(item(await provider.plan(ctx), id).status, 'conflict');
      const approved = await provider.plan(overwrite);
      updated.jobs[0].payload.text = '确认后再次修改';
      await saveCronStore(key, updated);
      assert.equal((await applyItems(overwrite, approved, id)).summary.errors, 1);
      assert.equal((await loadCronStore(key)).jobs[0].payload.text, '确认后再次修改');
      const again = await provider.plan(overwrite);
      assert.equal((await applyItems(overwrite, again, id)).summary.errors, 0);
      assert.equal((await loadCronStore(key)).jobs[0].payload.text, '提醒内容');
      assert.equal((await loadCronStore(key)).jobs[0].state.lastRunAtMs, updated.jobs[0].state.lastRunAtMs);
      const changedSource = new DatabaseSync(ctx.source + '/vivicloud.db');
      try { changedSource.exec("UPDATE schedules SET enabled=0 WHERE id='daily'"); }
      finally { changedSource.close(); }
      assert.equal(item(await provider.plan(ctx), id).status, 'conflict');
      const pause = await provider.plan(overwrite);
      assert.match(item(pause, id).message, /确认后停用/);
      assert.equal((await applyItems(overwrite, pause, id)).summary.errors, 0);
      assert.equal((await loadCronStore(key)).jobs[0].enabled, false);
      return;
    }
    const noSecrets = await provider.plan({ ...ctx, includeSecrets: false });
    assert.equal(noSecrets.items.find((i) => i.id === 'secret-chat').status, 'skipped');
    const plan = await provider.plan(ctx);
    assert.doesNotMatch(JSON.stringify(plan), /synthetic-only|聊天内容|合成用户|encrypted-totp/);
    const result = await provider.apply(ctx, plan);
    assert.equal(result.summary.errors, 0, JSON.stringify(result.items.filter((i) => i.status === 'error')));
    const { listMemoryFiles } = await import('openclaw/plugin-sdk/memory-core-host-runtime-files');
    const indexed = await listMemoryFiles(root + '/workspace');
    assert(indexed.some((p) => p.endsWith('/memory/imports/vivicloud/permanent.md')));
    assert(!indexed.some((p) => p.endsWith('/future.md')));
    assert(indexed.some((p) => p.includes('/memory/vivic-archive/')));
    assert(!indexed.some((p) => p.includes('expired-memories') || p.endsWith('/past.md')));
    const check = async () => {
      const store = await loadCronStore(await resolveCronStorePathAsync());
      assert.equal(store.jobs.length, 2);
      const reminder = store.jobs.find((job) => job.name === '每天提醒');
      assert.deepEqual(reminder.schedule, {
        kind: 'cron',
        expr: '0 8 * * *',
        tz: 'Pacific/Honolulu',
        staggerMs: 0,
      });
      assert.equal(JSON.parse(reminder.description).urgent, true);
      assert.equal(reminder.payload.text, '提醒内容');
      assert.equal(store.jobs.find((job) => job.schedule.kind === 'at').payload.message, '任务内容');
      const stores = pluginStores({
        openKeyedStoreV2: (options) =>
          createPluginStateKeyedStoreV2('vivic-space', options, { assertCurrent() {} }),
      });
      const warnings = [];
      const cards = await openCards(stores.cards, () => {}, Date.now, undefined, {
        ...console,
        warn: (msg) => warnings.push(msg),
      });
      assert.deepEqual(warnings, []);
      const { cards: feed, version } = cards.feed();
      assert.equal(version, 7);
      assert.equal(feed.length, 7);
      assert.deepEqual(
        feed.filter((c) => c.id.startsWith('panel:')).map((c) => [c.title, c.vivicloud.position]),
        [
          ['前面', -1],
          ['后面', 1],
          ['每日清单', 2],
        ],
      );
      assert.deepEqual(
        cards.get('panel:z').blocks.map((b) => b.text),
        ['第一个组件', '第二个组件'],
      );
      assert(cards.get('panel:z').pinned);
      const panelChecklist = cards.get('panel:checklist');
      assert.deepEqual(
        panelChecklist.blocks[0].items.map(({ title, done, note }) => ({ title, done, ...(note && { note }) })),
        [
          { title: '晨跑', done: true },
          { title: '背单词', done: false, note: '30分钟' },
        ],
      );
      assert(panelChecklist.blocks[0].items.every((item) => /^[A-Za-z0-9_-]{1,64}$/.test(item.id)));
      assert.deepEqual(cards.get('c_1').data, { hello: true });
      const todo = cards.get('c_todo');
      assert.equal(todo.type, 'TodoCard');
      assert.equal(todo.data.record.displayProps.blocks, undefined);
      assert.deepEqual(
        todo.data.record.displayProps.items.map(({ id, text, done, note, assignee, day }) => ({
          id,
          text,
          done,
          ...(note && { note }),
          ...(assignee && { assignee }),
          ...(day && { day }),
        })),
        [
          {
            id: 'todo_1',
            text: '核对季度财务报表并整理异常项目的详细原因说明与下一步处理方案，确保周五前发给团队审阅',
            done: false,
            note: '重点',
            assignee: '小张',
          },
          { id: 'todo_2', text: '寄出签名合同原件', done: true, day: '2026-12-01' },
        ],
      );
      assert.equal(todo.blocks.length, 2);
      assert.deepEqual(
        todo.blocks[0].items.map(({ id, done }) => [id, done]),
        [
          ['todo_1', false],
          ['todo_2', true],
        ],
      );
      assert.equal(todo.blocks[1].text, '周五前汇总');
      const storedTodo = (await stores.cards.entries()).find((row) => row.key === 'c_todo').value;
      assert.deepEqual(storedTodo.blocks, [{ type: 'text', text: '周五前汇总' }]);
      assert.equal(storedTodo.data.record.displayProps.blocks, undefined);
      const legacyTodo = cards.get('c_todo_blocks');
      assert.equal(legacyTodo.type, 'TodoCard');
      assert.deepEqual(
        legacyTodo.data.record.displayProps.items.map(({ text, done, note }) => ({
          text,
          done,
          ...(note && { note }),
        })),
        [
          { text: '买牛奶', done: false },
          { text: '交水电费', done: true, note: '自动扣款' },
        ],
      );
      assert.deepEqual(
        legacyTodo.blocks[0].items.map(({ title, done }) => [title, done]),
        [
          ['买牛奶', false],
          ['交水电费', true],
        ],
      );
      const storedLegacyTodo = (await stores.cards.entries()).find((row) => row.key === 'c_todo_blocks').value;
      assert.deepEqual(storedLegacyTodo.blocks, []);
      assert.equal(cards.get('task:result').status, 'archived');
      assert(cards.get('task:result').saved);
      const creds = await loadAuthProfileStoreWithoutExternalProfilesAsync(stateDir + '/agents/main/agent');
      const provider = current().agents.defaults.model.split('/')[0];
      assert.equal(creds.profiles[provider + ':vivicloud'].key, 'synthetic-only');
      const config = current();
      assert.doesNotMatch(JSON.stringify(config), /synthetic-only/);
      assert.equal(config.agents.defaults.userTimezone, 'Pacific/Honolulu');
      assert.equal(config.agents.defaults.model, provider + '/test-chat');
      assert.equal(config.agents.defaults.utilityModel, 'openai/gpt-6-astra');
      assert.equal(config.models.providers[provider].api, 'openai-completions');
      assert.equal(config.auth.profiles[provider + ':vivicloud'].mode, 'api_key');
      assert.doesNotMatch(
        await fs.readFile(ctx.reportDir + '/report.json', 'utf8'),
        /synthetic-only|encrypted-totp|聊天内容/,
      );
    };
    await check();
    ctx.config = current();
    const replay = await provider.apply(ctx, plan);
    assert.equal(replay.summary.migrated, 0);
    assert.equal(replay.summary.errors, 0);
    const again = await provider.apply(ctx, await provider.plan(ctx));
    assert.equal(again.summary.migrated, 0);
    assert.equal(again.summary.errors, 0);
    assert.equal((await fs.readdir(stateDir + '/backups')).length, 1);
    await check();
  },
});

// The CLI also previews before acquiring its exclusive apply lease.
if (process.argv[3] === 'reschedule') {
  const plan = await provider.plan({ config: current(), stateDir, source: root + '/source' });
  assert.equal(plan.items.find((item) => item.id === 'schedules-remind').status, 'skipped');
}
