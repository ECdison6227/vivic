import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { TabletActivation, activationVersion } from '../lib/activation.js';
import { Phone } from '../lib/control.js';
import { inspectScreen, projectFrame } from '../lib/screen.js';
import { handleLocal } from '../lib/transport.js';
import '../../voice/scripts/local-sdk.mjs';

const { computerProvider, prepareWindow } = await import('../lib/provider.js');
const { registerComputerUseProvider } = await import('openclaw/plugin-sdk/computer-use');
const { registerGateway } = await import('../lib/gateway.js');
const entry = (await import('../index.js')).default;
const ctx = { sessionKey: 'agent:main:main', sessionId: randomUUID(), runId: randomUUID() };
const exec = randomUUID();
const screen = (label = '设置', pkg = 'com.android.settings') => inspectScreen(
  '<hierarchy><node class="android.widget.Button" clickable="true" focused="true" package="' + pkg +
  '" bounds="[0,0][2560,1600]" text="' + label + '" /></hierarchy>');
function fixture(t, { activation = { confirmed: true }, begin = true } = {}) {
  const log = [], events = [];
  const device = { screen: screen(), pixels: 'FAKEPUBLICPIXELS', starts: 0, stops: 0,
    async start() { this.starts++; }, async stop() { this.stops++; },
    async inspect() { return this.screen; },
    async screenshot() { return { base64: this.pixels, format: 'jpeg', width: 1280, height: 800,
      nativeWidth: 2560, nativeHeight: 1600, capturedAtMs: 10 }; },
    async perform(action, guard) { guard(); log.push(action); },
    async privateScreenshot(guard) { guard(); return this.screenshot(); },
    async privatePerform(action, guard) { guard(); log.push(action); },
  };
  const phone = new Phone(device, e => events.push(e), activation);
  t.after(() => phone.close());
  const taskId = begin ? phone.begin(ctx, { intent: '查看设置', plan: ['打开设置', '核实结果'] }).taskId : undefined;
  const snap = () => phone.snapshot(ctx, taskId, exec, {});
  const act = p => phone.act(ctx, taskId, exec, p);
  const task = p => phone.taskAction(ctx, { taskId, ...p });
  return { phone, device, events, log, taskId, snap, act, task };
}
test('内置 computer 命令通过真实 SDK 注册与解析，元素和坐标都受新观察约束', async t => {
  const f = fixture(t), registered = {};
  const call = b => handleLocal(f.phone, b, () => {});
  const provider = computerProvider(call);
  registerComputerUseProvider({ registerNodeHostCommand(c) { registered[c.command] = c; } }, provider);
  // The 2026.11.7 Gateway helper rewrites the execution UUID and omits the chat session key.
  const command = async (n, p) => JSON.parse(await registered[n].handle(JSON.stringify({ executionId: exec, ...p }), null, {}));
  assert.deepEqual(Object.keys(registered).sort(), ['computer.act', 'screen.snapshot']);
  assert.equal(registered['computer.act'].computerUse().contractVersion, 2);
  await assert.rejects(command('screen.snapshot', {}), /选择原对话/);
  const event = { toolName: 'computer', params: { action: 'get_window_state', windowRef: f.phone.status().windowRef } };
  assert.equal((await prepareWindow(call)(event, { ...ctx, sessionId: randomUUID() })).block, true);
  assert.equal((await prepareWindow(call)({ ...event, params: { ...event.params, gatewayUrl: 'https://example.invalid' } }, ctx)).block, true);
  const { params: { windowRef } } = await prepareWindow(call)(event, ctx);
  const window = await command('computer.act', { action: 'get_window_state', windowRef });
  assert.equal(window.observation.base64, f.device.pixels);
  const frame = await command('screen.snapshot', { maxWidth: 1280 });
  assert.equal(frame.base64, f.device.pixels);
  await command('computer.act', { action: 'left_click', x: 7, y: 12, refWidth: frame.width, displayFrameId: frame.displayFrameId });
  assert.deepEqual(f.log.pop(), { kind: 'tap', x: 14, y: 24 });
  await assert.rejects(command('computer.act', { action: 'left_click', x: 7, y: 12, displayFrameId: frame.displayFrameId }), /失效/);
  const { observation } = await command('computer.act', { action: 'get_accessibility_tree' });
  assert.equal(observation.elements[0].label, '设置');
  await command('computer.act', { action: 'left_click', elementRef: 'e0', observationId: observation.observationId });
  assert.deepEqual(f.log.pop(), { kind: 'tap', x: 1280, y: 800 });
  await assert.rejects(command('computer.act', { action: 'get_window_state', windowRef }), /选择虚拟平板任务窗口/);
  await assert.rejects(command('screen.snapshot', {}), /选择原对话/);
  await command('computer.act', { action: '__close_execution' });
  assert.throws(() => f.phone.find({ sessionKey: 'another' }, f.taskId), /失效/);
});

test('滑动、中文、四个按键、打开指定包和逐步完结', async t => {
  const f = fixture(t);
  const frame = await f.snap();
  await f.act({ action: 'left_click_drag', fromX: 80, fromY: 100, x: 80, y: 20, displayFrameId: frame.displayFrameId });
  assert.deepEqual(f.log.pop(), { kind: 'swipe', x: 160, y: 200, toX: 160, toY: 40, duration: 350 });
  await f.act({ action: 'type', text: '上海天气' });
  assert.equal(f.log.pop().text, '上海天气');
  for (const key of ['home', 'back', 'recent']) {
    await f.act({ action: 'key', keys: key });
    assert.equal(f.log.pop().key, key);
  }
  await f.act({ action: 'launch_app', app: 'com.android.settings' });
  assert.equal(f.log.pop().app, 'com.android.settings');
  const enter = await f.act({ action: 'key', keys: 'Enter' });
  assert.equal(enter.details.confirmationRequired, 'review');
  const { confirmation } = f.task({ action: 'confirm', kind: 'review', recipient: '设置', description: '提交搜索' });
  await f.phone.approve(confirmation.id);
  assert.equal(f.log.pop().key, 'enter');
  assert.throws(() => f.task({ action: 'finish', summary: '好了' }), /先完成/);
  f.task({ action: 'progress', completed: 2, current: '检查结果' });
  const result = await f.task({ action: 'finish', summary: '已查看设置' });
  assert.equal(result.phase, 'completed');
  assert.equal(result.finalFrame, true);
  assert.equal(f.phone.task.finalFrame.base64, f.device.pixels);
  assert.deepEqual(f.events.slice(-2).map(e => e.kind), ['progress', 'completed']);
});
test('用户接管会遮断在途截图，旧帧、旧连接和主动抢回全部失效', async t => {
  const f = fixture(t);
  const old = await f.snap();
  const capture = Promise.withResolvers(), entered = Promise.withResolvers();
  const screenshot = f.device.screenshot;
  f.device.screenshot = async () => { entered.resolve(); await capture.promise; return screenshot.call(f.device); };
  const pending = f.snap();
  await entered.promise;
  const token = f.phone.take('one');
  assert.throws(() => f.phone.take('two'), /独占/);
  assert.throws(() => f.act({ action: 'key', keys: 'home' }), /暂停/);
  capture.resolve();
  await assert.rejects(pending, /中断/);
  f.phone.disconnect('one');
  assert.throws(() => f.phone.privateFrame(token), /失效/);
  assert.equal(f.phone.status().owner, 'user');
  f.phone.take('two');
  f.phone.release('two', undefined, true);
  await assert.rejects(f.act({ action: 'key', keys: 'home' }), /先用 computer/);
  await f.snap();
  await assert.rejects(f.act({ action: 'left_click', displayFrameId: old.displayFrameId, x: 1, y: 1 }), /失效/);
});
test('敏感模式屏蔽所有模型和旁观入口，独占输入不会出现在状态、事件、工具结果', async t => {
  const f = fixture(t);
  await f.snap();
  const waiting = f.task({ action: 'request_user', app: '示例站点', reason: 'verification_code' });
  const id = waiting.intervention.id;
  f.device.pixels = 'PRIVATE_BITMAP';
  f.device.screen = screen('短信验证码 391026');
  assert.throws(() => f.snap(), /暂停/);
  assert.throws(() => f.act({ action: 'get_accessibility_tree' }), /暂停/);
  assert.throws(() => f.task({ action: 'progress', completed: 1, current: '391026' }), /暂停/);
  assert.throws(() => f.phone.watch(), /暂停/);
  assert.throws(() => f.phone.take('human', 'stale'), /失效/);
  const token = f.phone.take('human', id);
  const privateFrame = await f.phone.privateFrame(token);
  assert.equal(privateFrame.base64, 'PRIVATE_BITMAP');
  assert.throws(() => f.phone.privateInput(token, { action: 'type', text: '391026', displayFrameId: privateFrame.displayFrameId }), /画面上的键盘/);
  const result = await f.phone.privateInput(token, { action: 'left_click', x: 5, y: 12, displayFrameId: privateFrame.displayFrameId });
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(f.log[0], { kind: 'tap', x: 10, y: 24 });
  assert.doesNotMatch(JSON.stringify([f.events, f.task({ action: 'status' }), result]), /391026|PRIVATE_BITMAP/);
  assert.throws(() => f.phone.release('other', id, true), /独占/);
  f.phone.release('human', id, true);
  assert.throws(() => f.phone.privateFrame(token), /失效/);
  await assert.rejects(f.snap(), /验证/); // User returned while still on the protected page.
  assert.equal(f.phone.status().owner, 'waiting_user');
  assert.notEqual(f.phone.status().intervention.id, id);
});
test('敏感页面在截图期间出现时丢弃整帧，界面树不返回密码字段', async t => {
  const f = fixture(t);
  const secret = inspectScreen('<hierarchy><node password="true" text="private-value" bounds="[1,1][30,30]"/></hierarchy>');
  assert.equal(secret.sensitive, true);
  assert.deepEqual(secret.nodes, []);
  let captures = 0;
  f.device.screenshot = async () => { captures++; f.device.screen = secret; return { base64: 'sensitive pixels' }; };
  await assert.rejects(f.snap(), /验证/);
  assert.throws(() => f.act({ action: 'get_accessibility_tree' }), /暂停/);
  assert.equal(captures, 1);
  assert.doesNotMatch(JSON.stringify(f.events), /private-value|sensitive pixels/);
});
test('取消需要同连接二次确认，旧入口不可重放；叫停不等待截图', async t => {
  const f = fixture(t);
  const waiting = f.task({ action: 'request_user', app: '测试', reason: 'captcha' });
  f.phone.take('a', waiting.intervention.id);
  const { challenge } = f.phone.cancelTask('a');
  assert.throws(() => f.phone.cancelTask('b', challenge), /失效/);
  assert.equal(f.phone.task.phase, 'running');
  assert.equal(f.phone.cancelTask('a', challenge).phase, 'cancelled');
  assert.throws(() => f.phone.find(ctx, f.taskId), /失效/);
  assert.throws(() => f.task({ action: 'finish', summary: '完成' }), /失效/);
  assert.throws(() => f.phone.begin(ctx, { intent: '重试', plan: ['重试'] }), /重开/);
  const newCtx = { ...ctx, runId: randomUUID() };
  const next = f.phone.begin(newCtx, { intent: '新任务', plan: ['检查'] });
  const capture = Promise.withResolvers(), entered = Promise.withResolvers();
  f.device.screenshot = async () => { entered.resolve(); return capture.promise; };
  const pending = f.phone.snapshot(newCtx, next.taskId, exec, {});
  await entered.promise;
  f.phone.end('stopped');
  assert.equal(f.phone.status().phase, 'stopped');
  capture.resolve({ base64: 'aborted bitmap' });
  await assert.rejects(pending, /中断/);
});
test('付款和对外发送绑定一次性回答卡；浏览器页面变化、错卡或重放不会派发', async t => {
  const f = fixture(t);
  for (const [label, kind] of [['立即支付', 'payment'], ['发送给对方', 'send']]) {
    f.device.screen = screen(label, 'example.app');
    const frame = await f.snap();
    const result = await f.act({ action: 'left_click', x: 1, y: 2, displayFrameId: frame.displayFrameId });
    assert.equal(result.details.confirmationRequired, kind);
    assert.throws(() => f.task({ action: 'confirm', kind: 'review' }), /不匹配/);
    const card = f.task({ action: 'confirm', kind, recipient: '示例对象', description: label, method: '余额', amount: '10 元' }).confirmation;
    assert.match(card.card, /^```card confirm title=/);
    if (kind === 'payment') assert.match(card.card, /合计 \| 10 元\n```$/);
    assert.throws(() => f.phone.approve('incorrect'), /失效/);
    if (kind === 'payment') {
      f.device.pixels = 'amount-changed';
      await assert.rejects(f.phone.approve(card.id), /变化/);
      assert.equal(f.log.length, 0);
    } else {
      await f.phone.approve(card.id);
      assert.equal(f.log.length, 1);
    }
    assert.throws(() => f.phone.approve(card.id), /失效/);
  }
});
test('空闲到期时收回专用设备并使入口失效', async t => {
  const f = fixture(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  f.phone.touch();
  t.mock.timers.tick(15 * 60000);
  assert.equal(f.phone.task.phase, 'stopped');
  assert.ok(f.device.stops > 0);
  assert.throws(() => f.snap(), /失效/);
});

function gatewayFixture(f) {
  const methods = {}, calls = [], pushes = [], authority = new AbortController(), clientLife = new AbortController();
  let privateRoute;
  const auth = { target: ctx, assertCurrent() { authority.signal.throwIfAborted(); },
    retain() { return { assertCurrent: this.assertCurrent, signal: authority.signal, release() {} }; } };
  const client = { connId: 'client-A', connect: { role: 'operator' }, connectionSignal: clientLife.signal,
    internal: { authenticatedOperator: true, operatorDeviceTokenIdentity: {} } };
  const gateway = registerGateway({ registerGatewayMethod(name, handler, options) {
    assert.equal(options.sessionAccess.requiredTool, 'vivic_phone_task');
    methods[name] = handler;
  }, registerHttpRoute(route) { privateRoute = route; } }, () => f.phone, async (method, params) => {
    calls.push({ method, params });
    return { ok: true, payload: { runId: params.idempotencyKey } };
  });
  const emit = f.phone.emit;
  f.phone.emit = event => { emit(event); gateway.progress(f.phone, event); };
  async function rpc(name, params = {}, as = client) {
    let result;
    await methods['vivic.phone.' + name]({ client: as, sessionAccessAuthority: auth,
      context: { broadcastToConnIds(name, payload, ids) { pushes.push({ name, payload, ids: [...ids] }); } },
      params: { sessionKey: ctx.sessionKey, taskId: f.taskId, ...params },
      respond(ok, data, error) { result = ok ? data : { error: error.message }; } });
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
  return { rpc, calls, pushes, clientLife, authority, privateRequest, client };
}

test('首次启用明确告知封号风险，仅真人可确认；并发确认只启用一次，重启后记住选择', async t => {
  const dir = await mkdtemp(join(import.meta.dirname, '.activation-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const f = fixture(t, { activation: new TabletActivation(dir), begin: false }), g = gatewayFixture(f);
  const idle = await g.rpc('status', { subscribe: true });
  assert.equal(idle.phase, 'idle');
  assert.equal(idle.activation.status, 'required');
  assert.match(idle.activation.notice, /第三方账号.*风控.*封号.*自行判断/);
  const begin = { action: 'begin', intent: '查看设置', plan: ['打开设置'] };
  const state = await f.phone.taskAction(ctx, begin);
  const { taskId, activation } = state;
  assert.equal(state.phase, 'awaiting_activation');
  assert.equal(state.owner, 'waiting_user');
  assert.equal(state.windowRef, undefined);
  assert.equal(g.pushes.at(-1).payload.activation.notice, idle.activation.notice);
  assert.equal(g.pushes.at(-1).payload.kind, 'activation_required');
  for (const method of ['frame', 'takeover', 'release', 'confirm']) assert.ok((await g.rpc(method, { taskId })).error);
  assert.throws(() => f.phone.snapshot(ctx, taskId, exec, {}), /失效/);
  assert.throws(() => f.phone.act(ctx, taskId, exec, { action: 'get_accessibility_tree' }), /失效/);
  assert.throws(() => f.phone.taskAction(ctx, { action: 'confirmActivation', taskId, accepted: true, version: activationVersion }));
  const params = { taskId, version: activation.version, accepted: true };
  const synthetic = { ...g.client, internal: { ...g.client.internal, agentToolCaller: true } };
  assert.ok((await g.rpc('confirmActivation', params, synthetic)).error);
  assert.ok((await g.rpc('confirmActivation', { ...params, taskId: randomUUID() })).error);
  assert.ok((await g.rpc('confirmActivation', { ...params, accepted: false })).error);
  assert.ok((await g.rpc('confirmActivation', { ...params, version: activationVersion + 1 })).error);
  assert.equal(f.device.starts, 0);
  assert.equal(new TabletActivation(dir).confirmed, false);

  const boot = Promise.withResolvers();
  f.device.start = () => { f.device.starts++; return boot.promise; };
  const results = await Promise.all([g.rpc('confirmActivation', params), g.rpc('confirmActivation', params)]);
  assert.ok(results.every(r => r.phase === 'running' && r.owner === 'agent' && r.activation.status === 'confirmed'));
  assert.equal(f.device.starts, 1);
  assert.equal(g.calls.filter(c => c.method === 'chat.send').length, 1);
  assert.equal(g.calls[0].params.sessionKey, ctx.sessionKey);
  boot.resolve();
  await boot.promise;
  assert.equal(g.pushes.at(-1).payload.kind, 'ready');
  await g.rpc('confirmActivation', params);
  assert.equal(f.device.starts, 1);
  await f.phone.close();
  const restarted = fixture(t, { activation: new TabletActivation(dir), begin: false });
  assert.equal(restarted.phone.latestStatus(ctx).activation.status, 'confirmed');
  const next = await restarted.phone.taskAction({ ...ctx, runId: randomUUID() }, begin);
  assert.equal(next.phase, 'running');
  assert.equal(restarted.device.starts, 1);
});

test('待启用任务可取消或叫停，过期入口或确认写入失败均不会启机', async t => {
  const dir = await mkdtemp(join(import.meta.dirname, '.activation-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const f = fixture(t, { activation: new TabletActivation(join(dir, 'missing')) }), g = gatewayFixture(f);
  const confirm = { accepted: true, version: activationVersion };
  assert.ok((await g.rpc('confirmActivation', confirm)).error);
  assert.equal((await g.rpc('status')).phase, 'awaiting_activation');
  const { challenge } = await g.rpc('cancel');
  assert.equal((await g.rpc('cancel', { challenge })).phase, 'cancelled');
  assert.ok((await g.rpc('confirmActivation', confirm)).error);
  const { taskId } = await f.phone.taskAction({ ...ctx, runId: randomUUID() },
    { action: 'begin', intent: '重试', plan: ['查看设置'] });
  assert.equal((await g.rpc('stop', { taskId })).phase, 'stopped');
  assert.ok((await g.rpc('confirmActivation', { ...confirm, taskId })).error);
  assert.equal(f.device.starts, 0);
  assert.equal(f.phone.status().activation.status, 'required');
});

test('虚拟平板横竖屏按长边缩放，坐标和双栏元素引用命中同一原生位置', async t => {
  const f = fixture(t);
  for (const [w, h] of [[2560, 1600], [1600, 2560]]) {
    const bitmap = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"/>`).toString('base64');
    const frame = await projectFrame(bitmap);
    assert.deepEqual([frame.nativeWidth, frame.nativeHeight, frame.width, frame.height], [w, h, w / 2, h / 2]);
    const xml = (label, left, right) => `<node class="android.widget.Button" clickable="true" package="com.android.settings" bounds="[${left},0][${right},${h}]" text="${label}"/>`;
    f.device.screen = inspectScreen('<hierarchy>' + xml('分类', 0, w / 2) + xml('详情', w / 2, w) + '</hierarchy>');
    f.device.screenshot = async () => frame;
    const { displayFrameId } = await f.snap();
    await f.act({ action: 'left_click', x: frame.width * 3 / 4, y: frame.height / 2, displayFrameId });
    const expected = { kind: 'tap', x: w * 3 / 4, y: h / 2 };
    assert.deepEqual(f.log.pop(), expected);
    const { observation, details } = await f.act({ action: 'get_accessibility_tree' });
    const node = observation.elements.find(e => e.label === '详情');
    assert.equal(details.elementBoundsSpace, 'native-screen-pixels');
    assert.deepEqual(node.bounds, { x: w / 2, y: 0, width: w / 2, height: h });
    await f.act({ action: 'left_click', elementRef: node.elementRef, observationId: observation.observationId });
    assert.deepEqual(f.log.pop(), expected);
    const token = f.phone.take('client');
    const privateFrame = await f.phone.privateFrame(token);
    await f.phone.privateInput(token, { action: 'left_click', displayFrameId: privateFrame.displayFrameId,
      x: privateFrame.width * 3 / 4, y: privateFrame.height / 2 });
    assert.deepEqual(f.log.pop(), expected);
    f.phone.release('client', undefined, true);
  }
});
test('授权订阅定向推送原任务计划、当前动作和最后截图；撤权与等待均不出图', async t => {
  const f = fixture(t), g = gatewayFixture(f);
  await g.rpc('status', { subscribe: true });
  f.task({ action: 'progress', completed: 2, current: '核实完毕' });
  assert.deepEqual(g.pushes[0].ids, ['client-A']);
  assert.equal(g.pushes[0].name, 'vivic.phone.progress');
  assert.equal(g.pushes[0].payload.completed, 2);
  assert.deepEqual(g.pushes[0].payload.plan, ['打开设置', '核实结果']);
  assert.equal(g.pushes[0].payload.finalSnapshot, undefined);
  await f.task({ action: 'finish', summary: '已完成核实' });
  assert.equal(g.pushes.at(-1).payload.finalSnapshot.base64, f.device.pixels);
  assert.equal(g.pushes.at(-1).payload.summary, '已完成核实');
  const next = { ...ctx, sessionId: randomUUID(), runId: randomUUID() };
  const task = f.phone.begin(next, { intent: '另一任务', plan: ['查看'] });
  f.phone.taskAction(next, { action: 'request_user', taskId: task.taskId, app: '示例', reason: 'login' });
  assert.equal(g.pushes.length, 2);
  g.authority.abort();
  f.phone.end('stopped');
  assert.equal(g.pushes.length, 2);
});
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
  assert.equal(g.calls.filter(c => c.method === 'chat.send').length, 1);
  assert.ok((await g.privateRequest(token, { action: 'frame' })).error);
  assert.equal((await g.rpc('stop')).phase, 'stopped');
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
test('插件入口只注册一个补充工具；使用已安装驱动的图像库按长边缩放', async () => {
  const commands = [], tools = [], methods = [];
  entry.register({ registerNodeHostCommand: c => commands.push(c.command), registerTool: (_, o) => tools.push(o.name),
    registerGatewayMethod: n => methods.push(n), registerHttpRoute() {}, registerService() {}, on() {} });
  assert.deepEqual(commands.sort(), ['computer.act', 'screen.snapshot']);
  assert.deepEqual(tools, ['vivic_phone_task']);
  assert.deepEqual(methods.sort(), ['cancel', 'completeIntervention', 'confirm', 'confirmActivation', 'frame', 'release', 'status', 'stop', 'takeover'].map(n => 'vivic.phone.' + n));
  const frame = await projectFrame('iVBORw0KGgoAAAANSUhEUgAAAAQAAAAICAIAAABRUclSAAAADElEQVR4nGNgoA8AAABoAAGwgnEqAAAAAElFTkSuQmCC', { maxWidth: 4, format: 'jpeg' });
  assert.equal(frame.width, 2);
  assert.equal(frame.height, 4);
  assert.equal(Buffer.from(frame.base64, 'base64').readUInt16BE(), 0xffd8);
});

test('实际驱动用 Appium 输入中文，保留字面 %s，私有触控仅派发坐标', async t => {
  const { AndroidDevice } = await import('../lib/device.js');
  const device = new AndroidDevice(import.meta.dirname);
  const commands = [];
  device.session = 'test-session';
  device.life = new AbortController();
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(new URL(url).origin, 'http://127.0.0.1:4731');
    const path = new URL(url).pathname;
    commands.push([path, options.body && JSON.parse(options.body)]);
    const value = path.endsWith('/element/active') ? { 'element-6066-11e4-a52e-4f735466cecf': 'input-1' } : true;
    return Response.json({ value });
  });
  await device.perform({ kind: 'type', text: '上海天气' }, () => {});
  await device.perform({ kind: 'type', text: '原文 %s' }, () => {});
  assert.deepEqual(commands, [
    ['/session/test-session/element/active', undefined],
    ['/session/test-session/execute/sync', { script: 'mobile: type', args: [{ text: '上海天气' }] }],
    ['/session/test-session/element/active', undefined],
    ['/session/test-session/element/input-1/value', { text: '原文 %s' }],
  ]);
  let privateArgs;
  device.privateAdb = async (args, check) => { check(); privateArgs = args; };
  await device.privatePerform({ kind: 'tap', x: 24, y: 30 }, () => {});
  assert.deepEqual(privateArgs, ['shell', 'input', 'tap', '24', '30']);
  await assert.rejects(device.privatePerform({ kind: 'type', text: 'PRIVATE' }, () => {}), /仅接受触控/);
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
