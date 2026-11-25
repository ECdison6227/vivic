import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { TabletActivation, activationVersion } from '../lib/activation.js';
import { Phone, PhoneError } from '../lib/control.js';
import { Enrollment } from '../lib/enrollment.js';
import { projectFrame } from '../lib/screen.js';
import { handleLocal } from '../lib/transport.js';
import { mobileHooks } from '../lib/mobile.js';
import '../../voice/scripts/local-sdk.mjs';

const { registerGateway } = await import('../lib/gateway.js');
const entry = (await import('../index.js')).default;
const ctx = { sessionKey: 'agent:main:main', sessionId: randomUUID(), runId: randomUUID(),
  senderIsOwner: true, requester: { senderIsOwner: true } };
const dedicated = 'a'.repeat(64), other = 'b'.repeat(64);
const snapshot = (text = '设置', app = 'com.android.settings', snapshotId = randomUUID()) => ({
  package: app, windowTitle: app, snapshotId, nodes: [{ ref: 'n1', text, role: 'Button', bounds: [0,0,100,100],
    flags: { enabled: true, clickable: true }, actions: ['click'] }],
});
function fixture(t, activation = { confirmed: true }) {
  const events = [], log = [];
  const device = { nodeId: dedicated, state: 'ready', starts: 0, stops: 0, captures: 0,
    signature: 'initial', async start() { this.starts++; }, async stop() { this.stops++; },
    async frameSignature(check) { check(); this.captures++; return this.signature; },
    async privateScreenshot(check) { check(); this.captures++; return { width: 1280, height: 800,
      nativeWidth: 2560, nativeHeight: 1600, base64: 'frame-data', signature: this.signature, format: 'jpeg' }; },
    async privatePerform(a, check) { check(); log.push(a); },
  };
  const phone = new Phone(device, e => events.push(e), activation);
  t.after(() => phone.close());
  const { taskId } = phone.begin(ctx, { intent: '查看设置', plan: ['打开设置', '核实结果'] });
  const task = p => phone.taskAction(ctx, { taskId, ...p });
  const call = b => handleLocal(phone, b, () => {});
  const hooks = mobileHooks(call), { before: pre, result: post } = hooks;
  const before = (params, toolCallId = 'call', identity = ctx) => pre({ toolName: 'mobile_ui', params, toolCallId }, identity);
  const result = async (details, toolCallId = 'call', raw = 'raw', identity = ctx) =>
    (await post({ toolName: 'mobile_ui', toolCallId, result: { details, content: [{ type: 'text', text: raw }] } }, identity)).result;
  const observe = async (s = snapshot(), node) => {
    assert.equal((await before({ action: 'observe', node })).params.node, node || dedicated);
    return result(s);
  };
  return { phone, device, events, log, taskId, task, before, result, observe, hooks };
}
function gatewayFixture(f, handler) {
  const methods = {}, calls = [], pushes = [], backgroundCalls = [], service = new AbortController(), authority = new AbortController(), clientLife = new AbortController();
  let privateRoute;
  const auth = { target: ctx, assertCurrent() { authority.signal.throwIfAborted(); },
    retain() { return { assertCurrent: this.assertCurrent, signal: authority.signal, release() {} }; } };
  const client = { connId: 'client-A', connect: { role: 'operator', scopes: ['operator.admin', 'operator.write'] }, connectionSignal: clientLife.signal,
    internal: { authenticatedOperator: true, operatorDeviceTokenIdentity: {} } };
  const gateway = registerGateway({ registerGatewayMethod(name, handler, options) {
    assert.equal(options.sessionAccess.requiredTool, 'vivic_phone_task');
    assert.equal(options.scope, 'operator.write');
    methods[name] = handler;
  }, registerHttpRoute(route) { privateRoute = route; } }, () => f.phone, async (method, params) => {
    calls.push({ method, params });
    if (handler) return handler(method, params);
    return { ok: true, payload: { runId: params.idempotencyKey } };
  });
  gateway.start({ signal: service.signal, schedule({ run }) {
    const timer = setImmediate(run);
    return { cancel: () => clearImmediate(timer) };
  } }, async (method, params, signal) => {
    signal.throwIfAborted();
    backgroundCalls.push(method);
    calls.push({ method, params });
    return handler ? handler(method, params) : { ok: true, payload: { runId: params.idempotencyKey } };
  });
  const emit = f.phone.emit;
  f.phone.emit = event => { emit(event); gateway.progress(f.phone, event); };
  async function rpc(name, params = {}, as = client) {
    let result;
    const request = new AbortController();
    const invocation = { target: auth.target, assertCurrent() { request.signal.throwIfAborted(); auth.assertCurrent(); },
      retain() { this.assertCurrent(); return auth.retain(); } };
    await methods['vivic.phone.' + name]({ client: as, sessionAccessAuthority: invocation, signal: request.signal,
      hasCurrentClientAuthority: () => !request.signal.aborted,
      context: { broadcastToConnIds(name, payload, ids) { pushes.push({ name, payload, ids: [...ids] }); } },
      params: { sessionKey: ctx.sessionKey, taskId: f.taskId, ...params },
      respond(ok, data, error) { result = ok ? data : { error: error.message }; request.abort(); } });
    return result;
  }
  async function privateRequest(token, data) {
    let result;
    const req = Readable.from([Buffer.from(JSON.stringify(data))]);
    req.socket = { encrypted: true };
    req.headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json' };
    req.method = 'POST';
    await privateRoute.handler(req, { writeHead() {}, end(body) { result = JSON.parse(body); } });
    return result;
  }
  return { rpc, calls, pushes, clientLife, authority, privateRequest, client, backgroundCalls, service };
}

test('真实网关处理器独占输入、显式恢复与叫停只作用于原对话的运行', async t => {
  const f = fixture(t), g = gatewayFixture(f);
  const waiting = f.task({ action: 'request_user', reason: 'password', app: '示例应用' });
  const interventionId = waiting.intervention.id;
  assert.match((await g.rpc('takeover', { interventionId }, { ...g.client, internal: { ...g.client.internal, syntheticClient: true } })).error, /已认证/);
  const { token } = await g.rpc('takeover', { interventionId });
  const frame = await g.privateRequest(token, { action: 'frame' });
  assert.ok(frame.base64);
  assert.ok((await g.privateRequest(token, { action: 'type', text: 'private-string', displayFrameId: frame.displayFrameId })).error);
  assert.deepEqual(await g.privateRequest(token, { action: 'left_click', x: 5, y: 6, displayFrameId: frame.displayFrameId }), { ok: true });
  assert.ok((await g.rpc('frame')).error);
  assert.ok((await g.rpc('release', { safeToResume: true })).error);
  const args = { safeToResume: true, interventionId };
  assert.equal((await g.rpc('completeIntervention', args)).owner, 'agent');
  await g.rpc('completeIntervention', args);
  await f.phone.task.resume.work;
  assert.equal(g.calls.filter(c => c.method === 'chat.send').length, 1);
  assert.ok((await g.privateRequest(token, { action: 'frame' })).error);
  assert.equal((await g.rpc('stop')).phase, 'stopped');
  await f.phone.task.abortWork;
  assert.ok(g.calls.some(c => c.method === 'chat.abort' && c.params.runId === ctx.runId));
  assert.doesNotMatch(JSON.stringify(g.calls), /private-string/);
});
test('网关取消后无法再接管、完成、看屏；连接撤权使私有输入立即失效', async t => {
  const f = fixture(t), g = gatewayFixture(f);
  const first = await g.rpc('takeover');
  g.clientLife.abort();
  assert.ok((await g.privateRequest(first.token, { action: 'frame' })).error);
  assert.equal(f.phone.status().owner, 'user');
  const next = { ...g.client, connId: 'client-B', connectionSignal: new AbortController().signal };
  const { token } = await g.rpc('takeover', {}, next);
  const { challenge } = await g.rpc('cancel', {}, next);
  assert.equal((await g.rpc('cancel', { challenge }, next)).phase, 'cancelled');
  for (const name of ['takeover', 'completeIntervention', 'frame']) assert.ok((await g.rpc(name, {}, next)).error);
  assert.ok((await g.privateRequest(token, { action: 'frame' })).error);
});

test('交还和叫停立即回执，网关通知延迟及客户端断开不阻塞它们', { timeout: 3000 }, async t => {
  const f = fixture(t), sent = Promise.withResolvers(), aborted = Promise.withResolvers();
  const g = gatewayFixture(f, (method) => method === 'chat.send' ? sent.promise : aborted.promise);
  const { token } = await g.rpc('takeover');
  assert.equal((await g.rpc('release', { safeToResume: true })).owner, 'agent');
  assert.ok((await g.privateRequest(token, { action: 'frame' })).error);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(g.backgroundCalls, ['chat.send']);
  const notice = f.phone.task.resume.work;
  assert.equal((await g.rpc('stop')).phase, 'stopped');
  const stopping = f.phone.task.abortWork;
  g.clientLife.abort();
  sent.resolve({ ok: true });
  aborted.resolve({ ok: true });
  await Promise.all([notice, stopping]);
  assert.deepEqual(g.calls.filter(c => c.method === 'chat.abort').map(c => c.params.runId),
    [ctx.runId, f.phone.task.resume.key]);
});
test('父进程控制通道断开时清理真实子进程组', async t => {
  const { AndroidDevice } = await import('../lib/device.js');
  const { mkdtemp, rm, readFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { setTimeout: delay } = await import('node:timers/promises');
  const dir = await mkdtemp(join(import.meta.dirname, '.child-'));
  const device = new AndroidDevice(dir);
  t.after(async () => { await device.stop(); await rm(dir, { recursive: true }); });
  const marker = join(dir, 'pid');
  const guardian = device.child(process.execPath, ['-e',
    "require('node:fs').writeFileSync(process.argv[1], String(process.pid));setInterval(() => {}, 1000)", marker]);
  let pid;
  for (let i = 0; i < 100 && !pid; i++) {
    pid = Number(await readFile(marker, 'utf8').catch(() => ''));
    if (!pid) await delay(25);
  }
  assert.ok(pid);
  guardian.disconnect();
  await device.stop();
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});

test('核心 mobile_ui 在原任务固定完整节点 ID，拒绝模糊节点、跨会话及外部网关', async t => {
  const f = fixture(t);
  for (const p of [{ node: 'tablet' }, { node: other }, { gatewayUrl: 'ws://elsewhere' }, { gatewayToken: 'x' }])
    assert.equal((await f.before({ action: 'observe', ...p })).block, true);
  assert.equal((await f.before({ action: 'observe' }, 'call', { ...ctx, sessionId: 'other' })).block, true);
  const s = snapshot(), safe = await f.observe(s);
  assert.deepEqual(safe.details, s);
  assert.equal(safe.content[1].type, 'image');
  assert.doesNotMatch(JSON.stringify(safe), /"raw"/);
  const a = { action: 'act', confirmed: true, snapshotId: s.snapshotId, mobileAction: { type: 'set_text', ref: 'n1', text: '上海' } };
  assert.match((await f.before({ ...a, confirmed: false })).blockReason, /confirmed/);
  assert.match((await f.before({ ...a, snapshotId: 'old' })).blockReason, /快照/);
  assert.equal((await f.before(a)).params.node, dedicated);
  assert.equal((await f.before(a, 'duplicate')).block, true);
  const next = snapshot();
  await f.result({ outcome: { code: 'target_stale' }, requiresReobserve: true, snapshot: next });
  for (const snapshotId of [s.snapshotId, next.snapshotId]) assert.equal((await f.before({ ...a, snapshotId })).block, true);
  assert.equal((await f.observe()).content.length, 2);
});

test('只有真人显式指定其他节点才能访问，其他节点的观察不会混入专用平板截图', async t => {
  const f = fixture(t);
  const g = gatewayFixture(f, async () => ({ ok: true, payload: { nodeId: other, platform: 'android', connected: true,
    caps: ['mobileUI'], commands: ['mobile.ui.observe','mobile.ui.act'] } }));
  assert.ok((await g.rpc('allowNode', { nodeId: other, confirmed: false })).error);
  assert.ok((await g.rpc('allowNode', { nodeId: other, confirmed: true }, { ...g.client, internal: {} })).error);
  assert.equal((await g.rpc('allowNode', { nodeId: other, confirmed: true })).explicitlyAllowedNode, other);
  const captures = f.device.captures;
  assert.equal((await f.observe(snapshot(), other)).content.length, 1);
  assert.equal(f.device.captures, captures);
  const taken = await g.rpc('takeover');
  assert.ok(taken.token);
  await g.rpc('release', { safeToResume: true });
  assert.equal((await f.before({ action: 'observe', node: other })).block, true);
});

test('接管丢弃在途观察，等待介入时所有模型及旁观通道停看，交还必须重新 observe', { timeout: 3000 }, async t => {
  const f = fixture(t), g = gatewayFixture(f);
  const s = snapshot();
  await f.observe(s);
  await f.before({ action: 'observe' });
  const { token, controlPending } = await g.rpc('takeover');
  assert.equal(controlPending, true);
  assert.match((await g.privateRequest(token, { action: 'frame' })).error, /正在完成上一步/);
  const lost = await f.result(snapshot('秘密'), 'call', '秘密');
  assert.doesNotMatch(JSON.stringify(lost), /秘密|frame-data/);
  assert.ok((await g.privateRequest(token, { action: 'frame' })).base64);
  assert.ok((await g.rpc('frame')).error);
  assert.equal((await f.before({ action: 'observe' })).block, true);
  await g.rpc('release', { safeToResume: true });
  assert.equal((await f.before({ action: 'act', snapshotId: s.snapshotId, mobileAction: { type: 'global_action', name: 'home' }, confirmed: true })).block, true);
  const pending = f.task({ action: 'request_user', reason: 'login', app: '示例站点' });
  assert.equal(pending.owner, 'waiting_user');
  assert.equal((await f.before({ action: 'observe' })).block, true);
  assert.ok((await g.rpc('frame')).error);
});

test('观察和 act 自动返回的新快照均在进入模型前检查，敏感快照、原始文本及图片全部丢弃', async t => {
  for (const afterAction of [false,true]) {
    const f = fixture(t), g = gatewayFixture(f);
    await g.rpc('status', { subscribe: true });
    const s = snapshot();
    if (afterAction) {
      await f.observe(s);
      await f.before({ action: 'act', confirmed: true, snapshotId: s.snapshotId, mobileAction: { type: 'activate', ref: 'n1' } });
    } else await f.before({ action: 'observe' });
    const sensitive = snapshot('验证码 812347');
    const output = await f.result(afterAction ? { outcome: { code: 'completed' }, snapshot: sensitive } : sensitive, 'call', '812347');
    assert.equal(f.phone.status().owner, 'waiting_user');
    assert.ok((await g.rpc('frame')).error);
    assert.doesNotMatch(JSON.stringify([output,g.pushes,f.phone.status()]), /812347|frame-data/);
  }
});

test('原对话回答卡绑定付款和发送的一步、节点及快照，过期、错卡、重放均不执行', async t => {
  for (const [label, kind, code] of [['支付 10 元','payment','completed'], ['发送','send','target_stale']]) {
    const f = fixture(t), s = snapshot(label, 'example.app');
    const g = gatewayFixture(f, async method => ({ ok: true, payload: method === 'node.invoke' ? { payload: { code } } : {} }));
    await f.observe(s);
    const action = { type: 'activate', ref: 'n1' };
    assert.match((await f.before({ action: 'act', snapshotId: s.snapshotId, mobileAction: action, confirmed: true })).blockReason, /确认卡/);
    const card = f.task({ action: 'confirm', kind, recipient: '示例对象', description: label, amount: '10 元', method: '余额' }).confirmation;
    assert.match(card.card, /^\x60{3}card confirm/);
    assert.ok((await g.rpc('confirm', { confirmationId: 'wrong' })).error);
    assert.equal(g.calls.length, 0);
    const r = await g.rpc('confirm', { confirmationId: card.id });
    assert.deepEqual(r, { ok: true, status: 'pending' });
    assert.deepEqual(await g.rpc('confirm', { confirmationId: card.id }), r);
    await f.phone.task.approved.pendingWork;
    assert.equal(f.phone.status().confirmationOutcome.status, code === 'completed' ? 'approved' : 'failed');
    await g.rpc('confirm', { confirmationId: card.id });
    assert.deepEqual(g.calls.filter(c => c.method === 'node.invoke').map(c => c.params), [
      { nodeId: dedicated, command: 'mobile.ui.act', params: { snapshotId: s.snapshotId, action }, idempotencyKey: card.id }]);
    assert.equal(f.phone.observation, undefined);
  }
});

test('回答卡已受理但尚未派发时接管，后台丢弃旧动作', async t => {
  const f = fixture(t), g = gatewayFixture(f), s = snapshot('发送', 'example.app');
  await f.observe(s);
  await f.before({ action: 'act', snapshotId: s.snapshotId, mobileAction: { type: 'activate', ref: 'n1' }, confirmed: true });
  const { confirmation } = f.task({ action: 'confirm', kind: 'send', recipient: '示例对象', description: '发送问候' });
  assert.equal((await g.rpc('confirm', { confirmationId: confirmation.id })).status, 'pending');
  assert.equal((await g.rpc('takeover')).owner, 'user');
  await f.phone.task.approved.pendingWork;
  assert.deepEqual(g.backgroundCalls, []);
});

test('拦截 exec 工具中的 adb、emulator、交互命令和原始节点调用，普通命令可用', async () => {
  const pre = mobileHooks(() => { throw Error('unexpected'); }).before;
  for (const [toolName, params] of [['exec',{ command: '/sdk/platform-tools/adb devices' }],
    ['exec',{command: 'env', env: { ADB_SERVER_SOCKET: 'tcp:localhost:5041' }}],
    ['exec',{command: 'sh -c "emulator -list-avds"'}], ['process',{ data:'adb shell' }],
    ['nodes',{ action:'invoke', invokeCommand:'mobile.ui.act' }], ['nodes',{action:'screen_snapshot'}]])
    assert.equal((await pre({ toolName, params }, {})).block, true);
  assert.equal(await pre({ toolName: 'exec', params: { command: 'ls README.md' } }, {}), undefined);
});

test('正常画面按像素读回，变化后拒绝旧帧；完成摘要和最后截图仅推送给原任务', async t => {
  const f = fixture(t), g = gatewayFixture(f);
  await g.rpc('status', { subscribe: true });
  await f.observe();
  assert.equal((await g.rpc('frame')).base64, 'frame-data');
  f.device.signature = 'changed';
  assert.ok((await g.rpc('frame')).error);
  await f.observe();
  f.task({ action: 'progress', completed: 2, current: '检查完毕' });
  const done = await f.task({ action: 'finish', summary: '已检查' });
  assert.equal(done.phase, 'completed');
  assert.equal(g.pushes.at(-1).payload.finalSnapshot.base64, 'frame-data');
});

test('首次确认立即返回，冷启动及配对跨请求与连接断开继续，发一次 ready 并唤醒原会话', { timeout: 3000 }, async t => {
  const dir = await mkdtemp(join(import.meta.dirname, '.activation-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const f = fixture(t, new TabletActivation(dir)), g = gatewayFixture(f);
  const params = { accepted: true, version: activationVersion };
  const boot = Promise.withResolvers(), enroll = Promise.withResolvers(), pairing = Promise.withResolvers();
  f.device.start = async () => { f.device.starts++; await boot.promise; };
  f.device.enrollment = { async enroll(_d, rpc, guard) {
    guard(); await rpc('node.list', {}); pairing.resolve(); await enroll.promise; guard();
  } };
  assert.equal((await g.rpc('status')).phase, 'awaiting_activation');
  assert.match(f.phone.status().activation.notice, /无障碍.*封号/);
  assert.ok((await g.rpc('confirmActivation', { ...params, version: 1 })).error);
  assert.equal(f.device.starts, 0);
  for (const state of await Promise.all([g.rpc('confirmActivation', params), g.rpc('confirmActivation', params)])) {
    assert.deepEqual([state.phase,state.device,state.activation.status], ['starting','starting','starting']);
  }
  assert.equal((await f.before({ action: 'observe' })).block, true);
  // The user closes the confirming socket. A second authorized viewer can still receive readiness.
  g.clientLife.abort();
  const second = { ...g.client, connId: 'client-B', connectionSignal: new AbortController().signal };
  await g.rpc('status', { subscribe: true }, second);
  boot.resolve();
  await pairing.promise;
  assert.equal(new TabletActivation(dir).confirmed, false);
  assert.equal((await g.rpc('status', {}, second)).device, 'starting');
  enroll.resolve();
  await f.phone.task.startup.work;
  assert.equal(f.device.starts, 1);
  assert.equal(new TabletActivation(dir).confirmed, true);
  assert.equal((await g.rpc('confirmActivation', params, second)).phase, 'running');
  assert.equal(g.pushes.filter(p => p.payload.kind === 'ready').length, 1);
  assert.deepEqual(g.backgroundCalls, ['node.list','chat.send']);
  const sent = g.calls.at(-1).params;
  assert.deepEqual([sent.sessionKey,sent.sessionId], [ctx.sessionKey,ctx.sessionId]);
  assert.match(sent.message, /已就绪.*继续执行/);
});

test('启动失败后事件、状态及原对话均可见原因；同一任务可重试，旧确认不持久化', async t => {
  const dir = await mkdtemp(join(import.meta.dirname, '.activation-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const f = fixture(t, new TabletActivation(dir)), g = gatewayFixture(f);
  await g.rpc('status', { subscribe: true });
  f.device.start = async () => { throw new PhoneError('专用设备端口 5041 已被占用'); };
  const params = { accepted: true, version: activationVersion };
  assert.equal((await g.rpc('confirmActivation', params)).phase, 'starting');
  await f.phone.task.startup.work;
  const failed = (await g.rpc('status'));
  assert.equal(failed.phase, 'awaiting_activation');
  assert.match(failed.failureReason, /5041 已被占用/);
  assert.equal(new TabletActivation(dir).confirmed, false);
  assert.equal(g.pushes.find(x => x.payload.kind === 'startup_failed').payload.failureReason, failed.failureReason);
  assert.match(g.calls.at(-1).params.message, /告诉用户原因.*5041 已被占用/);
  f.device.start = async () => {};
  f.device.enrollment = { async enroll() {} };
  await g.rpc('confirmActivation', params);
  await f.phone.task.startup.work;
  assert.equal(f.phone.status().failureReason, undefined);
  assert.equal(f.phone.status().phase, 'running');
});

test('后台唤醒只批准本任务签发的运行，写权限轮次可查任务并 observe/act', async t => {
  const f = fixture(t, { confirmed: false, confirm() { this.confirmed = true; } });
  f.device.enrollment = { async enroll() {} };
  const ack = Promise.withResolvers(), sent = Promise.withResolvers();
  const g = gatewayFixture(f, async (method, p) => {
    assert.equal(method, 'chat.send');
    sent.resolve(p);
    return ack.promise;
  });
  await g.rpc('confirmActivation', { version: activationVersion, accepted: true });
  const { idempotencyKey } = await sent.promise;
  const wake = { ...ctx, runId: idempotencyKey, senderIsOwner: false, requester: { senderIsOwner: false } };
  assert.equal(f.phone.taskAction(wake, { action: 'status' }).taskId, f.taskId);
  const direct = (p, c = wake) => f.before(p, randomUUID(), c);
  for (const id of [{ ...wake, sessionKey: 'agent:other:main' }, { ...wake, sessionId: 'replacement' },
    { ...wake, runId: ctx.runId }, { ...wake, runId: randomUUID(), requester: undefined }]) {
    assert.equal((await direct({ action: 'observe' }, id)).block, true);
    assert.throws(() => f.phone.taskAction(id, { action: 'status' }), /所有者/);
  }
  assert.throws(() => f.phone.taskAction(wake, { action: 'begin', intent: '其他任务', plan: ['开始'] }), /所有者/);
  assert.throws(() => f.phone.taskAction(wake, { action: 'status', taskId: 'unrelated' }), /所有者/);
  assert.equal((await f.before({ action: 'observe' }, 'wake-observe', wake)).params.node, dedicated);
  const snap = snapshot();
  assert.deepEqual((await f.result(snap, 'wake-observe', 'raw', wake)).details, snap);
  assert.equal((await f.before({ action: 'act', mobileAction: { type: 'global_action', name: 'home' },
    confirmed: true, snapshotId: snap.snapshotId }, 'wake-act', { ...wake, requester: undefined })).params.node, dedicated);
  await f.result({ outcome: { code: 'completed' }, snapshot: snap }, 'wake-act', 'raw', wake);
  // A dispatch acknowledgement naming another run must never delegate the tablet to it.
  const otherRun = randomUUID();
  ack.resolve({ ok: true, payload: { runId: otherRun } });
  await f.phone.task.startup.work;
  assert.equal((await direct({ action: 'observe' }, { ...wake, runId: otherRun })).block, true);
  await f.hooks.end({ runId: wake.runId }, wake);
  assert.equal((await direct({ action: 'observe' })).block, true);
});

test('缺失身份、目录内嵌调用及被拒的预检不占用平板', async t => {
  const f = fixture(t);
  for (const [id, callId, reason] of [
    [{ ...ctx, sessionId: undefined }, 'c', /会话身份/],
    [{ ...ctx, runId: undefined }, 'c', /运行或工具调用/],
    [ctx, '', /运行或工具调用/], [ctx, 'tool_call:parent:mobile_ui:1', /直接调用/],
    [{ ...ctx, requester: {} }, 'c', /所有者/],
  ]) {
    assert.match((await f.before({ action: 'observe' }, callId, id)).blockReason, reason);
    assert.equal(f.phone.busy, undefined);
  }
  f.device.frameSignature = async () => { throw new PhoneError('截图失败'); };
  assert.match((await f.before({ action: 'observe' })).blockReason, /截图失败/);
  assert.equal(f.phone.busy, undefined);
});

test('内嵌或冲突的宿主标识无法借用在途的顶层调用，结果和清理回调均与设备隔离', async t => {
  const f = fixture(t);
  const direct = 'direct-call', nested = 'tool_call:direct:mobile_ui:1';
  await f.before({ action: 'observe' }, direct);
  for (const [eventId, contextId] of [[nested, direct], [direct, nested], [undefined, nested], [direct, 'another-call']]) {
    const event = { toolName: 'mobile_ui', toolCallId: eventId, params: { action: 'observe', toolCallId: direct } };
    const host = { ...ctx, toolCallId: contextId };
    assert.equal((await f.hooks.before(event, host)).block, true);
    let rawReads = 0;
    const output = await f.hooks.result({ ...event, get result() { rawReads++; return { details: snapshot('秘密') }; } }, host);
    assert.equal(rawReads, 0);
    assert.equal(output.result.details.status, 'blocked');
    await f.hooks.after({ ...event, error: '测试失败' }, host);
    assert.ok(f.phone.busy);
  }
  const result = await f.result(snapshot('验证码'), direct, 'private-tablet-fixture');
  assert.equal(f.phone.status().owner, 'waiting_user');
  assert.doesNotMatch(JSON.stringify(result), /验证码|private-tablet-fixture|frame-data/);
  assert.equal(f.phone.busy, undefined);
});

test('确认者撤权后唤醒轮次失效，在途结果隐藏，下一步不会沿用旧占用', async t => {
  for (const revokeDuringPreflight of [true, false]) {
    const f = fixture(t), g = gatewayFixture(f);
    await g.rpc('takeover');
    await g.rpc('release', { safeToResume: true });
    await f.phone.task.resume.work;
    const wake = { ...ctx, runId: f.phone.task.resume.key, requester: { senderIsOwner: false } };
    if (revokeDuringPreflight) f.device.frameSignature = async () => { g.authority.abort(); return 'initial'; };
    const response = await f.before({ action: 'observe' }, 'in-flight', wake);
    if (revokeDuringPreflight) assert.equal(response.block, true);
    else {
      assert.ok(response.params);
      g.authority.abort();
      const result = await f.result(snapshot('不能外发'), 'in-flight', '', wake);
      assert.doesNotMatch(JSON.stringify(result), /不能外发|frame-data/);
    }
    assert.equal(f.phone.busy, undefined);
    assert.equal((await f.before({ action: 'observe' }, 'next', wake)).block, true);
  }
});

test('启动、配对或 quietUpdates 失败不占用平板，同一任务重试后可观察', async t => {
  const dir = await mkdtemp(join(import.meta.dirname, '.activation-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const f = fixture(t, new TabletActivation(dir));
  const node = { nodeId: dedicated, connected: true, platform: 'android', caps: ['mobileUI'],
    commands: ['mobile.ui.act', 'mobile.ui.observe'] };
  let fail;
  const stage = name => { assert.equal(f.phone.busy, undefined); if (fail === name) throw new PhoneError(name); };
  f.device.start = async () => stage('启动');
  f.device.life = new AbortController();
  f.device.enrollment = new Enrollment(dir);
  f.device.enrollment.save({ nodeId: dedicated });
  f.device.enableControl = async () => {};
  f.device.quietUpdates = async () => stage('quietUpdates');
  const g = gatewayFixture(f, async method => {
    if (method === 'node.pair.list') { stage('配对'); return { ok: true, payload: { paired: [node] } }; }
    return { ok: true, payload: method === 'node.list' ? { nodes: [node] } : {} };
  });
  for (fail of ['启动', '配对', 'quietUpdates', undefined]) {
    await g.rpc('confirmActivation', { accepted: true, version: activationVersion });
    await f.phone.task.startup.work;
    assert.equal(f.phone.status().failureReason, fail);
    assert.equal(f.phone.busy, undefined);
  }
  await f.observe();
});

test('面板正在刷新时，助手等待该帧收尾再观察；刷新失败同样释放独占', async t => {
  const f = fixture(t), started = Promise.withResolvers(), frame = Promise.withResolvers();
  const g = gatewayFixture(f, async () => { started.resolve(); return frame.promise; });
  const read = g.rpc('frame');
  await started.promise;
  const observe = f.before({ action: 'observe' }, 'agent');
  frame.reject(new PhoneError('刷新超时'));
  assert.match((await read).error, /刷新超时/);
  assert.equal((await observe).params.node, dedicated);
  await f.result(snapshot(), 'agent');
  assert.equal(f.phone.busy, undefined);
});

test('宿主抛错、取消或结束轮次而没有结果中间件时释放占用，迟到回调不影响新调用', async t => {
  const f = fixture(t), c = new AbortController();
  const after = (toolCallId, id = ctx) => f.hooks.after({ toolName: 'mobile_ui', toolCallId, error: '执行失败' }, id);
  await f.before({ action: 'observe' }, 'first');
  await after('first', { ...ctx, sessionId: 'other' });
  await after('unrelated');
  assert.ok(f.phone.busy);
  await after('first');
  assert.equal(f.phone.busy, undefined);
  await f.before({ action: 'observe' }, 'second', { ...ctx, abortSignal: c.signal });
  const done = f.phone.busy;
  c.abort();
  await done;
  assert.equal(f.phone.busy, undefined);
  await f.before({ action: 'observe' }, 'third');
  await after('first');
  await f.result(snapshot('过期内容'), 'second');
  assert.ok(f.phone.busy);
  await f.hooks.end({ runId: ctx.runId }, { ...ctx, sessionKey: 'agent:other:main' });
  assert.ok(f.phone.busy);
  await f.hooks.end({ runId: ctx.runId }, ctx);
  assert.equal(f.phone.busy, undefined);
  await f.observe();
});

test('结果传输或截图失败时隐藏内容并释放占用；回执丢失也能回收预检', async t => {
  const f = fixture(t);
  for (const method of ['beforeMobile', 'mobileResult']) {
    const hooks = mobileHooks(async b => {
      if (method === 'mobileResult' && b.method === method) throw new PhoneError('传输失败');
      const v = await handleLocal(f.phone, b, () => {});
      if (b.method === method) throw new PhoneError('回执丢失');
      return v;
    });
    const e = { toolName: 'mobile_ui', toolCallId: randomUUID(), params: { action: 'observe' } };
    const res = await hooks.before(e, ctx);
    if (method === 'beforeMobile') assert.equal(res.block, true);
    else {
      assert.ok(f.phone.busy);
      const output = await hooks.result({ ...e, result: { details: snapshot('敏感内容') } }, ctx);
      assert.doesNotMatch(JSON.stringify(output), /敏感内容/);
    }
    assert.equal(f.phone.busy, undefined);
  }
  await f.before({ action: 'observe' });
  f.device.privateScreenshot = async () => { throw new PhoneError('设备截图中断'); };
  assert.equal((await f.result(snapshot())).details.status, 'blocked');
  assert.equal(f.phone.busy, undefined);
  await assert.rejects(f.phone.exclusive(async () => { throw new PhoneError('独占步骤失败'); }), /独占步骤失败/);
  assert.equal(f.phone.busy, undefined);
});

test('就绪通知未送达时保留面板结果，重试复用同一唤醒标识且不重启设备', async t => {
  const activation = { confirmed: false, confirm() { this.confirmed = true; } };
  const f = fixture(t, activation);
  let online = false;
  const g = gatewayFixture(f, async () => ({ ok: online }));
  await g.rpc('status', { subscribe: true });
  const params = { accepted: true, version: activationVersion };
  f.device.enrollment = { async enroll() {} };
  await g.rpc('confirmActivation', params);
  await f.phone.task.startup.work;
  assert.equal(f.phone.status().phase, 'running');
  assert.match(f.phone.status().notificationError, /通知未送达/);
  assert.ok(g.pushes.some(p => p.payload.kind === 'notification_failed'));
  online = true;
  await g.rpc('confirmActivation', params);
  await f.phone.task.startup.work;
  assert.equal(f.phone.status().notificationError, undefined);
  assert.equal(f.device.starts, 1);
  assert.equal(g.calls.length, 3);
  assert.equal(new Set(g.calls.map(c => c.params.idempotencyKey)).size, 1);
});

test('后台授权被撤销或服务停止时收回正在启动的设备，不向已失权的会话发送通知', async t => {
  for (const source of ['authority', 'service']) {
    const activation = { confirmed: false, confirm() { assert.fail('unexpected activation'); } };
    const f = fixture(t, activation), g = gatewayFixture(f);
    const boot = Promise.withResolvers(), entered = Promise.withResolvers();
    f.device.start = async () => { entered.resolve(); await boot.promise; };
    await g.rpc('confirmActivation', { accepted: true, version: activationVersion });
    await entered.promise;
    g[source].abort();
    boot.resolve();
    await f.phone.task.startup.work;
    assert.equal(f.phone.status().phase, 'awaiting_activation');
    assert.ok(f.device.stops);
    assert.equal(g.calls.length, 0);
  }
});

test('插件声明三种模型运行时的结果过滤器并注册内置工具的前置钩子', async () => {
  const entry = (await import('../index.js')).default;
  const methods = [], hooks = [];
  let middleware;
  entry.register({ registerTool() {}, on(n) { hooks.push(n); }, registerGatewayMethod(n) { methods.push(n); },
    registerAgentToolResultMiddleware(_f, o) { middleware = o; }, registerHttpRoute() {}, registerService() {} });
  assert.ok(methods.includes('vivic.phone.confirmActivation'));
  assert.ok(methods.includes('vivic.phone.allowNode'));
  assert.ok(hooks.includes('before_tool_call'));
  assert.ok(hooks.includes('after_tool_call'));
  assert.ok(hooks.includes('agent_end'));
  assert.deepEqual(middleware.matcher, ['mobile_ui']);
  const image = await projectFrame(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAQAAAAICAIAAABRUclSAAAADElEQVR4nGNgoA8AAABoAAGwgnEqAAAAAElFTkSuQmCC','base64'));
  assert.deepEqual([image.width,image.height,image.format],[4,8,'jpeg']);
});

test('客户端画面变化后经过独立语义核验，验证码页面及失权后的在途刷新均停看', async t => {
  for (const takeover of [false, true]) {
    const f = fixture(t), dispatched = Promise.withResolvers(), reply = Promise.withResolvers();
    const g = gatewayFixture(f, async (name, p) => {
      assert.equal(name, 'node.invoke');
      assert.equal(p.nodeId, dedicated);
      assert.equal(p.command, 'mobile.ui.observe');
      dispatched.resolve();
      return reply.promise;
    });
    await f.observe();
    f.device.signature = 'next';
    const view = g.rpc('frame');
    await dispatched.promise;
    const taken = takeover ? g.rpc('takeover') : undefined;
    reply.resolve({ ok: true, payload: { payload: snapshot('验证码 132465') } });
    const result = await view;
    assert.ok(result.error);
    assert.doesNotMatch(JSON.stringify([result, g.pushes, f.phone.status()]), /132465|frame-data/);
    if (taken) assert.ok((await taken).token);
    else assert.equal(f.phone.status().intervention.reason, 'verification_code');
  }
});

test('首启期间叫停后迟到的配对结果不能持久启用或唤醒助手', async t => {
  const dir = await mkdtemp(join(import.meta.dirname, '.activation-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const f = fixture(t, new TabletActivation(dir)), g = gatewayFixture(f);
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  f.device.enrollment = { async enroll() { started.resolve(); await finish.promise; } };
  const request = g.rpc('confirmActivation', { accepted: true, version: activationVersion });
  await started.promise;
  assert.equal((await g.rpc('stop')).phase, 'stopped');
  finish.resolve();
  assert.equal((await request).phase, 'starting');
  await f.phone.task.startup.work;
  assert.equal(new TabletActivation(dir).confirmed, false);
  assert.ok(!g.calls.some(c => c.method === 'chat.send'));
});

test('交还后只有捕获稳定新截图才能继续，语义结果和旁观帧不能代替', async t => {
  const f = fixture(t), g = gatewayFixture(f);
  await g.rpc('takeover');
  await g.rpc('release', { safeToResume: true });
  const s = snapshot();
  await f.before({ action: 'observe' });
  f.device.signature = 'transition';
  assert.equal((await f.result(s)).content.length, 1);
  const act = { action: 'act', snapshotId: s.snapshotId, confirmed: true, mobileAction: { type: 'activate', ref: 'n1' } };
  assert.match((await f.before(act)).blockReason, /新截图/);
  const fresh = snapshot();
  assert.equal((await f.observe(fresh)).content[1].type, 'image');
  assert.ok((await f.before({ ...act, snapshotId: fresh.snapshotId })).params);
  await f.result({ outcome: { code: 'completed' }, snapshot: snapshot() });
});

test('空闲到期时停止设备并使旧任务入口失效', async t => {
  const f = fixture(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  f.phone.touch();
  t.mock.timers.tick(15 * 60000);
  assert.equal(f.phone.task.phase, 'stopped');
  assert.ok(f.device.stops > 0);
  assert.equal((await f.before({ action: 'observe' })).block, true);
});

test('真实平板横竖位图都按长边缩放到 1280，返回原生像素尺寸', async () => {
  const { deflateSync, crc32 } = await import('node:zlib');
  function chunk(name, data) {
    const body = Buffer.concat([Buffer.from(name), data]);
    const size = Buffer.alloc(4), crc = Buffer.alloc(4);
    size.writeUInt32BE(data.length); crc.writeUInt32BE(crc32(body));
    return Buffer.concat([size, body, crc]);
  }
  for (const [width,height] of [[2560,1600],[1600,2560]]) {
    const header = Buffer.alloc(13);
    header.writeUInt32BE(width); header.writeUInt32BE(height,4); header[8] = 8;
    const png = Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'), chunk('IHDR',header),
      chunk('IDAT',deflateSync(Buffer.alloc(height * (width + 1)))), chunk('IEND',Buffer.alloc(0))]);
    const f = await projectFrame(png);
    assert.deepEqual([f.width,f.height,f.nativeWidth,f.nativeHeight], [width/2,height/2,width,height]);
  }
});
