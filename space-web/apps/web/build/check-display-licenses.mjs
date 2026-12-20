// Check the release on disk after both modern and legacy outputs have been written.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const webMode = process.argv.includes('--web');
const dist = fileURLToPath(new URL(webMode ? '../dist-web/' : '../dist-display/', import.meta.url));
const text = readFileSync(join(dist, 'LICENSES.txt'), 'utf8');
const index = new Map([...text.matchAll(/^(\S+\.js)\t(.*)$/gm)].map(([, file, ids]) => [file, ids.split(', ').filter(Boolean)]));
const notices = new Set();
for (const section of text.split(/^Package: /m).slice(1)) {
  const end = section.indexOf('\n');
  const id = section.slice(0, end);
  assert.ok(end > 0 && section.slice(end).trim(), `Missing license text for ${id}`);
  assert.ok(!notices.has(id), `Duplicate license entry for ${id}`);
  notices.add(id);
}
const files = readdirSync(dist, { recursive: true }).map(name => name.replaceAll('\\', '/')).filter(name => name.endsWith('.js'));
assert.ok(files.length, 'No display JavaScript found');
assert.deepEqual([...index.keys()].sort(), files.sort(), 'LICENSES.txt must index every distributed JS file');
const expected = new Set(webMode
  ? ['qrcode', 'react', 'react-dom', 'scheduler']
  : ['core-js', 'systemjs', 'dijkstrajs', 'qrcode', 'react', 'react-dom', 'scheduler']);
for (const [file, ids] of index) {
  for (const id of ids) assert.ok(notices.has(id), `${file} lacks a license for ${id}`);
  const names = ids.map(id => id.slice(0, id.lastIndexOf('@')));
  for (const name of names) expected.delete(name);
  if (file.includes('/polyfills-')) {
    assert.ok(names.includes('core-js'), `${file} must include core-js in LICENSES.txt`);
    if (file.includes('-legacy-')) assert.ok(names.includes('systemjs'), `${file} must include systemjs in LICENSES.txt`);
  }
}
assert.equal(expected.size, 0, `Missing bundled libraries: ${[...expected].join(', ')}`);
console.log(`大屏分发许可通过，共 ${files.length} 个脚本、${notices.size} 个依赖版本。`);
