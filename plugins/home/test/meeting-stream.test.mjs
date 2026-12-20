import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { registerHome } from '../index.js';
import { BailianMeetingAsr, meetingAsrKey } from '../lib/live-bailian-asr.js';
import { hostFunction } from '../test-support/host.mjs';

const createEvents = await hostFunction('gateway-events', 'createPluginServiceGatewayEvents');
const phone = 'd'.repeat(64);
const meetingId = 'live_100ms';
const data = length => Buffer.alloc(length, 1).toString('base64');
const next = () => new Promise(resolve => setImmediate(resolve));

class Socket extends EventEmitter {
  sent = [];
  bufferedAmount = 0;
  send(frame) { this.sent.push(typeof frame === 'string' ? JSON.parse(frame) : frame); }
  reply(event, sentence, task_id = this.sent[0]?.header.task_id) {
    this.emit('message', Buffer.from(JSON.stringify({ header: { task_id, event }, payload: { output: { sentence } } })), false);
  }
  ready() { this.emit('open'); this.reply('task-started'); }
  close() { this.closed = true; this.emit('close'); }
  terminate() { this.terminated = true; this.close(); }
}

function fixture(t, config = { env: { vars: { DASHSCOPE_API_KEY: 'offline-key' } } },
  { directed = true, meetingAsrMode = 'bailian-only', connect = ws => queueMicrotask(() => ws.ready()) } = {}) {
  config.meetingAsrMode ??= meetingAsrMode;
  const sockets = [], events = [], methods = new Map();
  const root = mkdtempSync(join(import.meta.dirname, '.test-stream-'));
  let service;
  const api = {
    pluginConfig: { pairedDeviceId: phone, push: { fcm: { serviceAccountPath: join(root, 'missing') } } },
    config, runtime: { state: { resolveStateDir: () => root } },
    logger: { warn() {}, info() {} }, on() {}, registerNodeInvokePolicy() {},
    registerService(s) { service = s; }, registerGatewayMethod(name, handler) { methods.set(name, handler); },
  };
  t.mock.property(process, 'env', {});
  registerHome(api, assert.fail, () => new Set(), assert.fail, {
    WebSocket: class extends Socket {
      constructor(url, options) {
        super();
        this.url = url;
        this.options = options;
        sockets.push(this);
        connect(this);
      }
    },
  });
  const broadcast = (...args) => events.push(args);
  const gatewayEvents = directed ? createEvents({ pluginId: service.id, broadcast, lease: { assertActive() {} } })
    : { emit: broadcast };
  service.start({ config, logger: api.logger, gatewayEvents });
  t.after(async () => { await service.stop(); rmSync(root, { recursive: true, force: true }); });
  const client = { connId: 'owner', connect: { role: 'operator', device: { id: phone } }, internal: { authenticatedOperator: true } };
  async function request(op, p = {}) {
    let result;
    await methods.get('vivic.meeting.live.' + op)({
      client, params: { meetingId, ...p }, context: directed ? { broadcastToConnIds: broadcast } : {},
      respond(ok, value, error) { result = ok ? value : { error }; },
    });
    return result;
  }
  return { request, events, sockets, service, client };
}

test('必须显式启动，无密钥分片回退；只读百炼密钥，不借用其他提供商', async t => {
  const { request, sockets } = fixture(t, { models: { providers: { unrelated: { apiKey: 'no' } } } });
  assert.equal((await request('audio', { pcmBase64: data(3200) })).error.code, 'UNAVAILABLE');
  const fallback = { ok: false, mode: 'segment', meetingId, provider: 'segment-fallback',
    fallbackReason: '本地实时识别未启动且未配置云端密钥，当前为分段转写' };
  assert.deepEqual(await request('start'), fallback);
  assert.equal(sockets.length, 0);
  assert.equal(meetingAsrKey({ env: { DASHSCOPE_API_KEY: '${OTHER}' } }), undefined);
  for (const id of ['dashscope', 'bailian']) {
    const key = baseUrl => meetingAsrKey({ models: { providers: { [id]: { apiKey: '  dash  ', baseUrl } } } });
    for (const url of [undefined, '', 'https://corp.example/v1', 'https://dashscope.aliyuncs.com.evil.example',
      'http://dashscope.aliyuncs.com', 'https://dashscope.aliyuncs.com@proxy.example', 'https://dashscope.aliyuncs.com:8443'])
      assert.equal(key(url), undefined);
    assert.equal(key('https://dashscope.aliyuncs.com/compatible-mode/v1'), 'dash');
    assert.equal(key('https://dashscope-intl.aliyuncs.com/api/v1'), 'dash');
  }
  process.env.DASHSCOPE_API_KEY = 'offline-env';
  assert.equal((await request('start')).mode, 'stream');
  assert.equal(sockets[0].options.headers.Authorization, 'bearer offline-env');
});

test('百炼协议、100ms 拆合帧、过滤心跳与跨任务消息、保留尾句并只投递主人连接', async t => {
  const { request, sockets, events } = fixture(t, undefined, { connect() {} });
  assert.equal(sockets.length, 0);
  let started = false;
  const starting = request('start').then(result => { started = true; return result; });
  await next();
  const [ws] = sockets;
  assert.equal(ws.url, 'wss://dashscope.aliyuncs.com/api-ws/v1/inference');
  assert.equal(ws.options.headers.Authorization, 'bearer offline-key');
  assert.deepEqual(ws.sent, []);
  ws.emit('open');
  await next();
  assert.equal(started, false);
  assert.equal((await request('audio', { pcmBase64: data(3200) })).error.code, 'UNAVAILABLE');
  const { header, payload } = ws.sent[0];
  assert.match(header.task_id, /^[0-9a-f]{32}$/);
  assert.equal(header.action, 'run-task');
  assert.equal(header.streaming, 'duplex');
  assert.deepEqual(payload, { task_group: 'audio', task: 'asr', function: 'recognition', model: 'fun-asr-realtime',
    parameters: { format: 'pcm', sample_rate: 16000, heartbeat: true }, input: {} });
  ws.reply('task-started');
  assert.deepEqual(await starting, { ok: true, mode: 'stream', meetingId, provider: 'bailian' });
  const pcm = Buffer.alloc(6500, 3);
  assert.deepEqual(await request('audio', { pcmBase64: pcm.subarray(0, 100).toString('base64') }), { ok: true });
  assert.deepEqual(await request('audio', { pcmBase64: pcm.subarray(100).toString('base64') }), { ok: true });
  assert.deepEqual(ws.sent.slice(1).map(buf => buf.length), [3200, 3200]);
  ws.reply('result-generated', { text: '忽略', heartbeat: true });
  ws.reply('result-generated', { text: '忽略' }, 'other-task');
  ws.reply('result-generated', { sentence_id: 9, text: '你好', begin_time: 10 });
  ws.reply('result-generated', { sentence_id: 9, text: '你好。', begin_time: 10, end_time: 150, sentence_end: true });
  const final = { key: '9', text: '你好。', definite: true, startMs: 10, endMs: 150 };
  assert.deepEqual(events, [
    ['plugin.vivic-home.meeting.caption', { meetingId, provider: 'bailian', revised: false, key: '9', text: '你好', definite: false, startMs: 10, endMs: 200 }, new Set(['owner'])],
    ['plugin.vivic-home.meeting.caption', { meetingId, provider: 'bailian', revised: false, ...final }, new Set(['owner'])],
  ]);
  const stopping = request('stop');
  await next();
  assert.deepEqual(Buffer.concat(ws.sent.slice(1, -1)), pcm);
  assert.deepEqual(ws.sent.at(-1), { header: { ...header, action: 'finish-task' }, payload: { input: {} } });
  assert.equal((await request('audio', { pcmBase64: data(2) })).error.code, 'UNAVAILABLE');
  ws.reply('result-generated', { sentence_id: 10, text: '再见', sentence_end: true, begin_time: 150, end_time: 203 });
  ws.reply('task-finished');
  assert.deepEqual(await stopping, { ok: true, meetingId, segments: [final,
    { key: '10', text: '再见', definite: true, startMs: 150, endMs: 203 }] });
  assert.equal(ws.closed, true);
  assert.ok(!ws.terminated);
  ws.reply('result-generated', { text: '迟到' });
  assert.equal(events.length, 3);
});

test('严格 PCM16 编码和 64 KiB 解码边界；非当前会议不可推帧或结束', async t => {
  const { request, sockets } = fixture(t);
  assert.equal((await request('start', { meetingId: '../x' })).error.code, 'INVALID_REQUEST');
  await request('start');
  const [ws] = sockets;
  for (const pcmBase64 of ['', null, 'A===', 'AA!!', 'AAB=', data(3), data(65537), data(65538)]) {
    assert.equal((await request('audio', { pcmBase64 })).error.code, 'INVALID_REQUEST');
  }
  assert.equal((await request('audio', { meetingId: 'other', pcmBase64: data(2) })).error.code, 'UNAVAILABLE');
  assert.equal((await request('stop', { meetingId: 'other' })).error.code, 'UNAVAILABLE');
  assert.deepEqual(await request('audio', { pcmBase64: data(65536) }), { ok: true });
  assert.equal(ws.sent.length, 21);
  ws.bufferedAmount = 512001;
  assert.equal((await request('audio', { pcmBase64: data(3200) })).error.code, 'UNAVAILABLE');
  assert.equal(ws.terminated, true);
});

test('同场重试不重连，新场串行收尾，最后音频后恰好六十秒关闭，网关停止清理句柄', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { request, sockets, service } = fixture(t);
  await request('start');
  const [ws] = sockets;
  await request('start');
  const start = request('start', { meetingId: 'next' });
  await next();
  assert.equal(sockets.length, 1);
  assert.equal(ws.sent.at(-1).header.action, 'finish-task');
  ws.reply('task-finished');
  await start;
  assert.equal(ws.closed, true);
  assert.equal(sockets.length, 2);
  const second = sockets[1];
  t.mock.timers.tick(59000);
  await request('audio', { meetingId: 'next', pcmBase64: data(3200) });
  t.mock.timers.tick(59999);
  assert.ok(!second.closed);
  t.mock.timers.tick(1);
  assert.equal(second.terminated, true);
  await request('start');
  await service.stop();
  assert.equal(sockets[2].terminated, true);
});

test('没有定向投递接口只返回分片模式，不开连接也不广播字幕', async t => {
  const { request, sockets, events } = fixture(t, undefined, { directed: false });
  assert.deepEqual(await request('start'), { ok: false, mode: 'segment', meetingId, provider: 'segment-fallback',
    fallbackReason: '本地实时识别未启动且未配置云端密钥，当前为分段转写' });
  assert.equal((await request('start', { meetingId: '../a' })).error.code, 'INVALID_REQUEST');
  assert.equal((await request('audio', { pcmBase64: data(3200) })).error.code, 'UNAVAILABLE');
  assert.deepEqual(sockets, []);
  assert.deepEqual(events, []);
});

test('关停与换场并发时不再开启排队任务', async t => {
  const { request, sockets, service } = fixture(t);
  await request('start');
  const [ws] = sockets;
  const swap = request('start', { meetingId: 'swap' });
  await next();
  await service.stop();
  assert.equal((await swap).error.code, 'UNAVAILABLE');
  assert.equal(sockets.length, 1);
  assert.equal(ws.terminated, true);
});

test('异常断开后只取回已确认的句子，不把中断误报为正常收尾，遗留缓冲自动过期', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { request, sockets } = fixture(t);
  await request('start');
  const [ws] = sockets;
  ws.reply('result-generated', { text: '已确认', sentence_end: true });
  ws.reply('result-generated', { text: '未说完' });
  ws.reply('task-failed');
  assert.deepEqual(await request('stop'), { ok: false, meetingId, segments: [
    { key: '0', text: '已确认', definite: true, startMs: 0, endMs: 0 },
  ] });
  await request('start');
  sockets[1].reply('task-failed');
  t.mock.timers.tick(600000);
  assert.equal((await request('stop')).error.code, 'UNAVAILABLE');
});

test('等待启动时结束也冲刷尾帧；连接错误、启动和收尾超时、积压、协议失败均释放', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const failure of ['error', 'task-failed', 'invalid', 'start-timeout', 'finish-timeout', 'queue']) {
    const asr = new BailianMeetingAsr({ apiKey: 'offline', WebSocket: Socket });
    asr.start();
    const ws = asr.ws;
    if (failure === 'queue') assert.throws(() => asr.push(Buffer.alloc(320002)), { code: 'UNAVAILABLE' });
    if (failure === 'error') ws.emit('error', Error('private'));
    if (failure === 'invalid') ws.emit('message', 'bad json');
    if (failure === 'task-failed') ws.reply('task-failed');
    if (failure === 'start-timeout') t.mock.timers.tick(10000);
    if (failure === 'finish-timeout') {
      asr.push(Buffer.alloc(100));
      asr.finish();
      ws.ready();
      assert.equal(ws.sent[1].length, 100);
      assert.equal(ws.sent[2].header.action, 'finish-task');
      t.mock.timers.tick(10000);
    }
    assert.equal(await asr.finish(), false);
    assert.equal(ws.terminated, true);
    assert.equal(asr.isClosed, true);
    assert.equal(asr.bytes, 0);
  }
});

test('握手失败、鉴权失败或 3500 毫秒无确认均关闭连接并回退，下一次可重新启动', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let failConstructor = true;
  const { request, sockets, events } = fixture(t, undefined, { connect() {
    if (failConstructor) throw Error('failed to connect');
  } });
  const fallback = { ok: false, mode: 'segment', meetingId, provider: 'segment-fallback',
    fallbackReason: '本地实时识别未启动且未配置云端密钥，当前为分段转写' };
  assert.deepEqual(await request('start'), fallback);
  failConstructor = false;
  for (const failure of ['error', 'task-failed', 'timeout', 'close']) {
    let settled = false;
    const start = request('start').finally(() => { settled = true; });
    await next();
    const ws = sockets.at(-1);
    assert.equal(ws.options.handshakeTimeout, 3500);
    if (failure === 'timeout') {
      ws.emit('open');
      ws.reply('task-started', undefined, 'another-task');
      t.mock.timers.tick(3499);
      await next();
      assert.equal(settled, false);
      t.mock.timers.tick(1);
    } else if (failure === 'task-failed') {
      ws.emit('open');
      ws.reply('task-failed');
    } else ws.emit(failure, Error('401'));
    assert.deepEqual(await start, fallback);
    assert.equal(ws.terminated, true);
    assert.equal((await request('stop')).error.code, 'UNAVAILABLE');
    ws.reply('task-started');
    ws.reply('result-generated', { text: '迟到' });
    assert.deepEqual(events, []);
  }
  const retry = request('start');
  await next();
  sockets.at(-1).ready();
  assert.equal((await retry).mode, 'stream');
});

test('暂停和掉线多次续接，保留确认句、序号及音频时间，重试失败也不丢前半段', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let fail = false;
  const { request, sockets, events, client } = fixture(t, undefined, {
    connect(ws) { queueMicrotask(() => fail ? ws.reply('task-failed') : ws.ready()); },
  });
  await request('start');
  await request('audio', { pcmBase64: data(6400) });
  sockets[0].reply('result-generated', { sentence_id: 9, text: '开会', sentence_end: true, begin_time: 30, end_time: 140 });
  sockets[0].reply('result-generated', { sentence_id: 10, text: '未确认' });
  t.mock.timers.tick(61000);
  assert.equal(sockets[0].terminated, true);
  client.connId = 'owner2';
  assert.equal((await request('start')).mode, 'stream');
  sockets[1].reply('result-generated', { sentence_id: 0, text: '讨', begin_time: 10, end_time: 20 });
  sockets[1].reply('result-generated', { sentence_id: 0, text: '讨论', sentence_end: true, begin_time: 10, end_time: 230 });
  assert.deepEqual(events.slice(-2).map(e => [e[1].key, e[1].startMs, e[2]]),
    [['10', 210, new Set(['owner2'])], ['10', 210, new Set(['owner2'])]]);
  sockets[1].emit('close');
  fail = true;
  assert.equal((await request('start')).mode, 'segment');
  fail = false;
  assert.equal((await request('start')).mode, 'stream');
  sockets[3].reply('result-generated', { text: '散会', sentence_end: true, begin_time: 0, end_time: 100 });
  const stop = request('stop');
  await next();
  sockets[3].reply('task-finished');
  assert.deepEqual((await stop).segments.map(s => [s.key, s.text, s.startMs, s.endMs]),
    [['9', '开会', 30, 140], ['10', '讨论', 210, 430], ['11', '散会', 430, 530]]);
});

test('代理密钥不会建连，显式识别密钥可以使用，连接撤权后不再发字幕', async t => {
  const config = { models: { providers: { bailian: { baseUrl: 'https://company.example/gateway', apiKey: 'proxy' } } } };
  const { events, sockets, request, client } = fixture(t, config);
  assert.equal((await request('start')).mode, 'segment');
  assert.equal(sockets.length, 0);
  config.env = { DASHSCOPE_API_KEY: 'dedicated' };
  assert.equal((await request('start')).mode, 'stream');
  assert.equal(sockets[0].options.headers.Authorization, 'bearer dedicated');
  client.invalidated = true;
  sockets[0].reply('result-generated', { text: '机密', sentence_end: true });
  assert.deepEqual(events, []);
});
