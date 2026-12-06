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
import { inspectSnapshot, projectFrame } from '../lib/screen.js';
import { sampleMotion, ScreenSample } from '../lib/pixels.js';
import { PNG } from 'pngjs';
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
function textSnapshot(...args) {
  const page = snapshot(...args);
  Object.assign(page.nodes[0], { role: 'text', flags: { enabled: true }, actions: [] });
  return page;
}
async function fixture(t, activation = { confirmed: true }, initial = ctx, debugDir) {
  if (!(activation instanceof TabletActivation)) {
    activation.ownerId = activation.confirmed ? ownerKey(ctx.requesterSenderId) : undefined;
    activation.bind = function (owner) { this.ownerId = owner; };
  }
  const events = [], log = [];
  let ms = 0;
  const clock = { now: () => ms, advance: elapsed => { ms += elapsed; },
    async sleep(delay, _value, { signal }) { signal.throwIfAborted(); ms += delay; } };
  const device = { nodeId: dedicated, life: new AbortController(), state: 'ready', starts: 0, stops: 0, captures: 0,
    signature: 'initial', async screenContext() { return {}; }, async resetDesktop(guard) { guard(); }, async start() { this.starts++; }, async stop() { this.stops++; },
    async frameSignature(check) { check(); this.captures++; return this.signature; },
    async captureScreen(check) {
      const signature = await this.frameSignature(check);
      return { signature, width: 2560, height: 1600, tileSignatures: () => Array(80 * 50).fill(signature), regionSignature: () => signature }; // Uniform test screen.
    },
    sampleObservation(guard, signal, options) {
      return sampleMotion(() => this.captureScreen(guard), signal, options, clock);
    },
    async privateScreenshot(check) { check(); this.captures++; return { width: 1280, height: 800,
      nativeWidth: 2560, nativeHeight: 1600, base64: 'frame-data', signature: this.signature, format: 'png' }; },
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
  return { phone, device, clock, events, log, taskId, task, before, result, observe, operate };
}

// Legitimate public UUIDs can contain the test PIN. Only exempt an exact
// issued identifier in its own metadata field, and scan every other value.
function assertNoScreenCode(f, payload, forbidden) {
  const ids = { taskId: f.taskId, originRunId: f.phone.task.originRunId, id: f.phone.task.intervention?.id };
  const content = JSON.stringify(payload, (key, value) => {
    if (typeof value === 'string' && Object.hasOwn(ids, key) && value === ids[key]) {
      assert.match(value, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      return '[UUID]';
    }
    return value;
  });
  assert.doesNotMatch(content, forbidden);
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

test('普通接管交还仅发送用户状态，重复交还沿用同一授权轮次', async t => {
  const f = await fixture(t), g = gatewayFixture(f);
  await g.rpc('takeover');
  await g.rpc('release', { safeToResume: true });
  await f.phone.task.resume.work;
  await g.rpc('release', { safeToResume: true });
  const sends = g.calls.filter(c => c.method === 'chat.send');
  assert.deepEqual(sends.map(c => c.params), [{ sessionKey: ctx.sessionKey, sessionId: ctx.sessionId,
    idempotencyKey: f.phone.task.resume.key, message: '你已把虚拟平板交还给助手，助手将继续处理任务。' }]);
  assert.equal(f.phone.isWake({ ...ctx, runId: f.phone.task.resume.key }), true);
});

test('任务和介入按各自的包名显示标签，后台读取一次，读不到时省略 appName', async t => {
  const f = await fixture(t), g = gatewayFixture(f);
  await g.rpc('status', { subscribe: true });
  const pending = Promise.withResolvers(), calls = [];
  f.device.readAppName = async app => {
    calls.push(app);
    if (app === 'org.example.notes') return pending.promise;
    throw Error('标签不可用');
  };
  const page = { ...snapshot('笔记列表', 'org.example.notes'), windowTitle: '私人笔记标题' };
  await f.observe(page);
  await f.observe(page);
  const waiting = f.task({ action: 'request_user', reason: 'login', app: page.package });
  assert.equal(waiting.owner, 'waiting_user');
  assert.ok(!Object.hasOwn(waiting, 'appName') && !Object.hasOwn(waiting.intervention, 'appName'));
  assert.deepEqual(calls, [page.package]);
  pending.resolve('笔记本');
  await new Promise(resolve => setImmediate(resolve));
  for (const state of [g.pushes.at(-1).payload, await g.rpc('status')]) {
    assert.deepEqual([state.app, state.appName, state.intervention.app, state.intervention.appName],
      [page.package, '笔记本', page.package, '笔记本']);
    assert.doesNotMatch(JSON.stringify(state), /私人笔记标题/);
  }
  const interventionId = waiting.intervention.id;
  await g.rpc('takeover', { interventionId });
  await g.rpc('completeIntervention', { interventionId, safeToResume: true });
  await f.phone.task.resume.work;
  await f.observe(snapshot('设置列表'));
  const next = f.task({ action: 'request_user', reason: 'login', app: 'com.android.chrome' });
  assert.deepEqual([next.app, next.appName, next.intervention.app, next.intervention.appName],
    ['com.android.settings', '设置', 'com.android.chrome', 'Chrome']);
});

test('软件包标签来自专用安卓读取器，空值、包名回退及异常标签不进入任务卡', async () => {
  const device = new AndroidDevice('.');
  device.life = new AbortController();
  const signal = new AbortController().signal, pkg = 'org.example.notes';
  let response, calls = 0;
  device.privateAdb = async (args, guard, deadline, opts) => {
    guard();
    assert.equal(deadline.aborted, false);
    assert.equal(opts.diagnostic, true);
    assert.equal(opts.stdin.subarray(0, 3).toString(), 'dex');
    assert.match(args[2], /app_process \/ vivic\.phone\.AppLabel org\.example\.notes$/);
    calls++;
    return Buffer.from(JSON.stringify(response));
  };
  assert.equal(await device.readAppName('org.example.notes;id', signal), undefined);
  assert.equal(calls, 0);
  for (const value of [null, '', pkg, '标题\n另一行', 'x'.repeat(161), ' 我的笔记 ']) {
    response = value;
    assert.equal(await device.readAppName(pkg, signal), value === ' 我的笔记 ' ? '我的笔记' : undefined);
  }
});

test('切换应用或节点后，迟到的名称只属于原平板上的原包', async t => {
  const f = await fixture(t), g = gatewayFixture(f);
  await g.rpc('status', { subscribe: true });
  const pkg = 'org.example.reader', pending = Promise.withResolvers(), calls = [];
  f.device.readAppName = async app => { calls.push(app); return app === pkg ? pending.promise : undefined; };
  await f.observe(snapshot('阅读器', pkg));
  await f.observe(snapshot('设置列表'));
  assert.equal((await g.rpc('status')).appName, '设置');
  f.phone.selectOther(other);
  await f.observe(snapshot('阅读器', pkg), other);
  const waiting = await g.rpc('status');
  assert.deepEqual([waiting.intervention.nodeId, waiting.app, waiting.intervention.app], [other, pkg, pkg]);
  const revision = waiting.revision;
  pending.resolve('专用平板阅读器');
  await new Promise(resolve => setImmediate(resolve));
  const state = await g.rpc('status');
  assert.equal(state.revision, revision);
  assert.ok(!Object.hasOwn(state, 'appName') && !Object.hasOwn(state.intervention, 'appName'));
  assert.deepEqual(calls, [pkg, 'com.android.settings']);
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
    assertNoScreenCode(f, [output, g.pushes, f.phone.status()], /812347|frame-data/);
  }
});

test('付款、发送和未知目标在派发前直接交给用户，等待期间无法重试或取帧', async t => {
  for (const [button, action, instruction] of [
    ['支付 100 元', { type: 'activate', ref: 'n1' }, '自己按画面提示'],
    ['发送邮件', { type: 'activate', ref: 'n1' }, '自己按「发送邮件」'],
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
    if (button === '发送邮件') {
      await assert.rejects(f.operate({ ...request, mobileAction: { type: 'tap', x: 10, y: 10 } }), /元素引用/);
      assert.equal(f.phone.task.owner, 'agent');
    }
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
      else {
        const step = mobileAction => f.operate({ action: 'act', confirmed: true, snapshotId: s.snapshotId, mobileAction });
        await assert.rejects(step({ type: 'tap', x: 5, y: ref === 'cancel' ? 5 : 115 }), /元素引用/);
        await assert.rejects(step({ type: 'activate', ref }), { code: 'ACTION_REQUIRED' });
      }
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
    mobileAction: { type: 'tap', x: 5, y: 5 } }), /元素引用/);
  await assert.rejects(second.operate({ action: 'act', snapshotId: s.snapshotId,
    mobileAction: { type: 'activate', ref: 'n1' } }), /自己按「购买」完成/);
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

// Replay the independent shell reader and WMS at the adb boundary. n40/n41
// are the title and value recorded in the real About tablet accessibility tree.
function aboutUptimeRead(page, seconds) {
  const refs = page.nodes.map(n => n.ref);
  return { title:page.windowTitle, active:true, windowId:27, elapsed:seconds,
    nodes:page.nodes.map(n => ({
      parent:refs.indexOf(n.parentRef), bounds:n.bounds, visible:n.bounds[0] < n.bounds[2] && n.bounds[1] < n.bounds[3],
      input:Boolean(n.flags.clickable || n.flags.editable), scroll:Boolean(n.flags.scrollable),
      kind:n.ref === 'n40' ? 'title' : n.ref === 'n41' ? 'duration' : '', seconds:n.ref === 'n41' ? seconds : -1,
    })) };
}

function useAboutWindow(f, page, read, token = () => 'ab1') {
  const device = new AndroidDevice(import.meta.dirname);
  device.life = f.device.life;
  device.privateAdb = async (args, guard, _signal, options) => {
    guard();
    if (args.includes('query-activities')) return Buffer.from('No activities found');
    const box = page.nodes[0].bounds;
    const sibling = [0,box[1],box[0],box[3]];
    const window = (id, name, bounds) => wmWindow(id, settings + '/' + name, settings, 'ty=BASE_APPLICATION') +
      '\n  mDisplayId=0\n  Frames: frame=[' + bounds.slice(0,2).join(',') + '][' + bounds.slice(2).join(',') + ']';
    if (args.includes('window')) return Buffer.from(' Window #0 ' + window(token(),'.SubSettings',box) +
      (box[0] > 0 ? '\n Window #1 ' + window('ab0','.Settings',sibling) : ''));
    assert.deepEqual(args.slice(0,2), ['shell','-T']);
    if (box[0] > 0 && args[2].endsWith('vivic.phone.SettingsPane ' + sibling.join(' '))) return Buffer.from('null');
    assert.ok(args[2].endsWith('vivic.phone.SettingsPane ' + box.join(' ') + ' active'));
    assert.equal(options.stdin.toString('ascii',0,4), 'dex\n');
    return Buffer.from(JSON.stringify(read()));
  };
  f.device.screenContext = device.screenContext.bind(device);
}

test('finish 复核真机关于本机的六次正常运行时间，面板轮询后仍能收尾', async t => {
  const dir = join(import.meta.dirname, 'fixtures', 'real-about');
  const pages = await Promise.all((await readdir(dir)).filter(n => n.endsWith('.json')).sort().map(async name =>
    JSON.parse(await readFile(join(dir, name), 'utf8')).snapshot));
  assert.deepEqual(pages.map(p => p.nodes.find(n => n.ref === 'n41').text), ['02:01','02:02','02:05','06:17','07:12','07:20']);
  for (const page of pages) {
    const checked = inspectSnapshot(page);
    assert.equal(checked.semanticOnly, true);
    for (const ref of ['n25','n29','n33','n37']) {
      assert.equal(checked.snapshot.nodes.find(n => n.ref === ref).text, '[已隐藏设备标识]', ref);
      assert.ok(!JSON.stringify(checked.snapshot).includes(JSON.stringify(page.nodes.find(n => n.ref === ref).text).slice(1,-1)));
    }
  }
  const f = await fixture(t), page = structuredClone(pages[0]);
  // Anchor elapsedRealtime once, then advance by the actual capture intervals
  // independently of the summary strings being verified.
  useAboutWindow(f, page, () => aboutUptimeRead(page, 121 + Math.round((page.capturedAtMs - pages[0].capturedAtMs) / 1000)));
  const { gateway, actions } = pollingTablet(f, page);
  const raw = Buffer.alloc(12 + 2560 * 1600 * 4);
  raw.writeUInt32LE(2560); raw.writeUInt32LE(1600, 4); raw.writeUInt32LE(1, 8);
  const first = new ScreenSample(raw, true);
  const next = Buffer.from(raw);
  next[12 + (1220 * 2560 + 1040) * 4] = 255; // inside the recorded n41, not its scrollable parent alone
  const frames = [first, new ScreenSample(next, true)];
  f.device.captureScreen = async guard => { guard(); return frames[Math.floor(f.clock.now() / 1000) % 2]; };
  f.device.privateScreenshot = assert.fail; // device_identifier only permits a checked summary
  const observed = await f.operate();
  const seen = observed.details;
  assert.ok(observed.content.every(item => item.type === 'text'));
  assert.doesNotMatch(JSON.stringify(observed), /192\.0\.2\.|2001:db8:|00:00:5e:00:53:/i);
  assert.equal(seen.nodes.find(n => n.ref === 'n18').text, '15');
  assert.equal(seen.nodes.find(n => n.ref === 'n48').text, pages[0].nodes.find(n => n.ref === 'n48').text);
  for (const current of pages.slice(1, -1)) {
    Object.assign(page, current);
    f.clock.advance(1300);
    assert.equal((await gateway.rpc('frame')).code, 'FRAME_HIDDEN');
  }
  await assert.rejects(f.operate({ action: 'act', snapshotId: seen.snapshotId, confirmed: true,
    mobileAction: { type: 'scroll', ref: 'n14', direction: 'backward' } }), /快照失效/);
  f.task({ action: 'progress', completed: 2, current: '已核实' });
  const sample = f.device.sampleObservation.bind(f.device);
  let resamples = 0;
  f.device.sampleObservation = async (...args) => {
    resamples++;
    const result = await sample(...args);
    Object.assign(page, pages.at(-1));
    return result;
  };
  const done = await f.task({ action: 'finish', summary: '已读取关于本机' });
  assert.equal(done.phase, 'completed');
  assert.equal(done.finalFrame, undefined);
  assert.equal(resamples, 1);
  assert.deepEqual(actions, []);
});

test('finish 把设置开机计时证据限定到本次活动窗口的当前字段', async t => {
  for (const kind of ['系统计时不符','节点读数与系统探针不符','原观察没有证据','复查缺失证据','证据来自旁栏','窗口编号更换',
    '窗口令牌更换','同位置但标题不同','读屏描述含独立结果']) await t.test(kind, async t => {
    const f = await fixture(t), page = snapshot(null);
    page.windowTitle = '关于本机';
    const label = (ref, text, viewId, bounds) => ({ref, text, viewId, bounds, parentRef:'root', role:'text', flags:{}, actions:[]});
    const value = label('n41','02:01','android:id/summary',[5,6,26,27]);
    page.nodes = [{ref:'root', role:'node', flags:{}, actions:[], bounds:[0,0,224,140]},
      label('n40',kind === '同位置但标题不同' ? '失败/已校验' : '正常运行时间','android:id/title',[4,30,80,48]),value];
    let finishing = false;
    pixelTablet(f, pixel => pixel(12,16,Math.floor(f.clock.now()/400)%200));
    useAboutWindow(f,page,() => {
      const read = aboutUptimeRead(page,finishing ? 122 : 121);
      if (kind === '系统计时不符') read.elapsed = 400;
      if (kind === '原观察没有证据' && !finishing || kind === '复查缺失证据' && finishing) return null;
      if (kind === '窗口编号更换' && finishing) read.windowId++;
      if (kind === '证据来自旁栏') delete read.active;
      return read;
    }, () => finishing && kind === '窗口令牌更换' ? 'ab2' : 'ab1');
    pollingTablet(f,page);
    await f.operate();
    f.task({ action:'progress', completed:2, current:'核实' });
    finishing = true;
    value.text = kind === '节点读数与系统探针不符' ? '01:16' : '02:02';
    if (kind === '读屏描述含独立结果') value.contentDescription = '校验失败';
    await assert.rejects(f.task({ action:'finish', summary:'校验成功' }), /界面树已变化.*observe/);
    assert.equal(f.phone.task.summary,undefined);
    assert.equal(f.phone.task.finalFrame,undefined);
  });
});

test('finish 复核助手看过的整屏像素，状态灯变色须重新观察', async t => {
  for (const when of ['收尾前', '复读界面树期间', '面板刷新后', '面板看见变化后恢复', '动作仅返回界面树', '取帧失败']) await t.test(when, async t => {
    const f = await fixture(t), page = snapshot('设备状态', 'example.monitor');
    let red = false;
    pixelTablet(f, pixel => pixel(128, 50, red ? 255 : 0, red ? 0 : 255, 0));
    const { gateway } = pollingTablet(f, page);
    const observed = await f.operate();
    assert.ok(observed.content.some(c => c.type === 'image'));
    if (when === '动作仅返回界面树') {
      const waited = await f.operate({ action: 'act', snapshotId: observed.details.snapshotId, mobileAction: { type: 'wait', ms: 1 } });
      assert.ok(waited.content.every(c => c.type === 'text'));
    }
    f.task({ action: 'progress', completed: 2, current: '已查看状态灯' });
    if (when === '复读界面树期间') {
      const observe = f.phone.rpc;
      f.phone.rpc = async (...args) => { red = true; return observe(...args); };
    } else red = true;
    if (when.startsWith('面板')) assert.ok((await gateway.rpc('frame')).base64);
    if (when === '面板看见变化后恢复') red = false;
    if (when === '取帧失败') f.device.captureScreen = async () => { throw Error('截图不可用'); };
    await assert.rejects(f.task({ action: 'finish', summary: '状态灯为绿' }), /重新 observe/);
    assert.equal(f.phone.task.phase, 'running');
    assert.equal(f.phone.task.summary, undefined);
    assert.equal(f.phone.task.finalFrame, undefined);
    assert.ok(!f.events.some(e => e.kind === 'completed'));
    if (when !== '取帧失败') {
      assert.ok((await f.operate()).content.some(c => c.type === 'image'));
      assert.equal((await f.task({ action: 'finish', summary: red ? '状态灯为红' : '状态灯为绿' })).phase, 'completed');
    }
  });
});

test('finish 不把观察时学到的闪烁区域当成可变：闪绿的状态灯转红须重新观察', async t => {
  const f = await fixture(t), page = snapshot('设备状态', 'example.monitor');
  let red = false;
  // A ProgressBar-owned blinking light is learned as motion while sampling.
  page.nodes.push({ ref: 'lamp', role: 'node', className: 'android.widget.ProgressBar', bounds: [120, 40, 136, 60], flags: { enabled: true } });
  pixelTablet(f, (pixel, capture) => pixel(128, 50, red ? 255 : 0, red ? 0 : 160 + capture % 2 * 95, 0));
  pollingTablet(f, page);
  f.device.sampleObservation = AndroidDevice.prototype.sampleObservation;
  assert.ok((await f.operate()).content.some(c => c.type === 'image'));
  f.task({ action: 'progress', completed: 2, current: '已查看状态灯' });
  red = true;
  await assert.rejects(f.task({ action: 'finish', summary: '状态灯为绿' }), /截图一致.*observe/);
  assert.equal(f.phone.task.summary, undefined);
  assert.ok(!f.events.some(e => e.kind === 'completed'));
});

test('finish 逐像素核对系统状态栏：无线网络图标消失须重新观察，面板照常出图', async t => {
  const f = await fixture(t), page = textSnapshot('无线网络：已连接');
  page.nodes[0].bounds = [0, 27, 224, 140];
  let wifi = true;
  useWindows(f, () => [wmWindow('abc', 'StatusBar', sysui, 'ty=STATUS_BAR') + '\n  mDisplayId=0\n  mFrame=[0,0][224,27]',
    settingsWindow + '\n  mDisplayId=0\n  mFrame=[0,27][224,140]']);
  const { gateway } = pollingTablet(f, page);
  pixelTablet(f, pixel => { if (wifi) pixel(200, 10, 0, 0, 0); });
  assert.ok((await f.operate()).content.some(c => c.type === 'image'));
  f.task({ action: 'progress', completed: 2, current: '已查看网络' });
  wifi = false;
  assert.ok((await gateway.rpc('frame')).base64); // The live view still exempts verified system bars.
  await assert.rejects(f.task({ action: 'finish', summary: '无线网络已连接' }), /截图一致.*observe/);
  assert.equal(f.phone.task.summary, undefined);
  assert.ok(!f.events.some(e => e.kind === 'completed'));
});

test('只返回界面树的重新观察保留最后交给助手的状态灯截图', async t => {
  for (const interrupted of [false, true]) await t.test(interrupted ? '中间观察曾失败' : '连续观察', async t => {
    const f = await fixture(t), page = snapshot('设备状态', 'example.monitor');
    let red = false, changing = false;
    pixelTablet(f, (pixel, capture) => {
      pixel(128, 50, red ? 255 : 0, red ? 0 : 255, 0);
      if (changing) pixel(20, 20, capture % 255);
    });
    const { gateway } = pollingTablet(f, page);
    const image = result => result.content.find(c => c.type === 'image')?.data;
    const green = image(await f.operate());
    assert.ok(green);
    red = true;
    if (interrupted) {
      const rpc = f.phone.rpc;
      f.phone.rpc = async () => { throw Error('观察中断'); };
      await assert.rejects(f.operate(), /观察中断/);
      f.phone.rpc = rpc;
    }
    changing = true;
    assert.equal(image(await f.operate()), undefined);
    changing = false;
    const panel = await gateway.rpc('frame');
    assert.ok(panel.base64 && panel.base64 !== green);
    f.task({ action: 'progress', completed: 2, current: '已查看状态灯' });
    await assert.rejects(f.task({ action: 'finish', summary: '状态灯为绿' }), /截图一致.*observe/);
    assert.equal(f.phone.task.summary, undefined);
    assert.equal(f.phone.task.finalFrame, undefined);
    assert.ok(!f.events.some(e => e.kind === 'completed'));
    assert.equal(image(await f.operate()), panel.base64);
    assert.equal((await f.task({ action: 'finish', summary: '状态灯为红' })).phase, 'completed');
    assert.equal(f.phone.task.finalFrame.base64, panel.base64);
  });
});

test('仅凭界面树收尾时可接受计时跳秒，已有截图时同一次跳秒须重新观察', async t => {
  for (const hadImage of [false, true]) await t.test(hadImage ? '有计时截图' : '仅有界面树', async t => {
    const f = await fixture(t), page = snapshot('用时');
    const timer = { ref: 'timer', role: 'text', className: 'android.widget.Chronometer',
      bounds: [110, 10, 160, 45], flags: {}, text: '00:20' };
    page.nodes.push(timer);
    let hidden = !hadImage;
    f.device.screenContext = async () => ({ semanticOnly: hidden });
    pixelTablet(f, pixel => pixel(120, 22, hidden ? 30 + Math.floor(f.clock.now() / 400) % 200 : 20));
    pollingTablet(f, page);
    assert.equal((await f.operate()).content.some(c => c.type === 'image'), hadImage);
    hidden = true;
    timer.text = '00:21';
    assert.ok((await f.operate()).content.every(c => c.type === 'text'));
    timer.text = '00:22';
    f.clock.advance(400);
    const sample = f.device.sampleObservation.bind(f.device);
    f.device.sampleObservation = async (...args) => {
      const result = await sample(...args);
      timer.text = '00:23';
      return result;
    };
    f.task({ action: 'progress', completed: 2, current: '已查看用时' });
    const done = f.task({ action: 'finish', summary: '已核实用时' });
    if (hadImage) await assert.rejects(done, /截图一致.*observe/);
    else assert.equal((await done).phase, 'completed');
    assert.equal(f.phone.task.finalFrame, undefined);
  });
});

test('finish 的被动文字、运动证据与最终截图', async t => {
  const cases = ['已覆盖的计时', '首次没跳后补采', '计时树跳秒但截图读数停住', '同块相邻动画', '静态新提示', '运动块中原本静止的提示',
    '补采时新提示消失', '面板看见提示后恢复', '文字在跳但描述只改一次', '可点击', '可编辑', '只有动作', '可点击行的标题',
    '节点增加', '节点删除', '窗口变化', '边界变化', '缓存像素相同但树变了', '补采时出现敏感文字', '最终截图前窗口改变'];
  const scenarios = cases.map(kind => [kind, false]);
  scenarios.push(['已覆盖的计时', true], ['首次没跳后补采', true]);
  for (const [kind, semanticOnly] of scenarios) await t.test(kind + (semanticOnly ? '（纯语义）' : ''), async t => {
    const f = await fixture(t), page = snapshot('设置');
    f.device.screenContext = async () => ({ semanticOnly });
    page.nodes[0].bounds = [120,70,192,106];
    const label = { ref: 'value', role: 'text', className:'android.widget.Chronometer', bounds: [5,6,26,27], flags: {}, actions: [], text: '00:20' };
    if (kind === '可点击') label.flags.clickable = true;
    if (kind === '可编辑') label.flags.editable = true;
    if (kind === '只有动作') label.actions = ['long_press'];
    if (kind === '可点击行的标题') label.parentRef = page.nodes[0].ref;
    if (kind === '文字在跳但描述只改一次') label.contentDescription = '00:20';
    page.nodes.push(label);
    let finishing = false, repeated = 0, observedFrame, lastFrame, observedTick;
    pixelTablet(f, pixel => {
      if (kind === '计时树跳秒但截图读数停住') {
        if (!finishing) observedTick = Math.floor(f.clock.now() / 400) % 200;
        pixel(12,16,observedTick);
        return;
      }
      const inside = ['已覆盖的计时','运动块中原本静止的提示'].includes(kind) ||
        finishing && ['首次没跳后补采','补采时新提示消失','补采时出现敏感文字','文字在跳但描述只改一次'].includes(kind);
      if (inside || kind === '同块相邻动画') pixel(inside ? 12 : 29, 16, Math.floor(f.clock.now() / 400) % 200);
      if (finishing && !['缓存像素相同但树变了','已覆盖的计时'].includes(kind)) pixel(8,10,71);
    });
    const { gateway } = pollingTablet(f, page);
    const checkedScreenshot = f.device.privateScreenshot.bind(f.device);
    f.device.privateScreenshot = async (guard, frame) => {
      const result = await checkedScreenshot(guard, frame);
      if (finishing) lastFrame = result.base64;
      else observedFrame = result.base64;
      return result;
    };
    await f.operate();
    f.task({ action: 'progress', completed: 2, current: '核对用时' });
    const sample = f.device.sampleObservation.bind(f.device);
    f.device.sampleObservation = async (...args) => {
      repeated++;
      const result = await sample(...args);
      if (['首次没跳后补采','同块相邻动画','文字在跳但描述只改一次'].includes(kind)) label.text = '00:22';
      if (kind === '补采时新提示消失') label.text = '00:20';
      if (kind === '补采时出现敏感文字') label.text = 'OTP: 123456';
      return result;
    };
    finishing = true;
    f.clock.advance(400);
    label.text = '00:21';
    if (['静态新提示','运动块中原本静止的提示','面板看见提示后恢复','补采时新提示消失'].includes(kind)) label.text = '存储空间不足';
    if (kind === '面板看见提示后恢复') { await gateway.rpc('frame'); label.text = '00:20'; }
    if (kind === '文字在跳但描述只改一次') label.contentDescription = '00:21';
    if (kind === '最终截图前窗口改变') {
      label.text = '00:20';
      let checks = 0;
      f.device.screenContext = async () => ++checks === 1 ? {} : { retryForeground: 'com.android.launcher3' };
    }
    if (kind === '节点增加') page.nodes.push({ ...label, ref: 'new' });
    if (kind === '节点删除') page.nodes.shift();
    if (kind === '窗口变化') page.windowTitle = '其他窗口';
    if (kind === '边界变化') label.bounds = [4,6,26,27];
    const finish = f.task({ action: 'finish', summary: '已核实用时' });
    if (semanticOnly) {
      assert.equal((await finish).phase, 'completed');
      assert.equal(repeated, Number(kind === '首次没跳后补采'));
      assert.equal(observedFrame, undefined);
      assert.equal(lastFrame, undefined);
    } else {
      const failure = ['已覆盖的计时','首次没跳后补采','计时树跳秒但截图读数停住'].includes(kind) ? /截图一致.*observe/ :
        kind === '补采时出现敏感文字' ? /独占/ : /界面树已变化.*observe/;
      await assert.rejects(finish, failure);
      assert.equal(f.phone.task.finalFrame, undefined);
      assert.equal(f.phone.task.summary, undefined);
    }
  });
});

test('finish 仅放行身份已核实的只读时钟、原生计时器和设置开机计时', async t => {
  const chrono = 'android.widget.Chronometer';
  for (const [kind, first, middle, last, options = {}] of [
    ['完成→正在校验→失败','下载完成','正在校验','校验失败'],
    ['成功→失败，原观察已覆盖运动','下载成功','下载失败','下载失败',{ sampled:true }],
    ['进度更新后校验失败','已下载 30%','已下载 31%','校验失败'],
    ['描述改变状态','已完成 1 项','失败 2 项','失败 3 项',{ field:'contentDescription', sampled:true }],
    ['下载百分比跳动','已下载 30%','已下载 31%','已下载 32%'],
    ['失败数从零持续增加','校验失败：0 项','校验失败：1 项','校验失败：2 项',{ summary:'没有校验失败的项目' }],
    ['失败/已校验的冒号计数','0:15','1:16','2:17',{ title:'失败/已校验', summary:'没有校验失败的项目' }],
    ['普通 TextView 的三段读数','1:02:03','1:02:04','1:02:05',{ sampled:true }],
    ['成功率下降','成功率 100%','成功率 98%','成功率 98%',{ sampled:true }],
    ['剩余数量增加','剩余 0 个','剩余 3 个','剩余 3 个',{ field:'contentDescription', sampled:true }],
    ['金额变化','应付 0 元','应付 1 元','应付 2 元'],
    ['日期变化','11月27日 03:41','11月28日 03:42','11月28日 03:43',{ sampled:true }],
    ['冒号后的数字超出时间格式','读数 1:98','读数 2:98','读数 3:98',{ sampled:true }],
    ['补采时用时和失败数同时变化','1:02:03','1:02:04','1:02:05，失败 1 项',{ className:chrono, reads:1 }],
    ['计时补采出现失败状态','1:02:03','1:02:04','校验失败',{ className:chrono, reads:1 }],
    ['时间读数消失','正常运行时间 03:41','正常运行时间 ','正常运行时间 ',{ sampled:true }],
    ['自称正常运行时间的普通文本','正常运行时间 03:41','正常运行时间 03:42','正常运行时间 03:43',{ sampled:true }],
    ['三段原生计时跳秒','1:02:03','1:02:04','1:02:05',{ className:chrono, reads:1, allowed:true }],
    ['原生计时器的分钟读数','45:58','45:59','46:00',{ className:chrono, sampled:true, allowed:true }],
    ['自定义计时类','01:15','01:16','01:17',{ className:'example.Chronometer', sampled:true }],
    ['伪装成计时器的角色','01:15','01:16','01:17',{ role:chrono, sampled:true }],
    ['TextView 的角色自称时钟','01:15','01:16','01:17',{ role:'android.widget.TextClock', sampled:true }],
    ['原生计时器的自定义描述','0:15','1:16','2:17',{ field:'contentDescription', className:chrono, sampled:true }],
    ['TextClock 过中午','上午11:59','下午12:00','下午12:01',{ className:'android.widget.TextClock', sampled:true, allowed:true }],
    ['AnalogClock 的读屏描述','11:59 AM','12:00 PM','12:01 PM',{ field:'contentDescription', className:'android.widget.AnalogClock', reads:1, allowed:true }],
    ['桌面时钟小部件','07:13','07:14','07:15',{ app:launcher, viewId:'com.google.android.deskclock:id/analog_clock', sampled:true, allowed:true }],
    ['普通应用借用桌面时钟资源名','07:13','07:14','07:15',{ viewId:'com.google.android.deskclock:id/analog_clock', sampled:true }],
  ]) await t.test(kind, async t => {
    const f = await fixture(t), page = snapshot('设置', options.app);
    page.nodes[0].bounds = [120,70,192,106];
    const { field = 'text', sampled = false, allowed = false, summary = '已核实当前状态' } = options;
    // Exercise the semantic timer policy independently of visible-image equality.
    f.device.screenContext = async () => ({ semanticOnly: true });
    if (options.title) page.nodes[0].text = options.title;
    const status = { ref:'status', role:options.role ?? 'text', className:options.className ?? 'android.widget.TextView',
      viewId:options.viewId, [field]:first, bounds:[5,6,26,27], flags:{}, actions:[] };
    page.nodes.push(status);
    let finishing = false, reads = 0;
    pixelTablet(f, pixel => {
      if (sampled || finishing) pixel(12,16,Math.floor(f.clock.now()/400)%200);
    });
    pollingTablet(f,page);
    await f.operate();
    f.task({ action:'progress', completed:2, current:'核实文件' });
    const sample = f.device.sampleObservation.bind(f.device);
    f.device.sampleObservation = async (...args) => {
      reads++;
      const result = await sample(...args);
      status[field] = last;
      return result;
    };
    finishing = true;
    status[field] = middle;
    const finish = f.task({ action:'finish', summary });
    if (allowed) {
      assert.equal((await finish).phase,'completed');
    } else {
      await assert.rejects(finish,/界面树已变化.*observe/);
      assert.equal(f.phone.task.phase,'running');
      assert.equal(f.phone.task.summary,undefined);
      assert.equal(f.phone.task.finalFrame,undefined);
      assert.ok(!f.events.some(e => e.kind === 'completed'));
    }
    assert.equal(reads, options.reads ?? 0);
  });
});

test('收尾未核实后仅在对应宿主轮次结束时叫停旧任务，下一轮可以 begin', async t => {
  const f = await fixture(t), page = aboutVersion();
  pollingTablet(f, page);
  await f.operate();
  f.task({ action: 'progress', completed: 2, current: '已读取版本' });
  page.windowTitle = '别的设置';
  await assert.rejects(f.task({ action: 'finish', summary: '旧答案' }), /界面树已变化/);
  for (const key of ['sessionId','sessionKey','runId']) f.phone.endRun({ ...ctx, [key]: randomUUID() });
  assert.equal(f.phone.task.phase, 'running');
  f.phone.endRun(ctx);
  assert.equal(f.phone.task.phase, 'stopped');
  assert.equal(f.phone.task.summary, undefined);
  assert.equal(f.events.filter(e => e.kind === 'stopped').length, 1);
  f.phone.rpc = async () => ({ ok: true, payload: { nodes: [readyNode] } });
  const next = await f.phone.taskAction({ ...ctx, runId: randomUUID() }, { action: 'begin', intent: '查看铃声', plan: ['读取铃声'] });
  assert.notEqual(next.taskId, f.taskId);
  assert.equal(next.phase, 'running');
  f.phone.endRun(ctx);
  assert.equal(f.phone.task.phase, 'running');
});

test('原采样覆盖的被动计数变化也不能沿用旧快照直接 act', async t => {
  const f = await fixture(t), page = snapshot('设置');
  page.nodes[0].bounds = [120,70,192,106];
  const label = { ref: 'timer', role: 'text', flags: {}, bounds: [3,4,30,28], text: '02:01' };
  page.nodes.push(label);
  pixelTablet(f, pixel => pixel(12,16,Math.floor(f.clock.now() / 400) % 200));
  const { actions } = pollingTablet(f, page);
  const { snapshotId } = (await f.operate()).details;
  label.text = '02:02';
  await assert.rejects(f.operate({ action: 'act', confirmed: true, snapshotId,
    mobileAction: { type: 'activate', ref: 'n1' } }), /快照失效/);
  assert.deepEqual(actions, []);
});

test('结束原轮次保留跨轮任务、人工接管和已由另一轮接手的收尾重试', async t => {
  for (const mode of ['未尝试收尾','用户接管','后来轮次正在读取']) await t.test(mode, async t => {
    const f = await fixture(t), page = aboutVersion();
    pollingTablet(f, page);
    await f.operate();
    if (mode !== '未尝试收尾') {
      f.task({ action: 'progress', completed: 2, current: '已读取版本' });
      page.windowTitle = '别的设置';
      await assert.rejects(f.task({ action: 'finish', summary: '旧答案' }), /界面树已变化/);
      if (mode === '用户接管') f.phone.take('viewer');
      else {
        const next = { ...ctx, runId: randomUUID() };
        f.phone.taskAction(next, { action: 'status', taskId: f.taskId });
        await f.operate({ action: 'observe' }, next);
      }
    }
    f.phone.endRun(ctx);
    assert.equal(f.phone.task.phase, 'running');
  });
});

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
  assert.equal(f.phone.observation.snapshot.snapshotId, about.details.snapshotId);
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
    assertNoScreenCode(f, f.events, /123456|frame-data/);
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

test('旧配对先撤销操作者令牌，回执不符时不开机，重试沿用原节点', async t => {
  const dir = await mkdtemp(join(import.meta.dirname, '.activation-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const f = await fixture(t, { confirmed: true }, false);
  f.device.enrollment = new Enrollment(dir);
  f.device.enrollment.save({ nodeId: dedicated });
  const begin = () => f.phone.taskAction({ ...ctx, runId: randomUUID() }, { action: 'begin', intent: '读取平板', plan: ['观察'] });
  const normal = f.phone.rpc;
  let revoked = false;
  f.phone.rpc = async (method, params, signal, enrollment) => {
    if (method === 'node.list') return normal(method);
    assert.equal(enrollment, true);
    signal.throwIfAborted();
    if (method === 'device.pair.list') return { ok: true, payload: { paired: [
      { deviceId: dedicated, tokens: [{ role: 'node' }, { role: 'operator' }] },
    ] } };
    assert.equal(method, 'device.token.revoke');
    assert.deepEqual(params, { deviceId: dedicated, role: 'operator' });
    return { ok: true, payload: { ...params, deviceId: revoked ? dedicated : other, revokedAtMs: Date.now() } };
  };
  await assert.rejects(begin(), /未确认撤销/);
  assert.equal(f.device.starts, 0);
  f.device.enrollment = new Enrollment(dir);
  assert.deepEqual(f.device.enrollment.record, { nodeId: dedicated });
  revoked = true;
  assert.equal((await begin()).phase, 'running');
  assert.deepEqual(new Enrollment(dir).record, { nodeId: dedicated, nodeOnly: true });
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
  assert.equal(sent.message, '虚拟平板已就绪，助手将继续处理任务。');
});

test('启动失败后原对话收到重试提示，事件和状态保留原因；同一任务可重试，旧确认不持久化', async t => {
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
  assert.equal(g.calls.at(-1).params.message, '虚拟平板启动失败，可在任务面板查看原因并重试。');
  const wake = { ...ctx, senderIsOwner: false, runId: g.calls.at(-1).params.idempotencyKey };
  assert.equal(f.phone.taskAction(wake, { action: 'status' }).failureReason, failed.failureReason);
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
    if (method === 'device.pair.list') return { ok: true, payload: { paired: [{ deviceId: dedicated, tokens: [{ role: 'node' }] }] } };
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

// Android retains only the latest observe generation for each node, even on an unchanged screen.
function pollingTablet(f, page) {
  const generations = new Map(), actions = [];
  const rpc = async (_method, { command, nodeId, params }) => {
    let result;
    if (command === 'mobile.ui.observe') {
      const id = randomUUID();
      generations.set(nodeId, id);
      result = { ...structuredClone(page), snapshotId: id };
    } else {
      assert.equal(command, 'mobile.ui.act');
      const current = params.snapshotId === generations.get(nodeId);
      if (current) actions.push({ nodeId, ...params.action });
      result = { code: current ? 'completed' : 'target_stale' };
    }
    return { ok: true, payload: { payload: result } };
  };
  f.phone.rpc = rpc;
  return { gateway: gatewayFixture(f, rpc), actions };
}

test('App 每 1.3 秒取帧时，助手仍能用原快照激活控件', async t => {
  for (const desktop of [true, false]) await t.test(desktop ? '桌面仅有界面树' : '普通页面保持稳定', async t => {
    const f = await fixture(t);
    const page = snapshot('设置', desktop ? 'com.google.android.apps.nexuslauncher' : 'com.android.settings');
    page.nodes[0].ref = 'n51';
    f.device.screenContext = async () => ({ semanticOnly: desktop });
    const { gateway, actions } = pollingTablet(f, page);
    const seen = (await f.operate()).details;
    t.mock.timers.enable({ apis: ['setInterval'] });
    let read;
    const timer = setInterval(() => { read = gateway.rpc('frame'); }, 1300);
    try {
      for (let tick = 1; tick <= 3; tick++) {
        t.mock.timers.tick(1300);
        const frame = await read;
        if (desktop) assert.equal(frame.code, 'FRAME_HIDDEN');
        else assert.equal(frame.base64, 'frame-data');
      }
    } finally { clearInterval(timer); }
    const result = await f.operate({ action: 'act', snapshotId: seen.snapshotId, confirmed: true,
      mobileAction: { type: 'activate', ref: 'n51' } });
    assert.equal(result.details.outcome.code, 'completed');
    assert.deepEqual(actions, [{ nodeId: dedicated, type: 'activate', ref: 'n51' }]);
  });
});

test('截图隐藏时坐标点按改为提示按引用激活，不交给用户，原快照仍可用', async t => {
  const f = await fixture(t);
  const page = snapshot('显示和触控');
  f.device.screenContext = async () => ({ semanticOnly: true });
  const { actions } = pollingTablet(f, page);
  const seen = (await f.operate()).details;
  await assert.rejects(f.operate({ action: 'act', snapshotId: seen.snapshotId, confirmed: true,
    mobileAction: { type: 'tap', x: 50, y: 50 } }), err => /"activate","ref":"n1"/.test(err.message) && err.clientCode !== 'ACTION_REQUIRED');
  assert.deepEqual(actions, []);
  const result = await f.operate({ action: 'act', snapshotId: seen.snapshotId, confirmed: true,
    mobileAction: { type: 'activate', ref: 'n1' } });
  assert.equal(result.details.outcome.code, 'completed');
  assert.deepEqual(actions, [{ nodeId: dedicated, type: 'activate', ref: 'n1' }]);
  page.nodes[0].text = '发送';
  const again = (await f.operate()).details;
  await assert.rejects(f.operate({ action: 'act', snapshotId: again.snapshotId, confirmed: true,
    mobileAction: { type: 'tap', x: 50, y: 50 } }), /元素引用/);
  assert.equal(f.phone.task.owner, 'agent');
  await assert.rejects(f.operate({ action: 'act', snapshotId: again.snapshotId, confirmed: true,
    mobileAction: { type: 'activate', ref: 'n1' } }), { clientCode: 'ACTION_REQUIRED' });
});

// Feed the production Android 35 capture decoder its native RGBA rows.
function pixelTablet(f, paint) {
  const device = new AndroidDevice(import.meta.dirname);
  let captures = 0;
  device.privateAdb = async (args, guard) => {
    guard();
    assert.deepEqual(args, ['exec-out', 'screencap']);
    const image = new PNG({ width: 224, height: 140 });
    image.data.fill(255);
    paint((x, y, r, g = 255, b = 255) => {
      image.data.set([r, g, b], (y * image.width + x) * 4);
    }, ++captures);
    const header = Buffer.alloc(16);
    header.writeUInt32LE(image.width, 0);
    header.writeUInt32LE(image.height, 4);
    header.writeUInt32LE(1, 8);
    return Buffer.concat([header, image.data]);
  };
  for (const name of ['privateScreenshot', 'frameSignature', 'captureScreen']) f.device[name] = device[name].bind(device);
}

test('桌面秒针和状态栏每帧都变，App 每 1.3 秒轮询仍能打开设置', async t => {
  const f = await fixture(t), page = snapshot('设置', launcher);
  Object.assign(page.nodes[0], { ref: 'n51', bounds: [152, 86, 177, 115] });
  const clock = { ref: 'clock', role: 'text', text: '14:32', bounds: [24, 33, 85, 81],
    viewId: 'com.google.android.deskclock:id/widget_frame', flags: { enabled: true } };
  // The workspace spans both the moving clock and the static icon.
  const workspace = { ref: 'workspace', viewId: launcher + ':id/workspace', role: 'node',
    bounds: [0, 0, 224, 140], flags: { enabled: true, scrollable: true }, actions: ['scroll_forward'] };
  const homePage = { ref: 'page', parentRef: workspace.ref, role: 'node', className: 'com.android.launcher3.CellLayout', bounds: [0, 4, 224, 140], flags: { enabled: true } };
  page.nodes[0].parentRef = homePage.ref;
  clock.parentRef = homePage.ref;
  page.nodes.unshift(workspace, homePage);
  page.nodes.push(clock);
  pixelTablet(f, (pixel, tick) => { pixel(55, 45, tick); pixel(7, 1, tick); });
  // Only WindowManager can establish that the top glyph is outside the launcher's input surface.
  useWindows(f, () => [wmWindow('abc', 'StatusBar', sysui, 'ty=STATUS_BAR') + '\n  mDisplayId=0\n  mFrame=[0,0][224,4]',
    wmWindow('abd', launcher + '/.Launcher', launcher, 'ty=BASE_APPLICATION')]);
  const windows = f.device.screenContext;
  f.device.screenContext = async (...args) => ({ ...await windows(...args), semanticOnly: true });
  const { gateway, actions } = pollingTablet(f, page);
  const seen = await f.operate();
  assert.ok(seen.content.every(c => c.type === 'text'));
  t.mock.timers.enable({ apis: ['setInterval'] });
  let read;
  const timer = setInterval(() => { read = gateway.rpc('frame'); }, 1300);
  try {
    for (let tick = 0; tick < 34; tick++) {
      t.mock.timers.tick(1300);
      assert.equal((await read).code, 'FRAME_HIDDEN');
    }
  } finally { clearInterval(timer); }
  const step = await f.operate({ action: 'act', snapshotId: seen.details.snapshotId, confirmed: true,
    mobileAction: { type: 'activate', ref: 'n51' } });
  assert.equal(step.details.outcome.code, 'completed');
  assert.deepEqual(actions, [{ nodeId: dedicated, type: 'activate', ref: 'n51' }]);
});

async function realDesktopFrames(dir, row) {
  const load = async name => PNG.sync.read(await readFile(join(dir, name + '.png')));
  const hotseat = await load('hotseat');
  const samples = await Promise.all(['clock-1', 'clock-2'].map(async name => {
    // Both original captures have identical hotseat pixels. Restore the lossless
    // crops at native coordinates, including every changed pixel of the clock.
    const clock = await load(name), screen = new PNG({ width: 2560, height: 1600 });
    PNG.bitblt(hotseat, screen, 0, 0, hotseat.width, hotseat.height, row.bounds[0], row.bounds[1]);
    PNG.bitblt(clock, screen, 0, 0, clock.width, clock.height, 445, 361);
    return new ScreenSample(PNG.sync.write(screen));
  }));
  assert.notEqual(samples[0].signature, samples[1].signature);
  assert.equal(samples[0].regionSignature(row.bounds), samples[1].regionSignature(row.bounds));
  return samples;
}

test('真机桌面秒针每 1000ms 跳动，20 个随机相位下 App 轮询后首次激活 n51', async t => {
  const dir = join(import.meta.dirname, 'fixtures', 'real-desktop');
  const { snapshot: page } = JSON.parse(await readFile(join(dir, 'snapshot.json'), 'utf8'));
  const row = page.nodes.find(n => n.ref === 'n46'), target = page.nodes.find(n => n.ref === 'n51');
  assert.deepEqual([target.parentRef, target.text, target.contentDescription], [row.ref, '设置', '预测的应用：设置']);
  const samples = await realDesktopFrames(dir, row);
  // Stratify a seeded set of phases across the whole second. Frames follow
  // wall time, independently of screencap calls, including in the action result.
  let seed = 0x51;
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32;
  const phases = Array.from({ length: 20 }, (_, i) => i * 50 + Math.floor(random() * 50));
  for (let i = phases.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [phases[i], phases[j]] = [phases[j], phases[i]];
  }
  for (const phase of phases) {
    const f = await fixture(t), { gateway, actions } = pollingTablet(f, page);
    f.device.sampleObservation = AndroidDevice.prototype.sampleObservation;
    const start = performance.now(), ticks = new Set();
    f.device.captureScreen = async guard => {
      guard();
      const tick = Math.floor((phase + performance.now() - start) / 1000);
      ticks.add(tick);
      return samples[tick % 2];
    };
    const seen = await f.operate();
    assert.ok(seen.content.some(c => c.type === 'image'), '秒针相位 ' + phase);
    assert.ok(performance.now() - start >= 1200 && ticks.size >= 2, '秒针相位 ' + phase);
    await new Promise(resolve => setTimeout(resolve, Math.max(0, 1300 - (performance.now() - start))));
    assert.ok((await gateway.rpc('frame')).base64, '秒针相位 ' + phase);
    const step = await f.operate({ action: 'act', confirmed: true, snapshotId: seen.details.snapshotId,
      mobileAction: { type: 'activate', ref: target.ref } });
    assert.equal(step.details.outcome.code, 'completed', '秒针相位 ' + phase);
    assert.deepEqual(actions, [{ nodeId: dedicated, type: 'activate', ref: 'n51' }]);
  }
});

test('面板实时画面：取图前后只有已核实的秒针在动仍出图，表盘外有变化就藏', async t => {
  const dir = join(import.meta.dirname, 'fixtures', 'real-desktop');
  const { snapshot: page } = JSON.parse(await readFile(join(dir, 'snapshot.json'), 'utf8'));
  const row = page.nodes.find(n => n.ref === 'n46');
  const samples = await realDesktopFrames(dir, row);
  const load = async name => PNG.sync.read(await readFile(join(dir, name + '.png')));
  const hotseat = await load('hotseat'), clock = await load('clock-2'), screen = new PNG({ width: 2560, height: 1600 });
  hotseat.data[0] ^= 0xff; // One hotseat pixel outside the verified clock.
  PNG.bitblt(hotseat, screen, 0, 0, hotseat.width, hotseat.height, row.bounds[0], row.bounds[1]);
  PNG.bitblt(clock, screen, 0, 0, clock.width, clock.height, 445, 361);
  const outside = new ScreenSample(PNG.sync.write(screen));
  for (const [label, after, shown] of [['秒针跳动', samples[1], true], ['表盘外变化', outside, false]]) await t.test(label, async t => {
    const f = await fixture(t), { gateway } = pollingTablet(f, page);
    f.device.sampleObservation = AndroidDevice.prototype.sampleObservation;
    const start = performance.now();
    f.device.captureScreen = async guard => { guard(); return samples[Math.floor((performance.now() - start) / 1000) % 2]; };
    await f.operate();
    const queue = [samples[0], after];
    f.device.captureScreen = async guard => { guard(); return queue.length > 1 ? queue.shift() : queue[0]; };
    const frame = await gateway.rpc('frame');
    if (shown) assert.ok(frame.base64);
    else assert.equal(frame.code, 'FRAME_HIDDEN');
  });
});

test('面板实时画面：底栏活图标变化让助手的比对作废后，面板按本次读到的界面树核实秒针仍出图', async t => {
  const dir = join(import.meta.dirname, 'fixtures', 'real-desktop');
  const { snapshot: page } = JSON.parse(await readFile(join(dir, 'snapshot.json'), 'utf8'));
  const row = page.nodes.find(n => n.ref === 'n46');
  const samples = await realDesktopFrames(dir, row);
  const load = async name => PNG.sync.read(await readFile(join(dir, name + '.png')));
  const hotseat = await load('hotseat');
  hotseat.data[0] ^= 0xff; // The dock's live Clock icon ticked over to the next minute.
  const ticked = await Promise.all(['clock-1', 'clock-2', 'clock-1'].map(async (name, i) => {
    const clock = await load(name), screen = new PNG({ width: 2560, height: 1600 });
    PNG.bitblt(hotseat, screen, 0, 0, hotseat.width, hotseat.height, row.bounds[0], row.bounds[1]);
    PNG.bitblt(clock, screen, 0, 0, clock.width, clock.height, 445, 361);
    if (i === 2) screen.data[(1500 * 2560 + 100) * 4] ^= 0xff; // Outside every verified clock.
    return new ScreenSample(PNG.sync.write(screen));
  }));
  for (const [label, after, shown] of [['只有秒针在动', ticked[1], true], ['表盘外也有变化', ticked[2], false]]) await t.test(label, async t => {
    const f = await fixture(t), { gateway } = pollingTablet(f, page);
    f.device.sampleObservation = AndroidDevice.prototype.sampleObservation;
    const start = performance.now();
    f.device.captureScreen = async guard => { guard(); return samples[Math.floor((performance.now() - start) / 1000) % 2]; };
    await f.operate();
    const stale = [ticked[0], ticked[1]];
    f.device.captureScreen = async guard => { guard(); return stale.length > 1 ? stale.shift() : stale[0]; };
    await gateway.rpc('frame'); // The assistant's comparison is now void.
    assert.ok(!f.phone.observation?.pixels?.valid);
    const queue = [ticked[0], after];
    f.device.captureScreen = async guard => { guard(); return queue.length > 1 ? queue.shift() : queue[0]; };
    const frame = await gateway.rpc('frame');
    if (shown) assert.ok(frame.base64);
    else assert.equal(frame.code, 'FRAME_HIDDEN');
  });
});

test('真机桌面：助手看过附图后秒针跳一格仍能收尾，表盘外有变化须重新观察', async t => {
  const dir = join(import.meta.dirname, 'fixtures', 'real-desktop');
  const { snapshot: page } = JSON.parse(await readFile(join(dir, 'snapshot.json'), 'utf8'));
  const row = page.nodes.find(n => n.ref === 'n46');
  const samples = await realDesktopFrames(dir, row);
  const load = async name => PNG.sync.read(await readFile(join(dir, name + '.png')));
  const hotseat = await load('hotseat'), clock = await load('clock-2'), screen = new PNG({ width: 2560, height: 1600 });
  hotseat.data[0] ^= 0xff; // One hotseat pixel outside the verified clock.
  PNG.bitblt(hotseat, screen, 0, 0, hotseat.width, hotseat.height, row.bounds[0], row.bounds[1]);
  PNG.bitblt(clock, screen, 0, 0, clock.width, clock.height, 445, 361);
  const outside = new ScreenSample(PNG.sync.write(screen));
  for (const [label, panel, ticked, done] of [['收尾时秒针跳一格', false, samples, true], ['面板刷新后秒针跳一格', true, samples, true],
    ['收尾时表盘外有变化', false, [samples[0], outside], false]]) await t.test(label, async t => {
    const f = await fixture(t), { gateway } = pollingTablet(f, page);
    f.device.sampleObservation = AndroidDevice.prototype.sampleObservation;
    const start = performance.now();
    f.device.captureScreen = async guard => { guard(); return samples[Math.floor((performance.now() - start) / 1000) % 2]; };
    const seen = await f.operate();
    const image = seen.content.find(c => c.type === 'image');
    assert.ok(image);
    f.task({ action: 'progress', completed: 2, current: '已查看桌面' });
    if (panel) {
      const queue = [samples[0], samples[1]];
      f.device.captureScreen = async guard => { guard(); return queue.length > 1 ? queue.shift() : queue[0]; };
      assert.ok((await gateway.rpc('frame')).base64);
    }
    // Every capture during finish lands on the other side of a second.
    let n = 0;
    f.device.captureScreen = async guard => { guard(); return ticked[n++ % 2]; };
    const finish = f.task({ action: 'finish', summary: '桌面有设置图标' });
    if (done) assert.equal((await finish).phase, 'completed');
    else {
      await assert.rejects(finish, /截图一致.*observe/);
      assert.equal(f.phone.task.summary, undefined);
    }
  });
});

test('真机桌面 07:13 跨分钟诊断：表盘和无障碍日期行同时刷新，原快照仍可打开设置', async t => {
  const dir = join(import.meta.dirname, 'fixtures', 'real-desktop');
  const file = '2026-11-26T23-14-03.517Z-act-stale-snapshot-8e8fd364-19c4-4dd6-8ce0-8537197e6d7c.json';
  const { action, lastObservationClear: clear } = JSON.parse(await readFile(join(dir, 'diag', file), 'utf8'));
  const { snapshot: original } = JSON.parse(await readFile(join(dir, 'snapshot.json'), 'utf8'));
  const samples = await realDesktopFrames(dir, original.nodes.find(n => n.ref === 'n46'));
  assert.equal(clear.site, 'watch.refreshObservation.changedClocks');
  assert.equal(clear.comparison.check, 'changedClocks.covers');
  assert.deepEqual(clear.pixels.clockFrames, [clear.comparison.bounds]);
  for (const panel of [true, false]) await t.test(panel ? '面板取帧后派发' : '直接派发', async t => {
    const f = await fixture(t), page = structuredClone(original);
    // These two desktop captures have different accessibility generations. Map
    // the older tree to the recorded refs and verify the resource IDs and bounds.
    const recordedRef = ref => 'n' + (Number(ref.slice(1)) + 6);
    for (const n of page.nodes) {
      n.ref = recordedRef(n.ref);
      if (n.parentRef) n.parentRef = recordedRef(n.parentRef);
    }
    const nodes = new Map(page.nodes.map(n => [n.ref, n]));
    assert.equal(nodes.get(action.ref).text, '设置');
    assert.deepEqual(nodes.get(clear.comparison.ref).bounds, clear.comparison.bounds);
    assert.deepEqual(clear.treeDifferences.map(d => [nodes.get(d.ref).viewId.split('/')[1], d.field]), [
      ['base_clock','contentDescription'], ['date_clock','contentDescription'], ['a11y_clock','text'], ['a11y_clock','contentDescription'],
    ]);
    for (const d of clear.treeDifferences) nodes.get(d.ref)[d.field] = d.oldValue;
    const { gateway, actions } = pollingTablet(f, page);
    f.device.captureScreen = async guard => {
      guard();
      return samples[Math.floor(f.clock.now() / 1000) % 2];
    };
    const { snapshotId } = (await f.operate()).details;
    for (const d of clear.treeDifferences) nodes.get(d.ref)[d.field] = d.newValue;
    if (panel) {
      f.clock.advance(1300);
      assert.ok((await gateway.rpc('frame')).base64);
    }
    const step = await f.operate({ action: 'act', confirmed: true, snapshotId, mobileAction: action });
    assert.equal(step.details.outcome.code, 'completed');
    assert.deepEqual(actions, [{ nodeId: dedicated, ...action }]);
  });
});

test('时钟日期行的文字豁免须同时核实来源、父链、边界和其余原文', async t => {
  const cases = [
    ['表盘内跨日', true], ['日期标签单独跨日', true], ['英文日期和 AM/PM', true], ['内层日期行前置 AM/PM', true],
    ['同卡片旁边的班次', false], ['同边界的兄弟节点', false], ['来源不明的仿制表盘', false],
    ['表盘内项目名变化', false], ['描述中额外换字', false], ['越出表盘一像素', false],
    ['时间标签在独立按钮内', false], ['表盘内的异包资源', false], ['点击表盘本身', false], ['点同卡片另一个按钮', false],
    ['其余空格变化', false],
  ];
  for (const [kind, allowed] of cases) await t.test(kind, async t => {
    const f = await fixture(t), page = snapshot('设置');
    page.nodes[0].bounds = [168,91,221,121];
    const card = { ref: 'card', role: 'node', bounds: [5,8,152,79], flags: {} };
    const face = { ref: 'clock', parentRef: card.ref, role: 'button', className: 'android.widget.TextClock',
      flags: { enabled: true, clickable: true }, actions: ['activate'], bounds: [10,12,96,70], text: '23:59' };
    const caption = { ref: 'caption', parentRef: face.ref, role: 'text', flags: {}, bounds: [11,14,94,32] };
    page.nodes.push(card, face, caption);
    let old = '本地 11月27日星期五 下午11:59', next = '本地 11月28日星期六 上午12:00';
    if (kind === '日期标签单独跨日') { old = '日期 2026-11-27'; next = '日期 2026-11-28'; }
    if (kind === '英文日期和 AM/PM') { old = 'Local Nov 27, 11:59 PM'; next = 'Local Nov 28, 12:00 AM'; }
    if (kind === '内层日期行前置 AM/PM') {
      page.nodes.push({ ref: 'layout', parentRef: face.ref, role: 'node', flags: {}, bounds: [...face.bounds] });
      caption.parentRef = 'layout';
      caption.viewId = 'date_label';
      old = 'Local PM 11:59'; next = 'Local AM 12:00';
    }
    if (kind === '点同卡片另一个按钮') { page.nodes[0].parentRef = card.ref; page.nodes[0].bounds = [110,20,140,60]; }
    if (kind === '同卡片旁边的班次' || kind === '同边界的兄弟节点') {
      caption.parentRef = card.ref;
      caption.bounds = kind === '同边界的兄弟节点' ? [...face.bounds] : [97,14,144,32];
      old = '班次 08:30'; next = '班次 08:31';
    }
    if (kind === '来源不明的仿制表盘') { delete face.className; face.viewId = 'com.google.android.deskclock:id/base_clock'; }
    if (kind === '表盘内的异包资源') caption.viewId = 'other.app:id/caption';
    if (kind === '越出表盘一像素') caption.bounds[2] = face.bounds[2] + 1;
    if (kind === '时间标签在独立按钮内') {
      page.nodes.push({ ref: 'button', parentRef: face.ref, role: 'button', flags: { clickable: true }, bounds: [...caption.bounds] });
      caption.parentRef = 'button';
    }
    if (kind === '表盘内项目名变化') next = next.replace('本地', '行程');
    if (kind === '其余空格变化') next = next.replace('本地 ', '本地  ');
    caption.text = old;
    caption.contentDescription = old;
    f.device.screenContext = async () => ({ semanticOnly: true });
    const { gateway, actions } = pollingTablet(f, page);
    const { snapshotId } = (await f.operate()).details;
    caption.text = next;
    caption.contentDescription = kind === '描述中额外换字' ? next + ' 新' : next;
    assert.equal((await gateway.rpc('frame')).code, 'FRAME_HIDDEN');
    if (!allowed) caption.text = caption.contentDescription = old;
    const ref = kind === '点击表盘本身' ? face.ref : 'n1';
    const step = f.operate({ action: 'act', confirmed: true, snapshotId, mobileAction: { type: 'activate', ref } });
    if (allowed) assert.equal((await step).details.outcome.code, 'completed');
    else await assert.rejects(step, /快照失效/);
    assert.equal(actions.length, Number(allowed));
  });
});

// Advance individual capture milestones, not a shared clock inside capture():
// simultaneous transfers take wall time once and their header times stay ordered.
function slowCaptureClock() {
  let now = 0;
  const timers = [];
  const clock = { now: () => now, sleep: ms => new Promise(resolve => timers.push({ at: now + ms, resolve })) };
  const run = async operation => {
    let done = false;
    const result = operation.finally(() => { done = true; });
    result.catch(() => {});
    while (!done) {
      await new Promise(resolve => setImmediate(resolve));
      if (done) break;
      timers.sort((a,b) => a.at - b.at);
      assert.ok(timers.length, 'capture pipeline stopped without a pending read');
      const timer = timers.shift();
      now = timer.at;
      timer.resolve();
    }
    return result;
  };
  return { clock, run };
}

test('两份真机诊断中首次出界和派发时的秒针角度都允许激活 n51', async t => {
  const dir = join(import.meta.dirname, 'fixtures', 'real-desktop');
  const { snapshot: page } = JSON.parse(await readFile(join(dir, 'snapshot.json'), 'utf8'));
  const files = [
    '2026-11-26T21-40-45.358Z-act-stale-snapshot-d0748e09-d24c-48f7-8810-88746ee0f7ea.json',
    '2026-11-26T21-41-37.866Z-act-stale-snapshot-8b24691e-336c-4163-bb51-3335ff8e6270.json',
  ];
  for (const file of files) await t.test(file.slice(0, 19), async t => {
    const d = JSON.parse(await readFile(join(dir, 'diag', file), 'utf8'));
    assert.equal(d.check, 'operate.beforeTreePixels');
    assert.equal(d.pixels.sampling.frameCount, 3);
    const f = await fixture(t), { gateway, actions } = pollingTablet(f, page);
    const { movingBlocks, outsideChangedBlocks, firstInvalidation } = d.pixels;
    const indices = blocks => new Set(blocks.map(([x,y]) => (y / 32) * 80 + x / 32));
    const oldMask = indices(movingBlocks), offsets = [-81,-80,-79,-1,0,1,79,80,81];
    // The files contain the dilated mask, not source pixels. Reconstruct one
    // possible seed set and verify its dilation reproduces the entire record.
    const seeds = [...oldMask].filter(i => offsets.every(n => oldMask.has(i + n)));
    assert.deepEqual(new Set(seeds.flatMap(i => offsets.map(n => i + n))), oldMask);
    const { clock, run } = slowCaptureClock();
    let phase = 'sampling', calls = 0;
    const frozen = [];
    f.device.sampleObservation = (guard, signal, options) => sampleMotion(mark => f.device.captureScreen(guard, signal, mark), signal, options, clock);
    f.device.captureScreen = async (guard, signal, mark) => {
      guard();
      await clock.sleep(50);
      frozen.push(clock.now());
      mark?.();
      const tiles = Array(4000).fill(0);
      if (calls++ % 2) for (const i of seeds) tiles[i] = 1;
      const extra = phase === 'act' ? outsideChangedBlocks : phase === 'panel' ||
        (phase === 'afterTree' && firstInvalidation.check === 'bindTargets.afterTree') ? firstInvalidation.outsideChangedBlocks : [];
      for (const i of indices(extra)) tiles[i] = 1;
      await clock.sleep(1050);
      return { width: 2560, height: 1600, signature: tiles.join(''), tileSignatures: () => tiles,
        regionSignature: bounds => bounds.join(',') };
    };
    f.device.screenContext = async () => {
      if (phase === 'sampling') phase = 'afterTree';
      return { semanticOnly: true };
    };
    const { snapshotId } = (await run(f.operate())).details;
    assert.deepEqual(frozen, [50, 1150, 1300, 1350]); // Three samples and one independent post-tree capture.
    assert.equal(clock.now(), 2400);
    phase = 'panel';
    assert.equal((await run(gateway.rpc('frame'))).code, 'FRAME_HIDDEN');
    phase = 'act';
    const step = await run(f.operate({ action: 'act', confirmed: true, snapshotId, mobileAction: { type: 'activate', ref: 'n51' } }));
    assert.equal(step.details.outcome.code, 'completed');
    assert.deepEqual(actions, [{ nodeId: dedicated, type: 'activate', ref: 'n51' }]);
  });
});

test('相邻动画不能放过独立开关，也不能扩展到本次点击、编辑或滚动的控件内', async t => {
  for (const kind of ['switch', 'overlappingSwitch', 'activate', 'tap', 'set_text', 'scroll', 'large', 'clippedRow']) await t.test(kind, async t => {
    const f = await fixture(t), page = snapshot();
    const target = page.nodes[0], separate = ['switch', 'overlappingSwitch', 'large', 'clippedRow'].includes(kind);
    const bounds = separate ? [160, 92, 210, 126] : [0, 0, 198, 124];
    Object.assign(target, { bounds, role: kind === 'set_text' ? 'text_field' : kind === 'scroll' ? 'scroll_view' : 'button' });
    const animation = { ref: 'animation', parentRef: separate ? null : target.ref, role: 'image',
      text: '加载进度', bounds: kind === 'large' ? [0,0,224,140] : [32,32,128,96], flags: {} };
    page.nodes.push(animation);
    if (kind === 'clippedRow') {
      page.nodes.unshift({ ref: 'row', bounds: [0,0,138,106], role: 'button', flags: { enabled: true, clickable: true } });
      animation.parentRef = target.parentRef = 'row';
    }
    if (kind === 'switch') page.nodes.push({ ref: 'toggle', role: 'switch', text: '自动保存草稿',
      bounds: [110, 12, 148, 44], flags: { enabled: true, clickable: true } });
    if (kind === 'overlappingSwitch') page.nodes.push({ ref: 'toggle', role: 'switch', text: '自动保存草稿',
      bounds: [20, 24, 148, 108], flags: { enabled: true, clickable: false } });
    let action = { type: 'activate', ref: target.ref };
    if (kind === 'activate') {
      page.nodes.push({ ref: 'title', parentRef: target.ref, role: 'text', text: '设置', bounds: [6,4,20,16], flags: {} });
      action.ref = 'title';
    }
    if (kind === 'tap') action = { type: 'tap', x: 10, y: 10 };
    if (kind === 'set_text') {
      Object.assign(target, { text: '', contentDescription: '标题', actions: ['set_text'] });
      target.flags.editable = true;
      action = { type: 'set_text', ref: target.ref, text: '草稿' };
    }
    if (kind === 'scroll') {
      target.flags.scrollable = true;
      target.actions = ['scroll_forward'];
      action = { type: 'scroll', ref: target.ref, direction: 'forward' };
    }
    let flipped = false;
    pixelTablet(f, (pixel, tick) => {
      pixel(42, 41, tick % 250);
      if (flipped) pixel(kind === 'switch' ? 116 : 121, kind === 'switch' ? 31 : 88, 0);
    });
    const { gateway, actions } = pollingTablet(f, page);
    const { snapshotId } = (await f.operate()).details;
    flipped = true;
    await gateway.rpc('frame');
    flipped = false; // A transient change seen by the panel is also binding.
    await assert.rejects(f.operate({ action: 'act', confirmed: true, snapshotId, mobileAction: action }), /快照失效/);
    assert.deepEqual(actions, []);
  });
});

// Every rejection below goes through operate(), including the two fresh Android
// reads. Count physical inputs explicitly: a successful first scroll is allowed.
test('六种快照豁免的对抗回放', async t => {
  const trials = [
    ['易变块：加载图标没有归属，隔壁的开关翻转', 'halo'],
    ['易变块：同块中 checkable 的自绘开关翻转', 'seed'],
    ['易变块：无节点的加载点旁，同一块中的记录图标被替换', 'icon'],
    ['节点扩展：图标扩展范围内仅支持 long_press 的控件换图', 'expand'],
    ['节点扩展：可编辑控件与进度条重叠，面板见到变化后恢复', 'editor'],
    ['节点扩展：项目预览图左侧转圈，右侧换成另一条记录的图案', 'preview'],
    ['系统栏：栏内可点击控件翻转，点击栏外标题', 'status'],
    ['系统栏：侧面导航栏中的动作控件换图后恢复', 'navigation'],
    ['时钟文字：班次 08:30 换成班次 08:31', 'shift'],
    ['时钟文字：普通记录的描述只有时分，换成另一班次', 'bare'],
    ['时钟文字：伪装成时钟的资源名出现在普通应用', 'spoof'],
    ['时钟文字：静态项目标题配会变的纯时间描述', 'mixed'],
    ['时钟文字：可滚动班次表里声明为 TextClock 的记录时间', 'recordClock'],
    ['动作后：持续动画中开关来回翻转，第二步像素恰好回到原值', 'settle'],
    ['动作后：两帧一致后动作控件又闪动，派发前恢复', 'pair'],
    ['采样缓存：旧动画区域新出现可点击开关', 'cachedTree'],
    ['采样缓存：补采期间旧动画块内的开关短暂翻转', 'topUp'],
  ];
  for (const [name, scenario] of trials) await t.test(name, async t => {
    const f = await fixture(t), page = snapshot('置顶');
    const title = page.nodes[0];
    title.bounds = [170, 93, 215, 123];
    const spinner = { ref: 'spinner', role: 'image', text: '加载图标', bounds: [32,32,128,96], flags: {} };
    const control = { ref: 'other', role: 'node', text: '状态', bounds: [52,44,63,60], flags: { checkable: true } };
    page.nodes.push(control);
    let dot = [55,50], motion = [40,40];
    if (scenario === 'icon') page.nodes.pop();
    if (scenario === 'halo') {
      spinner.bounds = [59,37,68,52]; // Neither 32x32 seed fits in the icon.
      page.nodes.push(spinner);
      motion = [63,41]; dot = [80,45]; control.bounds = [76,40,87,53];
    }
    if (scenario === 'preview') {
      page.nodes.pop();
      spinner.text = '项目预览';
      page.nodes.push(spinner);
      dot = [110,78];
    }
    if (scenario === 'expand' || scenario === 'editor') {
      spinner.className = 'android.widget.ProgressBar';
      page.nodes.push(spinner);
      Object.assign(control, scenario === 'expand' ? { flags: {}, actions: ['long_press'] } : { flags: { editable: true }, text: '', contentDescription: '栏目' });
      control.bounds = [100,50,127,76]; dot = [109,63];
    }
    if (scenario === 'status' || scenario === 'navigation') {
      const status = scenario === 'status';
      useWindows(f, () => [wmWindow('abc', status ? 'StatusBar' : 'NavigationBar0', sysui,
        status ? 'ty=STATUS_BAR' : 'ty=NAVIGATION_BAR') + '\n  mDisplayId=0\n  mFrame=' +
        (status ? '[0,0][224,27]' : '[0,0][24,140]'), settingsWindow]);
      control.bounds = status ? [42,5,75,23] : [4,42,22,70];
      control.flags = status ? { clickable: true } : {};
      control.actions = status ? [] : ['focus'];
      dot = [control.bounds[0] + 3, control.bounds[1] + 4];
    }
    const clockTrial = ['shift','bare','spoof','mixed','recordClock'].includes(scenario);
    if (clockTrial) {
      Object.assign(control, { role: 'text', flags: {}, bounds: [32,32,64,64] });
      delete control.text;
      control.contentDescription = scenario === 'shift' ? '班次 08:30' : '08:30';
      if (scenario === 'recordClock') {
        page.nodes.unshift({ ref: 'list', role: 'scroll_view', flags: { scrollable: true },
          actions: ['scroll_forward'], bounds: [28,18,220,133] });
        useWindows(f, () => [wmWindow('ab4', 'StatusBar', sysui, 'ty=STATUS_BAR') + '\n  mDisplayId=0\n  mFrame=[0,0][224,64]', settingsWindow]);
        control.parentRef = title.parentRef = 'list';
        control.className = 'android.widget.TextClock';
      }
      if (scenario === 'mixed') { control.className = 'android.widget.TextClock'; control.text = '项目甲'; }
      if (scenario === 'spoof') control.viewId = 'example.app:id/record_textclock';
    }
    const post = scenario === 'settle' || scenario === 'pair';
    const cached = scenario === 'cachedTree' || scenario === 'topUp';
    if (scenario === 'cachedTree') page.nodes.pop();
    let flipped = false, sampling = true, postReads = 0, lastDot = 255;
    const { actions, gateway } = pollingTablet(f, page);
    pixelTablet(f, (pixel, tick) => {
      if (!post && !['status','navigation','recordClock'].includes(scenario)) {
        pixel(...motion, tick % 200);
        if (scenario === 'halo') pixel(65,41,tick % 200);
      }
      if (post && actions.length && sampling) {
        postReads++;
        if (scenario === 'settle') pixel(12, 10, postReads % 200); // No globally settled pair.
        lastDot = postReads >= 3 && postReads % 2 ? 0 : 255;
      }
      if (post) pixel(...dot, lastDot);
      else if (flipped || (scenario === 'topUp' && f.clock.now() === 2400)) pixel(...dot, 0);
    });
    let seen = (await f.operate()).details;
    if (post) {
      seen = (await f.operate({ action: 'act', confirmed: true, snapshotId: seen.snapshotId,
        mobileAction: { type: 'activate', ref: title.ref } })).details.snapshot;
      sampling = false;
    } else if (cached) {
      if (scenario === 'cachedTree') page.nodes.push(control);
      else f.clock.advance(1000);
      const start = f.clock.now();
      seen = (await f.operate()).details;
      if (scenario === 'topUp') assert.ok(f.clock.now() - start >= 1400, '补采期间控件变化须重新采满窗口');
      flipped = true;
    } else if (clockTrial) {
      control.contentDescription = scenario === 'shift' ? '班次 08:31' : '08:31';
    } else flipped = true;
    await gateway.rpc('frame');
    if (['editor','navigation','topUp'].includes(scenario)) flipped = false;
    await assert.rejects(f.operate({ action: 'act', confirmed: true, snapshotId: seen.snapshotId,
      mobileAction: { type: 'activate', ref: title.ref } }), /快照失效/);
    assert.equal(actions.length, post ? 1 : 0);
  });
});

test('可点击时钟豁免只允许独立时钟的面内像素变化', async t => {
  const cases = [
    ['独立 TextClock', true], ['独立 AnalogClock', true], ['独立时钟文字和像素一起跳分', true], ['自绘时钟卡片绑定开关', false],
    ['同卡片但边界分离的按钮', false], ['铺满窗口的同卡片按钮', false], ['同卡片时钟文字跳分后恢复', false], ['直接点时钟', false],
    ['时钟包含被裁到外面的目标', false], ['列表内纯时间', false], ['混有记录标题', false],
    ['应用冒用 DeskClock 资源名', false], ['带 set_progress 动作的伪时钟', false], ['完全重叠的独立控件', false], ['同块中的面外记录', false],
  ];
  for (const [kind, allowed] of cases) await t.test(kind, async t => {
    const f = await fixture(t), page = snapshot('设置');
    const target = page.nodes[0];
    target.bounds = [165,88,211,111];
    const clock = { ref: 'time', role: 'button', className: kind === '独立 AnalogClock' ? 'android.widget.AnalogClock' : 'android.widget.TextClock',
      text: '08:30', bounds: [29,22,75,62], flags: { clickable: true, enabled: true }, actions: ['activate'] };
    page.nodes.unshift(clock);
    if (kind.includes('卡片')) {
      page.nodes.unshift({ ref: 'card', role: 'node', viewId: 'example:id/record', flags: {},
        bounds: kind === '铺满窗口的同卡片按钮' ? [0,0,224,140] : [20,12,155,75] });
      clock.parentRef = 'card';
      if (kind === '自绘时钟卡片绑定开关') page.nodes.push({ ref: 'toggle', role: 'switch', parentRef: 'card',
        text: '自动保存草稿', bounds: [94,31,130,58], flags: { enabled: true, checkable: true } });
      else { target.parentRef = 'card'; target.bounds = [104,30,147,58]; }
    }
    if (kind === '时钟包含被裁到外面的目标') target.parentRef = clock.ref;
    if (kind === '列表内纯时间') {
      page.nodes.unshift({ ref: 'list', role: 'node', className: 'androidx.recyclerview.widget.RecyclerView',
        bounds: [0,0,24,78], flags: {} }); // Clipped, and currently no scroll action exposed.
      clock.parentRef = 'list';
    }
    if (kind === '带 set_progress 动作的伪时钟') clock.actions.push('set_progress');
    if (kind === '混有记录标题') clock.contentDescription = '班次 08:30';
    if (kind === '应用冒用 DeskClock 资源名') { delete clock.className; clock.viewId = 'com.google.android.deskclock:id/base_clock'; }
    if (kind === '完全重叠的独立控件') page.nodes.push({ ref: 'other', role: 'button', text: '通知',
      bounds: [...clock.bounds], flags: { enabled: true }, actions: ['focus'] });
    if (kind === '同卡片时钟文字跳分后恢复') f.device.screenContext = async () => ({ semanticOnly: true });
    const { actions, gateway } = pollingTablet(f, page);
    let moved = false;
    if (kind === '独立时钟文字和像素一起跳分') clock.bounds = [65,40,77,60];
    pixelTablet(f, (pixel, tick) => {
      if (kind === '独立时钟文字和像素一起跳分') pixel(71,44,tick % 200);
      if (moved) pixel(kind === '同块中的面外记录' ? 75 : 74, 52, 0);
    });
    const { snapshotId } = (await f.operate()).details;
    if (kind === '同卡片时钟文字跳分后恢复') clock.text = '08:31';
    else moved = true;
    if (kind === '独立时钟文字和像素一起跳分') clock.text = '08:31';
    await gateway.rpc('frame');
    if (!allowed) { moved = false; clock.text = '08:30'; } // A panel already saw the change.
    const ref = kind === '直接点时钟' ? clock.ref : target.ref;
    const step = f.operate({ action: 'act', confirmed: true, snapshotId, mobileAction: { type: 'activate', ref } });
    if (allowed) assert.equal((await step).details.outcome.code, 'completed');
    else await assert.rejects(step, /快照失效/);
    assert.equal(actions.length, Number(allowed));
  });
});

test('同一像素块内动画紧贴开关，但开关自身像素未变，仍可使用原引用', async t => {
  const f = await fixture(t), page = snapshot('自动保存草稿');
  Object.assign(page.nodes[0], { role: 'switch', bounds: [52,44,63,60] });
  pixelTablet(f, (pixel, tick) => pixel(40,40,tick % 200));
  const { actions } = pollingTablet(f, page);
  const { snapshotId } = (await f.operate()).details;
  const result = await f.operate({ action: 'act', confirmed: true, snapshotId, mobileAction: { type: 'activate', ref: 'n1' } });
  assert.equal(result.details.outcome.code, 'completed');
  assert.equal(actions.length, 1);
});

test('原生 screencap 的 12 和 16 字节头得到相同 RGBA，展示时才编码 PNG', async () => {
  const rgba = Buffer.from([12,34,56,255, 78,90,123,255]);
  for (const size of [12, 16]) {
    const header = Buffer.alloc(size);
    header.writeUInt32LE(2); header.writeUInt32LE(1, 4); header.writeUInt32LE(1, 8);
    if (size === 16) header.writeUInt32LE(2, 12);
    const device = new AndroidDevice(import.meta.dirname);
    device.privateAdb = async args => {
      assert.deepEqual(args, ['exec-out', 'screencap']);
      return Buffer.concat([header, rgba]);
    };
    const sample = await device.captureScreen(() => {});
    assert.deepEqual([sample.width, sample.height], [2, 1]);
    const frame = await device.privateScreenshot(() => {}, sample);
    assert.equal(frame.format, 'png');
    assert.deepEqual(PNG.sync.read(Buffer.from(frame.base64, 'base64')).data, rgba);
    if (size === 16) {
      device.screencapHeaderBytes = 16;
      device.privateAdb = async () => Buffer.concat([header, rgba.subarray(0, -4)]);
      await assert.rejects(device.captureScreen(() => {}), /画面长度/);
    }
    for (const extra of [-1, 1])
      assert.throws(() => new ScreenSample(Buffer.alloc(size + rgba.length + extra).fill(header), true), /画面长度/);
  }
});

test('本机原始帧管道覆盖 1.2 秒采样，完整首次 observe 含窗口核验和 PNG 展示', async t => {
  const dir = await mkdtemp(join(import.meta.dirname, '.raw-adb-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const f = await fixture(t), device = new AndroidDevice(dir);
  pollingTablet(f, textSnapshot());
  device.adb = join(dir, 'adb');
  device.life = f.device.life;
  // A new local process supplies all 16.4 MB through stdout on every read.
  // Exercise the production execFile, header event, tile hashes and encoder.
  await writeFile(device.adb, '#!' + process.execPath + '\n' + `
    const args = process.argv.slice(4).join(' ');
    if (args.startsWith('shell cmd package'))  { console.log('No activities found'); process.exit(0); }
    if (args === 'shell dumpsys window -a visible')
      { console.log('Window #0 Window{af1 u0 com.android.settings/.Settings}:'); process.exit(0); }
    if (args !== 'exec-out screencap') process.exit(2);
    const raw = Buffer.alloc(16 + 2560 * 1600 * 4, 255);
    raw.writeUInt32LE(2560); raw.writeUInt32LE(1600, 4); raw.writeUInt32LE(1, 8); raw.writeUInt32LE(1, 12);
    raw[16 + 2560 * 300 * 4] = Number(process.env.TEST_CLOCK);
    process.stdout.write(raw);
  `, { mode: 0o700 });
  // Activation has already used this adb executable before the first observe.
  await device.privateAdb(['shell', 'cmd', 'package'], () => {});
  const frozen = [], delivered = [];
  let windowAt, checkedAt;
  f.device.captureScreen = (guard, signal, mark) => {
    device.env.TEST_CLOCK = frozen.length ? '1' : '0';
    return device.captureScreen(guard, signal, () => { frozen.push(performance.now()); mark?.(); }).then(sample => { delivered.push(performance.now()); return sample; });
  };
  f.device.sampleObservation = AndroidDevice.prototype.sampleObservation;
  f.device.screenContext = async (...args) => { windowAt = performance.now(); const c = await device.screenContext(...args); checkedAt = performance.now(); return c; };
  f.device.privateScreenshot = device.privateScreenshot.bind(device);
  const start = performance.now(), seen = await f.operate(), elapsed = Math.round(performance.now() - start);
  const span = frozen.at(-2) - frozen[0];
  assert.ok(span >= 1200 && frozen.length >= 4);
  assert.ok(frozen.at(-2) <= windowAt && windowAt <= frozen.at(-1));
  assert.equal(seen.content.find(c => c.type === 'image')?.mimeType, 'image/png');
  t.diagnostic('原生管道完整 observe ' + elapsed + ' ms，' + (frozen.length - 1) + ' 帧，采样跨度 ' + Math.round(span) + ' ms，帧头/完成 ' + JSON.stringify([frozen, delivered].map(ts => ts.map(at => Math.round(at - start)))) + '，窗口核验 ' + Math.round(checkedAt - windowAt) + ' ms');
});

test('首次观察在 1.8 秒预算内完成，动作后的稳定等待也按原始帧取得时间计', async t => {
  const f = await fixture(t);
  pollingTablet(f, snapshot());
  const { clock, run } = slowCaptureClock(), acquired = [];
  const sample = await f.device.captureScreen(() => {});
  const device = new AndroidDevice(import.meta.dirname);
  // Transfer 16 MB after the raw header, independently of WMS and display encoding.
  f.device.captureScreen = async (guard, signal, mark) => {
    guard();
    await clock.sleep(25);
    acquired.push(clock.now());
    mark?.();
    await clock.sleep(175);
    return sample;
  };
  f.device.sampleObservation = (guard, signal, options) => sampleMotion(mark => f.device.captureScreen(guard, signal, mark), signal, options, clock);
  f.device.screenContext = async () => { await clock.sleep(85); return {}; };
  const project = f.device.privateScreenshot.bind(f.device);
  f.device.privateScreenshot = async (...args) => { await clock.sleep(100); return project(...args); };
  const seen = await run(f.operate());
  assert.ok(acquired.length > 4 && acquired.at(-2) - acquired[0] >= 1200);
  assert.ok(clock.now() <= 1800, '完整首次观察耗时 ' + clock.now());
  const postAction = [];
  device.captureScreen = async (guard, signal, mark) => {
    guard(); await clock.sleep(50); mark?.(); postAction.push(clock.now()); await clock.sleep(1450);
    return sample;
  };
  await run(sampleMotion(mark => device.captureScreen(() => {}, null, mark), new AbortController().signal, { settle: true }, clock));
  assert.deepEqual(postAction.map(t => t - postAction[0]), [0, 1500, 3000]);
  assert.ok(seen.content.some(c => c.type === 'image'));
});

test('慢速原生取帧只截四次，界面树和窗口核验后才取得可展示的帧', async t => {
  const f = await fixture(t), page = snapshot('设置'), { actions } = pollingTablet(f, page);
  const device = new AndroidDevice(import.meta.dirname);
  const raw = Buffer.alloc(16 + 2560 * 1600 * 4, 255);
  raw.writeUInt32LE(2560, 0);
  raw.writeUInt32LE(1600, 4);
  raw.writeUInt32LE(1, 8);
  raw.writeUInt32LE(1, 12);
  const nextSecond = Buffer.from(raw);
  // A sampled clock tick forces native tile hashing. The tree bracket fits
  // inside the same second, so a normal app also pays the PNG projection cost.
  nextSecond.fill(0, 16 + (2560 * 480 + 672) * 4, 16 + (2560 * 480 + 673) * 4);
  const order = [];
  device.privateAdb = async (args, guard, signal, { onOutput }) => {
    guard();
    assert.deepEqual(args, ['exec-out', 'screencap']);
    await new Promise(resolve => setTimeout(resolve, 50));
    const frame = order.length ? nextSecond : raw;
    order.push('frozen');
    onOutput?.();
    await new Promise(resolve => setTimeout(resolve, 1050));
    return frame;
  };
  f.device.captureScreen = device.captureScreen.bind(device);
  f.device.sampleObservation = AndroidDevice.prototype.sampleObservation;
  f.device.privateScreenshot = device.privateScreenshot.bind(device);
  f.device.screenContext = async () => { order.push('window'); return {}; };
  const start = performance.now();
  const seen = await f.operate();
  t.diagnostic('2560×1600 RGBA，模拟每帧传输及取得共 1100 ms，完整 observe 实际用时 ' + Math.round(performance.now() - start) + ' ms');
  assert.deepEqual(order, ['frozen','frozen','frozen','window','frozen']);
  const image = seen.content.find(c => c.type === 'image');
  assert.equal(image.mimeType, 'image/png');
  const { getImageMetadata } = await import('openclaw/plugin-sdk/media-runtime');
  const { width, height } = await getImageMetadata(Buffer.from(image.data, 'base64'));
  assert.deepEqual([width, height, f.phone.frame.nativeWidth, f.phone.frame.nativeHeight], [1280, 800, 2560, 1600]);
  assert.deepEqual(actions, []);
  assert.throws(() => new ScreenSample(raw.subarray(0, -1), true), /画面长度/);
  const malformed = Buffer.from(raw.subarray(0, 16));
  malformed.writeUInt32LE(99, 8);
  assert.throws(() => new ScreenSample(malformed, true), /画面格式/);
});

test('慢速采样不能学习核验期间的开关翻转或公开受保护窗口', async t => {
  for (const secure of [false, true]) await t.test(secure ? '受保护窗口' : '核验期间翻转', async t => {
    const f = await fixture(t), page = snapshot('自动保存草稿');
    page.nodes[0].role = 'switch';
    const { actions } = pollingTablet(f, page);
    const { clock, run } = slowCaptureClock();
    let flipped = false, captures = 0, projections = 0;
    f.device.sampleObservation = (guard, signal, options) => sampleMotion(mark => f.device.captureScreen(guard, signal, mark), signal, options, clock);
    f.device.captureScreen = async (guard, signal, mark) => {
      guard();
      await clock.sleep(50);
      const state = flipped ? 'on' : 'off';
      captures++;
      mark?.();
      await clock.sleep(1050);
      return { signature: state, width: 192, height: 128, tileSignatures: () => Array(24).fill(state), regionSignature: () => state };
    };
    f.device.privateScreenshot = async () => { projections++; };
    f.device.screenContext = async () => {
      flipped = true;
      return secure ? { privateSource: 'protected_window' } : {};
    };
    if (secure) {
      await assert.rejects(run(f.operate()), { clientCode: 'SECURE_SCREEN_BLOCKED' });
      assert.equal(captures, 3);
    } else {
      const seen = await run(f.operate());
      assert.ok(seen.content.every(c => c.type === 'text'));
      assert.equal(captures, 4);
      flipped = false;
      await assert.rejects(run(f.operate({ action: 'act', snapshotId: seen.details.snapshotId, confirmed: true,
        mobileAction: { type: 'activate', ref: 'n1' } })), /快照失效/);
    }
    assert.deepEqual(actions, []);
    assert.equal(projections, 0);
  });
});

test('同页观察只补足最近两秒内助手实际采样的时长，面板和缓存命中均不续期', async t => {
  const f = await fixture(t);
  const { gateway } = pollingTablet(f, snapshot());
  const observeDuration = async () => {
    const start = f.clock.now();
    assert.ok((await f.operate()).details.snapshotId);
    return f.clock.now() - start;
  };
  assert.equal(await observeDuration(), 1200);
  assert.equal(await observeDuration(), 0);
  f.clock.advance(1300);
  assert.ok((await gateway.rpc('frame')).base64);
  // Of the original [0,1200] only [500,1200] is inside the window.
  assert.equal(await observeDuration(), 500);
  f.clock.advance(2001);
  assert.ok((await gateway.rpc('frame')).base64);
  assert.equal(await observeDuration(), 1200);
});

test('复用助手采样须重新核实包名、窗口、界面树和像素', async t => {
  for (const change of ['包名', '窗口名', '节点文字', '静态像素', '补采中途的静态像素']) await t.test(change, async t => {
    const f = await fixture(t), page = snapshot();
    pollingTablet(f, page);
    await f.operate();
    if (change === '包名') page.package = 'com.example.other';
    if (change === '窗口名') page.windowTitle = '关于平板';
    if (change === '节点文字') page.nodes[0].text = '关于平板';
    if (change === '静态像素') f.device.signature = 'new frame';
    if (change === '补采中途的静态像素') {
      f.clock.advance(1300);
      const capture = f.device.captureScreen.bind(f.device);
      f.device.captureScreen = guard => {
        if (f.clock.now() >= 2700) f.device.signature = 'new static page';
        return capture(guard);
      };
    }
    const start = f.clock.now();
    const seen = (await f.operate()).details;
    assert.equal(seen.package, page.package);
    assert.equal(seen.windowTitle, page.windowTitle);
    assert.equal(seen.nodes[0].text, page.nodes[0].text);
    assert.equal(f.clock.now() - start, change === '补采中途的静态像素' ? 1400 : 1200);
  });
});

test('动作后首对稳定帧计入同一采样窗口，结果可供下一次观察复用', async t => {
  const f = await fixture(t), { actions } = pollingTablet(f, snapshot());
  const { snapshotId } = (await f.operate()).details;
  const start = f.clock.now(), times = [];
  const capture = f.device.captureScreen.bind(f.device);
  f.device.captureScreen = guard => {
    if (actions.length) times.push(f.clock.now() - start);
    return capture(guard);
  };
  const step = await f.operate({ action: 'act', confirmed: true, snapshotId, mobileAction: { type: 'activate', ref: 'n1' } });
  assert.equal(step.details.outcome.code, 'completed');
  // The final read brackets the native tree. No separate settling pass.
  assert.deepEqual(times, [0, 200, 400, 600, 800, 1000, 1200, 1200]);
  assert.ok((await f.operate()).details.snapshotId);
  assert.equal(f.clock.now() - start, 1200);
});

test('两段不足一秒的静止采样不能拼成完整秒针证据', async t => {
  const f = await fixture(t), page = snapshot('设置', launcher);
  Object.assign(page.nodes[0], { ref: 'n51', bounds: [160, 92, 204, 122] });
  // Ticks are at 350, 1350, 2350, 3350… The old tail [600,1200] and a
  // possible top-up [2600,3200] would both miss them.
  pixelTablet(f, pixel => pixel(6, 12, Math.floor((f.clock.now() + 650) / 1000) % 2));
  f.device.screenContext = async () => ({ semanticOnly: true });
  const { actions, gateway } = pollingTablet(f, page);
  await f.operate();
  f.clock.advance(1400);
  const { snapshotId } = (await f.operate()).details;
  const tick = Math.ceil((f.clock.now() + 651) / 1000) * 1000 - 650;
  f.clock.advance(tick + 10 - f.clock.now());
  assert.equal((await gateway.rpc('frame')).code, 'FRAME_HIDDEN');
  const step = await f.operate({ action: 'act', confirmed: true, snapshotId, mobileAction: { type: 'activate', ref: 'n51' } });
  assert.equal(step.details.outcome.code, 'completed');
  assert.deepEqual(actions, [{ nodeId: dedicated, type: 'activate', ref: 'n51' }]);
});

test('获取首帧的延迟不占用 1.2 秒易变采样时长', async t => {
  const f = await fixture(t);
  pollingTablet(f, snapshot());
  const capture = f.device.captureScreen.bind(f.device);
  let first = true;
  f.device.captureScreen = guard => {
    if (first) {
      first = false;
      f.clock.advance(950);
    }
    return capture(guard);
  };
  assert.ok((await f.operate()).details.snapshotId);
  assert.equal(f.clock.now(), 2150);
});

test('观察时静止的像素在派发前变化，控件边界内外均拒绝', async t => {
  for (const type of ['activate', 'set_text', 'scroll', 'tap']) {
    for (const inside of [false, true]) await t.test(type + (inside ? ' 区域内变化' : ' 区域外变化'), async t => {
      const f = await fixture(t), page = snapshot(type === 'tap' ? '返回' : '自动保存草稿');
      const target = page.nodes[0];
      target.bounds = [48, 40, 160, 75];
      let action;
      if (type === 'activate') {
        target.role = 'switch';
        page.nodes.push({ ref: 'title', parentRef: 'n1', role: 'text', text: target.text,
          bounds: [52, 42, 80, 70], flags: { enabled: true } });
        action = { type, ref: 'title' };
      } else if (type === 'set_text') {
        Object.assign(target, { text: '', contentDescription: '标题', role: 'text_field', actions: ['set_text'] });
        target.flags.editable = true;
        action = { type, ref: 'n1', text: '标题' };
      } else if (type === 'scroll') {
        target.role = 'scroll_view';
        target.flags.scrollable = true;
        target.actions = ['scroll_forward'];
        action = { type, ref: 'n1', direction: 'forward' };
      } else action = { type, x: 55, y: 45 };
      let changed = false;
      pixelTablet(f, pixel => { if (changed) pixel(inside ? 159 : 160, 74, 0); });
      const { gateway, actions } = pollingTablet(f, page);
      const seen = await f.operate();
      if (type === 'tap') f.device.screenContext = async () => { changed = true; return {}; };
      else {
        changed = true;
        assert.ok((await gateway.rpc('frame')).base64);
      }
      const step = f.operate({ action: 'act', confirmed: true, snapshotId: seen.details.snapshotId, mobileAction: action });
      await assert.rejects(step, /快照失效.*重新 observe/);
      assert.deepEqual(actions, []);
    });
  }
});

test('点设置行标题时，行末开关翻转、静态行外变化和屏幕外触点都拒绝', async t => {
  for (const mode of ['switch', 'outside', 'offscreen']) await t.test(mode, async t => {
    const f = await fixture(t), page = snapshot('自动保存草稿');
    page.nodes[0].bounds = [0, 0, 250, 100]; // The right end is clipped at the 224px screen edge.
    page.nodes.push({ role: 'text', text: '自动保存草稿', ref: 'caption', parentRef: 'n1', bounds: [40, 40, 80, 70], flags: { enabled: true } },
      { role: 'switch', ref: 'toggle', parentRef: 'n1', bounds: [170, 40, 210, 70], flags: { enabled: true } });
    let changed = false;
    pixelTablet(f, pixel => { if (changed) pixel(190, mode === 'switch' ? 50 : 115, 0); });
    const { actions, gateway } = pollingTablet(f, page);
    const seen = await f.operate();
    changed = true;
    assert.ok((await gateway.rpc('frame')).base64);
    const action = { type: 'tap', x: mode === 'offscreen' ? 230 : 50, y: 45 };
    const step = f.operate({ action: 'act', confirmed: true, snapshotId: seen.details.snapshotId, mobileAction: action });
    await assert.rejects(step, /快照失效/);
    assert.deepEqual(actions, []);
  });
});

function projectList(type) {
  const page = snapshot('项目列表');
  const list = page.nodes[0];
  Object.assign(list, { ref: 'list', role: 'list', bounds: [5, 5, 215, 95], flags: { enabled: true, scrollable: true },
    actions: ['scroll_forward'] });
  for (const [i, name] of ['项目甲', '项目乙'].entries()) {
    const y = 10 + i * 40;
    const row = { ref: 'row' + i, parentRef: 'list', role: 'node', bounds: [10, y, 210, y + 36], flags: { enabled: true } };
    const label = { ref: 'title' + i, parentRef: row.ref, role: 'text', text: name, viewId: 'app:id/title',
      bounds: [16, y + 3, 120, y + 30], flags: { enabled: true } };
    const control = { ref: 'action' + i, parentRef: row.ref, role: 'button', text: '置顶', viewId: 'app:id/pin',
      bounds: [162, y + 3, 204, y + 30], flags: { enabled: true, clickable: true }, actions: ['activate'] };
    if (type === 'set_text') Object.assign(control, { role: 'text_field', text: '', contentDescription: '备注', viewId: 'app:id/note',
      flags: { enabled: true, editable: true }, actions: ['set_text'] });
    page.nodes.push(row, label, control);
  }
  return page;
}

test('列表复用操作前核实整棵树和原来静止的整屏像素，即使按钮引用、位置及像素都相同', async t => {
  for (const type of ['activate', 'tap', 'set_text', 'scroll']) {
    for (const change of ['pixels', 'description', 'viewId', 'outside']) await t.test(type + ' ' + change, async t => {
      const f = await fixture(t), page = projectList(type);
      const title = page.nodes.find(n => n.ref === 'title0');
      // Android may keep a row caption in the tree even though its bounds are clipped.
      if (type === 'scroll' && change === 'description') title.bounds = [16, 160, 120, 40];
      let changed = false;
      pixelTablet(f, pixel => {
        if (changed && change === 'pixels') pixel(30, 22, 0);
        if (changed && change === 'outside') pixel(30, type === 'scroll' ? 110 : 65, 0);
      });
      const { gateway, actions } = pollingTablet(f, page);
      const id = (await f.operate()).details.snapshotId;
      changed = true;
      if (change === 'description') title.contentDescription = '项目丙';
      if (change === 'viewId') title.viewId = 'app:id/project_b';
      assert.ok((await gateway.rpc('frame')).base64);
      const action = type === 'scroll' ? { type, ref: 'list', direction: 'forward' } :
        type === 'tap' ? { type, x: 175, y: 26 } :
        type === 'set_text' ? { type, ref: 'action0', text: '待处理' } : { type, ref: 'action0' };
      const act = f.operate({ action: 'act', confirmed: true, snapshotId: id, mobileAction: action });
      await assert.rejects(act, /快照失效.*重新 observe/);
      assert.deepEqual(actions, []);
    });
  }
});

test('标题与矮开关并列、项目名可点、卡片外标注项目时，旧引用均不能派发', async t => {
  for (const layout of ['矮开关', '可点项目名', '卡片外项目名']) {
    for (const type of ['activate', 'tap']) await t.test(layout + ' ' + type, async t => {
      const f = await fixture(t), page = snapshot();
      const control = page.nodes[0];
      const container = { ref: 'container', role: 'node', bounds: [8, 8, 212, 100], flags: { enabled: true } };
      Object.assign(control, { parentRef: container.ref, bounds: [16, 50, 80, 81],
        text: layout === '矮开关' ? '自动保存草稿' : '置顶' });
      const sibling = { ref: 'sibling', parentRef: container.ref, role: 'button', text: '项目甲',
        bounds: [104, 52, 195, 80], flags: { enabled: true, clickable: true } };
      if (layout === '矮开关') Object.assign(sibling, { role: 'switch', text: '', bounds: [170, 60, 195, 70] });
      if (layout === '卡片外项目名') {
        sibling.text = '详情';
        page.nodes.push({ ref: 'project', role: 'text', text: '项目甲', bounds: [16, 2, 80, 20], flags: {} });
        container.bounds = [8, 42, 212, 100];
      }
      page.nodes.unshift(container);
      page.nodes.push(sibling);
      let changed = false;
      pixelTablet(f, pixel => {
        if (changed) pixel(layout === '卡片外项目名' ? 30 : 188, layout === '卡片外项目名' ? 10 : 65, 0);
      });
      const { actions, gateway } = pollingTablet(f, page);
      const { snapshotId } = (await f.operate()).details;
      changed = true; // Only painted content changes. The accessibility tree and receiver stay identical.
      assert.ok((await gateway.rpc('frame')).base64);
      const mobileAction = type === 'activate' ? { type, ref: control.ref } : { type, x: 20, y: 58 };
      await assert.rejects(f.operate({ action: 'act', confirmed: true, snapshotId, mobileAction }), /快照失效.*重新 observe/);
      assert.deepEqual(actions, []);
    });
  }
});

test('实际接收控件靠近动画块时，重读完整树，并核对读取前后目标原像素', async t => {
  for (const change of ['仅邻块动画', '核验前目标变化', '核验期间目标变化', '树变化']) await t.test(change, async t => {
    const f = await fixture(t), page = snapshot('设置');
    const button = page.nodes[0];
    // The original label only covers a few pixels. Verify the actual clickable parent.
    button.bounds = [99, 32, 123, 62];
    page.nodes.push({ ref: 'label', parentRef: button.ref, role: 'text', text: '设置', bounds: [100, 42, 107, 51], flags: {} },
      { ref: 'status', role: 'text', text: '原页面', bounds: [20, 80, 70, 100], flags: {} });
    let flipped = false;
    pixelTablet(f, (pixel, tick) => { pixel(132, 40, tick % 250); if (flipped) pixel(120, 56, 0); });
    const { actions } = pollingTablet(f, page);
    const { snapshotId } = (await f.operate()).details;
    let windowReads = 0, captures = 0;
    const capture = f.device.captureScreen.bind(f.device);
    f.device.captureScreen = async (...args) => { captures++; return capture(...args); };
    f.device.screenContext = async () => { windowReads++; if (change === '核验期间目标变化') flipped = true; return {}; };
    if (change === '核验前目标变化') flipped = true;
    if (change === '树变化') page.nodes.at(-1).text = '另一页面';
    const step = f.operate({ action: 'act', confirmed: true, snapshotId, mobileAction: { type: 'activate', ref: 'label' } });
    if (change === '仅邻块动画') {
      assert.equal((await step).details.outcome.code, 'completed');
      assert.deepEqual(actions, [{ nodeId: dedicated, type: 'activate', ref: button.ref }]);
    } else {
      await assert.rejects(step, change === '树变化' ? /快照失效.*页面/ : /快照失效/);
      assert.deepEqual(actions, []);
      if (change !== '树变化') assert.equal(captures, change === '核验前目标变化' ? 1 : 2);
    }
    assert.ok(windowReads > 0);
  });
});

test('面板和派发只容许完全位于易变区且在目标之外的时钟文字变化', async t => {
  for (const change of ['分钟跳变', '纯时间文字与描述一起跳分', '日期与时间混排', '静态像素曾变又恢复', '部分覆盖', '目标自身', '目标范围', '目标内曾变又恢复',
    '资源标识', '项目名', '敏感文字']) await t.test(change, async t => {
    const f = await fixture(t), page = snapshot('设置', launcher);
    const target = page.nodes[0];
    target.ref = 'n51';
    target.bounds = change.startsWith('目标') ? [0, 0, 50, 50] : [160, 92, 204, 122];
    const bounds = change === '部分覆盖' ? [0, 0, 65, 30] : [0, 0, 31, 30];
    const label = change === '目标自身' ? target : { ref: 'clock', role: 'text', bounds, flags: {} };
    if (label !== target) page.nodes.push(label);
    label.className = 'android.widget.TextClock';
    label.contentDescription = change === '项目名' ? '项目甲' : '03:35';
    if (change === '纯时间文字与描述一起跳分') label.text = '上午3:35';
    if (change === '日期与时间混排') label.text = '11月27日星期五 上午3:35';
    let redraw = false;
    pixelTablet(f, pixel => {
      pixel(6, 12, Math.floor(f.clock.now() / 1000) % 2);
      if (redraw) pixel(105, 85, 0);
    });
    f.device.screenContext = async () => ({ semanticOnly: true });
    const { actions, gateway } = pollingTablet(f, page);
    const { snapshotId } = (await f.operate()).details;
    if (change === '静态像素曾变又恢复') redraw = true;
    else if (change === '资源标识') label.viewId = 'other:id/clock';
    else label.contentDescription = change === '项目名' ? '项目乙' : change === '敏感文字' ? '验证码 813572' : '03:36';
    if (change === '纯时间文字与描述一起跳分') label.text = '上午3:36';
    if (change === '日期与时间混排') label.text = '11月27日星期五 上午3:36';
    assert.equal((await gateway.rpc('frame')).code, 'FRAME_HIDDEN');
    redraw = false;
    if (change === '目标内曾变又恢复') label.contentDescription = '03:35';
    const step = f.operate({ action: 'act', confirmed: true, snapshotId, mobileAction: { type: 'activate', ref: target.ref } });
    if (change === '分钟跳变' || change === '纯时间文字与描述一起跳分') {
      assert.equal((await step).details.outcome.code, 'completed');
      assert.deepEqual(actions, [{ nodeId: dedicated, type: 'activate', ref: 'n51' }]);
    } else {
      await assert.rejects(step, /快照失效/);
      assert.deepEqual(actions, []);
    }
  });
});

test('同位置换行后旧引用不能置顶另一条记录，重新观察可操作新记录', async t => {
  const f = await fixture(t), page = projectList('activate');
  const labels = page.nodes.filter(n => n.viewId === 'app:id/title');
  pixelTablet(f, pixel => { if (labels[0].text === '项目乙') pixel(25, 23, 0); });
  const { gateway, actions } = pollingTablet(f, page);
  const id = (await f.operate()).details.snapshotId;
  [labels[0].text, labels[1].text] = [labels[1].text, labels[0].text];
  assert.ok((await gateway.rpc('frame')).base64);
  const act = snapshotId => f.operate({ action: 'act', confirmed: true, snapshotId, mobileAction: { type: 'activate', ref: 'action0' } });
  await assert.rejects(act(id), /快照失效.*重新 observe/);
  assert.deepEqual(actions, []);
  assert.equal((await act((await f.operate()).details.snapshotId)).details.outcome.code, 'completed');
});

test('布局包装和可滚动容器内外的静态内容都参与整屏核验', async t => {
  for (const layout of ['settings', 'scroll wrapper', 'nested scroll']) {
    for (const inside of [true, false]) await t.test(layout + (inside ? ' 行内' : ' 行外'), async t => {
      const f = await fixture(t), page = projectList('activate');
      const list = page.nodes[0];
      if (layout === 'settings') {
        list.role = 'node';
        list.flags.scrollable = false;
        list.actions = [];
      } else if (layout === 'scroll wrapper') {
        list.role = 'scroll_view';
        for (const row of page.nodes.filter(n => n.parentRef === 'list')) row.parentRef = 'content';
        page.nodes.splice(1, 0, { ref: 'content', parentRef: 'list', role: 'node', bounds: list.bounds, flags: {} },
          { ref: 'header', parentRef: 'content', role: 'text', text: '项目', bounds: [10, 5, 210, 10], flags: {} });
      }
      const title = page.nodes.find(n => n.ref === 'title0');
      page.nodes.splice(page.nodes.indexOf(title), 0, { ref: 'labels', role: 'node', parentRef: 'row0',
        bounds: [...title.bounds], flags: { enabled: true } });
      title.parentRef = 'labels';
      let action = { type: 'activate', ref: 'action0' };
      if (layout === 'nested scroll') {
        const inner = page.nodes.find(n => n.ref === 'action0');
        Object.assign(inner, { role: 'scroll_view', text: '项目动态', flags: { scrollable: true, enabled: true }, actions: ['scroll_forward'] });
        action = { type: 'scroll', ref: inner.ref, direction: 'forward' };
      }
      let changed = false;
      pixelTablet(f, pixel => { if (changed) pixel(32, inside ? 20 : 63, 0); });
      const { gateway, actions } = pollingTablet(f, page);
      const id = (await f.operate()).details.snapshotId;
      changed = true;
      assert.ok((await gateway.rpc('frame')).base64);
      const step = f.operate({ action: 'act', confirmed: true, snapshotId: id, mobileAction: action });
      await assert.rejects(step, /快照失效/);
      assert.deepEqual(actions, []);
    });
  }
});

test('整屏和界面树完全稳定时，列表无需推断行名或按钮归属', async t => {
  for (const kind of ['missing', 'duplicate', 'flat', 'only button', 'generic row ID and header', 'duplicate buttons']) await t.test(kind, async t => {
    const f = await fixture(t), page = projectList('activate');
    if (kind === 'flat' || kind === 'only button') {
      page.nodes = page.nodes.filter(n => ['list', 'action0'].includes(n.ref) || kind === 'flat' && n.ref === 'title0');
      for (const n of page.nodes.slice(1)) n.parentRef = 'list';
    } else if (kind === 'generic row ID and header') {
      page.nodes = page.nodes.filter(n => ['list', 'row0', 'action0'].includes(n.ref));
      page.nodes[1].viewId = 'app:id/row';
      page.nodes.push({ ref: 'header', parentRef: 'list', role: 'text', text: '全部', viewId: 'app:id/header',
        flags: { enabled: true }, bounds: [10, 5, 210, 10] });
    } else if (kind === 'duplicate buttons') {
      const button = page.nodes.find(n => n.ref === 'action0');
      page.nodes.push({ ...button, ref: 'secondPin', bounds: [124, 13, 158, 40] });
    } else {
      for (const n of page.nodes.filter(n => n.viewId === 'app:id/title')) n.text = kind === 'missing' ? '' : '同名项目';
    }
    const { actions } = pollingTablet(f, page);
    const id = (await f.operate()).details.snapshotId;
    const act = f.operate({ action: 'act', confirmed: true, snapshotId: id, mobileAction: { type: 'activate', ref: 'action0' } });
    assert.equal((await act).details.outcome.code, 'completed');
    assert.deepEqual(actions, [{ nodeId: dedicated, type: 'activate', ref: 'action0' }]);
  });
});

test('可点击的项目名、描述或资源标识换位，旧引用均失效', async t => {
  for (const field of ['text', 'contentDescription', 'viewId']) await t.test(field, async t => {
    const f = await fixture(t), page = projectList('activate');
    const labels = page.nodes.filter(n => n.viewId === 'app:id/title');
    for (const [i, label] of labels.entries()) {
      Object.assign(label, { text: '', viewId: null, role: 'button', flags: { enabled: true, clickable: true } });
      label[field] = ['项目甲', '项目乙'][i];
    }
    const { actions } = pollingTablet(f, page);
    const seen = await f.operate();
    const act = snapshotId => f.operate({ action: 'act', confirmed: true, snapshotId, mobileAction: { type: 'activate', ref: 'action0' } });
    const step = await act(seen.details.snapshotId);
    assert.equal(step.details.outcome.code, 'completed');
    [labels[0][field], labels[1][field]] = [labels[1][field], labels[0][field]];
    await assert.rejects(act(step.details.snapshot.snapshotId), /快照失效.*重新 observe/);
    assert.equal(actions.length, 1);
  });
});

test('界面树中同名按钮的描述发生变化，旧快照必须失效', async t => {
  const f = await fixture(t), page = snapshot('收藏');
  const first = page.nodes[0];
  Object.assign(first, { parentRef: 'strip', contentDescription: '收藏项目甲', bounds: [12, 12, 90, 46] });
  const strip = { ref: 'strip', role: 'node', bounds: [8, 8, 190, 50], flags: {} };
  const second = { ...first, ref: 'next', contentDescription: '收藏项目乙', bounds: [104, 12, 184, 46] };
  page.nodes = [strip, first, second];
  const { actions } = pollingTablet(f, page);
  const action = { type: 'activate', ref: first.ref };
  const act = snapshotId => f.operate({ action: 'act', confirmed: true, snapshotId, mobileAction: action });
  const step = await act((await f.operate()).details.snapshotId);
  assert.equal(step.details.outcome.code, 'completed');
  second.contentDescription = first.contentDescription;
  await assert.rejects(act(step.details.snapshot.snapshotId), /快照失效/);
  assert.deepEqual(actions, [{ nodeId: dedicated, ...action }]);
});

test('同名记录可用不同的资源标识区分，标识被交换时必须重新观察', async t => {
  for (const swapped of [false, true]) {
    const f = await fixture(t), page = projectList('activate');
    const rows = page.nodes.filter(n => n.parentRef === 'list');
    for (const title of page.nodes.filter(n => n.viewId === 'app:id/title')) title.text = '同名项目';
    [rows[0].viewId, rows[1].viewId] = ['app:id/project_a', 'app:id/project_b'];
    const { actions } = pollingTablet(f, page);
    const id = (await f.operate()).details.snapshotId;
    if (swapped) [rows[0].viewId, rows[1].viewId] = [rows[1].viewId, rows[0].viewId];
    const step = f.operate({ action: 'act', confirmed: true, snapshotId: id, mobileAction: { type: 'activate', ref: 'action0' } });
    if (swapped) {
      await assert.rejects(step, /快照失效/);
      assert.deepEqual(actions, []);
    } else assert.equal((await step).details.outcome.code, 'completed');
  }
});

test('外部节点仅有界面树，无法核实输入所需的整屏像素', async t => {
  const f = await fixture(t);
  const { actions } = pollingTablet(f, projectList('activate'));
  f.phone.selectOther(other);
  const captures = f.device.captures;
  for (const mobileAction of [{ type: 'activate', ref: 'action0' }, { type: 'tap', x: 175, y: 26 }]) {
    const { snapshotId } = (await f.operate({ action: 'observe', node: other })).details;
    await assert.rejects(f.operate({ action: 'act', node: other, confirmed: true, snapshotId, mobileAction }), /外部设备.*无法核验/);
  }
  assert.deepEqual(actions, []);
  assert.equal(f.device.captures, captures);
});

test('控件区域稳定时仍按当前整页复核表单及敏感窗口', async t => {
  for (const sensitive of [false, true]) {
    const f = await fixture(t), page = snapshot('继续');
    const field = { role: 'text_field', text: '', contentDescription: '草稿', ref: 'draft', bounds: [120, 40, 200, 80],
      flags: { enabled: true, editable: true }, actions: ['set_text'] };
    page.nodes.push(field);
    const { gateway, actions } = pollingTablet(f, page);
    pixelTablet(f, pixel => { if (field.text) pixel(121, 41, 0); });
    const seen = await f.operate();
    field.text = '刚恢复的草稿';
    if (sensitive) f.device.screenContext = async () => ({ privateSource: 'notification_window' });
    const frame = await gateway.rpc('frame');
    if (sensitive) {
      assert.equal(frame.code, 'SECURE_SCREEN_BLOCKED');
      assert.equal(frame.base64, undefined);
    } else {
      assert.ok(frame.base64);
      const activate = snapshotId => f.operate({ action: 'act', confirmed: true, snapshotId, mobileAction: { type: 'activate', ref: 'n1' } });
      await assert.rejects(activate(seen.details.snapshotId), /快照失效/);
      await assert.rejects(activate((await f.operate()).details.snapshotId), { clientCode: 'ACTION_REQUIRED' });
    }
    assert.equal(f.phone.task.owner, 'waiting_user');
    assert.deepEqual(actions, []);
  }
});

test('设置滚动惯性持续 300ms，动作结果返回稳定的树和像素供下一次 act 使用', async t => {
  for (const changed of [false, true]) await t.test(changed ? '返回后开关改变' : '连续两次操作', async t => {
    const f = await fixture(t), page = snapshot('设置');
    Object.assign(page.nodes[0], { role: 'scroll_view', actions: ['scroll_forward'] });
    page.nodes[0].flags.scrollable = true;
    const toggle = { ref: 'n2', role: 'switch', bounds: [110, 40, 200, 80], text: '滚动中',
      flags: { enabled: true, clickable: true }, actions: ['activate'] };
    page.nodes.push(toggle);
    const { actions } = pollingTablet(f, page);
    let start, flipped = false;
    pixelTablet(f, (pixel, tick) => {
      if (!actions.length) return;
      start ??= f.clock.now();
      const moving = f.clock.now() - start < 300;
      toggle.text = moving ? '滚动中' : '自动保存草稿';
      pixel(190, 60, moving ? tick % 240 : flipped ? 250 : 255);
    });
    const seen = (await f.operate()).details;
    const first = await f.operate({ action: 'act', confirmed: true, snapshotId: seen.snapshotId,
      mobileAction: { type: 'scroll', ref: 'n1', direction: 'forward' } });
    assert.equal(first.details.snapshot.nodes[1].text, '自动保存草稿');
    flipped = changed;
    const second = f.operate({ action: 'act', confirmed: true, snapshotId: first.details.snapshot.snapshotId,
      mobileAction: { type: 'activate', ref: 'n2' } });
    if (changed) await assert.rejects(second, /快照失效/);
    else assert.equal((await second).details.outcome.code, 'completed');
    assert.deepEqual(actions.map(a => a.type), changed ? ['scroll'] : ['scroll', 'activate']);
  });
});

test('动作后持续动画超时，下次 act 仍核验整棵树和原来静止的像素', async t => {
  for (const change of ['none', 'tree', 'pixels']) await t.test(change, async t => {
    const f = await fixture(t), page = snapshot('自动保存草稿');
    page.nodes[0].role = 'switch';
    page.nodes.push({ ref: 'status', role: 'text', text: '状态', bounds: [140, 100, 200, 120], flags: { enabled: true } });
    const { actions, gateway } = pollingTablet(f, page);
    const rpc = f.phone.rpc, commands = [];
    f.phone.rpc = (...args) => { commands.push(args[1].command); return rpc(...args); };
    let animate = true, tick = 0, flipped = false;
    pixelTablet(f, pixel => {
      if (actions.length && animate) tick++;
      pixel(150, 110, tick % 250);
      if (flipped) pixel(55, 45, 0);
    });
    const seen = (await f.operate()).details;
    const step = await f.operate({ action: 'act', confirmed: true, snapshotId: seen.snapshotId,
      mobileAction: { type: 'activate', ref: 'n1' } });
    animate = false;
    if (change === 'tree') page.nodes[1].text = '其他状态';
    if (change === 'pixels') flipped = true;
    // A panel refresh may replace the native ID and populate the frame cache.
    // Neither is proof that the provisional result is safe to act on.
    assert.ok((await gateway.rpc('frame')).base64);
    commands.length = 0;
    const next = f.operate({ action: 'act', confirmed: true, snapshotId: step.details.snapshot.snapshotId,
      mobileAction: { type: 'activate', ref: 'n1' } });
    if (change === 'none') assert.equal((await next).details.outcome.code, 'completed');
    else await assert.rejects(next, /快照失效/);
    if (change === 'tree') assert.deepEqual(commands, []); // The panel already observed a different tree.
    else assert.equal(commands[0], 'mobile.ui.observe');
    assert.equal(actions.length, change === 'none' ? 2 : 1);
  });
});

test('两帧稳定后若在读取结果树时又开始转场，重新采样并返回最新原生代次', async t => {
  const f = await fixture(t), page = snapshot('设置');
  const { actions } = pollingTablet(f, page);
  f.device.screenContext = async () => {
    if (actions.length === 1 && page.nodes[0].text === '设置') {
      page.nodes[0].text = '关于平板';
      f.device.signature = 'about';
    }
    return {};
  };
  const act = id => f.operate({ action: 'act', confirmed: true, snapshotId: id,
    mobileAction: { type: 'activate', ref: 'n1' } });
  const first = await act((await f.operate()).details.snapshotId);
  assert.equal(first.details.snapshot.nodes[0].text, '关于平板');
  assert.equal((await act(first.details.snapshot.snapshotId)).details.outcome.code, 'completed');
  assert.equal(actions.length, 2);
});

test('面板看到目标区域像素变化后，界面树未表达的状态必须由助手重新观察', async t => {
  for (const role of ['switch', 'checkbox', 'radio', 'button', 'text_field', 'scroll_view']) await t.test(role, async t => {
    const f = await fixture(t), page = snapshot('自动保存草稿');
    const target = page.nodes[0];
    target.role = role;
    let action = { type: 'activate', ref: target.ref };
    if (role === 'text_field') {
      Object.assign(target, { text: '', contentDescription: '草稿标题', actions: ['set_text'] });
      target.flags.editable = true;
      action = { type: 'set_text', ref: target.ref, text: '新标题' };
    } else if (role === 'scroll_view') {
      target.flags.scrollable = true;
      target.actions = ['scroll_forward'];
      action = { type: 'scroll', ref: target.ref, direction: 'forward' };
    }
    const { gateway, actions } = pollingTablet(f, page);
    const act = id => f.operate({ action: 'act', snapshotId: id, confirmed: true, mobileAction: action });
    const seen = (await f.operate()).details;
    f.device.signature = 'new control state';
    assert.equal((await gateway.rpc('frame')).base64, 'frame-data');
    // The momentary change is invisible to the tree, even if the pixels later return.
    if (role === 'checkbox') f.device.signature = 'initial';
    await assert.rejects(act(seen.snapshotId), /快照失效.*重新 observe/);
    assert.deepEqual(actions, []);
    const fresh = (await f.operate()).details;
    assert.equal((await act(fresh.snapshotId)).details.outcome.code, 'completed');
    assert.deepEqual(actions, [{ nodeId: dedicated, ...action }]);
  });
});

test('坐标点按完成原生观察及窗口核验后，派发前再次匹配原画面', async t => {
  for (const changed of [true, false]) await t.test(changed ? '核验期间变化' : '画面稳定', async t => {
    const f = await fixture(t);
    // A back button requires an extra native observe to check for existing form content.
    const { actions } = pollingTablet(f, snapshot('返回'));
    const seen = (await f.operate()).details;
    let windowsChecked = 0;
    f.device.screenContext = async () => {
      windowsChecked++;
      if (changed) f.device.signature = 'pixels changed during window check';
      return {};
    };
    const tap = { type: 'tap', x: 50, y: 50 };
    const attempt = f.operate({ action: 'act', snapshotId: seen.snapshotId, confirmed: true, mobileAction: tap });
    if (changed) {
      await assert.rejects(attempt, /快照失效.*重新 observe/);
      assert.deepEqual(actions, []);
    } else {
      assert.equal((await attempt).details.outcome.code, 'completed');
      assert.deepEqual(actions, [{ nodeId: dedicated, ...tap }]);
    }
    assert.ok(windowsChecked > 0);
  });
});

test('仅返回界面树时须匹配观察前后的像素，才能用该快照操作', async t => {
  for (const scenario of ['仅有界面树的桌面', '动作返回的快照', '动作后暂时取不到签名']) await t.test(scenario, async t => {
    const postAction = scenario !== '仅有界面树的桌面';
    const f = await fixture(t);
    const { actions } = pollingTablet(f, snapshot('设置', postAction ? 'com.android.settings' : launcher));
    let waiting;
    if (postAction) waiting = { action: 'act', snapshotId: (await f.operate()).details.snapshotId,
      mobileAction: { type: 'wait', ms: 0 } };
    const sign = f.device.frameSignature.bind(f.device);
    f.device.screenContext = async () => {
      if (postAction && !actions.length) return {};
      if (scenario === '动作后暂时取不到签名')
        f.device.frameSignature = async () => { throw new Error('取图中断'); };
      else f.device.signature = 'different while observing';
      return { semanticOnly: !postAction };
    };
    const result = await f.operate(waiting);
    const seen = result.details.snapshot ?? result.details;
    if (postAction) assert.equal(result.details.outcome.code, 'completed');
    assert.ok(result.content.every(c => c.type !== 'image'));
    f.device.signature = 'initial';
    f.device.frameSignature = sign;
    f.device.screenContext = async () => ({ semanticOnly: !postAction });
    await assert.rejects(f.operate({ action: 'act', snapshotId: seen.snapshotId, confirmed: true,
      mobileAction: { type: 'activate', ref: 'n1' } }), /快照失效.*重新 observe/);
    assert.deepEqual(actions.map(a => a.type), postAction ? ['wait'] : []);
  });
});

test('取帧发现控件或安全上下文已变化，原快照不能派发动作', async t => {
  for (const change of ['text', 'bounds', 'ref', 'dialog', 'semanticOnly']) {
    const f = await fixture(t), page = snapshot('关于平板');
    const source = {};
    f.device.screenContext = async () => source;
    const { gateway, actions } = pollingTablet(f, page);
    const seen = (await f.operate()).details;
    if (change === 'text') page.nodes[0].text = '语言';
    else if (change === 'bounds') page.nodes[0].bounds = [101,0,201,100];
    else if (change === 'ref') page.nodes[0].ref = 'n2';
    else source[change === 'dialog' ? 'dialogWindow' : change] = true;
    // Dialogs and layering must also invalidate refs on the cached-pixel path.
    if (change !== 'dialog' && change !== 'semanticOnly') f.device.signature = 'changed';
    await gateway.rpc('frame');
    await assert.rejects(f.operate({ action: 'act', snapshotId: seen.snapshotId, confirmed: true,
      mobileAction: { type: 'activate', ref: 'n1' } }), /快照失效/);
    assert.deepEqual(actions, []);
  }
});

test('帧在采集中变化时隐藏图片并要求重新观察；最后一帧后再换页也拦住引用', async t => {
  const f = await fixture(t), page = snapshot('设置');
  const { gateway, actions } = pollingTablet(f, page);
  const seen = (await f.operate()).details;
  // Start without a cached frame, so only the second sample of the panel read sees the change.
  const waiting = await f.operate({ action: 'act', confirmed: true, snapshotId: seen.snapshotId, mobileAction: { type: 'wait', ms: 0 } });
  const capture = f.device.captureScreen.bind(f.device);
  let samples = 0;
  f.device.captureScreen = guard => { if (++samples === 2) f.device.signature = 'still redrawing'; return capture(guard); };
  assert.equal((await gateway.rpc('frame')).code, 'FRAME_HIDDEN');
  const activate = snapshotId => f.operate({ action: 'act', snapshotId, confirmed: true, mobileAction: { type: 'activate', ref: 'n1' } });
  f.device.signature = 'initial';
  await assert.rejects(activate(waiting.details.snapshot.snapshotId), /快照失效/);
  f.device.captureScreen = capture;
  const fresh = (await f.operate()).details;
  const step = await activate(fresh.snapshotId);
  assert.equal(step.details.outcome.code, 'completed');
  assert.equal((await gateway.rpc('frame')).base64, 'frame-data');
  page.nodes[0].text = '其他设置项';
  f.device.signature = 'different page';
  await assert.rejects(activate(step.details.snapshot.snapshotId), /快照失效/);
  assert.deepEqual(actions.map(a => a.type), ['wait', 'activate']);
});

test('新一代引用不能替旧像素授权坐标点按；画面没变时动作后的快照仍可点按', async t => {
  for (const changed of [false, true]) {
    const f = await fixture(t);
    const { gateway, actions } = pollingTablet(f, snapshot());
    const first = (await f.operate()).details;
    const step = await f.operate({ action: 'act', confirmed: true, snapshotId: first.snapshotId,
      mobileAction: { type: 'activate', ref: 'n1' } });
    if (changed) f.device.signature = 'unrelated pixels';
    assert.equal((await gateway.rpc('frame')).base64, 'frame-data');
    const tap = f.operate({ action: 'act', confirmed: true, snapshotId: step.details.snapshot.snapshotId,
      mobileAction: { type: 'tap', x: 50, y: 50 } });
    if (changed) {
      await assert.rejects(tap, /快照失效/);
      assert.equal(actions.length, 1);
    } else assert.equal((await tap).details.outcome.code, 'completed');
  }
});

test('在途刷新结束后助手优先，等待及派发期间新来的轮询收到跳帧说明', { timeout: 3000 }, async t => {
  const f = await fixture(t), { gateway } = pollingTablet(f, snapshot());
  const seen = (await f.operate()).details;
  const reading = Promise.withResolvers(), releaseRead = Promise.withResolvers();
  const acting = Promise.withResolvers(), releaseAct = Promise.withResolvers();
  const signature = f.device.frameSignature.bind(f.device), rpc = f.phone.rpc;
  f.device.frameSignature = async guard => {
    reading.resolve(); await releaseRead.promise; return signature(guard);
  };
  f.phone.rpc = async (method, params) => {
    if (params.command === 'mobile.ui.act') { acting.resolve(); await releaseAct.promise; }
    return rpc(method, params);
  };
  const read = gateway.rpc('frame');
  await reading.promise;
  const step = f.operate({ action: 'act', confirmed: true, snapshotId: seen.snapshotId, mobileAction: { type: 'activate', ref: 'n1' } });
  async function expectBusy() {
    const res = await gateway.rpc('frame');
    assert.equal(res.code, 'TASK_BUSY');
    assert.match(res.error, /助手正在操作.*跳过本次刷新/);
  }
  try {
    await expectBusy();
    releaseRead.resolve();
    assert.equal((await read).base64, 'frame-data');
    await acting.promise;
    await expectBusy();
  } finally { releaseRead.resolve(); releaseAct.resolve(); }
  assert.equal((await step).details.outcome.code, 'completed');
});

test('面板原生观察丢失回执后再核验同一控件，跨节点轮询不会替换其他设备的引用或完成截图', async t => {
  const f = await fixture(t), page = snapshot();
  const { gateway, actions } = pollingTablet(f, page);
  const rpc = f.phone.rpc;
  const first = (await f.operate()).details;
  // The post-action observation has a native generation but no cached panel frame.
  const seen = (await f.operate({ action: 'act', confirmed: true, snapshotId: first.snapshotId,
    mobileAction: { type: 'wait', ms: 0 } })).details.snapshot;
  const lost = gatewayFixture(f, async (...args) => { await rpc(...args); throw Error('连接中断'); });
  assert.ok((await lost.rpc('frame')).error);
  const activate = (node, snapshotId) => f.operate({ action: 'act', node, snapshotId, confirmed: true, mobileAction: { type: 'activate', ref: 'n1' } });
  assert.equal((await activate(dedicated, seen.snapshotId)).details.outcome.code, 'completed');
  f.phone.selectOther(other);
  const external = (await f.operate({ action: 'observe', node: other })).details;
  assert.equal((await gateway.rpc('frame')).base64, 'frame-data');
  f.phone.selectOther(other);
  await assert.rejects(activate(other, external.snapshotId), /外部设备.*无法核验/);
  assert.deepEqual(actions.map(a => [a.nodeId, a.type]), [[dedicated, 'wait'], [dedicated, 'activate']]);
  await f.operate({ action: 'observe', node: other });
  assert.equal((await gateway.rpc('frame')).base64, 'frame-data');
  f.task({ action: 'progress', completed: 2, current: '已核实' });
  const done = await f.task({ action: 'finish', summary: '已核实' });
  assert.equal(done.phase, 'completed');
  assert.equal(done.finalFrame, undefined);
});

test('收尾复核丢失节点回执时，原任务仍能用模型快照核验后继续', async t => {
  const f = await fixture(t), page = snapshot('设置', launcher);
  f.device.screenContext = async () => ({ semanticOnly: true });
  const { actions } = pollingTablet(f, page);
  const seen = (await f.operate()).details;
  f.task({ action: 'progress', completed: 2, current: '已核实' });
  const rpc = f.phone.rpc;
  f.phone.rpc = async (...args) => { await rpc(...args); throw Error('回执中断'); };
  await assert.rejects(f.task({ action: 'finish', summary: '已核实' }), /回执中断/);
  assert.equal(f.phone.task.phase, 'running');
  f.phone.rpc = rpc;
  const step = await f.operate({ action: 'act', confirmed: true, snapshotId: seen.snapshotId,
    mobileAction: { type: 'activate', ref: 'n1' } });
  assert.equal(step.details.outcome.code, 'completed');
  assert.equal(actions.length, 1);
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
  assert.deepEqual([image.width,image.height,image.format],[4,8,'png']);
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
    assertNoScreenCode(f, [result, g.pushes, f.phone.status()], /132465|frame-data/);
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
  const caller = { ...ctx, runId: '12340000-0000-4000-8000-000000000001' };
  const f = await fixture(t, undefined, caller), calls = [];
  let current = snapshot();
  f.phone.rpc = async (method, request) => {
    calls.push(request);
    assert.equal(method, 'node.invoke');
    assert.equal(request.nodeId, dedicated);
    return { ok: true, payload: { payload: request.command === 'mobile.ui.observe' ? current : { code: 'completed' } } };
  };
  const tool = tabletTool(caller, b => handleLocal(f.phone, b, () => {}));
  assert.equal((await tool.execute('observe', { action: 'observe' })).content[1].type, 'image');
  const snapshotId = current.snapshotId;
  current = snapshot('Your PIN is 1234');
  await assert.rejects(tool.execute('act', { action: 'act', snapshotId, confirmed: true,
    mobileAction: { type: 'activate', ref: 'n1' } }), /独占/);
  assert.deepEqual(calls.map(p => p.command), ['mobile.ui.observe', 'mobile.ui.observe']);
  assertNoScreenCode(f, [f.phone.status(), f.events], /1234|frame-data/);
  await assert.rejects(tool.execute('paused', { action: 'observe' }), /暂停/);
  assert.equal(f.phone.frame, undefined);
  assert.equal(f.phone.busy, undefined);
  assert.equal(calls.length, 2);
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
    ['IP 地址','192.0.2.15'],['MAC 地址','00:00:5e:00:53:42'],['序列号','AB12cd'],['IMEI','000000000000000']]);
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
  assert.doesNotMatch(JSON.stringify(result), /AB12cd|frame-data|192\.0\.2\.15|00:00:5e:00:53:42|000000000000000/);
  assert.match((await panel.rpc('frame')).error, /隐藏.*设备标识/);
  assert.equal(f.phone.task.owner, 'agent');
  assert.deepEqual(sent, [actions[0], actions[1], { type:'activate', ref:'row-关于平板电脑' }]);
  assert.ok(transitionRead);
  assert.ok(!f.events.some(e => e.kind === 'action_required'));
});

async function readStaleRecord(dir) {
  const files = (await readdir(dir)).filter(file => file.includes('-act-stale-snapshot-'));
  assert.equal(files.length, 1);
  const path = join(dir, files[0]);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  const record = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(record.kind, 'act-stale-snapshot');
  return record;
}

test('失效调试文件准确区分派发像素与面板首个失效帧，只记分块坐标', async t => {
  const root = await mkdtemp(join(import.meta.dirname, '.debug-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const mode of ['beforeTree', 'atDispatch', 'panel', 'cached']) await t.test(mode, async t => {
    const dir = join(root, mode), f = await fixture(t, undefined, ctx, dir);
    const page = snapshot();
    page.nodes[0].bounds = [145, 65, 195, 95];
    let changed = false;
    pixelTablet(f, pixel => {
      pixel(4, 4, Math.floor(f.clock.now() / 1000));
      if (changed) pixel(143, 106, 0);
    });
    const { gateway, actions } = pollingTablet(f, page);
    if (mode === 'cached') await f.operate();
    const { snapshotId } = (await f.operate()).details;
    if (mode === 'atDispatch') f.device.screenContext = async () => { changed = true; return {}; };
    else changed = true;
    if (mode === 'panel') {
      assert.ok((await gateway.rpc('frame')).base64);
      changed = false;
    }
    await assert.rejects(f.operate({ action: 'act', confirmed: true, snapshotId,
      mobileAction: { type: 'activate', ref: 'n1' } }), /快照失效/);
    assert.deepEqual(actions, []);
    const record = await readStaleRecord(dir), pixels = record.pixels;
    assert.equal(record.check, mode === 'atDispatch' ? 'operate.atDispatchPixels' : 'operate.beforeTreePixels');
    assert.equal(record.current.snapshotId, snapshotId);
    assert.ok(record.observationToCheckMs >= 0);
    assert.equal(pixels.blockSize, 32);
    assert.equal(pixels.movingCount, 1);
    assert.deepEqual(pixels.movingBlocks, [[0,0]]);
    const cached = mode === 'cached';
    assert.deepEqual(pixels.sampling, { frameCount: cached ? 1 : 7, spanMs: cached ? 0 : 1200,
      reusedMs: cached ? 1200 : 0, evidenceFrameCount: 7, evidenceSpanMs: 1200, evidenceMs: 1200 });
    assert.deepEqual(pixels.outsideChangedBlocks, mode === 'panel' ? [] : [[128,96]]);
    assert.equal(pixels.outsideChangedCount, pixels.outsideChangedBlocks.length);
    assert.equal(pixels.firstInvalidation.check, mode === 'panel' ? 'watch.beforeTree' :
      mode === 'atDispatch' ? 'operate.atDispatch' : 'operate.beforeTree');
    assert.deepEqual(pixels.firstInvalidation.outsideChangedBlocks, [[128,96]]);
    assert.equal(pixels.firstInvalidation.outsideChangedCount, 1);
    assert.doesNotMatch(JSON.stringify(pixels), /signature|hash|base64|rgba|frame-data|data:image/i);
    assert.doesNotMatch(JSON.stringify([f.events, f.phone.status()]), /firstInvalidation|treeDifferences|debugFile/);
  });
});

test('失效调试文件保留界面树差异和清除快照处的代次', async t => {
  const root = await mkdtemp(join(import.meta.dirname, '.debug-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const mode of ['act', 'panel', 'wrongId', 'native', 'returned']) await t.test(mode, async t => {
    const dir = join(root, mode), f = await fixture(t, undefined, ctx, dir), page = snapshot('设置', launcher);
    f.device.screenContext = async () => ({ semanticOnly: true });
    const { gateway, actions } = pollingTablet(f, page);
    const { snapshotId } = (await f.operate()).details;
    assert.equal((await gateway.rpc('frame')).code, 'FRAME_HIDDEN');
    const nativeBeforeRefresh = f.phone.observation.nativeSnapshotId;
    assert.notEqual(nativeBeforeRefresh, snapshotId);
    let dispatched;
    if (mode === 'native') {
      const rpc = f.phone.rpc;
      f.phone.rpc = async (method, params) => {
        if (params.command !== 'mobile.ui.act') return rpc(method, params);
        dispatched = params.params.snapshotId;
        return { ok: true, payload: { payload: { code: 'target_stale' } } };
      };
    }
    if (mode === 'act' || mode === 'panel') {
      page.nodes[0].text = '专供开发排查的设置项';
      page.nodes[0].flags.selected = true;
    }
    if (mode === 'returned') {
      f.phone.take('local');
      f.phone.release('local', undefined, true);
    }
    if (mode === 'panel') assert.equal((await gateway.rpc('frame')).code, 'FRAME_HIDDEN');
    const id = mode === 'wrongId' ? 'old-snapshot' : snapshotId;
    const attempt = f.operate({ action: 'act', confirmed: true, snapshotId: id,
      mobileAction: mode === 'wrongId' ? { type: 'set_text', ref: 'n1', text: '不能写入诊断的输入' } : { type: 'activate', ref: 'n1' } });
    if (mode === 'native') {
      const result = await attempt;
      assert.equal(result.details.outcome.code, 'target_stale');
      assert.equal(result.details.requiresReobserve, true);
    } else await assert.rejects(attempt, mode === 'returned' ? /交还后请先/ : /快照失效/);
    const record = await readStaleRecord(dir);
    assert.doesNotMatch(JSON.stringify(record), /不能写入诊断的输入/);
    assert.deepEqual(record.expected, { runId: ctx.runId, node: dedicated, snapshotId: id, nativeSnapshotId: null });
    const diff = [{ ref: 'n1', field: 'text', oldValue: '设置', newValue: '专供开发排查的设置项' },
      { ref: 'n1', field: 'flags.selected', oldValue: null, newValue: true }];
    if (mode === 'panel') {
      assert.equal(record.check, 'prepareMobile.missingObservation');
      assert.deepEqual(record.current, { runId: null, node: null, snapshotId: null, nativeSnapshotId: null });
      assert.equal(record.lastObservationClear.site, 'watch.refreshObservation.changedClocks');
      assert.equal(record.lastObservationClear.nativeBeforeRefresh, nativeBeforeRefresh);
      assert.equal(record.lastObservationClear.snapshotId, snapshotId);
      assert.equal(record.lastObservationClear.comparison.check, 'changedClocks.covers');
      assert.deepEqual(record.lastObservationClear.treeDifferences, diff);
    } else if (mode === 'returned') {
      assert.equal(record.check, 'prepareMobile.needsFreshFrame');
      assert.equal(record.current.snapshotId, null);
      assert.equal(record.lastObservationClear.site, 'resetAccess.take');
      assert.equal(record.lastObservationClear.nativeSnapshotId, nativeBeforeRefresh);
    } else {
      assert.deepEqual(record.current, { runId: ctx.runId, node: dedicated, snapshotId, nativeSnapshotId: nativeBeforeRefresh });
      if (mode === 'act') {
        assert.equal(record.check, 'operate.sameActionPage');
        assert.equal(record.comparison.check, 'changedClocks.covers');
        assert.deepEqual(record.treeDifferences, diff);
      } else if (mode === 'native') {
        assert.equal(record.check, 'mobile.ui.act.target_stale');
        assert.ok(dispatched && dispatched !== nativeBeforeRefresh);
        assert.equal(record.dispatchedNativeSnapshotId, dispatched);
      } else assert.equal(record.check, 'prepareMobile.snapshotId');
    }
    assert.deepEqual(actions, []);
    assert.doesNotMatch(JSON.stringify([f.events, f.phone.status()]), /专供开发排查|act-stale-snapshot/);
  });
});

test('失效诊断关闭或目录不可写时仍返回原错误，成功动作不写拒绝文件', async t => {
  const root = await mkdtemp(join(import.meta.dirname, '.debug-')), occupied = join(root, 'occupied');
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(occupied, 'untouched');
  for (const dir of [undefined, occupied, join(root, 'debug')]) {
    const f = await fixture(t, undefined, ctx, dir);
    pollingTablet(f, snapshot());
    const { snapshotId } = (await f.operate()).details;
    const act = id => f.operate({ action: 'act', confirmed: true, snapshotId: id,
      mobileAction: { type: 'activate', ref: 'n1' } });
    const step = await act(snapshotId);
    assert.equal(step.details.outcome.code, 'completed');
    assert.deepEqual(await readdir(root), ['occupied']);
    await assert.rejects(act('old'), { message: '快照失效，请重新 observe', clientCode: 'INVALID_REQUEST' });
    if (!dir) assert.equal(f.phone.debugLastClear, undefined);
  }
  assert.equal(await readFile(occupied, 'utf8'), 'untouched');
  await readStaleRecord(join(root, 'debug'));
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
      return { ok:true,payload:{ payload:p.command === 'mobile.ui.observe' ? (path === 'act' && calls.length === 1 ? first : raw) : { code:'completed' } } };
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
      assert.deepEqual(calls,['mobile.ui.observe','mobile.ui.act','mobile.ui.observe']);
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
      for (const n of s.nodes) n.parentRef = 'root';
      s.nodes.unshift({ ref: 'root', role: 'node', bounds: [0,0,400,800], flags: {} });
      const sent = [];
      f.phone.rpc = async (_m,p) => {
        if (p.command === 'mobile.ui.act') sent.push(p.params.action);
        return { ok:true,payload:{ payload:p.command === 'mobile.ui.observe' ? s : { code:'completed' } } };
      };
      const seen = await f.operate();
      const step = f.operate({ action:'act',snapshotId:seen.details.snapshotId,confirmed:true,mobileAction:action });
      if (chat && action.type === 'tap') {
        await assert.rejects(step, /元素引用/);
        assert.equal(f.phone.task.owner, 'agent');
        assert.deepEqual(sent, []);
      } else if (chat) {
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

test('笔记行旁 24dp 删除图标左侧 30dp 或更远的坐标均拒绝，同页安全引用可用', async t => {
  const f = await fixture(t), s = snapshot('旅行笔记', 'example.notes');
  Object.assign(s.nodes[0], { parentRef: 'root', bounds: [0,20,420,120] });
  s.nodes.push({ ref: 'title', parentRef: 'n1', role: 'text', text: '旅行笔记', bounds: s.nodes[0].bounds, flags: {} },
    { ...s.nodes[0], ref: 'menu', parentRef: 'root', text: null, bounds: [300,30,372,102] },
    { ref: 'icon', parentRef: 'menu', viewId: 'example.notes:id/ic_delete', role: 'image', flags: {}, bounds: [300,30,372,102] });
  s.nodes.unshift({ ref: 'root', role: 'node', bounds: [0,0,420,600], flags: {} },
    { ref: 'heading', parentRef: 'root', role: 'text', text: '笔记', bounds: [0,0,420,20], flags: {} });
  s.nodes.push({ ref: 'body', parentRef: 'root', role: 'text', text: '笔记正文', bounds: [0,120,420,600], flags: {} });
  const base = wmWindow('afa', 'example.notes/.List', 'example.notes', 'ty=BASE_APPLICATION') + '\n  mFrame=[0,0][420,600]';
  useWindows(f, () => [base]);
  const { actions } = pollingTablet(f, s);
  const observation = await f.operate(), seen = observation.details;
  assert.ok(observation.content.some(c => c.type === 'image'));
  const step = (id, mobileAction) => f.operate({ action: 'act', confirmed: true, snapshotId: id, mobileAction });
  // At 3px/dp the touch delegate can reach 120px left of the 72px icon.
  const near = { type: 'tap', x: 210, y: 54 };
  const useRef = err => /这一页有删除类按钮.*元素引用.*activate ref/.test(err.message) && err.clientCode !== 'ACTION_REQUIRED';
  await assert.rejects(step(seen.snapshotId, near), useRef);
  assert.deepEqual(actions, []);
  assert.equal(f.phone.task.owner, 'agent');
  await step(seen.snapshotId, { type: 'activate', ref: 'n1' });
  const next = (await f.operate()).details;
  await assert.rejects(step(next.snapshotId, { type: 'tap', x: 8, y: 54 }), useRef);
  await assert.rejects(step(next.snapshotId, near), useRef);
  await assert.rejects(step(next.snapshotId, { type: 'activate', ref: 'menu' }), { clientCode: 'ACTION_REQUIRED' });
  assert.equal(f.phone.task.owner, 'waiting_user');
  assert.deepEqual(actions, [{ nodeId: dedicated, type: 'activate', ref: 'n1' }]);
});

test('点击含删除控件的笔记行须改用引用，远离图标也不派发坐标', async t => {
  const f = await fixture(t), page = snapshot('旅行笔记', 'example.notes');
  Object.assign(page.nodes[0], { bounds: [0,0,600,144] });
  page.nodes.push({ ref: 'tools', parentRef: 'n1', role: 'node', bounds: [456,0,600,144], flags: {} },
    { ...page.nodes[0], ref: 'menu', parentRef: 'tools', text: null, bounds: [456,0,600,144] },
    { ref: 'icon', parentRef: 'menu', role: 'image', viewId: 'example.notes:id/ic_delete', bounds: [500,40,550,90], flags: {} },
    { ...page.nodes[0], ref: 'details', parentRef: 'n1', text: '详情', bounds: [100,0,220,144] });
  const { actions } = pollingTablet(f, page);
  const seen = (await f.operate()).details;
  const step = mobileAction => f.operate({ action: 'act', confirmed: true, snapshotId: seen.snapshotId, mobileAction });
  await assert.rejects(step({ type: 'tap', x: 12, y: 72 }), /请改用元素引用（activate ref）/);
  await assert.rejects(step({ type: 'tap', x: 130, y: 72 }), /请改用元素引用（activate ref）/);
  assert.equal(f.phone.task.owner, 'agent');
  assert.deepEqual(actions, []);
  await step({ type: 'activate', ref: 'n1' });
  assert.deepEqual(actions, [{ nodeId: dedicated, type: 'activate', ref: 'n1' }]);
});

test('无文字删除图标拒绝坐标点按，按引用激活时转人工', async t => {
  for (const action of [{ type:'activate',ref:'n1' },{ type:'tap',x:5,y:5 }]) {
    const f = await fixture(t), s = snapshot(null,'example.notes');
    s.nodes[0].viewId = 'example.notes:id/delete';
    s.nodes.push({ ref:'title', role:'text', text:'笔记详情', flags:{}, bounds:[0,120,200,160] });
    await f.observe(s);
    f.phone.rpc = assert.fail;
    const step = f.operate({ action:'act',snapshotId:s.snapshotId,confirmed:true,mobileAction:action });
    if (action.type === 'tap') {
      await assert.rejects(step, /这一页有删除类按钮.*activate ref/);
      assert.equal(f.phone.task.owner, 'agent');
      continue;
    }
    await assert.rejects(step, /自己按画面提示完成/);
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
  wmWindow('466f1a9', settings + '/' + settings + '.Settings', settings, 'ty=BASE_APPLICATION') + '\n  mObscured=true',
  wmWindow('2ccd525', launcher + '/' + launcher + '.NexusLauncherActivity', launcher, 'ty=BASE_APPLICATION') + '\n  mObscured=true',
  wmWindow('4887410', 'top.edsionc.vivic.debug/ai.openclaw.app.MainActivity', 'top.edsionc.vivic.debug', 'ty=BASE_APPLICATION') + '\n  isOnScreen=false',
  wmWindow('5b7785b', 'com.android.systemui.wallpapers.ImageWallpaper', sysui, 'ty=WALLPAPER'),
];
const focusedSettings = '  mFocusedApp=ActivityRecord{0a1 u0 com.android.settings/.Settings t8}\n' +
  '  mCurrentFocus=Window{55709a2 u0 com.android.settings/com.android.settings.Settings$NetworkDashboardActivity}';

test('设置页 n12 分钟跳变诊断，系统栏按可见窗口的像素边界核验', async t => {
  const d = JSON.parse(await readFile(join(import.meta.dirname, 'fixtures/real-desktop/diag',
    '2026-11-26T22-18-04.556Z-act-stale-snapshot-bbce0055-5573-4b5a-b338-19599acc3c7b.json'), 'utf8'));
  assert.deepEqual(d.action, { type: 'scroll', ref: 'n12' });
  assert.equal(d.pixels.movingCount, 0);
  assert.deepEqual(d.pixels.outsideChangedBlocks, [[64, 0], [64, 32]]);
  const [width, height] = d.pixels.observedSize;
  const header = Buffer.alloc(16);
  header.writeUInt32LE(width); header.writeUInt32LE(height, 4); header.writeUInt32LE(1, 8);
  const raw = Buffer.concat([header, Buffer.alloc(width * height * 4, 255)]);
  const original = new ScreenSample(raw, true);
  const changed = (...points) => {
    const next = Buffer.from(raw);
    for (const [x,y] of points) next[16 + 4 * (y * width + x)] = 0;
    return new ScreenSample(next, true);
  };
  // The diagnostic identifies tiles, not exact changed pixels or a WMS frame.
  // Place both changes inside a supplied 47px status bar, not on a tile edge.
  const minute = changed(...d.pixels.outsideChangedBlocks.map(([x,y]) => [x + 4, y + 6]));
  const outside = changed([68, 47]), nav = changed([width - 10, 120]);
  for (const [kind, frame, allowed] of [
    ['scroll', minute, true], ['activate', minute, true], ['栏内时钟文字跳分', minute, true], ['侧面导航栏', nav, true],
    ['同块首行应用像素', outside, false], ['栏内目标曾变化后恢复', minute, false],
    ['隐藏状态栏', minute, false], ['其他显示器', minute, false], ['仿冒栏名', minute, false],
    ['状态栏移动', minute, false], ['导航栏内目标', nav, false],
  ]) await t.test(kind, async t => {
    const f = await fixture(t);
    const page = snapshot();
    const target = page.nodes[0];
    target.ref = d.action.ref;
    target.bounds = kind === '栏内目标曾变化后恢复' ? [60, 7, 100, 41] :
      kind === '导航栏内目标' ? [width - 20, 100, width, 180] : d.receiverBounds;
    if (kind === 'scroll') Object.assign(target, { role: 'scroll_view', actions: ['scroll_forward'], flags: { enabled: true, scrollable: true } });
    if (kind === '栏内时钟文字跳分') page.nodes.push({ ref: 'clock', role: 'text', viewId: 'com.android.systemui:id/clock', text: '03:35', flags: {}, bounds: [60,5,100,43] });
    const { actions, gateway } = pollingTablet(f, page);
    let bottom = 47;
    useWindows(f, () => [
      wmWindow('af1', 'StatusBar', kind === '仿冒栏名' ? launcher : sysui, 'ty=STATUS_BAR') +
        '\n  mDisplayId=' + (kind === '其他显示器' ? 1 : 0) + '\n  Frames: parent=[0,0][2560,1600] frame=[0,0][2560,' + bottom + ']' +
        (kind === '隐藏状态栏' ? '\n  mHasSurface=false' : ''),
      wmWindow('af2', 'NavigationBar0', sysui, 'ty=2019') + '\n  mDisplayId=0\n  mFrame=[2535,0][2560,1600]',
      settingsWindow,
    ]);
    let sample = original;
    f.device.captureScreen = async guard => { guard(); return sample; };
    const { snapshotId } = (await f.operate()).details;
    sample = frame;
    if (kind === '状态栏移动') bottom = 30;
    if (kind === '栏内时钟文字跳分') page.nodes.at(-1).text = '03:36';
    if (kind !== '状态栏移动') await gateway.rpc('frame');
    if (kind === '栏内目标曾变化后恢复') sample = original;
    const step = f.operate({ action: 'act', confirmed: true, snapshotId, mobileAction: kind === 'scroll' ?
      { ...d.action, direction: 'forward' } : { type: 'activate', ref: target.ref } });
    if (allowed) assert.equal((await step).details.outcome.code, 'completed');
    else await assert.rejects(step, /快照失效/);
    assert.equal(actions.length, allowed ? 1 : 0);
  });
});

test('全屏被动滚动面板按所属应用核验系统栏像素', async t => {
  const scanner = 'example.scanner';
  // The last bar pixel and the first app pixel share the same 32px tile.
  for (const [name, app, y, allowed] of [
    ['扫描件队列仅在透明状态栏下换页眉时拒绝激活旧记录', scanner, 47, false],
    ['扫描件队列在状态栏外首行变化时拒绝派发', scanner, 48, false],
    ['扫描件队列在透明导航栏下变化时拒绝派发', scanner, 132, false],
    ['最近任务 overview_panel 遇到状态栏跳分仍能激活任务卡', launcher, 47, true],
    ['最近任务 overview_panel 在状态栏外首行变化时拒绝派发', launcher, 48, false],
    ['SystemUI 被动面板遇到状态栏跳分仍能激活栏外按钮', sysui, 47, true],
  ]) await t.test(name, async t => {
    const f = await fixture(t), page = snapshot('打开', app);
    const button = page.nodes[0];
    button.bounds = [140,80,210,120];
    button.parentRef = 'panel';
    const fullScreen = [0,0,224,140];
    page.nodes.unshift({ ref:'panel', role:'scroll_view', bounds:fullScreen, viewId:app + ':id/overview_panel',
      flags:{ enabled:true, scrollable:true, clickable:false }, actions:['scroll_backward'] });
    if (app === launcher) page.nodes.push({ ref:'scrim', role:'node', bounds:fullScreen,
      viewId:app + ':id/scrim_view', flags:{}, actions:[] });
    useWindows(f, () => [wmWindow('af1', 'StatusBar', sysui, 'ty=STATUS_BAR') +
      '\n  mDisplayId=0\n  mFrame=[0,0][224,48]',
      wmWindow('af2', 'NavigationBar0', sysui, 'ty=NAVIGATION_BAR') + '\n  mDisplayId=0\n  mFrame=[0,128][224,140]',
      wmWindow('af3', app + '/.Main', app, 'ty=BASE_APPLICATION')]);
    // Only the rendered pixels change after observe. The tree and action target stay identical.
    let changed = false;
    pixelTablet(f, pixel => { if (changed) pixel(68, y, 0); });
    const { actions } = pollingTablet(f, page);
    const { snapshotId } = (await f.operate()).details;
    changed = true;
    const mobileAction = { type:'activate', ref:button.ref };
    const act = f.operate({ action:'act', snapshotId, confirmed:true, mobileAction });
    if (allowed) {
      assert.equal((await act).details.outcome.code, 'completed');
      assert.deepEqual(actions, [{ nodeId:dedicated, ...mobileAction }]);
    } else {
      await assert.rejects(act, /快照失效/);
      assert.deepEqual(actions, []);
    }
  });
});

test('带 SECURE 的可见系统栏不能成为画面豁免', async t => {
  const f = await fixture(t);
  pollingTablet(f, snapshot());
  useWindows(f, () => [wmWindow('af1', 'StatusBar', sysui, 'ty=STATUS_BAR fl=SECURE') +
    '\n  mDisplayId=0\n  mFrame=[0,0][2560,47]', settingsWindow]);
  await assert.rejects(f.operate(), { clientCode: 'SECURE_SCREEN_BLOCKED' });
});

test('phone-e2e-16：十三个窗口中设置在前台，动作后读到任务栏会自动重读设置；模型和面板均可看屏', async t => {
  const f = await fixture(t);
  const home = snapshot('设置', launcher, 'home');
  await f.observe(home);
  const bar = snapshot('任务栏旧引用', launcher, 'taskbar');
  const network = textSnapshot('网络和互联网', settings, 'network');
  const calls = [];
  const rpc = async (_, p) => {
    calls.push(p.command);
    if (p.command === 'mobile.ui.act') useWindows(f, () => e2e16Windows, undefined, () => focusedSettings);
    return { ok: true, payload: { payload: p.command === 'mobile.ui.act' ? { code: 'completed' } :
      calls.length === 1 ? home : calls.length === 3 ? bar : network } };
  };
  f.phone.rpc = rpc;
  const opened = await f.operate({ action:'act', snapshotId:'home', confirmed:true, mobileAction:{ type:'activate', ref:'n1' } });
  assert.deepEqual(calls, ['mobile.ui.observe', 'mobile.ui.act', 'mobile.ui.observe', 'mobile.ui.observe']);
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
    const viewed = await f.observe(textSnapshot('网络和互联网', settings));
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
    const network = textSnapshot('网络和互联网', settings);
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

test('教学浮层有删除按钮时，空白坐标也不能转换成返回动作', async t => {
  const f = await fixture(t), page = textSnapshot(guideText, launcher);
  page.nodes.push({ ...snapshot('删除', launcher).nodes[0], ref: 'delete', bounds: [0,100,48,148] });
  useWindows(f, () => [guideWindow, settingsWindow]);
  const { actions } = pollingTablet(f, page);
  const seen = (await f.operate()).details;
  await assert.rejects(f.operate({ action: 'act', confirmed: true, snapshotId: seen.snapshotId,
    mobileAction: { type: 'tap', x: 500, y: 400 } }), /这一页有删除类按钮.*activate ref/);
  assert.equal(f.phone.task.owner, 'agent');
  assert.deepEqual(actions, []);
});

test('SystemUI 教学气泡可观察，真实通知、输入、口令和未知覆盖窗口在模型与面板按各自原因停看', async t => {
  const bubble = wmWindow('bab', 'Bubbles', sysui);
  const instruction = textSnapshot('了解如何移动气泡', sysui);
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

test('同应用半屏弹窗下仍显示验证码时，助手、面板和收尾均隐藏截图', async t => {
  const app = 'example.inbox';
  for (const attrs of ['ty=APPLICATION_ATTACHED_DIALOG fl=DIM_BEHIND', 'ty=APPLICATION_PANEL', 'ty=BASE_APPLICATION', '内嵌面板']) {
    const f = await fixture(t);
    const underlying = snapshot('验证码 654321', app);
    const modal = snapshot('请选择日期', app);
    const base = wmWindow('abc', app + '/.Inbox', app, 'ty=BASE_APPLICATION') + '\n  mFrame=[0,0][200,200]';
    const dialog = wmWindow('def', '日期', app, attrs) + '\n  mFrame=[0,100][200,200]';
    underlying.nodes[0].bounds = [0,0,200,100];
    modal.nodes[0].bounds = [0,100,200,200];
    useWindows(f, () => attrs === '内嵌面板' ? [base] : [dialog, base]);
    // rootInActiveWindow exposes only the date picker; screencap includes both labels.
    f.device.privateScreenshot = async () => assert.fail('未核验的底层文字随截图带出：' + underlying.nodes[0].text);
    const { gateway } = pollingTablet(f, modal);
    const result = await f.operate();
    assert.ok(result.content.every(c => c.type === 'text'));
    assert.match(JSON.stringify(result), /请选择日期/);
    assert.doesNotMatch(JSON.stringify(result), /654321/);
    assert.equal((await gateway.rpc('frame')).code, 'FRAME_HIDDEN');
    f.task({ action: 'progress', completed: 2, current: '已核实' });
    assert.equal((await f.task({ action: 'finish', summary: '已打开日期选择' })).phase, 'completed');
    assert.equal(f.phone.task.finalFrame, undefined);
  }
});

test('同一活动的半屏弹窗被全屏根节点包住时，仅向助手返回弹窗树，面板和收尾均无图', async t => {
  for (const viewId of ['example.inbox:id/design_bottom_sheet', undefined]) await t.test(viewId ?? '无标记容器', async t => {
    const app = 'example.inbox', f = await fixture(t), page = snapshot('请选择日期', app);
    const root = { ref: 'root', role: 'node', bounds: [0,0,200,200], flags: {} };
    Object.assign(page.nodes[0], { parentRef: 'sheet', bounds: [10,120,190,160] });
    page.nodes.unshift(root, { ...root, ref: 'decor', parentRef: 'root' },
      { ...root, ref: 'sheet', parentRef: 'decor', viewId, bounds: [0,100,200,200] });
    const base = wmWindow('abc', app + '/.Inbox', app, 'ty=BASE_APPLICATION') + '\n  mFrame=[0,0][200,200]';
    useWindows(f, () => [base]);
    f.device.privateScreenshot = async () => ({ signature: 'initial', format: 'png', base64: 'underlying-code-654321' });
    const { gateway } = pollingTablet(f, page);
    const observed = await f.operate();
    assert.equal(observed.details.nodes.at(-1).text, '请选择日期');
    assert.ok(observed.content.every(c => c.type === 'text'));
    const panel = await gateway.rpc('frame');
    assert.equal(panel.code, 'FRAME_HIDDEN');
    f.task({ action: 'progress', completed: 2, current: '已核实' });
    assert.equal((await f.task({ action: 'finish', summary: '已打开日期选择' })).phase, 'completed');
    assert.equal(f.phone.task.finalFrame, undefined);
    assert.doesNotMatch(JSON.stringify([observed, panel, f.events]), /654321/);
  });
});

test('半屏面板上方的关闭遮罩不算内容覆盖，助手、普通面板和收尾均无图', async t => {
  const app = 'example.inbox';
  for (const [name, mask, flat] of [
    ['带说明的 scrim', { viewId: app + ':id/scrim_view', contentDescription: '背景' }],
    ['可点击的 touch_outside', { viewId: app + ':id/touch_outside', text: '返回' }],
    ['return_area 上写着返回', { viewId: app + ':id/return_area', text: '返回' }],
    ['变暗背景', { viewId: app + ':id/dimBackground', role: 'node', text: '背景' }],
    ['仅有关闭提示', { text: '点击关闭' }],
    ['轻触空白处取消', { text: '轻触空白处取消' }],
    ['只读出背景的布局', { role: 'node', contentDescription: '背景' }],
    ['无文字按钮', {}],
    ['无内容的可点击布局', { role: 'node', className: 'android.widget.FrameLayout' }],
    ['无内容的可点击视图', { role: 'node', className: 'android.view.View' }],
    ['只有全屏遮罩和面板两个节点', { role: 'node', className: 'android.widget.FrameLayout', bounds: [0,0,200,200] }, true],
  ]) await t.test(name, async t => {
    const debugDir = await mkdtemp(join(import.meta.dirname, '.debug-'));
    t.after(() => rm(debugDir, { recursive: true, force: true }));
    const f = await fixture(t, undefined, ctx, debugDir), page = snapshot('请选择日期', app);
    const screenshot = t.mock.method(f.device, 'privateScreenshot');
    Object.assign(page.nodes[0], { parentRef: flat ? undefined : 'root', bounds: [0,100,200,200] });
    page.nodes.unshift({ ...page.nodes[0], ref: 'backdrop', text: null, bounds: [0,0,200,100], ...mask });
    // The bottom panel has readable content and is not itself a dismiss target.
    Object.assign(page.nodes.at(-1), { role: 'text', flags: {}, actions: [] });
    if (!flat) page.nodes.unshift({ ref: 'root', role: 'node', bounds: [0,0,200,200], flags: {} });
    useWindows(f, () => [wmWindow('abc', app + '/.Inbox', app, 'ty=BASE_APPLICATION') + '\n  mFrame=[0,0][200,200]']);
    const { gateway } = pollingTablet(f, page);
    const observed = await f.operate();
    assert.equal(observed.details.nodes.at(-1).text, '请选择日期');
    const panel = await gateway.rpc('frame');
    f.task({ action: 'progress', completed: 2, current: '已核实' });
    assert.equal((await f.task({ action: 'finish', summary: '已打开日期选择' })).phase, 'completed');
    assert.deepEqual([observed.content.some(c => c.type === 'image'), panel.code, f.phone.task.finalFrame !== undefined],
      [false, 'FRAME_HIDDEN', false]);
    assert.equal(screenshot.mock.callCount(), 0);
    const files = await readdir(debugDir);
    assert.ok(files.length);
    for (const file of files) {
      const record = await readFile(join(debugDir, file), 'utf8');
      assert.match(record, /请选择日期/);
      assert.doesNotMatch(record, /frame-data|"base64"|data:image/);
    }
  });
});

for (const [name, hints] of [
  ['半屏关闭遮罩内铺满的返回标签不能证明底层验证码已被覆盖', ['返回']],
  ['日期面板上方多个静态说明铺满半屏时，三个截图出口均隐藏底层验证码', ['轻触背景返回', '轻触背景返回']],
]) test(name, async t => {
  const f = await fixture(t), app = 'example.inbox', page = textSnapshot('请选择日期', app);
  const root = { ref: 'root', role: 'node', bounds: [0,0,200,200], flags: {} };
  const upper = [0,0,200,100];
  Object.assign(page.nodes[0], { parentRef: 'root', bounds: [0,100,200,200] });
  page.nodes.unshift(root, { ...root, ref: 'touch', parentRef: 'root', className: 'android.widget.FrameLayout', viewId: app + ':id/return_area',
    bounds: upper, flags: { enabled: true, clickable: true }, actions: ['activate'] },
    { ...root, ref: 'wrapper', parentRef: 'touch', bounds: upper },
    ...hints.map((text, i) => ({ ref: 'caption' + i, parentRef: 'wrapper', role: 'text', className: 'android.widget.TextView',
      text, bounds: [0, i * 100 / hints.length, 200, (i + 1) * 100 / hints.length], flags: { enabled: true }, actions: [] })));
  useWindows(f, () => [wmWindow('abc', app + '/.Inbox', app, 'ty=BASE_APPLICATION') + '\n  mFrame=[0,0][200,200]']);
  const pixels = Buffer.from('底层验证码 654321').toString('base64');
  const screenshot = t.mock.method(f.device, 'privateScreenshot', async () => ({ signature: 'initial', format: 'png', base64: pixels }));
  const { gateway } = pollingTablet(f, page);
  const observed = await f.operate(), panel = await gateway.rpc('frame');
  f.task({ action: 'progress', completed: 2, current: '已核实' });
  const finished = await f.task({ action: 'finish', summary: '已打开日期选择' });
  assert.equal(finished.phase, 'completed');
  assert.ok(observed.details.nodes.some(n => n.text === '请选择日期'));
  assert.deepEqual([observed.content.some(c => c.type === 'image'), panel.code, f.phone.task.finalFrame],
    [false, 'FRAME_HIDDEN', undefined]);
  assert.equal(screenshot.mock.callCount(), 0);
  assert.ok(!JSON.stringify([observed, panel, finished, f.events]).includes(pixels));
});

test('半屏可点击图片只在像素中显示清空历史时，按图片引用也须交给用户', async t => {
  const f = await fixture(t), page = textSnapshot('浏览记录', 'example.history');
  const root = { ref: 'root', role: 'node', bounds: [0,0,200,200], flags: {} };
  Object.assign(page.nodes[0], { parentRef: 'root', bounds: [0,0,200,100] });
  // Only the app's drawing contains the action name. The accessibility node supplies no caption.
  page.nodes.unshift(root);
  page.nodes.push({ ref: 'art', parentRef: 'root', role: 'image', className: 'android.widget.ImageView',
    bounds: [0,100,200,200], flags: { enabled: true, clickable: true }, actions: ['activate'] });
  const { actions } = pollingTablet(f, page);
  await f.observe(page);
  await assert.rejects(f.operate({ action: 'act', snapshotId: page.snapshotId, confirmed: true,
    mobileAction: { type: 'activate', ref: 'art' } }), /独占|暂停|自己/);
  assert.deepEqual(actions, []);
  assert.equal(f.phone.task.owner, 'waiting_user');
  assert.equal(f.phone.task.intervention.reason, 'review');
});

test('浏览记录页的半屏原生 ImageButton 没有文字或描述时，引用和坐标都交给用户', async t => {
  for (const action of [{ type: 'activate', ref: 'imageButton' }, { type: 'tap', x: 100, y: 150 }]) {
    const f = await fixture(t), app = 'example.history', page = textSnapshot('浏览记录', app);
    Object.assign(page.nodes[0], { parentRef: 'root', bounds: [0,0,200,100] });
    page.nodes.unshift({ ref: 'root', role: 'node', className: 'android.widget.FrameLayout', bounds: [0,0,200,200], flags: {} });
    page.nodes.push({ ref: 'imageButton', parentRef: 'root', role: 'button', className: 'android.widget.ImageButton',
      text: null, contentDescription: null, bounds: [0,100,200,200], flags: { enabled: true, clickable: true }, actions: ['activate'] });
    useWindows(f, () => [wmWindow('abc', app + '/.History', app, 'ty=BASE_APPLICATION') + '\n  mFrame=[0,0][200,200]']);
    const { actions } = pollingTablet(f, page);
    const seen = await f.operate();
    assert.equal(seen.content.some(c => c.type === 'image'), false);
    assert.ok(seen.details.nodes.some(n => n.ref === 'imageButton' && n.role === 'button'));
    const protection = t.mock.method(f.phone, 'logProtection');
    await assert.rejects(f.operate({ action: 'act', snapshotId: seen.details.snapshotId, confirmed: true, mobileAction: action }),
      { clientCode: 'ACTION_REQUIRED' });
    assert.equal(protection.mock.calls.at(-1).arguments[1].rule, 'opaque_region');
    assert.equal(f.phone.task.owner, 'waiting_user');
    assert.deepEqual(actions, []);
  }
});

test('界面树保留原生空布局，半屏关闭层须有可核验的说明才能按引用激活', async t => {
  const dismissId = 'example.inbox:id/touch_outside';
  for (const label of [{}, { viewId: dismissId }, { viewId: dismissId, contentDescription: '关闭' }]) {
    const f = await fixture(t), page = textSnapshot('选择日期', 'example.inbox');
    const root = { ref: 'root', role: 'node', bounds: [0,0,200,200], flags: {} };
    Object.assign(page.nodes[0], { parentRef: 'root', bounds: [0,100,200,200] });
    page.nodes.unshift(root, { ...root, ref: 'layer', parentRef: 'root', bounds: [0,0,200,100],
      ...label, className: 'android.widget.FrameLayout', flags: { enabled: true, clickable: true }, actions: ['activate'] });
    const { actions } = pollingTablet(f, page);
    const seen = await f.operate();
    assert.ok(seen.details.nodes.some(n => n.text === '选择日期'));
    const mobileAction = { type: 'activate', ref: 'layer' };
    const step = f.operate({ action: 'act', snapshotId: seen.details.snapshotId, confirmed: true, mobileAction });
    if (label.contentDescription) {
      await step;
      assert.deepEqual(actions, [{ nodeId: dedicated, ...mobileAction }]);
    } else {
      await assert.rejects(step, { clientCode: 'ACTION_REQUIRED' });
      assert.deepEqual(actions, []);
    }
  }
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
    assertNoScreenCode(f, [publicResult, f.events], /1234|43210|frame-data/);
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
    else if (action.type === 'tap') {
      await assert.rejects(work, /元素引用/);
      assert.equal(f.phone.task.owner, 'agent');
      assert.deepEqual(dispatched, []);
    } else {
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
  assert.doesNotMatch(tablet(webTurn(app)).description, /本轮收到平板任务通知/);
  assert.match(tablet(first).description, /本轮收到平板任务通知.*status.*failureReason.*vivic_tablet.*observe/);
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
  assert.equal(g.calls.findLast(c => c.method === 'chat.send').params.message, '你已把虚拟平板交还给助手，助手将继续处理任务。');
  assert.match(tablet(second).description, /observe，核实当前画面后继续或收尾/);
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

test('配置回环 trustedProxies 时，本机真实直连仍可取帧与接管，代转远端请求仍按代理安全规则核验', async t => {
  const config = { gateway: { trustedProxies: ['127.0.0.1', '::1'] } };
  const f = await fixture(t), g = gatewayFixture(f, undefined, undefined, { config });
  await f.observe();
  // Genuine direct loopback client (no forwarding headers, isLocalClient=true, clientIp absent or matching peer)
  assert.equal((await g.rpc('frame', {}, g.client)).base64, 'frame-data');
  const directWithIp = { ...g.client, connId: 'direct-ip', clientIp: '127.0.0.1' };
  const { token } = await g.rpc('takeover', {}, directWithIp);
  assert.ok(token);
  assert.equal((await g.privateRequest(token, { action: 'frame' }, { remoteAddress: '127.0.0.1' }, {})).base64, 'frame-data');
  // Proxied remote client coming through 127.0.0.1 still blocked on WS viewer & plaintext HTTP
  const relayed = {
    ...g.client,
    connId: 'relayed',
    clientIp: '203.0.113.88',
    internal: { authenticatedOperator: true, isLocalClient: false },
    webSocket: { _socket: { encrypted: true, remoteAddress: '127.0.0.1' } },
  };
  assert.equal((await g.rpc('frame', {}, relayed)).code, 'INSECURE_TRANSPORT');
  assert.equal((await g.privateRequest(token, { action: 'frame' }, { encrypted: true, remoteAddress: '127.0.0.1' }, { 'x-forwarded-for': '203.0.113.88', 'x-forwarded-proto': 'http' })).code, 'INSECURE_TRANSPORT');
  assert.equal((await g.privateRequest(token, { action: 'frame' }, { encrypted: true, remoteAddress: '127.0.0.1' }, { 'x-forwarded-for': '203.0.113.88', 'x-forwarded-proto': 'https' })).base64, 'frame-data');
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

test('设置双栏真机回放：正常运行时间换字形，左栏仍能滚动', async t => {
  const dir = join(import.meta.dirname, 'fixtures', 'real-settings-blink');
  const records = await Promise.all((await readdir(dir)).filter(n => n.endsWith('.json')).sort().map(async n =>
    JSON.parse(await readFile(join(dir, n), 'utf8'))));
  const trees = records.filter(d => d.snapshot), failures = records.filter(d => d.check);
  assert.equal(trees.length, 8);
  assert.deepEqual(failures.map(d => [d.check, d.pixels.firstInvalidation.check]), [
    ['operate.beforeTreePixels', 'readResultPage.afterTree'], ['operate.beforeTreePixels', 'watch.beforeTree'],
    ['operate.beforeTreePixels', 'watch.beforeTree']]);
  const left = [0,0,930,1600], right = [930,0,2560,1600];
  assert.ok(trees.every(d => d.snapshot.nodes.every(n => n.bounds[2] <= left[2])));
  const page = trees[0].snapshot, dirAbout = join(import.meta.dirname, 'fixtures/real-about');
  const about = JSON.parse(await readFile(join(dirAbout, (await readdir(dirAbout)).sort()[0]), 'utf8')).snapshot;
  const uptime = about.nodes.find(n => n.ref === 'n41').bounds;
  const [a,b] = failures[2].pixels.outsideChangedBlocks;
  assert.deepEqual([a,b], [[992,1216],[1024,1216]]);
  assert.ok(failures[2].pixels.movingBlocks.some(([x,y]) => x === b[0] && y === b[1]));
  // Only this label and value were retained from the image attached to the
  // original observe. Its projected crop starts at (480,572) on the 1280px PNG.
  assert.equal(failures[2].expected.snapshotId, '0789a3e0-d86c-4d20-a579-e0e7fee43437');
  const crop = PNG.sync.read(await readFile(join(dir, 'uptime-03-53.png')));
  // Replay three readings with Android's own 3 and 5 glyphs from this
  // crop. Sampling changes the units; the later reading also changes the tens
  // spanning the two diagnosed tiles. No consecutive native PNGs were saved.
  const frame = (digits, outside = false) => {
    const image = new PNG({ width: crop.width, height: crop.height });
    crop.data.copy(image.data);
    // The projected PNG is antialiased. Replay strokes on native scanlines
    // in the diagnostics, beginning at 1144 + 2 × 36 = 1216.
    if (digits !== '53') PNG.bitblt(crop, image, 37, 36, 8, 12, 29, 36);
    if (digits === '35') PNG.bitblt(crop, image, 29, 36, 8, 12, 37, 36);
    const bytes = Buffer.alloc(12 + 2560 * 1600 * 4);
    bytes.writeUInt32LE(2560); bytes.writeUInt32LE(1600,4); bytes.writeUInt32LE(1,8);
    for (let y=0; y<image.height*2; y++) for (let x=0; x<image.width*2; x++) {
      const i = (Math.floor(y/2)*image.width + Math.floor(x/2))*4;
      const px = 960+x, py = 1144+y;
      const inside = uptime[0] <= px && px < uptime[2] && uptime[1] <= py && py < uptime[3];
      (inside ? image : crop).data.copy(bytes, 12+(py*2560+px)*4, i, i+4);
    }
    if (outside) bytes[12+(1227*2560+1051)*4] ^= 255;
    return new ScreenSample(bytes, true);
  };
  const baseline = frame('33'), tick = frame('35'), next = frame('53'), adjacent = frame('53', true);
  const changedTiles = next.tileSignatures().flatMap((hash, i) => hash === tick.tileSignatures()[i] ? [] :
    [[(i % 80)*32, Math.floor(i/80)*32]]);
  assert.deepEqual(changedTiles, [a,b]);
  const wmPane = (token, name, box) => wmWindow(token, settings + '/' + name, settings, 'ty=BASE_APPLICATION') +
    '\n  mDisplayId=0\n  Frames: frame=[' + box.slice(0,2).join(',') + '][' + box.slice(2).join(',') + ']';
  const cases = ['已核实', '读树后又跳秒', '没有旁栏证据', '采样时没有变化', '新笔画之外同块变化',
    '可点击的计时行', '计时器上方的开关', '设备计时不符', '旁栏换窗', '目标已滚出屏幕'];
  for (const kind of cases) {
    await t.test(kind, async t => {
      const f = await fixture(t), android = new AndroidDevice(import.meta.dirname);
      android.life = f.device.life;
      let changed = false, probes = 0, settlingSince, postSamples = 0;
      const refs = about.nodes.map(n => n.ref);
      const nodes = about.nodes.map(n => ({
        parent: refs.indexOf(n.parentRef), bounds: n.bounds, visible: n.bounds[0] < n.bounds[2] && n.bounds[1] < n.bounds[3],
        input: n.flags.clickable || n.flags.editable, scroll: n.flags.scrollable,
        kind: n.ref === 'n40' ? 'title' : n.ref === 'n41' ? 'duration' : '', seconds: n.ref === 'n41' ? 233 : -1
      }));
      if (kind === '可点击的计时行') nodes[nodes[refs.indexOf('n41')].parent].input = true;
      if (kind === '计时器上方的开关') nodes.push({ ...nodes[refs.indexOf('n41')], input: true, kind: '' });
      android.privateAdb = async (args, guard, signal, options) => {
        guard();
        if (args.includes('query-activities')) return Buffer.from('No activities found');
        if (args.includes('window')) return Buffer.from(' Window #0 ' + wmPane('abc', '.Settings', left) +
          '\n Window #1 ' + wmPane(changed && kind === '旁栏换窗' ? 'aaa' : 'bc9', '.SubSettings', right));
        assert.deepEqual(args.slice(0,2), ['shell','-T']);
        assert.match(args[2], /app_process \/ vivic\.phone\.SettingsPane 930 0 2560 1600$/);
        assert.equal(options.stdin.toString('ascii',0,4), 'dex\n');
        probes++;
        const seconds = changed ? 233 : f.clock.now() < 1000 ? 213 : 215;
        nodes[refs.indexOf('n41')].seconds = seconds;
        return Buffer.from(JSON.stringify(kind === '没有旁栏证据' ? null :
          { windowId: 27, nodes, elapsed: kind === '设备计时不符' ? 999 : seconds + 1 }));
      };
      f.device.screenContext = android.screenContext.bind(android);
      f.device.captureScreen = async guard => {
        guard();
        if (settlingSince !== undefined) return f.clock.now() - settlingSince < 1000 ? baseline : tick;
        if (changed) return kind === '新笔画之外同块变化' ? adjacent : next;
        return f.clock.now() < 1000 || kind === '采样时没有变化' ? baseline : tick;
      };
      if (kind === '读树后又跳秒') {
        const sample = f.device.sampleObservation.bind(f.device);
        f.device.sampleObservation = async (...args) => {
          if (!args[2]?.settle) return sample(...args);
          postSamples++;
          settlingSince = f.clock.now();
          try { return await sample(...args); }
          finally { settlingSince = undefined; } // readResultPage.afterTree will see the new strokes.
        };
      }
      const { gateway, actions } = pollingTablet(f, page);
      const seen = (await f.operate()).details;
      changed = true;
      assert.equal((await gateway.rpc('frame')).code, 'FRAME_HIDDEN');
      const mobileAction = kind === '目标已滚出屏幕' ? { type: 'activate', ref: 'n42' } : { type: 'scroll', ref: 'n12', direction: 'backward' };
      const act = f.operate({ action: 'act', snapshotId: seen.snapshotId, confirmed: true, mobileAction });
      if (kind === '已核实' || kind === '读树后又跳秒') {
        const result = (await act).details;
        assert.equal(result.outcome.code, 'completed');
        assert.deepEqual(actions, [{ nodeId: dedicated, ...mobileAction }]);
        if (kind === '读树后又跳秒') {
          assert.equal(postSamples, 1); // No discarded post-action tree or replacement sample.
          const again = await f.operate({ action: 'act', snapshotId: result.snapshot.snapshotId, confirmed: true, mobileAction });
          assert.equal(again.details.outcome.code, 'completed');
          assert.equal(actions.length, 2);
        }
      } else {
        await assert.rejects(act, kind === '目标已滚出屏幕' ? /目标位置/ : /快照失效/);
        assert.deepEqual(actions, []);
      }
      assert.ok(probes >= 2);
    });
  }
});
