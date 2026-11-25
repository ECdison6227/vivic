import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Enrollment } from '../lib/enrollment.js';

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
  let approved = false, listCount = 0;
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
        payload = { paired: [approved ? upgrade : base], pending: [{ ...upgrade, nodeId: unrelated, requestId: 'not-ours' }, ...(approved ? [] : [upgrade])] };
        break;
      case 'node.pair.approve':
        assert.deepEqual(p, { requestId: 'our-update' });
        assert.equal(approved, false);
        approved = true; payload = {}; break;
      case 'node.list':
        assert.equal(approved, true); payload = { nodes: [{ ...upgrade, connected: true }] }; break;
      default: assert.fail('unexpected RPC ' + method);
    }
    return { ok: true, payload };
  };
  await enrollment.enroll(device, rpc, () => {});
  assert.equal(device.nodeId, nodeId);
  assert.deepEqual(new Enrollment(dir).record, { nodeId });
  assert.doesNotMatch(await readFile(enrollment.file, 'utf8'), /secret|our-setup/);
});

test('超出本次启用的命令、权限或能力一律拒批，包括没有原先已配对节点的申请', async t => {
  const { enrollment, device } = await setup(t);
  enrollment.save({ nodeId });
  for (const [before, pending] of [
    [[base], { ...upgrade, commands: [...mobile, 'system.run'] }],
    [[base], { ...upgrade, permissions: { camera: true } }],
    [[base], { ...upgrade, caps: ['mobileUI', 'camera'] }],
    [[], upgrade],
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
