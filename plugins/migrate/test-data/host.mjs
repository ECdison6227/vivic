// Resolve the installed host SDK in the same way as the Voice workspace tests.
await import('../../voice/scripts/local-sdk.mjs');
const { default: entry } = await import('../index.js');
const { mutateConfigFile } = await import('openclaw/plugin-sdk/config-mutation');
const { runWithLocalStateOwner } = await import('openclaw/plugin-sdk/cli-state-owner');
const { loadCronStore, resolveCronStorePathAsync } = await import('openclaw/plugin-sdk/cron-store-runtime');
const { loadAuthProfileStoreWithoutExternalProfilesAsync } =
  await import('openclaw/plugin-sdk/agent-runtime');
const { createPluginStateKeyedStoreV2 } = await import('openclaw/plugin-sdk/plugin-state-store-runtime');
import assert from 'node:assert/strict';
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
    const noSecrets = await provider.plan({ ...ctx, includeSecrets: false });
    assert.equal(noSecrets.items.find((i) => i.id === 'secret-chat').status, 'skipped');
    const plan = await provider.plan(ctx);
    assert.doesNotMatch(JSON.stringify(plan), /synthetic-only|聊天内容|合成用户|encrypted-totp/);
    const result = await provider.apply(ctx, plan);
    assert.equal(result.summary.errors, 0, JSON.stringify(result.items.filter((i) => i.status === 'error')));
    const { listMemoryFiles } = await import('openclaw/plugin-sdk/memory-core-host-runtime-files');
    const indexed = await listMemoryFiles(root + '/workspace');
    assert(indexed.some((p) => p.endsWith('/memory/imports/vivicloud/future.md')));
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
