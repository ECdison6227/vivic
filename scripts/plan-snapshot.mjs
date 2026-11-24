import path from 'node:path';
import { homedir } from 'node:os';
import { sourcePlan } from '../plugins/migrate/lib/provider.js';
import { MigrationError } from '../plugins/migrate/lib/files.js';

try {
  const source = process.argv[2] ?? path.join(homedir(), '.agent-runs/vivic/vivicloud-snapshot');
  const items = await sourcePlan(source);
  console.log('旧版 Vivic 迁移预览，确认迁移时会先建立 1 份完整备份。');
  for (const item of items) console.log(item.message + (item.reason ? '。' + item.reason : ''));
  if (items.some((i) => i.status === 'error')) process.exitCode = 1;
} catch (error) {
  console.error(
    error instanceof MigrationError ? error.message : '无法读取这份旧资料，请检查快照目录及数据库。',
  );
  process.exitCode = 1;
}
