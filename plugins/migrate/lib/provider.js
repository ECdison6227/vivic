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
  runtimeFile,
  readJson,
  safePath,
  stat,
  walk,
} from './files.js';
import { inventory, sourcePath, tableNames } from './source.js';
import { workspaceJobs } from './workspace.js';
import { restoreScheduleReceipt, scheduleJobs } from './schedules.js';
import { spaceJob } from './space.js';
import { configJobs, rememberModel } from './config.js';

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
async function collect(source, ctx, targets, done = {}, now = Date.now()) {
  const jobs = new Map();
  function add(id, kind, message, data, count, write, { baseline, modelRef, legacyRevision, ...options } = {}) {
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
    jobs.set(id, { item, write, baseline, modelRef, legacyRevision });
  }
  await workspaceJobs(add, source, targets, now, done);
  await scheduleJobs(add, source, ctx, now, done);
  await spaceJob(add, source, ctx, now, undefined, done);
  configJobs(add, source, ctx, targets, done);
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
  const backup = backupItem(data.root, await backupInventory(data.root), false);
  const jobs = await collect(data, { config: {} }, {});
  return [backup, ...Array.from(jobs.values(), (job) => job.item)];
}

async function restoreLegacyReceipts(done, targets, source) {
  const groups = ['memories', 'meetings', 'conversations', 'cards'].filter((id) => done[id] && !done.records?.[id]);
  const slots = ['chat', 'background'].filter((s) => !done.modelSlots?.[s] && (done['config-' + s] || done['secret-' + s]));
  const schedules = ['task', 'remind'].some((kind) => done['schedules-' + kind] && !done.schedules?.[kind]);
  const skills = done.skills && !done.skillNames;
  if ((!groups.length && !slots.length && !schedules && !skills) || !done.backup?.path) return;
  const root = path.join(targets.stateDir, 'backups');
  if (!contains(root, done.backup.path)) return;
  const backup = await safePath(targets.stateDir, path.relative(targets.stateDir, done.backup.path));
  const info = await stat(backup);
  if (!info?.isDirectory()) return;
  const snapshot = await inventory(backup);
  if (schedules) restoreScheduleReceipt(done, snapshot.data.schedules, snapshot.config,
    info.mtimeMs, targets.agentId, digest(source));
  if (!groups.length && !slots.length && !skills) return;
  const jobs = await collect(snapshot, { config: {}, source }, {}, {}, info.mtimeMs);
  if (skills && jobs.get('skills').item.details.revision === done.skills)
    done.skillNames = Object.fromEntries(jobs.get('skills').baseline);
  for (const group of groups) {
    const job = jobs.get(group);
    if (job?.baseline && job.item.details.revision === done[group])
      (done.records ??= {})[group] = Object.fromEntries(job.baseline);
  }
  for (const slot of slots) {
    const config = jobs.get('config-' + slot), secret = jobs.get('secret-' + slot);
    const matches = (job, revision) => revision && job &&
      (job.item.details.revision === revision || job.legacyRevision === revision);
    if (config?.modelRef && (matches(config, done['config-' + slot]) || matches(secret, done['secret-' + slot])))
      rememberModel(done, slot, config.modelRef, done['config-' + slot] ?? config.item.details.revision);
  }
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
  // An unreadable old backup cannot establish which individual rows were
  // imported. Keep the aggregate receipt so the preview reports the gap.
  try { await restoreLegacyReceipts(done, targets, source); } catch {}
  return { source, targets, done, ledger };
}

async function backupInventory(source) {
  const files = await walk(source);
  const revision = digest(
    files.filter(({ rel }) => !rel.endsWith('-shm')).map(({ rel, info }) => [rel, info.size, info.mtimeMs]),
  );
  return { revision, skippedRuntimeFiles: files.filter(({ info }) => runtimeFile(info)).map(({ rel }) => rel) };
}

function backupMessage(message, skipped) {
  return message + (skipped.length ? '。跳过运行时通信文件：' + skipped.join('、') : '');
}

function backupItem(source, details, exists) {
  return {
    id: 'backup', kind: 'archive', source: path.join(source, 'vivicloud.db'),
    action: 'archive', applyPhase: 'after-promotion', status: exists ? 'skipped' : 'planned',
    message: backupMessage(exists ? '这份旧资料已有完整备份' : '先完整备份旧资料，包括原有密钥和附件', details.skippedRuntimeFiles),
    details,
  };
}

function completedItem(item, done, current) {
  if (current && (item.details.revision !== current.details.revision ||
      (item.kind !== 'cron' && item.details.targetRevision !== current.details.targetRevision)))
    return errorItem(item, new MigrationError('来源或目标已变动，请重新预览逐条迁移清单。'));
  // Cron jobs and skill files need a fresh target check even with a source receipt.
  if (['cron', 'skill'].includes(item.kind) && !(current?.status === 'skipped' && current.details.revision === item.details.revision))
    return item;
  if ((current ?? item).details.modelChange) return item;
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
  const details = await backupInventory(source);
  const items = [backupItem(source, details, await hasBackup(targets, done, details.revision))];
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
      items.push({ ...item, status: 'skipped', deferredCompletion: true,
        message: backupMessage('这份旧资料已有完整备份', done.backup.skippedRuntimeFiles ?? []) });
    else {
      if ((['cron', 'skill'].includes(item.kind) || item.details?.modelChange || done.records?.[item.id] ||
          /^(config|secret)-(chat|background)$/.test(item.id)) &&
          item.status === 'planned' && done[item.id] === item.details.revision)
        currentJobs ??= await collect(await inventory(source), { ...ctx, source }, targets, done);
      items.push(completedItem(item, done, item.status === 'planned' ? currentJobs?.get(item.id)?.item : undefined));
    }
  }
  const hasWrites = items.some((i) => i.status === 'planned');
  const revision = hasWrites || items.some((i) => i.details?.requiresSourceBackup)
    ? (await backupInventory(source)).revision : undefined;
  if (hasWrites || (revision && !await hasBackup(targets, done, revision))) {
    ctx.signal?.throwIfAborted();
    // Required even for --item and --no-backup: the CLI backup covers the
    // OpenClaw target, whereas this snapshot protects the entire Vivic source.
    const skippedRuntimeFiles = [];
    try {
      sourceBackup = await backupSource(source, targets.stateDir, skippedRuntimeFiles);
    } catch (error) {
      if (error instanceof MigrationError) throw error;
      fail('完整备份失败，尚未搬入任何资料。请检查源文件和备份目录的可用空间。');
    }
    done.backup = { revision, path: sourceBackup, skippedRuntimeFiles };
    await saveReceipt();
    const jobs = await collect(await inventory(sourceBackup), { ...ctx, source }, targets, done);
    for (const item of items) {
      ctx.signal?.throwIfAborted();
      if (item.id === 'backup') {
        results.push({ ...item, status: 'migrated', message: backupMessage('旧资料已完整备份', skippedRuntimeFiles), details: { revision, skippedRuntimeFiles }, target: sourceBackup });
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
          (!alreadyScheduled && (job.item.details.targetRevision !== item.details?.targetRevision || (job.item.status !== 'planned' && item.kind !== 'skill')))) {
        results.push(errorItem(item, new MigrationError('这项资料或迁移条件在确认后有变动，请重新预览。')));
        continue;
      }
      try {
        const outcome = await job.write(saveReceipt);
        const { changed, ...report } = typeof outcome === 'object' ? outcome : { changed: outcome };
        if (report.status !== 'conflict') done[item.id] = item.details.revision;
        await saveReceipt();
        results.push({
          ...item,
          status: changed ? 'migrated' : 'skipped',
          ...(!changed && !report.status && { deferredCompletion: true }),
          message: item.message + (changed ? '。已完成。' : '。已经迁移，跳过。'),
          ...report,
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
    metadata: { ...reviewed.metadata, sourceBackup, skippedRuntimeFiles: done.backup?.skippedRuntimeFiles ?? [] },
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
      ...(!results.some((i) => i.id === 'backup') && done.backup?.skippedRuntimeFiles?.length
        ? [backupMessage('旧资料备份', done.backup.skippedRuntimeFiles), ''] : []),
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
    description: '搬入记忆、定时任务、大屏卡片和个人资料，备份旧提醒。',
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
