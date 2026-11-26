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

async function writeJobs(jobs, reviewed, ctx) {
  const { loadCronStore, resolveCronStorePathAsync, saveCronStore } =
    await import('openclaw/plugin-sdk/cron-store-runtime');
  const key = await resolveCronStorePathAsync(ctx.config.cron?.store);
  const store = await loadCronStore(key);
  const indexes = new Map(store.jobs.map((job, index) => [job.id, index]));
  let changed = false;
  for (const job of jobs) {
    const index = indexes.get(job.id);
    const old = store.jobs[index];
    if (isDeepStrictEqual(definition(old), definition(job))) continue;
    if (!isDeepStrictEqual(definition(old), definition(reviewed.get(job.id))) || (old && !ctx.overwrite))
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

export async function scheduleJobs(add, source, ctx, now) {
  const { data, config } = source;
  const database = ctx.config.database;
  const canInspect = (database?.families?.state?.engine ?? database?.engine) !== 'postgres';
  const agentId = ctx.stateDir
    ? ctx.targetAgentId ?? (await import('openclaw/plugin-sdk/agent-runtime')).resolveDefaultAgentId(ctx.config)
    : undefined;
  const jobId = (row) => 'vivicloud-' + digest(row.id).slice(0, 32);
  const existing = canInspect ? await previewJobs(ctx, data.schedules.map(jobId)) : new Map();
  for (const [kind, label] of [
    ['remind', '提醒'],
    ['task', '定时任务'],
  ]) {
    const rows = data.schedules.filter((row) => row.kind === kind);
    if (!canInspect) {
      add('schedules-' + kind, 'cron',
        `${label} ${rows.length} 个仅备份。当前无法只读核对 PostgreSQL 目标任务，无法确认同编号任务是否冲突`,
        [], 0);
      continue;
    }
    let expired = 0, disabled = 0, noZone = 0, project = 0;
    const jobs = [];
    for (const row of rows) {
      const zone = row.timezone || config.timezone;
      if (row.project_id != null) {
        project++;
        continue;
      }
      if (!row.cron && (!row.run_at || row.run_at <= now || row.last_run_at >= row.run_at)) {
        expired++;
        continue;
      }
      if (!row.enabled) {
        disabled++;
        continue;
      }
      if (row.cron && !validZone(zone)) {
        noZone++;
        continue;
      }
      jobs.push({
        id: jobId(row),
        agentId,
        name: row.title,
        description: JSON.stringify({
          source: 'vivicloud',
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
        sessionTarget: kind === 'task' ? 'isolated' : 'main',
        ...(kind === 'task' && { delivery: { mode: 'none' }, failureAlert: false }),
        wakeMode: 'now',
        payload:
          kind === 'task'
            ? { kind: 'agentTurn', message: row.prompt }
            : { kind: 'systemEvent', text: row.prompt },
        state: row.next_run_at > now ? { nextRunAtMs: row.next_run_at } : {},
      });
    }
    const excluded = [];
    if (project) excluded.push(project + ' 个属于项目（含回收站），旧版不会触发，仅备份');
    if (expired) excluded.push(expired + ' 个已过期');
    if (disabled) excluded.push(disabled + ' 个已停用');
    if (noZone) excluded.push(noZone + ' 个缺少有效的旧时区');
    const pending = jobs.filter((job) => !isDeepStrictEqual(definition(job), definition(existing.get(job.id))));
    // A previously imported reminder can subsequently be disabled or expire
    // in Vivic. Do not create it, or leave its earlier schedule running.
    const eligible = new Set(jobs.map((job) => job.id));
    const pauses = [];
    for (const row of rows) {
      const old = existing.get(jobId(row));
      if (!old || eligible.has(old.id)) continue;
      let origin;
      try { origin = JSON.parse(old.description); } catch { continue; }
      if (origin?.source === 'vivicloud' && origin.id === row.id)
        pauses.push({ ...definition(old), enabled: false, updatedAtMs: row.updated_at, state: {} });
    }
    const toPause = pauses.filter((job) => existing.get(job.id).enabled);
    pending.push(...toPause);
    const conflicts = pending.filter((job) => existing.has(job.id));
    const message = label + ' ' + rows.length + ' 个' +
      (excluded.length ? '，跳过：' + excluded.join('、') : '') + '，可迁 ' + jobs.length + ' 个' +
      (kind === 'task' && jobs.length ? `。其中 ${jobs.length} 个没有明确收件人，禁用自动投递` : '') +
      (conflicts.length ? `。${conflicts.length} 个同编号目标任务内容不同，需确认覆盖后更新（旧编号：${conflicts.map((job) => JSON.parse(job.description).id).join('、')}）` : '') +
      (toPause.length ? `，其中 ${toPause.length} 个以前已迁入，确认后停用` : '');
    const wanted = [...jobs, ...pauses];
    add('schedules-' + kind, 'cron', message, wanted, pending.length, () => writeJobs(wanted, existing, ctx), {
      details: { targetRevision: digest(wanted.map((job) => definition(existing.get(job.id)))) },
      ...(conflicts.length ? { action: 'update', ...(!ctx.overwrite && { status: 'conflict', reason: message }) } : {}),
    });
  }
}
