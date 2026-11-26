import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { digest, fail, readDatabase, safePath, stat } from './files.js';
import { validZone } from './workspace.js';

// Runtime progress belongs to the scheduler. Only compare persisted configuration.
function definition(job) {
  if (!job) return null;
  const { state, updatedAtMs, runtimeAuthority, runtimeAuthorityRecoveryRequired, ...config } = job;
  return config;
}

async function previewJobs(ctx, ids) {
  const existing = new Map();
  if (!ctx.stateDir || !ids.length) return existing; // The standalone inventory has no target.
  const file = await safePath(ctx.stateDir, 'state/openclaw.sqlite');
  if (!(await stat(file))) return existing;
  // The public loadCronStore can create or repair state and requires a writer.
  // Read only the reviewed ids in the selected SQLite partition during preview.
  const { resolveCronStorePathAsync } = await import('openclaw/plugin-sdk/cron-store-runtime');
  const selected = await resolveCronStorePathAsync(ctx.config.cron?.store);
  await readDatabase(file, (db) => {
    const table = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?");
    if (!table.get('cron_jobs')) return;
    let key = selected;
    if (selected === path.join(ctx.stateDir, 'cron/jobs.json') && table.get('config_machine_state')) {
      const binding = db.prepare("SELECT value_json FROM config_machine_state WHERE state_key='cron.defaultStoreKey'").get();
      if (binding) key = JSON.parse(binding.value_json);
    }
    const lookup = db.prepare('SELECT job_json FROM cron_jobs WHERE store_key=? AND job_id=?');
    for (const id of ids) {
      const row = lookup.get(key, id);
      if (row) existing.set(id, JSON.parse(row.job_json));
    }
  });
  return existing;
}

async function writeJobs(operations, reviewed, ctx, agentId, scope) {
  const { loadCronStore, resolveCronStorePathAsync, saveCronStore } =
    await import('openclaw/plugin-sdk/cron-store-runtime');
  const key = await resolveCronStorePathAsync(ctx.config.cron?.store);
  const store = await loadCronStore(key);
  const indexes = new Map(store.jobs.map((job, index) => [job.id, index]));
  let changed = false;
  for (const { job, oldId, sourceId, receipt } of operations) {
    const index = indexes.get(oldId);
    const old = store.jobs[index];
    if ((old && !belongsTo(old, agentId, scope, sourceId, receipt)) ||
        (oldId !== job.id && indexes.has(job.id))) fail('已有任务的来源或目标助手不符，已保留原任务。');
    if (isDeepStrictEqual(definition(old), definition(job))) continue;
    if (!isDeepStrictEqual(definition(old), definition(reviewed.get(oldId))) || (old && !ctx.overwrite))
      fail('目标任务在确认后有变动，请重新预览。');
    if (job.enabled && job.schedule.kind === 'at' && Date.parse(job.schedule.at) <= Date.now())
      fail('任务在确认后已过期，请重新预览。');
    if (old) {
      // A schedule edit must drop the old pending tick, even when there is no
      // next occurrence in the source. Keep run history for the same job id.
      const state = { ...old.state };
      if (!job.enabled || !isDeepStrictEqual(old.schedule, job.schedule)) {
        delete state.nextRunAtMs;
        delete state.startupCatchupAtMs;
        delete state.pacedNextRunAtMs;
        delete state.forcePreservedNextRunAtMs;
        Object.assign(state, job.state);
      }
      store.jobs[index] = { ...job, state };
    } else store.jobs.push(job);
    changed = true;
  }
  if (changed) await saveCronStore(key, store);
  return changed;
}

const legacyId = (id) => 'vivicloud-' + digest(id).slice(0, 32);
const scopedId = (id, agentId, scope) => 'vivicloud-' + digest([scope, agentId, id]).slice(0, 32);

function belongsTo(job, agentId, scope, sourceId, receipt) {
  let origin;
  try { origin = JSON.parse(job.description); } catch { return false; }
  if (job.agentId !== agentId || origin?.source !== 'vivicloud' || origin.id !== sourceId) return false;
  if (origin.scope === scope) return true;
  return !origin.scope && job.id === legacyId(sourceId) && receipt?.source === scope &&
    receipt.legacyCreatedAtMs !== undefined && job.createdAtMs === receipt.legacyCreatedAtMs;
}

function skipReason(row, zone, now) {
  if (row.project_id != null) return 'project';
  if (!row.cron && (!row.run_at || row.run_at <= now || row.last_run_at >= row.run_at)) return 'expired';
  if (!row.enabled) return 'disabled';
  if (row.cron && !validZone(zone)) return 'noZone';
}

function scheduledTask(row, zone, now, agentId, originScope) {
  return {
    id: originScope ? scopedId(row.id, agentId, originScope) : legacyId(row.id),
    agentId,
    name: row.title,
    description: JSON.stringify({
      source: 'vivicloud',
      scope: originScope,
      id: row.id,
      urgent: Boolean(row.urgent),
      timezone: zone ?? null,
    }),
    enabled: true,
    createdAtMs: row.created_at,
    updatedAtMs: row.updated_at,
    schedule: row.cron
      ? { kind: 'cron', expr: row.cron, tz: zone, staggerMs: 0 }
      : { kind: 'at', at: new Date(row.run_at).toISOString() },
    deleteAfterRun: !row.cron,
    sessionTarget: 'isolated',
    delivery: { mode: 'none' },
    failureAlert: false,
    wakeMode: 'now',
    payload: { kind: 'agentTurn', message: row.prompt, toolsAllow: ['read'] },
    state: row.next_run_at > now ? { nextRunAtMs: row.next_run_at } : {},
  };
}

// R1 recorded only a digest of the ordered batch. A sealed source snapshot
// can identify its members if reconstructing the old definitions verifies it.
export function restoreScheduleReceipt(done, rows, config, now, agentId, scope) {
  for (const kind of ['remind', 'task']) {
    if (!done['schedules-' + kind] || done.schedules?.[kind]) continue;
    const jobs = [], records = [];
    for (const row of rows.filter((r) => r.kind === kind)) {
      const zone = row.timezone || config.timezone;
      if (skipReason(row, zone, now)) continue;
      const job = scheduledTask(row, zone, now, agentId, undefined);
      delete job.payload.toolsAllow;
      if (kind === 'remind') {
        job.sessionTarget = 'main';
        delete job.delivery;
        delete job.failureAlert;
        job.payload = { kind: 'systemEvent', text: row.prompt };
      }
      jobs.push(job);
      records.push({ source: scope, id: row.id, legacyCreatedAtMs: job.createdAtMs });
    }
    if (digest(jobs) === done['schedules-' + kind]) (done.schedules ??= {})[kind] = records;
  }
}

export async function scheduleJobs(add, source, ctx, now, done) {
  const { data, config } = source;
  const database = ctx.config.database;
  const canInspect = (database?.families?.state?.engine ?? database?.engine) !== 'postgres';
  const agentId = ctx.stateDir
    ? ctx.targetAgentId ?? (await import('openclaw/plugin-sdk/agent-runtime')).resolveDefaultAgentId(ctx.config)
    : undefined;
  const originScope = digest(ctx.source ?? source.root);
  const prior = done.schedules ?? {};
  const currentIds = new Set(data.schedules.map((r) => r.id));
  const keys = [...currentIds, ...Object.values(prior).flat().map((r) => r.id)];
  const existing = canInspect ? await previewJobs(ctx, keys.flatMap((id) =>
    [scopedId(id, agentId, originScope), legacyId(id)])) : new Map();
  for (const [kind, label] of [['remind', '提醒'], ['task', '定时任务']]) {
    const rows = data.schedules.filter((row) => row.kind === kind);
    const receipts = new Map((prior[kind] ?? []).filter((r) => r.source === originScope).map((r) => [r.id, r]));
    const removed = [...receipts.values()].filter((r) => !currentIds.has(r.id));
    const eligible = rows.filter((row) => !skipReason(row, row.timezone || config.timezone, now));
    const reminders = kind === 'remind' && rows.length
      ? '。提醒未迁入：此版本的自动化没有只把原文写入本地会话的提醒，使用主会话事件会调用模型。' +
        '请在旧版提醒列表或备份数据库 schedules 表中按旧编号核对原文、时间、时区和重复规则，在本地日历或提醒事项中手动重建（旧编号：' +
        rows.map((r) => r.id).join('、') + '）' : '';
    if (!canInspect) {
      add('schedules-' + kind, 'cron',
        `${label} ${rows.length} 个仅备份。当前无法只读核对 PostgreSQL 目标任务，无法确认同编号任务是否冲突` + reminders,
        [], 0, undefined, { details: { requiresSourceBackup: rows.length > 0 } });
      continue;
    }

    const jobs = kind === 'task' ? eligible.map((row) =>
      scheduledTask(row, row.timezone || config.timezone, now, agentId, originScope)) : [];
    const desired = new Map(jobs.map((job) => [job.id, job]));
    const operations = [], foreign = [], unverified = [];
    for (const row of [...rows, ...removed]) {
      const id = scopedId(row.id, agentId, originScope);
      const current = existing.get(id), old = existing.get(legacyId(row.id));
      const receipt = receipts.get(row.id);
      const owns = (job) => job && belongsTo(job, agentId, originScope, row.id, receipt);
      const op = (job, oldId) => operations.push({ job, oldId, sourceId: row.id, receipt });
      const pause = (job) => op({ ...definition(job), enabled: false, state: {} }, job.id);
      const wanted = desired.get(id);
      if (old && old.agentId === agentId && !owns(old)) {
        // R1 ids were shared by every source. Without a verified receipt an
        // unscoped timer might already be this row; don't silently duplicate it.
        let origin;
        try { origin = JSON.parse(old.description); } catch {}
        if (origin?.source === 'vivicloud' && origin.id === row.id && !origin.scope) {
          unverified.push(row.id);
          continue;
        }
      }
      if (current && !owns(current)) {
        foreign.push(row.id);
        continue;
      }
      if (wanted) {
        // Rekey a verified pre-R4 job in the same scheduler transaction,
        // retaining its execution history without leaving a second timer.
        op(wanted, !current && owns(old) ? old.id : id);
      } else if (current) pause(current);
      if ((!wanted || current) && owns(old)) pause(old);
    }
    const pending = operations.filter(({ job, oldId }) =>
      !isDeepStrictEqual(definition(job), definition(existing.get(oldId))));
    const conflicts = pending.filter(({ oldId }) => existing.has(oldId));
    const toPause = conflicts.filter(({ job }) => !job.enabled);
    const skipped = { project: 0, expired: 0, disabled: 0, noZone: 0 };
    for (const row of rows) {
      const reason = skipReason(row, row.timezone || config.timezone, now);
      if (reason) skipped[reason]++;
    }
    const { project, expired, disabled, noZone } = skipped;
    const excluded = [];
    if (project) excluded.push(project + ' 个属于项目（含回收站），旧版不会触发，仅备份');
    if (expired) excluded.push(expired + ' 个已过期');
    if (disabled) excluded.push(disabled + ' 个已停用');
    if (noZone) excluded.push(noZone + ' 个缺少有效的旧时区');
    const message = label + ' ' + rows.length + ' 个' +
      (excluded.length ? '，跳过：' + excluded.join('、') : '') + '，可迁 ' + jobs.length + ' 个' + reminders +
      (jobs.length ? `。其中 ${jobs.length} 个没有明确收件人，禁用自动投递。任务默认只允许读取文件，外发与写操作须在新系统重新授权，外发前须确认收件人（旧编号：${eligible.map((r) => r.id).join('、')}）` : '') +
      (removed.length ? `。旧版已删除（旧编号：${removed.map((r) => r.id).join('、')}）` : '') +
      (done['schedules-' + kind] && !prior[kind] ? '。旧回执与可用备份无法核对，已从旧版删除的编号须手动核对' : '') +
      (conflicts.length ? `。${conflicts.length} 个同编号目标任务内容不同，需确认覆盖后更新（旧编号：${conflicts.map((op) => op.sourceId).join('、')}）` : '') +
      (toPause.length ? `，其中 ${toPause.length} 个以前已迁入，确认后停用` : '') +
      (foreign.length ? '。已有任务的来源或目标助手不符，不能覆盖，请在自动化设置中核对（旧编号：' + foreign.join('、') + '）' : '') +
      (unverified.length ? '。前版任务缺少可核实的来源，请先在自动化设置中核对（旧编号：' + unverified.join('、') + '）' : '');
    const missingReceipt = eligible.some((row) => kind === 'task' && !receipts.has(row.id));
    add('schedules-' + kind, 'cron', message, operations.map((op) => op.job), pending.length || missingReceipt, async () => {
      const changed = await writeJobs(operations, existing, ctx, agentId, originScope);
      for (const row of eligible) {
        if (kind === 'task') receipts.set(row.id, { source: originScope, id: row.id });
      }
      (done.schedules ??= {})[kind] = [...receipts.values()];
      return changed;
    }, {
      details: { targetRevision: digest(operations.map(({ oldId }) => definition(existing.get(oldId)))),
        targetMatches: !pending.length && !foreign.length && !unverified.length, requiresSourceBackup: Boolean(reminders) },
      ...(conflicts.length ? { action: 'update' } : {}),
      ...(foreign.length || unverified.length || (conflicts.length && !ctx.overwrite) ? { status: 'conflict', reason: message } : {}),
    });
  }
}
