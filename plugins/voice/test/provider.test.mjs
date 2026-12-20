import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import '../scripts/local-sdk.mjs';
const { default: plugin } = await import('../index.js');
const { VivicVoiceBridge } = await import('../src/bridge.js');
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

for (const name of ['VIVIC_VOICE_KEY', 'VIVIC_VOICE_URL']) {
  const previous = process.env[name];
  delete process.env[name];
  test.after(() => { if (previous !== undefined) process.env[name] = previous; });
}
test.afterEach(() => {
  delete process.env.VIVIC_VOICE_KEY;
  delete process.env.VIVIC_VOICE_URL;
});

const config = provider.resolveConfig({ rawConfig: { apiKey: 'fixture-key' } });
const originalStateDir = process.env.OPENCLAW_STATE_DIR;
const stateDir = mkdtempSync(join(import.meta.dirname, '.phone-'));
process.env.OPENCLAW_STATE_DIR = stateDir;
test.after(() => {
  if (originalStateDir === undefined) delete process.env.OPENCLAW_STATE_DIR;
  else process.env.OPENCLAW_STATE_DIR = originalStateDir;
  rmSync(stateDir, { recursive: true, force: true });
});
const shortRules = '先给结论，每次回复用 1–3 句口语短句。已知位置时直接查天气和周边，不再反问城市。付款、发送、删除和提交表单的最后一步由用户本人点击确认。';

function fixture(t, extra = {}) {
  const observed = {};
  const request = { providerConfig: config, audioFormat: pcm, tools: [consult], instructions: '请简短回答', ...extra };
  for (const callback of ['onAudio', 'onEvent', 'onReady', 'onClose', 'onError', 'onToolCall', 'onTranscript',
    'onClearAudio', 'onResponseDone', 'onMark']) {
    observed[callback] = [];
    if (!(callback in extra)) request[callback] = (...args) => observed[callback].push(args);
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

test('清单、SDK 注册和 Talk 密钥优先级一致', () => {
  const manifest = JSON.parse(readFileSync(new URL('../openclaw.plugin.json', import.meta.url)));
  assert.equal(plugin.id, 'vivic-voice');
  assert.deepEqual(manifest.contracts.realtimeVoiceProviders, [provider.id]);
  assert.equal(provider.id, 'vivic');
  assert.equal(provider.label, 'Vivic 语音');
  assert.deepEqual(provider.capabilities.transports, ['gateway-relay']);
  const defaults = provider.resolveConfig({ rawConfig: {} });
  assert.equal(defaults.model, 'duplex-live-1');
  assert.equal(defaults.cards, true);
  assert.equal(manifest.configSchema.properties.cards.default, true);
  assert.equal(defaults.url, 'wss://example.com/duplex/v1/realtime');
  const source = { source: 'env', provider: 'default', id: 'VIVIC_VOICE_KEY' };
  assert.ok(plugin.configSchema.safeParse({ apiKey: source }).success);
  assert.throws(() => provider.resolveConfig({ rawConfig: { apiKey: source } }), /unresolved SecretRef/);
  const cfg = { plugins: { entries: { 'vivic-voice': { config: { apiKey: 'plugin', model: 'plugin-model', voice: '轻声' } } } } };
  assert.equal(provider.resolveConfig({ cfg, rawConfig: {} }).apiKey, 'plugin');
  const resolved = provider.resolveConfig({ cfg, rawConfig: { model: 'talk-model', apiKey: 'talk' } });
  assert.deepEqual(resolved, { model: 'talk-model', voice: '轻声', speaker: undefined, url: defaults.url, apiKey: 'talk', cards: true });
  assert.equal(provider.isConfigured({ providerConfig: {} }), false);
  assert.throws(() => provider.createBridge({ providerConfig: {} }), { message: '还没开通语音。在电脑重跑安装命令，可领免费试用或填密钥。' });
  process.env.VIVIC_VOICE_KEY = '  environment  ';
  process.env.VIVIC_VOICE_URL = '  wss://custom.example/realtime  ';
  assert.equal(provider.resolveConfig({ rawConfig: {} }).apiKey, 'environment');
  assert.equal(provider.resolveConfig({ rawConfig: {} }).url, 'wss://custom.example/realtime');
});

test('拨号优先使用正式密钥，同类按 Talk、插件、网关环境顺序选择', async t => {
  process.env.VIVIC_VOICE_URL = 'wss://private.example/voice';
  for (const [talk, pluginKey, env, expected] of [
    ['vt_talk', 'vt_plugin', 'dl_env', 'dl_env'],
    ['vt_talk', 'dl_plugin', 'dl_env', 'dl_plugin'],
    ['dl_talk', 'dl_plugin', 'dl_env', 'dl_talk'],
    ['vt_talk', undefined, 'dl_env', 'dl_env'],
  ]) {
    process.env.VIVIC_VOICE_KEY = env;
    const cfg = { plugins: { entries: { 'vivic-voice': { config: { apiKey: pluginKey } } } } };
    const h = fixture(t, { cfg, providerConfig: { apiKey: talk } });
    await h.ready();
    assert.equal(h.socket.options.headers.Authorization, 'Bearer ' + expected);
    assert.equal(h.socket.url.origin, 'wss://private.example');
  }
  process.env.VIVIC_VOICE_KEY = 'vt_env';
  const cfg = { plugins: { entries: { 'vivic-voice': { config: { apiKey: 'vt_plugin' } } } } };
  assert.equal(provider.resolveConfig({ cfg, rawConfig: {} }).apiKey, 'vt_plugin');
  assert.equal(provider.resolveConfig({ cfg, rawConfig: { apiKey: 'vt_talk' } }).apiKey, 'vt_talk');
  const bridge = provider.createBridge({ cfg, providerConfig: { apiKey: 'vt_talk' } });
  let connects = 0;
  bridge.Socket = class { constructor() { connects++; } };
  await assert.rejects(bridge.connect(), { message: '免费语音试用只能连接官方语音服务' });
  assert.equal(connects, 0);
  cfg.plugins.entries['vivic-voice'].config.url = 'wss://plugin.example/voice';
  assert.equal(provider.resolveConfig({ cfg, rawConfig: {} }).url, 'wss://plugin.example/voice');
  assert.equal(provider.resolveConfig({ cfg, rawConfig: { url: 'wss://talk.example' } }).url, 'wss://talk.example');
  cfg.plugins.entries['vivic-voice'].config.apiKey = { source: 'env', provider: 'default', id: 'UNRESOLVED' };
  assert.equal(provider.resolveConfig({ cfg, rawConfig: { apiKey: 'dl_talk' } }).apiKey, 'dl_talk');
});

const selfUrl = 'wss://self.example/v1/realtime';
const officialUrl = 'wss://example.com/duplex/v1/realtime';
const conflictMessage = '语音密钥与语音服务地址配置不一致，请运行 npm run voice-key 或统一语音地址设置。';

for (const [name, talkUrl, envKey, envUrl] of [
  ['自建密钥与 Talk 的官方地址冲突', officialUrl, 'dl_self', selfUrl],
  ['官方密钥与 Talk 的自建地址冲突', selfUrl, 'dl_official', undefined],
]) {
  test(name + '时，提供方和直接拨号均在握手前报错', async () => {
    process.env.VIVIC_VOICE_KEY = envKey;
    if (envUrl) process.env.VIVIC_VOICE_URL = envUrl;
    const rawConfig = { apiKey: 'vt_talk', url: talkUrl };
    const resolved = provider.resolveConfig({ rawConfig });
    assert.equal(resolved.urlConflict, true);
    for (const providerConfig of [rawConfig, resolved]) {
      assert.throws(() => provider.createBridge({ providerConfig }), { message: conflictMessage });
    }

    const errors = [];
    let attempts = 0;
    class CountingSocket { constructor() { attempts++; } }
    const bridge = new VivicVoiceBridge({ onError: e => errors.push(e.message) }, resolved, CountingSocket);
    await assert.rejects(bridge.connect(), { message: conflictMessage });
    assert.deepEqual(errors, [conflictMessage]);
    assert.equal(attempts, 0);
  });
}

for (const [name, talkUrl, envKey, envUrl, expectedUrl] of [
  ['Talk 未设置地址时采用环境变量中的自建地址', undefined, 'dl_self', selfUrl, selfUrl],
  ['Talk 地址与正式密钥自带的官方地址一致', officialUrl, 'dl_official', officialUrl, officialUrl],
  ['地址比较兼容空格、域名大小写与默认端口', '  wss://EXAMPLE.COM:443/duplex/v1/realtime  ', 'dl_official', 'wss://example.com/duplex/v1/realtime', officialUrl],
]) {
  test(name + '，握手携带目标服务的正式密钥', async t => {
    process.env.VIVIC_VOICE_KEY = envKey;
    if (envUrl) process.env.VIVIC_VOICE_URL = envUrl;
    const providerConfig = provider.resolveConfig({ rawConfig: { apiKey: 'vt_talk', url: talkUrl } });
    const socket = await fixture(t, { providerConfig }).ready();
    assert.equal(socket.url.origin + socket.url.pathname, expectedUrl);
    assert.equal(socket.options.headers.Authorization, 'Bearer ' + envKey);
  });
}

test('替换试用凭证时检查每个更高层的显式地址，并按正式密钥所在层的优先级继承地址', () => {
  process.env.VIVIC_VOICE_KEY = 'dl_env';
  process.env.VIVIC_VOICE_URL = selfUrl;
  function resolve(talk, pluginConfig) {
    const cfg = { plugins: { entries: { 'vivic-voice': { config: pluginConfig } } } };
    return provider.resolveConfig({ cfg, rawConfig: talk });
  }
  const trial = { apiKey: 'vt_talk' };
  assert.equal(resolve({ ...trial, url: selfUrl }, { url: officialUrl }).urlConflict, true);
  assert.equal(resolve({ url: officialUrl }, { apiKey: 'vt_plugin' }).urlConflict, true);
  assert.equal(resolve({ ...trial, url: 'invalid url' }, { apiKey: 'dl_plugin' }).urlConflict, true);
  assert.equal(resolve(trial, { apiKey: 'dl_plugin', url: 'invalid url' }).urlConflict, true);
  // The paid key has no endpoint of its own: an explicit higher URL (even the
  // official one, possibly chosen only for the trial) must not be inherited.
  delete process.env.VIVIC_VOICE_URL;
  assert.equal(resolve({ ...trial, url: officialUrl }, {}).urlConflict, true);
  assert.equal(resolve({ ...trial, url: selfUrl }, {}).urlConflict, true);
  assert.ok(!resolve(trial, {}).urlConflict);
  process.env.VIVIC_VOICE_URL = selfUrl;

  for (const [talk, pluginUrl, expectedUrl] of [
    [{ ...trial, url: selfUrl }, undefined, selfUrl],
    [{ ...trial, url: officialUrl }, officialUrl, officialUrl],
    [{ url: officialUrl }, selfUrl, officialUrl], // 首个密钥就是正式密钥，沿用原有地址顺序。
  ]) {
    const result = resolve(talk, { apiKey: 'dl_plugin', url: pluginUrl });
    assert.equal(result.apiKey, 'dl_plugin');
    assert.equal(result.url, expectedUrl);
    assert.ok(!result.urlConflict);
  }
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
  assert.deepEqual(socket.events[1], { action: 'media.configure', output_audio: { format: 'pcm16', sample_rate: 24000 } });
  assert.equal(socket.events[2].action, 'session.update');
  assert.equal(socket.events[2].session.persona.prompt, '请简短回答\n' + shortRules);
  assert.equal(socket.events[2].session.tools[0].name, consult.name);
  assert.equal(socket.events[2].session.cards, true);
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

test('协商宿主要求的输出采样率，同速音频直接传给宿主', async t => {
  for (const rate of [24000, 16000]) {
    const { socket, observed, connecting } = fixture(t, { audioFormat: { ...pcm, sampleRateHz: rate } });
    socket.event('session_attached');
    assert.deepEqual(socket.events[1], { action: 'media.configure', output_audio: { format: 'pcm16', sample_rate: rate } });
    socket.event('media.configured', { output_audio: { format: 'pcm16', sample_rate: rate } });
    socket.event('session.updated');
    await connecting;
    const frame = Buffer.alloc(rate * 2 / 50, 0x55);
    socket.audio(frame);
    assert.equal(observed.onAudio[0][0], frame);
  }
});

test('旧云端拒绝协商或确认仍为 48 kHz，原音频继续降采样', async t => {
  for (const unsupported of [true, false]) {
    const { socket, observed, connecting } = fixture(t);
    socket.event('session_attached');
    if (unsupported) socket.event('error', { error: { code: 'unsupported_action', message: '暂不支持 media.configure' } });
    else socket.event('media.configured', { output_audio: { sample_rate: 48000 } });
    socket.event('session.updated');
    await connecting;
    socket.audio(Buffer.alloc(1920));
    assert.equal(observed.onAudio[0][0].length, 960);
    assert.deepEqual(observed.onError, []);
  }
});

test('推卡片接受布尔配置，通话设置优先于插件设置', async t => {
  assert.ok(plugin.configSchema.safeParse({ cards: true }).success);
  assert.equal(plugin.configSchema.safeParse({ cards: 'true' }).success, false);
  for (const [pluginCards, raw, expected] of [
    [undefined, {}, true], [true, { cards: false }, false], [false, { cards: true }, true],
    [false, {}, false], [false, { cards: 'true' }, false], ['false', {}, true],
  ]) {
    const cfg = { plugins: { entries: { 'vivic-voice': { config: { cards: pluginCards } } } } };
    const { ready } = fixture(t, { cfg, providerConfig: { apiKey: 'fixture-key', ...raw } });
    const socket = await ready();
    assert.equal(socket.events[2].session.cards, expected);
  }
});

test('握手文档中的推卡默认值和显式关闭与实际发包一致', async t => {
  const doc = readFileSync(new URL('../../../docs/dev/interfaces.md', import.meta.url), 'utf8');
  const handshake = doc.split('\n').find(line => line.startsWith('| `session.update`'));
  for (const [settings, value] of [[{}, true], [{ cards: false }, false]]) {
    const { ready } = fixture(t, { providerConfig: { apiKey: 'fixture-key', ...settings } });
    const socket = await ready();
    assert.equal(socket.events.find(event => event.action === 'session.update').session.cards, value);
    assert.match(handshake, value ? /语音插件默认显式传 `true`/ : /`cards: false`.*关闭推卡/);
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
    ['assistant', '您', false],
  ]);
  socket.event('response.audio.started', { run_id: 'new' });
  socket.event('response.audio.stop', run);
  socket.audio(Buffer.alloc(96));
  assert.equal(observed.onAudio[1][1].itemId, 'new');
});

test('卡片与换音色的诊断省略空字段和卡片正文，缺少编号的卡片不写转写', async t => {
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
  assert.deepEqual(observed.onTranscript, []);
  socket.event('response.ended', data);
  assert.equal(observed.onTranscript.length, 1);
});

const cardRun = { run_id: 'card-run', turn_id: 'turn' };
function pushCard(socket, id, card = { title: id, blocks: [{ type: 'text', text: '内容' }] }) {
  socket.event('response.card', { ...cardRun, card_id: id, card });
}
const fenceFor = (title, card) => '```card panel title="' + title + '"\n' + JSON.stringify(card) + '\n```';

function audioChunk(socket, run, id, charOffset, byteLength = 1920) {
  socket.event('response.audio.context', { ...run, chunk_id: id, char_offset: charOffset });
  socket.audio(Buffer.alloc(byteLength));
}

test('首张卡先建立输出，再写独立终稿；同编号只写一次，晚到卡不重开已结束轮次', async t => {
  const order = [];
  const { socket, ready, observed } = fixture(t, {
    onEvent: event => order.push(event.type), onTranscript: (...args) => order.push(args),
  });
  await ready();
  const title = '"进度"\r\n`' + '🌲'.repeat(40);
  const content = { title, icon: 'tree', blocks: [{ type: 'text', text: '第一行\n第二行' }] };
  const fence = fenceFor('”进度”\'' + '🌲'.repeat(35), content);
  pushCard(socket, 'card', { ...content, debug: '内部字段' });
  pushCard(socket, 'card', content);
  socket.event('response.ended', cardRun);
  pushCard(socket, 'card', content);
  const blank = { title: ' \n ', blocks: content.blocks };
  pushCard(socket, 'late', blank);
  assert.deepEqual(order, ['response.card', 'response.card', 'response.created', ['assistant', fence, true],
    'response.card', 'response.card', 'response.created', ['assistant', fenceFor('卡片', blank), true]]);
  assert.notEqual(observed.onResponseDone[1][0].responseId, cardRun.run_id);
  assert.deepEqual(observed.onAudio, []);
  assert.deepEqual(observed.onMark, []);
  assert.deepEqual(socket.events.map(event => event.action), ['attach_session', 'media.configure', 'session.update']);
});

test('去重限于单次通话，关闭推卡时只留诊断', async t => {
  for (const enabled of [true, true, false]) {
    const { socket, ready, observed } = fixture(t, { providerConfig: { ...config, cards: enabled } });
    await ready();
    socket.event('response.ended', cardRun);
    pushCard(socket, '相同编号');
    pushCard(socket, '相同编号');
    assert.equal(observed.onTranscript.length, enabled ? 1 : 0);
    assert.deepEqual(observed.onEvent.flat().map(event => event.type), enabled
      ? ['response.card', 'response.created', 'response.card'] : ['response.card', 'response.card']);
  }
});

for (const ending of ['output.transcript.done', 'response.interrupted', 'response.ended', 'close', 'barge-in', 'next-run']) {
  test('排队的卡片在助手定稿后按顺序写入一次：' + ending, async t => {
    const { bridge, socket, ready, observed } = fixture(t);
    await ready();
    socket.event('output.transcript.updated', { ...cardRun, text: '部分' });
    for (const id of ['卡一', '卡一', '卡二']) pushCard(socket, id);
    socket.event('response.ended', { run_id: 'other' });
    assert.deepEqual(observed.onTranscript, [['assistant', '部分', false]]);
    const final = { 'output.transcript.done': '定稿', 'response.interrupted': '部分' }[ending];
    if (ending === 'close') bridge.close();
    else if (ending === 'barge-in') bridge.handleBargeIn();
    else if (ending === 'next-run') socket.event('response.audio.started', { run_id: 'next' });
    else {
      if (final) audioChunk(socket, cardRun, 'first', final.length);
      if (ending === 'response.interrupted') observed.onMark[0][1]();
      socket.event(ending, ending === 'response.ended' ? cardRun : { ...cardRun, text: final });
      if (ending === 'output.transcript.done') {
        socket.event('response.audio.done', cardRun);
        observed.onMark[0][1]();
      }
    }
    socket.event('response.ended', cardRun);
    bridge.close();
    assert.deepEqual(observed.onTranscript, [
      ['assistant', '部分', false], ...(final ? [['assistant', final, true]] : []),
      ...['卡一', '卡二'].map(title => ['assistant', fenceFor(title, { title, blocks: [{ type: 'text', text: '内容' }] }), true]),
    ]);
    assert.equal(observed.onAudio.length, final ? 1 : 0);
  });
}

test('先到的多张卡等同轮口播定稿，其他轮的卡留在各自轮次', async t => {
  const { socket, ready, observed } = fixture(t);
  await ready();
  const other = { run_id: 'other', turn_id: 'other-turn' };
  const card = title => ({ title, blocks: [{ type: 'text', text: title }] });
  pushCard(socket, 'a', card('第一张'));
  socket.event('response.card', { ...other, card_id: 'b', card: card('另一轮') });
  pushCard(socket, 'c', card('第二张'));
  assert.deepEqual(observed.onTranscript, []);
  socket.event('output.transcript.updated', { ...cardRun, text: '九点' });
  socket.event('output.transcript.done', { ...cardRun, text: '九点出发' });
  audioChunk(socket, cardRun, 'first');
  observed.onMark[0][1]();
  socket.event('response.audio.done', cardRun);
  const expected = [
    ['assistant', '九点', false], ['assistant', '九点出发', true],
    ...['第一张', '第二张'].map(title => ['assistant', fenceFor(title, card(title)), true]),
  ];
  assert.deepEqual(observed.onTranscript, expected);
  socket.event('response.ended', cardRun);
  socket.event('output.transcript.done', { ...other, text: '换车' });
  audioChunk(socket, other, 'other', '换车'.length);
  observed.onMark[1][1]();
  socket.event('response.interrupted', { ...other, text: '换车' });
  assert.deepEqual(observed.onTranscript, [...expected, ['assistant', '换车', true],
    ['assistant', fenceFor('另一轮', card('另一轮')), true]]);
});

test('提前抵达的卡片不会占用另一轮的输出或丢掉本轮稍后的口播', async t => {
  const { socket, ready, observed } = fixture(t);
  await ready();
  pushCard(socket, '卡一');
  const other = { run_id: 'other', turn_id: 'other-turn' };
  socket.event('output.transcript.done', { ...other, text: '前一轮' });
  audioChunk(socket, other, 'first');
  observed.onMark[0][1]();
  socket.event('response.audio.done', other);
  socket.event('response.ended', other);
  socket.event('output.transcript.done', { ...cardRun, text: '卡片说明' });
  audioChunk(socket, cardRun, 'second');
  observed.onMark[1][1]();
  socket.event('response.audio.done', cardRun);
  socket.event('response.ended', cardRun);
  assert.deepEqual(observed.onTranscript, [
    ['assistant', '前一轮', true], ['assistant', '卡片说明', true],
    ['assistant', fenceFor('卡一', { title: '卡一', blocks: [{ type: 'text', text: '内容' }] }), true],
  ]);
});

test('无口播的中断和挂断都写卡，所有轮次的临时转写都不冒充已播文字', async t => {
  for (const action of ['response.interrupted', 'close']) {
    const { socket, ready, observed, bridge } = fixture(t);
    await ready();
    pushCard(socket, 'a');
    pushCard(socket, 'a');
    if (action === 'close') {
      socket.event('output.transcript.updated', { ...cardRun, text: '合成中' });
      socket.event('response.audio.context', { ...cardRun, chunk_id: 'unheard' });
      socket.audio(Buffer.alloc(1920, 1)); // no playback acknowledgement
      socket.event('response.card', { run_id: 'b', card_id: 'b', card: { title: 'b', blocks: [{ type: 'text', text: '内容' }] } });
      bridge.close();
    } else {
      socket.event(action, cardRun);
    }
    const titles = action === 'close' ? ['a', 'b'] : ['a'];
    assert.deepEqual(observed.onTranscript.filter(([, , final]) => final), titles.map(title =>
      ['assistant', fenceFor(title, { title, blocks: [{ type: 'text', text: '内容' }] }), true]));
  }
});

test('迟到或乱序的回执只确认本轮连续播完的文字，服务端先结束也不会提前写全文', async t => {
  for (const ending of ['close', 'barge-in', 'complete']) {
    const { socket, bridge, ready, observed } = fixture(t);
    await ready();
    const card = { title: '行程', blocks: [{ type: 'text', text: '安排' }] };
    const parts = ['上午看展。', '中午吃饭。', '下午回家。'];
    const text = parts.join('');
    pushCard(socket, 'card', card);
    socket.event('output.transcript.done', { ...cardRun, text });
    for (let i = 0; i < parts.length; i++) {
      socket.event('response.cue', { ...cardRun, chunk_id: String(i), char_offset: parts.slice(0, i + 1).join('').length });
      audioChunk(socket, cardRun, String(i));
    }
    socket.event('response.audio.done', cardRun);
    socket.event('response.ended', cardRun);
    const [first, second, last] = observed.onMark.map(([, ack]) => ack);
    first();
    last();
    assert.deepEqual(observed.onTranscript, []);
    if (ending === 'complete') second();
    if (ending === 'barge-in') {
      bridge.handleBargeIn();
      assert.equal(observed.onTranscript.length, 2);
    }
    bridge.close();
    second();
    assert.deepEqual(observed.onTranscript, [
      ['assistant', ending === 'complete' ? text : parts[0], true], ['assistant', fenceFor(card.title, card), true],
    ]);
  }
});

for (const boundary of ['context', 'checkpoint', 'audio_ms']) {
  test('普通口播挂断只保存手机确认的首句，句末来自 ' + boundary, async t => {
    const { socket, bridge, ready, observed } = fixture(t);
    await ready();
    const first = '看到🌙了。';
    const text = first + '我们回家吧。';
    socket.event('output.transcript.updated', { ...cardRun, text });
    // 24 kHz output needs groups of four input bytes. Two bytes carry into the next block.
    audioChunk(socket, cardRun, 'first', boundary === 'context' ? first.length : undefined, 1922);
    observed.onMark[0][1]();
    if (boundary !== 'context') {
      const knownChunk = boundary === 'checkpoint';
      socket.event('output.transcript.checkpoint', { ...cardRun, chunk_id: knownChunk ? 'first' : 'unmapped',
        char_offset: first.length, audio_ms: knownChunk ? 1922 / 96 : 20 });
    }
    audioChunk(socket, cardRun, 'second', text.length, 1918);
    bridge.close();
    observed.onMark[1][1](); // the late receipt cannot extend history
    assert.deepEqual(observed.onTranscript, [['assistant', text, false], ['assistant', first, true]]);
  });
}

test('普通口播插话只保留连续确认的前缀，服务端可以截短已播文字', async t => {
  const first = '上午看展。';
  const text = first + '下午回家。';
  for (const [offset, acknowledged, cut, expected] of [
    [first.length, true, text, first],
    [first.length, true, '上午', '上午'],
    [first.length, true, '下午', first],
    [first.length, false, text, ''],
    [undefined, true, text, ''], // older service with no transcript boundaries
  ]) {
    const { socket, bridge, ready, observed } = fixture(t);
    await ready();
    socket.event('output.transcript.done', { ...cardRun, text });
    audioChunk(socket, cardRun, 'first', offset);
    if (acknowledged) observed.onMark[0][1]();
    bridge.handleBargeIn();
    socket.event('response.interrupted', { ...cardRun, text: cut });
    assert.deepEqual(observed.onTranscript, expected ? [['assistant', expected, true]] : []);
  }
});

test('句末尾包不足一个采样组时要等拼齐后的音频收到回执', async t => {
  for (const heardTail of [false, true]) {
    const { socket, bridge, ready, observed } = fixture(t);
    await ready();
    const first = '看到月亮了。';
    socket.event('output.transcript.done', { ...cardRun, text: first + '回家吧。' });
    audioChunk(socket, cardRun, 'body');
    observed.onMark[0][1]();
    audioChunk(socket, cardRun, 'tail', first.length, 2);
    assert.equal(observed.onMark.length, 1);
    audioChunk(socket, cardRun, 'next', undefined, 2);
    if (heardTail) observed.onMark[1][1]();
    bridge.close();
    assert.deepEqual(observed.onTranscript, heardTail ? [['assistant', first, true]] : []);
  }
});

test('本地打断后补到的句末定位仍绑定已播块，服务端可以进一步截短', async t => {
  const { socket, bridge, ready, observed } = fixture(t);
  await ready();
  const first = '上午看展。';
  socket.event('output.transcript.done', { ...cardRun, text: first + '下午回家。' });
  audioChunk(socket, cardRun, 'first');
  observed.onMark[0][1]();
  bridge.handleBargeIn();
  socket.event('output.transcript.checkpoint', { ...cardRun, chunk_id: 'first', audio_ms: 20, char_offset: first.length });
  audioChunk(socket, cardRun, 'late');
  socket.event('response.interrupted', { ...cardRun, text: '上午' });
  assert.equal(observed.onAudio.length, 1);
  assert.deepEqual(observed.onTranscript, [['assistant', '上午', true]]);
});

test('取消后服务端的截断文字不能越过已播 cue，也不能认领取消后丢弃的音频', async t => {
  for (const withCue of [true, false]) {
    const { socket, bridge, ready, observed } = fixture(t);
    await ready();
    const text = '上午看展。下午回家。';
    const card = { title: '行程', blocks: [{ type: 'text', text: '安排' }] };
    pushCard(socket, 'card', card);
    socket.event('output.transcript.done', { ...cardRun, text });
    if (withCue) socket.event('response.cue', { ...cardRun, chunk_id: 'first', char_offset: 5 });
    audioChunk(socket, cardRun, 'first');
    observed.onMark[0][1]();
    bridge.handleBargeIn();
    audioChunk(socket, cardRun, 'late');
    socket.event('response.interrupted', { ...cardRun, text });
    assert.equal(observed.onAudio.length, 1);
    assert.deepEqual(observed.onTranscript, [
      ...(withCue ? [['assistant', '上午看展。', true]] : []), ['assistant', fenceFor(card.title, card), true],
    ]);
  }
});

test('没有播放回执接口时按实际转发进度保存，时间 cue 只覆盖已送达的音频', async t => {
  for (const [rate, finish] of [[48000, false], [48000, true], [24000, false], [24000, true]]) {
    const { socket, ready, bridge, observed } = fixture(t, { onMark: undefined });
    await ready();
    socket.event('media.configured', { output_audio: { sample_rate: rate } });
    const first = '已到。';
    const text = first + '还在路上。';
    socket.event('output.transcript.done', { ...cardRun, text });
    audioChunk(socket, cardRun, 'first', undefined, rate * 2 / 50); // 20 ms
    socket.event('response.cue', { ...cardRun, chunk_id: null, audio_ms: 20, char_offset: first.length });
    socket.event('response.cue', { ...cardRun, chunk_id: null, audio_ms: 40, char_offset: text.length });
    assert.deepEqual(observed.onTranscript, []);
    if (finish) {
      audioChunk(socket, cardRun, 'last', undefined, rate * 2 / 50);
      socket.event('response.audio.done', cardRun);
    }
    bridge.close();
    assert.deepEqual(observed.onTranscript, [['assistant', finish ? text : first, true]]);
  }
});

test('语音围栏移除接口和无效链接，清单保留文字，整卡滤空时只留诊断', async t => {
  const { socket, ready, observed } = fixture(t);
  await ready();
  const allowed = { title: '文档', url: 'https://api.example.org/v1/docs/guide' };
  const blocked = ['http://[::ffff:7f00:1]/local', 'https://example.org/tools/invoke?key=test',
    'https://api.example.org/v1/weather', '/api/chat/media', 'javascript:void(0)', 'https://',
    'https://example.org/redirect?next=http://localhost/private', 'https://example.org/[入口](/tools/invoke)'];
  const invalid = [null, { title: '缺少网址' }, ...blocked.map(url => ({ title: '接口', url }))];
  const listItem = { title: '报名', lines: ['周五前'], done: false };
  const mixed = { title: '资料', blocks: [
    { type: 'links', items: [...invalid, allowed] }, { type: 'links', items: invalid },
    { type: 'list', items: [{ ...listItem, url: blocked[0] }, allowed] }, { type: 'text' },
  ] };
  pushCard(socket, 'empty', { title: '空', blocks: [{ type: 'links', items: invalid }, { type: 'text', text: 12 }] });
  pushCard(socket, 'mixed', mixed);
  socket.event('response.ended', cardRun);
  assert.equal(observed.onEvent.filter(([event]) => event.type === 'response.card').length, 2);
  assert.deepEqual(observed.onTranscript, [['assistant', fenceFor('资料', { title: '资料', blocks: [
    { type: 'links', items: [allowed] }, { type: 'list', items: [listItem, allowed] },
  ] }), true]]);
});

test('非法卡和超长围栏不写，8000 字符的围栏完整保留', async t => {
  const { socket, ready, observed } = fixture(t);
  await ready();
  for (const blocks of [[], [null], [42], [{ type: 'mindmap' }], Array(5).fill({ type: 'text' })]) {
    pushCard(socket, 'invalid', { title: '卡', blocks });
  }
  pushCard(socket, 'invalid', { title: '卡', icon: 1, blocks: [{ type: 'text', text: '内容' }] });
  const card = { title: '卡', blocks: [{ type: 'text', text: '' }] };
  const length = 8000 - fenceFor('卡', card).length;
  card.blocks[0].text = '字'.repeat(length + 1);
  pushCard(socket, '边界', card);
  assert.deepEqual(observed.onEvent.at(-1), [{ direction: 'server', type: 'response.card', responseId: cardRun.run_id, itemId: '边界' }]);
  assert.deepEqual(observed.onTranscript, []);
  card.blocks[0].text = '字'.repeat(length);
  pushCard(socket, '边界', card);
  socket.event('response.ended', cardRun);
  assert.deepEqual(observed.onTranscript, [['assistant', fenceFor('卡', card), true]]);
});

test('附着时读取最新手机实况，保留原始指令、声音偏好和短句规则，过期不再注入', async t => {
  const path = join(stateDir, 'vivic-device-context.json');
  t.after(() => rmSync(path, { force: true }));
  const data = { precision: 'precise', city: '杭州', district: '西湖区', lat: 30.255, lon: 120.151,
    localTime: '12:30', timeZone: 'Asia/Shanghai', todaySchedule: ['14:00 会议'], topTodos: ['取件'] };
  for (const fresh of [true, false]) {
    const { socket, ready } = fixture(t, { providerConfig: { ...config, voice: '轻声' } });
    writeFileSync(path, JSON.stringify({ ...data, updatedAtMs: Date.now() - (fresh ? 1000 : 21600000) }));
    await ready();
    const prompt = socket.events.find(event => event.action === 'session.update').session.persona.prompt;
    assert.ok(prompt.startsWith('请简短回答\n声音偏好：轻声\n'));
    assert.ok(prompt.endsWith(shortRules));
    for (const term of ['当前手机实况', '杭州', '西湖区', '30.255', '120.151', '12:30', 'Asia/Shanghai', '14:00 会议', '取件'])
      assert.equal(prompt.includes(term), fresh, term);
  }
});

test('默认音色按配置优先级发送，语气偏好只进入提示词', async t => {
  assert.ok(plugin.configSchema.safeParse({ speaker: 'multi_female_vv_v3_uranus_bigtts' }).success);
  assert.equal(plugin.configSchema.safeParse({ speaker: 1 }).success, false);
  const cfg = { plugins: { entries: { 'vivic-voice': { config: { speaker: 'plugin-speaker', voice: '轻声' } } } } };
  for (const [raw, expected] of [
    [{}, 'plugin-speaker'], [{ speaker: 'talk-speaker' }, 'talk-speaker'],
    [{ speakerId: ' speaker-id ', speaker: 'talk-speaker' }, 'speaker-id'], [{ speaker: '   ' }, undefined],
  ]) {
    const { socket, ready } = fixture(t, { cfg, providerConfig: { apiKey: 'fixture-key', ...raw } });
    await ready();
    assert.deepEqual(socket.events.slice(2, -1), expected ? [{ action: 'change_voice', voice_name: expected }] : []);
    assert.equal(socket.events.at(-1).action, 'session.update');
    assert.equal(socket.events.at(-1).session.persona.prompt, '请简短回答\n声音偏好：轻声\n' + shortRules);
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
  assert.deepEqual(socket.events[2], { action: 'change_voice', voice_name: 'cloud-speaker' });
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
  assert.deepEqual(next.socket.events[2], { action: 'change_voice', voice_name: 'cloud-speaker' });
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

const trialEmpty = '免费语音已用完。在电脑重跑安装填密钥，或去 vivic.example.com 开通。';
const trialExpired = '免费语音已过期。在电脑重跑安装填密钥，或去 vivic.example.com 开通。';
const trialInvalid = '语音试用凭证已失效。在电脑重跑安装填密钥，或去 vivic.example.com 开通。';
const siteFull = '今天免费试用名额已满，明天再试，或在电脑填密钥。';

test('拒绝握手时仅映射白名单错误码和状态，丢弃响应原文', async t => {
  for (const [code, status, key, message] of [
    [' trial_exhausted ', 401, 'dl_test', trialEmpty], ['trial_expired', 402, 'vt_test', trialExpired],
    ['trial_invalid', 401, 'vt_test', trialInvalid],
    ['trial_concurrent_limit', 429, 'vt_test', '另一台设备正在语音通话，挂断后再拨。'],
    ['trial_site_exhausted', 429, 'vt_test', siteFull],
    ['trial_busy', 429, 'vt_test', '现在试用的人较多，稍后再拨。'],
    ['trial_rate_limited', 429, 'vt_test', '现在试用的人较多，稍后再拨。'],
    ['private-text', 402, 'vt_test', trialEmpty], ['private-text', 402, 'dl_test', '语音服务额度不足'],
    ['toString', 429, 'vt_test', '语音服务请求过于频繁'],
    ['', 401, 'vt_test', trialInvalid], ['private-text', 401, 'dl_test', '语音服务拒绝了连接'],
  ]) {
    const h = fixture(t, { providerConfig: { ...config, apiKey: key } });
    const res = { statusCode: status, headers: { 'x-vivic-error-code': code }, destroy() {} };
    h.socket.emit('unexpected-response', { destroy() {} }, res);
    await assert.rejects(h.connecting, { message });
    assert.deepEqual(h.observed.onError.map(([e]) => e.message), [message]);
  }
});

test('通话时限和试用熔断在正常关闭前报告一次，也支持握手期间关闭', async t => {
  for (const [code, message] of [
    ['trial_exhausted', trialEmpty], ['trial_expired', trialExpired], ['trial_invalid', trialInvalid],
    ['trial_session_limit', '试用单次最长 5 分钟，已挂断。重新拨打可继续用。'],
    ['trial_site_exhausted', siteFull], ['trial_limit', '本次语音体验时长已到。'],
    ['max_duration', '单次语音通话已达 1 小时上限。'],
    ['private-text', '语音服务已结束通话'],
  ]) {
    const h = fixture(t);
    if (code !== 'trial_invalid') await h.ready();
    h.socket.event('session.closing', { code, reason: 'private-text', reconnect: false });
    h.socket.emit('close', 1000);
    if (code === 'trial_invalid') await assert.rejects(h.connecting, { message });
    assert.deepEqual(h.observed.onError.map(([e]) => e.message), [message]);
    assert.deepEqual(h.observed.onClose, [['error']]);
  }
});

test('试用凭证在创建套接字之前校验目标，仅接受官方入口，所有本机地址均拒绝试用', async t => {
  for (const url of ['wss://custom.example', 'wss://voice.example.com', 'wss://example.com.example',
    'wss://example.com@private.example', 'ws://example.com', 'https://localhost', 'invalid url',
    'wss://example.com:8443/duplex/v1/realtime', 'wss://example.com/custom/realtime', 'wss://example.com/duplex/v1/realtime/extra',
    'wss://example.com/vivic/core/v1/realtime', config.url + '?route=custom', config.url + '#other', 'ws://127.0.0.1/other',
    'ws://127.0.0.1:18797/v1/realtime', 'wss://localhost/duplex/v1/realtime', 'wss://[::1]/duplex/v1/realtime',
    'wss://example.com./duplex/v1/realtime', 'wss://user:pw@example.com/duplex/v1/realtime']) {
    let connects = 0;
    const errors = [];
    const bridge = provider.createBridge({ providerConfig: { ...config, apiKey: 'vt_fixture', url }, onError: e => errors.push(e.message) });
    bridge.Socket = class { constructor() { connects++; } };
    await assert.rejects(bridge.connect(), { message: '免费语音试用只能连接官方语音服务' });
    assert.equal(connects, 0, url);
    assert.deepEqual(errors, ['免费语音试用只能连接官方语音服务']);
  }
  for (const [url, apiKey] of [['ws://127.0.0.1:3210/v1/realtime', 'dl_test'], ['ws://[::1]/duplex/v1/realtime', 'dl_test'],
    ['wss://EXAMPLE.COM:443/duplex/v1/realtime', 'vt_test'], ['ws://localhost/v1/realtime', 'dl_test'], [config.url, 'vt_test'], ['wss://private.example', 'dl_test']]) {
    const h = fixture(t, { providerConfig: { ...config, url, apiKey } });
    await h.ready();
    assert.equal(h.socket.options.headers.Authorization, 'Bearer ' + apiKey);
  }
});
