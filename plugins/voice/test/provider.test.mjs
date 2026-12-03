import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import '../scripts/local-sdk.mjs';
const { default: plugin } = await import('../index.js');
const { createRealtimeVoiceBridgeSession, REALTIME_VOICE_AGENT_CONSULT_TOOL: consult } =
  await import('openclaw/plugin-sdk/realtime-voice');
const { REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ: pcm, REALTIME_VOICE_AUDIO_FORMAT_G711_ULAW_8KHZ: ulaw } =
  await import('openclaw/plugin-sdk/realtime-voice-provider');

let provider;
const openedStores = [];
plugin.register({
  runtime: { state: { openKeyedStoreV2(options) { openedStores.push(options); } } },
  registerRealtimeVoiceProvider(value) { provider = value; },
});

class FakeSocket extends EventEmitter {
  constructor(url, options) {
    super();
    Object.assign(this, { url, options, frames: [], events: [], bufferedAmount: 0 });
  }
  send(data) {
    if (typeof data === 'string') this.events.push(JSON.parse(data));
    else this.frames.push(Buffer.from(data));
  }
  event(action, data = {}) { this.emit('message', Buffer.from(JSON.stringify({ action, data })), false); }
  audio(bytes) { this.emit('message', bytes, true); }
  terminate() { this.terminated = true; this.emit('close', 1006); }
}

const config = provider.resolveConfig({ rawConfig: { apiKey: 'fixture-key' } });

function fixture(t, extra = {}) {
  const observed = {};
  const request = { providerConfig: config, audioFormat: pcm, tools: [consult], instructions: '请简短回答', ...extra };
  for (const callback of ['onAudio', 'onEvent', 'onReady', 'onClose', 'onError', 'onToolCall', 'onTranscript',
    'onClearAudio', 'onResponseDone', 'onMark']) {
    observed[callback] = [];
    request[callback] ??= (...args) => observed[callback].push(args);
  }
  const bridge = provider.createBridge(request);
  bridge.Socket = FakeSocket;
  t.after(() => bridge.close());
  const connecting = bridge.connect();
  const socket = bridge.socket;
  socket.emit('open');
  async function ready() {
    socket.event('session_attached');
    socket.event('session.updated');
    await connecting;
    return socket;
  }
  return { bridge, socket, connecting, observed, ready };
}

test('清单、SDK 注册和 Talk 密钥优先级一致', t => {
  const manifest = JSON.parse(readFileSync(new URL('../openclaw.plugin.json', import.meta.url)));
  assert.equal(plugin.id, 'vivic-voice');
  assert.deepEqual(manifest.contracts.realtimeVoiceProviders, [provider.id]);
  assert.equal(provider.id, 'vivic');
  assert.equal(provider.label, 'Vivic 语音');
  assert.deepEqual(provider.capabilities.transports, ['gateway-relay']);
  const original = process.env.VIVIC_VOICE_KEY;
  const originalUrl = process.env.VIVIC_VOICE_URL;
  t.after(() => {
    if (original === undefined) delete process.env.VIVIC_VOICE_KEY; else process.env.VIVIC_VOICE_KEY = original;
    if (originalUrl === undefined) delete process.env.VIVIC_VOICE_URL; else process.env.VIVIC_VOICE_URL = originalUrl;
  });
  delete process.env.VIVIC_VOICE_KEY;
  delete process.env.VIVIC_VOICE_URL;
  const defaults = provider.resolveConfig({ rawConfig: {} });
  assert.equal(defaults.model, 'duplex-live-1');
  assert.equal(defaults.url, 'wss://edsionc.top/duplex/v1/realtime');
  const source = { source: 'env', provider: 'default', id: 'VIVIC_VOICE_KEY' };
  assert.ok(plugin.configSchema.safeParse({ apiKey: source }).success);
  assert.throws(() => provider.resolveConfig({ rawConfig: { apiKey: source } }), /unresolved SecretRef/);
  const cfg = { plugins: { entries: { 'vivic-voice': { config: { apiKey: 'plugin', model: 'plugin-model', voice: '轻声' } } } } };
  assert.equal(provider.resolveConfig({ cfg, rawConfig: {} }).apiKey, 'plugin');
  const resolved = provider.resolveConfig({ cfg, rawConfig: { model: 'talk-model', apiKey: 'talk' } });
  assert.deepEqual(resolved, { model: 'talk-model', voice: '轻声', speaker: undefined, url: defaults.url, apiKey: 'talk', cards: false });
  assert.equal(provider.isConfigured({ providerConfig: {} }), false);
  assert.throws(() => provider.createBridge({ providerConfig: {} }), /密钥/);
  process.env.VIVIC_VOICE_KEY = '  environment  ';
  process.env.VIVIC_VOICE_URL = '  wss://custom.example/realtime  ';
  assert.equal(provider.resolveConfig({ rawConfig: {} }).apiKey, 'environment');
  assert.equal(provider.resolveConfig({ rawConfig: {} }).url, 'wss://custom.example/realtime');
});

test('握手、鉴权、配置确认和握手前音频缓冲', async t => {
  const { bridge, socket, connecting, observed } = fixture(t);
  assert.equal(bridge.connect(), connecting);
  assert.equal(socket.options.headers.Authorization, 'Bearer fixture-key');
  assert.equal(socket.url.searchParams.get('model'), config.model);
  assert.equal(socket.url.searchParams.get('user'), 'vivic-core');
  assert.deepEqual(socket.events, [{ action: 'attach_session', delegation: { type: 'client' } }]);
  bridge.sendAudio(Buffer.alloc(2304));
  socket.event('session.updated');
  assert.equal(bridge.isConnected(), false);
  socket.event('session_attached');
  assert.equal(socket.events[1].action, 'session.update');
  assert.equal(socket.events[1].session.persona.prompt, '请简短回答');
  assert.equal(socket.events[1].session.tools[0].name, consult.name);
  assert.equal(socket.events[1].session.cards, false);
  assert.equal(socket.frames.length, 0);
  socket.event('session.updated');
  await connecting;
  assert.equal(observed.onReady.length, 1);
  assert.equal(socket.frames.length, 2);
  assert.ok(socket.frames.every(frame => frame.length === 640));
  bridge.close();
  assert.deepEqual(observed.onClose, [['completed']]);
  assert.equal(bridge.isConnected(), false);
});

test('推卡片接受布尔配置，通话设置优先于插件设置', async t => {
  assert.ok(plugin.configSchema.safeParse({ cards: true }).success);
  assert.equal(plugin.configSchema.safeParse({ cards: 'true' }).success, false);
  const cfg = { plugins: { entries: { 'vivic-voice': { config: { cards: true } } } } };
  for (const [pluginConfig, raw, expected] of [
    [undefined, { cards: true }, true], [cfg, {}, true], [cfg, { cards: false }, false],
    [undefined, { cards: 'true' }, false],
  ]) {
    const { ready } = fixture(t, { cfg: pluginConfig, providerConfig: { apiKey: 'fixture-key', ...raw } });
    const socket = await ready();
    assert.equal(socket.events[1].session.cards, expected);
  }
});

for (const format of [pcm, ulaw]) {
  test(format.encoding + ' 双向转换、分帧、播放回执和响应结束', async t => {
    const { bridge, socket, ready, observed } = fixture(t, { audioFormat: format });
    await ready();
    const input = Buffer.alloc(format.encoding === 'pcm16' ? 24002 : 4001, format.encoding === 'pcm16' ? 0 : 255);
    for (let i = 0; i < input.length; i += 317) bridge.sendAudio(input.subarray(i, i + 317));
    assert.equal(socket.frames.length, 24);
    assert.ok(socket.frames.every(frame => frame.length === 640 && frame.every(byte => byte === 0)));
    const run = { run_id: 'r', turn_id: 't' };
    socket.event('response.audio.started', run);
    socket.event('response.audio.context', { ...run, chunk_id: 'c' });
    socket.audio(Buffer.alloc(1920)); // 20 ms from voice service
    const [out, metadata] = observed.onAudio[0];
    assert.equal(out.length, format.encoding === 'pcm16' ? 960 : 160);
    assert.ok(out.every(byte => byte === (format.encoding === 'pcm16' ? 0 : 255)));
    assert.equal(metadata.itemId, 'r');
    socket.event('response.audio.done', run);
    socket.event('response.ended', run);
    assert.deepEqual(observed.onResponseDone, [[{ responseId: 'r', status: 'completed' }]]);
    assert.ok(!socket.events.some(event => event.action.startsWith('playback.')));
    const [mark, acknowledge] = observed.onMark[0];
    acknowledge();
    bridge.acknowledgeMark(mark);
    assert.deepEqual(socket.events.slice(-2), [
      { action: 'playback.chunk.completed', ...run, chunk_id: 'c' },
      { action: 'playback.completed', ...run },
    ]);
  });
}

test('附和后同一轮音频继续播放并收到完整播放回执', async t => {
  const { socket, ready, observed } = fixture(t);
  await ready();
  const run = { run_id: 'r', turn_id: 't' };
  socket.event('response.audio.started', run);
  socket.event('response.audio.context', { ...run, chunk_id: 'before' });
  socket.audio(Buffer.alloc(96));
  socket.event('input.speech.started');
  socket.event('input.transcript.updated', { text: '嗯' });
  socket.event('input.speech.stopped');
  socket.event('input.transcript.done', { text: '嗯' });
  socket.event('response.audio.context', { ...run, chunk_id: 'after' });
  socket.audio(Buffer.alloc(96));
  socket.event('response.audio.done', run);
  socket.event('response.ended', run);
  for (const [, acknowledge] of observed.onMark) acknowledge();
  assert.deepEqual(observed.onClearAudio, []);
  assert.deepEqual(observed.onAudio.map(([, metadata]) => metadata.itemId), ['r', 'r']);
  assert.deepEqual(observed.onEvent.flat().filter(event => event.type.startsWith('input_audio_buffer.')), [
    { direction: 'server', type: 'input_audio_buffer.speech_started' },
    { direction: 'server', type: 'input_audio_buffer.speech_stopped' },
  ]);
  assert.deepEqual(socket.events.filter(event => event.action.startsWith('playback.')), [
    { action: 'playback.chunk.completed', ...run, chunk_id: 'before' },
    { action: 'playback.chunk.completed', ...run, chunk_id: 'after' },
    { action: 'playback.completed', ...run },
  ]);
  assert.deepEqual(observed.onResponseDone, [[{ responseId: 'r', status: 'completed' }]]);
});

test('转写映射、插话截断、晚到的音频和回执不进入下一轮', async t => {
  const { socket, ready, observed } = fixture(t);
  await ready();
  const run = { run_id: 'old', turn_id: 't' };
  socket.event('input.transcript.updated', { text: '你' });
  socket.event('input.transcript.updated', { text: '你好' });
  socket.event('input.transcript.done', { text: '你好' });
  socket.event('input.transcript.revised', { text: '您好' });
  socket.event('output.transcript.updated', { ...run, text: '您' });
  socket.event('response.audio.started', run);
  socket.event('response.audio.context', { ...run, chunk_id: 'c' });
  socket.audio(Buffer.alloc(96));
  socket.event('input.speech.started');
  assert.deepEqual(observed.onClearAudio, []);
  assert.ok(!socket.events.some(event => event.action === 'playback.stopped'));
  socket.event('response.audio.stop', run);
  assert.deepEqual(observed.onClearAudio, [['barge-in']]);
  assert.deepEqual(socket.events.at(-1), { action: 'playback.stopped', ...run });
  socket.audio(Buffer.alloc(96));
  socket.event('response.interrupted', { ...run, text: '您好' });
  socket.event('response.ended', run);
  socket.event('response.audio.context', { ...run, chunk_id: 'late' });
  socket.audio(Buffer.alloc(96));
  observed.onMark[0][1]();
  assert.equal(socket.events.at(-1).action, 'playback.stopped');
  assert.equal(observed.onAudio.length, 1);
  assert.deepEqual(observed.onClearAudio, [['barge-in']]);
  assert.deepEqual(observed.onResponseDone, [[{ responseId: 'old', status: 'cancelled' }]]);
  assert.deepEqual(observed.onTranscript, [
    ['user', '你', false], ['user', '好', false], ['user', '你好', true], ['user', '您好', true],
    ['assistant', '您', false], ['assistant', '您好', true],
  ]);
  socket.event('response.audio.started', { run_id: 'new' });
  socket.event('response.audio.stop', run);
  socket.audio(Buffer.alloc(96));
  assert.equal(observed.onAudio[1][1].itemId, 'new');
});

test('卡片与换音色只产生本地诊断，省略空字段和卡片正文', async t => {
  const { bridge, socket, ready, observed } = fixture(t);
  await ready();
  for (const data of [null, {}, { card: [] }, { card: null }, { card: { title: 1, blocks: [{}] } },
    { card: { title: '提醒', blocks: {} } }, { card: { title: '提醒', blocks: [] } }]) {
    socket.event('response.card', data);
  }
  socket.event('voice_changed', { name: 123 });
  assert.deepEqual(observed.onEvent, []);
  assert.ok(bridge.isConnected());

  const card = { title: '提醒', blocks: [{ type: 'text', text: '喝水' }] };
  const data = { run_id: 'r', turn_id: 't', card_id: 'c', card };
  const voice = { name: 'speaker-1', label: '音色一', source: 'assistant' };
  socket.event('response.card', data);
  socket.event('voice_changed', voice);
  const cardEvent = { direction: 'server', type: 'response.card', responseId: 'r', itemId: 'c' };
  const voiceEvent = { direction: 'server', type: 'voice_changed', detail: voice.name };
  assert.deepEqual(observed.onEvent, [[cardEvent], [voiceEvent]]);
  socket.event('response.card', { card });
  socket.event('response.card', { card, run_id: '', card_id: 123 });
  socket.event('response.card', { card, run_id: 1, card_id: ' ' });
  socket.event('voice_changed', { name: '' });
  assert.deepEqual(observed.onEvent.slice(2).flat(), [
    { direction: 'server', type: 'response.card' }, { direction: 'server', type: 'response.card' },
    { direction: 'server', type: 'response.card' }, { direction: 'server', type: 'voice_changed' },
  ]);
});

test('默认音色按配置优先级发送，语气偏好只进入提示词', async t => {
  assert.ok(plugin.configSchema.safeParse({ speaker: 'zh_female_vv_uranus_bigtts' }).success);
  assert.equal(plugin.configSchema.safeParse({ speaker: 1 }).success, false);
  const cfg = { plugins: { entries: { 'vivic-voice': { config: { speaker: 'plugin-speaker', voice: '轻声' } } } } };
  for (const [raw, expected] of [
    [{}, 'plugin-speaker'], [{ speaker: 'talk-speaker' }, 'talk-speaker'],
    [{ speakerId: ' speaker-id ', speaker: 'talk-speaker' }, 'speaker-id'], [{ speaker: '   ' }, undefined],
  ]) {
    const { socket, ready } = fixture(t, { cfg, providerConfig: { apiKey: 'fixture-key', ...raw } });
    await ready();
    assert.deepEqual(socket.events.slice(1, -1), expected ? [{ action: 'change_voice', voice_name: expected }] : []);
    assert.equal(socket.events.at(-1).action, 'session.update');
    assert.equal(socket.events.at(-1).session.persona.prompt, '请简短回答\n声音偏好：轻声');
  }
});

test('共用同一助手时口头换声仅影响当次通话', async t => {
  for (const speaker of [undefined, 'owner-speaker']) {
    const request = { agentId: 'shared', providerConfig: { ...config, speaker, voice: '轻声' } };
    const first = fixture(t, request);
    await first.ready();
    first.socket.event('voice_changed', { source: 'assistant', name: 'family-speaker' });
    assert.deepEqual(first.observed.onEvent.at(-1), [{ direction: 'server', type: 'voice_changed', detail: 'family-speaker' }]);
    first.bridge.close();
    const next = await fixture(t, request).ready();
    assert.deepEqual(next.events.filter(event => event.action === 'change_voice'),
      speaker ? [{ action: 'change_voice', voice_name: speaker }] : []);
  }
  assert.deepEqual(openedStores, []);
});

test('配置音色被拒绝后继续通话，只有等待音色回执时才忽略该错误', async t => {
  const request = { providerConfig: { ...config, speaker: 'cloud-speaker' } };
  const { bridge, socket, connecting, observed } = fixture(t, request);
  socket.event('session_attached');
  assert.deepEqual(socket.events[1], { action: 'change_voice', voice_name: 'cloud-speaker' });
  socket.event('error', { error: { code: 'invalid_public_request' } });
  socket.event('session.updated');
  await connecting;
  bridge.sendAudio(Buffer.alloc(2304));
  assert.equal(socket.frames.length, 2);
  assert.deepEqual(observed.onError, []);
  assert.deepEqual(observed.onClose, []);
  socket.event('error', { code: 'invalid_public_request' });
  assert.deepEqual(observed.onClose, [['error']]);

  const next = fixture(t, request);
  next.socket.event('session_attached');
  assert.deepEqual(next.socket.events[1], { action: 'change_voice', voice_name: 'cloud-speaker' });
  next.socket.event('voice_changed', { source: 'client', name: 'cloud-speaker' });
  assert.deepEqual(next.observed.onEvent, [[{ direction: 'server', type: 'voice_changed', detail: 'cloud-speaker' }]]);
  next.socket.event('error', { code: 'invalid_public_request' });
  await assert.rejects(next.connecting, /语音服务出错/);
});

test('函数调用只执行一次，等结果确认和当前口播结束后继续', async t => {
  const { bridge, socket, ready, observed } = fixture(t);
  await ready();
  const item = { type: 'function_call', call_id: 'f', name: consult.name, arguments: '{"question":"查一下"}' };
  socket.event('response.function_call_arguments.done', item);
  socket.event('response.done', { response: { output: [item] } });
  assert.equal(observed.onToolCall.length, 1);
  const { callId, args } = observed.onToolCall[0][0];
  assert.deepEqual(args, { question: '查一下' });
  socket.event('response.audio.started', { run_id: 'ack' });
  bridge.submitToolResult(callId, { status: 'working' }, { willContinue: true });
  bridge.submitToolResult(callId, { answer: '已查到' });
  const output = socket.events.at(-1);
  assert.deepEqual(output, { action: 'conversation.item.create', item: {
    type: 'function_call_output', call_id: 'f', output: '{"answer":"已查到"}',
  } });
  socket.event('conversation.item.created', { item: output.item });
  assert.equal(socket.events.at(-1), output);
  socket.event('response.ended', { run_id: 'ack' });
  socket.event('conversation.item.created', { item: output.item });
  assert.deepEqual(socket.events.filter(event => event.action === 'response.create'), [
    { action: 'response.create', response: { call_ids: ['f'] } },
  ]);
});

test('原生委派使用宿主工具，进度、完成和取消均按调用隔离', async t => {
  const { bridge, socket, ready, observed } = fixture(t);
  await ready();
  const request = { delegation: { id: 'native' }, objective: '看看日程' };
  socket.event('session.delegation.created', request);
  socket.event('session.delegation.created', request);
  assert.equal(observed.onToolCall.length, 1);
  const call = observed.onToolCall[0][0];
  assert.equal(call.name, consult.name);
  assert.deepEqual(call.args, { question: request.objective });
  bridge.submitToolResult(call.callId, '正在查询', { willContinue: true });
  bridge.submitToolResult(call.callId, '没有安排');
  const replies = socket.events.filter(event => event.action === 'session.commentary.append');
  assert.deepEqual(replies.map(event => [event.delegation_id, event.status, event.content]), [
    ['native', 'in_progress', '正在查询'], ['native', 'completed', '没有安排'],
  ]);
  assert.notEqual(replies[0].event_id, replies[1].event_id);
  socket.event('session.delegation.created', { ...request, delegation: { id: 'cancel' } });
  const cancelled = observed.onToolCall.at(-1)[0].callId;
  socket.event('session.delegation.cancelled', { delegation_id: 'cancel' });
  assert.deepEqual(observed.onEvent.at(-1)[0], { direction: 'server', type: 'tool.call.cancelled', itemId: cancelled });
  bridge.submitToolResult(cancelled, '迟到的结果');
  assert.equal(socket.events.at(-1), replies[1]);
});

test('未开放的委派和损坏的函数参数都不会执行', async t => {
  const { socket, observed, ready } = fixture(t, { tools: [] });
  await ready();
  socket.event('session.delegation.created', { delegation: { id: 'd' }, objective: '办事' });
  assert.equal(socket.events.at(-1).status, 'failed');
  socket.event('response.function_call_arguments.done', { call_id: 'f', name: 'unknown', arguments: '{' });
  assert.equal(socket.events.at(-1).item.output, '本次请求未能完成');
  assert.deepEqual(observed.onToolCall, []);
});

test('握手失败不泄露服务端原文，迟到事件和重复关闭只通知一次', async t => {
  const { bridge, socket, connecting, observed } = fixture(t);
  socket.event('session_attached');
  socket.event('session.updated', { error: { message: 'Bearer private-key' } });
  await assert.rejects(connecting, /服务出错/);
  bridge.close();
  socket.event('session.updated');
  socket.audio(Buffer.alloc(96));
  assert.equal(observed.onError.length, 1);
  assert.doesNotMatch(observed.onError[0][0].message, /private-key/);
  assert.deepEqual(observed.onClose, [['error']]);
  assert.deepEqual(observed.onAudio, []);
});

test('真实 SDK 会话可以注册、收发、处理工具结果并主动打断', async t => {
  let socket;
  const outcomes = [], audio = [], clears = [], calls = [];
  const session = createRealtimeVoiceBridgeSession({
    provider: { ...provider, createBridge(request) {
      const bridge = provider.createBridge(request);
      bridge.Socket = class extends FakeSocket { constructor(...args) { super(...args); socket = this; } };
      return bridge;
    } },
    providerConfig: config, audioFormat: pcm, tools: [consult], markStrategy: 'ack-immediately',
    audioSink: { sendAudio: buffer => audio.push(buffer), clearAudio: reason => clears.push(reason) },
    onToolCall(call, owner) { calls.push(call); return owner.submitToolResult(call.callId, '已经办好'); },
    onResponseDone: outcome => outcomes.push(outcome),
  });
  t.after(() => session.close());
  const connecting = session.connect();
  socket.emit('open');
  socket.event('session_attached');
  socket.event('session.updated');
  await connecting;
  socket.event('session.delegation.created', { delegation: { id: 'd' }, objective: '办事' });
  assert.equal(calls.length, 1);
  assert.equal(socket.events.at(-1).action, 'session.commentary.append');
  socket.event('response.audio.started', { run_id: 'a', turn_id: 't' });
  socket.audio(Buffer.alloc(1920));
  session.handleBargeIn({ audioPlaybackActive: true });
  assert.deepEqual(clears, ['barge-in']);
  assert.equal(outcomes[0].status, 'cancelled');
  assert.equal(audio.length, 1);
  await session.close();
  socket.audio(Buffer.alloc(1920));
  assert.equal(audio.length, 1);
});

test('取消已确认的异步函数输出会撤销等待的续说', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { bridge, socket, ready, observed } = fixture(t);
  await ready();
  socket.event('response.audio.started', { run_id: 'r' });
  socket.event('response.function_call_arguments.done', { call_id: 'f', name: consult.name, arguments: { question: '办事' } });
  bridge.submitToolResult(observed.onToolCall[0][0].callId, '已完成');
  socket.event('conversation.item.created', { item: { call_id: 'f' } });
  socket.event('response.function_call.cancel_requested', { call_id: 'f' });
  t.mock.timers.tick(10_000);
  socket.event('response.ended', { run_id: 'r' });
  assert.ok(!socket.events.some(event => event.action === 'response.create'));
});

test('异步函数输出的等待有十秒上限，静默提交不会触发续说', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { bridge, socket, ready, observed } = fixture(t);
  await ready();
  socket.event('response.audio.started', { run_id: 'r' });
  for (const [id, suppressResponse] of [['spoken', false], ['silent', true]]) {
    socket.event('response.function_call_arguments.done', { call_id: id, name: consult.name, arguments: { question: '办事' } });
    bridge.submitToolResult(observed.onToolCall.at(-1)[0].callId, '结果', { suppressResponse });
    socket.event('conversation.item.created', { item: { call_id: id } });
  }
  t.mock.timers.tick(9_999);
  assert.ok(!socket.events.some(event => event.action === 'response.create'));
  t.mock.timers.tick(1);
  assert.deepEqual(socket.events.filter(event => event.action === 'response.create'), [
    { action: 'response.create', response: { call_ids: ['spoken'] } },
  ]);
});

test('握手超时、心跳无响应、远端关闭和连接中主动挂断均能收尾', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const timeout = fixture(t);
  t.mock.timers.tick(15_000);
  await assert.rejects(timeout.connecting, /握手超时/);
  const lost = fixture(t);
  await lost.ready();
  t.mock.timers.tick(15_000);
  const ping = lost.socket.events.at(-1);
  assert.equal(ping.action, 'ping');
  lost.socket.event('pong', { client_timestamp: ping.timestamp });
  for (let i = 0; i < 3; ++i) t.mock.timers.tick(15_000);
  assert.match(lost.observed.onError[0][0].message, /心跳/);
  assert.deepEqual(lost.observed.onClose, [['error']]);
  const clean = fixture(t);
  await clean.ready();
  clean.socket.emit('close', 1000);
  assert.deepEqual(clean.observed.onClose, [['completed']]);
  const opening = fixture(t);
  opening.bridge.close();
  await assert.rejects(opening.connecting, /已关闭/);
  await assert.rejects(opening.bridge.connect(), /已关闭/);
  assert.deepEqual(opening.observed.onClose, [['completed']]);
});

test('上下行重采样保持可听信号的音高与振幅', async t => {
  const { bridge, socket, ready, observed } = fixture(t);
  await ready();
  const tone = (rate, ms) => {
    const samples = rate * ms / 1000;
    const bytes = Buffer.alloc(samples * 2);
    for (let i = 0; i < samples; i++) bytes.writeInt16LE(Math.round(9000 * Math.sin(2 * Math.PI * 500 * i / rate)), i * 2);
    return bytes;
  };
  const verify = (bytes, rate) => {
    let crossings = 0, peak = 0, previous = 0;
    for (let i = 0; i < bytes.length; i += 2) {
      const sample = bytes.readInt16LE(i);
      if (previous <= 0 && sample > 0) crossings++;
      previous = sample;
      peak = Math.max(peak, Math.abs(sample));
    }
    assert.ok(Math.abs(crossings - 500 * bytes.length / (2 * rate)) <= 1);
    assert.ok(peak > 8500 && peak < 9500);
  };
  const mic = tone(24000, 100);
  for (let i = 0; i < mic.length; i += 277) bridge.sendAudio(mic.subarray(i, i + 277));
  verify(Buffer.concat(socket.frames), 16000);
  socket.event('response.audio.started', { run_id: 'r' });
  socket.audio(tone(48000, 100));
  verify(observed.onAudio[0][0], 24000);
});

test('上一轮的迟到停止事件不会清空下一轮已入队的音频', async t => {
  const { socket, ready, observed } = fixture(t);
  await ready();
  for (const run_id of ['old', 'new']) {
    const data = { run_id, turn_id: 't-' + run_id };
    socket.event('response.audio.started', data);
    socket.event('response.audio.context', { ...data, chunk_id: 'c' });
    socket.audio(Buffer.alloc(1920));
    if (run_id === 'old') socket.event('response.ended', data);
  }
  socket.event('response.interrupted', { run_id: 'old' });
  assert.equal(observed.onClearAudio.length, 0);
  observed.onMark[0][1]();
  observed.onMark[1][1]();
  assert.equal(socket.events.at(-1).run_id, 'new');
  assert.equal(socket.events.at(-1).action, 'playback.chunk.completed');
});
