import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, lstat, mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { markAdbOwner, reapAdbServers } from '../lib/adb-server.js';
import { AndroidDevice } from '../lib/device.js';

async function setup(t) {
  const root = await realpath(await mkdtemp(join(import.meta.dirname, '.reap-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = async name => {
    const path = join(root, name);
    await mkdir(path, { mode: 0o700 });
    return path;
  };
  return { root, dir };
}

test('启动清理已退出管理者遗留的私有目录，保留活跃实例和归属不明的文件', async t => {
  const { root, dir } = await setup(t);
  const dead = await dir('adb-123456');
  await writeFile(join(dead, '.vivic-phone-adb-2147483647'), '', { mode: 0o600 });
  const active = await dir('adb-654321');
  await markAdbOwner(active);
  const other = await dir('adb-abcdef');
  await writeFile(join(other, 'unrelated'), 'keep');
  const loose = await dir('adb-abc123');
  await writeFile(join(loose, '.vivic-phone-adb-0'), '', { mode: 0o600 });
  await chmod(loose, 0o755);
  const fake = await dir('adb-aa1234');
  await writeFile(join(fake, '.vivic-phone-adb-0'), '', { mode: 0o600 });
  await symlink(join(other, 'unrelated'), join(fake, 's'));
  await symlink(dead, join(root, 'adb-bb1234'));

  const device = new AndroidDevice(root);
  device.child = () => {};
  await device.startAdbServer();
  assert.equal((await readdir(root)).includes('adb-123456'), false);
  assert.deepEqual(await readdir(active), ['.vivic-phone-adb-' + process.pid]);
  assert.deepEqual(await readdir(other), ['unrelated']);
  assert.ok((await lstat(join(root, 'adb-bb1234'))).isSymbolicLink());
  assert.ok((await lstat(join(fake,'s'))).isSymbolicLink());
  assert.equal((await readdir(loose)).length, 1);
  await device.shutdown();
  assert.equal((await readdir(root)).length, 5);
});

test('仅精确匹配当前用户、孤儿 adb 和私有监听地址时定向关服，失败留下凭据供下次回收', async t => {
  const { root, dir } = await setup(t);
  const sdkAdb = '/test sdk/v1.2/platform-tools/adb';
  const stopCalls = [], inspectCalls = [];
  const sockets = new Set(), live = new Set(), orphan = new Set();
  const make = async (name, marker) => {
    const d = await dir(name), path = join(d, 's');
    if (marker) await writeFile(join(d, marker), '', { mode: 0o600 });
    await writeFile(path, '');
    sockets.add(path);
    return path;
  };
  const old = await make('adb-000001');  // Layout before leases.
  const closing = await make('adb-000002', '.vivic-phone-adb-' + process.pid);
  const unknown = await make('adb-000003');
  const stale = await make('adb-000004', '.vivic-phone-adb-0');
  const foreign = await make('adb-000005', '.vivic-phone-adb-0');
  for (const p of [old, closing, unknown, foreign]) live.add(p);
  for (const p of [old, closing]) orphan.add(p);
  let fail = true;
  // Use real private directories/leases. Sandbox denies bind(AF_UNIX), so
  // substitute only the socket type, reachability and native process calls.
  const io = {
    async stat(path) {
      const info = await lstat(path);
      if (sockets.has(path)) info.isSocket = () => true;
      return info;
    },
    async isListening(path) { return live.has(path); },
    async run(file, args, options) {
      if (file === '/usr/bin/pgrep') {
        assert.deepEqual(args.slice(0,-1), ['-u', String(process.getuid()), '-P', '1', '-f']);
        const pattern = new RegExp(args.at(-1));
        const target = [...live].find(path => pattern.test(sdkAdb + ' -L localfilesystem:' + path + ' nodaemon server'));
        assert.ok(target);
        assert.ok(pattern.test('adb -L localfilesystem:' + target + ' fork-server server --reply-fd 7'));
        assert.ok(!pattern.test('adb -L tcp:5041 fork-server server --reply-fd 7'));
        assert.ok(!pattern.test('some-client -L localfilesystem:' + target + ' nodaemon server'));
        inspectCalls.push(target);
        if (!orphan.has(target)) throw Error('not confirmed');
        return;
      }
      assert.equal(file, sdkAdb);
      const path = args[1].slice('localfilesystem:'.length);
      assert.deepEqual(args, ['-L', 'localfilesystem:' + path, 'kill-server']);
      assert.equal(options.env.ADB_SERVER_SOCKET, args[1]);
      assert.ok(orphan.has(path));
      stopCalls.push(path);
      if (fail && path === closing) throw Error('could not confirm shutdown');
      live.delete(path);
    },
  };
  const warning = t.mock.method(console, 'warn', () => {});
  await reapAdbServers(root, sdkAdb, {}, undefined, io);
  assert.deepEqual(stopCalls, [old]);
  assert.ok(!inspectCalls.includes(closing));
  assert.ok(!(await readdir(root)).includes('adb-000004'));
  await reapAdbServers(root, sdkAdb, {}, join(root, 'adb-000002'), io);
  assert.equal(warning.mock.callCount(), 1);
  assert.deepEqual((await readdir(join(root,'adb-000002'))).sort(), ['.vivic-phone-adb-0','s']);
  fail = false;
  await reapAdbServers(root, sdkAdb, {}, undefined, io);
  assert.deepEqual(stopCalls, [old, closing, closing]);
  assert.deepEqual((await readdir(root)).sort(), ['adb-000003','adb-000005']);
  assert.ok(live.has(unknown) && live.has(foreign));
  assert.ok(!live.has(stale));
});
