import path from 'node:path';
import { homedir } from 'node:os';
import { fail, fileHash, readDatabase, readJson, safePath, stat, walk } from './files.js';

export const sourcePath = (source) =>
  path.resolve(source ?? process.env.VIVICLOUD_HOME ?? path.join(homedir(), '.vivicloud'));

const wanted = new Set([
  'memories',
  'schedules',
  'cards',
  'card_meta',
  'panels',
  'recipes',
  'specialties',
  'vault_entries',
  'threads',
  'messages',
  'meetings',
  'model_usage',
  'attachments',
  'tasks',
  'projects',
]);
export const tableNames = {
  devices: '配对设备',
  pair_codes: '配对码',
  pair_challenges: '配对请求',
  push_tokens: '推送凭据',
  pending_display_grants: '大屏授权请求',
  approvals: '审批记录',
  private_requests: '隐私请求',
  phone_actions: '手机操作',
  schedule_runs: '定时执行记录',
  panel_refreshes: '面板刷新记录',
  notifications: '历史通知',
  actions: '操作记录',
  attachment_deletions: '附件清理记录',
  card_changes: '卡片变更记录',
  memory_migration_originals: '旧记忆转换记录',
  reminder_delivery: '提醒投递记录',
  schedule_retime_selections: '提醒改期记录',
  settings: '旧版内部设置',
};
export async function inventory(root) {
  const data = Object.fromEntries([...wanted].map((key) => [key, []]));
  const ignored = Object.create(null);
  let vaultInitialized = false;
  let memoryPaused = false;
  let callerRestrictedTaskIds = [];
  await readDatabase(await safePath(root, 'vivicloud.db'), (db) => {
    for (const { name } of db
      .prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*' ORDER BY name")
      .all()) {
      const table = '"' + name.replaceAll('"', '""') + '"';
      if (name === 'settings') {
        const setting = db.prepare('SELECT value FROM settings WHERE key = ?');
        const marker = setting.get('vault.key.initialized.v1');
        vaultInitialized = marker ? Boolean(JSON.parse(marker.value)) : false;
        const paused = setting.get('memory.paused');
        memoryPaused = paused ? JSON.parse(paused.value) === true : false;
      }
      if (wanted.has(name)) {
        // Only the result card is a portable part of a background task.
        if (name === 'tasks') {
          const cols = db
            .prepare('PRAGMA table_info(tasks)')
            .all()
            .map((row) => row.name);
          if (cols.includes('card'))
            data.tasks = db.prepare('SELECT * FROM tasks WHERE card IS NOT NULL ORDER BY id').all();
          if (cols.includes('caller'))
            callerRestrictedTaskIds = db.prepare("SELECT id FROM tasks WHERE caller IS NOT NULL AND caller <> '' ORDER BY id").all().map((r) => r.id);
          ignored.tasks = db.prepare('SELECT count(*) AS n FROM tasks').get().n;
        } else data[name] = db.prepare('SELECT * FROM ' + table + ' ORDER BY 1').all();
      } else ignored[name] = db.prepare('SELECT count(*) AS n FROM ' + table).get().n;
    }
  });
  const config = await readJson(await safePath(root, 'config.json'), {});
  if (!config || typeof config !== 'object' || Array.isArray(config)) fail('旧版配置格式不正确。');
  const attachments = [];
  const directory = await safePath(root, 'attachments');
  if (await stat(directory)) {
    for (const { rel, info } of await walk(directory)) {
      if (info.isFile()) attachments.push({ rel, hash: await fileHash(path.join(directory, rel)) });
      // Links and non-regular entries are never attachment originals or derivatives.
    }
  }
  const key = await safePath(root, 'vault.key');
  const keyHash = (await stat(key))?.isFile() ? await fileHash(key) : null;
  return { root, data, ignored, config, attachments, keyHash, vaultInitialized, memoryPaused, callerRestrictedTaskIds };
}
