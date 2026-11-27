import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { NodePermits, tabletName, tabletNodePolicy } from '../lib/node-policy.js';
import { generateKeyPairSync, sign } from 'node:crypto';
import { digest } from '../lib/screen.js';
import { checkNodeLinkConfig, checkNodeLinkEndpoint, relayNodeLink } from '../lib/node-link.js';
import { resetDesktop } from '../lib/desktop.js';
import { checkSessionPolicy, sharedHistoryMessage } from '../lib/session-policy.js';

test('共用记录时专用节点拒绝派发，其他节点仍交宿主处理', async () => {
  const policy = tabletNodePolicy(() => ({ nodeId: 'tablet' }), assert.fail, () => checkSessionPolicy({ session: { groupScope: 'main' } }));
  const req = { nodeId: 'tablet', command: 'mobile.ui.observe', idempotencyKey: 'existing-permit', invokeNode: assert.fail };
  assert.deepEqual(await policy.handle(req), { ok: false, code: 'GROUP_SHARED_SESSION', message: sharedHistoryMessage });
  assert.deepEqual(await policy.handle({ ...req, nodeId: 'another-device', invokeNode: () => ({ ok: true }) }), { ok: true });
});

test('原始网关调用、篡改、重放和撤权均不得派发到专用节点，其他节点走原网关校验', async () => {
  const permits = new NodePermits();
  let dispatched = 0;
  const target = 'a'.repeat(64);
  const policy = tabletNodePolicy(() => ({ nodeId: target }), p => permits.consume(p));
  const request = { nodeId: target, command: 'mobile.ui.act', params: { snapshotId: 's', action: { type: 'global_action', name: 'home' } } };
  const invoke = p => policy.handle({ ...p, invokeNode: () => { dispatched++; return { ok: true }; } });
  for (const command of policy.commands) assert.equal((await invoke({ ...request, command })).ok, false);
  await permits.dispatch(async (_method, p) => {
    assert.equal((await invoke({ ...p, params: {} })).ok, false);
    assert.equal((await invoke({ ...p, command: 'mobile.ui.observe' })).ok, false);
    assert.equal((await invoke(p)).ok, true);
    assert.equal((await invoke(p)).ok, false);
  }, request, () => {});
  let revoked = false;
  await permits.dispatch(async (_method, p) => { revoked = true; assert.equal((await invoke(p)).ok, false); },
    request, () => { if (revoked) throw Error('撤权'); });
  assert.equal((await invoke({ ...request, nodeId: 'other' })).ok, true);
  assert.equal(dispatched, 2);
  const starting = tabletNodePolicy(() => ({}), () => false);
  assert.equal((await starting.handle({ ...request, node: { displayName: tabletName }, invokeNode: assert.fail })).ok, false);
});

class Socket extends EventEmitter {
  readyState = 1;
  frames = [];
  send(data) { this.frames.push(JSON.parse(data.toString())); }
  terminate() { this.readyState = 3; }
  receive(frame) { this.emit('message', Buffer.from(JSON.stringify(frame)), false); }
}
function nodeConnect(token = 'paired-token', bootstrap = false) {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const key = publicKey.export({ format: 'jwk' }).x;
  const id = digest(Buffer.from(key, 'base64url')), signedAt = Date.now();
  const signature = sign(null, Buffer.from(['v3', id, 'openclaw-android', 'node', 'node', '', signedAt, token,
    'test', 'android', 'android'].join('|')), privateKey).toString('base64url');
  return { type: 'req', method: 'connect', id: 'auth', params: { role: 'node',
    client: { id: 'openclaw-android', mode: 'node', platform: 'android', deviceFamily: 'Android' },
    auth: bootstrap ? { bootstrapToken: token } : { token }, device: { id, signedAt, nonce: 'test', publicKey: key, signature } } };
}
const handshake = { type: 'event', event: 'connect.challenge', payload: { nonce: 'test' } };
const hello = method => ({ type: 'res', id: 'auth', ok: true, payload: { type: 'hello-ok', auth: { method, role: 'node', scopes: [] } } });

test('网关配置、启动覆盖及运行中免认证均禁止开放转接，无法核实也关闭', async () => {
  assert.throws(() => checkNodeLinkConfig({ gateway: { auth: { mode: 'none' } } }, []), /回环免认证/);
  for (const argv of [['--auth=none'], ['--auth', 'none']])
    assert.throws(() => checkNodeLinkConfig({ gateway: { auth: { mode: 'token' } } }, argv), /回环免认证/);
  for (const headless of [true, false]) for (const statusCode of [401, headless ? 400 : 200, 403, 503]) {
    const agent = {};
    const check = checkNodeLinkEndpoint({ gatewayPort: 18789, controlUi: { enabled: !headless, basePath: '/dashboard/' } }, agent, (options, reply) => {
      assert.equal(options.path, headless ? '/tools/invoke' : '/dashboard/control-ui-config.json');
      assert.equal(options.method, headless ? 'POST' : 'HEAD');
      assert.equal(options.agent, agent);
      assert.equal(options.hostname, '127.0.0.1');
      return Object.assign(new EventEmitter(), { end(body) {
        if (headless) assert.throws(() => JSON.parse(body));
        else assert.equal(body, undefined);
        reply({ statusCode, resume() {} });
      } });
    });
    if (statusCode === 401) await check;
    else await assert.rejects(check, [200,400].includes(statusCode) ? /回环免认证/ : /保持关闭/);
  }
});

test('签名、专用身份、一次性设置码及网关认证应答全部匹配才开放节点流量', () => {
  for (const kind of ['wrong-id','unsigned','bad-signature','wrong-nonce','operator','scopes','empty-token',
    'wrong-ticket','expired-ticket','early-call','wrong-hello','no-auth','operator-hello','revoked-ticket','bootstrap']) {
    const bootstrap = ['wrong-ticket','expired-ticket','revoked-ticket','bootstrap'].includes(kind);
    const connect = nodeConnect('test-token', bootstrap), p = connect.params;
    const device = bootstrap ? { linkTicket: { hash: digest('test-token'), expiresAtMs: Date.now() + 30000 } } : { nodeId: p.device.id };
    const guest = new Socket(), upstream = new Socket();
    relayNodeLink(guest, upstream, assert.fail, device);
    upstream.receive(handshake);
    guest.frames.length = 0;
    if (kind === 'wrong-id') device.nodeId = '0'.repeat(64);
    if (kind === 'unsigned') delete p.device;
    if (kind === 'bad-signature') p.device.signature = 'A'.repeat(86);
    if (kind === 'wrong-nonce') p.device.nonce = 'old';
    if (kind === 'operator') p.role = 'operator';
    if (kind === 'scopes') p.scopes = ['operator.admin'];
    if (kind === 'empty-token') p.auth = {};
    if (kind === 'wrong-ticket') device.linkTicket.hash = digest('different');
    if (kind === 'expired-ticket') device.linkTicket.expiresAtMs = Date.now() - 1;
    guest.receive(connect);
    const waiting = ['early-call','wrong-hello','no-auth','operator-hello','revoked-ticket','bootstrap'].includes(kind);
    assert.equal(upstream.frames.length, waiting ? 1 : 0, kind);
    if (waiting) {
      const res = hello(bootstrap ? 'bootstrap-token' : 'device-token');
      if (kind === 'early-call') guest.receive({ type: 'req', id: 'early', method: 'node.event' });
      if (kind === 'wrong-hello') res.id = 'other';
      if (kind === 'no-auth') res.payload.auth.method = 'none';
      if (kind === 'operator-hello') res.payload.auth.role = 'operator';
      if (kind === 'revoked-ticket') delete device.linkTicket;
      upstream.receive(res);
    }
    assert.equal(guest.frames.length, kind === 'bootstrap' ? 1 : 0, kind);
    assert.equal(guest.readyState, kind === 'bootstrap' ? 1 : 3, kind);
  }
});

test('安卓配对握手只收到可用的节点令牌', () => {
  const guest = new Socket(), upstream = new Socket(), connect = nodeConnect('setup', true);
  const device = { linkTicket: { hash: digest('setup'), expiresAtMs: Date.now() + 30000 } };
  relayNodeLink(guest, upstream, assert.fail, device);
  upstream.receive(handshake);
  guest.receive(connect);
  const reply = hello('bootstrap-token');
  Object.assign(reply.payload.auth, { deviceToken: 'valid-node', deviceTokens: [
    { role: 'operator', deviceToken: 'valid-operator', scopes: ['operator.read', 'operator.write'] },
  ] });
  upstream.receive(reply);
  const auth = guest.frames.at(-1).payload.auth;
  assert.equal(auth.deviceToken, 'valid-node');
  // The stock Android client retires bootstrap auth only after saving both role slots.
  assert.ok(auth.deviceTokens.find(t => t.role === 'operator')?.deviceToken);
  assert.deepEqual(auth.deviceTokens[0].scopes, []);
  assert.doesNotMatch(JSON.stringify(guest.frames), /valid-operator/);
});

test('专用连接只交付网关已核验的一次性调用，所有其他命令在安卓前被拒绝', async () => {
  const guest = new Socket(), upstream = new Socket(), permits = new NodePermits(), connect = nodeConnect();
  const nodeId = connect.params.device.id;
  relayNodeLink(guest, upstream, req => permits.consume(req, true), { nodeId });
  upstream.receive(handshake);
  assert.deepEqual(guest.frames.pop(), handshake);
  guest.receive(connect);
  assert.deepEqual(upstream.frames.pop(), connect);
  upstream.receive(hello('device-token'));
  assert.deepEqual(guest.frames.pop(), hello('device-token'));
  const request = { nodeId, command: 'mobile.ui.observe', params: {} };
  const envelope = p => ({ type: 'event', event: 'node.invoke.request', seq: 10,
    payload: { id: 'invoke-id', nodeId: p.nodeId, command: p.command, paramsJSON: JSON.stringify(p.params), idempotencyKey: p.idempotencyKey } });
  const rejected = p => {
    upstream.receive(envelope(p));
    assert.equal(guest.frames.pop()?.event, 'vivic.phone.invokeDenied');
    const reply = upstream.frames.pop();
    assert.equal(reply.method, 'node.invoke.result');
    assert.equal(reply.params.ok, false);
    assert.equal(reply.params.id, 'invoke-id');
    assert.equal(reply.params.error.code, 'FORBIDDEN');
    upstream.receive({ type: 'res', id: reply.id, ok: true });
    assert.deepEqual(guest.frames, []);
  };
  for (const command of ['mobile.ui.observe','mobile.ui.act','camera.snap','location.get','custom.future'])
    rejected({ ...request, command });
  let pending;
  await permits.dispatch(async (_method, p) => {
    pending = p;
    rejected(p);
    assert.equal(permits.consume(p), true);
    rejected({ ...p, params: { other: true } });
    rejected({ ...p, nodeId: 'another' });
    upstream.receive(envelope(p));
    assert.deepEqual(guest.frames.pop(), envelope(p));
    rejected(p);
  }, request, () => {});
  rejected(pending);
  let revoked = false;
  await permits.dispatch(async (_m, p) => {
    assert.equal(permits.consume(p), true);
    revoked = true;
    rejected(p);
  }, request, () => assert.ok(!revoked));
  assert.equal(guest.readyState, 1);
  upstream.receive({ type: 'event', event: 'node.invoke.request', payload: {} });
  assert.equal(guest.readyState, 3);
  assert.equal(upstream.readyState, 3);
});

test('新任务回到 HOME 并核验前台，后台编辑任务保留未保存的草稿', async () => {
  const editorTask = { id:88, draft:'尚未保存的内容' }, recentTasks = [editorTask];
  let foreground = 'example.editor';
  const calls = [];
  await resetDesktop(async args => {
    calls.push(args);
    if (args.includes('KEYCODE_HOME')) foreground = 'com.android.launcher3';
    if (args.includes('remove') || args.includes('force-stop')) recentTasks.length = 0;
    if (args.at(-1) === 'activities') return 'topResumedActivity=ActivityRecord{aaaa u0 ' + foreground + '/.MainActivity}';
    return '';
  }, () => {}, async () => ({ package:foreground }), 'top.edsionc.vivic.debug');
  assert.deepEqual(calls, [['input','keyevent','KEYCODE_HOME'],['dumpsys','activity','activities']]);
  assert.deepEqual(recentTasks, [{ id:88, draft:'尚未保存的内容' }]);
});

test('核心 mobile_ui 把物理节点交给宿主，别名和自动选中的节点仍按解析后的身份校验', async () => {
  const { beforeTool } = await import('../lib/mobile.js');
  const binding = () => ({ nodeId: 'a'.repeat(64), legacyId: 'b'.repeat(64) });
  const policy = tabletNodePolicy(binding, () => false);
  for (const selector of [undefined, 'physical', 'c'.repeat(64), 'tablet-alias'])
    assert.equal(beforeTool({ toolName: 'mobile_ui', params: { action: 'observe', node: selector } }, {}, binding), undefined);
  for (const node of Object.values(binding())) {
    assert.equal(beforeTool({ toolName: 'mobile_ui', params: { node } }, {}, binding).block, true);
    assert.equal((await policy.handle({ nodeId: node, command: 'mobile.ui.observe', invokeNode: assert.fail })).code, 'FORBIDDEN');
  }
  assert.equal(await policy.handle({ nodeId: 'c'.repeat(64), command: 'mobile.ui.observe', invokeNode: () => 'host' }), 'host');
});
