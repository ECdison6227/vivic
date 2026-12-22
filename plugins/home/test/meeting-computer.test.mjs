import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync } from 'node:fs';
import { HomeGateway, registerMethods } from '../lib/gateway.js';
import { MacAudioClient } from '../lib/mac-audio-client.js';
import { MeetingService } from '../lib/meetings.js';
import { HomeStore } from '../lib/store.js';

const meetingId = 'test_computer';
const computer = { source: 'computer', template: 'review', includeMic: true, excludePids: [321] };
const phone = 'a'.repeat(64);
const tick = () => new Promise(resolve => setImmediate(resolve));

function fixture(t, options = {}) {
  const root = mkdtempSync(join(import.meta.dirname, '.test-mac-'));
  const store = new HomeStore(root, phone);
  const home = new HomeGateway({ pairedDeviceId: phone, tvs: [] }, store);
  const messages = [], calls = [], events = [], methods = new Map();
  const state = { home, events, messages, calls, path: join(root, 'mac-recordings', meetingId + '.wav') };
  class Recognition extends EventEmitter {
    constructor() {
      super();
      state.ws = this;
      queueMicrotask(() => this.emit('open'));
    }
    send(value) {
      messages.push(value);
      if (value === 'EOS') {
        this.emit('message', JSON.stringify({ text: '会议结束', key: 'end', definite: true }));
        this.emit('close');
      }
    }
    close() { this.closed = true; }
  }
  const backend = {
    async start(input) {
      calls.push('start');
      state.tap = input;
      input.onEvent({ event: 'ready', includeMic: input.includeMic });
      return {
        pause() { calls.push('pause'); },
        resume() { calls.push('resume'); },
        stop() {
          calls.push('stop');
          if (state.tail) input.onPcm(state.tail);
          input.onEvent({ event: 'stopped' });
        },
        close() { calls.push('close'); },
      };
    },
  };
  home.meetings = new MeetingService({ uploadsDir: root, workspaceDir: join(root, 'workspace'), store,
    WebSocket: Recognition, meetingAsrMode: 'local-only',
    macAudioClient: new MacAudioClient({ backend }), ...options });
  t.after(async () => { await home.close(); rmSync(root, { recursive: true, force: true }); });
  registerMethods({ registerGatewayMethod(name, handler, { scope }) { methods.set(name, { handler, scope }); } }, () => home);
  state.client = { connId: 'my-phone', connect: { device: { id: phone }, role: 'operator' },
    internal: { authenticatedOperator: true } };
  state.request = async (op, data = {}) => {
    const { handler, scope } = methods.get('vivic.meeting.live.' + op);
    assert.equal(scope, 'operator.write');
    let result;
    await handler({ client: state.client, params: { meetingId, ...data },
      context: { broadcastToConnIds: (...args) => events.push(args) },
      respond(ok, response, error) { result = ok ? response : { error }; } });
    return result;
  };
  return state;
}

function verifyWav(path, pcm) {
  const buf = readFileSync(path);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(buf.toString('ascii', 0, 4), 'RIFF');
  assert.equal(buf.toString('ascii', 8, 16), 'WAVEfmt ');
  assert.equal(buf.readUInt32LE(4), 36 + pcm.length);
  assert.equal(buf.readUInt16LE(20), 1);
  assert.equal(buf.readUInt16LE(22), 1);
  assert.equal(buf.readUInt32LE(24), 16000);
  assert.equal(buf.readUInt32LE(28), 32000);
  assert.equal(buf.readUInt16LE(32), 2);
  assert.equal(buf.readUInt16LE(34), 16);
  assert.equal(buf.toString('ascii', 36, 40), 'data');
  assert.equal(buf.readUInt32LE(40), pcm.length);
  assert.deepEqual(buf.subarray(44), pcm);
}

test('电脑录音定向下发音量与字幕、归档、暂停恢复、排空尾帧和并发幂等结束', async t => {
  const f = fixture(t);
  const start = await f.request('start', computer);
  assert.deepEqual(start, { ok: true, mode: 'stream', provider: 'local-sensevoice', meetingId, source: 'computer', template: 'review' });
  assert.equal(f.tap.includeMic, true);
  assert.deepEqual(f.tap.excludePids, [321]);
  assert.deepEqual(await f.request('start', { source: 'computer' }), { ...start, paused: false, segments: [] });
  assert.equal((await f.request('audio', { pcmBase64: 'AQI=' })).error.code, 'UNAVAILABLE');
  assert.equal((await f.request('start')).error.code, 'INVALID_REQUEST');
  const pcm = Buffer.alloc(32000, 1);
  f.tap.onPcm(pcm);
  verifyWav(f.path, pcm);
  for (const event of ['level', 'no_system_audio', 'device_reconnected']) f.tap.onEvent({ event, level: 0.5 });
  assert.equal((await f.request('control', { action: 'pause' })).paused, true);
  await f.request('control', { action: 'pause' });
  f.tap.onPcm(Buffer.alloc(800, 8));
  verifyWav(f.path, pcm);
  assert.equal((await f.request('control', { action: 'resume' })).paused, false);
  const more = Buffer.alloc(3200, 2);
  f.tap.onPcm(more);
  f.tail = Buffer.alloc(320, 3);
  const [stop, retry] = await Promise.all([f.request('stop'), f.request('stop')]);
  assert.deepEqual(retry, stop);
  assert.deepEqual(stop, { ok: true, meetingId, durationMs: 1110, source: 'computer', template: 'review',
    segments: [{ key: 'end', text: '会议结束', definite: true, startMs: 0, endMs: 1110 }] });
  assert.deepEqual(f.calls, ['start', 'pause', 'resume', 'stop', 'close']);
  assert.deepEqual(f.messages.slice(1), [pcm, more, f.tail, 'EOS']);
  assert.deepEqual(f.events.map(([name, value]) => [name.split('.').at(-1), value.event ?? value.text]), [
    ['capture', 'ready'], ['capture', 'level'], ['capture', 'no_system_audio'], ['capture', 'device_reconnected'],
    ['caption', '会议结束'], ['capture', 'stopped'],
  ]);
  for (const [, data, ids] of f.events) {
    assert.equal(data.meetingId, meetingId);
    assert.deepEqual(ids, new Set(['my-phone']));
  }
  f.tap.onPcm(pcm);
  verifyWav(f.path, Buffer.concat([pcm, more, f.tail]));
});

test('历史录音不得通过同名启动、过期清扫、上传占名、删除纪要覆盖或移除', async t => {
  const f = fixture(t);
  await f.request('start', computer);
  const pcm = Buffer.alloc(320, 5);
  f.tap.onPcm(pcm);
  await f.request('stop');
  assert.match((await f.request('start', computer)).error.message, /已有电脑录音/);
  const service = f.home.meetings;
  service.saveMeeting({ id: meetingId, title: '归档', summaryMd: '纪要' });
  service.deleteMeeting({ id: meetingId });
  for (const uploadId of ['mac-recordings', 'MAC-Recordings']) {
    await assert.rejects(service.uploadChunk({ uploadId, index: 0, total: 1, dataBase64: 'AAAA' }), { code: 'INVALID_REQUEST' });
    service.removeUpload(uploadId);
  }
  utimesSync(f.path, 1, 1);
  service.now = () => Date.now() + 10 * 86400000;
  service.clearOrphanUploads();
  verifyWav(f.path, pcm);
});

test('旧手机无新增字段，无需电脑收音，响应结构和原协议一致', async t => {
  const f = fixture(t);
  assert.deepEqual(await f.request('start'), { ok: true, mode: 'stream', meetingId, provider: 'local-sensevoice' });
  assert.deepEqual(await f.request('audio', { pcmBase64: Buffer.alloc(3200).toString('base64') }), { ok: true });
  const stop = await f.request('stop');
  assert.deepEqual(stop, { ok: true, meetingId, segments: [
    { key: 'end', text: '会议结束', definite: true, startMs: 0, endMs: 100 },
  ] });
  assert.deepEqual(await f.request('stop'), stop);
  assert.deepEqual(f.calls, []);
  assert.equal(existsSync(f.path), false);
});

test('手机断连不中断电脑录音，换连接重连补齐字幕，达 2 小时无心跳才自动收尾', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(t);
  const previous = new AbortController(), current = new AbortController();
  f.client.connectionSignal = previous.signal;
  await f.request('start', computer);
  f.tap.onPcm(Buffer.alloc(3200, 1));
  f.ws.emit('message', JSON.stringify({ text: '离线前一句话', key: 'k1', definite: true, start_ms: 0, end_ms: 100 }));
  previous.abort();
  // 手机切后台断连 30 秒，电脑录音必须继续不中断。
  t.mock.timers.tick(30_000);
  await tick();
  assert.ok(f.home.meetings.stream, '手机断连 30 秒不应停录');
  f.tap.onPcm(Buffer.alloc(3200, 2));
  f.ws.emit('message', JSON.stringify({ text: '后台期间新发言', key: 'k2', definite: true, start_ms: 100, end_ms: 200 }));
  // 换新连接重连：重新绑定推送并直接返回断连期间的字幕与暂停状态。
  f.client = { ...f.client, connId: 'new', connectionSignal: current.signal };
  const reattached = await f.request('start', computer);
  assert.equal(reattached.paused, false);
  assert.equal(reattached.segments.length, 2);
  assert.equal(reattached.segments[1].text, '后台期间新发言');
  f.tap.onEvent({ event: 'level', level: 0.2 });
  assert.deepEqual(f.events.at(-1)[2], new Set(['new']));
  current.abort();
  f.tap.onEvent({ event: 'level', level: 0.7 });
  assert.equal(f.events.at(-1)[1].level, 0.2);
  // 2 小时无手机心跳自动正常收尾（ok=true）并落库草稿。
  t.mock.timers.tick(2 * 60 * 60 * 1000);
  await tick();
  assert.equal(f.home.meetings.stream, undefined);
  assert.deepEqual(f.calls, ['start', 'stop', 'close']);
  const saved = f.home.meetings.store.getMeeting(meetingId);
  assert.ok(saved, '电脑录音结束后应自动落库草稿防丢稿');
  assert.equal(saved.template, 'review');
  assert.match(saved.transcript, /后台期间新发言/);
});

test('有系统音也不算手机心跳，2 小时空闲与 12 小时暂停上限均正常收尾（ok=true）', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(t);
  await f.request('start', computer);
  t.mock.timers.tick(2 * 60 * 60 * 1000 - 1);
  f.tap.onPcm(Buffer.alloc(3200));
  t.mock.timers.tick(1);
  await tick();
  assert.equal(f.home.meetings.stream, undefined);
  const idleStop = await f.request('stop');
  assert.equal(idleStop.ok, true);
  assert.equal(idleStop.durationMs, 100);
  const next = { ...computer, meetingId: 'meeting_maximum' };
  await f.request('start', next);
  await f.request('control', { action: 'pause', meetingId: next.meetingId });
  for (let i = 1; i < 12; i++) {
    t.mock.timers.tick(60 * 60 * 1000);
    await f.request('start', next);
  }
  assert.ok(f.home.meetings.stream.paused);
  t.mock.timers.tick(60 * 60 * 1000);
  await tick();
  assert.equal(f.home.meetings.stream, undefined);
  assert.equal((await f.request('stop', { meetingId: next.meetingId })).ok, true);
  assert.match(f.events.at(-2)[1].message ?? f.events.at(-3)[1].message, /最长录音/);
});

test('非法参数、ASR 断连时电脑录音继续写 WAV 并后台重连、换场和网关关闭释放采集与文件', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(t);
  for (const data of [{ source: 'fake' }, { meetingId: '../x' }, { includeMic: 1 }, { excludePids: [-1] }])
    assert.equal((await f.request('start', data)).error.code, 'INVALID_REQUEST');
  assert.equal((await f.request('control', { action: 'stop' })).error.code, 'INVALID_REQUEST');
  await f.request('start', computer);
  const p1 = Buffer.alloc(320, 4);
  const p2 = Buffer.alloc(320, 6);
  f.tap.onPcm(p1);
  f.ws.emit('close');
  // ASR 意外断开不应中断电脑录音与 WAV 归档。
  assert.ok(f.home.meetings.stream, 'ASR 断开后电脑录音应继续');
  f.tap.onPcm(p2);
  f.home.meetings.stream.recording.flush();
  verifyWav(f.path, Buffer.concat([p1, p2]));
  assert.ok(f.events.some(([, ev]) => ev.event === 'asr_reconnecting'));
  t.mock.timers.tick(250);
  await tick();
  await tick();
  assert.ok(f.events.some(([, ev]) => ev.event === 'asr_reconnected'));
  const stopped = await f.request('stop');
  assert.equal(stopped.ok, false);
  assert.equal(stopped.degradedMs, 10);
  assert.deepEqual(f.calls, ['start', 'stop', 'close']);
  verifyWav(f.path, Buffer.concat([p1, p2]));
  // 重连途中直接停止不会卡死，稳定 60 秒后重连计数归零，网关 close 时草稿同步落库。
  await f.request('start', { ...computer, meetingId: 'second' });
  f.ws.emit('close');
  assert.ok(f.home.meetings.stream.asrReconnecting);
  const midStop = await f.request('stop', { meetingId: 'second' });
  assert.equal(midStop.ok, false);
  await f.request('start', { ...computer, meetingId: 'third' });
  const old = f.tap;
  old.onPcm(Buffer.alloc(160, 2));
  f.ws.emit('message', JSON.stringify({ text: '重启前保存的发言', key: 'k3', definite: true, start_ms: 0, end_ms: 50 }));
  f.home.meetings.close();
  old.onPcm(Buffer.alloc(320, 3));
  assert.deepEqual(f.calls.slice(3), ['start', 'stop', 'close', 'start', 'close']);
  verifyWav(join(f.home.meetings.uploadsDir, 'mac-recordings/third.wav'), Buffer.alloc(160, 2));
  const persisted = f.home.meetings.store.getMeeting('third');
  assert.ok(persisted, '网关关闭时应同步把电脑录音草稿落库防丢稿');
  assert.match(persisted.transcript, /重启前保存的发言/);
});

test('收音服务未启动不建立文件、关闭识别通道、准确返回和推送错误', async t => {
  const f = fixture(t, { macAudioClient: new MacAudioClient({ socketPath: './missing-audio-' + process.pid }) });
  const { error } = await f.request('start', computer);
  assert.equal(error.message, '电脑系统收音服务未启动，请先在 Mac 上启动收音助手');
  assert.deepEqual(f.events, [['plugin.vivic-home.meeting.capture', {
    event: 'error', meetingId, message: error.message,
  }, new Set(['my-phone'])]]);
  assert.ok(f.ws.closed);
  assert.equal(existsSync(f.path), false);
  assert.equal(f.home.meetings.stream, undefined);
});

test('实时大纲沿用启动模板，显式设置优先，拒绝无定向投递的电脑录音', async t => {
  const seen = [];
  const f = fixture(t, { llmConfig: {}, outliner: async ({ template }) => {
    seen.push(template);
    return { topic: '发布', branches: [{ title: '日期', items: [{ text: '周五', atMs: 0 }] }] };
  } });
  assert.throws(() => f.home.meetings.liveStart({ meetingId, ...computer }), { code: 'UNAVAILABLE' });
  assert.deepEqual(f.calls, []);
  await f.request('start', computer);
  const data = { transcript: '[00:00] 定在本周五发布', elapsedMs: 2000 };
  await f.request('outline', data);
  await f.request('outline', { ...data, template: 'client' });
  assert.deepEqual(seen, ['review', 'client']);
  await f.request('stop');
});

test('助手报告权限错误时只发一次，已录数据保留，重试停止返回同一失败结果', async t => {
  const f = fixture(t);
  await f.request('start', computer);
  f.tap.onPcm(Buffer.alloc(160, 7));
  f.tap.onEvent({ event: 'permission', message: '请检查权限' });
  f.tap.onPcm(Buffer.alloc(160, 8));
  const result = await f.request('stop');
  assert.equal(result.ok, false);
  assert.equal(result.durationMs, 5);
  assert.deepEqual(await f.request('stop'), result);
  assert.deepEqual(f.events.filter(e => e[0].endsWith('capture')).map(e => e[1].event),
    ['ready', 'permission', 'stopped']);
  verifyWav(f.path, Buffer.alloc(160, 7));
});

test('暂停与恢复应答和音频粘包时，归档及识别边界一致', async t => {
  const f = fixture(t, { macAudioClient: { async start({ onPcm, onEvent }) {
    onEvent({ event: 'ready' });
    return {
      pause() { onEvent({ event: 'paused' }); onPcm(Buffer.alloc(320, 9)); },
      resume() { onEvent({ event: 'resumed' }); onPcm(Buffer.alloc(320, 1)); },
      stop() { onEvent({ event: 'stopped' }); },
    };
  } } });
  await f.request('start', computer);
  await f.request('control', { action: 'pause' });
  await f.request('control', { action: 'resume' });
  const result = await f.request('stop');
  assert.equal(result.durationMs, 10);
  assert.deepEqual(f.messages.slice(1), [Buffer.alloc(320, 1), 'EOS']);
  verifyWav(f.path, Buffer.alloc(320, 1));
});
