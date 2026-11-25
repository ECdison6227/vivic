import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Enrollment, waitForMobileCommands } from '../lib/enrollment.js';

const nodeId = 'a'.repeat(64), unrelated = 'b'.repeat(64);
const mobile = ['mobile.ui.observe', 'mobile.ui.act'];
const base = { nodeId, platform: 'android', caps: ['device'], commands: ['device.info'], permissions: { camera: false } };
const upgrade = { ...base, requestId: 'our-update', caps: [...base.caps, 'mobileUI'], commands: [...base.commands, ...mobile] };

async function setup(t) {
  const dir = await mkdtemp(join(import.meta.dirname, '.enroll-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const enrollment = new Enrollment(dir);
  const device = { life: new AbortController(), gatewayPort: 18789, async enableControl() {}, async quietUpdates() {},
    async connectApp(token) { assert.equal(token, 'one-use-secret'); } };
  return { dir, enrollment, device };
}

test('设置码完成回执绑定唯一设备，忽略其他申请，只批准无障碍升级并核验在线命令', async t => {
  const { dir, enrollment, device } = await setup(t);
  let approved = false, listCount = 0, pairReads = 0, liveCatalogReads = 0;
  let quiet = false;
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
  assert.deepEqual(new Enrollment(dir).record, { nodeId });
  assert.doesNotMatch(await readFile(enrollment.file, 'utf8'), /secret|our-setup/);
});

test('超出本次启用的命令、权限或能力一律拒批', async t => {
  const { enrollment, device } = await setup(t);
  enrollment.save({ nodeId });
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
