import '../../../test/fixtures/local-http.mjs';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocketServer } from 'openclaw/plugin-sdk/websocket-runtime';
import plugin from '../index.js';
import { readConfig } from '../lib/config.js';
import { HomeGateway, registerMethods } from '../lib/gateway.js';

const targetId = 'pageA';
const metadata = { deviceWidth: 1280, deviceHeight: 800, pageScaleFactor: 1.25, scrollOffsetX: 3, scrollOffsetY: 12 };
// A JPEG header with a 640 x 400 SOF segment, smaller than the device viewport.
const jpeg = Buffer.from('ffd8ffc0000b080190028001011100ffd9', 'hex').toString('base64');
const base64 = s => Buffer.from(s).toString('base64');
const oversized = Buffer.alloc(512 * 1024 + 1).toString('base64');
const phone = 'a'.repeat(64);
const ok = { ok: true, targetId };
const drag = { kind: 'drag', fromX: 0, fromY: 1, toX: 1, toY: 0 };

async function until(condition) {
  const deadline = Date.now() + 1500;
  while (!condition()) {
    if (Date.now() > deadline) assert.fail('没有收到预期的浏览器事件');
    await delay(5);
  }
}

async function fixture(t, options = {}) {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  if (options.fromEnv) {
    const old = process.env.VIVIC_BROWSER_CDP_PORT;
    process.env.VIVIC_BROWSER_CDP_PORT = String(port);
    t.after(() => {
      if (old === undefined) delete process.env.VIVIC_BROWSER_CDP_PORT;
      else process.env.VIVIC_BROWSER_CDP_PORT = old;
    });
  }
  const page = { id: targetId, title: '测试页面', type: 'page', url: 'https://example.org/login',
    webSocketDebuggerUrl: 'ws://127.0.0.1:' + port + '/devtools/page/' + targetId };
  const other = { ...page, id: 'pageB', url: 'https://example.org/', webSocketDebuggerUrl:
    'ws://127.0.0.1:' + port + '/devtools/page/pageB' };
  const pages = [{ ...page, id: 'worker', type: 'service_worker' }, { ...page, id: 'chrome', url: 'chrome://newtab' },
    { ...page, id: 'dev', url: 'devtools://test' }, page, other];
  const requests = [], commands = [], logs = [], clients = new Map();
  server.on('request', (req, res) => {
    requests.push(req.url);
    assert.equal(req.method, 'GET');
    assert.equal(req.headers.host, '127.0.0.1:' + port);
    assert.equal(req.url, '/json/list');
    res.setHeader('Connection', 'close');
    if (options.redirect) res.writeHead(302, { Location: 'http://example.invalid/json/list' });
    res.end(JSON.stringify(pages));
  });
  const wss = new WebSocketServer({ server });
  function event(method, params, id = targetId) {
    clients.get(id).send(JSON.stringify({ method, params }));
  }
  function push(data, id = targetId) {
    event('Page.screencastFrame', { data, metadata, sessionId: 17 }, id);
  }
  const received = method => commands.filter(c => c.method === method).map(c => c.params);
  wss.on('connection', (ws, req) => {
    const tab = req.url.split('/').at(-1);
    clients.set(tab, ws);
    ws.on('message', raw => {
      const { id, method, params } = JSON.parse(raw);
      commands.push({ method, params, tab });
      const reply = result => ws.send(JSON.stringify({ id, result }));
      const error = message => ws.send(JSON.stringify({ id, error: { code: -1, message } }));
      if (options.onCommand?.({ id, method, params, tab, reply, error, event, push, received })) return;
      if (method === 'Page.startScreencast') {
        if (options.stream === 'error') return error('unsupported');
        if (options.stream === 'hang') return;
        reply({});
        if (options.stream !== 'silent') push(options.initial ?? jpeg, tab);
      } else if (method === 'Page.captureScreenshot') {
        const n = received(method).length;
        reply({ data: options.capture?.(n) ?? base64('capture-' + n) });
      } else if (method === 'Page.getLayoutMetrics') {
        reply({ cssVisualViewport: { clientWidth: 1024, clientHeight: 768, pageX: 30, pageY: 40, scale: 1 } });
      } else if (method === 'Page.getNavigationHistory') {
        reply({ currentIndex: 2, entries: [{ id: 7 }, { id: 123 }, { id: 180 }] });
      } else if (method === 'Runtime.evaluate') {
        reply({ result: { value: options.elements ?? [] } });
      } else if (method === 'Input.insertText' && options.rejectText) error(params.text);
      else reply({});
    });
  });

  const controller = new AbortController();
  const storedTvs = new Set(options.registeredTvs ?? []);
  const home = new HomeGateway(
    readConfig({
      ...(options.noPhone ? {} : { pairedDeviceId: phone }),
      ...(options.tvDeviceIds && { tvDeviceIds: options.tvDeviceIds }),
      ...(options.browserHandoffTvIds && { browserHandoffTvIds: options.browserHandoffTvIds }),
      ...(options.browserHandoffAllowRelay !== undefined && { browserHandoffAllowRelay: options.browserHandoffAllowRelay }),
      ...(!options.fromEnv && { browserCdpPort: port }),
    }),
    {
      registeredTvs: () => [...storedTvs],
      registerTv: id => storedTvs.add(id),
      revokeTv: id => storedTvs.delete(id),
      close() {},
    },
    undefined,
    undefined,
    undefined,
    options.rootStateDir,
  );
  home.logger = Object.fromEntries(['info', 'warn', 'debug', 'error', 'trace', 'log'].map(key => {
    const log = (...args) => logs.push(args);
    t.mock.method(console, key, log);
    return [key, log];
  }));
  let now = 1797100000000;
  home.now = () => now;
  const methods = new Map();
  registerMethods({ registerGatewayMethod(name, handler) { methods.set(name, handler); } }, () => home);
  async function invoke(methodName, params, extra = {}, context = options.context) {
    let result;
    const client = { connId: 'phone', connectionSignal: controller.signal,
      connect: { role: 'operator', device: { id: phone } }, internal: { authenticatedOperator: true }, ...extra };
    await methods.get(methodName)({ client, context, params, respond(success, body, error) {
      result = success ? body : { error };
    } });
    return result;
  }
  const request = (op, params, extra = {}, context = options.context) =>
    invoke('vivic.browser.handoff.' + op, params, extra, context);
  const frame = (p = {}) => request('frame', { targetId, ...p });
  const takeover = (active = true) => request('takeover', { targetId, active });
  const input = (takeoverToken, data, extra) => request('input', { targetId, takeoverToken, ...data }, extra);
  t.after(async () => {
    await home.close();
    for (const ws of wss.clients) ws.terminate();
    wss.close();
    server.close();
  });
  return { invoke, request, frame, takeover, input, home, controller, methods, advance(ms) { now += ms; },
    event, push, page, pages, received, commands, requests, clients, logs };
}

test('首帧、尺寸与 ACK，长轮询静止不传图，变化和弹窗唤醒，导航后解除提示', async t => {
  const f = await fixture(t);
  const first = await f.frame({ profile: 'openclaw' });
  assert.deepEqual(first, { ...ok, ...metadata, unchanged: false, seq: 1, width: 640, height: 400,
    title: f.page.title, url: f.page.url, jpegBase64: jpeg, takeoverRequired: true, takeoverReason: '需要登录或验证',
    activeTakeover: false });
  assert.deepEqual(f.requests, ['/json/list']);
  assert.deepEqual(f.received('Page.startScreencast'), [
    { format: 'jpeg', quality: 62, maxWidth: 720, maxHeight: 1296, everyNthFrame: 1 },
  ]);
  const start = performance.now();
  const still = await f.frame({ afterSeq: first.seq, waitMs: 50 });
  assert.ok(performance.now() - start >= 40);
  assert.equal(still.unchanged, true);
  assert.equal('jpegBase64' in still, false);
  assert.deepEqual(f.received('Page.screencastFrameAck'), [{ sessionId: 17 }]);
  const changed = f.frame({ afterSeq: first.seq, waitMs: 1000 });
  f.push(base64('next'));
  const second = await changed;
  assert.ok(second.seq > first.seq);
  assert.equal(second.jpegBase64, base64('next'));
  f.event('Page.javascriptDialogOpening', { message: 'private' });
  const dialog = await f.frame({ afterSeq: second.seq });
  assert.equal(dialog.takeoverReason, '页面弹出系统确认框，请在电脑上处理');
  f.event('Page.javascriptDialogClosed', {});
  f.event('Page.frameNavigated', { frame: { id: 'root', url: 'https://example.org/' } });
  await until(() => f.received('Target.getTargetInfo').length);
  const clean = await f.frame({ waitMs: 0 });
  assert.equal(clean.takeoverRequired, false);
  assert.equal(clean.takeoverReason, '');
  assert.equal(f.requests.length, 1);
});

test('页面关闭时只给读请求回退到首个普通页面，空列表返回指定错误', async t => {
  const f = await fixture(t);
  assert.equal((await f.frame({ targetId: 'gone' })).targetId, targetId);
  assert.equal((await f.request('takeover', { targetId: 'gone', active: true })).error.code, 'NO_BROWSER_PAGE');
  f.pages.splice(3);
  assert.deepEqual(await f.frame({ targetId: 'gone' }), { error: {
    code: 'NO_BROWSER_PAGE', message: '当前没有正在运行的浏览器页面',
  } });
});

test('四个方法均拒绝非主人、伪造调用及失效连接，参数白名单在连接前生效', async t => {
  const f = await fixture(t);
  for (const op of ['frame', 'takeover', 'input', 'stop']) {
    for (const extra of [{ connect: { role: 'operator', device: { id: 'b'.repeat(64) } } },
      { internal: { authenticatedOperator: true, syntheticClient: true } }, { invalidated: true }]) {
      assert.equal((await f.request(op, {}, extra)).error.code, 'FORBIDDEN');
    }
  }
  for (const params of [{ targetId: '' }, { targetId: 'a'.repeat(129) }, { profile: '' }, { profile: 5 },
    { afterSeq: -1 }, { afterSeq: 0.2 }, { waitMs: 3001 }, { waitMs: null }, { maxWidth: 319 },
    { maxWidth: 1281 }, { quality: 86 }, { quality: 29 }, { port: 9222 }, { host: 'other' }])
    assert.equal((await f.frame(params)).error.code, 'INVALID_REQUEST');
  assert.equal((await f.takeover(1)).error.code, 'INVALID_REQUEST');
  assert.equal((await f.request('stop', { all: true })).error.code, 'INVALID_REQUEST');
  assert.deepEqual(f.requests, []);
});

test('只用指定本机端口，拒绝非环回、其他端口、凭据、非 WS 和地址混淆', async t => {
  const f = await fixture(t);
  const { port } = new URL(f.page.webSocketDebuggerUrl);
  for (const url of [`ws://192.0.2.1:${port}/`, `ws://localhost:${port}/`, 'ws://127.0.0.1:1/',
    `ws://127.0.0.1:${port}@example.invalid/`, `http://127.0.0.1:${port}/`, `ws://127.1:${port}/`, `ws://[::1]:${port}/`]) {
    f.page.webSocketDebuggerUrl = url;
    assert.equal((await f.frame()).error.code, 'UNAVAILABLE');
  }
  assert.equal(f.clients.size, 0);
  for (const value of ['external', '127.0.0.1:18800', -1, 65536, 1.5])
    assert.equal(plugin.configSchema.safeParse({ browserCdpPort: value }).success, false);
  assert.equal(plugin.configSchema.safeParse({ browserCdpPort: 19223 }).success, true);
});

test('本机页面列表不跟随重定向，环境变量可指定端口', async t => {
  const f = await fixture(t, { fromEnv: true, redirect: true });
  assert.equal((await f.frame()).error.code, 'UNAVAILABLE');
  assert.deepEqual(f.requests, ['/json/list']);
  assert.equal(f.clients.size, 0);
});

test('实验接口报错时取截图，按布局换算坐标，输入后立刻刷新且后续轮询继续更新', async t => {
  const f = await fixture(t, { stream: 'error' });
  const first = await f.frame();
  assert.equal(first.jpegBase64, base64('capture-1'));
  assert.equal(first.deviceWidth, 1024);
  assert.equal(first.deviceHeight, 768);
  assert.equal(first.scrollOffsetY, 40);
  assert.deepEqual(f.received('Page.captureScreenshot'), [{ format: 'jpeg', quality: 62 }]);
  const { takeoverToken } = await f.takeover();
  await until(() => f.received('Page.captureScreenshot').length === 2);
  assert.deepEqual(await f.input(takeoverToken, { kind: 'tap', x: 0.25, y: 0.5 }), ok);
  assert.equal(f.received('Page.captureScreenshot').length, 3);
  assert.deepEqual(f.received('Input.dispatchMouseEvent')[0], { type: 'mouseMoved', x: 256, y: 384 });
  const next = await f.frame({ afterSeq: first.seq });
  assert.equal(next.jpegBase64, base64('capture-3'));
  assert.equal((await f.frame({ afterSeq: next.seq })).jpegBase64, base64('capture-4'));
});

test('1200ms 无首帧即使启动命令无应答也取截图，静止时不重传', async t => {
  const f = await fixture(t, { stream: 'hang', capture: () => jpeg });
  const start = performance.now();
  const first = await f.frame();
  assert.ok(performance.now() - start >= 1150);
  assert.equal(first.jpegBase64, jpeg);
  assert.equal(f.received('Page.captureScreenshot').length, 1);
  const same = await f.frame({ afterSeq: first.seq, waitMs: 100 });
  assert.equal(same.unchanged, true);
  assert.equal('jpegBase64' in same, false);
});

test('超限的帧仍确认并降质重采，512 KiB 恰好可发', async t => {
  const limit = Buffer.alloc(512 * 1024).toString('base64');
  const f = await fixture(t, { initial: oversized, capture: () => limit });
  const first = await f.frame();
  assert.deepEqual(f.received('Page.screencastFrameAck'), [{ sessionId: 17 }]);
  assert.deepEqual(f.received('Page.captureScreenshot'), [{ format: 'jpeg', quality: 30 }]);
  assert.equal(first.jpegBase64?.length, limit.length);
  assert.ok(first.jpegBase64 === limit);
});

test('截图重采仍超限时安全失败，不透传超大帧', async t => {
  const f = await fixture(t, { stream: 'error', capture: () => oversized });
  assert.equal((await f.frame()).error.code, 'UNAVAILABLE');
  assert.deepEqual(f.received('Page.captureScreenshot').map(p => p.quality), [62, 30]);
});

test('接手升档、点击滚动和其他输入的顺序、退出恢复预览并立即吊销，不记录输入明文', async t => {
  const f = await fixture(t);
  await f.frame({ maxWidth: 640, quality: 55 });
  const grant = await f.takeover();
  const { takeoverToken } = grant;
  assert.match(takeoverToken, /^[0-9a-f]{32,}$/);
  assert.deepEqual(grant, { ...ok, active: true, takeoverToken, expiresAtMs: f.home.now() + 120000 });
  await until(() => f.received('Page.startScreencast').length === 2);
  assert.deepEqual(f.received('Page.startScreencast')[1], {
    format: 'jpeg', quality: 74, maxWidth: 900, maxHeight: 1620, everyNthFrame: 1,
  });
  assert.equal((await f.frame({ maxWidth: 640, quality: 55 })).activeTakeover, true);
  const text = '中文验证码-私密-42';
  const results = await Promise.all([{ kind: 'tap', x: 0.25, y: 0.5 },
    { kind: 'scroll', x: 0.375, y: 0.25, deltaX: 15, deltaY: -400 }, { kind: 'text', text },
    { kind: 'key', key: 'Enter' }, { kind: 'back' }, { kind: 'reload' }].map(params => f.input(takeoverToken, params)));
  for (const result of results) assert.deepEqual(result, ok);
  assert.deepEqual(f.received('Input.dispatchMouseEvent'), [
    { type: 'mouseMoved', x: 320, y: 400 },
    { type: 'mousePressed', x: 320, y: 400, button: 'left', clickCount: 1 },
    { type: 'mouseReleased', x: 320, y: 400, button: 'left', clickCount: 1 },
    { type: 'mouseWheel', x: 480, y: 200, deltaX: 15, deltaY: -400 },
  ]);
  assert.deepEqual(f.received('Input.insertText'), [{ text }]);
  assert.deepEqual(f.received('Input.dispatchKeyEvent').map(p => [p.type, p.key]), [['rawKeyDown', 'Enter'], ['keyUp', 'Enter']]);
  assert.equal(f.received('Page.getNavigationHistory').length, 1);
  assert.deepEqual(f.received('Page.navigateToHistoryEntry'), [{ entryId: 123 }]);
  assert.equal(f.received('Page.reload').length, 1);
  assert.ok(!JSON.stringify(f.logs).includes(text));
  assert.deepEqual(await f.takeover(false), { ...ok, active: false });
  assert.equal((await f.input(takeoverToken, { kind: 'reload' })).error.code, 'FORBIDDEN');
  await until(() => f.received('Page.startScreencast').length === 3);
  assert.deepEqual(f.received('Page.startScreencast')[2], f.received('Page.startScreencast')[0]);
});

test('拖拽按设备尺寸扣除顶部偏移，默认按住左键移动八步再松开', async t => {
  const f = await fixture(t);
  const { takeoverToken } = await f.takeover();
  const first = await f.frame();
  f.event('Page.screencastFrame', { data: jpeg, metadata: { ...metadata, offsetTop: 23.6 }, sessionId: 18 });
  await f.frame({ afterSeq: first.seq });
  const start = performance.now();
  assert.deepEqual(await f.input(takeoverToken, { ...drag, fromX: 0.25, fromY: 0.75, toX: 0.75 }), ok);
  assert.ok(performance.now() - start >= 70);
  assert.deepEqual(f.received('Input.dispatchMouseEvent'), [
    { type: 'mouseMoved', x: 320, y: 576 },
    { type: 'mousePressed', x: 320, y: 576, button: 'left', clickCount: 1, buttons: 1 },
    ...Array.from({ length: 8 }, (_, i) => ({
      type: 'mouseMoved', x: 400 + i * 80, y: 504 - i * 72, button: 'left', buttons: 1,
    })),
    { type: 'mouseReleased', x: 960, y: 0, button: 'left', clickCount: 1, buttons: 0 },
  ]);
});

test('拖拽起终点落在同一像素时跳过，不产生误点击', async t => {
  const f = await fixture(t);
  const { takeoverToken } = await f.takeover();
  await f.frame();
  assert.deepEqual(await f.input(takeoverToken, { ...drag, fromX: 0.5, fromY: 0.5, toX: 0.5, toY: 0.5, steps: 4 }), ok);
  assert.deepEqual(f.received('Input.dispatchMouseEvent'), []);
});

test('拖拽中途失去接手权限时在 finally 安全松开鼠标左键', async t => {
  const f = await fixture(t);
  const { takeoverToken } = await f.takeover();
  await f.frame();
  const dragPromise = f.input(takeoverToken, { ...drag, fromX: 0.1, fromY: 0.5, toX: 0.9, toY: 0.5, steps: 12 });
  await until(() => f.received('Input.dispatchMouseEvent').some(e => e.type === 'mousePressed'));
  await f.takeover(false);
  const res = await dragPromise;
  assert.equal(res.error?.code, 'FORBIDDEN');
  const events = f.received('Input.dispatchMouseEvent');
  assert.equal(events[events.length - 1]?.type, 'mouseReleased');
  assert.equal(events[events.length - 1]?.buttons, 0);
});

test('截图模式下两步拖拽不越过最后一个像素，松开后立即刷新', async t => {
  const f = await fixture(t, { stream: 'error' });
  const { takeoverToken } = await f.takeover();
  await f.frame();
  assert.deepEqual(await f.input(takeoverToken, { ...drag, steps: 2 }), ok);
  assert.deepEqual(f.received('Input.dispatchMouseEvent'), [
    { type: 'mouseMoved', x: 0, y: 767 },
    { type: 'mousePressed', x: 0, y: 767, button: 'left', clickCount: 1, buttons: 1 },
    { type: 'mouseMoved', x: 512, y: 384, button: 'left', buttons: 1 },
    { type: 'mouseMoved', x: 1023, y: 0, button: 'left', buttons: 1 },
    { type: 'mouseReleased', x: 1023, y: 0, button: 'left', clickCount: 1, buttons: 0 },
  ]);
  assert.equal(f.received('Page.captureScreenshot').length, 2);
});

test('拖拽拒绝缺失或非法的坐标、非法步数和白名单外字段', async t => {
  const f = await fixture(t);
  const { takeoverToken } = await f.takeover();
  await f.frame();
  for (const key of ['fromX', 'fromY', 'toX', 'toY']) {
    for (const value of [undefined, -0.01, 1.01, NaN, '0.5'])
      assert.equal((await f.input(takeoverToken, { ...drag, [key]: value })).error.code, 'INVALID_REQUEST');
  }
  for (const steps of [1, 21, 2.5, '8', null, Number.MAX_SAFE_INTEGER + 1])
    assert.equal((await f.input(takeoverToken, { ...drag, steps })).error.code, 'INVALID_REQUEST');
  assert.equal((await f.input(takeoverToken, { ...drag, x: 0 })).error.code, 'INVALID_REQUEST');
  assert.deepEqual(f.received('Input.dispatchMouseEvent'), []);
});

test('未授权不能拖拽，撤销接手立即中断拖拽并拒绝旧令牌', async t => {
  const f = await fixture(t);
  await f.frame();
  assert.equal((await f.input(undefined, drag)).error.code, 'FORBIDDEN');
  const { takeoverToken } = await f.takeover();
  assert.equal((await f.input(takeoverToken, drag, { connId: 'other' })).error.code, 'FORBIDDEN');
  assert.deepEqual(f.received('Input.dispatchMouseEvent'), []);
  const pending = f.input(takeoverToken, { ...drag, steps: 20 });
  await until(() => f.received('Input.dispatchMouseEvent').length >= 3);
  await f.takeover(false);
  const sent = f.received('Input.dispatchMouseEvent');
  assert.equal(sent.at(-1).buttons, 1);
  assert.equal((await pending).error.code, 'FORBIDDEN');
  assert.equal((await f.input(takeoverToken, drag)).error.code, 'FORBIDDEN');
  const after = f.received('Input.dispatchMouseEvent');
  assert.deepEqual(after, [
    ...sent,
    { type: 'mouseReleased', x: sent.at(-1).x, y: sent.at(-1).y, button: 'left', clickCount: 1, buttons: 0 },
  ]);
});

test('输入只接受白名单和本连接本页令牌，错误信息不回显敏感原文', async t => {
  const f = await fixture(t, { rejectText: true });
  await f.frame();
  const { takeoverToken } = await f.takeover();
  const reload = { kind: 'reload' };
  for (const token of [undefined, null, '', 'x', '0'.repeat(48)])
    assert.equal((await f.input(token, reload)).error.code, 'FORBIDDEN');
  assert.equal((await f.input(takeoverToken, reload, { connId: 'other' })).error.code, 'FORBIDDEN');
  await f.frame({ targetId: 'pageB' });
  assert.equal((await f.input(takeoverToken, { ...reload, targetId: 'pageB' })).error.code, 'FORBIDDEN');
  for (const p of [{ kind: 'tap', x: 0 }, { kind: 'tap', x: 1.01, y: 0 }, { kind: 'scroll', x: 0, y: 0 },
    { kind: 'scroll', x: 0, y: 0, deltaY: 2001 }, { kind: 'key', key: 'F5' }, { kind: 'text', text: '' },
    { kind: 'text', text: 'a'.repeat(201) }, { kind: 'execute' }, { ...reload, text: 'x' }])
    assert.equal((await f.input(takeoverToken, p)).error.code, 'INVALID_REQUEST');
  assert.equal(f.received('Page.reload').length, 0);
  const text = '保密密码-0234';
  const response = await f.input(takeoverToken, { kind: 'text', text });
  assert.equal(response.error.code, 'UNAVAILABLE');
  assert.ok(!JSON.stringify([response, f.logs]).includes(text));
});

test('每次输入续期 60 秒，空闲 60 秒或断开立刻失效，旧令牌不能复用', async t => {
  const f = await fixture(t);
  await f.frame();
  const { takeoverToken } = await f.takeover();
  const reload = { kind: 'reload' };
  for (const step of [59000, 59000, 5000]) {
    f.advance(step);
    assert.deepEqual(await f.input(takeoverToken, reload), ok);
  }
  f.advance(60000);
  assert.equal((await f.input(takeoverToken, reload)).error.code, 'FORBIDDEN');
  assert.equal((await f.frame()).activeTakeover, false);
  const old = await f.takeover(), next = await f.takeover();
  assert.equal((await f.input(old.takeoverToken, reload)).error.code, 'FORBIDDEN');
  f.advance(120001);
  assert.equal((await f.input(next.takeoverToken, reload)).error.code, 'FORBIDDEN');
  const active = await f.takeover();
  f.controller.abort();
  assert.equal((await f.input(active.takeoverToken, reload, { connectionSignal: new AbortController().signal })).error.code, 'FORBIDDEN');
});

test('单页滚动一秒限 30 次，重新接手不重置限流', async t => {
  const f = await fixture(t);
  await f.frame();
  const { takeoverToken } = await f.takeover();
  const reload = { kind: 'reload' };
  for (let i = 0; i < 30; i++) assert.deepEqual(await f.input(takeoverToken, reload), ok);
  const renewed = await f.takeover();
  f.advance(999);
  assert.equal((await f.input(renewed.takeoverToken, reload)).error.code, 'RATE_LIMITED');
  assert.equal(f.received('Page.reload').length, 30);
  f.advance(1);
  assert.deepEqual(await f.input(renewed.takeoverToken, reload), ok);
});

test('12 秒无轮询自动关流，轮询重新计时，停止时解除长轮询并关闭连接', async t => {
  const f = await fixture(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const first = await f.frame();
  t.mock.timers.tick(11999);
  assert.equal(f.home.browser.sessions.size, 1);
  await f.frame({ afterSeq: first.seq, waitMs: 0 });
  t.mock.timers.tick(11999);
  assert.equal(f.home.browser.sessions.size, 1);
  t.mock.timers.tick(1);
  assert.equal(f.home.browser.sessions.size, 0);
  t.mock.timers.reset();
  await until(() => f.received('Page.stopScreencast').length && f.clients.get(targetId).readyState === 3);
  const again = await f.frame({ afterSeq: first.seq });
  assert.ok(again.seq > first.seq);
  const polling = f.frame({ afterSeq: again.seq, waitMs: 3000 });
  await until(() => f.home.browser.sessions.get(targetId).waiters.size === 1);
  assert.deepEqual(await f.request('stop', { targetId }), { ok: true });
  assert.equal((await polling).error.code, 'UNAVAILABLE');
});

test('单页停止、全部停止和网关关停均释放对应会话和令牌', async t => {
  const f = await fixture(t);
  await f.frame();
  const { takeoverToken } = await f.takeover();
  await f.frame({ targetId: 'pageB' });
  assert.deepEqual(await f.request('stop', { targetId }), { ok: true });
  assert.equal(f.home.browser.sessions.size, 1);
  assert.equal((await f.input(takeoverToken, { kind: 'reload' })).error.code, 'FORBIDDEN');
  assert.deepEqual(await f.request('stop', {}), { ok: true });
  assert.equal(f.home.browser.sessions.size, 0);
  await f.frame();
  await f.home.close();
  assert.equal(f.home.browser.sessions.size, 0);
  assert.equal((await f.frame()).error.code, 'FORBIDDEN');
  await until(() => [...f.clients.values()].every(ws => ws.readyState === 3));
});

test('只读页面内跳转重新判断验证状态，右下角坐标落在设备最后一个像素', async t => {
  const f = await fixture(t);
  const first = await f.frame();
  f.event('Page.navigatedWithinDocument', { frameId: targetId, url: 'https://example.org/home' });
  const clean = await f.frame({ afterSeq: first.seq });
  assert.equal(clean.takeoverRequired, false);
  f.event('Page.navigatedWithinDocument', { frameId: targetId, url: 'https://example.org/checkout' });
  assert.equal((await f.frame({ afterSeq: clean.seq })).takeoverRequired, true);
  const { takeoverToken } = await f.takeover();
  assert.deepEqual(await f.input(takeoverToken, { kind: 'scroll', x: 1, y: 1, deltaY: 2000 }), ok);
  assert.deepEqual(f.received('Input.dispatchMouseEvent'), [
    { type: 'mouseWheel', x: 1279, y: 799, deltaX: 0, deltaY: 2000 },
  ]);
});

test('退出接手取消待签发令牌，浏览器断开后旧令牌不能操作新连接', async t => {
  const f = await fixture(t);
  await f.frame();
  const pending = f.takeover();
  assert.deepEqual(await f.takeover(false), { ...ok, active: false });
  assert.equal((await pending).error.code, 'FORBIDDEN');
  assert.equal((await f.frame()).activeTakeover, false);
  const { takeoverToken } = await f.takeover();
  f.clients.get(targetId).close();
  await until(() => !f.home.browser.sessions.size);
  assert.equal((await f.frame()).activeTakeover, false);
  assert.equal((await f.input(takeoverToken, { kind: 'reload' })).error.code, 'FORBIDDEN');
  assert.deepEqual(f.received('Page.reload'), []);
});

test('停止或关闭网关能取消尚在查找的页面，迟到的请求不能重开连接', async t => {
  const f = await fixture(t);
  const frame = f.frame();
  await f.request('stop', { targetId });
  assert.ok((await frame).error);
  const active = f.takeover();
  await f.home.close();
  assert.ok((await active).error);
  assert.equal(f.home.browser.sessions.size, 0);
  assert.equal(f.home.browser.connecting.size, 0);
  assert.equal(f.clients.size, 0);
});

test('零等待轮询在截图模式仍触发刷新，恢复推帧后不再抓图', async t => {
  const f = await fixture(t, { stream: 'error' });
  const first = await f.frame();
  const poll = await f.frame({ afterSeq: first.seq, waitMs: 0 });
  assert.equal(poll.unchanged, true);
  await until(() => f.received('Page.captureScreenshot').length === 2);
  f.push(jpeg);
  await until(() => f.received('Page.screencastFrameAck').length);
  const fresh = await f.frame();
  assert.equal(fresh.jpegBase64, jpeg);
  assert.equal((await f.frame({ afterSeq: fresh.seq, waitMs: 40 })).unchanged, true);
  assert.equal(f.received('Page.captureScreenshot').length, 2);
});

test('2.3 扩展协议：临时标注锚定帧/滚动/URL/TTL 自动清理，接管硬抢占立即清空并触发 onPreempt', async t => {
  const f = await fixture(t);
  const preempted = [];
  const off = f.home.browser.onPreempt(ev => preempted.push(ev));
  t.after(off);

  // 先切到普通非登录页
  await f.frame();
  f.event('Page.frameNavigated', { frame: { id: 'root', url: 'https://wildframe.tv/search' } });
  await until(() => f.received('Target.getTargetInfo').length);
  const base = await f.frame({ waitMs: 0, includeOverlay: true });
  assert.equal(base.controlState.mode, 'ai');
  assert.equal(base.controlState.pageState, 'ready');
  assert.deepEqual(base.annotations, []);

  // 下发 AI 临时圈选标注
  const stamped = f.home.browser.setAnnotations(targetId, [
    { id: 'c1', kind: 'circle', x: 0.05, y: 0.2, w: 0.35, h: 0.34, label: '4K 官方预告 · 2:18', ttlMs: 3000 },
  ]);
  assert.equal(stamped.length, 1);
  const withAnn = await f.frame({ waitMs: 0, includeOverlay: true });
  assert.equal(withAnn.annotations.length, 1);
  assert.equal(withAnn.annotations[0].label, '4K 官方预告 · 2:18');

  // 滚动位移超过 2px 自动清理过期标注（等新滚动帧抵达）
  f.event('Page.screencastFrame', {
    data: base64('scrolled'),
    metadata: { ...metadata, scrollOffsetY: 160 },
    sessionId: 18,
  });
  const afterScroll = await f.frame({ afterSeq: withAnn.seq, waitMs: 500, includeOverlay: true });
  assert.deepEqual(afterScroll.annotations, []);

  // 重新下发标注，TTL 到期后自动清理
  f.home.browser.setAnnotations(targetId, [
    { id: 'c2', kind: 'callout', x: 0.5, y: 0.2, w: 0.2, h: 0.08, label: '官方通道', ttlMs: 1000 },
  ]);
  assert.equal((await f.frame({ waitMs: 0, includeOverlay: true })).annotations.length, 1);
  f.advance(1000);
  assert.deepEqual((await f.frame({ waitMs: 0, includeOverlay: true })).annotations, []);

  // 重新下发标注，用户接管硬抢占立即清空标注、递增 epoch 并通知 onPreempt
  f.home.browser.setAnnotations(targetId, [
    { id: 'c3', kind: 'arrow', x: 0.35, y: 0.24, w: 0.14, h: 0.05, label: '看这里', ttlMs: 5000 },
  ]);
  const beforeEpoch = (await f.frame({ waitMs: 0, includeOverlay: true })).controlState.epoch;
  const { takeoverToken } = await f.takeover(true);
  const afterTakeover = await f.frame({ waitMs: 0, includeOverlay: true });
  assert.equal(afterTakeover.controlState.mode, 'user');
  assert.ok(afterTakeover.controlState.epoch > beforeEpoch);
  assert.deepEqual(afterTakeover.annotations, []);
  assert.equal(preempted.length, 1);
  assert.equal(preempted[0].reason, 'user_takeover');

  // 接管态禁止 AI 写入新标注
  assert.deepEqual(f.home.browser.setAnnotations(targetId, [
    { id: 'blocked', kind: 'circle', x: 0.1, y: 0.1, w: 0.1, h: 0.1, label: '不应出现' },
  ]), []);

  // 支持 ArrowLeft / ArrowRight，且 verify=true 返回后置核验信号（无变化标记 unconfirmed）
  const leftRes = await f.input(takeoverToken, { kind: 'key', key: 'ArrowLeft', verify: true });
  assert.equal(leftRes.ok, true);
  assert.equal(leftRes.pageState, 'unconfirmed');
  assert.deepEqual(leftRes.changedSignals, []);
  const rightRes = await f.input(takeoverToken, { kind: 'key', key: 'ArrowRight' });
  assert.deepEqual(rightRes, ok);
  assert.ok(f.received('Input.dispatchKeyEvent').some(k => k.key === 'ArrowLeft' && k.windowsVirtualKeyCode === 37));
  assert.ok(f.received('Input.dispatchKeyEvent').some(k => k.key === 'ArrowRight' && k.windowsVirtualKeyCode === 39));
});

test('2.3 扩展协议：只读可交互元素提取、高危确认默认取消与 manual_only 拒绝快捷批准，且保留主手机安全边界', async t => {
  const sampleElements = [
    { id: '#play-btn', label: '播放预告', role: 'button', x: 0.45, y: 0.45, w: 0.12, h: 0.06, risk: 'read' },
    { id: '#share-btn', label: '发送给群', role: 'button', x: 0.6, y: 0.45, w: 0.1, h: 0.06, risk: 'confirm' },
    { id: '#otp', label: '验证码', role: 'input:text', x: 0.4, y: 0.6, w: 0.2, h: 0.05, risk: 'manual_only' },
  ];
  const f = await fixture(t, { elements: sampleElements });

  // 验证 gateway.js 现有安全边界原封不动：非主手机（如电视设备）仍被 FORBIDDEN 拒绝
  const tvDenied = await f.request('frame', { targetId, includeOverlay: true }, {
    connect: { role: 'operator', device: { id: 'registered-tv-device' } },
  });
  assert.equal(tvDenied.error.code, 'FORBIDDEN');

  await f.frame();
  f.event('Page.frameNavigated', { frame: { id: 'root', url: 'https://wildframe.tv/watch/1' } });
  await until(() => f.received('Target.getTargetInfo').length);

  const rich = await f.frame({ waitMs: 0, includeOverlay: true, includeElements: true });
  assert.deepEqual(rich.elements, sampleElements);

  // 先挂 AI 标注，再发起高危确认：必须立刻清空旧标注且默认选择 cancel
  f.home.browser.setAnnotations(targetId, [
    { id: 'hint', kind: 'circle', x: 0.1, y: 0.2, w: 0.2, h: 0.2, label: '预览' },
  ]);
  const req = f.home.browser.requestConfirmation(targetId, {
    id: 'cf-1', action: '发送预告链接', target: '周末观影群（6 人）',
    consequence: '发出后 6 人将立即收到，无法撤回', risk: 'confirm',
  });
  assert.equal(req.defaultChoice, 'cancel');
  const confirming = await f.frame({ waitMs: 0, includeOverlay: true });
  assert.equal(confirming.controlState.mode, 'confirming');
  assert.deepEqual(confirming.annotations, []);
  assert.equal(confirming.pendingConfirmation.defaultChoice, 'cancel');

  // 显式取消
  const cancelled = f.home.browser.resolveConfirmation(targetId, 'cf-1', 'cancel');
  assert.equal(cancelled.choice, 'cancel');

  // manual_only（验证码/登录/付款）严禁通过 approve 放行
  f.home.browser.requestConfirmation(targetId, {
    id: 'cf-otp', action: '输入验证码', target: 'wildframe.tv 登录页',
    consequence: '涉及账号安全，需本人完成验证', risk: 'manual_only',
  });
  assert.throws(
    () => f.home.browser.resolveConfirmation(targetId, 'cf-otp', 'approve'),
    err => err.code === 'MANUAL_REQUIRED',
  );
  // 导航切页后未决确认自动作废，不能拿旧确认 id 审批
  f.event('Page.frameNavigated', { frame: { id: 'root', url: 'https://wildframe.tv/other' } });
  await until(() => f.received('Target.getTargetInfo').length >= 2);
  assert.throws(
    () => f.home.browser.resolveConfirmation(targetId, 'cf-otp', 'cancel'),
    err => err.code === 'CONFLICT',
  );
});

test('2.3 帧竞态回归：重配置基线帧、旧/迟到帧、仅新帧无目标变化、目标不匹配、并发与连续输入均不得误报已确认', async t => {
  let step = 'idle';
  let holdFirstTapReply = null;
  let tapCount = 0;
  let seqTick = 100;
  const f = await fixture(t, {
    onCommand({ method, params, tab, reply, event }) {
      // 1) 慢重配置基线帧：takeover 的 startScreencast 先应答，把重配置基线帧延迟到 keyUp 时才送到
      if (step === 'delayed_reconfigure' && method === 'Page.startScreencast') {
        reply({});
        return true;
      }
      if (step === 'delayed_reconfigure' && method === 'Input.dispatchKeyEvent' && params.type === 'keyUp') {
        event('Page.screencastFrame', {
          data: base64('reconfigure-900px'),
          metadata: { ...metadata, scrollOffsetY: 320, timestamp: 1001.0 },
          sessionId: ++seqTick,
        }, tab);
        reply({});
        return true;
      }
      // 2) 迟到帧在首个输入命令 rawKeyDown 应答前抵达
      if (step === 'late_before_ack' && method === 'Input.dispatchKeyEvent' && params.type === 'rawKeyDown') {
        event('Page.screencastFrame', {
          data: base64('late-in-flight'),
          metadata: { ...metadata, scrollOffsetY: 480, timestamp: 1002.0 },
          sessionId: ++seqTick,
        }, tab);
        reply({});
        return true;
      }
      // 3) 旧时间戳帧在输入应答后抵达（timestamp <= baseline 1005.0）
      if (step === 'stale_timestamp' && method === 'Input.dispatchKeyEvent' && params.type === 'keyUp') {
        event('Page.screencastFrame', {
          data: base64('stale-ts-frame'),
          metadata: { ...metadata, scrollOffsetY: 600, timestamp: 1004.5 },
          sessionId: ++seqTick,
        }, tab);
        reply({});
        return true;
      }
      // 4) 仅收到新画面帧（背景动画/时钟），无 url/scroll/dialog 目标变化
      if (step === 'frame_only' && method === 'Input.dispatchKeyEvent' && params.type === 'keyUp') {
        event('Page.screencastFrame', {
          data: base64('background-animation-tick'),
          metadata: { ...metadata, scrollOffsetY: 480, timestamp: 1006.0 },
          sessionId: ++seqTick,
        }, tab);
        reply({});
        return true;
      }
      // 5a) 向下滚动请求但页面反向滚（方向不符）
      if (step === 'wrong_scroll_dir' && method === 'Input.dispatchMouseEvent' && params.type === 'mouseWheel') {
        reply({});
        event('Page.screencastFrame', {
          data: base64('wrong-dir-scroll'),
          metadata: { ...metadata, scrollOffsetY: 380, timestamp: 1007.0 },
          sessionId: ++seqTick,
        }, tab);
        return true;
      }
      // 5b) 点击期待跳转到 /watch/1，但页面跳去了 /ads（目标 URL 不符）
      if (step === 'wrong_url' && method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') {
        event('Page.frameNavigated', { frame: { id: 'root', url: 'https://wildframe.tv/ads' } }, tab);
        reply({});
        return true;
      }
      // 6) 并发输入：挂起第一次点击，待第二个输入入队后再一起放行并触发导航
      if (step === 'concurrent' && method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed') {
        tapCount += 1;
        if (tapCount === 1) {
          holdFirstTapReply = () => {
            reply({});
            event('Page.frameNavigated', { frame: { id: 'root', url: 'https://wildframe.tv/watch/1' } }, tab);
          };
          return true;
        }
      }
      // 7a) 连续输入：第一次输入的迟到导航在第二次输入 rawKeyDown 应答前抵达
      if (step === 'seq_late_nav' && method === 'Input.dispatchKeyEvent' && params.type === 'rawKeyDown') {
        event('Page.frameNavigated', { frame: { id: 'root', url: 'https://wildframe.tv/from-input-1' } }, tab);
        reply({});
        return true;
      }
      // 7b) 连续输入：第一次滚动的迟到帧在第二次点击后抵达，但第二次点击要求 url=/watch/2
      if (step === 'seq_wrong_signal' && method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') {
        event('Page.screencastFrame', {
          data: base64('late-scroll-from-input-1'),
          metadata: { ...metadata, scrollOffsetY: 700, timestamp: 1009.0 },
          sessionId: ++seqTick,
        }, tab);
        reply({});
        return true;
      }
      return false;
    },
  });

  // 初始化到普通页面
  await f.frame();
  f.event('Page.frameNavigated', { frame: { id: 'root', url: 'https://wildframe.tv/search' } });
  await until(() => f.received('Target.getTargetInfo').length >= 1);

  // 场景 1：慢重配置基线帧（甚至晚于 rawKeyDown 应答才到达）不得误报已确认
  step = 'delayed_reconfigure';
  const { takeoverToken } = await f.takeover(true);
  const r1 = await f.input(takeoverToken, { kind: 'key', key: 'ArrowLeft', verify: true });
  assert.equal(r1.confirmed, false);
  assert.equal(r1.frameUpdated, false);
  assert.equal(r1.pageState, 'unconfirmed');
  assert.deepEqual(r1.changedSignals, []);

  // 场景 2：迟到帧在 rawKeyDown 应答前到达 -> 不得误报已确认
  step = 'late_before_ack';
  const r2 = await f.input(takeoverToken, { kind: 'key', key: 'ArrowLeft', verify: true });
  assert.equal(r2.confirmed, false);
  assert.equal(r2.frameUpdated, false);
  assert.equal(r2.pageState, 'unconfirmed');
  assert.deepEqual(r2.changedSignals, []);

  // 先建立基线帧时间戳 1005.0（scrollOffsetY=480）
  step = 'idle';
  f.event('Page.screencastFrame', {
    data: base64('baseline-1005'),
    metadata: { ...metadata, scrollOffsetY: 480, timestamp: 1005.0 },
    sessionId: ++seqTick,
  });
  await f.frame({ afterSeq: r2.postSeq, waitMs: 500 });

  // 场景 3：旧时间戳帧（1004.5 <= 1005.0）即使在应答后到达 -> 不得误报已确认
  step = 'stale_timestamp';
  const r3 = await f.input(takeoverToken, { kind: 'key', key: 'ArrowRight', verify: true });
  assert.equal(r3.confirmed, false);
  assert.equal(r3.frameUpdated, false);
  assert.equal(r3.pageState, 'unconfirmed');
  assert.deepEqual(r3.changedSignals, []);

  // 场景 4：仅收到新帧（像素变化，无 url/scroll/dialog 目标变化）-> 最多标记 frameUpdated，必须保留 unconfirmed
  step = 'frame_only';
  const r4 = await f.input(takeoverToken, { kind: 'key', key: 'Enter', verify: true });
  assert.equal(r4.frameUpdated, true);
  assert.equal(r4.confirmed, false);
  assert.equal(r4.ambiguous, 'frame_only');
  assert.equal(r4.pageState, 'unconfirmed');
  assert.deepEqual(r4.changedSignals, ['frame']);

  // 场景 5a：向下滚动但页面实际向上滚 -> 方向不符，不得确认
  step = 'wrong_scroll_dir';
  const r5a = await f.input(takeoverToken, { kind: 'scroll', x: 0.5, y: 0.5, deltaY: 200, verify: true });
  assert.equal(r5a.confirmed, false);
  assert.equal(r5a.ambiguous, 'target_mismatch');
  assert.equal(r5a.pageState, 'unconfirmed');

  // 场景 5b：期待跳转到 /watch/1，但页面跳到 /ads -> 目标 URL 不符，不得确认
  step = 'wrong_url';
  const r5b = await f.input(takeoverToken, {
    kind: 'tap', x: 0.4, y: 0.4, verify: true, expect: { kind: 'url', urlIncludes: '/watch/1' },
  });
  assert.equal(r5b.confirmed, false);
  assert.equal(r5b.ambiguous, 'target_mismatch');
  assert.equal(r5b.pageState, 'unconfirmed');

  // 场景 6：并发重叠输入 -> 即使期间发生匹配导航，两条输入均标记 concurrent_input 且保持 unconfirmed
  step = 'concurrent';
  const pA = f.input(takeoverToken, {
    kind: 'tap', x: 0.3, y: 0.3, verify: true, expect: { kind: 'url', urlIncludes: '/watch/1' },
  });
  await until(() => Boolean(holdFirstTapReply));
  const pB = f.input(takeoverToken, { kind: 'key', key: 'Enter', verify: true });
  holdFirstTapReply();
  const [r6a, r6b] = await Promise.all([pA, pB]);
  assert.equal(r6a.confirmed, false);
  assert.equal(r6a.ambiguous, 'concurrent_input');
  assert.equal(r6a.pageState, 'unconfirmed');
  assert.equal(r6b.confirmed, false);
  assert.equal(r6b.ambiguous, 'concurrent_input');
  assert.equal(r6b.pageState, 'unconfirmed');

  // 场景 7a：连续输入中前一次输入的迟到导航在本次 rawKeyDown 应答前到达 -> 不得误报本次确认
  step = 'seq_late_nav';
  const r7a = await f.input(takeoverToken, { kind: 'key', key: 'Enter', verify: true });
  assert.equal(r7a.confirmed, false);
  assert.equal(r7a.pageState, 'unconfirmed');
  assert.deepEqual(r7a.changedSignals, []);

  // 场景 7b：连续输入中前一次滚动的迟到帧落入本次期待导航的点击 -> 信号不匹配目标，不得确认
  step = 'seq_wrong_signal';
  const r7b = await f.input(takeoverToken, {
    kind: 'tap', x: 0.5, y: 0.5, verify: true, expect: { kind: 'url', urlIncludes: '/watch/2' },
  });
  assert.equal(r7b.confirmed, false);
  assert.equal(r7b.ambiguous, 'target_mismatch');
  assert.equal(r7b.pageState, 'unconfirmed');

  // 参数校验：未开 verify 不许传 expect，非法 expect 拒绝
  assert.equal((await f.input(takeoverToken, { kind: 'key', key: 'Enter', expect: 'url' })).error.code, 'INVALID_REQUEST');
  assert.equal((await f.input(takeoverToken, { kind: 'key', key: 'Enter', verify: true, expect: 'frame' })).error.code, 'INVALID_REQUEST');
  assert.equal((await f.input(takeoverToken, { kind: 'key', key: 'Enter', verify: true, expect: { kind: 'scroll', direction: 'diag' } })).error.code, 'INVALID_REQUEST');
});

test('2.3 帧竞态回归：目标后置条件明确满足时才确认（滚动方向、目标导航、弹窗状态）', async t => {
  let mode = 'idle';
  let seqTick = 200;
  const f = await fixture(t, {
    onCommand({ method, params, tab, reply, event }) {
      if (mode === 'scroll_ok' && method === 'Input.dispatchMouseEvent' && params.type === 'mouseWheel') {
        reply({});
        event('Page.screencastFrame', {
          data: base64('scrolled-down-ok'),
          metadata: { ...metadata, scrollOffsetY: 260, timestamp: 2001.0 },
          sessionId: ++seqTick,
        }, tab);
        return true;
      }
      if (mode === 'nav_ok' && method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') {
        event('Page.frameNavigated', { frame: { id: 'root', url: 'https://wildframe.tv/watch/1' } }, tab);
        reply({});
        return true;
      }
      if (mode === 'dialog_ok' && method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') {
        event('Page.javascriptDialogOpening', { message: 'confirm?' }, tab);
        reply({});
        return true;
      }
      return false;
    },
  });

  await f.frame();
  f.event('Page.frameNavigated', { frame: { id: 'root', url: 'https://wildframe.tv/search' } });
  await until(() => f.received('Target.getTargetInfo').length >= 1);
  const { takeoverToken } = await f.takeover(true);

  // 1) 向下滚动且真实向下位移（scrollOffsetY 12 -> 260）-> confirmed=true, pageState='ready'
  mode = 'scroll_ok';
  const sRes = await f.input(takeoverToken, { kind: 'scroll', x: 0.5, y: 0.5, deltaY: 240, verify: true });
  assert.equal(sRes.confirmed, true);
  assert.equal(sRes.frameUpdated, true);
  assert.equal(sRes.pageState, 'ready');
  assert.ok(sRes.changedSignals.includes('scroll'));

  // 2) 点击并命中目标 URL（/watch/1）-> confirmed=true, pageState='ready'
  mode = 'nav_ok';
  const nRes = await f.input(takeoverToken, {
    kind: 'tap', x: 0.45, y: 0.45, verify: true, expect: { kind: 'url', urlIncludes: '/watch/1' },
  });
  assert.equal(nRes.confirmed, true);
  assert.equal(nRes.pageState, 'ready');
  assert.ok(nRes.changedSignals.includes('url'));

  // 3) 点击触发系统弹窗且期待 dialog open=true -> confirmed=true, pageState='dialog'
  mode = 'dialog_ok';
  const dRes = await f.input(takeoverToken, {
    kind: 'tap', x: 0.6, y: 0.45, verify: true, expect: { kind: 'dialog', open: true },
  });
  assert.equal(dRes.confirmed, true);
  assert.equal(dRes.pageState, 'dialog');
  assert.ok(dRes.changedSignals.includes('dialog'));
});

test('Phase-1 最小权限基线（默认拒绝、显式白名单、家庭直连、动作子集、手机硬抢占与撤销吊销；不含 confirm.resolve）', async t => {
  const tvAllowed = '1'.repeat(64);
  const tvOtherRegistered = '2'.repeat(64);
  const tvUnregistered = '3'.repeat(64);
  const lanCtx = { getRuntimeConfig: () => ({ gateway: { trustedProxies: [] } }) };
  const proxyCtx = { getRuntimeConfig: () => ({ gateway: { trustedProxies: ['192.168.1.20'] } }) };
  const tvClient = (id, ip = '192.168.1.20', extra = {}) => ({
    connId: 'tv-' + id.slice(0, 6),
    clientIp: ip,
    webSocket: { _socket: { remoteAddress: ip } },
    connect: { role: 'operator', device: { id } },
    internal: { authenticatedOperator: true, ...extra.internal },
    ...extra,
  });

  // 配置校验：browserHandoffTvIds 不得包含主人手机 ID，且不含 confirm.resolve RPC
  assert.throws(() => readConfig({ pairedDeviceId: phone, browserHandoffTvIds: [phone] }));
  assert.equal(plugin.configSchema.safeParse({ browserHandoffTvIds: [tvAllowed] }).success, true);
  assert.equal(plugin.configSchema.safeParse({ browserHandoffTvIds: ['not-hex'] }).success, false);

  // 1) 默认空配置（未填 browserHandoffTvIds）：已登记直连局域网电视一律 FORBIDDEN 且零 CDP 连接
  const fDefault = await fixture(t, { registeredTvs: [tvAllowed] });
  assert.equal(fDefault.methods.has('vivic.browser.handoff.confirm.resolve'), false);
  for (const op of ['frame', 'takeover', 'input', 'stop', 'guide']) {
    const body = op === 'guide' ? { targetId, question: '播放按钮在哪' } : { targetId };
    assert.equal((await fDefault.request(op, body, tvClient(tvAllowed), lanCtx)).error.code, 'FORBIDDEN');
  }
  assert.deepEqual(fDefault.requests, []);

  // 2) 未绑定主手机（noPhone）：即使电视在白名单内也一律 FORBIDDEN
  const fNoPhone = await fixture(t, { noPhone: true, registeredTvs: [tvAllowed], browserHandoffTvIds: [tvAllowed] });
  assert.equal((await fNoPhone.request('frame', { targetId }, tvClient(tvAllowed), lanCtx)).error.code, 'FORBIDDEN');
  assert.deepEqual(fNoPhone.requests, []);

  // 3) 开启白名单：正例（白名单已登记直连局域网电视）与全量反例
  const f = await fixture(t, {
    registeredTvs: [tvAllowed, tvOtherRegistered],
    browserHandoffTvIds: [tvAllowed, tvUnregistered],
  });

  // 反例：已登记但不在白名单 / 在白名单但未登记 / 公网 IP / trustedProxies / remoteControlUiIngress / 公网中继 peerKey / 缺 context
  assert.equal((await f.request('frame', { targetId }, tvClient(tvOtherRegistered), lanCtx)).error.code, 'FORBIDDEN');
  assert.equal((await f.request('frame', { targetId }, tvClient(tvUnregistered), lanCtx)).error.code, 'FORBIDDEN');
  assert.equal((await f.request('frame', { targetId }, tvClient(tvAllowed, '203.0.113.10'), lanCtx)).error.code, 'FORBIDDEN');
  assert.equal((await f.request('frame', { targetId }, tvClient(tvAllowed, '192.168.1.20'), proxyCtx)).error.code, 'FORBIDDEN');
  assert.equal((await f.request('frame', { targetId }, tvClient(tvAllowed, '192.168.1.20', { remoteControlUiIngress: true }), lanCtx)).error.code, 'FORBIDDEN');
  assert.equal((await f.request('frame', { targetId }, tvClient(tvAllowed, '192.168.1.20', { internal: { openclawIdPeerKey: 'relay' } }), lanCtx)).error.code, 'FORBIDDEN');
  assert.equal((await f.request('frame', { targetId }, tvClient(tvAllowed), undefined)).error.code, 'FORBIDDEN');
  // 反例：白名单电视越权调用非浏览器接口继续 FORBIDDEN
  assert.equal((await f.invoke('vivic.tv.state.get', {}, tvClient(tvAllowed), lanCtx)).error.code, 'FORBIDDEN');
  assert.equal((await f.invoke('vivic.meeting.list', {}, tvClient(tvAllowed), lanCtx)).error.code, 'FORBIDDEN');
  assert.deepEqual(f.requests, []);

  // 正例与 B1/B2 回归：/login 页或存在 pendingConfirmation 时，电视连 takeover 都被 MANUAL_REQUIRED 拦住（无法借接管清掉门控）
  const tvC = tvClient(tvAllowed);
  const first = await f.request('frame', { targetId, includeOverlay: true }, tvC, lanCtx);
  assert.equal(first.ok, true);
  assert.equal(first.controlState.pageState, 'login_required');
  assert.equal((await f.request('takeover', { targetId, active: true }, tvC, lanCtx)).error.code, 'MANUAL_REQUIRED');

  // 切回普通页后：若页面存在 manual_only 待确认门控，电视仍不能通过 takeover 清除门控
  f.event('Page.frameNavigated', { frame: { id: 'root', url: 'https://wildframe.tv/search' } });
  await until(() => f.received('Target.getTargetInfo').length >= 1);
  f.home.browser.requestConfirmation(targetId, {
    id: 'cf-otp-b1', action: '输入弹窗验证码', target: '站内校验框',
    consequence: '涉及账号安全，须人工处理', risk: 'manual_only',
  });
  assert.equal((await f.request('takeover', { targetId, active: true }, tvC, lanCtx)).error.code, 'MANUAL_REQUIRED');
  assert.equal(f.home.browser.sessions.get(targetId).pendingConfirmation?.id, 'cf-otp-b1', '电视尝试接管不得清除 manual_only 待确认门控');
  f.home.browser.resolveConfirmation(targetId, 'cf-otp-b1', 'cancel');

  // 普通页无门控时：允许接管与导航/点击/滚动子集，禁止 text 与 drag
  const tvGrant = await f.request('takeover', { targetId, active: true }, tvC, lanCtx);
  assert.equal(tvGrant.ok, true);
  assert.equal(
    (await f.request('input', { targetId, takeoverToken: tvGrant.takeoverToken, kind: 'text', text: 'secret-otp' }, tvC, lanCtx)).error.code,
    'FORBIDDEN',
  );
  assert.equal(
    (await f.request('input', { targetId, takeoverToken: tvGrant.takeoverToken, ...drag }, tvC, lanCtx)).error.code,
    'FORBIDDEN',
  );
  assert.equal(f.received('Input.insertText').length, 0);
  assert.equal(f.received('Input.dispatchMouseEvent').length, 0);

  assert.deepEqual(
    await f.request('input', { targetId, takeoverToken: tvGrant.takeoverToken, kind: 'key', key: 'ArrowRight' }, tvC, lanCtx),
    ok,
  );
  assert.deepEqual(
    await f.request('input', { targetId, takeoverToken: tvGrant.takeoverToken, kind: 'tap', x: 0.5, y: 0.5 }, tvC, lanCtx),
    ok,
  );

  // 电视持令牌期间若页面跳到登录页，后续电视输入立刻被 MANUAL_REQUIRED 拦住
  f.event('Page.frameNavigated', { frame: { id: 'root', url: 'https://wildframe.tv/reset-password?token=abc' } });
  await until(() => f.received('Target.getTargetInfo').length >= 2);
  assert.equal(
    (await f.request('input', { targetId, takeoverToken: tvGrant.takeoverToken, kind: 'key', key: 'Enter' }, tvC, lanCtx)).error.code,
    'MANUAL_REQUIRED',
  );
  f.event('Page.frameNavigated', { frame: { id: 'root', url: 'https://wildframe.tv/search' } });
  await until(() => f.received('Target.getTargetInfo').length >= 3);

  // 4) 主手机接管硬抢占：立刻吊销电视令牌；手机接管期间电视不能接管/看帧（CONFLICT）、不能撤销或 stop 手机会话
  const phoneGrant = await f.takeover(true);
  assert.equal(
    (await f.request('input', { targetId, takeoverToken: tvGrant.takeoverToken, kind: 'reload' }, tvC, lanCtx)).error.code,
    'FORBIDDEN',
  );
  assert.equal((await f.request('frame', { targetId }, tvC, lanCtx)).error.code, 'CONFLICT');
  assert.equal((await f.request('takeover', { targetId, active: true }, tvC, lanCtx)).error.code, 'CONFLICT');
  await f.request('takeover', { targetId, active: false }, tvC, lanCtx);
  await f.request('stop', { targetId }, tvC, lanCtx);
  assert.deepEqual(await f.input(phoneGrant.takeoverToken, { kind: 'reload' }), ok);

  // 5) 手机退出接管后电视重新接管，再由手机调用 vivic.tv.pair.revoke 立刻吊销电视及旧令牌
  await f.takeover(false);
  const tvGrant2 = await f.request('takeover', { targetId, active: true }, tvC, lanCtx);
  assert.equal(tvGrant2.ok, true);
  assert.deepEqual(await f.invoke('vivic.tv.pair.revoke', { tvId: tvAllowed }), { ok: true });
  assert.equal(
    (await f.request('input', { targetId, takeoverToken: tvGrant2.takeoverToken, kind: 'reload' }, tvC, lanCtx)).error.code,
    'FORBIDDEN',
  );
  assert.equal((await f.request('frame', { targetId }, tvC, lanCtx)).error.code, 'FORBIDDEN');
});

test('跨网自有中继模式（browserHandoffAllowRelay）：逐连接核验本机 vivic-relay 端口、锁死中继地址来源，拒绝其他回环代理与地址注入', async t => {
  const tvAllowed = '4'.repeat(64);
  const tvOther = '5'.repeat(64);
  const tunnelId = 'eb103507ba8a1e7de3ebc719';
  const relayUrl = `wss://vivic.example.com/r/${tunnelId}`;
  const stateDir = mkdtempSync(join(tmpdir(), 'vivic-relay-tv-test-'));
  const RELAY_SYM = Symbol.for('vivic.relay.runtime');
  const prevRuntime = globalThis[RELAY_SYM];
  t.after(() => {
    if (prevRuntime === undefined) delete globalThis[RELAY_SYM];
    else globalThis[RELAY_SYM] = prevRuntime;
    rmSync(stateDir, { recursive: true, force: true });
  });

  // B2 地址交叉校验反例：恶意域名、tunnelId 不匹配、CGNAT/0.0.0.0/::ffff:、缺失/畸形 status.json 全部拒绝
  const { validateRelayPublicUrl, readConnectedRelayUrl } = await import('../lib/devices.js');
  assert.equal(validateRelayPublicUrl(relayUrl, tunnelId), relayUrl);
  assert.equal(validateRelayPublicUrl(`wss://evil.example/r/${tunnelId}`, tunnelId), undefined);
  assert.equal(validateRelayPublicUrl('wss://vivic.example.com/r/other123456789', tunnelId), undefined);
  assert.equal(validateRelayPublicUrl(`wss://100.64.0.1/r/${tunnelId}`, tunnelId, 'wss://100.64.0.1/r'), undefined);
  assert.equal(validateRelayPublicUrl(`wss://0.0.0.0/r/${tunnelId}`, tunnelId, 'wss://0.0.0.0/r'), undefined);
  assert.equal(validateRelayPublicUrl(`wss://[::ffff:127.0.0.1]/r/${tunnelId}`, tunnelId, 'wss://[::ffff:127.0.0.1]/r'), undefined);
  delete globalThis[RELAY_SYM];
  assert.equal(readConnectedRelayUrl(stateDir), undefined);
  mkdirSync(join(stateDir, 'vivic-relay'), { recursive: true });
  writeFileSync(join(stateDir, 'vivic-relay', 'status.json'), '{bad-json');
  assert.equal(readConnectedRelayUrl(stateDir), undefined);

  // 注入进程内 vivic-relay 运行态（逐连接 loopbackAddr|port 集合）
  const activeEndpoints = new Set(['127.0.0.1|54321', '127.0.0.1|54322']);
  globalThis[RELAY_SYM] = { connected: true, tunnelId, publicUrl: relayUrl, activeEndpoints };

  const relayCtx = { getRuntimeConfig: () => ({ gateway: { trustedProxies: ['127.0.0.1', '::1'] } }) };
  const relayTvClient = (id, peer = '127.0.0.1', remotePort = 54321, extra = {}) => ({
    connId: 'tv-relay-' + id.slice(0, 6),
    clientIp: '198.51.100.42',
    webSocket: { _socket: { remoteAddress: peer, remotePort } },
    connect: { role: 'operator', device: { id } },
    internal: { authenticatedOperator: true, ...extra.internal },
    ...extra,
  });

  // 1) 未开启 browserHandoffAllowRelay 时，即使走已登记中继端口也一律 FORBIDDEN
  const fOff = await fixture(t, {
    registeredTvs: [tvAllowed],
    browserHandoffTvIds: [tvAllowed],
    rootStateDir: stateDir,
  });
  assert.equal((await fOff.request('frame', { targetId }, relayTvClient(tvAllowed), relayCtx)).error.code, 'FORBIDDEN');

  // 2) 开启 browserHandoffAllowRelay 后，逐连接核验 (loopbackAddr|port) 属于本机 vivic-relay
  const f = await fixture(t, {
    registeredTvs: [tvAllowed, tvOther],
    browserHandoffTvIds: [tvAllowed],
    browserHandoffAllowRelay: true,
    rootStateDir: stateDir,
  });

  // B1 核心反例：来自同机另一回环代理（端口不在集合中、或同端口但不同回环地址 ::1）一律 FORBIDDEN
  assert.equal((await f.request('frame', { targetId }, relayTvClient(tvAllowed, '127.0.0.1', 61111), relayCtx)).error.code, 'FORBIDDEN');
  assert.equal((await f.request('frame', { targetId }, relayTvClient(tvAllowed, '::ffff:127.0.0.1', 61111), relayCtx)).error.code, 'FORBIDDEN');
  assert.equal((await f.request('frame', { targetId }, relayTvClient(tvAllowed, '::1', 54321), relayCtx)).error.code, 'FORBIDDEN');
  assert.equal((await f.request('frame', { targetId }, relayTvClient(tvOther), relayCtx)).error.code, 'FORBIDDEN');
  assert.equal((await f.request('frame', { targetId }, relayTvClient(tvAllowed, '203.0.113.10', 54321), relayCtx)).error.code, 'FORBIDDEN');
  assert.equal((await f.request('frame', { targetId }, relayTvClient(tvAllowed, '192.168.1.20', 54321), { getRuntimeConfig: () => ({ gateway: { trustedProxies: ['192.168.1.20'] } }) })).error.code, 'FORBIDDEN');
  assert.equal((await f.request('frame', { targetId }, relayTvClient(tvAllowed, '127.0.0.1', 54321, { remoteControlUiIngress: true }), relayCtx)).error.code, 'FORBIDDEN');
  assert.equal((await f.request('frame', { targetId }, relayTvClient(tvAllowed, '127.0.0.1', 54321, { internal: { openclawIdPeerKey: 'oc-id' } }), relayCtx)).error.code, 'FORBIDDEN');
  globalThis[RELAY_SYM].connected = false;
  assert.equal((await f.request('frame', { targetId }, relayTvClient(tvAllowed), relayCtx)).error.code, 'FORBIDDEN');
  globalThis[RELAY_SYM].connected = true;

  // 正例：中继在线且端口属于 vivic-relay（含 ::ffff:127.0.0.1 映射）时，白名单跨网电视可拉帧、普通页接管、导航点击，依然禁 text/drag 与敏感页接管
  const tvC = relayTvClient(tvAllowed, '::ffff:127.0.0.1', 54321);
  const first = await f.request('frame', { targetId, includeOverlay: true }, tvC, relayCtx);
  assert.equal(first.ok, true);
  assert.equal((await f.request('takeover', { targetId, active: true }, tvC, relayCtx)).error.code, 'MANUAL_REQUIRED');

  f.event('Page.frameNavigated', { frame: { id: 'root', url: 'https://wildframe.tv/search' } });
  await until(() => f.received('Target.getTargetInfo').length >= 1);
  const grant = await f.request('takeover', { targetId, active: true }, tvC, relayCtx);
  assert.equal(grant.ok, true);
  assert.equal((await f.request('input', { targetId, takeoverToken: grant.takeoverToken, kind: 'text', text: 'nope' }, tvC, relayCtx)).error.code, 'FORBIDDEN');
  assert.deepEqual(await f.request('input', { targetId, takeoverToken: grant.takeoverToken, kind: 'key', key: 'ArrowRight' }, tvC, relayCtx), ok);

  // 3) 跨网扫码配对：主人手机经已核验 vivic-relay 端口调 vivic.tv.pair.create 时，下发校验后的本地配置中继地址
  const lanPin = 'a'.repeat(64);
  const lanSetup = Buffer.from(JSON.stringify({ url: 'wss://192.168.1.9:18789', bootstrapToken: 'bt-relay-1', tlsFingerprint: lanPin })).toString('base64url');
  const { TvPairing } = await import('../lib/devices.js');
  f.home.devices = new TvPairing(async method => {
    if (method === 'device.pair.list') return { paired: [{ deviceId: phone, role: 'operator', scopes: ['operator.admin'], tokens: [{ role: 'operator', scopes: ['operator.admin'] }] }] };
    if (method === 'device.pair.setupCode') return { access: 'limited', gatewayUrl: 'wss://192.168.1.9:18789', urlSource: 'gateway.bind=lan', setupCode: lanSetup };
    throw new Error('unexpected rpc ' + method);
  }, () => new Set(['wss://192.168.1.9:18789']));

  const remotePhone = {
    connId: 'phone-remote',
    clientIp: '198.51.100.88',
    webSocket: { _socket: { remoteAddress: '127.0.0.1', remotePort: 54322 } },
    connect: { role: 'operator', device: { id: phone } },
    internal: { authenticatedOperator: true },
  };
  const issued = await f.invoke('vivic.tv.pair.create', { nonce: 'n1', tvId: tvAllowed }, remotePhone, {
    ...relayCtx,
    gatewayTlsFingerprint: lanPin,
  });
  assert.equal(issued.url, relayUrl);
  assert.equal(issued.tlsFingerprintSha256, undefined);
  const decoded = JSON.parse(Buffer.from(issued.setupCode, 'base64url').toString('utf8'));
  assert.deepEqual(decoded, { url: relayUrl, bootstrapToken: 'bt-relay-1' });
});
