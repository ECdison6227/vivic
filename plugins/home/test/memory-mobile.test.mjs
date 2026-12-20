import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { MobileMemory } from '../lib/memory-mobile.js';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'vivic-memory-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, memory: new MobileMemory({ workspaceDir: root }) };
}

test('recent：USER.md/MEMORY.md 与 memory/*.md 按时间倒序、总计 ≤ 64 KiB', async t => {
  const { root, memory } = fixture(t);
  writeFileSync(join(root, 'USER.md'), '# 主人资料\n我叫小明。', 'utf8');
  writeFileSync(join(root, 'MEMORY.md'), '- 喜欢喝美式。', 'utf8');
  mkdirSync(join(root, 'memory'));
  writeFileSync(join(root, 'memory', 'a-note.md'), '旧记忆', 'utf8');
  writeFileSync(join(root, 'memory', 'b-note.md'), '新记忆', 'utf8');
  const older = new Date(Date.now() - 10_000);
  const newer = new Date(Date.now() - 5_000);
  utimesSync(join(root, 'memory', 'a-note.md'), older, older);
  utimesSync(join(root, 'memory', 'b-note.md'), newer, newer);
  const res = memory.recent();
  assert.equal(res.ok, true);
  assert.match(res.userMarkdown, /主人资料/);
  assert.match(res.memoryMarkdown, /美式/);
  assert.equal(res.recentFiles.length, 2);
  assert.equal(res.recentFiles[0].name, 'b-note.md');
  assert.equal(res.recentFiles[0].content, '新记忆');
  assert.ok(typeof res.recentFiles[0].preview === 'string');
  assert.ok(Number.isSafeInteger(res.recentFiles[0].updatedAtMs));
});

test('recent：工作区不存在返回空，文件而非目录报错', async t => {
  const { root, memory } = fixture(t);
  const res = memory.recent();
  assert.deepEqual(res, { ok: true, userMarkdown: '', memoryMarkdown: '', recentFiles: [] });
  const fileRoot = join(root, 'file');
  writeFileSync(fileRoot, 'not a dir', 'utf8');
  assert.throws(() => new MobileMemory({ workspaceDir: fileRoot }).recent(), { code: 'INVALID_REQUEST' });
});

test('recent：符号链接越界与超限文件被过滤', async t => {
  const { root, memory } = fixture(t);
  mkdirSync(join(root, 'memory'));
  const outside = mkdtempSync(join(tmpdir(), 'vivic-outside-'));
  writeFileSync(join(outside, 'secret.md'), '越界', 'utf8');
  symlinkSync(join(outside, 'secret.md'), join(root, 'memory', 'evil.md'));
  writeFileSync(join(root, 'memory', 'big.md'), 'x'.repeat(80_000), 'utf8');
  const res = memory.recent();
  assert.equal(res.recentFiles.length, 0);
  rmSync(outside, { recursive: true, force: true });
});

test('promote：追加带时间戳、去重、原子写并返回 hash', async t => {
  const { root, memory } = fixture(t);
  const first = memory.promote({ text: '喜欢喝美式。' });
  assert.equal(first.ok, true);
  assert.ok(first.hash);
  const dup = memory.promote({ text: '  喜欢喝美式！' });
  assert.equal(dup.ok, true);
  assert.equal(dup.deduplicated, true);
  assert.equal(dup.content, '喜欢喝美式！');
  const second = memory.promote({ text: '每周五健身', sourceFile: 'user' });
  assert.equal(second.ok, true);
  const content = memory.recent().memoryMarkdown;
  assert.match(content, /喜欢喝美式。/);
  assert.match(content, /每周五健身.*来源：user/);
  // 无残留临时文件。
  assert.deepEqual(memory.recent().recentFiles, []);
});

test('promote：空文本、超长、非法 sourceFile 拒绝；超 64 KiB 封顶且不静默清空 MEMORY.md', async t => {
  const { root, memory } = fixture(t);
  for (const p of [{}, { text: '' }, { text: '   ' }, { text: 123 }, { text: 'x'.repeat(9000) },
    { text: 'ok', sourceFile: 'a\nb' }, { text: 'ok', sourceFile: 'x'.repeat(300) }]) {
    assert.throws(() => memory.promote(p), { code: 'INVALID_REQUEST' });
  }
  writeFileSync(join(root, 'MEMORY.md'), `${'a'.repeat(65_500)}\n末尾关键记忆\n`, 'utf8');
  assert.throws(() => memory.promote({ text: '再追加一条会超过上限' }), { code: 'MEMORY_FULL' });
  const res = memory.recent();
  assert.match(res.memoryMarkdown, /末尾关键记忆/);
});
