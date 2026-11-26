import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { test } from 'node:test';
import { TabletActivation, ownerKey } from '../lib/activation.js';

const owner = ownerKey('first'), other = ownerKey('second');
function fresh(t) {
  const dir = fs.mkdtempSync(join(import.meta.dirname, '.activation-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return new TabletActivation(dir);
}

test('写满磁盘、同步失败、校验失败或 rename 失败时保留重试入口', t => {
  for (const failure of ['partial', 'fsync', 'verify', 'rename']) {
    const receipt = fresh(t);
    const write = fs.writeFileSync;
    if (failure === 'partial' || failure === 'verify') t.mock.method(fs, 'writeFileSync', (fd, value) => {
      write(fd, value.slice(0, 9));
      if (failure === 'partial') throw new Error('ENOSPC');
    });
    else t.mock.method(fs, failure === 'fsync' ? 'fsyncSync' : 'renameSync', () => { throw new Error(failure); });
    assert.throws(() => receipt.bind(owner), /ENOSPC|fsync|校验失败|rename/);
    t.mock.restoreAll();
    assert.equal(fs.existsSync(receipt.binding), false);
    assert.deepEqual(fs.readdirSync(receipt.directory), []);
    receipt.bind(owner);
    assert.equal(new TabletActivation(receipt.directory).ownerId, owner);
    assert.equal(fs.statSync(receipt.binding).mode & 0o777, 0o600);
    t.mock.method(fs, 'renameSync', () => { throw new Error('rename'); });
    assert.throws(() => receipt.confirm(), /rename/);
    t.mock.restoreAll();
    assert.equal(new TabletActivation(receipt.directory).confirmed, false);
    receipt.confirm();
    assert.equal(new TabletActivation(receipt.directory).confirmed, true);
  }
});

test('无设备数据的残缺绑定及孤立启用标记可恢复，已有设备数据的残缺绑定保持封闭', t => {
  for (const partial of [undefined, '', owner.slice(0, 19), 'x'.repeat(64)]) {
    for (const data of [undefined, 'android', 'tablet-node.json']) {
      const r = fresh(t);
      if (partial !== undefined) fs.writeFileSync(r.binding, partial);
      fs.writeFileSync(r.file, '');
      if (data) {
        const path = join(r.directory, data);
        if (data === 'android') fs.mkdirSync(path);
        else fs.writeFileSync(path, '{}');
        assert.throws(() => new TabletActivation(r.directory), /已有平板数据/);
        assert.throws(() => r.bind(other), /已有平板数据/);
        if (partial === undefined) assert.equal(fs.existsSync(r.binding), false);
        else assert.equal(fs.readFileSync(r.binding, 'utf8'), partial);
        assert.ok(fs.existsSync(r.file));
      } else {
        fs.writeFileSync(r.binding + '.tmp', owner);
        fs.writeFileSync(r.file + '.tmp', '');
        const recovered = new TabletActivation(r.directory);
        assert.equal(recovered.ownerId, undefined);
        assert.equal(recovered.confirmed, false);
        assert.deepEqual(fs.readdirSync(r.directory), []);
        recovered.bind(owner);
        recovered.confirm();
        assert.equal(new TabletActivation(r.directory).confirmed, true);
      }
    }
  }
});

test('相同所有者重试和不同所有者竞争均不能替换有效绑定', async t => {
  const r = fresh(t);
  const module = new URL('../lib/activation.js', import.meta.url).href;
  const worker = `
    import { TabletActivation } from ${JSON.stringify(module)};
    const activation = new TabletActivation(process.argv[1]);
    process.send('ready');
    process.once('message', () => {
      try { activation.bind(process.argv[2]); process.send('bound'); }
      catch (e) { process.send(e.message); }
      process.disconnect();
    });
  `;
  const writers = [owner, other].map(key => spawn(process.execPath, ['--input-type=module', '-e', worker, r.directory, key],
    { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] }));
  t.after(() => { for (const child of writers) if (child.exitCode === null) child.kill(); });
  await Promise.all(writers.map(child => once(child, 'message')));
  const results = writers.map(child => once(child, 'message'));
  const exits = writers.map(child => once(child, 'exit'));
  for (const child of writers) child.send('bind');
  const replies = (await Promise.all(results)).map(([message]) => message);
  await Promise.all(exits);
  assert.equal(replies.filter(s => s === 'bound').length, 1);
  assert.ok(replies.some(s => s.includes('不匹配')));
  const winner = [owner, other][replies.indexOf('bound')];
  const before = fs.statSync(r.binding);
  fs.writeFileSync(r.binding + '.tmp', 'obsolete');
  r.bind(winner);
  assert.equal(fs.statSync(r.binding).ino, before.ino);
  assert.equal(fs.readFileSync(r.binding, 'utf8'), winner);
  assert.equal(fs.existsSync(r.binding + '.tmp'), false);
});
