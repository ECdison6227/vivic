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
import { digest } from '../lib/files.js';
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
    if (scenario === 'read-only') {
      const db = new DatabaseSync(ctx.source + '/vivicloud.db');
      try { db.exec("UPDATE schedules SET prompt='给团队发信并写入文件' WHERE id='once'"); } finally { db.close(); }
      const plan = await provider.plan(ctx);
      assert.match(item(plan, 'schedules-task').message, /只允许读取.*外发与写操作须在新系统重新授权/);
      assert.equal((await applyItems(ctx, plan, 'schedules-task')).summary.errors, 0);
      const [job] = (await loadCronStore(await resolveCronStorePathAsync())).jobs;
      assert.deepEqual(job.payload.toolsAllow, ['read']);
      assert.equal(job.delivery.mode, 'none');
      return;
    }
    if (scenario === 'model-switch') {
      const configPath = ctx.source + '/config.json';
      const original = JSON.parse(await fs.readFile(configPath));
      const apply = async () => {
        ctx.config = current();
        const plan = await provider.plan(ctx);
        const result = await applyItems(ctx, plan, 'config-chat', 'secret-chat');
        assert.equal(result.summary.errors, 0, JSON.stringify(result.items));
        return plan;
      };
      await apply();
      const first = current().agents.defaults.model;
      const providerId = first.split('/')[0];
      const modelA = current().models.providers[providerId].models[0];
      original.models.chat.model = 'second';
      original.models.chat.apiKey = 'second-secret';
      await fs.writeFile(configPath, JSON.stringify(original));
      ctx.overwrite = true;
      for (const include of [false, true]) {
        ctx.includeSecrets = include;
        const plan = await apply();
        assert.match(item(plan, 'config-chat').message, /旧版有变动，未同步：对话模型.*手动选择/);
        assert.equal(item(plan, 'secret-chat').status, 'skipped');
        const cfg = current();
        assert.equal(cfg.agents.defaults.model, first);
        assert.deepEqual(cfg.models.providers[providerId].models.map((m) => m.id), ['test-chat','second']);
        assert.deepEqual(cfg.models.providers[providerId].models[0], modelA);
        const auth = await loadAuthProfileStoreWithoutExternalProfilesAsync(stateDir + '/agents/main/agent');
        assert.equal(auth.profiles[providerId + ':vivicloud'].key, 'synthetic-only');
        assert.doesNotMatch(JSON.stringify(plan), /second-secret|synthetic-only/);
      }
      delete original.models.chat;
      await fs.writeFile(configPath, JSON.stringify(original));
      assert.match(item(await apply(), 'config-chat').message, /旧版有变动，未同步：对话模型.*test-chat 已从旧版移除/);
      assert.equal(current().agents.defaults.model, first);
      return;
    }
    if (scenario === 'card-changes' || scenario === 'card-errors') {
      const stores = pluginStores({ openKeyedStoreV2: (opts) =>
        createPluginStateKeyedStoreV2('vivic-space', opts, { assertCurrent() {} }) });
      const db = new DatabaseSync(ctx.source + '/vivicloud.db');
      try {
        const apply = async () => {
          const plan = await provider.plan(ctx);
          const result = await applyItems(ctx, plan, 'cards', 'memories');
          assert.equal(result.summary.errors, 0, JSON.stringify(result.items));
          return { plan, result };
        };
        if (scenario === 'card-errors') {
          const detail = {record:{displayProps:{items:Array.from({length:72}, () => ({text:'清单',done:false}))}}};
          detail.padding = 'x'.repeat(256 * 1024 - Buffer.byteLength(JSON.stringify(detail)) - 24);
          assert(Buffer.byteLength(JSON.stringify(detail)) < 256 * 1024);
          db.prepare("UPDATE cards SET data=? WHERE id='c_todo'").run(JSON.stringify(detail));
          db.exec("UPDATE panels SET blocks='broken' WHERE id='z'; UPDATE tasks SET card='broken' WHERE id='result'");
          const {plan, result} = await apply();
          const cards = item(plan, 'cards');
          assert.match(cards.message, /c_todo.*256 KB.*备份/);
          assert.deepEqual(cards.details.failedCardIds.sort(), ['c_todo','panel:z','task:result']);
          assert(await stores.cards.lookup('c_1'));
          assert(!(await stores.cards.lookup('c_todo')));
          assert((await fs.stat(root + '/workspace/memory/imports/vivicloud/permanent.md')).isFile());
          const snapshot = new DatabaseSync(result.metadata.sourceBackup + '/vivicloud.db', {readOnly:true});
          try { assert.equal(snapshot.prepare("SELECT data FROM cards WHERE id='c_todo'").get().data, JSON.stringify(detail)); }
          finally { snapshot.close(); }
          return;
        }
        await apply();
        const before = await stores.cards.lookup('c_todo');
        const panel = await stores.cards.lookup('panel:a');
        await stores.cards.register('panel:a', { ...panel, title: '用户在大屏编辑的标题' });
        const details = JSON.parse(db.prepare("SELECT data FROM cards WHERE id='c_todo'").get().data);
        details.record.displayProps.items[0].done = true;
        db.prepare("UPDATE cards SET data=? WHERE id='c_todo'").run(JSON.stringify(details));
        db.exec("UPDATE panels SET title='新版源标题' WHERE id='a'; DELETE FROM cards WHERE id='c_1'; INSERT INTO panels SELECT 'added', title,icon,blocks,position,created_at,updated_at FROM panels WHERE id='a'");
        ctx.overwrite = true;
        const {plan} = await apply();
        const message = item(plan, 'cards').message;
        for (const id of ['c_todo','panel:a','c_1']) assert(message.includes('旧版有变动，未同步：' + id), message);
        assert.deepEqual(await stores.cards.lookup('c_todo'), before);
        assert(await stores.cards.lookup('c_1'));
        assert(await stores.cards.lookup('panel:added'));
        assert.equal((await stores.cards.lookup('panel:a')).title, '用户在大屏编辑的标题');
        assert.equal(item((await apply()).plan, 'cards').status, 'skipped');
      } finally { db.close(); }
      return;
    }
    if (scenario === 'wizard') {
      const ctx = { config: current(), stateDir, source: root + '/source', reportDir: stateDir + '/migration/test',
        includeSecrets: false, overwrite: false };
      const plan = await provider.plan(ctx);
      assert.equal(provider.deferredApply.retrySafe, true);
      assert(plan.items.filter((i) => i.status === 'planned').every((i) => i.applyPhase === 'after-promotion'));
      const staged = { ...plan, target: root + '/stage/workspace', items: plan.items.map((i) =>
        i.status === 'planned' ? { ...i, status: 'skipped', reason: 'deferred until durable onboarding promotion' } : i) };
      const stagedCtx = { ...ctx, stateDir: root + '/stage/state', reportDir: root + '/stage/state/migration/test',
        configRuntime: { current, mutateConfigFile() { assert.fail('staged config write'); } } };
      await provider.apply(stagedCtx, staged);
      const withChat = await provider.plan({ ...ctx, includeSecrets: true });
      assert.match(withChat.warnings.join(' '), /暂存阶段验证新对话模型.*openclaw migrate vivicloud/);
      const chatStage = { ...withChat, items: withChat.items.map((i) =>
        i.applyPhase === 'after-promotion' && i.status === 'planned' ? { ...i, status: 'skipped' } : i) };
      await assert.rejects(provider.apply(stagedCtx, chatStage), /openclaw migrate vivicloud/);
      await assert.rejects(fs.stat(root + '/stage'), { code: 'ENOENT' });
      await assert.rejects(fs.stat(stateDir + '/backups'), { code: 'ENOENT' });
      const durable = { ...ctx, configRuntime: { current, mutateConfigFile } };
      const applied = await provider.apply(durable, plan);
      assert.equal(applied.summary.errors, 0, JSON.stringify(applied.items.filter((i) => i.status === 'error')));
      assert((await fs.stat(applied.metadata.sourceBackup + '/vivicloud.db')).isFile());
      assert.equal((await fs.readdir(stateDir + '/vivic-migrate/receipts')).length, 1);
      assert.equal(JSON.parse(await fs.readFile(ctx.reportDir + '/report.json')).summary.errors, 0);
      const replay = await provider.apply({ ...durable, config: current() }, plan);
      assert.equal(replay.summary.errors, 0);
      assert.equal(replay.summary.migrated, 0);
      for (const item of plan.items.filter((i) => i.status === 'planned'))
        assert.equal(replay.items.find((i) => i.id === item.id).deferredCompletion, true, item.id);
      // A crash can land between the scheduler transaction and receipt rename.
      const receipts = stateDir + '/vivic-migrate/receipts';
      const file = receipts + '/' + (await fs.readdir(receipts))[0];
      const done = JSON.parse(await fs.readFile(file));
      delete done['schedules-remind'];
      delete done.schedules.remind;
      await fs.writeFile(file, JSON.stringify(done));
      const recovered = await applyItems({ ...durable, config: current() }, plan, 'schedules-remind');
      assert.equal(recovered.items[0].deferredCompletion, true);
      assert.equal(JSON.parse(await fs.readFile(file)).schedules.remind[0].id, 'daily');
      return;
    }
    if (scenario === 'explicit-agent') {
      ctx.config.agents.entries = { alice: { workspace: root + '/alice' }, bob: { workspace: root + '/bob' } };
      ctx.targetAgentId = 'bob';
      const plan = await provider.plan(ctx);
      assert.equal(plan.target, root + '/bob');
      assert.equal(plan.metadata.agentDir, stateDir + '/agents/bob/agent');
      assert.equal((await applyItems(ctx, plan, 'memories', 'schedules-remind')).summary.errors, 0);
      assert((await fs.stat(root + '/bob/memory/imports/vivicloud/permanent.md')).isFile());
      assert.equal((await loadCronStore(await resolveCronStorePathAsync())).jobs[0].agentId, 'bob');
      await assert.rejects(fs.stat(root + '/alice'), { code: 'ENOENT' });
      return;
    }
    if (scenario === 'utility') {
      await mutateConfigFile({
        base: 'runtime', afterWrite: { mode: 'auto' },
        mutate(draft) {
          draft.agents.defaults.utilityModel = 'other/shared';
          draft.agents.entries = { main: { utilityModel: { primary: 'other/local', fallbacks: ['other/fallback'] } } };
        },
      });
      ctx.config = current();
      const id = 'config-background';
      assert.equal(item(await provider.plan(ctx), id).status, 'conflict');
      ctx.overwrite = true;
      assert.equal((await applyItems(ctx, await provider.plan(ctx), id)).summary.errors, 0);
      const { defaults, entries } = current().agents;
      assert.equal(defaults.utilityModel, 'other/shared');
      assert.deepEqual(entries.main.utilityModel, { primary: 'openai/gpt-6-astra', fallbacks: ['other/fallback'] });
      assert.deepEqual(entries.main.models['openai/gpt-6-astra'].agentRuntime, { id: 'codex' });
      assert.equal(defaults.models?.['openai/gpt-6-astra'], undefined);
      const sourceConfig = JSON.parse(await fs.readFile(ctx.source + '/config.json'));
      sourceConfig.models.background = sourceConfig.models.chat;
      await fs.writeFile(ctx.source + '/config.json', JSON.stringify(sourceConfig));
      await mutateConfigFile({
        base: 'runtime', afterWrite: { mode: 'auto' },
        mutate(draft) { draft.agents.entries.main.utilityModel = { fallbacks: ['other/fallback'] }; },
      });
      ctx.config = current();
      ctx.overwrite = false;
      assert.equal(item(await provider.plan(ctx), 'secret-background').status, 'skipped');
      ctx.overwrite = true;
      const withKey = await provider.plan(ctx);
      assert.equal((await applyItems(ctx, withKey, id, 'secret-background')).summary.errors, 0);
      assert.match(item(withKey, id).message, /旧版有变动，未同步：后台模型/);
      assert.equal(current().agents.entries.main.utilityModel.primary, undefined);
      assert.deepEqual(current().agents.entries.main.utilityModel.fallbacks, ['other/fallback']);
      assert.equal(current().agents.defaults.utilityModel, 'other/shared');
      return;
    }
    if (scenario === 'deleted-schedules' || scenario === 'legacy-deleted') {
      const id = 'schedules-remind';
      const imported = await applyItems(ctx, await provider.plan(ctx), id);
      assert.equal(imported.summary.errors, 0);
      const receipts = stateDir + '/vivic-migrate/receipts';
      const receiptFile = receipts + '/' + (await fs.readdir(receipts))[0];
      const receipt = JSON.parse(await fs.readFile(receiptFile));
      assert.equal(receipt.schedules.remind[0].id, 'daily');
      const key = await resolveCronStorePathAsync();
      const store = await loadCronStore(key);
      assert.equal(receipt.schedules.remind[0].source, JSON.parse(store.jobs[0].description).scope);
      const db = new DatabaseSync(ctx.source + '/vivicloud.db');
      if (scenario === 'legacy-deleted') {
        const r = db.prepare("SELECT * FROM schedules WHERE id='daily'").get();
        const legacy = {
          id: store.jobs[0].id, agentId: 'main', name: r.title,
          description: JSON.stringify({ source: 'vivicloud', id: 'daily', urgent: true, timezone: 'Pacific/Honolulu' }),
          enabled: true, createdAtMs: r.created_at, updatedAtMs: r.updated_at,
          schedule: { kind: 'cron', expr: r.cron, tz: 'Pacific/Honolulu', staggerMs: 0 },
          deleteAfterRun: false, sessionTarget: 'main', wakeMode: 'now',
          payload: { kind: 'systemEvent', text: r.prompt }, state: { nextRunAtMs: r.next_run_at },
        };
        store.jobs = [legacy];
        await saveCronStore(key, store);
        delete receipt.schedules;
        receipt[id] = digest([legacy]);
        await fs.writeFile(receiptFile, JSON.stringify(receipt));
      }
      try { db.exec("DELETE FROM schedules WHERE id='daily'"); } finally { db.close(); }
      const review = await provider.plan(ctx);
      assert.match(item(review, id).reason, /旧版已删除.*daily.*确认后停用/);
      assert.equal((await applyItems(ctx, review, id)).summary.conflicts, 1);
      assert.equal((await loadCronStore(key)).jobs[0].enabled, true);
      ctx.overwrite = true;
      const approved = await provider.plan(ctx);
      store.jobs[0].name = '用户刚修改';
      await saveCronStore(key, store);
      assert.equal((await applyItems(ctx, approved, id)).summary.errors, 1);
      assert.equal((await applyItems(ctx, await provider.plan(ctx), id)).summary.errors, 0);
      assert.equal((await loadCronStore(key)).jobs[0].enabled, false);
      assert.equal(item(await provider.plan(ctx), id).status, 'skipped');
      store.jobs[0].description = JSON.stringify({ source: 'vivicloud', id: 'daily', scope: 'other' });
      store.jobs[0].enabled = true;
      await saveCronStore(key, store);
      assert.equal(item(await provider.plan(ctx), id).status, 'skipped');
      return;
    }
    if (scenario === 'reminder-delivery') {
      ctx.config.cron = { failureAlert: { enabled: true, channel: 'slack', to: 'channel:team' } };
      const plan = await provider.plan(ctx);
      assert.match(item(plan, 'schedules-remind').message, /仅写入主会话.*确认收件人.*daily/);
      assert.equal((await applyItems(ctx, plan, 'schedules-remind')).summary.errors, 0);
      const [job] = (await loadCronStore(await resolveCronStorePathAsync())).jobs;
      assert.equal(job.sessionTarget, 'main');
      assert.deepEqual(job.payload, { kind: 'agentTurn', message: '提醒内容', toolsAllow: [] });
      assert.deepEqual(job.delivery, { mode: 'none' });
      assert.equal(job.failureAlert, false);
      return;
    }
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
      updated.jobs[0].payload.message = '目标端修改';
      await saveCronStore(key, updated);
      assert.equal(item(await provider.plan(ctx), id).status, 'conflict');
      const approved = await provider.plan(overwrite);
      updated.jobs[0].payload.message = '确认后再次修改';
      await saveCronStore(key, updated);
      assert.equal((await applyItems(overwrite, approved, id)).summary.errors, 1);
      assert.equal((await loadCronStore(key)).jobs[0].payload.message, '确认后再次修改');
      const again = await provider.plan(overwrite);
      assert.equal((await applyItems(overwrite, again, id)).summary.errors, 0);
      assert.equal((await loadCronStore(key)).jobs[0].payload.message, '提醒内容');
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
      assert.equal(reminder.payload.message, '提醒内容');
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
