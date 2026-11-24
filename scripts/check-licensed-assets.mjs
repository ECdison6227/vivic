// 守卫：产品里不许再出现未授权的第三方素材（Hark 字体/图标、GT Standard 等商业字体）。
// 命中时报错并指出文件；要用新字体或图标，换成开源授权（OFL/MIT/ISC/Apache）的包。
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('..', import.meta.url));
const scan = ['plugins', 'space-web/apps/web/src', 'space-web/apps/web/public'];
const bad = [/Hark Serif/i, /GT[- ]Standard/i, /Grilli Type/i, /components\/hark\b/i, /hark-serif/i, /gt-standard/i];
const skipDir = new Set(['node_modules', '.git']);
const hits = [];
let scanned = 0;
function walk(dir) {
  for (const name of readdirSync(dir)) {
    if (skipDir.has(name) || name.startsWith('dist')) continue;
    const p = join(dir, name), st = statSync(p);
    if (st.isDirectory()) { walk(p); continue; }
    if (bad.some(r => r.test(name))) { hits.push(`${relative(root, p)}（文件名）`); continue; }
    if (st.size > 5_000_000) continue;
    const text = readFileSync(p, 'latin1');
    scanned++;
    const r = bad.find(r => r.test(text));
    if (r) hits.push(`${relative(root, p)}（含 ${r}）`);
  }
}
for (const d of scan) walk(join(root, d));
if (hits.length) {
  console.error('发现未授权的第三方素材，不能提交：\n' + hits.map(h => '  - ' + h).join('\n') +
    '\n改用开源授权的字体（如 @fontsource/inter、instrument-serif）或图标（lucide-react）。');
  process.exit(1);
}
if (scanned === 0) {
  console.error('素材授权检查失败，未读取到任何文件。');
  process.exit(1);
}
console.log(`素材授权检查通过，共检查 ${scanned} 个文件。`);
