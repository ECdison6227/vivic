import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Enrollment, waitForMobileCommands } from '../lib/enrollment.js';
import { AndroidDevice, appPackage } from '../lib/device.js';

const nodeId = 'a'.repeat(64), unrelated = 'b'.repeat(64);
const mobile = ['mobile.ui.observe', 'mobile.ui.act'];
const base = { nodeId, platform: 'android', caps: ['device'], commands: ['device.info'], permissions: { camera: false } };
const upgrade = { ...base, requestId: 'our-update', caps: [...base.caps, 'mobileUI'], commands: [...base.commands, ...mobile] };

async function setup(t) {
  const dir = await mkdtemp(join(import.meta.dirname, '.enroll-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const enrollment = new Enrollment(dir);
  const device = { life: new AbortController(), gatewayPort: 18789, link: { connection: { url: 'ws://127.0.0.1:18789' } }, async enableControl() {}, async quietUpdates() {},
    async connectApp(token) { assert.equal(token, 'one-use-secret'); } };
  return { dir, enrollment, device };
}

test('首次配对只保留回执设备的节点令牌，再批准无障碍升级并核验在线命令', async t => {
  const { dir, enrollment, device } = await setup(t);
  let approved = false, listCount = 0, pairReads = 0, liveCatalogReads = 0;
  let quiet = false;
  const tokens = [{ role: 'node' }, { role: 'operator' }];
  device.enableControl = async () => assert.deepEqual(tokens.filter(t => !t.revokedAtMs).map(t => t.role), ['node']);
  device.quietUpdates = async () => { assert.equal(liveCatalogReads, 2); quiet = true; };
  const rpc = async (method, p) => {
    let payload;
    switch (method) {
      case 'device.pair.setupCode':
        assert.deepEqual(p, { publicUrl: 'ws://127.0.0.1:18789', bootstrapProfile: 'limited', includeQr: false });
        payload = { setupId:'our-setup', expiresAtMs: Date.now() + 60000,
          setupCode: Buffer.from(JSON.stringify({ url: p.publicUrl, bootstrapToken: 'one-use-secret' })).toString('base64url') };
        break;
      case 'device.pair.setupStatus':
        assert.deepEqual(p, { setupId: 'our-setup' });
        payload = { completion: listCount++ ? { setupId: p.setupId, deviceId: nodeId } : { setupId: 'different', deviceId: unrelated } };
        break;
      case 'node.pair.list':
        payload = { paired: pairReads++ ? [approved ? upgrade : base] : [],
          pending: [{ ...upgrade, nodeId: unrelated, requestId: 'not-ours' }, ...(approved ? [] : [upgrade])] };
        break;
      case 'device.pair.list':
        payload = { paired: [{ deviceId: unrelated, tokens: [{ role: 'operator' }] }, { deviceId: nodeId, tokens }] };
        break;
      case 'device.token.revoke':
        assert.deepEqual(p, { deviceId: nodeId, role: 'operator' });
        tokens[1].revokedAtMs = Date.now();
        payload = { ...p, revokedAtMs: tokens[1].revokedAtMs };
        break;
      case 'node.pair.approve':
        assert.deepEqual(p, { requestId: 'our-update' });
        assert.equal(approved, false);
        assert.ok(pairReads >= 2, '没有已配对基线时须继续等待');
        approved = true; payload = {}; break;
      case 'node.list':
        assert.equal(approved, true);
        payload = { nodes: [{ ...(liveCatalogReads++ ? upgrade : base), approvalState: 'approved', connected: true }] };
        break;
      default: assert.fail('unexpected RPC ' + method);
    }
    return { ok: true, payload };
  };
  await enrollment.enroll(device, rpc, () => {});
  assert.equal(quiet, true);
  assert.equal(device.nodeId, nodeId);
  assert.deepEqual(new Enrollment(dir).record, { nodeId, nodeOnly: true });
  assert.doesNotMatch(await readFile(enrollment.file, 'utf8'), /secret|our-setup/);
});

test('超出本次启用的命令、权限或能力一律拒批', async t => {
  const { enrollment, device } = await setup(t);
  enrollment.save({ nodeId, nodeOnly: true });
  for (const [before, pending] of [
    [[base], { ...upgrade, commands: [...mobile, 'system.run'] }],
    [[base], { ...upgrade, permissions: { camera: true } }],
    [[base], { ...upgrade, caps: ['mobileUI', 'camera'] }],
    [[], { ...upgrade, commands: [...mobile, 'system.run'] }],
  ]) {
    const rpc = async method => {
      assert.equal(method, 'node.pair.list');
      return { ok: true, payload: { pending: [pending], paired: before } };
    };
    await assert.rejects(enrollment.enroll(device, rpc, () => {}), /首次启用以外/);
  }
});

test('撤权后的设置码响应不能进入客体，也不能绑定设备', async t => {
  const { enrollment, device } = await setup(t);
  let authorized = true;
  device.connectApp = () => assert.fail('unexpected connect');
  await assert.rejects(enrollment.enroll(device, async () => {
    authorized = false;
    return { ok: true, payload: {} };
  }, () => { if (!authorized) throw Error('revoked'); }), /revoked/);
  assert.deepEqual(enrollment.record, {});
});

test('等待就绪只采信绑定节点当前获准的在线命令清单，缺一项则继续轮询', async t => {
  const logs = t.mock.method(console, 'info', () => {});
  const device = { life: new AbortController(), nodeId };
  const ready = { ...upgrade, connected: true, approvalState: 'approved' };
  const states = [undefined, { ...ready, connected: false }, { ...ready, approvalState: 'pending-reapproval' },
    { ...ready, commands: [mobile[0]] }, ready];
  let i = 0, temporaryFailure = true;
  await waitForMobileCommands(device, async (method, params, signal) => {
    assert.equal(method, 'node.list');
    assert.deepEqual(params, {});
    signal.throwIfAborted();
    if (temporaryFailure) {
      temporaryFailure = false;
      throw Object.assign(Error('gateway temporarily unavailable'), { gatewayCode: 'UNAVAILABLE' });
    }
    const node = states[i++];
    return { ok: true, payload: { nodes: [{ ...ready, nodeId: unrelated }, ...(node ? [node] : [])] } };
  }, () => {}, { intervalMs: 1 });
  assert.equal(i, states.length);
  assert.match(logs.mock.calls.map(c => c.arguments.join(' ')).join('\n'), /能力更新尚未批准[\s\S]*尚未宣告 mobile.ui.act[\s\S]*已批准并宣告/);
});

test('超时区分未批准、离线、缺失命令与无障碍未开，保留最后一次观察', async t => {
  const logs = t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'info', () => {});
  for (const [node, expected] of [
    [{ approvalState: 'pending-approval' }, /节点尚未批准/],
    [{ approvalState: 'pending-reapproval' }, /能力更新尚未批准/],
    [{ approvalState: 'approved', connected: false }, /未连接/],
    [{ approvalState: 'approved', platform: 'android', connected: true, caps: [], commands: [mobile[0]] }, /未宣告 mobileUI、mobile.ui.act/],
  ]) {
    const device = { life: new AbortController(), nodeId, async accessibilityStatus() { return 'Vivic 无障碍服务未启用'; } };
    const rpc = async () => ({ ok: true, payload: { nodes: [{ nodeId, ...node }] } });
    await assert.rejects(waitForMobileCommands(device, rpc, () => {}, { intervalMs: 100, timeoutMs: 15 }), error => {
      assert.match(error.message, expected);
      assert.match(error.message, /超时.*无障碍服务未启用/);
      assert.equal(logs.mock.calls.at(-1).arguments[0], '[vivic-phone] ' + error.message);
      return true;
    });
  }
});

test('取消启动会中断在途目录查询，无需等满就绪超时', async () => {
  const task = new AbortController(), entered = Promise.withResolvers();
  const device = { life: new AbortController(), nodeId, accessibilityStatus: assert.fail };
  const work = waitForMobileCommands(device, async (_method, _p, signal) => {
    entered.resolve();
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  }, () => {}, { signal: task.signal });
  await entered.promise;
  task.abort(Error('任务已叫停'));
  await assert.rejects(work, /任务已叫停/);
});

test('已启用节点在等待中恢复被关掉的系统、服务或应用开关，每次等待只重启一次', async t => {
  t.mock.method(console, 'info', () => {});
  const ready = { ...upgrade, connected: true, approvalState: 'approved' };
  for (const status of ['安卓系统无障碍未开启', 'Vivic 无障碍服务未启用', 'Vivic 应用内的 Control other apps 未开启']) {
    const calls = [];
    const device = { life: new AbortController(), nodeId, enrolled: true,
      async accessibilityStatus(guard, signal) { guard(); signal.throwIfAborted(); calls.push('status'); return status; },
      async enableControl(guard, signal) { guard(); signal.throwIfAborted(); calls.push('repair'); } };
    let reads = 0;
    await waitForMobileCommands(device, async method => {
      calls.push(method);
      return { ok: true, payload: { nodes: [++reads === 3 ? ready : { ...ready, commands: [] }] } };
    }, () => {}, { intervalMs: 1 });
    assert.deepEqual(calls, ['node.list','status','repair','node.list','node.list']);
  }
});

test('缺启用记录、开关正常或读数不明都不触发恢复，健康后变为关闭仍能被发现', async t => {
  t.mock.method(console, 'info', () => {});
  let now = 10000;
  t.mock.method(Date, 'now', () => now);
  for (const [enrolled, statuses, expected] of [
    [false, ['安卓系统无障碍未开启'], 0],
    [true, ['系统无障碍和应用控制开关均已开启', '无法读取安卓系统无障碍开关'], 0],
    [true, ['系统无障碍和应用控制开关均已开启', 'Vivic 无障碍服务未启用'], 1],
  ]) {
    let reads = 0, checks = 0, repaired = 0;
    const device = { life: new AbortController(), nodeId, enrolled,
      async accessibilityStatus() { return statuses[checks++]; }, async enableControl() { repaired++; } };
    await waitForMobileCommands(device, async method => {
      assert.equal(method, 'node.list');
      now += 5100;
      return { ok: true, payload: { nodes: [{ ...upgrade, connected: true, approvalState: 'approved',
        commands: ++reads === 3 ? mobile : [] }] } };
    }, () => {}, { intervalMs: 1 });
    assert.equal(checks, enrolled ? 2 : 0);
    assert.equal(repaired, expected);
  }
});

test('诊断和恢复均受当前授权、任务取消和原就绪期限约束', async t => {
  t.mock.method(console, 'info', () => {});
  t.mock.method(console, 'warn', () => {});
  for (const failure of ['revoked', 'cancelled', 'timeout']) {
    const task = new AbortController();
    let repairs = 0;
    const device = { life: new AbortController(), nodeId, enrolled: true,
      async accessibilityStatus() {
        if (failure === 'revoked') this.enrolled = false;
        return '安卓系统无障碍未开启';
      },
      async enableControl(guard, signal) {
        guard(); repairs++;
        if (failure === 'cancelled') task.abort(Error('已叫停'));
        signal.throwIfAborted();
        await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
      } };
    const rpc = async () => ({ ok: true, payload: { nodes: [] } });
    // AbortSignal.timeout alone does not retain the Node event loop.
    const pending = setTimeout(() => {}, 2000);
    try {
      await assert.rejects(waitForMobileCommands(device, rpc, () => {}, { signal: task.signal, intervalMs: 2, timeoutMs: 50 }),
        failure === 'revoked' ? /授权或节点已改变/ : failure === 'cancelled' ? /已叫停/ : /等待专用节点移动命令超时.*安卓系统无障碍未开启/);
      assert.equal(repairs, failure === 'revoked' ? 0 : 1);
    } finally { clearTimeout(pending); }
  }
});

test('TLS 设置码使用已核验转接地址和本机指纹，只把受限凭据交付给专用节点', async t => {
  const pin = 'ab'.repeat(32), url = 'wss://127.0.0.1:18789';
  for (const ticketPin of [undefined, pin.toUpperCase().match(/../g).join(':'), 'cd'.repeat(32)]) {
    const { enrollment, device } = await setup(t);
    device.link.connection = { url, tlsFingerprint: pin };
    device.tls = true;
    let connects = 0;
    device.connectApp = async (token, guard, signal) => { guard(); signal.throwIfAborted(); assert.equal(token, 'limited'); connects++; };
    const work = enrollment.bindIdentity(device, async (method, p) => {
      if (method === 'device.pair.setupCode') {
        assert.deepEqual(p, { publicUrl: url, bootstrapProfile: 'limited', includeQr: false });
        return { ok: true, payload: { setupId: 's', expiresAtMs: Date.now() + 60000, setupCode:
          Buffer.from(JSON.stringify({ url, bootstrapToken: 'limited', tlsFingerprint: ticketPin })).toString('base64url') } };
      }
      return { ok: true, payload: { completion: { setupId: 's', deviceId: nodeId } } };
    }, () => {}, device.life.signal);
    if (ticketPin?.startsWith('cd')) {
      await assert.rejects(work, /证书指纹/);
      assert.deepEqual(enrollment.record, {});
      assert.equal(connects, 0);
    } else {
      await work;
      assert.deepEqual(enrollment.record, { nodeId });
      assert.equal(connects, 1);
    }
  }
});

test('旧绑定在 TLS 下离线超时会给出保留旧数据的修复步骤', async t => {
  const { device } = await setup(t);
  Object.assign(device, { nodeId, tls: true, enrolled: true, accessibilityStatus: async () => '开关已开启' });
  await assert.rejects(waitForMobileCommands(device, async () => ({ ok: true, payload: {
    nodes: [{ ...upgrade, connected: false, approvalState: 'approved' }] } }), () => {}, { timeoutMs: 15 }),
    /节点已批准，目前未连接.*核对网关证书和端口.*备份.*重新确认启用/);
});

test('配对和命令就绪超时从 App 本次连接结果提取错误，日志与面板同文并隐藏凭据', async t => {
  const { dir, enrollment } = await setup(t);
  const device = new AndroidDevice(dir, 18789, true);
  device.life = new AbortController();
  device.connectAttempt = device.life;
  device.nodeId = nodeId;
  device.link = { connection: { url: 'wss://127.0.0.1:18789' } };
  device.accessibilityStatus = async () => '系统无障碍和应用控制开关均已开启';
  const logs = t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'info', () => {});
  let payload = JSON.stringify({ ok: false,
    error: 'Gateway connection timed out after 20000 ms: gateway TLS fingerprint mismatch; bootstrapToken=secret-ticket\nother data',
    unrelated: 'private text' });
  device.privateAdb = async (args, guard, signal, options) => {
    guard(); signal.throwIfAborted();
    assert.deepEqual(args, ['shell', 'run-as', appPackage, 'head', '-c', '4097', 'cache/voice_e2e_result.json']);
    assert.equal(options.diagnostic, true);
    return Buffer.from(payload);
  };
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', ms => timeout(ms === 100000 ? 20 : ms));
  enrollment.save({ setupId: 'setup', expiresAtMs: Date.now() + 60000 });
  const poll = async (_method, _params, signal) => new Promise((_, reject) =>
    signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  // Keep the event loop alive for the stand-in gateway RPC just like a pending real call.
  const alive = setInterval(() => {}, 1000);
  t.after(() => clearInterval(alive));
  const wait = () => waitForMobileCommands(device, poll, () => {}, { timeoutMs: 20 });
  for (const job of [() => enrollment.bindIdentity(device, poll, () => {}, device.life.signal), wait]) {
    await assert.rejects(job(), error => {
      assert.match(error.message, /超时.*安卓 App 连接错误：Gateway connection timed out after 20000 ms: gateway TLS fingerprint mismatch/);
      assert.doesNotMatch(error.message, /secret-ticket|other data|private text/);
      assert.equal(logs.mock.calls.at(-1).arguments[0], '[vivic-phone] ' + error.message);
      return true;
    });
  }
  for (payload of ['{', '{"ok":true,"error":"old error"}', 'X'.repeat(4097)]) {
    await assert.rejects(wait(), error => /等待专用节点移动命令超时/.test(error.message) && !error.message.includes('App 连接错误'));
  }
});
