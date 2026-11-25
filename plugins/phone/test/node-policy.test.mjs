import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { NodePermits, tabletName, tabletNodePolicy } from '../lib/node-policy.js';
import { relayNodeLink } from '../lib/node-link.js';
import { resetDesktop } from '../lib/desktop.js';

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

test('专用连接只交付网关已核验的一次性调用，保留握手，所有其他命令在安卓前被拒绝', async () => {
  class Socket extends EventEmitter {
    readyState = 1;
    frames = [];
    send(data) { this.frames.push(JSON.parse(data.toString())); }
    terminate() { this.readyState = 3; }
    receive(frame) { this.emit('message', Buffer.from(JSON.stringify(frame)), false); }
  }
  const guest = new Socket(), upstream = new Socket(), permits = new NodePermits();
  relayNodeLink(guest, upstream, req => permits.consume(req, true));
  const handshake = { type: 'event', event: 'connect.challenge', payload: { nonce: 'test' } };
  upstream.receive(handshake);
  assert.deepEqual(guest.frames.pop(), handshake);
  const connect = { type: 'req', id: 'auth', method: 'connect', params: {} };
  guest.receive(connect);
  assert.deepEqual(upstream.frames.pop(), connect);
  const request = { nodeId: 'a'.repeat(64), command: 'mobile.ui.observe', params: {} };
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

test('清理前台与最近任务并验证桌面，剩余任务阻止开放设备', async () => {
  for (const clear of [true, false]) {
    let pkg = 'example.private', tasks = ['88'];
    const calls = [];
    const shell = async args => {
      calls.push(args);
      if (args.at(-1) === 'activities') return 'topResumedActivity=ActivityRecord{aaaa u0 ' + pkg + '/.MainActivity}';
      if (args.at(-1) === 'recents') return 'ACTIVITY MANAGER RECENT TASKS\n' + tasks.map(id => '* Recent #0: Task{aaa #' + id + ' type=standard A=10110:example.background U=0}').join('\n');
      if (args.includes('KEYCODE_HOME')) pkg = 'com.android.launcher3';
      if (args.includes('remove') && clear) tasks = [];
      return '';
    };
    const result = resetDesktop(shell, () => {});
    if (clear) await result;
    else await assert.rejects(result, /最近任务/);
    assert.ok(calls.some(a => a.includes('force-stop') && a.includes('example.private')));
    assert.ok(calls.some(a => a.includes('force-stop') && a.includes('example.background')));
    assert.ok(calls.some(a => a.includes('remove') && a.includes('88')));
  }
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
