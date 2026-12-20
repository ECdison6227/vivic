import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { registerHome } from '../index.js';
import { LocalMeetingAsr, localAsrUrl } from '../lib/live-local-asr.js';
import { MobileMemory } from '../lib/memory-mobile.js';
import { listConnectors } from '../lib/connectors-mobile.js';
import { MeetingService, outlineMeetingWithLlm } from '../lib/meetings.js';
import { getVoicePrefs, voiceSample } from '../lib/voice-prefs.js';
import { hostFunction } from '../test-support/host.mjs';

const createGatewayEvents = await hostFunction('gateway-events', 'createPluginServiceGatewayEvents');
const phone = 'e'.repeat(64);
const meetingId = 'v23_local_0001';
const llmConfig = { baseUrl: 'https://llm.invalid/v1', model: 'offline-model' };
const nextTurn = () => new Promise(resolve => setImmediate(resolve));

class LocalSocket extends EventEmitter {
  static instances = [];
  sent = [];
  bufferedAmount = 0;
  constructor(url, options) {
    super();
    this.url = url;
    this.options = options;
    LocalSocket.instances.push(this);
  }
  open() { this.emit('open'); }
  ready() { this.open(); this.message({ header: { event: 'task-started' } }); }
  send(frame) { this.sent.push(frame); }
  message(message) { this.emit('message', Buffer.from(JSON.stringify(message)), false); }
  close() { this.closed = true; this.emit('close'); }
  terminate() { this.terminated = true; }
  disconnect() { this.close(); }
}

function meetingService(t, options = {}) {
  const root = fs.mkdtempSync(join(import.meta.dirname, '.test-v23-'));
  const service = new MeetingService({
    store: {}, uploadsDir: join(root, 'uploads'), workspaceDir: join(root, 'workspace'), ...options,
  });
  t.after(async () => {
    service.close();
    if (service.captionRevisions.size) await Promise.all([...service.captionRevisions]);
    fs.rmSync(root, { recursive: true, force: true });
  });
  return service;
}

function mobileFixture(t, { config = {}, pluginConfig = {}, meetingOptions = {} } = {}) {
  const root = fs.mkdtempSync(join(import.meta.dirname, '.test-v23-rpc-'));
  const methods = new Map();
  let service;
  const api = {
    pluginConfig: { pairedDeviceId: phone, tvDeviceIds: [], ...pluginConfig,
      push: { fcm: { serviceAccountPath: join(root, 'missing-fcm.json') } } },
    config: {
      gateway: { bind: 'lan', port: 18789, tls: { enabled: true } },
      agents: { defaults: { workspace: join(root, 'workspace') } },
      ...config,
    },
    runtime: { state: { resolveStateDir: () => root } },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    on() {}, registerNodeInvokePolicy() {},
    registerGatewayMethod(name, handler, { scope }) { methods.set(name, { handler, scope }); },
    registerService(record) { service = record; },
  };
  registerHome(api, async () => ({ ok: true }), () => new Set(), async () => ({
    ok: true, payload: { ok: true, config: api.config, hash: 'snapshot' },
  }), meetingOptions);
  const gatewayEvents = createGatewayEvents({ pluginId: service.id, broadcast() {}, lease: { assertActive() {} } });
  service.start({ config: api.config, logger: api.logger, gatewayEvents });
  t.after(async () => {
    await service.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });
  async function request(name, params = {}) {
    let result;
    await methods.get('vivic.' + name).handler({
      client: { connId: 'v23-phone', connect: { role: 'operator', device: { id: phone } },
        internal: { authenticatedOperator: true } },
      context: {}, params,
      respond(ok, payload, error) { result = ok ? payload : { error }; },
    });
    return result;
  }
  return { request, root, workspace: api.config.agents.defaults.workspace };
}

test('LocalMeetingAsr 仅连接三种 loopback，[::1] 与 ::1 均兼容且拒绝公网 SSRF', t => {
  const original = process.env.VIVIC_LOCAL_ASR_URL;
  try {
    delete process.env.VIVIC_LOCAL_ASR_URL;
    for (const raw of ['ws://127.0.0.1:6016', 'ws://[::1]:6016', 'ws://localhost:6016']) {
      assert.equal(localAsrUrl({ localAsrUrl: raw }, {}), raw + '/');
    }
    assert.equal(localAsrUrl({ localAsrUrl: 'ws://[::1]:6016' }, {}).includes('[::1]'), true);
    t.mock.getter(URL.prototype, 'hostname', () => '::1');
    assert.equal(localAsrUrl({ localAsrUrl: 'ws://[::1]:6016' }, {}), 'ws://[::1]:6016/');
    t.mock.restoreAll();
    for (const raw of ['ws://8.8.8.8:6016', 'ws://192.168.1.5:6016', 'ws://[::ffff:127.0.0.1]:6016', 'ws://::1:6016',
      'wss://localhost:6016', 'ws://localhost:6016/?next=ws://8.8.8.8', 'ws://user@localhost:6016']) {
      assert.throws(() => localAsrUrl({ localAsrUrl: raw }, {}), TypeError, raw);
    }
  } finally {
    if (original === undefined) delete process.env.VIVIC_LOCAL_ASR_URL;
    else process.env.VIVIC_LOCAL_ASR_URL = original;
  }
});

test('LocalMeetingAsr 在 open 前缓存 PCM，open 后发送二进制、EOS 和 speaker 字段', async t => {
  LocalSocket.instances.length = 0;
  const asr = new LocalMeetingAsr({ url: 'ws://127.0.0.1:6016', WebSocket: LocalSocket });
  t.after(() => asr.close());
  const utterances = [];
  asr.on('utterance', value => utterances.push(value));
  const first = Buffer.alloc(2, 1), second = Buffer.alloc(2, 2);
  const started = asr.start();
  asr.push(first);
  assert.deepEqual(asr.ws.sent, []);
  asr.ws.open();
  assert.equal(await started, true);
  asr.push(second);
  assert.deepEqual(asr.ws.sent, ['{"cmd":"config","mode":"meeting"}', Buffer.from([1, 1]), second]);
  asr.ws.message({ key: 7, text: '确认上线。', definite: true, start_ms: 20, end_ms: 140,
    speaker_id: 'spk_A\n', speaker_label: ' 说话人 A\r' });
  assert.deepEqual(utterances, [{ key: '7', text: '确认上线。', definite: true, startMs: 20, endMs: 140,
    speakerId: 'spk_A', speakerLabel: '说话人 A' }]);
  const stopped = asr.finish();
  assert.equal(asr.ws.sent.at(-1), 'EOS');
  asr.ws.close();
  assert.equal(await stopped, true);
  assert.equal(asr.ws, undefined);
});

test('LocalMeetingAsr 握手超时释放连接并回退', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const asr = new LocalMeetingAsr({ url: 'ws://localhost:6016', WebSocket: LocalSocket, handshakeTimeoutMs: 1200 });
  const started = asr.start();
  const ws = asr.ws;
  assert.equal(ws.options.handshakeTimeout, 1200);
  t.mock.timers.tick(1199);
  assert.equal(asr.isClosed, false);
  t.mock.timers.tick(1);
  assert.equal(await started, false);
  assert.equal(await asr.finish(), false);
  assert.equal(ws.terminated, true);
});

test('LocalMeetingAsr waiting 缓冲超过 320000 字节立即 close 且拒绝推流', async () => {
  const queued = new LocalMeetingAsr({ url: 'ws://localhost:6016', WebSocket: LocalSocket });
  queued.start();
  const socket = queued.ws;
  for (let count = 0; count < 5; count += 1) queued.push(Buffer.alloc(64_000));
  assert.equal(queued.bytes, 320_000);
  assert.equal(queued.isClosed, false);
  assert.throws(() => queued.push(Buffer.alloc(65_536)), { code: 'UNAVAILABLE' });
  assert.equal(queued.bytes, 0);
  assert.deepEqual(queued.pending, []);
  assert.equal(socket.terminated, true);
  assert.equal(await queued.finish(), false);
});

test('双通道 local-first 优先本地、bailian-first 优先云端，均不可用显式 segment-fallback', async t => {
  const sockets = [];
  class Socket extends LocalSocket {
    constructor(url, options) {
      super(url, options);
      sockets.push(this);
    }
  }
  const localFirst = meetingService(t, { WebSocket: Socket, meetingAsrMode: 'local-first', asrKey: () => 'offline-key' });
  const localStart = localFirst.liveStart({ meetingId }, () => {});
  await nextTurn();
  sockets[0].open();
  assert.equal((await localStart).provider, 'local-sensevoice');
  assert.equal(sockets[0].url, 'ws://127.0.0.1:6016/');

  const cloudFirst = meetingService(t, { WebSocket: Socket, meetingAsrMode: 'bailian-first', asrKey: () => 'offline-key' });
  const cloudStart = cloudFirst.liveStart({ meetingId }, () => {});
  await nextTurn();
  sockets[1].ready();
  assert.equal((await cloudStart).provider, 'bailian');
  assert.equal(sockets[1].url, 'wss://dashscope.aliyuncs.com/api-ws/v1/inference');
  assert.equal(sockets[1].options.headers.Authorization, 'bearer offline-key');

  const fallback = meetingService(t, { meetingAsrMode: 'local-first', asrKey: () => undefined,
    WebSocket: class { constructor() { throw new Error('offline'); } } });
  assert.deepEqual(await fallback.liveStart({ meetingId }, () => {}), {
    ok: false, mode: 'segment', meetingId, provider: 'segment-fallback',
    fallbackReason: '本地实时识别未启动且未配置云端密钥，当前为分段转写',
  });
});

test('双通道在握手失败后依次回退到另一通道', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sockets = [];
  class Socket extends LocalSocket {
    constructor(url, options) {
      super(url, options);
      sockets.push(this);
    }
  }
  const localFirst = meetingService(t, { WebSocket: Socket, meetingAsrMode: 'local-first', asrKey: () => 'offline-key' });
  const localStart = localFirst.liveStart({ meetingId }, () => {});
  await nextTurn();
  t.mock.timers.tick(1500);
  await nextTurn();
  sockets[1].ready();
  assert.equal((await localStart).provider, 'bailian');
  assert.equal(sockets.length, 2);
  assert.equal(sockets[0].terminated, true);

  const cloudFirst = meetingService(t, { WebSocket: Socket, meetingAsrMode: 'bailian-first', asrKey: () => 'offline-key' });
  const cloudStart = cloudFirst.liveStart({ meetingId }, () => {});
  await nextTurn();
  sockets[2].message({ header: { event: 'task-failed' } });
  await nextTurn();
  sockets[3].open();
  assert.equal((await cloudStart).provider, 'local-sensevoice');
  assert.equal(sockets.at(-1).url, 'ws://127.0.0.1:6016/');
});

test('实时字幕过滤静音期短英文幻觉，句尾快模型以同 key 推 revised: true', async t => {
  const sockets = [];
  class Socket extends LocalSocket {
    constructor(url, options) { super(url, options); sockets.push(this); }
  }
  const captions = [];
  const revision = Promise.withResolvers();
  let revisionCall;
  const service = meetingService(t, { WebSocket: Socket, meetingAsrMode: 'local-only',
    captionReviser: async args => {
      revisionCall = args;
      revision.resolve();
      return '明天由小王负责发布。';
    } });
  const starting = service.liveStart({ meetingId }, value => captions.push(value));
  await nextTurn();
  sockets[0].open();
  assert.equal((await starting).provider, 'local-sensevoice');
  for (const text of ['um', 'er ah', 'ok', 'A', 'Please', 'normal words']) {
    sockets[0].message({ key: 'noise-' + text, text, definite: true });
  }
  assert.equal(captions.length, 4);
  assert.deepEqual(captions.map(item => item.text), ['ok', 'A', 'Please', 'normal words']);
  sockets[0].message({ key: 'sentence-1', text: '明天由小王负责发部。', definite: true, start_ms: 10, end_ms: 80,
    speaker_id: 'spk_1', speaker_label: '说话人 1' });
  assert.equal(captions.at(-1).speakerId, 'spk_1');
  assert.equal(captions.at(-1).speakerLabel, '说话人 1');
  await revision.promise;
  await Promise.all([...service.captionRevisions]);
  assert.equal(revisionCall.text, '明天由小王负责发部。');
  assert.equal(revisionCall.timeoutMs, 2500);
  assert.deepEqual(captions.at(-1), { meetingId, provider: 'local-sensevoice', key: 'sentence-1',
    text: '明天由小王负责发布。', definite: true, startMs: 10, endMs: 80,
    speakerId: 'spk_1', speakerLabel: '说话人 1', revised: true });
  assert.equal(service.stream.segments.get('sentence-1').text, '明天由小王负责发布。');
});

test('liveOutline Map-Reduce 复用未变块、仅重算脏块并保留 branch.id', async t => {
  const maps = [], reduces = [];
  const service = meetingService(t, { llmConfig, outlineMapper: async ({ chunk }) => {
    maps.push({ index: chunk.index, hash: chunk.hash, text: chunk.text });
    return { text: chunk.text };
  }, outliner: async args => {
    reduces.push(args);
    return { topic: '验收', branches: [{ title: '发布', items: [{ text: '首条', atMs: 0 }, { text: '第二条', atMs: 40_000 }] }] };
  } });
  const original = ['[00:00] 确定上线时间。', ...Array.from({ length: 38 }, (_, i) => `[00:${String(i + 1).padStart(2, '0')}] 继续验收。`),
    '[00:40] 决定周五发布。'].join('\n');
  const first = await service.liveOutline({ meetingId, elapsedMs: 41_000, transcript: original });
  assert.equal(first.ok, true);
  assert.match(first.outline.branches[0].id, /^branch-[a-f0-9]{12}$/);
  assert.equal(maps.length, 2);
  assert.deepEqual(maps.map(item => item.index), [0, 1]);

  const same = await service.liveOutline({ meetingId, elapsedMs: 41_000, transcript: original, previous: first.outline });
  assert.equal(maps.length, 2);
  assert.equal(same.outline.branches[0].id, first.outline.branches[0].id);
  assert.deepEqual(reduces.at(-1).previous, first.outline);
  assert.ok(reduces.at(-1).transcript.includes('决定周五发布。'));

  const dirty = original.replace('确定上线时间', '重新确定上线时间');
  const changed = await service.liveOutline({ meetingId, elapsedMs: 41_000, transcript: dirty, previous: same.outline });
  assert.equal(changed.outline.branches[0].id, first.outline.branches[0].id);
  assert.equal(maps.length, 3);
  assert.equal(maps.at(-1).index, 0);
  assert.match(maps.at(-1).text, /重新确定上线时间/);
});

test('真实 outlineMeetingWithLlm 保留上一版分支 id', async () => {
  const result = await outlineMeetingWithLlm({
    transcript: '[00:02] 确认发布计划', elapsedMs: 3_000, llmConfig,
    previous: { topic: '发布', branches: [{ id: 'release-branch', title: '发布', items: [{ text: '原计划', atMs: 0 }] }] },
    fetchImpl: async () => ({ ok: true, json: async () => ({ choices: [{ message: { content:
      '{"topic":"发布","branches":[{"id":"release-branch","title":"发布","items":[{"text":"确认计划","atMs":2000}]}]}' } }] }) }),
  });
  assert.equal(result.branches[0].id, 'release-branch');
});

test('vivic.memory.recent/promote 拒绝越界路径和文件/目录符号链接，原子写且规范化去重', async t => {
  const f = mobileFixture(t);
  const target = join(f.workspace, 'MEMORY.md');
  const outside = join(f.root, 'outside.md');
  fs.mkdirSync(f.workspace, { recursive: true });
  fs.writeFileSync(join(f.workspace, 'USER.md'), '用户偏好\n');
  fs.mkdirSync(join(f.workspace, 'memory'));
  fs.writeFileSync(join(f.workspace, 'memory', '2026-12-18.md'), '最近会议记忆\n');
  fs.writeFileSync(outside, 'secret-outside');
  fs.symlinkSync(outside, join(f.workspace, 'memory', 'escape.md'));
  const recent = await f.request('memory.recent');
  assert.equal(recent.ok, true);
  assert.equal(recent.userMarkdown, '用户偏好\n');
  assert.deepEqual(recent.recentFiles.map(file => file.content), ['最近会议记忆\n']);
  assert.equal(JSON.stringify(recent).includes('secret-outside'), false);
  fs.unlinkSync(join(f.workspace, 'memory', 'escape.md'));
  fs.symlinkSync(outside, join(f.workspace, 'MEMORY.md'));
  const escapedTop = await f.request('memory.recent');
  assert.equal(escapedTop.error.code, 'INVALID_REQUEST');
  fs.unlinkSync(join(f.workspace, 'MEMORY.md'));

  assert.equal((await f.request('memory.promote', { text: ' 喜欢喝\n美式咖啡。 ', sourceFile: 'memory/2026-12-18.md' })).ok, true);
  const bytes = fs.readFileSync(target, 'utf8');
  assert.match(bytes, /^- 喜欢喝 美式咖啡。（\d{4}-\d{2}-\d{2}T.*） · 来源：memory\/2026-12-18\.md\n$/);
  assert.equal(fs.statSync(target).mode & 0o777, 0o600);
  assert.equal(fs.readdirSync(f.workspace).some(name => name.startsWith('.tmp-memory-')), false);
  const duplicate = await f.request('memory.promote', { text: '喜欢喝美式咖啡。' });
  assert.equal(duplicate.deduplicated, true);
  assert.equal(duplicate.content, '喜欢喝美式咖啡。');
  assert.equal(fs.readFileSync(target, 'utf8'), bytes);
  assert.match((await f.request('memory.recent')).memoryMarkdown, /喜欢喝/);

  for (const [text, sourceFile] of [['../../outside.md', undefined], ['x', '../outside.md']]) {
    assert.equal((await f.request('memory.promote', { text, ...(sourceFile ? { sourceFile } : {}) })).ok, true);
    assert.equal(fs.readFileSync(outside, 'utf8'), 'secret-outside');
    assert.equal(fs.existsSync(join(f.root, 'outside.md.md')), false);
  }
  const traversal = new MobileMemory({ workspaceDir: f.workspace });
  assert.throws(() => traversal.assertContained(f.workspace, join(f.workspace, '..', 'outside.md')), { code: 'INVALID_REQUEST' });
  fs.unlinkSync(target);
  fs.symlinkSync(outside, target);
  assert.equal((await f.request('memory.promote', { text: '禁止写出边界' })).error.code, 'INVALID_REQUEST');
  assert.equal(fs.readFileSync(outside, 'utf8'), 'secret-outside');
  fs.unlinkSync(target);
  fs.rmSync(join(f.workspace, 'memory'), { recursive: true });
  fs.mkdirSync(join(f.root, 'outside-directory'));
  fs.writeFileSync(join(f.root, 'outside-directory', '2026-12-18.md'), 'secret-directory');
  fs.symlinkSync(join(f.root, 'outside-directory'), join(f.workspace, 'memory'));
  const f2 = new MobileMemory({ workspaceDir: f.workspace });
  assert.throws(() => f2.recent(), { code: 'INVALID_REQUEST' });
});

test('vivic.connectors.list 白名单、home 双配置兼容、隐藏 a2a 与 1password 默认关闭', async () => {
  const base = { plugins: { entries: {
    a2a: { enabled: true }, 'vivic-home': { config: { pairedDeviceId: phone } },
    'vivic-maps': { enabled: true }, 'vivic-space': { enabled: false }, 'vivic-voice': { enabled: true },
  } } };
  let probes = [];
  const result = await listConnectors({ config: base, commandProbe: async command => { probes.push(command); return true; } });
  assert.deepEqual(result.connectors.map(item => item.id), ['home', 'maps', 'voice']);
  assert.deepEqual(probes, []);
  assert.ok(result.connectors.every(item => item.enabled && item.status === 'ready'));
  assert.ok(result.connectors.every(item => !Object.hasOwn(item, 'command') && !Object.hasOwn(item, 'config')));
  const direct = await listConnectors({ config: { pairedDeviceId: phone, ...base }, commandProbe: async () => true });
  assert.ok(direct.connectors.some(item => item.id === 'home'));

  probes = [];
  for (const config of [{}, { '1password': { enabled: false } }, { '1password': { enabled: 1 } }]) {
    const listed = await listConnectors({ config: { plugins: { entries: config } }, commandProbe: async command => {
      probes.push(command); return true;
    } });
    assert.equal(listed.connectors.some(item => item.id === '1password'), false);
  }
  const enabled = await listConnectors({ config: { plugins: { entries: { '1password': { enabled: true } } } },
    commandProbe: async () => true });
  const password = enabled.connectors.find(item => item.id === '1password');
  assert.deepEqual(password, { id: '1password', name: '1Password', description: '经主人确认后使用本机 1Password CLI',
    iconKey: 'key-round', enabled: true, status: 'ready', requiresConfirm: true, isChannel: false, sensitive: true });
});

test('vivic.voice.prefs.get 返回三款主力音色，sample 防穿越并读取真实 MP3 base64', async t => {
  const ids = ['multi_female_vv_v3_uranus_bigtts', 'multi_female_shuangkuaisisi_v3_uranus_bigtts',
    'multi_male_m191_v3_uranus_bigtts'];
  const dispatch = async method => {
    assert.equal(method, 'config.get');
    return { config: { talk: { realtime: { providers: { vivic: { speaker: ids[1], cards: false } } } } } };
  };
  const prefs = await getVoicePrefs(dispatch);
  assert.equal(prefs.speaker, ids[1]);
  assert.equal(prefs.cards, false);
  assert.deepEqual(prefs.voices.map(item => [item.id, item.label]), [[ids[0], 'vivi'], [ids[1], '思思'], [ids[2], '云舟']]);
  for (const [speaker, filename] of [[ids[0], 'vivi'], [ids[1], 'sisi'], [ids[2], 'yunzhou']]) {
    const sample = voiceSample({ speaker });
    assert.equal(sample.ok, true);
    assert.equal(sample.mimeType, 'audio/mpeg');
    const actual = Buffer.from(sample.base64, 'base64');
    const expected = fs.readFileSync(new URL('../assets/voice-samples/' + filename + '.mp3', import.meta.url));
    assert.deepEqual(actual, expected);
    assert.ok(actual.length > 1000);
    assert.equal(actual.toString('ascii', 0, 3), 'ID3');
    assert.equal(actual.toString('base64'), sample.base64);
  }
  for (const speaker of ['../assets/voice-samples/vivi.mp3', '../../secret', 'vivi', '', null, undefined,
    'multi_female_vv_v3_uranus_bigtts/../x', 'multi_female_xiaohe_taiwan_v3_uranus_bigtts']) {
    assert.throws(() => voiceSample({ speaker }), { code: 'UNAVAILABLE' }, String(speaker));
  }
  const f = mobileFixture(t);
  assert.equal((await f.request('voice.sample', { speaker: '../vivi.mp3' })).error.code, 'UNAVAILABLE');
  const result = await f.request('voice.sample', { speaker: ids[0] });
  assert.equal(Buffer.from(result.base64, 'base64').toString('ascii', 0, 3), 'ID3');
});
