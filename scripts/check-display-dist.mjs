import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const built = join(root, 'space-web/apps/web/dist-display');
const published = join(root, 'plugins/space/space');
const differences = [];
function compare(dir) {
  const names = new Set([...readdirSync(join(built, dir)), ...readdirSync(join(published, dir))]);
  for (const name of names) {
    const file = join(dir, name);
    const source = join(built, file);
    const copy = join(published, file);
    const sourceStat = lstatSync(source, { throwIfNoEntry: false });
    const copyStat = lstatSync(copy, { throwIfNoEntry: false });
    if (sourceStat?.isDirectory() && copyStat?.isDirectory()) {
      compare(file);
    } else if (!sourceStat?.isFile() || !copyStat?.isFile() || !readFileSync(source).equals(readFileSync(copy))) {
      differences.push(file);
    }
  }
}
if (lstatSync(published, { throwIfNoEntry: false })?.isDirectory()) compare('');
else differences.push('plugins/space/space/');
if (differences.length) {
  console.error('大屏构建与插件发布目录不一致：\n' + differences.sort().join('\n') +
    '\n在仓库根目录运行 rsync -a --checksum --delete space-web/apps/web/dist-display/ plugins/space/space/ 同步。');
  process.exit(1);
}
console.log('大屏构建与插件发布目录逐文件一致。');
