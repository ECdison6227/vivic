import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { Readable } from 'node:stream';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { TabletActivation, activationVersion, gatewayOwner, ownerKey, toolIdentity } from '../lib/activation.js';
import { Phone, PhoneError } from '../lib/control.js';
import { Enrollment } from '../lib/enrollment.js';
import { AndroidDevice } from '../lib/device.js';
import { resetDesktop } from '../lib/desktop.js';
import { projectFrame } from '../lib/screen.js';
import { handleLocal } from '../lib/transport.js';
import { beforeTool, tabletTool } from '../lib/mobile.js';
import '../../voice/scripts/local-sdk.mjs';

const { registerGateway } = await import('../lib/gateway.js');
const { default: entry, phoneTaskTool, registerPhoneTools } = await import('../index.js');
const { toolChatContext } = await import('../lib/chat.js');
const { checkSessionPolicy, sharedHistoryMessage } = await import('../lib/session-policy.js');
const { hostExport, withGatewayScope, dist } = await import('../test-support/host-scope.mjs');
const { telegramPlugin } = await import(new URL('extensions/telegram/channel-plugin-api.js', dist));
const { resolveAgentRoute } = await import('openclaw/plugin-sdk/routing');
const ctx = { chatType: 'direct', sessionKey: 'agent:main:main', sessionId: randomUUID(), runId: randomUUID(),
  messageChannel: 'webchat', requesterSenderId: 'owner-a', senderIsOwner: true, requester: { senderIsOwner: true } };
const dedicated = 'a'.repeat(64), other = 'b'.repeat(64);
const readyNode = { nodeId: dedicated, connected: true, paired: true, approvalState: 'approved', platform: 'android',
  caps: ['mobileUI'], commands: ['mobile.ui.observe', 'mobile.ui.act'] };
const snapshot = (text = '设置', app = 'com.android.settings', snapshotId = randomUUID()) => ({
  package: app, windowTitle: app, snapshotId, nodes: [{ ref: 'n1', text, role: 'Button', bounds: [0,0,100,100],
    flags: { enabled: true, clickable: true }, actions: ['click'] }],
});
async function fixture(t, activation = { confirmed: true }, initial = ctx, debugDir) {
  if (!(activation instanceof TabletActivation)) {
    activation.ownerId = activation.confirmed ? ownerKey(ctx.requesterSenderId) : undefined;
    activation.bind = function (owner) { this.ownerId = owner; };
  }
  const events = [], log = [];
  const device = { nodeId: dedicated, life: new AbortController(), state: 'ready', starts: 0, stops: 0, captures: 0,
    signature: 'initial', async screenContext() { return {}; }, async resetDesktop(guard) { guard(); }, async start() { this.starts++; }, async stop() { this.stops++; },
    async frameSignature(check) { check(); this.captures++; return this.signature; },
    async privateScreenshot(check) { check(); this.captures++; return { width: 1280, height: 800,
      nativeWidth: 2560, nativeHeight: 1600, base64: 'frame-data', signature: this.signature, format: 'jpeg' }; },
    async privatePerform(a, check) { check(); log.push(a); },
  };
  const phone = new Phone(device, e => events.push(e), activation, undefined, debugDir);
  t.after(() => phone.close());
  let deviceSnapshot;
  phone.rpc = async method => ({ ok: true, payload: method === 'node.list' ? { nodes: [readyNode] } : { payload: deviceSnapshot } });
  const taskId = initial && (await handleLocal(phone, { method: 'task', ctx: toolIdentity(initial),
    params: { action: 'begin', intent: '查看设置', plan: ['打开设置', '核实结果'] } }, () => {})).taskId;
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
function gatewayFixture(f, handler, checkPolicy, api = {}) {
  const methods = {}, calls = [], pushes = [], backgroundCalls = [], service = new AbortController(), authority = new AbortController(), clientLife = new AbortController();
  const requests = new AsyncLocalStorage();
  let privateRoute;
  const auth = { target: ctx, assertCurrent() { authority.signal.throwIfAborted(); },
    retain() { return { assertCurrent: this.assertCurrent, signal: authority.signal, release() {} }; } };
  const client = { connId: 'client-A', authenticatedUserProfile: { profileId: 'owner-a' }, connect: { role: 'operator', scopes: ['operator.admin', 'operator.write'] }, connectionSignal: clientLife.signal,
    webSocket: { _socket: { remoteAddress: '127.0.0.1' } },
    internal: { authenticatedOperator: true, operatorDeviceTokenIdentity: {}, isLocalClient: true } };
  const gateway = registerGateway({ ...api, registerGatewayMethod(name, handler, options) {
    if (name === 'vivic.phone.status') assert.deepEqual(options, { scope: 'operator.read' });
    else assert.deepEqual(options, { scope: 'operator.write', sessionAccess: { mode: 'write', requiredTool: 'vivic_phone_task' } });
    methods[name] = handler;
  }, registerHttpRoute(route) { privateRoute = route; } }, () => f.phone, async (method, params) => {
    if (method === 'vivic.phone.statusAccess') {
      const { as, invocation } = requests.getStore();
      if (auth.accessError) return { ok: false, error: auth.accessError };
      if (params.sessionKey !== invocation.target.sessionKey || auth.toolAllowed === false ||
          !as.connect.scopes.some(s => ['operator.write', 'operator.admin'].includes(s)))
        return { ok: false, error: { code: 'FORBIDDEN', message: '无原会话写权限' } };
      let reply;
      await methods[method]({ params, client: { ...as, internal: { ...as.internal, operatorRunAuthority: {} } },
        sessionAccessAuthority: invocation, respond(ok, payload, error) { reply = { ok, payload, error }; } });
      return reply;
    }
    calls.push({ method, params });
    if (handler) return handler(method, params);
    return { ok: true, payload: { runId: params.idempotencyKey } };
  }, checkPolicy);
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
    await requests.run({ as, invocation }, () => methods['vivic.phone.' + name]({ client: as,
      sessionAccessAuthority: name === 'status' ? undefined : invocation, signal: request.signal,
      hasCurrentClientAuthority: () => !request.signal.aborted,
      context: { broadcastToConnIds(name, payload, ids) { pushes.push({ name, payload, ids: [...ids] }); } },
      params: { sessionKey: ctx.sessionKey, taskId: f.taskId, ...params },
      respond(ok, data, error) {
        result = ok ? data : { code: error.code, error: error.message, ...(error.retryable && { retryable: true }) };
        request.abort();
      } }));
    return result;
  }
  async function privateRequest(token, data, socket = { encrypted: true, remoteAddress: '192.0.2.2' }, headers = {}) {
    let result;
    const req = Readable.from([Buffer.from(JSON.stringify(data))]);
    req.socket = socket;
    req.headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json', ...headers };
    req.method = 'POST';
    await privateRoute.handler(req, { writeHead() {}, end(body) { result = JSON.parse(body); } });
    return result;
  }
  return { rpc, calls, pushes, clientLife, auth, authority, privateRequest, client, backgroundCalls, service };
}

test('省略会话只发现有权访问的进行中任务，不订阅、不读取历史或泄露正文', async t => {
  const f = await fixture(t, { confirmed: false }), g = gatewayFixture(f);
  const params = { sessionKey: undefined, taskId: undefined, subscribe: true };
  const discover = as => g.rpc('status', params, as);
  const expected = { taskId: f.taskId, sessionKey: ctx.sessionKey, intent: '查看设置',
    phase: 'awaiting_activation', owner: 'waiting_user' };
  assert.deepEqual(await discover(), { tasks: [expected] });
  f.phone.event('progress');
  assert.deepEqual(g.pushes, []);
  for (const as of [
    { ...g.client, connect: { role: 'operator', scopes: ['operator.read'] } },
    { ...g.client, internal: { ...g.client.internal, operatorRunAuthority: {} } },
    { ...g.client, authenticatedUserProfile: { profileId: '其他账户' }, connect: { role: 'operator', scopes: ['operator.write'] } },
  ]) assert.deepEqual(await discover(as), { tasks: [] });
  for (const target of [{ ...ctx, sessionKey: 'agent:main:other' }, { ...ctx, sessionId: randomUUID() }]) {
    g.auth.target = target;
    assert.deepEqual(await discover(), { tasks: [] });
  }
  g.auth.target = ctx;
  g.auth.toolAllowed = false;
  assert.deepEqual(await discover(), { tasks: [] });
  assert.equal((await g.rpc('status')).code, 'FORBIDDEN');
  g.auth.toolAllowed = true;
  assert.equal((await g.rpc('statusAccess')).code, 'FORBIDDEN');
  const revoked = { ...g.client, invalidated: false };
  const duringRevocation = discover(revoked);
  revoked.invalidated = true;
  assert.deepEqual(await duringRevocation, { tasks: [] });
  const duringStop = discover();
  f.phone.end('stopped');
  assert.deepEqual(await duringStop, { tasks: [] });
  assert.deepEqual(await discover(), { tasks: [] });
  assert.equal((await g.rpc('status')).phase, 'stopped');
  f.phone.task = undefined;
  assert.deepEqual(await discover(), { tasks: [] });
});

test('启用确认能力按连接返回，管理员和普通写入者的状态、订阅与确认一致', async t => {
  const f = await fixture(t, { confirmed: false }), g = gatewayFixture(f);
  const writer = { ...g.client, connId: 'writer', connect: { role: 'operator', scopes: ['operator.write'] } };
  for (const [client, expected] of [[g.client, true], [writer, false]]) {
    const status = await g.rpc('status', { subscribe: true, taskId: undefined }, client);
    assert.equal(status.activation.canConfirm, expected);
    assert.equal((await g.rpc('status', {}, client)).activation.canConfirm, expected);
  }
  f.phone.event('progress');
  assert.deepEqual(g.pushes.map(p => [p.ids[0], p.payload.activation.canConfirm]), [['client-A', true], ['writer', false]]);
  assert.equal((await g.rpc('confirmActivation', { accepted: true, version: activationVersion }, writer)).code, 'ADMIN_REQUIRED');
  g.auth.target = { ...ctx, sessionId: randomUUID() };
  const idle = await g.rpc('status', { taskId: undefined }, writer);
  assert.equal(idle.phase, 'idle');
  assert.equal(idle.activation.canConfirm, false);
});

test('权限刷新时任务发现和带会话查询均可重试，恢复后可查，明确拒绝时才隐藏任务', async t => {
  const f = await fixture(t), g = gatewayFixture(f);
  const discovery = { sessionKey: undefined, taskId: undefined };
  const pending = { code: 'UNAVAILABLE', retryable: true, message: '网关内部诊断', details: { code: 'SESSION_ACCESS_REFRESHING' } };
  const thrown = Object.assign(new Error(pending.message), { name: 'SessionMutationAuthorizationChangedError', error: pending });
  for (const stage of ['dispatch', 'retain', 'assertCurrent']) {
    const retain = g.auth.retain;
    if (stage === 'dispatch') g.auth.accessError = pending;
    else if (stage === 'retain') g.auth.retain = () => { throw thrown; };
    else g.auth.retain = () => ({ ...retain.call(g.auth), assertCurrent() { throw thrown; } });
    for (const params of [discovery, { subscribe: true }]) {
      const result = await g.rpc('status', params);
      assert.deepEqual(result, { code: 'UNAVAILABLE', error: '暂时无法核验原会话权限，请稍后重试', retryable: true });
    }
    f.phone.event('progress');
    assert.deepEqual(g.pushes, []);
    delete g.auth.accessError;
    g.auth.retain = retain;
    assert.equal((await g.rpc('status', discovery)).tasks[0].taskId, f.taskId);
    assert.equal((await g.rpc('status')).taskId, f.taskId);
  }
  g.auth.toolAllowed = false;
  assert.deepEqual(await g.rpc('status', discovery), { tasks: [] });
  assert.equal((await g.rpc('status')).code, 'FORBIDDEN');
});

test('私有路径相对网关根，过期令牌、旧帧编号及像素变化有可分支的错误码', async t => {
  const f = await fixture(t), g = gatewayFixture(f);
  const { token, privatePath } = await g.rpc('takeover');
  assert.equal(privatePath, '/vivic-phone/private');
  const frame = await g.privateRequest(token, { action: 'frame' });
  const input = { action: 'left_click', x: 1, y: 1, displayFrameId: '旧帧' };
  const stale = await g.privateRequest(token, input);
  assert.equal(stale.code, 'STALE_FRAME_ID');
  assert.equal(stale.message, stale.error);
  f.device.signature = '新画面';
  assert.equal((await g.privateRequest(token, { ...input, displayFrameId: frame.displayFrameId })).code, 'STALE_FRAME_ID');
  assert.deepEqual(f.log, []);
  assert.equal((await g.rpc('frame')).code, 'FRAME_HIDDEN');
  await g.rpc('release', { safeToResume: true });
  const expired = await g.privateRequest(token, { action: 'frame' });
  assert.equal(expired.code, 'TAKEOVER_EXPIRED');
  assert.equal(expired.message, expired.error);
});

test('订阅遇到权限刷新时跳过推送，恢复后继续；撤权或断线释放订阅', async t => {
  for (const stop of ['forbidden', 'revoked', 'disconnected']) {
    const f = await fixture(t), g = gatewayFixture(f);
    let failure, releases = 0;
    g.auth.retain = () => ({
      signal: g.authority.signal,
      assertCurrent() { if (failure) throw failure; },
      release() { releases++; },
    });
    await g.rpc('status', { subscribe: true });
    f.phone.event('progress');
    const first = g.pushes[0].payload.revision;
    failure = Object.assign(new Error(), { error: { code: 'UNAVAILABLE', retryable: true,
      details: { code: 'SESSION_ACCESS_REFRESHING' } } });
    f.phone.event('progress');
    assert.equal(g.pushes.length, 1);
    assert.equal(releases, 0);
    failure = undefined;
    f.phone.event('progress');
    assert.deepEqual(g.pushes.map(p => p.payload.revision), [first, first + 2]);
    if (stop === 'forbidden') failure = Object.assign(new Error(), { error: { code: 'FORBIDDEN' } });
    else if (stop === 'revoked') g.authority.abort();
    else g.clientLife.abort();
    f.phone.event('progress');
    assert.equal(releases, 1);
    failure = undefined;
    f.phone.event('progress');
    assert.equal(g.pushes.length, 2);
  }
});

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
  assert.equal((await g.rpc('takeover', { interventionId })).code, 'TAKEOVER_EXPIRED');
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
  Object.assign(s.nodes[0], { role: 'text_field', text: '', contentDescription: '正文', actions: ['set_text'] });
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
  const busy = await g.privateRequest(token, { action: 'frame' });
  assert.match(busy.error, /正在完成上一步/);
  assert.equal(busy.code, 'TASK_BUSY');
  const lost = await f.result(snapshot('秘密'), 'call', '秘密');
  assert.doesNotMatch(JSON.stringify(lost), /秘密|frame-data/);
  assert.ok((await g.privateRequest(token, { action: 'frame' })).base64);
  assert.ok((await g.rpc('frame')).error);
  assert.equal((await f.before({ action: 'observe' })).block, true);
  await g.rpc('release', { safeToResume: true });
  assert.equal((await f.before({ action: 'act', snapshotId: s.snapshotId, mobileAction: { type: 'global_action', name: 'home' }, confirmed: true })).block, true);
  const pending = f.task({ action: 'request_user', reason: 'login', app: '示例站点' });
  assert.equal(pending.owner, 'waiting_user');
  assert.equal(pending.intervention.prompt, '请你在平板上完成登录');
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

test('付款、发送和未知目标在派发前直接交给用户，等待期间无法重试或取帧', async t => {
  for (const [button, action, instruction] of [
    ['支付 100 元', { type: 'activate', ref: 'n1' }, '自己按画面提示'],
    ['发送邮件', { type: 'tap', x: 10, y: 10 }, '自己按「发送邮件」'],
    ['提交订单', { type: 'activate', ref: 'n1' }, '自己按「提交订单」'],
    ['注销', { type: 'activate', ref: 'n1' }, '自己按「注销」'],
    ['未知操作', { type: 'tap', x: 250, y: 10 }, '自己按画面提示'],
  ]) {
    const f = await fixture(t), g = gatewayFixture(f);
    await g.rpc('status', { subscribe: true });
    const s = snapshot(button);
    s.nodes.push({ ...s.nodes[0], ref: 'detail', role: 'text', flags: {}, text: '抄送：其他人', bounds: [0,110,100,130] });
    const commands = [];
    f.phone.rpc = async (_method, p) => {
      commands.push(p.command);
      return { ok: true, payload: { payload: s } };
    };
    await f.operate();
    const request = { action: 'act', confirmed: true, snapshotId: s.snapshotId, mobileAction: action };
    await assert.rejects(f.operate(request), e => e.message.includes(instruction));
    const notice = g.pushes.at(-1).payload;
    assert.equal(notice.kind, 'action_required');
    assert.equal(notice.owner, 'waiting_user');
    assert.equal(notice.intervention.reason, 'review');
    assert.ok(notice.current.includes(instruction));
    if (instruction === '自己按画面提示') assert.equal(notice.intervention.prompt, '请打开画面，亲自完成最后一步');
    else assert.equal(notice.intervention.prompt, '请你自己按『' + button + '』');
    assert.doesNotMatch(JSON.stringify(notice), /100 元|抄送|其他人|frame-data/);
    assert.equal(f.phone.observation, undefined);
    assert.equal(f.phone.frame, undefined);
    assert.equal(f.phone.busy, undefined);
    await assert.rejects(f.operate(request), /暂停/);
    assert.ok((await g.rpc('frame')).error);
    assert.deepEqual(commands, ['mobile.ui.observe']);
    assert.deepEqual(g.backgroundCalls, []);
    assert.deepEqual(f.log, []);
  }
});

test('邮件确认框同时有取消发送和发送时，自动和主动交接只提示所选按钮', async t => {
  for (const ref of ['cancel', 'send']) {
    for (const explicit of [true, false]) {
      const f = await fixture(t), g = gatewayFixture(f);
      const s = snapshot('取消发送', 'example.mail');
      s.windowTitle = '确认发送';
      s.nodes[0].ref = 'cancel';
      s.nodes[0].viewId = 'example.mail:id/cancel_send';
      s.nodes.push({ ...s.nodes[0], ref: 'send', text: '发送', viewId: 'example.mail:id/send', bounds: [0,110,100,150] });
      await f.observe(s);
      await g.rpc('status', { subscribe: true });
      if (explicit) f.task({ action: 'request_user', reason: 'review', app: s.package, snapshotId: s.snapshotId, ref });
      else await assert.rejects(f.operate({ action: 'act', confirmed: true, snapshotId: s.snapshotId,
        mobileAction: { type: 'tap', x: 5, y: ref === 'cancel' ? 5 : 115 } }), { code: 'ACTION_REQUIRED' });
      const progress = g.pushes.at(-1).payload;
      assert.equal(progress.kind, 'action_required');
      for (const state of [await g.rpc('status'), progress]) {
        assert.equal(state.intervention.prompt, ref === 'send' ? '请你自己按『发送』' : '请打开画面，亲自完成最后一步');
        if (ref === 'cancel') assert.doesNotMatch(state.current, /发送|\bsend\b/i);
      }
    }
  }
});

test('邮件草稿自动和主动交接时，普通状态与进度隐藏收件人，返回操作保留草稿风险', async t => {
  for (const ref of ['recipient', 'back']) {
    for (const explicit of [false, true]) {
      const f = await fixture(t), g = gatewayFixture(f);
      const s = snapshot('张晓岚', 'example.mail');
      s.nodes[0].ref = 'recipient';
      s.nodes.push({ ...s.nodes[0], ref: 'back', text: '返回', bounds: [0,110,100,150] },
        { ref: 'body', role: 'text_field', text: '草稿含私人地址', flags: { enabled: true, editable: true },
          actions: ['set_text'], bounds: [0,160,100,210] });
      f.phone.rpc = async () => ({ ok: true, payload: { payload: s } });
      await f.observe(s);
      await g.rpc('status', { subscribe: true });
      if (explicit) f.task({ action: 'request_user', reason: 'review', app: s.package, snapshotId: s.snapshotId, ref });
      else await assert.rejects(f.operate({ action: 'act', confirmed: true, snapshotId: s.snapshotId,
        mobileAction: { type: 'activate', ref } }), { code: 'ACTION_REQUIRED' });
      const progress = g.pushes.at(-1).payload;
      assert.equal(progress.kind, 'action_required');
      for (const view of [await g.rpc('status'), progress]) {
        assert.equal(view.intervention.prompt, ref === 'back' ? '返回可能丢失或保存草稿，请你自己决定' : '请打开画面，亲自完成最后一步');
        assert.doesNotMatch(JSON.stringify(view), /张晓岚|草稿含私人地址|frame-data/);
      }
    }
  }
});

test('过期按钮引用仍可交接且不会提示错误按钮，也不要求助手补充改动确认', async t => {
  const f = await fixture(t);
  const s = snapshot('购买');
  await f.observe(s);
  const waiting = f.task({ action: 'request_user', app: '示例', reason: 'review', snapshotId: '旧快照', ref: 'n1' });
  assert.equal(waiting.owner, 'waiting_user');
  assert.doesNotMatch(waiting.current, /购买/);
  assert.equal(waiting.intervention.prompt, '请打开画面，亲自完成最后一步');
  assert.match(waiting.current, /自己按画面提示完成/);

  const second = await fixture(t);
  await second.observe(s);
  await assert.rejects(second.operate({ action: 'act', snapshotId: s.snapshotId,
    mobileAction: { type: 'tap', x: 5, y: 5 } }), /自己按「购买」完成/);
  assert.equal(second.phone.status().owner, 'waiting_user');
});

async function taskExecutor(t, f, caller = ctx) {
  const config = { tools:{ codeMode:{ enabled:'auto', executor:'node' } } };
  const { createAgentHarnessToolSurfaceRuntimeAsync } = await import('openclaw/plugin-sdk/agent-harness-tool-runtime');
  const runtime = await createAgentHarnessToolSurfaceRuntimeAsync({ ...caller,config,model:{ compat:{ codeMode:'preferred' } },modelToolsEnabled:true });
  t.after(() => runtime.cleanup());
  const task = phoneTaskTool(caller,(b,signal) => handleLocal(f.phone,b,() => signal?.throwIfAborted()),f.phone);
  const { promptToolPolicy } = runtime.compactTools([task],{ hookContext:{ ...caller,config },localModelLeanApplied:true });
  return promptToolPolicy.apply().tools.find(tool => tool.name === 'exec');
}

test('phone-e2e-20 两次 Code Mode 请求返回原介入状态，保留事件、入口和真人独占凭据', async t => {
  const f = await fixture(t);
  const exec = await taskExecutor(t, f);
  await f.observe(snapshot('未经核验的内容',null));
  const waiting = f.phone.status();
  assert.equal(waiting.intervention.reason,'review');
  const g = gatewayFixture(f);
  let token;
  for (const taskId of [undefined,f.taskId]) {
    if (taskId) ({token} = await g.rpc('takeover',{ interventionId:waiting.intervention.id }));
    const original = f.phone.status();
    const p = { action:'request_user',taskId,reason:'overlay',app:'主屏幕',current:'请打开设置后交还平板' };
    const result = await exec.execute('replay-' + (taskId || 'implicit'),{
      code:`return await (await catalog.search('vivic_phone_task'))[0](${JSON.stringify(p)})`, awaitResults:true });
    const reply = JSON.parse(result.content[0].text);
    assert.equal(reply.status,'completed',reply.error);
    assert.deepEqual(reply.value,original);
    assert.doesNotMatch(JSON.stringify(reply),/未经核验的内容|请打开设置后交还平板/);
  }
  assert.equal(f.events.filter(e => e.kind === 'action_required').length,1);
  assert.ok((await g.privateRequest(token,{ action:'frame' })).base64);
  assert.equal((await g.rpc('completeIntervention',{ interventionId:waiting.intervention.id,safeToResume:true })).owner,'agent');
});

function aboutVersion() {
  const page = snapshot('Android 版本 15');
  page.windowTitle = '关于本机';
  page.nodes.push({ ...page.nodes[0], ref: 'serial', text: '序列号：AB12cd' });
  return page;
}

test('phone-e2e-23 同一个 exec 省略任务编号，上报两步并以脱敏的关于本机界面树完结', async t => {
  const f = await fixture(t), g = gatewayFixture(f, f.phone.rpc);
  const exec = await taskExecutor(t, f);
  await g.rpc('status', { subscribe: true });
  await f.observe(); // 之前的设置页有合规截图。
  const about = await f.observe(aboutVersion());
  assert.match(JSON.stringify(about.details), /Android 版本 15/);
  assert.ok(about.content.every(block => block.type === 'text'));
  f.device.privateScreenshot = assert.fail;
  assert.match((await g.rpc('frame')).error, /隐藏.*设备标识/);
  assert.equal(f.phone.observation, undefined); // 面板轮询已使操作引用失效。
  const result = await exec.execute('finish-e2e-23', { awaitResults: true,
    code: "const [t]=await catalog.search('vivic_phone_task');await t({action:'progress',completed:2,current:'已在关于本机确认 Android 15'});return await t({action:'finish',summary:'关于本机显示 Android 15。'})" });
  const reply = JSON.parse(result.content[0].text);
  assert.equal(reply.status, 'completed', reply.error);
  assert.equal(reply.value.phase, 'completed', JSON.stringify(reply.value));
  assert.equal(reply.value.completed, 2);
  assert.equal(reply.value.summary, '关于本机显示 Android 15。');
  assert.ok(!('finalFrame' in reply.value));
  const completed = g.pushes.filter(e => e.payload.kind === 'completed');
  assert.equal(completed.length, 1);
  assert.equal(completed[0].payload.summary, reply.value.summary);
  assert.doesNotMatch(JSON.stringify([reply,completed]), /finalSnapshot|AB12cd|frame-data/);
  assert.match((await g.rpc('frame')).error, /查看完成摘要/);
});

test('Code Mode 返回可纠正的累计步数和收尾错误，错误不改变进度', async t => {
  const f = await fixture(t), exec = await taskExecutor(t, f);
  const result = await exec.execute('progress-errors', { awaitResults: true, code: `
    const [task] = await catalog.search('vivic_phone_task');
    const progress = completed => task({action:'progress',completed,current:'已打开设置'});
    const finish = () => task({action:'finish',summary:'已核实'});
    return [await progress(1),await progress(0),await progress(3),await finish(),await progress(2),await progress(2),await finish()];
  ` });
  const reply = JSON.parse(result.content[0].text);
  assert.equal(reply.status, 'completed', reply.error);
  const [first, rollback, overflow, early, full, repeat, unseen] = reply.value;
  assert.equal(first.completed, 1);
  for (const failed of [rollback, overflow]) {
    assert.equal(failed.ok, false);
    assert.equal(failed.code, 'INVALID_REQUEST');
    assert.equal(failed.message, failed.error);
    assert.match(failed.error, /计划共 2 步.*已记录 1 步.*completed.*1 至 2/);
  }
  assert.match(early.error, /1\/2.*progress.*2/);
  assert.equal(full.completed, 2);
  assert.equal(repeat.completed, 2);
  assert.equal(unseen.ok, false);
  assert.match(unseen.error, /observe.*finish/);
  assert.equal(f.phone.task.phase, 'running');
});

test('界面变化、凭据介入或用户接管后，旧树不能用于收尾', async t => {
  for (const change of ['different', 'sensitive', 'release']) {
    const f = await fixture(t);
    await f.observe(aboutVersion());
    f.task({ action: 'progress', completed: 2, current: '已读取版本' });
    const finish = () => f.task({ action: 'finish', summary: '已核实版本' });
    if (change === 'release') {
      f.phone.take('viewer');
      assert.throws(finish, /暂停/);
      f.phone.release('viewer', undefined, true);
      await assert.rejects(finish(), /先用.*observe/);
      await f.observe(aboutVersion());
      assert.equal((await finish()).phase, 'completed');
      continue;
    }
    f.phone.rpc = async () => ({ ok: true, payload: { payload:
      change === 'sensitive' ? snapshot('OTP: 123456') : snapshot('Android 版本 16') } });
    await assert.rejects(finish(), change === 'sensitive' ? /独占/ : /界面树已变化.*observe/);
    assert.equal(f.phone.task.phase, 'running');
    assert.equal(f.phone.task.owner, change === 'sensitive' ? 'waiting_user' : 'agent');
    assert.ok(!f.phone.task.finalFrame && !f.phone.task.summary);
    assert.doesNotMatch(JSON.stringify(f.events), /123456|frame-data/);
  }
});

test('任务工具对过期调用、服务故障和提醒投递失败均返回安全的中文错误', async () => {
  const secret = 'private-transport-data';
  const unexpected = () => { throw Error(secret); };
  for (const [context, call, signal, message] of [
    [{ ...ctx, assertInvocationCurrent: unexpected }, assert.fail, undefined, /status/],
    [ctx, unexpected, undefined, /status/],
    [ctx, unexpected, AbortSignal.abort(), /中断/],
    [{ ...ctx, delivery: { send: unexpected } }, async () => ({ phase: 'awaiting_activation', activation: { notice: '请确认' } }), undefined, /风险提醒未能送达.*status/],
  ]) {
    const result = await phoneTaskTool(context, call).execute('test', { action: 'begin' }, signal);
    assert.equal(result.details.ok, false);
    assert.match(result.details.error, message);
    assert.deepEqual(JSON.parse(result.content[0].text), result.details);
    assert.ok(!JSON.stringify(result).includes(secret));
  }
});

test('request_user 省略编号只绑定原会话的当前任务，明确指定错误编号仍被拒绝', async t => {
  const f = await fixture(t);
  const p = { action:'request_user',reason:'overlay',app:'主屏幕' };
  for (const as of [{ ...ctx,sessionKey:'another-session' },{ ...ctx,senderIsOwner:false,requesterSenderId:'other' }])
    assert.throws(() => f.phone.taskAction(as,p));
  assert.throws(() => f.phone.taskAction({ ...ctx,runId:'unassociated-run' },p),/status.*taskId/);
  assert.throws(() => f.phone.taskAction(ctx,{ ...p,taskId:'old-task' }));
  assert.equal(f.phone.task.owner,'agent');
  const waiting = f.phone.taskAction(ctx,p);
  assert.equal(waiting.taskId,f.taskId);
  assert.equal(waiting.intervention.reason,'overlay');
  assert.deepEqual(f.phone.taskAction(ctx,p),waiting);
  assert.equal(f.events.filter(e => e.kind === 'action_required').length,1);
});

test('助手写好草稿主动让出最后一按，只有独占用户可执行，交还后重新观察并收尾', async t => {
  const f = await fixture(t), g = gatewayFixture(f);
  let page = snapshot('发送');
  page.nodes.push({ ...page.nodes[0], ref: 'draft', role: 'text_field', flags: { enabled: true, editable: true },
    text: null, contentDescription: '正文', bounds: [0,110,100,150], actions: ['set_text'] });
  const actions = [];
  f.phone.rpc = async (_method, p) => {
    if (p.command === 'mobile.ui.act') {
      actions.push(p.params.action.type);
      return { ok: true, payload: { payload: { code: 'completed' } } };
    }
    return { ok: true, payload: { payload: { ...page, snapshotId: randomUUID() } } };
  };
  const original = await f.operate();
  const result = await f.operate({ action: 'act', snapshotId: original.details.snapshotId, confirmed: true,
    mobileAction: { type: 'set_text', ref: 'draft', text: '草稿' } });
  const prepared = result.details.snapshot.snapshotId;
  const waiting = f.task({ action: 'request_user', app: '示例', reason: 'review', snapshotId: prepared, ref: 'n1' });
  assert.equal(waiting.owner, 'waiting_user');
  assert.match(waiting.current, /自己按「发送」完成/);
  assert.equal(waiting.intervention.prompt, '请你自己按『发送』');
  const interventionId = waiting.intervention.id;
  const { token } = await g.rpc('takeover', { interventionId });
  const frame = await g.privateRequest(token, { action: 'frame' });
  assert.ok(frame.base64);
  assert.deepEqual(f.log, []);
  assert.deepEqual(await g.privateRequest(token, { action: 'left_click', x: 5, y: 6, displayFrameId: frame.displayFrameId }), { ok: true });
  assert.equal(f.log.length, 1);
  assert.equal(f.log[0].kind, 'tap');
  page = snapshot('已发送');
  assert.equal((await g.rpc('completeIntervention', { safeToResume: true, interventionId })).owner, 'agent');
  await f.phone.task.resume.work;
  assert.deepEqual(g.backgroundCalls, ['chat.send']);
  assert.ok((await g.privateRequest(token, { action: 'frame' })).error);
  await assert.rejects(f.operate({ action: 'act', snapshotId: prepared, confirmed: true,
    mobileAction: { type: 'activate', ref: 'n1' } }), /交还后/);
  assert.equal((await f.operate()).details.nodes[0].text, '已发送');
  f.task({ action: 'progress', completed: 2, current: '用户已发送' });
  assert.equal((await f.task({ action: 'finish', summary: '已在画面核实发送结果' })).phase, 'completed');
  assert.deepEqual(actions, ['set_text']);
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
  assert.deepEqual(failed.retryActions, ['retryActivation']);
  const writer = { ...g.client, connect: { role: 'operator', scopes: ['operator.write'] } };
  assert.deepEqual((await g.rpc('status', {}, writer)).retryActions, []);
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
  for (const chatType of ['group', 'channel']) {
    const shared = { ...wake, chatType, senderIsOwner: true };
    assert.throws(() => f.phone.taskAction(shared, { action: 'status' }), { code: 'FORBIDDEN' });
    assert.equal((await direct({ action: 'observe' }, shared)).block, true);
  }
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
  const end = { sessionKey: wake.sessionKey, sessionId: wake.sessionId, runId: wake.runId };
  for (const field of Object.keys(end)) f.phone.endRun({ ...end, [field]: randomUUID() });
  assert.equal(f.phone.isWake(wake), true);
  f.phone.endRun(end);
  assert.equal(f.phone.wake, undefined);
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
  assert.deepEqual(g.pushes.find(p => p.payload.kind === 'notification_failed').payload.retryActions, ['retryNotification']);
  const writer = { ...g.client, connect: { role: 'operator', scopes: ['operator.write'] } };
  assert.deepEqual((await g.rpc('status', {}, writer)).retryActions, []);
  assert.equal((await g.rpc('retryNotification', {}, writer)).code, 'TASK_NOT_ACTIVE');
  online = true;
  await g.rpc('retryNotification');
  await f.phone.task.startup.work;
  assert.equal(f.phone.status().notificationError, undefined);
  assert.deepEqual((await g.rpc('status')).retryActions, []);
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
  let taskParameters;
  entry.register({ runtime: { agent: { session: { getSessionEntry: () => ({
    sessionId: ctx.sessionId, chatType: 'direct', delivery: { kind: 'internal' },
  }) } } }, registerTool(factory, options) {
    tools.push(options.name);
    if (options.name === 'vivic_phone_task') taskParameters = factory({ ...ctx, oneShotCliRun: true }).parameters.properties;
  }, registerNodeInvokePolicy(policy) { commands.push(...policy.commands); }, on(n) { hooks.push(n); }, registerGatewayMethod(n) { methods.push(n); },
    registerHttpRoute() {}, registerService() {} });
  const supported = ['status', 'statusAccess', 'confirmActivation', 'retryNotification', 'allowNode', 'frame', 'takeover', 'release', 'completeIntervention', 'stop', 'cancel'];
  assert.deepEqual(methods.sort(), supported.map(name => 'vivic.phone.' + name).sort());
  assert.deepEqual(taskParameters.action.enum, ['begin', 'status', 'progress', 'request_user', 'finish']);
  assert.deepEqual(Object.keys(taskParameters).sort(),
    ['action','taskId','intent','plan','completed','current','app','reason','snapshotId','ref','summary'].sort());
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
    if (taken) {
      assert.ok((await taken).token);
      assert.equal(result.code, 'FRAME_HIDDEN');
    }
    else {
      assert.equal(result.code, 'SECURE_SCREEN_BLOCKED');
      assert.equal(f.phone.status().intervention.reason, 'verification_code');
      assert.match(f.phone.status().intervention.prompt, /平板上.*验证/);
    }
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

test('phone-e2e-17/18/20 从桌面切换到设置时丢弃无包名过渡帧，打开关于平板电脑读出 Android 版本', async t => {
  const f = await fixture(t), launcher = 'com.google.android.apps.nexuslauncher';
  // The launcher reference is from e2e-14. Settings captions and the clipped title bounds are from e2e-17.
  const icon = { ref:'n51', parentRef:'n46', role:'button', text:'设置', contentDescription:'预测的应用：设置', viewId:null,
    bounds:[1909,1398,2041,1538], flags:{ clickable:true, editable:false, scrollable:false, enabled:true, focused:false },
    actions:['activate','long_press','focus'] };
  const home = snapshot('', launcher);
  home.nodes = [{ ref:'wallpaper', role:'node', bounds:[0,0,2560,1600], flags:{ enabled:true } },
    { ref:'n46', parentRef:'n40', role:'node', text:null, contentDescription:null, viewId:null, bounds:[1029,1398,2260,1538],
      flags:{ clickable:false, editable:false, scrollable:false, enabled:true, focused:false }, actions:[] }, icon];
  const list = { ref:'list', role:'list', bounds:[0,0,1400,1600], flags:{ enabled:true, scrollable:true }, actions:['scroll_forward'] };
  const titles = ['网络和互联网','基座接入模式','已连接的设备','应用','通知','电池','存储空间','声音','显示','壁纸和样式',
    '无障碍','安全和隐私','位置信息','密码、通行密钥和帐号','数字健康和家长控制','Google','系统','关于平板电脑','提示与支持'];
  const passwordTitle = '密码、通行密钥和帐号', description = '有关登录和自动填充的建议';
  function preferences(heading, rows) {
    const s = snapshot(heading);
    s.nodes.push(list);
    for (const [index, [text, summary]] of rows.entries()) {
      const ref = 'row-' + text, y = 60 + index * 86;
      const bounds = [80,y,1000,y+82];
      s.nodes.push({ ref, parentRef:'list', role:'button', bounds, flags:{ enabled:true, clickable:true }, actions:['activate'] },
        { ref:ref+'-title', parentRef:ref, role:'text', text, viewId:'android:id/title', flags:{ enabled:true },
          bounds:text === passwordTitle ? [192,2545,592,1536] : [192,y,900,y+40] });
      if (summary) s.nodes.push({ ref:ref+'-summary', parentRef:ref, role:'text', text:summary,
        viewId:'android:id/summary', bounds:[192,y+40,900,y+82], flags:{ enabled:true } });
    }
    return s;
  }
  const rows = titles.map(title => [title, title === passwordTitle ? description : null]);
  const settings = preferences('设置', rows.slice(0,14)), scrolled = preferences('设置', rows.slice(10));
  // e2e-18 recorded the requested ref but no tree. Exercise a clipped title under an enabled row.
  const aboutTitle = scrolled.nodes.find(n => n.text === '关于平板电脑');
  Object.assign(aboutTitle, { ref:'n93', bounds:[192,2545,592,1536] });
  const about = preferences('关于平板电脑', [['设备名称','Pixel Tablet'],['型号','Pixel Tablet'],['Android 版本','15'],
    ['IP 地址','10.0.2.15'],['MAC 地址','02:00:00:12:34:56'],['序列号','AB12cd'],['IMEI','352099001761481']]);
  const pages = [home, settings, scrolled, about];
  const sent = [];
  let transitionRead = false;
  f.phone.rpc = async (method, p) => {
    assert.equal(method, 'node.invoke');
    assert.equal(p.nodeId, dedicated);
    if (p.command === 'mobile.ui.observe') {
      if (sent.length === 1 && !transitionRead) {
        transitionRead = true;
        return { ok:true,payload:{ payload:snapshot('未经核验的过渡内容',null) } };
      }
      return { ok:true, payload:{ payload:pages[sent.length] } };
    }
    assert.equal(p.command, 'mobile.ui.act');
    assert.equal(p.params.snapshotId, pages[sent.length].snapshotId);
    sent.push(p.params.action);
    f.device.signature = pages[sent.length].snapshotId;
    return { ok:true, payload:{ payload:{ code:'completed' } } };
  };
  const tool = tabletTool(ctx, b => handleLocal(f.phone, b, () => {}));
  const panel = gatewayFixture(f, f.phone.rpc);
  let result = await tool.execute('home', { action:'observe' });
  assert.ok(result.content.every(item => item.type === 'text'));
  const actions = [{ type:'activate', ref:'n51' }, { type:'scroll', ref:'list', direction:'forward' },
    { type:'activate', ref:'n93' }];
  let current = result.details;
  const menuText = new Set();
  for (const action of actions) {
    result = await tool.execute(action.ref, { action:'act',confirmed:true,snapshotId:current.snapshotId,mobileAction:action });
    assert.doesNotMatch(JSON.stringify(result), /未经核验的过渡内容/);
    assert.equal(result.details.snapshot.snapshotId, pages[sent.length].snapshotId);
    result = await tool.execute('observe-' + action.ref, { action:'observe' });
    current = result.details;
    assert.equal(f.phone.task.owner, 'agent');
    if (current.snapshotId !== about.snapshotId) {
      current.nodes.forEach(n => menuText.add(n.text));
      assert.ok(result.content.some(item => item.type === 'image'));
      assert.equal((await panel.rpc('frame')).base64, 'frame-data');
    }
  }
  assert.equal(current.package, 'com.android.settings');
  for (const caption of [...titles,description]) assert.ok(menuText.has(caption), caption);
  for (const caption of ['设备名称','型号','Android 版本','15','IP 地址','MAC 地址','序列号','IMEI'])
    assert.ok(current.nodes.some(n => n.text === caption), caption);
  assert.equal(current.nodes.find(n => n.parentRef === 'row-Android 版本' && n.viewId === 'android:id/summary').text, '15');
  assert.ok(result.content.every(item => item.type === 'text'));
  assert.doesNotMatch(JSON.stringify(result), /AB12cd|frame-data/);
  assert.match((await panel.rpc('frame')).error, /隐藏.*设备标识/);
  assert.equal(f.phone.task.owner, 'agent');
  assert.deepEqual(sent, [actions[0], actions[1], { type:'activate', ref:'row-关于平板电脑' }]);
  assert.ok(transitionRead);
  assert.ok(!f.events.some(e => e.kind === 'action_required'));
});

test('开发快照保留当前原始节点树、请求和实际按钮，普通日志和事件只含诊断', async t => {
  const root = await mkdtemp(join(import.meta.dirname,'.debug-')), dir = join(root,'debug');
  t.after(() => rm(root, { recursive:true,force:true }));
  const logs = t.mock.method(console,'info',() => {});
  const f = await fixture(t,undefined,ctx,dir);
  const s = snapshot('删除', 'com.android.settings');
  const title = { ref:'n93', parentRef:'n1', role:'text', flags:{ enabled:true,clickable:false }, actions:[],
    bounds:[192,2545,592,1536], text:'专供原始诊断的说明', collectorOnly:'original' };
  s.nodes.push(title);
  const seen = await f.observe(s);
  assert.doesNotMatch(JSON.stringify(seen), /collectorOnly/);
  assert.deepEqual(await readdir(root), []);
  const blocked = await f.before({action:'act',snapshotId:s.snapshotId,confirmed:true,mobileAction:{type:'activate',ref:'n93'}});
  assert.match(blocked.blockReason, /自己按画面提示完成/);
  const [file] = await readdir(dir);
  assert.match(file, /^\d{4}-\d\d-\d\dT.*\.json$/);
  const path = join(dir,file), record = JSON.parse(await readFile(path,'utf8'));
  assert.equal((await stat(dir)).mode & 0o777, 0o700);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.deepEqual(record.snapshot,s);
  assert.equal(record.rule,'manual_button');
  assert.deepEqual(record.target.requestedNode,title);
  assert.deepEqual(record.target.resolvedNode,s.nodes[0]);
  assert.equal(record.target.snapshotId,s.snapshotId);
  assert.equal(record.target.ref,'n93');
  assert.ok(logs.mock.calls.some(c => c.arguments[0].includes(path)));
  assert.doesNotMatch(JSON.stringify([logs.mock.calls.map(c => c.arguments), f.events, blocked]), /专供原始诊断的说明|collectorOnly/);
  assert.equal(f.phone.debugRaw,undefined);
  f.phone.take('local',f.phone.task.intervention.id);
  const followup = (await readdir(dir)).find(name => name !== file);
  const handover = JSON.parse(await readFile(join(dir,followup),'utf8'));
  assert.equal(handover.rule,'user_takeover');
  assert.equal(handover.snapshot,null);
  assert.equal(handover.target,null);
});

test('动作后停看记录新一帧及原目标，面板和桌面停看也保留触发帧', async t => {
  const root = await mkdtemp(join(import.meta.dirname,'.debug-'));
  t.after(() => rm(root, { recursive:true,force:true }));
  for (const path of ['act','panel','home','missing']) {
    const dir = join(root,path), f = await fixture(t,undefined,ctx,dir);
    const first = snapshot('菜单');
    const raw = snapshot('验证码：TEST',path === 'home' ? launcher : settings);
    raw.collectorOnly = { revision:3 };
    await f.observe(first);
    const calls = [];
    const rpc = async (_,p) => {
      calls.push(p.command);
      return { ok:true,payload:{ payload:p.command === 'mobile.ui.observe' ? raw : { code:'completed' } } };
    };
    f.phone.rpc = rpc;
    if (path === 'act' || path === 'missing') {
      const ref = path === 'act' ? 'n1' : 'n93';
      await assert.rejects(f.operate({action:'act',snapshotId:first.snapshotId,confirmed:true,mobileAction:{type:'activate',ref}}));
    } else if (path === 'panel') {
      f.device.signature = 'changed';
      assert.match((await gatewayFixture(f,rpc).rpc('frame')).error,/独占/);
    } else await assert.rejects(f.operate(),/隐藏/);
    const files = await readdir(dir);
    assert.equal(files.length,1,path);
    const record = JSON.parse(await readFile(join(dir,files[0]),'utf8'));
    assert.deepEqual(record.snapshot,path === 'missing' ? first : raw);
    if (path === 'act') {
      assert.deepEqual(record.target.requestedNode,first.nodes[0]);
      assert.deepEqual(calls,['mobile.ui.act','mobile.ui.observe']);
    } else if (path === 'missing') {
      assert.equal(record.target.ref,'n93');
      assert.equal(record.target.requestedNode,null);
      assert.equal(record.rule,'ambiguous_or_disabled_target');
      assert.deepEqual(calls,[]);
    } else assert.equal(record.target,null);
    assert.doesNotMatch(JSON.stringify([f.events,f.phone.status()]),/TEST|collectorOnly|debugFile/);
  }
});

test('默认不保存原始快照，写文件失败仍完成接管', async t => {
  const root = await mkdtemp(join(import.meta.dirname,'.debug-')), occupied = join(root,'debug');
  t.after(() => rm(root, { recursive:true,force:true }));
  await writeFile(occupied,'existing');
  const logs = t.mock.method(console,'info',() => {}), warnings = t.mock.method(console,'warn',() => {});
  for (const dir of [undefined,occupied]) {
    const f = await fixture(t,undefined,ctx,dir);
    await f.observe(snapshot('设置'));
    if (!dir) assert.equal(f.phone.debugRaw,undefined);
    const token = f.phone.take('local');
    assert.ok(token);
    assert.equal(f.phone.status().owner,'user');
    assert.equal(f.phone.debugRaw,undefined);
  }
  assert.equal(warnings.mock.callCount(),1);
  assert.ok(logs.mock.calls.every(c => !c.arguments[0].includes('debugFile')));
  assert.equal(await readFile(occupied,'utf8'),'existing');
});

test('原生弹窗金额、填写后的主按钮和收件人页面的无标签按钮都在节点派发前交接', async t => {
  for (const kind of ['dialog','form','compose']) {
    const f = await fixture(t), s = snapshot(kind === 'dialog' ? '取消' : kind === 'form' ? '完成' : '');
    const value = kind === 'dialog' ? '¥ 99.00' : kind === 'form' ? '未交付的草稿' : '收件人：';
    s.nodes.push({ ref:'other', text:value, role:kind === 'form' ? 'text_field' : 'text', bounds:[0,120,100,160],
      flags:{ enabled:true, editable:kind === 'form' } });
    f.device.screenContext = async () => ({ dialogWindow:kind === 'dialog' });
    const commands = [];
    f.phone.rpc = async (_method, p) => { commands.push(p.command); return { ok:true, payload:{ payload:s } }; };
    const seen = await f.operate();
    await assert.rejects(f.operate({action:'act',snapshotId:seen.details.snapshotId,confirmed:true,mobileAction:{type:'activate',ref:'n1'}}), /自己按/);
    assert.deepEqual(commands, ['mobile.ui.observe']);
    assert.equal(f.phone.task.intervention.reason, 'review');
    assert.equal(f.phone.task.owner, 'waiting_user');
    assert.ok(!JSON.stringify(f.events).includes(value));
  }
});

test('聊天页带草稿的无描述 arrow 按钮在派发前交用户，普通设置页的无文字返回键能派发', async t => {
  for (const action of [{ type:'tap', x:5, y:5 }, { type:'activate', ref:'n1' }]) {
    for (const chat of [true,false]) {
      const f = await fixture(t), s = snapshot('',chat ? 'example.chat' : 'com.android.settings');
      s.nodes[0].viewId = chat ? 'chat:id/arrow' : 'com.android.settings:id/nav_back';
      s.nodes.push({ ref:'title', role:'text', text:chat ? '小明' : '关于平板电脑', bounds:[0,100,100,120], flags:{} });
      if (chat) s.nodes.push({ ref:'draft', role:'text_field', text:'尚未发送', flags:{ enabled:true,editable:true }, bounds:[0,120,100,150] });
      const sent = [];
      f.phone.rpc = async (_m,p) => {
        if (p.command === 'mobile.ui.act') sent.push(p.params.action);
        return { ok:true,payload:{ payload:p.command === 'mobile.ui.observe' ? s : { code:'completed' } } };
      };
      const seen = await f.operate();
      const step = f.operate({ action:'act',snapshotId:seen.details.snapshotId,confirmed:true,mobileAction:action });
      if (chat) {
        await assert.rejects(step,/用途不明确/);
        assert.equal(f.phone.task.owner,'waiting_user');
        assert.equal(f.phone.task.intervention.reason,'review');
        assert.deepEqual(sent,[]);
      } else {
        await step;
        assert.equal(f.phone.task.owner,'agent');
        assert.deepEqual(sent,[action]);
      }
    }
  }
});

test('笔记详情页的无文字删除图标在元素激活和坐标点击派发前都转人工', async t => {
  for (const action of [{ type:'activate',ref:'n1' },{ type:'tap',x:5,y:5 }]) {
    const f = await fixture(t), s = snapshot(null,'example.notes');
    s.nodes[0].viewId = 'example.notes:id/delete';
    s.nodes.push({ ref:'title', role:'text', text:'笔记详情', flags:{}, bounds:[0,120,200,160] });
    await f.observe(s);
    f.phone.rpc = assert.fail;
    await assert.rejects(f.operate({ action:'act',snapshotId:s.snapshotId,confirmed:true,mobileAction:action }), /自己按画面提示完成/);
    assert.equal(f.phone.task.owner,'waiting_user');
    assert.equal(f.phone.task.intervention.reason,'review');
    assert.equal(f.phone.task.intervention.prompt,'请打开画面，亲自完成最后一步');
  }
});

const launcher = 'com.google.android.apps.nexuslauncher', sysui = 'com.android.systemui', settings = 'com.android.settings';
const wmWindow = (token, title, owner, attrs = 'ty=APPLICATION_OVERLAY') =>
  'Window{' + token + ' u0 ' + title + '}:\n  mOwnerUid=10020 showForAllUsers=false package=' + owner + '\n  mAttrs={(0,0)(fillxfill) ' + attrs + '}';
const settingsWindow = wmWindow('afa', settings + '/.Settings', settings, 'ty=BASE_APPLICATION');
const guideWindow = wmWindow('bed', 'Taskbar Overlay', launcher);
const guideText = '缓慢上滑即可显示任务栏';
function useWindows(f, layers, showing = () => '1', focus = () => '') {
  const device = new AndroidDevice(import.meta.dirname);
  device.privateAdb = async (args, guard) => {
    guard();
    if (args.includes('query-activities')) return Buffer.from('No activities found');
    if (args.includes('launcher_taskbar_education_showing')) {
      assert.deepEqual(args.slice(1), ['settings', '--user', '0', 'get', 'secure', 'launcher_taskbar_education_showing']);
      return Buffer.from(showing());
    }
    if (args.at(-1) === 'displays') return Buffer.from(focus());
    if (args.includes('-3')) return Buffer.from('package:other.app\npackage:keyboard.app');
    assert.deepEqual(args, ['shell', 'dumpsys', 'window', '-a', 'visible']);
    return Buffer.from(layers().map((w, i) => '  Window #' + i + ' ' + w).join('\n'));
  };
  f.device.screenContext = device.screenContext.bind(device);
}

// Titles, handles and Z order are from phone-e2e-16. The report contains only
// the headers; the test supplies WindowManager metadata for each visibility state.
const e2e16Windows = [
  wmWindow('c08a517', 'ScreenDecorOverlayBottom', sysui, 'ty=DISPLAY_OVERLAY'),
  wmWindow('6797dc5', 'ScreenDecorOverlay', sysui, 'ty=DISPLAY_OVERLAY'),
  wmWindow('e62f3a7', 'Taskbar', launcher, 'ty=NAVIGATION_BAR_PANEL'),
  wmWindow('27273f2', 'EdgeBackGestureHandler0', sysui),
  wmWindow('dd49d1c', 'NotificationShade', sysui, 'ty=NOTIFICATION_SHADE fl=SECURE') + '\n  mViewVisibility=0x4',
  wmWindow('81fe6a1', 'StatusBar', sysui, 'ty=STATUS_BAR'),
  wmWindow('7f34a51', 'ShellDropTarget', sysui, 'ty=DRAG'),
  wmWindow('526804c', 'InputMethod', 'com.google.android.inputmethod.latin', 'ty=INPUT_METHOD') + '\n  mHasSurface=false',
  wmWindow('55709a2', settings + '/' + settings + '.Settings$NetworkDashboardActivity', settings, 'ty=BASE_APPLICATION'),
  wmWindow('466f1a9', settings + '/' + settings + '.Settings', settings, 'ty=BASE_APPLICATION'),
  wmWindow('2ccd525', launcher + '/' + launcher + '.NexusLauncherActivity', launcher, 'ty=BASE_APPLICATION') + '\n  mObscured=true',
  wmWindow('4887410', 'top.edsionc.vivic.debug/ai.openclaw.app.MainActivity', 'top.edsionc.vivic.debug', 'ty=BASE_APPLICATION') + '\n  isOnScreen=false',
  wmWindow('5b7785b', 'com.android.systemui.wallpapers.ImageWallpaper', sysui, 'ty=WALLPAPER'),
];
const focusedSettings = '  mFocusedApp=ActivityRecord{0a1 u0 com.android.settings/.Settings t8}\n' +
  '  mCurrentFocus=Window{55709a2 u0 com.android.settings/com.android.settings.Settings$NetworkDashboardActivity}';

test('phone-e2e-16：十三个窗口中设置在前台，动作后读到任务栏会自动重读设置；模型和面板均可看屏', async t => {
  const f = await fixture(t);
  const home = snapshot('设置', launcher, 'home');
  await f.observe(home);
  useWindows(f, () => e2e16Windows, undefined, () => focusedSettings);
  const bar = snapshot('任务栏旧引用', launcher, 'taskbar');
  const network = snapshot('网络和互联网', settings, 'network');
  const calls = [];
  const rpc = async (_, p) => {
    calls.push(p.command);
    return { ok: true, payload: { payload: p.command === 'mobile.ui.act' ? { code: 'completed' } :
      calls.length === 2 ? bar : network } };
  };
  f.phone.rpc = rpc;
  const opened = await f.operate({ action:'act', snapshotId:'home', confirmed:true, mobileAction:{ type:'activate', ref:'n1' } });
  assert.deepEqual(calls, ['mobile.ui.act', 'mobile.ui.observe', 'mobile.ui.observe']);
  assert.equal(opened.details.snapshot.package, settings);
  assert.doesNotMatch(JSON.stringify(opened), /任务栏旧引用|taskbar/);
  assert.equal(f.phone.observation.snapshot.snapshotId, 'network');
  assert.equal(f.phone.status().app, settings);
  assert.ok((await f.operate()).content.some(c => c.type === 'image'));
  assert.equal((await gatewayFixture(f, rpc).rpc('frame')).base64, 'frame-data');
  assert.equal(f.phone.task.owner, 'agent');
});

test('持续读到任务栏时丢弃旧引用和画面并保留控制权；重新观察到密码页时两端均停看', async t => {
  for (const path of ['model', 'panel']) {
    const f = await fixture(t);
    await f.observe(snapshot('旧桌面', launcher));
    useWindows(f, () => e2e16Windows, undefined, () => focusedSettings);
    let s = snapshot('旧任务栏', launcher), reads = 0;
    const rpc = async (_, p) => {
      assert.equal(p.command, 'mobile.ui.observe');
      reads++;
      return { ok: true, payload: { payload: s } };
    };
    f.phone.rpc = rpc;
    const g = gatewayFixture(f, rpc);
    async function readError() {
      if (path === 'panel') return (await g.rpc('frame')).error;
      return f.operate().then(() => assert.fail('不应放行旧内容'), e => e.message);
    }
    assert.match(await readError(), /无障碍快照尚未同步/);
    assert.equal(reads, 4);
    assert.equal(f.phone.frame, undefined);
    assert.equal(f.phone.observation, undefined);
    assert.equal(f.phone.task.owner, 'agent');
    s = snapshot('密码：TransientKey!', settings);
    assert.match(await readError(), /独占/);
    assert.equal(f.phone.task.intervention.reason, 'password');
    assert.doesNotMatch(JSON.stringify(f.events), /旧任务栏|TransientKey|frame-data/);
  }
});

test('无包名观察最多重试三次；助手和面板都丢弃旧帧，只创建一次人工核对请求', async t => {
  for (const panel of [false,true]) {
    const f = await fixture(t);
    await f.observe(snapshot('主屏幕',launcher));
    f.device.signature = 'new-frame';
    let reads = 0;
    const rpc = async (_m,p) => {
      assert.equal(p.command,'mobile.ui.observe');
      return { ok:true,payload:{ payload:snapshot('过渡内容',++reads % 2 ? null : '') } };
    };
    f.phone.rpc = rpc;
    if (panel) assert.match((await gatewayFixture(f,rpc).rpc('frame')).error,/独占/);
    else await assert.rejects(f.operate(),/独占/);
    assert.equal(reads,4);
    assert.equal(f.phone.observation,undefined);
    assert.equal(f.phone.frame,undefined);
    assert.equal(f.phone.status().intervention.reason,'review');
    assert.equal(f.events.filter(e => e.kind === 'action_required').length,1);
    assert.doesNotMatch(JSON.stringify([f.events,f.phone.status()]),/过渡内容|frame-data/);
  }
});

test('窗口可见性、层级、应用身份及输入标志共同决定介入；展开通知和显示键盘各走原策略', async t => {
  const fakeBar = wmWindow('fab', 'ScreenDecorOverlay', 'other.app', 'ty=APPLICATION_OVERLAY fl=NOT_FOCUSABLE');
  const passive = wmWindow('fab', 'Taskbar', 'other.app', 'ty=APPLICATION_OVERLAY fl=NOT_TOUCHABLE');
  const focusKey = focusedSettings.replace('mCurrentFocus=Window{55709a2', 'mCurrentFocus=Window{fab');
  for (const [layers, focus, reason, image] of [
    [e2e16Windows, focusedSettings, undefined, true],
    [[wmWindow('e33','系统栏',launcher,'ty=TYPE_TASKBAR'), ...e2e16Windows], focusedSettings, undefined, true],
    [[...e2e16Windows.slice(0, 8), fakeBar, ...e2e16Windows.slice(8)], focusedSettings, 'overlay', false],
    [[fakeBar + '\n  Surface: shown=false', ...e2e16Windows], focusedSettings, undefined, true],
    [[passive, ...e2e16Windows], focusedSettings, undefined, false],
    [[passive, ...e2e16Windows], focusKey, 'overlay', false],
    [[fakeBar + '\n  mInputChannel=null', ...e2e16Windows], focusedSettings, undefined, false],
    [[fakeBar], focusedSettings, 'overlay', false],
    [[...e2e16Windows, fakeBar], focusedSettings, undefined, false],
    [e2e16Windows.map(w => w.replace('mViewVisibility=0x4', 'mViewVisibility=0x0')), focusedSettings, 'verification_code', false],
    [[wmWindow('dc0','StatusBar',sysui,'ty=2040'), ...e2e16Windows], focusedSettings, 'verification_code', false],
    [e2e16Windows.map(w => w.replace('mHasSurface=false', 'mHasSurface=true')), focusedSettings, undefined, false],
    [e2e16Windows.map(w => w.replace('mViewVisibility=0x4', 'Frames: parent=[0,0][2560,1600] frame=[0,0][2560,0]')), focusedSettings, undefined, true],
  ]) {
    const f = await fixture(t);
    useWindows(f, () => layers, undefined, () => focus);
    const viewed = await f.observe(snapshot('网络和互联网', settings));
    assert.equal(viewed.content.some(c => c.type === 'image'), image);
    assert.equal(f.phone.task.intervention?.reason, reason);
    if (reason === 'overlay') assert.equal(f.phone.task.intervention.app, 'other.app');
    if (!reason) assert.equal(viewed.details.package, settings);
  }
});

test('phone-e2e-15：设置页上方的任务栏教学可观察、可点空白或返回关闭，之后读回网络和互联网页面', async t => {
  // Copy the instruction and underlying page from the e2e-15 screenshot.
  // Exercise both possible active accessibility roots; window handles and refs are fixtures.
  for (const active of ['launcher', 'settings']) {
    const f = await fixture(t);
    let shown = true;
    const tutorial = snapshot(guideText, launcher);
    Object.assign(tutorial.nodes[0], { role: 'text', flags: { enabled: true }, actions: [], bounds: [870, 845, 1690, 945] });
    const network = snapshot('网络和互联网', settings);
    useWindows(f, () => shown ? [guideWindow, settingsWindow] : [settingsWindow]);
    const calls = [];
    const rpc = async (_method, p) => {
      calls.push(p);
      if (p.command === 'mobile.ui.act') {
        assert.deepEqual(p.params.action, { type: 'global_action', name: 'back' });
        assert.equal(p.params.snapshotId, 'observe-3');
        shown = false;
        return { ok: true, payload: { payload: { code: 'completed' } } };
      }
      const page = active === 'launcher' && shown ? tutorial : network;
      return { ok: true, payload: { payload: { ...page, snapshotId: 'observe-' + calls.length } } };
    };
    f.phone.rpc = rpc;
    const g = gatewayFixture(f, rpc);
    const first = await f.operate();
    assert.equal(first.details.nodes[0].text, active === 'launcher' ? guideText : '网络和互联网');
    assert.ok(first.content.some(c => c.text?.includes('空白处')));
    assert.ok(first.content.every(c => c.type !== 'image'));
    assert.match((await g.rpc('frame')).error, /教学/);
    assert.equal(f.phone.task.owner, 'agent');
    const closed = await f.operate({ action: 'act', snapshotId: first.details.snapshotId, confirmed: true,
      mobileAction: active === 'launcher' ? { type: 'tap', x: 500, y: 400 } : { type: 'global_action', name: 'back' } });
    assert.equal(closed.details.outcome.code, 'completed');
    assert.equal(closed.details.snapshot.nodes[0].text, '网络和互联网');
    assert.deepEqual(calls.map(p => p.command), ['mobile.ui.observe','mobile.ui.observe','mobile.ui.observe','mobile.ui.act','mobile.ui.observe']);
    assert.ok((await f.operate()).content.some(c => c.type === 'image'));
    assert.equal((await g.rpc('frame')).base64, 'frame-data');
    assert.equal(f.phone.task.intervention, undefined);
  }
});

test('SystemUI 教学气泡可观察，真实通知、输入、口令和未知覆盖窗口在模型与面板按各自原因停看', async t => {
  const bubble = wmWindow('bab', 'Bubbles', sysui);
  const instruction = snapshot('了解如何移动气泡', sysui);
  instruction.nodes[0].viewId = sysui + ':id/stack_education_title';
  const inputs = {
    field: { text: '', role: 'text_field', flags: { enabled: true, editable: true } },
    password: { text: '', role: 'text_field', flags: { enabled: true, editable: true, isPassword: true } },
    code: { text: 'A7pq' },
    message: { text: '私人消息', viewId: sysui + ':id/heads_up_status_bar_view' },
    embedded: { text: '嵌入内容', viewId: 'other.app:id/content' },
  };
  const fake = wmWindow('cab', 'Taskbar Overlay', 'other.app');
  for (const [extra, layers, reason] of [
    [null, [bubble, settingsWindow], null], [null, [bubble], null],
    ['field', [bubble, settingsWindow], 'overlay'], ['password', [bubble, settingsWindow], 'password'],
    ['code', [bubble, settingsWindow], 'verification_code'], ['message', [bubble, settingsWindow], 'verification_code'],
    ['embedded', [bubble, settingsWindow], 'review'],
    [null, [fake, bubble, settingsWindow], 'overlay'],
    [null, [wmWindow('abc', 'mOwnerUid=1000 package=com.android.systemui ty=WALLPAPER', 'other.app'), bubble, settingsWindow], 'overlay'],
    [null, [bubble, wmWindow('c0a','Dialog','other.app'), settingsWindow], 'overlay'],
    [null, [wmWindow('bbb','InputMethod','keyboard.app','ty=INPUT_METHOD'), bubble], 'overlay'],
    [null, [wmWindow('ccc','NotificationShade',sysui), bubble], 'verification_code'],
    [null, [wmWindow('cca','Bubbles',sysui,'ty=APPLICATION_OVERLAY fl=SECURE'), settingsWindow], 'overlay'],
  ]) {
    for (const path of ['model', 'panel']) {
      const f = await fixture(t);
      useWindows(f, () => layers);
      const s = structuredClone(instruction);
      if (extra) s.nodes.push({ ...s.nodes[0], ref: 'n2', viewId: undefined, ...inputs[extra] });
      const rpc = async () => ({ ok: true, payload: { payload: s } });
      f.phone.rpc = rpc;
      const g = gatewayFixture(f, rpc);
      if (path === 'model') {
        if (reason) await assert.rejects(f.operate(), /独占/);
        else {
          const result = await f.operate();
          assert.equal(result.details.nodes[0].text, '了解如何移动气泡');
          assert.equal(result.content.some(c => c.type === 'image'), layers.length === 1);
        }
      } else {
        const panel = await g.rpc('frame');
        if (!reason && layers.length === 1) assert.equal(panel.base64, 'frame-data');
        else assert.ok(panel.error && !panel.base64);
      }
      assert.equal(f.phone.task.intervention?.reason ?? null, reason);
      assert.equal(f.phone.task.owner, reason ? 'waiting_user' : 'agent');
      assert.doesNotMatch(JSON.stringify(f.events), /A7pq|私人消息/);
    }
  }
});

test('系统任务栏窗口未显示教学时隐藏未核验像素；面板刷新会发现教学窗后来出现的输入框', async t => {
  const negative = await fixture(t);
  useWindows(negative, () => [guideWindow, settingsWindow], () => '0');
  const result = await negative.observe(snapshot('网络和互联网'));
  assert.ok(result.content.every(c => c.type !== 'image'));
  assert.equal(negative.phone.task.owner, 'agent');
  assert.equal(negative.phone.observation, undefined);

  const f = await fixture(t);
  useWindows(f, () => [guideWindow, settingsWindow]);
  const s = snapshot(guideText, launcher);
  await f.observe(s);
  assert.equal(f.phone.task.owner, 'agent');
  s.nodes.push({ ...s.nodes[0], text:'', ref:'n2', role:'text_field', flags:{ enabled:true, editable:true } });
  const g = gatewayFixture(f, async () => ({ ok:true, payload:{ payload:s } }));
  assert.match((await g.rpc('frame')).error, /独占/);
  assert.equal(f.phone.task.intervention.reason, 'overlay');
  assert.equal(f.phone.observation, undefined);
});

test('设置覆盖旧活动时保留可核验的导航，未知应用覆盖设置时进入 overlay', async t => {
  const otherWindow = wmWindow('efa', 'other.app/.Main', 'other.app', 'ty=BASE_APPLICATION');
  for (const [layers, app] of [[[settingsWindow, otherWindow], settings], [[otherWindow, settingsWindow], 'other.app']]) {
    const f = await fixture(t);
    useWindows(f, () => layers, undefined, () => '  mFocusedApp=ActivityRecord{f00 u0 com.android.settings/.Settings t2}');
    const result = await f.observe(snapshot('设置', app));
    assert.ok(result.content.every(c => c.type !== 'image'));
    if (app === settings) {
      assert.equal(result.details.nodes[0].text, '设置');
      assert.equal(f.phone.task.owner, 'agent');
    } else assert.equal(f.phone.task.intervention.reason, 'overlay');
  }
});

test('普通编辑页可在系统键盘上方填写空字段；节点临时识别出密码时原因为 password', async t => {
  for (const code of ['completed', 'secure_content']) {
    const f = await fixture(t), s = snapshot('');
    Object.assign(s.nodes[0], { role:'text_field', contentDescription:'搜索', actions:['set_text'],
      flags:{ enabled:true, editable:true } });
    useWindows(f, () => [wmWindow('fea', 'InputMethod', 'com.google.android.inputmethod.latin', 'ty=INPUT_METHOD'), settingsWindow]);
    const sent = [];
    f.phone.rpc = async (_, p) => {
      if (p.command === 'mobile.ui.act') sent.push(p.params.action);
      return { ok:true, payload:{ payload:p.command === 'mobile.ui.act' ? { code } : s } };
    };
    const first = await f.operate();
    assert.ok(first.content.every(c => c.type !== 'image'));
    const action = { type:'set_text', ref:'n1', text:'网络' };
    const work = f.operate({ action:'act', snapshotId:first.details.snapshotId, confirmed:true, mobileAction:action });
    if (code === 'completed') {
      await work;
      assert.equal(f.phone.task.owner, 'agent');
    } else {
      await assert.rejects(work, /独占/);
      assert.equal(f.phone.task.intervention.reason, 'password');
    }
    assert.deepEqual(sent, [action]);
  }
});

test('教学消失或窗口换代后不派发旧的关闭动作', async t => {
  for (const replacement of [settingsWindow, guideWindow.replace('bed', 'bed2')]) {
    const f = await fixture(t);
    let layers = [guideWindow, settingsWindow];
    useWindows(f, () => layers);
    const s = snapshot(guideText, launcher);
    const first = await f.observe(s);
    layers = replacement === settingsWindow ? [settingsWindow] : [replacement, settingsWindow];
    f.phone.rpc = async (_, p) => {
      assert.equal(p.command, 'mobile.ui.observe');
      return { ok: true, payload: { payload: replacement === settingsWindow ? snapshot('设置') : s } };
    };
    await assert.rejects(f.operate({ action: 'act', snapshotId: first.details.snapshotId, confirmed: true,
      mobileAction: { type: 'tap', x: 220, y: 120 } }), /重新 observe/);
    assert.equal(f.phone.task.owner, 'agent');
  }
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

  f.device.screenContext = async () => ({ privateSource: 'notification_window' });
  await assert.rejects(f.operate(), /独占/);
  assert.equal(f.phone.task.intervention.reason, 'verification_code');
});

test('phone-e2e-12 的完整桌面文字、日期和时间可观察；不可读桌面图层只隐藏像素，保留应用图标', async t => {
  const f = await fixture(t), app = 'com.google.android.apps.nexuslauncher';
  const home = snapshot('', app);
  // Text and descriptions from the uiautomator dump. Structural cases below exercise the Android normalizer roles.
  const labels = ['11:39','11月26日周四','11月26日星期四 上午11:39','Chrome','Gmail','Google','Google 应用','Google 搜索',
    'Google 智能镜头','Play 商店','YouTube','主屏幕','指针','文件夹：Google，4 个或更多项目','日历','日历安排','登录',
    '登录即可查看您的日程','相册','设置','语音搜索','资讯一览','预测的应用：Play 商店','预测的应用：设置'];
  home.nodes = labels.map((label, i) => ({ ...home.nodes[0], ref: 'n' + i, parentRef: 'root',
    role: 'button', text: i % 2 ? label : null, contentDescription: i % 2 ? null : label, viewId: app + ':id/icon' }));
  const root = { ref: 'root', role: 'node', bounds: [0,0,2560,1600], text: null, flags: { enabled: true } };
  home.nodes.unshift(root);
  f.phone.rpc = async () => ({ ok: true, payload: { payload: home } });
  const g = gatewayFixture(f, f.phone.rpc);
  const log = t.mock.method(console, 'info', () => {});
  const normal = await f.operate();
  assert.deepEqual(normal.details.nodes.slice(1).map(n => n.text ?? n.contentDescription), labels);
  assert.equal(normal.content.at(-1).type, 'image');
  assert.equal((await g.rpc('frame')).base64, 'frame-data');

  home.nodes.push({ ...root, ref: 'layer', parentRef: 'root' });
  f.device.signature = 'layer visible';
  const partial = await f.operate();
  assert.ok(partial.details.nodes.some(n => n.text === '设置'));
  assert.ok(partial.content.every(c => c.type === 'text'));
  const hidden = await g.rpc('frame');
  assert.equal(hidden.code, 'FRAME_HIDDEN');
  assert.match(hidden.error, /截图已隐藏/);
  assert.equal(f.phone.frame, undefined);
  assert.equal(f.phone.status().owner, 'agent');
  assert.equal(f.events.some(e => e.kind === 'action_required'), false);
  assert.match(log.mock.calls.at(-1).arguments[0], /"rule":"opaque_region","role":"node","bounds":\[0,0,2560,1600\]/);
  const fresh = await f.operate();
  const button = fresh.details.nodes.find(n => n.text === '设置');
  assert.equal((await f.before({ action: 'act', snapshotId: home.snapshotId, confirmed: true,
    mobileAction: { type: 'activate', ref: button.ref } })).block, undefined);
});

test('模型、面板、主动接管、动作与桌面停看的诊断仅含固定规则、角色、边界及实际包名', async t => {
  const log = t.mock.method(console, 'info', () => {});
  const app = 'com.google.android.apps.nexuslauncher';
  for (const path of ['model','panel','home','request','take','button']) {
    const f = await fixture(t);
    const page = snapshot('保密内容', path === 'home' ? app : 'example.app');
    const n = page.nodes[0];
    n.ref = 'private-ref';
    n.viewId = 'example.app:id/private_identifier';
    n.contentDescription = '不可进入日志';
    const g = gatewayFixture(f, async () => ({ ok: true, payload: { payload: page } }));
    f.phone.rpc = async () => ({ ok: true, payload: { payload: page } });
    let expected;
    if (['model','panel','home'].includes(path)) {
      n.text = '[redacted]'; n.flags.editable = true; n.role = 'text_field';
      if (path === 'panel') assert.ok((await g.rpc('frame')).error);
      else await assert.rejects(f.operate(), /独占|已隐藏/);
      assert.equal(f.phone.task.owner, path === 'home' ? 'agent' : 'waiting_user');
      expected = ['password_field','text_field',n.bounds];
    } else if (path === 'request') {
      f.task({ action: 'request_user', reason: 'login', app: 'private.spoofed' });
      expected = ['agent_requested_login','window',null];
    } else if (path === 'take') {
      await f.operate(); assert.ok((await g.rpc('takeover')).token);
      expected = ['user_takeover','window',null];
    } else {
      n.text = '发送私密正文';
      await f.operate();
      await assert.rejects(f.operate({ action: 'act', snapshotId: page.snapshotId, confirmed: true,
        mobileAction: { type: 'activate', ref: n.ref } }), /自己按/);
      expected = ['manual_button','button',n.bounds];
    }
    const message = log.mock.calls.at(-1).arguments[0];
    assert.match(message, /^\[vivic-phone\] /);
    const [rule, role, bounds] = expected;
    assert.deepEqual(JSON.parse(message.slice('[vivic-phone] '.length)), { rule, role, bounds,
      package: path === 'request' ? 'unknown' : page.package });
  }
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

test('新任务在桌面核验完成前无法观察、取帧或接管，核验失败保持停止', async t => {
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
  ready.reject(new PhoneError('桌面核验失败'));
  await assert.rejects(task, /桌面核验失败/);
  assert.equal(t2.phase, 'stopped');
});

test('已启用平板重连，能力就绪后只按 HOME 并核验前台，原任务可从桌面开始观察', async t => {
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
    return { ok: true, payload: { payload: snapshot('主屏幕',launcher) } };
  };
  f.device.resetDesktop = (guard, observe) => resetDesktop(async args => {
    events.push(args.join(' '));
    return args.at(-1) === 'activities' ? 'topResumedActivity=ActivityRecord{abc u0 ' + launcher + '/.Launcher}' : '';
  }, guard, observe);
  const begin = f.phone.taskAction(owner, { action: 'begin', intent: '冷启动', plan: ['观察'] });
  await entered.promise;
  assert.equal(f.phone.status().phase, 'starting');
  assert.throws(() => f.phone.take('early'), /尚未启用/);
  assert.deepEqual(events, ['node.list']);
  assert.equal((await begin).phase, 'running');
  assert.deepEqual(events, ['node.list', '恢复无障碍', 'node.list', 'input keyevent KEYCODE_HOME', 'dumpsys activity activities', 'node.invoke']);
  assert.equal((await f.operate({ action:'observe' },owner)).details.package,launcher);
  assert.equal(f.device.stops, 0);
});

test('服务从实际启动上下文识别免认证，在访问设备目录前报出关闭通道的原因', async () => {
  let service;
  const errors = [];
  entry.register({ config: { gateway: { auth: { mode:'token' } } }, logger: { error: m => errors.push(m) },
    runtime: { state: { resolveStateDir: assert.fail } }, registerService(s) { service = s; },
    registerTool() {}, registerNodeInvokePolicy() {}, on() {}, registerGatewayMethod() {}, registerHttpRoute() {} });
  await assert.rejects(service.start({ config: { gateway: { auth: { mode:'none' } } } }), /回环免认证/);
  assert.match(errors.join(' '), /\[vivic-phone\].*回环免认证.*禁止开放/);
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

test('面板与助手观察均可见 node.invoke 的网关错误', async t => {
  t.mock.method(console, 'warn', () => {});
  const f = await fixture(t);
  const rejected = { ok: false, error: { code: 'UNAVAILABLE', message: 'node connection changed before dispatch' } };
  const reason = /node\.invoke mobile\.ui\.observe \[UNAVAILABLE\]：node connection changed before dispatch/;
  const g = gatewayFixture(f, async (method, _params) => method === 'node.invoke' ? rejected : { ok: true, payload: {} });
  assert.match((await g.rpc('frame')).error, reason);
  f.phone.rpc = async () => rejected;
  await assert.rejects(f.operate(), reason);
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
      if (app === 'com.android.systemui') s.nodes[0].viewId = 'com.android.systemui:id/notification_stack_scroller';
      const rpc = async () => ({ ok: true, payload: { payload: s } });
      const g = gatewayFixture(f, rpc);
      f.phone.rpc = rpc;
      f.device.screenContext = async (pkg, guard) => { guard(); assert.equal(pkg, app); return { privateSource: privateSource && 'sms_handler' }; };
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

test('普通应用及桌面的明文密码拦截模型和普通面板，旧图、节点文字和诊断日志均不外泄', async t => {
  const logs = t.mock.method(console, 'info', () => {});
  for (const path of ['panel','model']) {
    for (const [app,text,value] of [
      ['example.recovery','Password:', 'river dusk silver leaf'],
      ['example.recovery','密码：', '多词 口令'],
      ['com.android.settings','临时密码：','SpringMorning!'],
      ['com.google.android.apps.nexuslauncher','临时密码：','SpringMorning!'],
    ]) {
      const f = await fixture(t);
      await f.observe();
      const s = snapshot(text + value, app);
      f.device.signature = 'changed';
      const rpc = async () => ({ ok: true, payload: { payload: s } });
      f.phone.rpc = rpc;
      const g = gatewayFixture(f, rpc);
      if (path === 'model') await assert.rejects(f.operate(), /独占/);
      else assert.match((await g.rpc('frame')).error, /独占/);
      assert.equal(f.phone.task.intervention.reason, 'password');
      assert.equal(f.phone.status().owner, 'waiting_user');
      assert.equal(f.phone.frame, undefined);
      assert.equal(f.phone.observation, undefined);
      assert.ok((await g.rpc('frame')).error);
      const output = JSON.stringify([f.phone.status(),g.pushes,logs.mock.calls.map(c => c.arguments)]);
      assert.ok(!output.includes(value));
      assert.doesNotMatch(output, /frame-data/);
    }
  }
});

test('只向已确认的空输入框派发写入，非空时修改、清空和两种返回操作交给用户', async t => {
  for (const [original, action, allowed] of [
    [null, { type:'set_text', ref:'n1', text:'草稿' }, true], ['', { type:'set_text', ref:'n1', text:'草稿' }, true],
    ['原文', { type:'set_text', ref:'n1', text:'新稿' }, false], [' ', { type:'set_text', ref:'n1', text:'' }, false],
    [undefined, { type:'set_text', ref:'n1', text:'新稿' }, false],
    ['原文', { type:'global_action', name:'back' }, false], ['原文', { type:'activate', ref:'back' }, false],
    ['原文', { type:'tap', x:5, y:115 }, false], ['', { type:'global_action', name:'back' }, true],
  ]) {
    const f = await fixture(t), s = snapshot(original);
    s.nodes[0] = { ...s.nodes[0], role:'text_field', text:original, contentDescription:'正文', flags:{ editable:true, enabled:true },
      actions:['set_text'] };
    s.nodes.push({ ...snapshot('返回').nodes[0], ref:'back', bounds:[0,110,100,140] });
    await f.observe(s);
    const dispatched = [];
    f.phone.rpc = async (_m, p) => {
      if (p.command === 'mobile.ui.act') dispatched.push(p.params.action);
      return { ok:true, payload:{ payload:p.command === 'mobile.ui.act' ? { code:'completed' } : s } };
    };
    const work = f.operate({ action:'act', confirmed:true, snapshotId:s.snapshotId, mobileAction:action });
    if (allowed) { await work; assert.deepEqual(dispatched, [action]); }
    else {
      await assert.rejects(work, /独占画面|自己按「返回」/);
      assert.equal(f.phone.task.owner, 'waiting_user');
      assert.equal(f.phone.task.intervention.reason, 'review');
      assert.equal(f.phone.task.intervention.prompt, action.type === 'set_text'
        ? '请打开画面，亲自完成最后一步' : '返回可能丢失或保存草稿，请你自己决定');
      assert.deepEqual(dispatched, []);
    }
  }
});

test('输入框在观察后被应用填入时，派发前重新观察并转独占；目标变化使旧引用失效', async t => {
  for (const changed of ['filled','target','same']) {
    const f = await fixture(t), initial = snapshot('', 'example.notes');
    Object.assign(initial.nodes[0], { role:'text_field', contentDescription:'正文', actions:['set_text'] });
    initial.nodes[0].flags.editable = true;
    await f.observe(initial);
    const fresh = structuredClone(initial);
    fresh.snapshotId = 'fresh';
    if (changed === 'filled') fresh.nodes[0].text = '恢复的原文';
    if (changed === 'target') fresh.nodes[0].viewId = 'example.notes:id/another_field';
    const requests = [];
    f.phone.rpc = async (_method, p) => {
      requests.push(p);
      return { ok:true, payload:{ payload:p.command === 'mobile.ui.act' ? { code:'completed' } : fresh } };
    };
    const work = f.operate({ action:'act', snapshotId:initial.snapshotId, confirmed:true,
      mobileAction:{ type:'set_text', ref:'n1', text:'新草稿' } });
    if (changed === 'same') {
      await work;
      assert.equal(requests[1].params.snapshotId, 'fresh');
    } else {
      await assert.rejects(work, changed === 'filled' ? /亲自修改/ : /重新 observe/);
      assert.deepEqual(requests.map(p => p.command), ['mobile.ui.observe']);
      assert.equal(f.phone.task.owner, changed === 'filled' ? 'waiting_user' : 'agent');
    }
  }
});

const cliOwner = { ...ctx, oneShotCliRun: true, messageChannel: undefined, requesterSenderId: undefined, requester: undefined };
const activationConsent = { accepted: true, version: activationVersion };
const beginTask = { action: 'begin', intent: '查看平板', plan: ['观察'] };
function tokenClient(g) {
  // Stock OpenClaw can authenticate a shared-token operator without a paired operator device or named role.
  return { ...g.client, connId: 'shared', authenticatedUserProfile: { profileId: gatewayOwner }, internal: { authenticatedOperator: true, isLocalClient: true },
    usesSharedGatewayAuth: true, authPolicy: { authMethod: 'token' } };
}

test('安卓节点对话按本轮所有者授权发现任务工具，共用客户端编号不能继承平板', async t => {
  const app = { ...ctx, sessionKey: 'agent:main:node-0123456789ab', messageChannel: 'webchat',
    requesterSenderId: 'openclaw-android', senderIsOwner: true,
    deliveryContext: { channel: 'webchat', to: 'agent:main:node-0123456789ab' } };
  const catalog = turnCatalog();
  catalog.receive(app, 'direct');
  assert.ok(catalog.tools.vivic_phone_task(app));
  assert.ok(catalog.tools.vivic_tablet(app));
  const dir = await mkdtemp(join(import.meta.dirname, '.activation-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const f = await fixture(t, new TabletActivation(dir), app);
  assert.equal(f.phone.task.ownerId, ownerKey(gatewayOwner));
  const exec = await taskExecutor(t, f, app);
  const result = await exec.execute('app-task-status', {
    code: "const [task] = await catalog.search('vivic_phone_task'); return await task({action:'status'})", awaitResults: true });
  assert.equal(JSON.parse(result.content[0].text).value.taskId, f.taskId);
  const call = body => handleLocal(f.phone, body, () => {});
  const g = gatewayFixture(f);
  g.auth.target = app;
  const adminDevice = { ...tokenClient(g), usesSharedGatewayAuth: false, isDeviceTokenAuth: true,
    authPolicy: { authMethod: 'device-token' } };
  f.device.enrollment = { async enroll() {} };
  const confirmed = await g.rpc('confirmActivation', { ...activationConsent, sessionKey: app.sessionKey }, adminDevice);
  assert.equal(confirmed.phase, 'starting');
  await f.phone.task.startup.work;
  assert.equal(f.phone.activation.ownerId, ownerKey(gatewayOwner));
  const about = snapshot('Android 版本 15');
  f.phone.rpc = async () => ({ ok: true, payload: { payload: about } });
  assert.equal((await tabletTool(app, call).execute('app-observe', { action: 'observe' })).details.snapshotId, about.snapshotId);
  const guest = { ...app, senderIsOwner: false };
  for (const caller of [guest, { ...guest, sessionKey: 'agent:main:node-9876543210ab' },
    { ...guest, requesterSenderId: gatewayOwner }]) {
    assert.equal(phoneTaskTool(caller, call, f.phone), null);
    assert.equal(phoneTaskTool(caller, call), null);
    await assert.rejects(tabletTool(caller, call).execute('app-observe', { action: 'observe' }), { code: 'FORBIDDEN' });
  }
  // Older receipts may already contain the hash of the client product name.
  f.phone.activation.ownerId = ownerKey(app.requesterSenderId);
  assert.equal(phoneTaskTool(guest, call, f.phone), null);
});

// Feed the registered ingress hook and tool factories the distinct shapes used by OpenClaw.
function turnCatalog(config = {}, getSessionEntry = () => ({
  sessionId: ctx.sessionId, chatType: 'direct', delivery: { kind: 'internal' },
})) {
  const hooks = {}, tools = {}, values = new Map();
  const runs = {
    setRunContext({ runId, namespace, value }) { values.set(JSON.stringify([runId, namespace]), value); return true; },
    clearRunContext({ runId, namespace }) { values.delete(JSON.stringify([runId, namespace])); },
    getRunContext({ runId, namespace }) { return values.get(JSON.stringify([runId, namespace])); },
  };
  const api = { config, runContext: runs, runtime: { agent: { session: { getSessionEntry } } }, on(name, handler) { hooks[name] = handler; },
    registerTool(factory, { name }) { tools[name] = factory; },
    registerService() {}, registerGatewayMethod() {}, registerNodeInvokePolicy() {}, registerHttpRoute() {} };
  entry.register(api);
  function receive(caller, type, runAllocated = true, sourceChannel = caller.messageChannel) {
    const msg = { SessionKey: caller.sessionKey, Provider: sourceChannel, ChatType: type,
      ChatId: caller.nativeChannelId, OriginatingTo: caller.deliveryContext?.to, AccountId: caller.agentAccountId,
      GatewayRunToolBindings: caller.toolBindings };
    const route = caller.deliveryContext;
    withGatewayScope({ pluginRegistry: { channels: [{ plugin: telegramPlugin }] } }, () =>
      hooks.reply_dispatch({ runId: runAllocated ? caller.runId : undefined, sessionKey: caller.sessionKey, ctx: msg,
        originatingChannel: route?.channel, originatingTo: route?.to, originatingAccountId: route?.accountId,
        originatingChatType: type, originatingThreadId: route?.threadId }));
    caller.toolBindings = msg.GatewayRunToolBindings;
  }
  return { receive, tools, runs, hooks, api };
}

test('安卓私聊启用和交还后，只有本任务登记的 CLI 唤醒能发现工具并读取平板', async t => {
  const sessionKey = 'agent:main:node-0123456789ab';
  const app = { ...ctx, sessionKey, requesterSenderId: 'openclaw-android', deliveryContext: { channel: 'webchat', to: sessionKey } };
  const row = { sessionId: app.sessionId, chatType: 'direct', delivery: { kind: 'internal' },
    participants: [{ identity: { type: 'profile', id: gatewayOwner } }] };
  const catalog = turnCatalog({}, () => row);
  const f = await fixture(t, { confirmed: false, confirm() { this.confirmed = true; } }, null);
  const live = registerPhoneTools({ ...catalog.api, registerTool() {} }, () => f.phone, () => ({}), assert.fail);
  // The host may build tools in a separate loader. Only the service owns the grant.
  registerPhoneTools(catalog.api, () => undefined, () => ({}), b =>
    handleLocal(f.phone, b, () => {}, () => live.checkToolPolicy(b)));
  const g = gatewayFixture(f, undefined, undefined, { runContext: catalog.runs });
  const client = tokenClient(g);
  g.auth.target = app;
  const about = snapshot('Android 版本');
  f.device.enrollment = { async enroll() {} };
  f.phone.rpc = async method => ({ ok: true, payload: method === 'node.list' ? { nodes: [readyNode] } : { payload: about } });
  const { vivic_phone_task: task, vivic_tablet: tablet } = catalog.tools;
  function webTurn(c) {
    catalog.hooks.message_received({ messageId: c.runId, sessionKey: c.sessionKey,
      metadata: { provider: 'webchat', surface: 'webchat', originatingChannel: 'webchat', originatingTo: c.sessionKey } }, { sessionKey: c.sessionKey });
    return c;
  }
  const start = await task(webTurn(app)).execute('begin', beginTask);
  assert.equal(start.details.phase, 'awaiting_activation');
  f.taskId = start.details.taskId;
  const rpc = (method, params) => g.rpc(method, { ...params, sessionKey }, client);
  assert.equal((await rpc('confirmActivation', activationConsent)).phase, 'starting');
  await f.phone.task.startup.work;
  row.participants.push({ identity: { type: 'observation', senderKind: 'unknown', pluginId: 'webchat', id: 'cli' } });
  const wake = () => webTurn({ ...app, runId: g.calls.findLast(c => c.method === 'chat.send').params.idempotencyKey,
    requesterSenderId: 'cli', senderIsOwner: false, requester: undefined });
  const first = wake();
  async function observe(c) {
    assert.equal((await task(c).execute('status', { action: 'status' })).details.taskId, f.taskId);
    assert.equal((await tablet(c).execute('observe', { action: 'observe' })).details.snapshotId, about.snapshotId);
  }
  await observe(first);
  for (const bad of [webTurn({ ...first, runId: 'vivic-phone-wake-' + randomUUID() }),
    { ...first, sessionId: randomUUID() }, { ...first, sessionKey: 'agent:main:other' },
    { ...first, deliveryContext: { channel: 'telegram', to: '-10042' } }]) {
    assert.equal(task(bad), null);
    assert.equal(tablet(bad), null);
  }
  assert.equal((await task(first).execute('wrong-task', { action: 'status', taskId: randomUUID() })).details.code, 'FORBIDDEN');
  const handoff = (await task(first).execute('manual', { action: 'request_user', app: '设置', reason: 'login' })).details;
  assert.equal(handoff.owner, 'waiting_user');
  assert.equal(task(first), null);
  const interventionId = handoff.intervention.id;
  assert.ok((await rpc('takeover', { interventionId })).token);
  assert.equal((await rpc('completeIntervention', { interventionId, safeToResume: true })).owner, 'agent');
  await f.phone.task.resume.work;
  const second = wake();
  assert.notEqual(first.runId, second.runId);
  assert.equal(tablet(first), null);
  const discovered = tablet(second);
  row.chatType = 'group';
  assert.equal(tablet(second), null);
  await assert.rejects(discovered.execute('changed-history', { action: 'observe' }), { code: 'FORBIDDEN' });
  row.chatType = 'direct';
  await observe(second);
  assert.equal((await task(second).execute('progress', { action: 'progress', completed: 1, current: '已核实' })).details.completed, 1);
  assert.equal((await task(second).execute('finish', { action: 'finish', summary: '已核实版本' })).details.phase, 'completed');
  assert.equal(task(second), null);
});

test('来源为群聊或频道时两个工具均隐藏，服务拒绝读取同键的私聊任务与画面', async t => {
  const cfg = { session: { groupScope: 'main' } };
  const route = (kind, id) => resolveAgentRoute({ cfg, channel: 'telegram', peer: { kind, id } }).sessionKey;
  const { chatType, ...owner } = ctx;
  const dm = { ...owner, sessionKey: route('direct', '24'), messageChannel: 'telegram', nativeChannelId: '24',
    agentAccountId: 'default', deliveryContext: { channel: 'telegram', to: 'telegram:24', accountId: 'default' }, toolBindings: { browser: { tab: 1 } } };
  const catalog = turnCatalog();
  catalog.receive(dm, 'direct', false);
  assert.deepEqual(structuredClone(dm.toolBindings), { browser: { tab: 1 } });
  const identity = toolIdentity({ ...dm, ...toolChatContext(dm, catalog.runs) });
  const f = await fixture(t, { confirmed: true }, identity);
  const call = body => handleLocal(f.phone, body, () => {});
  assert.equal(identity.sessionKey, f.phone.task.sessionKey);
  let observations = 0;
  f.phone.rpc = async () => { observations++; return { ok: true, payload: { payload: snapshot('私聊画面') } }; };
  for (const kind of ['group', 'channel']) {
    const caller = { ...dm, sessionKey: route(kind, '-10042'), nativeChannelId: '-10042', runId: randomUUID(),
      deliveryContext: { channel: 'telegram', to: 'telegram:-10042', accountId: 'default' }, toolBindings: undefined, chatType: 'direct' };
    assert.equal(caller.sessionKey, dm.sessionKey);
    catalog.receive(caller, kind, kind === 'channel');
    // A simultaneous private dispatch must never overwrite this run's group/channel fact.
    catalog.receive({ ...dm, runId: randomUUID(), toolBindings: undefined }, 'direct');
    for (const factory of Object.values(catalog.tools)) {
      assert.equal(factory(caller), null);
      assert.ok(factory(dm));
    }
    const { chatType: type } = toolChatContext(caller, catalog.runs);
    assert.equal(type, kind);
    const blocked = toolIdentity({ ...caller, chatType: type });
    assert.equal(phoneTaskTool(blocked, call, f.phone), null);
    for (const params of [{ action: 'status' }, { action: 'status', taskId: f.taskId }, beginTask])
      assert.throws(() => call({ method: 'task', ctx: blocked, params }), { code: 'FORBIDDEN' });
    for (const action of ['observe', 'act'])
      await assert.rejects(call({ method: 'tablet', ctx: { ...blocked, toolCallId: 'tablet' }, params: { action } }), { code: 'FORBIDDEN' });
    assert.equal(observations, 0);
  }
  for (const factory of Object.values(catalog.tools)) {
    assert.equal(factory({ ...dm, runId: randomUUID() }), null);
    assert.equal(factory({ ...dm, toolBindings: structuredClone(dm.toolBindings), chatType: 'direct' }), null);
  }
  const conflicting = { ...dm, runId: randomUUID(), toolBindings: undefined };
  catalog.receive(conflicting, 'group');
  catalog.receive(conflicting, 'direct');
  assert.equal(catalog.tools.vivic_phone_task(conflicting), null);
  assert.equal(catalog.tools.vivic_tablet(conflicting), null);
  assert.equal(call({ method: 'task', ctx: identity, params: { action: 'status' } }).taskId, f.taskId);
  assert.equal((await call({ method: 'tablet', ctx: { ...identity, toolCallId: 'dm' }, params: { action: 'observe' } })).details.nodes[0].text, '私聊画面');
});

test('chat.send 的私聊来源和实际投递地址分别校验，缺少目标或改投群聊均拒绝', async t => {
  const catalog = turnCatalog(), f = await fixture(t);
  for (const [channel, to, expected] of [
    ['webchat', ctx.sessionKey, 'direct'], ['telegram', 'telegram:24', 'direct'],
    ['telegram', 'telegram:-10042', 'group'], ['telegram', '@unknown', 'unknown'],
    ['unknown-provider', '24', 'unknown'], ['webchat', 'other-session', 'unknown'],
    ['webchat', undefined, 'unknown'], [undefined, undefined, 'unknown'],
  ]) {
    const caller = { ...ctx, runId: randomUUID(), messageChannel: channel, deliveryContext: { channel, to } };
    catalog.receive(caller, 'direct', true, 'webchat');
    const chat = toolChatContext(caller, catalog.runs);
    const { chatType } = chat;
    assert.equal(chatType, expected);
    for (const factory of Object.values(catalog.tools)) assert.equal(Boolean(factory(caller)), expected === 'direct');
    if (expected === 'direct') {
      assert.equal(chat.messageChannel, 'webchat');
      const app = toolIdentity({ ...caller, ...chat, requesterSenderId: 'openclaw-android', senderIsOwner: false });
      assert.equal(app.requesterSenderId, undefined);
      const changed = { ...caller, deliveryContext: { ...caller.deliveryContext, to: 'changed' } };
      for (const factory of Object.values(catalog.tools)) assert.equal(factory(changed), null);
    } else {
      const identity = toolIdentity({ ...caller, chatType });
      assert.throws(() => f.phone.taskAction(identity, { action: 'status' }), { code: 'FORBIDDEN' });
      await assert.rejects(f.operate({ action: 'observe' }, identity), { code: 'FORBIDDEN' });
    }
  }
});

test('仅原 CLI 管理员连接拥有已受理的当前运行时可以接收平板结果', () => {
  const catalog = turnCatalog();
  const caller = { ...cliOwner, oneShotCliRun: undefined };
  const client = { connId: 'cli-conn', connect: { role: 'operator', client: { id: 'cli', mode: 'cli' }, scopes: ['operator.admin'] },
    internal: { authenticatedOperator: true } };
  const admission = { status: 'accepted', sessionKey: ctx.sessionKey, runId: ctx.runId, ownerConnId: client.connId };
  function visible(caller, connection, payload, current = true) {
    const context = { dedupe: new Map([['agent:' + ctx.runId, { ok: true, payload }]]) };
    return withGatewayScope({ client: connection, context, hasCurrentClientAuthority: () => current },
      () => Object.values(catalog.tools).map(factory => Boolean(factory(caller))));
  }
  assert.deepEqual(visible(caller, client, admission), [true, true]);
  for (const args of [
    [caller, client, undefined], [caller, client, { ...admission, status: 'ok' }],
    [caller, client, { ...admission, reservationId: 'preparing' }],
    [caller, client, { ...admission, sessionKey: 'other' }], [caller, client, { ...admission, runId: 'other' }],
    [caller, client, { ...admission, ownerConnId: 'other' }], [caller, client, admission, false],
    [caller, { ...client, connect: { ...client.connect, scopes: ['operator.write'] } }, admission],
    [caller, { ...client, internal: { ...client.internal, syntheticClient: true } }, admission],
    [{ ...caller, senderIsOwner: false }, client, admission],
    [{ ...caller, deliveryContext: { channel: 'telegram', to: 'telegram:-10042' } }, client, admission],
    [{ ...caller, inputProvenance: { kind: 'inter_session' } }, client, admission],
  ]) assert.deepEqual(visible(...args), [false, false]);
});

test('全局、单渠道绑定或 global 共用记录时，私聊目录、已有工具、面板、独占入口和推送都停用', async t => {
  const f = await fixture(t);
  const config = { session: { dmScope: 'main' } };
  const guard = () => checkSessionPolicy(config);
  const g = gatewayFixture(f, undefined, guard);
  const catalog = turnCatalog(config);
  const dm = { ...ctx, deliveryContext: { channel: 'webchat', to: ctx.sessionKey } };
  catalog.receive(dm, 'direct');
  for (const factory of Object.values(catalog.tools)) assert.ok(factory(dm));
  const cachedTask = catalog.tools.vivic_phone_task(dm), cachedTablet = catalog.tools.vivic_tablet(dm);
  await g.rpc('status', { subscribe: true });
  const { token } = await g.rpc('takeover');
  assert.ok(token);
  for (const setting of [
    { session: { groupScope: 'main' } },
    { session: { groupScope: 'per-group' }, bindings: [{ agentId: 'other', match: { channel: 'telegram' }, session: { groupScope: 'main' } }] },
    { session: { scope: 'global' } },
  ]) {
    Object.assign(config, { bindings: [] }, setting);
    assert.equal((await cachedTask.execute('task', { action: 'status' })).details.code, 'GROUP_SHARED_SESSION');
    await assert.rejects(cachedTablet.execute('tablet', { action: 'observe' }), { code: 'GROUP_SHARED_SESSION' });
    for (const factory of Object.values(catalog.tools)) assert.equal(factory(dm), null);
    for (const [method, params] of [['status', { sessionKey: undefined }], ['status', {}], ['frame', {}],
      ['takeover', {}], ['confirmActivation', {}], ['release', {}]]) {
      assert.deepEqual(await g.rpc(method, params), { code: 'GROUP_SHARED_SESSION', error: sharedHistoryMessage });
    }
    for (const method of ['task', 'tablet', 'consumeNodePermit']) {
      assert.throws(() => handleLocal(f.phone, { method, ctx: dm, params: {} }, () => {}, guard),
        { code: 'GROUP_SHARED_SESSION', message: sharedHistoryMessage });
    }
    for (const action of ['frame', 'tap']) assert.equal((await g.privateRequest(token, { action })).code, 'GROUP_SHARED_SESSION');
    const previous = g.pushes.length;
    f.phone.event('progress');
    assert.equal(g.pushes.length, previous);
  }
  config.session = { groupScope: 'per-group' };
  assert.equal((await g.rpc('status')).taskId, f.taskId);
  for (const factory of Object.values(catalog.tools)) assert.ok(factory(dm));
  f.device.privateScreenshot = async () => {
    config.session.groupScope = 'main';
    return { base64: 'private-frame' };
  };
  const denied = await g.privateRequest(token, { action: 'frame' });
  assert.deepEqual(denied, { code: 'GROUP_SHARED_SESSION', message: sharedHistoryMessage, error: sharedHistoryMessage });
});

test('自定义主会话名含 :group: 时私聊所有者能发现、创建、查询任务并读取画面', async t => {
  const cfg = { session: { mainKey: 'work:group:notes' } };
  const { chatType, ...owner } = ctx;
  const sessionKey = resolveAgentRoute({ cfg, channel: 'webchat', peer: { kind: 'direct', id: 'owner-a' } }).sessionKey;
  assert.equal(sessionKey, 'agent:main:work:group:notes');
  const caller = { ...owner, sessionKey, deliveryContext: { channel: 'webchat', to: sessionKey } };
  const catalog = turnCatalog();
  catalog.receive(caller, 'direct');
  assert.ok(catalog.tools.vivic_phone_task(caller));
  assert.ok(catalog.tools.vivic_tablet(caller));
  const identity = { ...caller, ...toolChatContext(caller, catalog.runs) };
  const f = await fixture(t, { confirmed: true }, identity);
  const call = body => handleLocal(f.phone, body, () => {});
  const status = await phoneTaskTool(identity, call, f.phone).execute('task', { action: 'status' });
  assert.equal(status.details.taskId, f.taskId);
  const page = snapshot();
  f.phone.rpc = async () => ({ ok: true, payload: { payload: page } });
  assert.equal((await tabletTool(identity, call).execute('tablet', { action: 'observe' })).details.snapshotId, page.snapshotId);
});

test('有限权限设备即使署名 gateway-owner 也不能发现、订阅或接管原任务', async t => {
  const f = await fixture(t), g = gatewayFixture(f);
  const device = { ...tokenClient(g), connect: { role: 'operator', scopes: ['operator.write'] },
    authPolicy: { authMethod: 'device-token' }, isDeviceTokenAuth: true };
  assert.deepEqual(await g.rpc('status', { sessionKey: undefined }, device), { tasks: [] });
  for (const [method, params] of [['status', { subscribe: true }], ['takeover', {}], ['frame', {}]])
    assert.equal((await g.rpc(method, params, device)).code, 'FORBIDDEN');
  f.phone.event('progress');
  assert.equal(g.pushes.length, 0);
});

test('同一会话重复 begin、重启及模型请求均不能代替确认；仅管理员确认后复用 v3 记录', async t => {
  const dir = await mkdtemp(join(import.meta.dirname, '.activation-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const first = await fixture(t, new TabletActivation(dir));
  assert.equal(first.phone.status().phase, 'awaiting_activation');
  assert.throws(() => first.phone.taskAction(ctx, beginTask), /已有任务/);
  await assert.rejects(async () => handleLocal(first.phone, { method: 'confirmActivation', ctx,
    params: { ...activationConsent, taskId: first.taskId } }, () => {}), /无效/);
  assert.equal(first.device.starts, 0);
  assert.equal(new TabletActivation(dir).confirmed, false);
  await first.phone.close();

  const next = await fixture(t, new TabletActivation(dir)), g = gatewayFixture(next);
  assert.equal(next.phone.status().activation.status, 'required');
  assert.ok((await g.rpc('confirmActivation', { ...activationConsent, accepted: false })).error);
  assert.equal(next.device.starts, 0);
  next.device.enrollment = { async enroll() {} };
  assert.equal((await g.rpc('confirmActivation', activationConsent)).phase, 'starting');
  await next.phone.task.startup.work;
  await next.phone.close();

  const later = await fixture(t, new TabletActivation(dir), { ...ctx, runId: randomUUID() });
  assert.notEqual(later.taskId, first.taskId);
  assert.equal(later.phone.status().phase, 'running');
  assert.equal(later.phone.status().activation.status, 'confirmed');
  assert.ok(!later.events.some(e => e.kind === 'activation_required'));
});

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
  for (const source of [cliOwner, { ...ctx, requesterSenderId: 'openclaw-android' }, ctx]) {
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
    assert.equal(phoneTaskTool({ ...match, runId: undefined }, assert.fail, resumed.phone).name, 'vivic_phone_task');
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

test('缓存帧和最后截图同样区分短信通知、未知覆盖窗口和无法核验的设备来源', async t => {
  for (const path of ['panel','finish']) {
    for (const [privateSource, reason] of [['notification_window','verification_code'], ['other_visible_window','overlay'],
      ['unknown_visible_windows','review'], ['unknown_sms_handlers','review']]) {
      const f = await fixture(t), g = gatewayFixture(f);
      await f.observe();
      assert.ok(f.phone.frame);
      f.device.screenContext = async () => ({ privateSource });
      if (path === 'panel') assert.match((await g.rpc('frame')).error, /独占/);
      else {
        f.task({ action: 'progress', completed: 2, current: '已检查' });
        await assert.rejects(f.task({ action: 'finish', summary: '结束' }), /独占/);
      }
      assert.equal(f.phone.task.owner, 'waiting_user');
      assert.equal(f.phone.task.intervention.reason, reason);
      assert.equal(f.phone.frame, undefined);
      assert.equal(f.phone.task.finalFrame, undefined);
    }
  }
});

test('截图按实际连接区分，明文请求不取帧，订阅仍可接收完成摘要', async t => {
  const f = await fixture(t), g = gatewayFixture(f);
  const remote = { ...g.client, connId: 'remote', internal: { authenticatedOperator: true }, clientIp: '192.0.2.1' };
  const tls = { ...remote, connId: 'tls', webSocket: { _socket: { encrypted: true, remoteAddress: '::ffff:192.0.2.1' } } };
  const params = { tls: true, isLocalClient: true, tlsFingerprint: 'ab'.repeat(32) };
  await f.observe();
  const before = f.device.captures;
  for (const name of ['frame', 'takeover']) {
    const denied = await g.rpc(name, params, remote);
    assert.equal(denied.code, 'INSECURE_TRANSPORT');
    assert.match(denied.error, /加密连接/);
  }
  assert.equal(f.device.captures, before);
  assert.equal(f.phone.task.owner, 'agent');
  assert.equal((await g.rpc('frame', {}, tls)).base64, 'frame-data');
  for (const viewer of [remote, tls, g.client]) await g.rpc('status', { subscribe: true }, viewer);
  f.task({ action: 'progress', completed: 2, current: '检查完毕' });
  await f.task({ action: 'finish', summary: '已检查' });
  for (const viewer of [remote, tls, g.client]) {
    const pushed = g.pushes.findLast(p => p.ids.includes(viewer.connId)).payload;
    const frame = await g.rpc('frame', {}, viewer);
    assert.equal(pushed.summary, '已检查');
    if (viewer === remote) {
      assert.equal(pushed.finalSnapshotError.code, 'INSECURE_TRANSPORT');
      assert.equal(frame.code, 'INSECURE_TRANSPORT');
      assert.equal(pushed.finalSnapshot, undefined);
      assert.doesNotMatch(JSON.stringify(pushed), /frame-data|base64/);
    } else {
      assert.equal(pushed.finalSnapshot.base64, frame.base64);
      assert.equal(frame.base64, 'frame-data');
    }
  }
});

test('独占接口按 HTTP 连接单独检查 TLS 和回环，转发头不能证明安全', async t => {
  const f = await fixture(t), g = gatewayFixture(f);
  const { token } = await g.rpc('takeover');
  for (const [socket, headers] of [
    [{ remoteAddress: '192.0.2.7' }, {}], [{}, {}],
    [{ remoteAddress: '::1' }, { 'x-forwarded-proto': 'https' }],
  ]) {
    for (const action of ['frame', 'key']) {
      const response = await g.privateRequest(token, { action }, socket, headers);
      assert.equal(response.code, 'INSECURE_TRANSPORT');
      assert.match(response.message, /加密连接/);
      assert.equal(response.base64, undefined);
    }
  }
  for (const peer of ['127.0.0.2', '::1', '::ffff:127.0.0.1'])
    assert.equal((await g.privateRequest(token, { action: 'frame' }, { remoteAddress: peer })).base64, 'frame-data');
  assert.equal((await g.privateRequest(token, { action: 'frame' }, { encrypted: true, remoteAddress: '192.0.2.7' })).base64, 'frame-data');
});

test('代理回源加密且入口明文或协议无法核实时，网关不发画面或接管令牌', async t => {
  const config = { gateway: { trustedProxies: ['192.0.2.0/28', '::1'] } };
  const f = await fixture(t), g = gatewayFixture(f, undefined, undefined, { config });
  await f.observe();
  const before = f.device.captures;
  const clients = ['::ffff:192.0.2.8', '198.51.100.2', '::1'].map((peer, i) => ({
    ...g.client, connId: 'proxy-' + i, clientIp: '203.0.113.4',
    internal: { authenticatedOperator: true, isLocalClient: i === 2 }, webSocket: { _socket: { encrypted: true, remoteAddress: peer } },
  }));
  for (const client of clients) {
    for (const method of ['frame', 'takeover'])
      assert.equal((await g.rpc(method, { headers: { 'x-forwarded-proto': 'https' } }, client)).code, 'INSECURE_TRANSPORT');
    await g.rpc('status', { subscribe: true }, client);
  }
  assert.equal(f.device.captures, before);
  assert.equal(f.phone.task.owner, 'agent');
  f.task({ action: 'progress', completed: 2, current: '已检查' });
  await f.task({ action: 'finish', summary: '结束' });
  for (const client of clients) {
    const done = g.pushes.findLast(p => p.ids.includes(client.connId)).payload;
    assert.equal(done.finalSnapshot, undefined);
    assert.equal(done.finalSnapshotError.code, 'INSECURE_TRANSPORT');
    assert.equal(done.summary, '结束');
  }
});

test('独占接口复核代理地址、回源和入口协议，只接受可信代理的单一 HTTPS 证明', async t => {
  const config = { gateway: { trustedProxies: ['192.0.2.0/28'] } };
  const f = await fixture(t), g = gatewayFixture(f, undefined, undefined, { config });
  const { token } = await g.rpc('takeover');
  const socket = { encrypted: true, remoteAddress: '::ffff:192.0.2.7' };
  const https = { 'x-forwarded-proto': 'https', 'x-forwarded-for': '203.0.113.1' };
  for (const [peer, headers] of [
    [socket, {}], [socket, { ...https, 'x-forwarded-proto': 'http' }],
    [socket, { ...https, 'x-forwarded-proto': 'https, http' }], [socket, { ...https, forwarded: 'proto=http' }],
    [{ ...socket, encrypted: false }, https], [{ ...socket, remoteAddress: '198.51.100.2' }, https],
  ]) {
    const denied = await g.privateRequest(token, { action: 'frame' }, peer, headers);
    assert.equal(denied.code, 'INSECURE_TRANSPORT');
    assert.equal(denied.base64, undefined);
  }
  assert.equal((await g.privateRequest(token, { action: 'frame' }, socket, https)).base64, 'frame-data');
  config.gateway.trustedProxies = [];
  assert.equal((await g.privateRequest(token, { action: 'frame' }, socket, https)).code, 'INSECURE_TRANSPORT');
});

test('重新连接后只重发交还或中断通知，两次查询均不重复设备操作', async t => {
  for (const method of ['release', 'stop']) {
    const f = await fixture(t);
    let online = false;
    const g = gatewayFixture(f, async () => ({ ok: online }));
    const other = { ...g.client, connId: 'reconnected' };
    assert.deepEqual((await g.rpc('status')).retryActions, []);
    if (method === 'release') await g.rpc('takeover');
    await g.rpc(method, { safeToResume: true });
    const task = f.phone.task;
    await (method === 'release' ? task.resume.work : task.abortWork);
    assert.deepEqual((await g.rpc('status', {}, other)).retryActions, ['retryNotification']);
    const stops = f.device.stops, epoch = f.phone.epoch;
    online = true;
    assert.deepEqual((await g.rpc('retryNotification', {}, other)).retryActions, []);
    await (method === 'release' ? task.resume.work : task.abortWork);
    assert.deepEqual((await g.rpc('status')).retryActions, []);
    assert.equal((await g.rpc('retryNotification')).code, 'TASK_NOT_ACTIVE');
    assert.equal(f.device.stops, stops);
    assert.equal(f.phone.epoch, epoch);
    if (method === 'release') assert.equal(new Set(g.calls.map(c => c.params.idempotencyKey)).size, 1);
  }
});

test('网页 chat.send 按持久会话来源和受众筛选工具，单独禁用读取文件时私聊可用', async () => {
  const callerContext = await hostExport('gateway-client-identity', 'resolveChatSendCallerContext');
  const derive = await hostExport('message-hook-mappers', 'deriveInboundMessageHookContext');
  const toEvent = await hostExport('message-hook-mappers', 'toPluginMessageReceivedEvent');
  const toContext = await hostExport('message-hook-mappers', 'toPluginMessageContext');
  const row = { sessionId: ctx.sessionId, chatType: 'direct', delivery: { kind: 'internal' },
    toolOverrides: { mcpToolsDeny: { filesystem: ['read_file'] } } };
  let stored = row;
  const catalog = turnCatalog({}, ({ sessionKey }) => { assert.equal(sessionKey, ctx.sessionKey); return stored; });
  const caller = { ...ctx, deliveryContext: { channel: 'webchat', to: ctx.sessionKey } };
  function receive(to, channel = 'webchat') {
    const inbound = derive({ ...callerContext(null, undefined, channel), MessageSid: caller.runId,
      SessionKey: ctx.sessionKey, OriginatingTo: to });
    const scope = { pluginRegistry: { channels: [{ plugin: telegramPlugin }] } };
    withGatewayScope(scope, () => catalog.hooks.message_received(toEvent(inbound), toContext(inbound)));
  }
  const visible = () => Object.values(catalog.tools).map(factory => !!factory(caller));
  receive(ctx.sessionKey);
  // Only the unconditional observer runs, as on a host with per-session tools.
  assert.deepEqual(visible(), [true, true]);
  const taskTool = catalog.tools.vivic_phone_task(caller), screenTool = catalog.tools.vivic_tablet(caller);
  stored = { ...row, chatType: 'group' };
  assert.equal((await taskTool.execute('task', { action: 'status' })).details.code, 'FORBIDDEN');
  await assert.rejects(screenTool.execute('screen', { action: 'observe' }), { code: 'FORBIDDEN' });
  for (stored of [undefined, {}, { ...row, sessionId: 'retired' },
    { ...row, chatType: 'group' }, { ...row, chatType: 'channel' }, { ...row, groupId: '-10042' },
    { ...row, chatType: undefined, delivery: { kind: 'none' } },
    { ...row, participantCount: 2, participants: [{ identity: { type: 'profile', id: 'owner-a' } }] },
    { ...row, participantCount: 2, participants: ['owner-a','guest'].map(id => ({ identity: { type: 'profile', id } })) },
    { ...row, participantCount: 1, participants: [{ identity: { type: 'profile', id: 'another-reader' } }] },
    { ...row, delivery: { kind: 'external', origin: { provider: 'telegram', chatType: 'group', to: '-10042' } } },
    { ...row, delivery: { kind: 'external', origin: { provider: 'telegram', chatType: 'direct' },
      route: { target: { chatType: 'group', to: '-10042' } } } },
  ]) assert.deepEqual(visible(), [false, false]);
  stored = row;
  caller.runId = randomUUID();
  caller.deliveryContext = { channel: 'telegram', to: 'telegram:-10042' };
  caller.messageChannel = 'telegram';
  receive(caller.deliveryContext.to, 'telegram');
  assert.deepEqual(visible(), [false, false]);
});
