import { digest } from './files.js';
import { validZone } from './workspace.js';

export function scheduleJobs(add, source, ctx, now) {
  const { data, config } = source;
  const inactive = new Set(data.projects.filter((p) => p.deleted_at != null || p.archived).map((p) => p.id));
  for (const [kind, label] of [
    ['remind', '提醒'],
    ['task', '定时任务'],
  ]) {
    const rows = data.schedules.filter((row) => row.kind === kind);
    let expired = 0,
      disabled = 0,
      noZone = 0;
    const jobs = [];
    for (const row of rows) {
      const zone = row.timezone || config.timezone;
      if (!row.cron && (!row.run_at || row.run_at <= now || row.last_run_at >= row.run_at)) {
        expired++;
        continue;
      }
      if (!row.enabled || inactive.has(row.project_id)) {
        disabled++;
        continue;
      }
      if (row.cron && !validZone(zone)) {
        noZone++;
        continue;
      }
      jobs.push({
        id: 'vivicloud-' + digest(row.id).slice(0, 32),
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
        wakeMode: 'now',
        payload:
          kind === 'task'
            ? { kind: 'agentTurn', message: row.prompt }
            : { kind: 'systemEvent', text: row.prompt },
        state: row.next_run_at > now ? { nextRunAtMs: row.next_run_at } : {},
      });
    }
    const excluded = [];
    if (expired) excluded.push(expired + ' 个已过期');
    if (disabled) excluded.push(disabled + ' 个已停用');
    if (noZone) excluded.push(noZone + ' 个缺少有效的旧时区');
    const message =
      label +
      ' ' +
      rows.length +
      ' 个' +
      (excluded.length ? '，其中' + excluded.join('、') + '，跳过这些项目' : '') +
      '，可迁 ' +
      jobs.length +
      ' 个';
    add('schedules-' + kind, 'cron', message, jobs, jobs.length, async () => {
      const { loadCronStore, resolveCronStorePathAsync, saveCronStore } =
        await import('openclaw/plugin-sdk/cron-store-runtime');
      const { resolveDefaultAgentId } = await import('openclaw/plugin-sdk/agent-runtime');
      const key = await resolveCronStorePathAsync(ctx.config.cron?.store);
      const store = await loadCronStore(key);
      const existing = new Set(store.jobs.map((job) => job.id));
      const fresh = jobs.filter(
        (job) =>
          !existing.has(job.id) && (job.schedule.kind !== 'at' || Date.parse(job.schedule.at) > Date.now()),
      );
      if (!fresh.length) return false;
      const agentId = ctx.targetAgentId ?? resolveDefaultAgentId(ctx.config);
      store.jobs.push(...fresh.map((job) => ({ ...job, agentId })));
      await saveCronStore(key, store);
      return true;
    });
  }
}
