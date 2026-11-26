import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { TabletActivation, activationVersion, gatewayOwner, ownerKey, toolIdentity } from '../lib/activation.js';
import { Phone, PhoneError } from '../lib/control.js';
import { Enrollment } from '../lib/enrollment.js';
import { projectFrame } from '../lib/screen.js';
import { handleLocal } from '../lib/transport.js';
import { beforeTool, tabletTool } from '../lib/mobile.js';
import '../../voice/scripts/local-sdk.mjs';

const { registerGateway } = await import('../lib/gateway.js');
const entry = (await import('../index.js')).default;
const ctx = { sessionKey: 'agent:main:main', sessionId: randomUUID(), runId: randomUUID(),
  messageChannel: 'webchat', requesterSenderId: 'owner-a', senderIsOwner: true, requester: { senderIsOwner: true } };
const dedicated = 'a'.repeat(64), other = 'b'.repeat(64);
const readyNode = { nodeId: dedicated, connected: true, paired: true, approvalState: 'approved', platform: 'android',
  caps: ['mobileUI'], commands: ['mobile.ui.observe', 'mobile.ui.act'] };
const snapshot = (text = '设置', app = 'com.android.settings', snapshotId = randomUUID()) => ({
  package: app, windowTitle: app, snapshotId, nodes: [{ ref: 'n1', text, role: 'Button', bounds: [0,0,100,100],
    flags: { enabled: true, clickable: true }, actions: ['click'] }],
});
async function fixture(t, activation = { confirmed: true }, initial = ctx) {
  if (!(activation instanceof TabletActivation)) {
    activation.ownerId = activation.confirmed ? ownerKey(ctx.requesterSenderId) : undefined;
    activation.bind = function (owner) { this.ownerId = owner; };
  }
  const events = [], log = [];
  const device = { nodeId: dedicated, life: new AbortController(), state: 'ready', starts: 0, stops: 0, captures: 0,
    signature: 'initial', async privateScreenSource() { return false; }, async resetDesktop(guard) { guard(); }, async start() { this.starts++; }, async stop() { this.stops++; },
    async frameSignature(check) { check(); this.captures++; return this.signature; },
    async privateScreenshot(check) { check(); this.captures++; return { width: 1280, height: 800,
      nativeWidth: 2560, nativeHeight: 1600, base64: 'frame-data', signature: this.signature, format: 'jpeg' }; },
    async privatePerform(a, check) { check(); log.push(a); },
  };
  const phone = new Phone(device, e => events.push(e), activation);
  t.after(() => phone.close());
  let deviceSnapshot;
  phone.rpc = async method => ({ ok: true, payload: method === 'node.list' ? { nodes: [readyNode] } : { payload: deviceSnapshot } });
  const { taskId } = await handleLocal(phone, { method: 'task', ctx: toolIdentity(initial),
    params: { action: 'begin', intent: '查看设置', plan: ['打开设置', '核实结果'] } }, () => {});
  const task = p => phone.taskAction(ctx, { taskId, ...p });
  const before = async (params, toolCallId = 'call', identity = ctx) => {
    try { return { params: await phone.beforeMobile({ ...identity, toolCallId }, params, () => {}) }; }
    catch (error) { return { block: true, blockReason: error.message }; }
  };
  const result = async (details, toolCallId = 'call', _raw, identity = ctx) => {
    deviceSnapshot = details?.snapshot ?? details;
    try { return await phone.mobileResult({ ...identity, toolCallId }, details, () => {}); }
    catch (error) { return { content: [{ type: 'text', text: error.message }], details: { status: 'blocked' } }; }
  };
  const operate = (params = { action: 'observe' }, identity = ctx, check = () => {}) =>
    handleLocal(phone, { method: 'tablet', ctx: { ...identity, toolCallId: randomUUID() }, params }, check);
  const observe = async (s = snapshot(), node) => {
    assert.equal((await before({ action: 'observe', node })).params.node, node || dedicated);
    return result(s);
  };
  return { phone, device, events, log, taskId, task, before, result, observe, operate };
}
function gatewayFixture(f, handler) {
  const methods = {}, calls = [], pushes = [], backgroundCalls = [], service = new AbortController(), authority = new AbortController(), clientLife = new AbortController();
  let privateRoute;
  const auth = { target: ctx, assertCurrent() { authority.signal.throwIfAborted(); },
    retain() { return { assertCurrent: this.assertCurrent, signal: authority.signal, release() {} }; } };
  const client = { connId: 'client-A', authenticatedUserProfile: { profileId: 'owner-a' }, connect: { role: 'operator', scopes: ['operator.admin', 'operator.write'] }, connectionSignal: clientLife.signal,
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
  const f = await fixture(t), g = gatewayFixture(f);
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
  const f = await fixture(t), g = gatewayFixture(f);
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
  const f = await fixture(t), sent = Promise.withResolvers(), aborted = Promise.withResolvers();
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

test('操作工具在原任务固定完整节点 ID，拒绝模糊节点、跨会话及外部网关', async t => {
  const f = await fixture(t);
  for (const p of [{ node: 'tablet' }, { node: other }, { gatewayUrl: 'ws://elsewhere' }, { gatewayToken: 'x' }])
    assert.equal((await f.before({ action: 'observe', ...p })).block, true);
  assert.equal((await f.before({ action: 'observe' }, 'call', { ...ctx, sessionId: 'other' })).block, true);
  const s = snapshot();
  Object.assign(s.nodes[0], { role: 'text_field', actions: ['set_text'] });
  s.nodes[0].flags.editable = true;
  const safe = await f.observe(s);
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
  const f = await fixture(t);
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
  const f = await fixture(t), g = gatewayFixture(f);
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
    const f = await fixture(t), g = gatewayFixture(f);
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

function transaction(kind) {
  const s = snapshot(kind === 'payment' ? '付款' : '发送', 'example.app');
  s.nodes[0].parentRef = 'form';
  const fields = kind === 'payment' ? [['recipient','示例商户'], ['amount','100 元'], ['payment_method','余额']] :
    [['recipient','张三'], ['body','设备上的正文']];
  for (const [field, text] of fields) s.nodes.push({ ...s.nodes[0], ref: 'n' + (s.nodes.length + 1),
    role: 'text_field', viewId: 'example.app:id/' + field, text, flags: { editable: true, enabled: true }, actions: ['set_text'] });
  s.nodes.push({ ...s.nodes[0], ref: 'form', parentRef: null, text: null, role: 'node', viewId: 'example.app:id/form', flags: {} });
  return s;
}
test('原对话回答卡绑定付款和发送的一步、节点及快照，过期、错卡、重放均不执行', async t => {
  for (const [label, kind, code] of [['支付 10 元','payment','completed'], ['发送','send','target_stale']]) {
    const f = await fixture(t), s = transaction(kind);
    const fresh = { ...s, snapshotId: randomUUID() };
    const g = gatewayFixture(f, async (method, p) => ({ ok: true, payload: method === 'node.invoke' ?
      { payload: p.command === 'mobile.ui.observe' ? fresh : { code } } : {} }));
    await f.observe(s);
    const action = { type: 'activate', ref: 'n1' };
    assert.match((await f.before({ action: 'act', snapshotId: s.snapshotId, mobileAction: action, confirmed: true })).blockReason, /确认卡/);
    const card = (await f.task({ action: 'confirm', kind, recipient: '示例对象', description: label, amount: '10 元', method: '余额' })).confirmation;
    assert.match(card.card, /^\x60{3}card confirm/);
    assert.match(card.card, kind === 'payment' ? /100 元/ : /设备上的正文/);
    assert.doesNotMatch(card.card, /10 元|示例对象/);
    assert.ok((await g.rpc('confirm', { confirmationId: 'wrong' })).error);
    assert.equal(g.calls.length, 0);
    const r = await g.rpc('confirm', { confirmationId: card.id });
    assert.deepEqual(r, { ok: true, status: 'pending' });
    assert.deepEqual(await g.rpc('confirm', { confirmationId: card.id }), r);
    await f.phone.task.approved.pendingWork;
    assert.equal(f.phone.status().confirmationOutcome.status, code === 'completed' ? 'approved' : 'failed');
    await g.rpc('confirm', { confirmationId: card.id });
    const invokes = g.calls.filter(c => c.method === 'node.invoke').map(c => c.params);
    assert.deepEqual(invokes.map(i => i.command), ['mobile.ui.observe', 'mobile.ui.act']);
    assert.deepEqual(invokes[1].params, { snapshotId: fresh.snapshotId, action });
    assert.notEqual(invokes[1].idempotencyKey, card.id);
    assert.equal(f.phone.observation, undefined);
  }
});

test('回答卡已受理但尚未派发时接管，后台丢弃旧动作', async t => {
  const f = await fixture(t), g = gatewayFixture(f), s = transaction('send');
  await f.observe(s);
  await f.before({ action: 'act', snapshotId: s.snapshotId, mobileAction: { type: 'activate', ref: 'n1' }, confirmed: true });
  const { confirmation } = await f.task({ action: 'confirm', kind: 'send', recipient: '示例对象', description: '发送问候' });
  assert.equal((await g.rpc('confirm', { confirmationId: confirmation.id })).status, 'pending');
  assert.equal((await g.rpc('takeover')).owner, 'user');
  await f.phone.task.approved.pendingWork;
  assert.deepEqual(g.backgroundCalls, []);
});

test('拦截 exec 工具中的 adb、emulator、交互命令和原始节点调用，普通命令可用', async () => {
  const pre = beforeTool;
  for (const [toolName, params] of [['exec',{ command: '/sdk/platform-tools/adb devices' }],
    ['exec',{command: 'env', env: { ADB_SERVER_SOCKET: 'tcp:localhost:5661' }}],
    ['exec',{command: 'sh -c "emulator -list-avds"'}], ['process',{ data:'adb shell' }],
    ['nodes',{ action:'invoke', invokeCommand:'mobile.ui.act' }], ['nodes',{action:'screen_snapshot'}]])
    assert.equal((await pre({ toolName, params }, {})).block, true);
  assert.equal(await pre({ toolName: 'exec', params: { command: 'ls README.md' } }, {}), undefined);
});

test('正常画面按像素读回，变化后拒绝旧帧；完成摘要和最后截图仅推送给原任务', async t => {
  const f = await fixture(t), g = gatewayFixture(f);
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
  const f = await fixture(t, new TabletActivation(dir)), g = gatewayFixture(f);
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
  const f = await fixture(t, new TabletActivation(dir)), g = gatewayFixture(f);
  await g.rpc('status', { subscribe: true });
  f.device.start = async () => { throw new PhoneError('专用设备端口 5661 已被占用'); };
  const params = { accepted: true, version: activationVersion };
  assert.equal((await g.rpc('confirmActivation', params)).phase, 'starting');
  await f.phone.task.startup.work;
  const failed = (await g.rpc('status'));
  assert.equal(failed.phase, 'awaiting_activation');
  assert.match(failed.failureReason, /5661 已被占用/);
  assert.equal(new TabletActivation(dir).confirmed, false);
  assert.equal(g.pushes.find(x => x.payload.kind === 'startup_failed').payload.failureReason, failed.failureReason);
  assert.match(g.calls.at(-1).params.message, /告诉用户原因.*5661 已被占用/);
  f.device.start = async () => {};
  f.device.enrollment = { async enroll() {} };
  await g.rpc('confirmActivation', params);
  await f.phone.task.startup.work;
  assert.equal(f.phone.status().failureReason, undefined);
  assert.equal(f.phone.status().phase, 'running');
});

test('后台唤醒只批准本任务签发的运行，写权限轮次可查任务并 observe/act', async t => {
  const f = await fixture(t, { confirmed: false, confirm() { this.confirmed = true; } });
  f.device.enrollment = { async enroll() {} };
  const ack = Promise.withResolvers(), sent = Promise.withResolvers();
  const g = gatewayFixture(f, async (method, p) => {
    assert.equal(method, 'chat.send');
    sent.resolve(p);
    return ack.promise;
  });
  await g.rpc('confirmActivation', { version: activationVersion, accepted: true });
  const { idempotencyKey } = await sent.promise;
  const wake = { ...ctx, runId: idempotencyKey, requesterSenderId: undefined, senderIsOwner: false, requester: { senderIsOwner: false } };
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
  f.phone.endRun(wake);
  assert.equal((await direct({ action: 'observe' })).block, true);
});

test('缺失身份及被拒的预检不占用平板', async t => {
  const f = await fixture(t);
  for (const [id, callId, reason] of [
    [{ ...ctx, sessionId: undefined }, 'c', /会话身份/],
    [{ ...ctx, runId: undefined }, 'c', /运行或工具调用/],
    [ctx, '', /运行或工具调用/],
    [{ ...ctx, senderIsOwner: false, requesterSenderId: 'stranger' }, 'c', /所有者/],
  ]) {
    assert.match((await f.before({ action: 'observe' }, callId, id)).blockReason, reason);
    assert.equal(f.phone.busy, undefined);
  }
  f.device.frameSignature = async () => { throw new PhoneError('截图失败'); };
  assert.match((await f.before({ action: 'observe' })).blockReason, /截图失败/);
  assert.equal(f.phone.busy, undefined);
});

test('确认者撤权后唤醒轮次失效，在途结果隐藏，下一步不会沿用旧占用', async t => {
  for (const revokeDuringPreflight of [true, false]) {
    const f = await fixture(t), g = gatewayFixture(f);
    await g.rpc('takeover');
    await g.rpc('release', { safeToResume: true });
    await f.phone.task.resume.work;
    const wake = { ...ctx, runId: f.phone.task.resume.key, senderIsOwner: false, requester: { senderIsOwner: false } };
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
  const f = await fixture(t, new TabletActivation(dir));
  const node = readyNode;
  let fail;
  const stage = name => { assert.equal(f.phone.busy, undefined); if (fail === name) throw new PhoneError(name); };
  f.device.start = async () => {
    stage('启动');
    f.device.enrollment.save({ nodeId: dedicated });
  };
  f.device.life = new AbortController();
  f.device.enrollment = new Enrollment(dir);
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
  const f = await fixture(t), started = Promise.withResolvers(), frame = Promise.withResolvers();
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

test('网关失败、取消、结束轮次和迟到结果均不能泄露内容或遗留占用', async t => {
  const f = await fixture(t);
  const controller = new AbortController();
  for (const reason of ['gateway', 'end', 'abort']) {
    const entered = Promise.withResolvers(), reply = Promise.withResolvers();
    f.phone.rpc = async () => { entered.resolve(); return reply.promise; };
    const op = f.operate(undefined, ctx, () => controller.signal.throwIfAborted());
    await entered.promise;
    f.phone.endRun({ ...ctx, sessionId: 'other' });
    assert.ok(f.phone.busy);
    if (reason === 'end') f.phone.endRun(ctx);
    if (reason === 'abort') controller.abort();
    if (reason === 'gateway') reply.reject(new PhoneError('节点未响应'));
    else reply.resolve({ ok: true, payload: { payload: snapshot('OTP 4321') } });
    await assert.rejects(op, error => !/4321|frame-data/.test(error.message));
    assert.equal(f.phone.busy, undefined);
  }
  f.phone.rpc = async () => ({ ok: true, payload: { payload: snapshot() } });
  f.device.privateScreenshot = async () => { throw new PhoneError('截图中断'); };
  await assert.rejects(f.operate(), /截图中断/);
  assert.equal(f.phone.busy, undefined);
});

test('就绪通知未送达时保留面板结果，重试复用同一唤醒标识且不重启设备', async t => {
  const activation = { confirmed: false, confirm() { this.confirmed = true; } };
  const f = await fixture(t, activation);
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
    const f = await fixture(t, activation), g = gatewayFixture(f);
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

test('插件注册顶层工具、网关节点策略和防绕行钩子', async () => {
  const entry = (await import('../index.js')).default;
  const methods = [], hooks = [], commands = [];
  const tools = [];
  entry.register({ registerTool(_f, options) { tools.push(options.name); }, registerNodeInvokePolicy(policy) { commands.push(...policy.commands); }, on(n) { hooks.push(n); }, registerGatewayMethod(n) { methods.push(n); },
    registerHttpRoute() {}, registerService() {} });
  assert.ok(methods.includes('vivic.phone.confirmActivation'));
  assert.ok(methods.includes('vivic.phone.allowNode'));
  assert.ok(commands.includes('mobile.ui.act') && commands.includes('mobile.ui.observe'));
  assert.ok(hooks.includes('before_tool_call'));
  assert.ok(tools.includes('vivic_tablet'));
  assert.ok(hooks.includes('agent_end'));

  const image = await projectFrame(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAQAAAAICAIAAABRUclSAAAADElEQVR4nGNgoA8AAABoAAGwgnEqAAAAAElFTkSuQmCC','base64'));
  assert.deepEqual([image.width,image.height,image.format],[4,8,'jpeg']);
});

test('客户端画面变化后经过独立语义核验，验证码页面及失权后的在途刷新均停看', async t => {
  for (const takeover of [false, true]) {
    const f = await fixture(t), dispatched = Promise.withResolvers(), reply = Promise.withResolvers();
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
  const f = await fixture(t, new TabletActivation(dir)), g = gatewayFixture(f);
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
  const f = await fixture(t), g = gatewayFixture(f);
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
  const f = await fixture(t);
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

test('顶层操作工具内部派发、过滤并释放，独占和核心工具均无法看到 PIN', async t => {
  const f = await fixture(t), calls = [];
  let current = snapshot();
  f.phone.rpc = async (method, request) => {
    calls.push(request);
    assert.equal(method, 'node.invoke');
    assert.equal(request.nodeId, dedicated);
    return { ok: true, payload: { payload: request.command === 'mobile.ui.observe' ? current : { code: 'completed' } } };
  };
  const tool = tabletTool(ctx, b => handleLocal(f.phone, b, () => {}));
  assert.equal((await tool.execute('observe', { action: 'observe' })).content[1].type, 'image');
  const snapshotId = current.snapshotId;
  current = snapshot('Your PIN is 1234');
  await assert.rejects(tool.execute('act', { action: 'act', snapshotId, confirmed: true,
    mobileAction: { type: 'activate', ref: 'n1' } }), /独占/);
  assert.deepEqual(calls.map(p => p.command), ['mobile.ui.observe', 'mobile.ui.act', 'mobile.ui.observe']);
  assert.deepEqual(calls[1].params, { snapshotId, action: { type: 'activate', ref: 'n1' } });
  assert.doesNotMatch(JSON.stringify([f.phone.status(), f.events]), /1234|frame-data/);
  await assert.rejects(tool.execute('paused', { action: 'observe' }), /暂停/);
  assert.equal(f.phone.frame, undefined);
  assert.equal(f.phone.busy, undefined);
  assert.equal(calls.length, 3);
});

test('phone-e2e-11 桌面日历的登录提示允许原任务观察和面板看屏', async t => {
  const f = await fixture(t);
  const app = 'com.google.android.apps.nexuslauncher', home = snapshot('', app);
  // Visible strings recorded by the e2e-11 UI dump. Bounds and refs are local test data.
  const labels = ['11月26日周四', '11月26日星期四 上午3:27', '9°C', 'Chrome', 'Gmail', 'Google',
    'Play Store', 'YouTube', '日历', '登录', '登录即可查看您的日程', '相册', '设置'];
  home.nodes = labels.map((text, i) => ({ ...home.nodes[0], ref: 'n' + i, text, role: text === '登录' ? 'button' : 'text' }));
  const rpc = async () => ({ ok: true, payload: { payload: home } });
  f.phone.rpc = rpc;
  const g = gatewayFixture(f, rpc);
  assert.equal((await g.rpc('frame')).base64, 'frame-data');
  const result = await f.operate();
  assert.deepEqual(result.details.nodes.map(n => n.text), labels);
  assert.equal(result.content[1].type, 'image');
  assert.equal(f.phone.status().owner, 'agent');
  assert.equal(f.phone.task.intervention, undefined);

  home.nodes.at(-1).text = '访问码：blue';
  f.device.signature = 'changed';
  assert.match((await g.rpc('frame')).error, /短码/);
  await assert.rejects(f.operate(), /短码/);
  assert.equal(f.phone.status().owner, 'agent');
  assert.equal(f.phone.frame, undefined);
  assert.equal(f.phone.observation, undefined);

  f.device.privateScreenSource = async () => true;
  await assert.rejects(f.operate(), /独占/);
  assert.equal(f.phone.task.intervention.reason, 'verification_code');
});

test('刷新面板遇到普通 PIN、动态码或空白语义树都只允许独占查看', async t => {
  for (const text of ['Your PIN is 1234', '动态码为 43210', 'OTP: 12345678', '']) {
    const f = await fixture(t);
    const s = snapshot(text);
    if (!text) s.nodes = [];
    const g = gatewayFixture(f, async () => ({ ok: true, payload: { payload: s } }));
    const publicResult = await g.rpc('frame');
    assert.ok(publicResult.error);
    assert.equal(f.phone.task.owner, 'waiting_user');
    assert.doesNotMatch(JSON.stringify([publicResult, f.events]), /1234|43210|frame-data/);
    const viewer = await g.rpc('takeover', { interventionId: f.phone.task.intervention.id });
    assert.equal((await g.privateRequest(viewer.token, { action: 'frame' })).base64, 'frame-data');
  }
});

test('不完整的安卓树和只有工具栏可读的自绘页面都不能作为安全截图', async t => {
  for (const kind of ['web_view', 'node', 'truncated', 'no_root']) {
    const f = await fixture(t), page = snapshot('返回');
    if (kind === 'truncated') page.nodes = Array(400).fill(page.nodes[0]);
    else if (kind === 'no_root') { page.package = null; page.nodes = []; }
    else page.nodes.push({ ...page.nodes[0], role: kind, ref: 'content', text: null, bounds: [0, 90, 1600, 1000] });
    f.phone.rpc = async () => ({ ok: true, payload: { payload: page } });
    await assert.rejects(f.operate(), /独占/);
    assert.equal(f.phone.status().owner, 'waiting_user');
    assert.equal(f.phone.frame, undefined);
  }
});

test('金额、对象、正文或按钮在提示或派发前变化均作废旧卡，缺少可核验字段交给用户', async t => {
  for (const [kind, change, prior] of [['payment', '实付金额：101 元', false], ['send', '收件人：李四', false],
    ['send', '正文：不同正文', true], ['send', '发布', false], ['send', '', false]]) {
    const f = await fixture(t);
    const original = transaction(kind);
    const fresh = structuredClone(original);
    fresh.snapshotId = randomUUID();
    const index = change.startsWith('实付') || change.startsWith('正文') ? 2 : change === '发布' ? 0 : 1;
    fresh.nodes[index].text = change.split('：').at(-1);
    await f.observe(original);
    const request = { action: 'act', confirmed: true, snapshotId: original.snapshotId, mobileAction: { type: 'activate', ref: 'n1' } };
    assert.match((await f.before(request)).blockReason, /确认卡/);
    if (prior) f.phone.rpc = async () => ({ ok: true, payload: { payload: fresh } });
    const makeCard = () => f.task({ action: 'confirm', kind, description: '模型提供的描述' });
    if (prior) {
      await assert.rejects(makeCard(), /失效/);
    } else {
      const card = (await makeCard()).confirmation;
      const g = gatewayFixture(f, async () => ({ ok: true, payload: { payload: fresh } }));
      assert.equal((await g.rpc('confirm', { confirmationId: card.id })).status, 'pending');
      assert.ok((await g.rpc('frame')).error);
      await f.phone.task.approved.pendingWork;
      assert.deepEqual(g.calls.filter(c => c.method === 'node.invoke').map(c => c.params.command), ['mobile.ui.observe']);
      assert.equal(f.phone.approval, undefined);
      if (!change) assert.equal(f.phone.task.intervention.reason, 'review');
      else assert.match(g.calls.find(c => c.method === 'chat.send').params.message, /旧卡失效.*重新观察并确认/);
      assert.equal(f.phone.confirmReservation, undefined);
    }
  }
});

test('独占画面显示弹窗后，旧帧上的点击、拖动和按键均不派发', async t => {
  const f = await fixture(t), g = gatewayFixture(f);
  const { token } = await g.rpc('takeover');
  for (const action of ['left_click','left_click_drag','key']) {
    const frame = await g.privateRequest(token, { action: 'frame' });
    f.device.signature += '-changed';
    const r = await g.privateRequest(token, { action, displayFrameId: frame.displayFrameId, x: 1, y: 2, fromX: 0, fromY: 0, keys: 'Enter' });
    assert.match(r.error, /刷新/);
  }
  assert.deepEqual(f.log, []);
});

test('新任务在桌面清理核验完成前无法观察、取帧或接管，清理失败保持停止', async t => {
  const f = await fixture(t);
  await f.observe();
  f.phone.end('completed');
  const next = { ...ctx, sessionId: 'another-session', sessionKey: 'agent:main:shared', runId: randomUUID() };
  const entered = Promise.withResolvers(), ready = Promise.withResolvers();
  f.device.resetDesktop = async guard => { guard(); entered.resolve(); await ready.promise; guard(); };
  const task = f.phone.taskAction(next, { action: 'begin', intent: '新任务', plan: ['观察'] });
  await entered.promise;
  const g = gatewayFixture(f), t2 = f.phone.task;
  assert.equal(t2.phase, 'starting');
  assert.throws(() => f.phone.watch(() => {}, () => assert.fail()), /暂停/);
  assert.throws(() => f.phone.take('viewer'), /尚未启用/);
  await assert.rejects(f.operate({ action: 'observe' }, next), /启动/);
  assert.ok((await g.rpc('frame')).error);
  assert.equal(f.phone.frame, undefined);
  ready.reject(new PhoneError('清理失败'));
  await assert.rejects(task, /清理失败/);
  assert.equal(t2.phase, 'stopped');
});

test('已启用平板重连，等待能力宣告期间不清屏、不观察，不重放动作', async t => {
  const f = await fixture(t);
  f.phone.end('completed');
  f.phone.idleMs = 50;
  const events = [], entered = Promise.withResolvers(), owner = { ...ctx, runId: randomUUID() };
  let lists = 0, repaired = false;
  f.device.enrolled = f.phone.activation.confirmed;
  f.device.accessibilityStatus = async () => '安卓系统无障碍未开启';
  f.device.enableControl = async (guard, signal) => {
    guard(); signal.throwIfAborted(); events.push('恢复无障碍'); repaired = true;
  };
  f.phone.rpc = async (method, params) => {
    events.push(method);
    if (method === 'node.list') {
      entered.resolve();
      const node = ++lists === 1 || !repaired ? { ...readyNode, caps: [], commands: [] } : readyNode;
      return { ok: true, payload: { nodes: [node] } };
    }
    assert.equal(params.nodeId, dedicated);
    assert.equal(params.command, 'mobile.ui.observe');
    return { ok: true, payload: { payload: snapshot() } };
  };
  f.device.resetDesktop = async (guard, observe) => { guard(); events.push('清理桌面'); await observe(); };
  const begin = f.phone.taskAction(owner, { action: 'begin', intent: '冷启动', plan: ['观察'] });
  await entered.promise;
  assert.equal(f.phone.status().phase, 'starting');
  assert.throws(() => f.phone.take('early'), /尚未启用/);
  assert.deepEqual(events, ['node.list']);
  assert.equal((await begin).phase, 'running');
  assert.deepEqual(events, ['node.list', '恢复无障碍', 'node.list', '清理桌面', 'node.invoke']);
  assert.equal(f.device.stops, 0);
});

test('服务启动时仅在缺少会话读取授权时提示 agent_end 的确切配置项', async () => {
  for (const value of [true, false, undefined]) {
    const warnings = [];
    let service;
    entry.register({ config: { plugins: { entries: { 'vivic-phone': { hooks: { allowConversationAccess: value } } } } },
      logger: { warn: m => warnings.push(m) }, runtime: { state: { resolveStateDir() { throw Error('已检查启动提示'); } } },
      registerService(s) { service = s; }, registerTool() {}, registerNodeInvokePolicy() {}, on() {}, registerGatewayMethod() {}, registerHttpRoute() {} });
    await assert.rejects(service.start({}), /已检查启动提示/);
    if (value === true) assert.deepEqual(warnings, []);
    else assert.match(warnings.join(' '), /\[vivic-phone\].*agent_end.*plugins\.entries\.vivic-phone\.hooks\.allowConversationAccess=true/);
  }
});

test('面板与已受理确认的原对话均可见 node.invoke 的网关错误', async t => {
  t.mock.method(console, 'warn', () => {});
  const f = await fixture(t);
  const rejected = { ok: false, error: { code: 'UNAVAILABLE', message: 'node connection changed before dispatch' } };
  const reason = /node\.invoke mobile\.ui\.observe \[UNAVAILABLE\]：node connection changed before dispatch/;
  const g = gatewayFixture(f, async (method, _params) => method === 'node.invoke' ? rejected : { ok: true, payload: {} });
  assert.match((await g.rpc('frame')).error, reason);
  const s = transaction('send');
  await f.observe(s);
  await f.before({ action: 'act', confirmed: true, snapshotId: s.snapshotId, mobileAction: { type: 'activate', ref: 'n1' } });
  const card = (await f.task({ action: 'confirm', kind: 'send' })).confirmation;
  await g.rpc('confirm', { confirmationId: card.id });
  await f.phone.task.approved.pendingWork;
  assert.match(f.phone.status().current, reason);
  assert.match(g.calls.find(c => c.method === 'chat.send').params.message, reason);
  assert.equal(f.phone.status().confirmationOutcome.status, 'failed');
});

test('疑似码、短信应用和通知栏同时关闭模型内容与普通面板，独占入口仍可用', async t => {
  for (const path of ['model', 'panel']) {
    for (const [label, app, privateSource] of [
      ['1234 is your Instagram code.', 'example.app', false], ['取件 AB12C7', 'example.app', false],
      ['aB4z', 'example.app', false], ['访问码：violet', 'example.app', false],
      ['新消息', 'com.google.android.apps.messaging', false], ['新通知', 'com.android.systemui', false],
      ['私人内容', 'example.customhandler', true],
    ]) {
      const f = await fixture(t);
      const s = snapshot(label, app);
      const rpc = async () => ({ ok: true, payload: { payload: s } });
      const g = gatewayFixture(f, rpc);
      f.phone.rpc = rpc;
      f.device.privateScreenSource = async (pkg, guard) => { guard(); assert.equal(pkg, app); return privateSource; };
      if (path === 'model') await assert.rejects(f.operate(), /独占/);
      else assert.ok((await g.rpc('frame')).error);
      assert.equal(f.phone.task.intervention.reason, 'verification_code');
      assert.equal(f.phone.frame, undefined);
      assert.equal(f.phone.observation, undefined);
      assert.ok((await g.rpc('frame')).error);
      const output = JSON.stringify([g.pushes, f.phone.status(), f.events]);
      assert.ok(!output.includes(label) && !output.includes('frame-data'));
    }
  }
});

test('确认卡只读提交按钮所在表单的可编辑字段，关联或候选不唯一时进入独占', async t => {
  for (const variant of ['history', 'outside', 'duplicate', 'second-submit', 'read-only', 'unknown-container', 'conflict']) {
    const f = await fixture(t), s = transaction('send');
    s.nodes.push({ ...s.nodes[1], ref: 'old', parentRef: 'history', text: '收件人：上条对象', flags: {} },
      { ...s.nodes[2], ref: 'older', parentRef: 'history', text: '正文：上条消息', flags: {} });
    if (variant === 'outside') s.nodes[2].parentRef = 'history';
    if (variant === 'duplicate') s.nodes.push({ ...s.nodes[1], ref: 'duplicate', text: '同名收件人' });
    if (variant === 'second-submit') s.nodes.push({ ...s.nodes[0], ref: 'second-button' });
    if (variant === 'read-only') s.nodes[1].flags = { enabled: true };
    if (variant === 'unknown-container') s.nodes[3].viewId = 'example.app:id/split_pane';
    if (variant === 'conflict') s.nodes[2].contentDescription = '收件人';
    await f.observe(s);
    const result = await f.before({ action: 'act', confirmed: true, snapshotId: s.snapshotId, mobileAction: { type: 'activate', ref: 'n1' } });
    if (variant === 'history') {
      assert.match(result.blockReason, /确认卡/);
      const { confirmation } = await f.task({ action: 'confirm', kind: 'send' });
      assert.match(confirmation.card, /张三/);
      assert.match(confirmation.card, /设备上的正文/);
      assert.doesNotMatch(confirmation.card, /上条/);
    } else {
      assert.match(result.blockReason, /独占/);
      assert.equal(f.phone.task.intervention.reason, 'review');
      assert.equal(f.phone.approval, undefined);
    }
  }
});

const cliOwner = { ...ctx, messageChannel: undefined, requesterSenderId: undefined, requester: undefined };
const activationConsent = { accepted: true, version: activationVersion };
const beginTask = { action: 'begin', intent: '查看平板', plan: ['观察'] };
function tokenClient(g) {
  // Stock OpenClaw can authenticate a shared-token operator without a paired operator device or named role.
  return { ...g.client, connId: 'shared', authenticatedUserProfile: { profileId: gatewayOwner }, internal: { authenticatedOperator: true } };
}

test('命令行发起、共享令牌确认，安卓与 webchat 所有者可继续原任务；重启沿用绑定', async t => {
  const dir = await mkdtemp(join(import.meta.dirname, '.activation-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const f = await fixture(t, new TabletActivation(dir), cliOwner), g = gatewayFixture(f);
  const shared = tokenClient(g);
  assert.equal((await g.rpc('status', { subscribe: true, taskId: undefined })).taskId, f.taskId);
  const writer = { ...shared, connect: { role: 'operator', scopes: ['operator.write'] } };
  assert.match((await g.rpc('confirmActivation', activationConsent, writer)).error, /管理员/);
  assert.equal(new TabletActivation(dir).ownerId, undefined);
  f.device.enrollment = { async enroll() {} };
  assert.equal((await g.rpc('confirmActivation', activationConsent, shared)).phase, 'starting');
  await f.phone.task.startup.work;
  assert.equal(new TabletActivation(dir).ownerId, ownerKey(gatewayOwner));
  assert.ok(g.pushes.some(push => push.payload.kind === 'ready' && push.ids.includes(g.client.connId)));
  const snap = snapshot();
  f.phone.rpc = async () => ({ ok: true, payload: { payload: snap } });
  for (const source of [cliOwner, { ...cliOwner, messageChannel: 'android' }, ctx]) {
    const caller = { ...source, runId: randomUUID() };
    assert.equal(f.phone.taskAction(toolIdentity(caller), { action: 'status' }).taskId, f.taskId);
    const tool = tabletTool(caller, body => handleLocal(f.phone, body, () => {}));
    assert.equal((await tool.execute('observe', { action: 'observe' })).details.snapshotId, snap.snapshotId);
  }
  assert.equal((await g.rpc('status', { taskId: undefined }, writer)).taskId, f.taskId);
  const lease = await g.rpc('takeover');
  assert.ok(lease.token);
  g.client.connect.scopes = ['operator.write'];
  assert.match((await g.privateRequest(lease.token, { action: 'frame' })).error, /无权/);
  const delivered = g.pushes.length;
  assert.equal((await g.rpc('stop', {}, shared)).phase, 'stopped');
  assert.equal(g.pushes.length, delivered);
  const resumed = await fixture(t, new TabletActivation(dir), { ...ctx, sessionId: randomUUID(), runId: randomUUID() });
  assert.equal(resumed.phone.status().phase, 'running');
  assert.equal(resumed.phone.activation.ownerId, ownerKey(gatewayOwner));
});

test('首次绑定优先个人身份，两种确认方向均可重启复用，已有个人绑定保持原摘要', async t => {
  for (const personalBegins of [true, false]) {
    const dir = await mkdtemp(join(import.meta.dirname, '.activation-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const f = await fixture(t, new TabletActivation(dir), personalBegins ? ctx : cliOwner), g = gatewayFixture(f);
    const shared = tokenClient(g);
    f.device.enrollment = { async enroll() {} };
    assert.equal((await g.rpc('confirmActivation', activationConsent, personalBegins ? shared : g.client)).phase, 'starting');
    await f.phone.task.startup.work;
    assert.equal(new TabletActivation(dir).ownerId, ownerKey('owner-a'));
    assert.throws(() => new TabletActivation(dir).bind(ownerKey('owner-b')), /不匹配/);
    const namedWriter = { ...g.client, connect: { role: 'operator', scopes: ['operator.write'] } };
    assert.equal((await g.rpc('status', {}, namedWriter)).taskId, f.taskId);
    assert.equal((await g.rpc('status', { subscribe: true, taskId: undefined }, shared)).taskId, f.taskId);
    assert.ok((await g.rpc('takeover', {}, shared)).token);
    assert.ok(g.pushes.some(push => push.payload.owner === 'user' && push.ids.includes(shared.connId)));
    assert.equal((await g.rpc('stop')).phase, 'stopped');
    const resumed = await fixture(t, new TabletActivation(dir), { ...cliOwner, runId: randomUUID() });
    assert.equal(resumed.phone.status().phase, 'running');
    assert.throws(() => resumed.phone.taskAction({ ...ctx, runId: f.phone.task.startup.key }, { action: 'status' }), /所有者/);
    assert.equal(resumed.phone.taskAction(toolIdentity({ ...ctx, requesterSenderId: 'owner-b' }), { action: 'status' }).taskId, resumed.taskId);
    const match = toolIdentity({ ...ctx, senderIsOwner: false });
    assert.equal(resumed.phone.taskAction(match, { action: 'status' }).taskId, resumed.taskId);
    assert.equal((await resumed.before({ action: 'observe' }, 'match', match)).params.node, dedicated);
    assert.equal(new TabletActivation(dir).ownerId, ownerKey('owner-a'));
  }
});

test('未匹配的发送者、伪造身份和代理网关连接不能确认、看屏、订阅或开新任务', async t => {
  for (const origin of [ctx, cliOwner]) {
    const dir = await mkdtemp(join(import.meta.dirname, '.activation-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const stranger = { ...origin, requesterSenderId: gatewayOwner, senderIsOwner: false };
    await assert.rejects(fixture(t, new TabletActivation(dir), stranger), /所有者/);
    const f = await fixture(t, new TabletActivation(dir), origin), g = gatewayFixture(f);
    const reader = { ...g.client, authenticatedUserProfile: { profileId: 'other' }, connect: { role: 'operator', scopes: ['operator.write'] } };
    const fake = { senderIsOwner: true, requesterSenderId: gatewayOwner };
    assert.ok((await g.rpc('confirmActivation', { ...activationConsent, ...fake }, reader)).error);
    assert.equal(new TabletActivation(dir).ownerId, undefined);
    f.device.enrollment = { async enroll() {} };
    const shared = tokenClient(g);
    await g.rpc('confirmActivation', activationConsent, shared);
    await f.phone.task.startup.work;
    for (const client of [reader, { ...g.client, authenticatedUserProfile: undefined },
      { ...shared, connect: { ...shared.connect, role: 'node' } }, { ...shared, invalidated: true },
      ...['syntheticClient', 'agentToolCaller', 'operatorRunAuthority', 'agentRuntimeIdentity'].map(key =>
        ({ ...shared, internal: { ...shared.internal, [key]: true } })),
      { ...shared, internal: { ...shared.internal, operatorRoleActor: { kind: 'operator', profileId: 'other' } } }]) {
      for (const action of ['status', 'frame', 'takeover']) assert.ok((await g.rpc(action, fake, client)).error);
      assert.ok((await g.rpc('status', { ...fake, taskId: undefined, subscribe: true }, client)).error);
    }
    const strangers = [undefined, 'other', gatewayOwner].map(requesterSenderId =>
      toolIdentity({ ...ctx, requesterSenderId, senderIsOwner: false }));
    strangers.push(toolIdentity({ ...ctx, messageChannel: 'telegram', senderIsOwner: false })); // Same spelling as the webchat profile.
    for (const stranger of strangers) {
      assert.throws(() => f.phone.taskAction(stranger, { ...fake, action: 'status' }), /所有者/);
      assert.match((await f.before({ action: 'observe' }, 'other', stranger)).blockReason, /所有者/);
    }
    assert.equal(f.phone.taskAction({ ...cliOwner, sessionId: randomUUID() }, { action: 'status' }).phase, 'idle');
    f.phone.end('stopped');
    assert.equal(g.pushes.length, 0);
    for (const stranger of strangers)
      assert.throws(() => f.phone.taskAction({ ...stranger, runId: randomUUID() }, { ...fake, ...beginTask }), /所有者/);
  }
});

test('缓存帧和最后截图在同像素通知浮层出现后也转入独占', async t => {
  for (const path of ['panel','finish']) {
    const f = await fixture(t), g = gatewayFixture(f);
    await f.observe();
    assert.ok(f.phone.frame);
    f.device.privateScreenSource = async () => true;
    if (path === 'panel') assert.match((await g.rpc('frame')).error, /独占/);
    else {
      f.task({ action: 'progress', completed: 2, current: '已检查' });
      await assert.rejects(f.task({ action: 'finish', summary: '结束' }), /独占/);
    }
    assert.equal(f.phone.task.owner, 'waiting_user');
    assert.equal(f.phone.frame, undefined);
    assert.equal(f.phone.task.finalFrame, undefined);
  }
});
