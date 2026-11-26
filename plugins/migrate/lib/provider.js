import * as fs from 'node:fs/promises';
import path from 'node:path';
import {
  atomicFile,
  backupSource,
  canonical,
  contains,
  digest,
  fail,
  json,
  MigrationError,
  readDatabase,
  readJson,
  safePath,
  stat,
  walk,
} from './files.js';
import { inventory, sourcePath, tableNames } from './source.js';
import { restoreMemoryReceipt, workspaceJobs } from './workspace.js';
import { restoreScheduleReceipt, scheduleJobs } from './schedules.js';
import { spaceJob } from './space.js';
import { configJobs } from './config.js';

const pair = '需要重新扫码配对手机';
const wizardModelHint = '首次设置向导需要在暂存阶段验证新对话模型。要同时切换对话模型，请先完成设置，再运行 openclaw migrate vivicloud。';
function summary(items) {
  const count = (status) => items.filter((item) => item.status === status).length;
  return {
    total: items.length,
    planned: count('planned'),
    migrated: count('migrated'),
    skipped: count('skipped'),
    conflicts: count('conflict'),
    errors: count('error'),
    sensitive: items.filter((i) => i.sensitive).length,
  };
}
async function collect(source, ctx, targets, done = {}) {
  const jobs = new Map();
  function add(id, kind, message, data, count, write, options = {}) {
    const item = {
      id,
      kind,
      action: kind === 'manual' ? 'manual' : kind === 'archive' ? 'archive' : 'create',
      message,
      status: count ? 'planned' : 'skipped',
      ...(write && { applyPhase: 'after-promotion' }),
      ...options,
      details: { ...options.details, revision: digest(data) },
    };
    jobs.set(id, { item, write });
  }
  const now = Date.now();
  await workspaceJobs(add, source, targets, now, done);
  await scheduleJobs(add, source, ctx, now, done);
  await spaceJob(add, source, ctx, now);
  configJobs(add, source, ctx, targets);
  const ignored = Object.entries(source.ignored).map(
    ([key, n]) =>
      (key === 'tasks' ? '任务运行记录' : Object.hasOwn(tableNames, key) ? tableNames[key] : key) +
      ' ' +
      n +
      ' 条',
  );
  if (source.data.projects.length) ignored.push('旧项目设置 ' + source.data.projects.length + ' 个');
  add('manual-records', 'manual', '未迁移：' + [...ignored, pair].join('、'), null, 0);
  return jobs;
}

// The standalone snapshot script only needs source counts, with no host
// registration, state-owner acquisition, config loading or target access.
export async function sourcePlan(source) {
  const data = await inventory(sourcePath(source));
  return [...(await collect(data, { config: {} }, {})).values()].map((job) => job.item);
}

async function restoreLegacyReceipts(done, targets, source) {
  const memories = done.memories && !done.memoryFiles;
  const schedules = ['task', 'remind'].some((kind) => done['schedules-' + kind] && !done.schedules?.[kind]);
  if ((!memories && !schedules) || !done.backup?.path) return;
  const root = path.join(targets.stateDir, 'backups');
  if (!contains(root, done.backup.path)) return;
  const backup = await safePath(targets.stateDir, path.relative(targets.stateDir, done.backup.path));
  const info = await stat(backup);
  if (!info?.isDirectory()) return;
  const file = await safePath(backup, 'vivicloud.db');
  if (!(await stat(file))?.isFile()) return;
  const config = schedules && await readJson(await safePath(backup, 'config.json'), {});
  await readDatabase(file, (db) => {
    const table = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?");
    if (memories && table.get('memories'))
      restoreMemoryReceipt(done, db.prepare('SELECT * FROM memories ORDER BY 1').all(), info.mtimeMs);
    if (schedules && table.get('schedules'))
      restoreScheduleReceipt(done, db.prepare('SELECT * FROM schedules ORDER BY 1').all(), config,
        info.mtimeMs, targets.agentId, digest(source));
  });
}

async function context(ctx, resolveTargets) {
  const source = await canonical(sourcePath(ctx.source));
  const targets = { ...(await resolveTargets(ctx)) };
  for (const key of ['workspaceDir', 'stateDir', 'agentDir']) {
    targets[key] = await canonical(targets[key]);
    if (contains(source, targets[key]) || contains(targets[key], source))
      fail('旧资料目录与新系统目录重叠，请选择分开的目录。');
  }
  const scope = digest([source, targets.workspaceDir, targets.agentDir]);
  const ledger = await safePath(targets.stateDir, 'vivic-migrate/receipts/' + scope + '.json');
  const done = await readJson(ledger, {});
  // A missing or damaged R1 backup cannot authorize cleanup. Keep the old
  // aggregate receipt and let the affected preview items explain the gap.
  try { await restoreLegacyReceipts(done, targets, source); } catch {}
  return { source, targets, done, ledger };
}

async function backupRevision(source) {
  const files = await walk(source);
  return digest(
    files.filter(({ rel }) => !rel.endsWith('-shm')).map(({ rel, info }) => [rel, info.size, info.mtimeMs]),
  );
}

function completedItem(item, done, current) {
  // A source receipt cannot certify the contents of a mutable target schedule.
  if (item.kind === 'cron' && !(current?.status === 'skipped' && current.details.revision === item.details.revision))
    return item;
  if ((current ?? item).details.modelChange || (current ?? item).details.needsRemoval) return item;
  if (['planned', 'conflict'].includes(item.status) && done[item.id] === item.details.revision)
    return { ...item, status: 'skipped', deferredCompletion: true, reason: item.message + '。已经迁移，跳过。' };
  return item;
}
async function hasBackup(targets, done, revision) {
  return (
    done.backup?.revision === revision &&
    contains(path.join(targets.stateDir, 'backups'), done.backup.path) &&
    (await stat(done.backup.path))?.isDirectory()
  );
}

async function plan(ctx, resolveTargets) {
  const { source, targets, done } = await context(ctx, resolveTargets);
  const jobs = await collect(await inventory(source), { ...ctx, source }, targets, done);
  const revision = await backupRevision(source);
  const backupExists = await hasBackup(targets, done, revision);
  const items = [
    {
      id: 'backup',
      kind: 'archive',
      source: path.join(source, 'vivicloud.db'),
      action: 'archive',
      applyPhase: 'after-promotion',
      status: backupExists ? 'skipped' : 'planned',
      message: backupExists ? '这份旧资料已有完整备份' : '先完整备份旧资料，包括原有密钥和附件',
      details: { revision },
    },
  ];
  for (const { item } of jobs.values()) items.push(completedItem(item, done));
  // The wizard verifies a newly selected chat model before promotion. Credentials
  // and model selection must follow the mandatory durable source backup.
  const chatSwitch = items.find((i) => ['config-chat', 'secret-chat'].includes(i.id) &&
    i.status === 'planned' && i.details.modelChange);
  if (chatSwitch) chatSwitch.applyPhase = 'before-promotion';
  const nextSteps = [pair];
  if (jobs.get('schedules-task')?.item.status === 'planned')
    nextSteps.push('若定时任务提示尚未选择模型账户，请在 OpenClaw 的自动化设置中为任务选择账户。');
  return {
    providerId: 'vivicloud',
    source,
    target: targets.workspaceDir,
    summary: summary(items),
    items,
    warnings: chatSwitch ? [wizardModelHint] : [],
    nextSteps,
    metadata: { agentDir: targets.agentDir, stateIdentity: digest(targets.stateDir) },
  };
}

function errorItem(item, error) {
  // SQLite, config and JSON parser errors can contain pieces of private source
  // text. Only forward messages that the migration itself wrote for the user.
  return {
    ...item,
    status: 'error',
    reason:
      error instanceof MigrationError
        ? error.message
        : '未能迁移这一项，请检查资料格式、目标目录或宿主存储是否可用。',
  };
}

async function apply(ctx, reviewed, resolveTargets) {
  const { source, targets, done, ledger } = await context(ctx, resolveTargets);
  if (
    reviewed.providerId !== 'vivicloud' ||
    reviewed.source !== source ||
    reviewed.target !== targets.workspaceDir ||
    reviewed.metadata?.agentDir !== targets.agentDir ||
    (reviewed.metadata.stateIdentity && reviewed.metadata.stateIdentity !== digest(targets.stateDir))
  )
    fail('本次的来源或目标与确认时不同，请重新预览。');
  const saveReceipt = () => atomicFile(ledger, (tmp) => fs.writeFile(tmp, json(done), { mode: 0o600 }), true);
  const results = [];
  let sourceBackup = done.backup?.path;
  // A caller can retry an already confirmed plan after losing the result.
  // Recheck receipts under the CLI's exclusive state ownership as well.
  const items = [];
  let currentJobs;
  for (const item of reviewed.items) {
    if (
      item.id === 'backup' &&
      item.status === 'planned' &&
      (await hasBackup(targets, done, item.details.revision))
    )
      items.push({ ...item, status: 'skipped', deferredCompletion: true, message: '这份旧资料已有完整备份' });
    else {
      if ((item.kind === 'cron' || item.details?.modelChange || item.details?.needsRemoval) &&
          item.status === 'planned' && done[item.id] === item.details.revision)
        currentJobs ??= await collect(await inventory(source), { ...ctx, source }, targets, done);
      items.push(completedItem(item, done, currentJobs?.get(item.id)?.item));
    }
  }
  if (items.some((i) => i.status === 'planned')) {
    ctx.signal?.throwIfAborted();
    // Required even for --item and --no-backup: the CLI backup covers the
    // OpenClaw target, whereas this snapshot protects the entire Vivic source.
    const revision = await backupRevision(source);
    try {
      sourceBackup = await backupSource(source, targets.stateDir);
    } catch (error) {
      if (error instanceof MigrationError) throw error;
      fail('完整备份失败，尚未搬入任何资料。请检查源文件和备份目录的可用空间。');
    }
    done.backup = { revision, path: sourceBackup };
    await saveReceipt();
    const jobs = await collect(await inventory(sourceBackup), { ...ctx, source }, targets, done);
    for (const item of items) {
      ctx.signal?.throwIfAborted();
      if (item.id === 'backup') {
        results.push({ ...item, status: 'migrated', message: '旧资料已完整备份', target: sourceBackup });
        continue;
      }
      if (item.status !== 'planned') {
        results.push(item);
        continue;
      }
      const job = jobs.get(item.id);
      // A previous activation may have committed the cron store immediately
      // before losing its receipt. Reconcile only the exact reviewed definition.
      const alreadyScheduled = item.kind === 'cron' && job?.item.details.targetMatches;
      if (!job || job.item.details.revision !== item.details?.revision ||
          (!alreadyScheduled && (job.item.details.targetRevision !== item.details?.targetRevision || job.item.status !== 'planned'))) {
        results.push(errorItem(item, new MigrationError('这项资料或迁移条件在确认后有变动，请重新预览。')));
        continue;
      }
      try {
        const changed = await job.write(saveReceipt);
        done[item.id] = item.details.revision;
        await saveReceipt();
        results.push({
          ...item,
          status: changed ? 'migrated' : 'skipped',
          ...(!changed && { deferredCompletion: true }),
          message: item.message + (changed ? '。已完成。' : '。已经迁移，跳过。'),
        });
      } catch (error) {
        results.push(errorItem(item, error));
      }
    }
  } else results.push(...items);
  const result = {
    ...reviewed,
    items: results,
    summary: summary(results),
    backupPath: ctx.backupPath,
    metadata: { ...reviewed.metadata, sourceBackup },
    reportDir: ctx.reportDir,
  };
  if (ctx.reportDir) {
    const dir = await safePath(targets.stateDir, path.relative(targets.stateDir, ctx.reportDir));
    await atomicFile(
      await safePath(dir, 'report.json'),
      (tmp) => fs.writeFile(tmp, json(result), { mode: 0o600 }),
      true,
    );
    const lines = [
      '# Vivic 迁移结果',
      '',
      ...results.map((i) => '- ' + (i.reason || i.message)),
      '',
      ...reviewed.nextSteps,
      '',
    ];
    await atomicFile(
      await safePath(dir, 'summary.md'),
      (tmp) => fs.writeFile(tmp, lines.join('\n'), { mode: 0o600 }),
      true,
    );
  }
  return result;
}
export function buildProvider(resolveTargets, runtime) {
  return {
    id: 'vivicloud',
    label: '旧版 Vivic',
    deferredApply: { retrySafe: true },
    description: '搬入记忆、提醒、大屏卡片和个人资料。',
    async detect(ctx) {
      const source = sourcePath(ctx.source);
      const found = Boolean((await stat(path.join(source, 'vivicloud.db')))?.isFile());
      return {
        found,
        source,
        label: '旧版 Vivic',
        confidence: found ? 'high' : 'low',
        message: found ? '找到了旧版 Vivic 的资料。' : '没有找到旧版 Vivic 的资料。',
      };
    },
    async plan(ctx) {
      try {
        return await plan({ ...ctx, runtime: ctx.runtime ?? runtime }, resolveTargets);
      } catch (error) {
        if (error instanceof MigrationError) throw error;
        fail('无法生成迁移计划，请检查旧资料和目标目录是否可读、资料格式是否完整。');
      }
    },
    async apply(ctx, reviewed) {
      const active = { ...ctx, runtime: ctx.runtime ?? runtime };
      const selection = reviewed ?? (await plan(active, resolveTargets));
      if (ctx.dryRun) return selection;
      // The setup host projects the reviewed plan into staging and skips all
      // after-promotion writes. This phase needs no plugin-owned artifacts.
      if (ctx.configRuntime && selection.metadata?.stateIdentity &&
          selection.metadata.stateIdentity !== digest(await canonical(ctx.stateDir))) {
        if (selection.items.some((i) => i.status === 'planned')) fail(wizardModelHint);
        return selection;
      }
      if (active.runtime?.config && !active.configRuntime) {
        const { withCachedMigrationConfigRuntime } = await import('openclaw/plugin-sdk/migration-runtime');
        active.runtime = withCachedMigrationConfigRuntime(active.runtime, ctx.config);
      }
      return apply(active, selection, resolveTargets);
    },
  };
}
