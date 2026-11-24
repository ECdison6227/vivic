// 产品源码、静态资源和插件发布包都要扫描，防止禁用素材经改名再次分发。
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const scan = ['plugins', 'space-web/apps/web/src', 'space-web/apps/web/public'];
const release = join(root, 'plugins/space/space') + sep;
const bad = [/Hark Serif/i, /GT[- ]Standard/i, /Grilli Type/i, /components\/hark\b/i, /hark-serif/i, /gt-standard/i];
const fingerprints = new Set([
  '4105a4600c0ff156188f57155493072eb7ba04ee1361b26b987ee7706e30244b',
  'faabee27a4bb26b35c9fba04560a6993db1701689942cdce0922c0af1ec9d1a6',
  'd9d63bc7ef617ae81d92abd182a448f3715db8e2a2a9bc2858b76ccbf56b1c8c',
  '0fc289f07c7f9fe0a9bda757ea01f274dc291b643f8596f7262099046b4f4e85',
  'a3e2748ae42f23b4c6443f350e443a33cc5ecf1ae06b7646b5d06d0fabc97bbc',
  '28869b1c7357a9166f12a37ef28185669519181400da57dac68baa1a6cd9cbb9',
  '521593eca0cabbca965df1b8ddb7448707e8d70399fa18d445a873559f9d5fcd',
  '0f228a523574edb6680352a9e60569bc72c566764bd3ff26164af431619449c1',
]);
const fontExtension = /\.(?:[ot]t[fc]|woff2?|eot)$/i;
const allowedFont = /^(?:inter|instrument-serif|jetbrains-mono)-[\w.-]+\.woff2$/;
const fontSignatures = new Set(['wOFF', 'wOF2', 'OTTO', 'ttcf', 'true', '\x00\x01\x00\x00']);
const hits = [];
let scanned = 0;

function walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (path.startsWith(release) || (entry.name !== 'node_modules' && entry.name !== '.git')) walk(path);
      continue;
    }
    const data = readFileSync(path);
    scanned++;
    const file = relative(root, path);
    const hash = createHash('sha256').update(data).digest('hex');
    if (fingerprints.has(hash)) hits.push(`${file}（禁用素材 SHA-256 ${hash}）`);
    const isFont = fontExtension.test(entry.name) || fontSignatures.has(data.toString('latin1', 0, 4));
    if (path.startsWith(release) && isFont && !allowedFont.test(entry.name)) {
      hits.push(`${file}（不在发布字体允许清单）`);
    }
    const content = data.toString('latin1');
    const match = bad.find(pattern => pattern.test(entry.name) || pattern.test(content));
    if (match) hits.push(`${file}（含 ${match}）`);
  }
}
for (const dir of scan) walk(join(root, dir));
if (hits.length) throw new Error('发现未授权的第三方素材：\n' + hits.join('\n'));
if (!scanned) throw new Error('素材授权检查失败，未读取到任何文件。');
console.log(`素材授权检查通过，共检查 ${scanned} 个文件。`);
