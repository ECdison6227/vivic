import '../../../test/fixtures/local-http.mjs';
import '../../voice/scripts/local-sdk.mjs';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocketServer } from 'openclaw/plugin-sdk/websocket-runtime';
import { REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ as pcm24k } from 'openclaw/plugin-sdk/realtime-voice-provider';
import { VivicVoiceBridge } from '../../voice/src/bridge.js';
import { BrowserVisionGuide, BrowserVoiceCoordinator } from '../lib/browser-vision-guide.js';
import { readConfig } from '../lib/config.js';
import { HomeGateway, registerMethods } from '../lib/gateway.js';

const targetId = 'simCoordPage1';
const phone = 'b'.repeat(64);
const jpeg = Buffer.from('ffd8ffc0000b080190028001011100ffd9', 'hex').toString('base64');
const baseMeta = { deviceWidth: 1280, deviceHeight: 720, pageScaleFactor: 1, scrollOffsetX: 0, scrollOffsetY: 0 };
const simElements = [
  { id: '#hero-card', label: '《深海微光》4K 官方预告片', role: 'link', x: 0.05, y: 0.19, w: 0.9, h: 0.39, risk: 'read' },
  { id: '#hero-play', label: '播放预告', role: 'button', x: 0.43, y: 0.45, w: 0.12, h: 0.07, risk: 'read' },
  { id: '#hero-share', label: '分享给群', role: 'button', x: 0.67, y: 0.45, w: 0.11, h: 0.07, risk: 'confirm' },
];
const fakePcmChunk = tag => Buffer.alloc(960, tag & 0xff);

async function until(cond) {
  const end = Date.now() + 1500;
  while (!cond()) {
    if (Date.now() > end) assert.fail('未在预期时间内收到事件');
    await delay(5);
  }
}

class FakeVoiceSocket extends EventEmitter {
  constructor(url, options) {
    super();
    Object.assign(this, { url, options, frames: [], events: [], bufferedAmount: 0 });
  }
  send(data) {
    if (typeof data === 'string') this.events.push(JSON.parse(data));
    else this.frames.push(Buffer.from(data));
  }
  event(action, data = {}) {
    this.emit('message', Buffer.from(JSON.stringify({ action, data })), false);
  }
  audio(bytes) {
    this.emit('message', bytes, true);
  }
  terminate() {
    this.terminated = true;
    this.emit('close', 1006);
  }
}

async function createFakeVoiceBridge(t, coordinatorRef) {
  const observed = {
    audio: [],
    clearAudio: [],
    transcripts: [],
    events: [],
    errors: [],
    closed: [],
  };
  const request = {
    audioFormat: pcm24k,
    tools: [],
    instructions: '电视隔离模拟测试',
    onAudio(buf, meta) { observed.audio.push({ bytes: buf.length, itemId: meta?.itemId }); },
    onClearAudio(reason) { observed.clearAudio.push(reason); },
    onTranscript(role, text, final) { observed.transcripts.push({ role, text, final }); },
    onEvent(ev) {
      observed.events.push(ev);
      coordinatorRef.current?.onVoiceEvent(ev);
    },
    onError(err) {
      observed.errors.push(err?.message ?? String(err));
      coordinatorRef.current?.onVoiceDisconnect('voice_error');
    },
    onClose(reason) {
      observed.closed.push(reason);
      if (reason === 'error') coordinatorRef.current?.onVoiceDisconnect('voice_closed');
    },
    onReady() {},
    onResponseDone() {},
    onMark() {},
  };
  const bridge = new VivicVoiceBridge(
    request,
    { url: 'ws://127.0.0.1:1/sim-voice', apiKey: 'local-sim-only', model: 'sim-duplex', cards: false },
    FakeVoiceSocket,
  );
  t.after(() => bridge.close());
  const connecting = bridge.connect();
  const socket = bridge.socket;
  socket.emit('open');
  socket.event('session_attached');
  socket.event('media.configured', { output_audio: { format: 'pcm16', sample_rate: 24000 } });
  socket.event('session.updated');
  await connecting;
  return { bridge, socket, observed };
}

function emitFakeTtsStartAndChunk(socket, { runId, turnId, chunkId, text, pcmByte = 0x2a }) {
  socket.event('response.audio.started', { run_id: runId, turn_id: turnId });
  socket.event('output.transcript.updated', { run_id: runId, turn_id: turnId, text });
  socket.event('response.audio.context', { run_id: runId, turn_id: turnId, chunk_id: chunkId, char_offset: text.length });
  socket.audio(fakePcmChunk(pcmByte));
}

async function setupIsolatedBrowser(t, initialUrl = 'https://wildframe.tv/search?q=natural') {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  const page = {
    id: targetId,
    title: 'WildFrame 自然纪录片（隔离模拟页）',
    type: 'page',
    url: initialUrl,
    webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/${targetId}`,
  };
  const commands = [];
  const clients = new Map();
  server.on('request', (_req, res) => {
    res.setHeader('Connection', 'close');
    res.end(JSON.stringify([page]));
  });
  const wss = new WebSocketServer({ server });
  const event = (method, params) => clients.get(targetId)?.send(JSON.stringify({ method, params }));
  const received = method => commands.filter(c => c.method === method).map(c => c.params);

  wss.on('connection', ws => {
    clients.set(targetId, ws);
    ws.on('message', raw => {
      const { id, method, params } = JSON.parse(raw);
      commands.push({ method, params });
      const reply = result => ws.send(JSON.stringify({ id, result }));
      if (method === 'Page.startScreencast') {
        reply({});
        event('Page.screencastFrame', { data: jpeg, metadata: baseMeta, sessionId: 1 });
      } else if (method === 'Runtime.evaluate') {
        if (String(params?.expression ?? '').includes('__vivicSensitiveScan')) {
          reply({ result: { value: { sensitive: false, reason: '' } } });
        } else {
          reply({ result: { value: simElements } });
        }
      } else {
        reply({});
      }
    });
  });

  let clock = 1000;
  const now = () => { clock += 10; return clock; };
  const controller = new AbortController();
  const home = new HomeGateway(
    readConfig({ pairedDeviceId: phone, browserCdpPort: port }),
    { registeredTvs: () => [], close() {} },
    now,
  );
  const methods = new Map();
  registerMethods({ registerGatewayMethod(name, handler) { methods.set(name, handler); } }, () => home);
  async function request(op, params, extra = {}) {
    let result;
    const client = {
      connId: 'phone',
      connectionSignal: controller.signal,
      connect: { role: 'operator', device: { id: phone } },
      internal: { authenticatedOperator: true },
      ...extra,
    };
    await methods.get('vivic.browser.handoff.' + op)({
      client,
      params,
      respond(success, body, error) { result = success ? body : { error }; },
    });
    return result;
  }

  t.after(async () => {
    await home.close();
    for (const ws of wss.clients) ws.terminate();
    wss.close();
    server.close();
  });

  const first = await request('frame', { targetId, includeOverlay: true, includeElements: true });
  assert.equal(first.ok, true);
  return {
    home,
    page,
    now,
    event,
    received,
    request,
    clients,
    frame: (p = {}) => request('frame', { targetId, waitMs: 0, includeOverlay: true, ...p }),
    takeover: active => request('takeover', { targetId, active }),
    pageInputCount: () => received('Input.dispatchMouseEvent').length + received('Input.dispatchKeyEvent').length,
  };
}

test('隔离打断闭环 1：回答中途用户说话（barge-in）立刻停播清圈、丢弃旧视觉与旧 TTS 迟到结果并干净恢复下一轮', async t => {
  const b = await setupIsolatedBrowser(t);
  const coordRef = { current: null };
  const v = await createFakeVoiceBridge(t, coordRef);

  // Also verify gateway security boundary untouched: TV device still FORBIDDEN
  const tvDenied = await b.request('frame', { targetId, includeOverlay: true }, {
    connect: { role: 'operator', device: { id: 'registered-tv-device' } },
  });
  assert.equal(tvDenied.error.code, 'FORBIDDEN');

  let callNum = 0;
  const lateVisionEntered = Promise.withResolvers();
  const lateVisionGate = Promise.withResolvers();
  const guide = new BrowserVisionGuide({
    handoff: b.home.browser,
    visionProvider: async ({ frameSeq }) => {
      callNum += 1;
      if (callNum === 1) {
        return {
          frameSeq,
          spokenSummary: '第一轮：已圈出播放预告按钮（仅视觉提示未点击）',
          annotations: [{ id: 'turn1-play', kind: 'circle', x: 0.43, y: 0.45, w: 0.12, h: 0.07, label: 'T1 播放（未点击）' }],
        };
      }
      if (callNum === 2) {
        lateVisionEntered.resolve();
        return lateVisionGate.promise;
      }
      return {
        frameSeq,
        spokenSummary: '第二轮恢复：已圈出左侧《深海微光》4K 预告',
        annotations: [{ id: 'turn2-hero', kind: 'circle', x: 0.05, y: 0.19, w: 0.34, h: 0.34, label: 'T2 4K 预告（未点击）' }],
      };
    },
  });
  const coord = new BrowserVoiceCoordinator({
    handoff: b.home.browser,
    visionGuide: guide,
    voiceBridge: v.bridge,
    targetId,
    now: b.now,
  });
  coordRef.current = coord;
  t.after(() => { coord.close(); guide.close(); });

  // Turn 1: paints amber circle + streams fake TTS chunk 1
  const r1 = await coord.runTurn('播放预告按钮在哪', async ({ isCurrent }) => {
    assert.equal(isCurrent(), true);
    emitFakeTtsStartAndChunk(v.socket, {
      runId: 'run-1', turnId: 't1', chunkId: 'c1', text: '第一轮播报：按钮在中间白色胶囊处', pcmByte: 0x11,
    });
  });
  assert.equal(r1.ok, true);
  assert.deepEqual((await b.frame()).annotations.map(a => a.id), ['turn1-play']);
  assert.equal(v.observed.audio.length, 1);
  assert.equal(b.pageInputCount(), 0);

  // Start an in-flight vision sub-query that will resolve LATE after user speaks
  const lateVisionPromise = guide.ask(targetId, '旧问题迟到视觉');
  await lateVisionEntered.promise;

  // User speaks mid-answer -> synthetic input.speech.started arrives on VivicVoiceBridge
  v.socket.event('input.speech.started');
  assert.equal(v.observed.clearAudio.length, 1, '用户开口必须立刻触发 onClearAudio(barge-in)');
  assert.equal(v.observed.clearAudio[0], 'barge-in');
  assert.ok(v.socket.events.some(e => e.action === 'playback.stopped' && e.run_id === 'run-1'));
  assert.deepEqual((await b.frame()).annotations, [], '用户开口必须立刻清空旧标注');
  assert.equal(b.pageInputCount(), 0);

  // Late Turn-1 TTS audio + transcript + late Turn-1 vision arrive AFTER barge-in -> ALL MUST BE DROPPED
  const audioCountAfterInterrupt = v.observed.audio.length;
  const transcriptCountAfterInterrupt = v.observed.transcripts.length;
  v.socket.event('output.transcript.updated', { run_id: 'run-1', turn_id: 't1', text: '迟到的旧回答绝对不应出现' });
  v.socket.event('response.audio.context', { run_id: 'run-1', turn_id: 't1', chunk_id: 'c2-late' });
  v.socket.audio(fakePcmChunk(0x99));
  lateVisionGate.resolve({
    frameSeq: (await b.frame()).seq,
    spokenSummary: '迟到的旧视觉标注',
    annotations: [{ id: 'turn1-late', kind: 'circle', x: 0.67, y: 0.45, w: 0.11, h: 0.07, label: '旧视觉不应出现' }],
  });
  const lateVisionOutcome = await lateVisionPromise;
  assert.equal(lateVisionOutcome.ok, false);
  assert.equal(v.observed.audio.length, audioCountAfterInterrupt, '迟到的旧 TTS 音频不得再输出');
  assert.equal(v.observed.transcripts.length, transcriptCountAfterInterrupt, '迟到的旧文字不得再输出');
  assert.deepEqual((await b.frame()).annotations, [], '迟到的旧视觉标注不得再显示');
  assert.equal(b.pageInputCount(), 0);

  // Turn 2 clean recovery: new vision circle + new TTS chunk play cleanly
  const r2 = await coord.runTurn('改看左侧 4K 预告', async ({ isCurrent }) => {
    assert.equal(isCurrent(), true);
    emitFakeTtsStartAndChunk(v.socket, {
      runId: 'run-2', turnId: 't2', chunkId: 'c1', text: '第二轮已恢复：左侧是深海微光 4K 预告', pcmByte: 0x22,
    });
  });
  assert.equal(r2.ok, true);
  assert.deepEqual((await b.frame()).annotations.map(a => a.id), ['turn2-hero']);
  assert.equal(v.observed.audio.length, 2);
  assert.equal(v.observed.audio[1].itemId, 'run-2');

  // Even while Turn 2 is speaking, another late run-1 stop/audio cannot disturb Turn 2
  v.socket.event('response.audio.stop', { run_id: 'run-1' });
  v.socket.event('response.audio.context', { run_id: 'run-1', turn_id: 't1', chunk_id: 'c3-late' });
  v.socket.audio(fakePcmChunk(0x88));
  assert.equal(v.observed.audio.length, 2, '旧 run-1 迟到包不得注入第二轮');
  assert.equal(v.observed.clearAudio.length, 1, '旧 run-1 迟到 stop 不得误清第二轮播报');
  assert.deepEqual((await b.frame()).annotations.map(a => a.id), ['turn2-hero']);
  assert.equal(b.pageInputCount(), 0);
  assert.ok(coord.timeline.some(e => e.event === 'interrupt:user_speech'));
});

test('隔离打断闭环 2：回答中途遥控接管立刻停播清圈、0 页面误动作、拦截迟到结果并退出接管后恢复下一轮', async t => {
  const b = await setupIsolatedBrowser(t);
  const coordRef = { current: null };
  const v = await createFakeVoiceBridge(t, coordRef);

  const guide = new BrowserVisionGuide({
    handoff: b.home.browser,
    visionProvider: async ({ frameSeq, question }) => ({
      frameSeq,
      spokenSummary: `已标出：${question}`,
      annotations: [{ id: `ann-${frameSeq}-${question.length}`, kind: 'circle', x: 0.43, y: 0.45, w: 0.12, h: 0.07, label: '仅提示未点击' }],
    }),
  });
  const coord = new BrowserVoiceCoordinator({
    handoff: b.home.browser,
    visionGuide: guide,
    voiceBridge: v.bridge,
    targetId,
    now: b.now,
  });
  coordRef.current = coord;
  t.after(() => { coord.close(); guide.close(); });

  // Turn 1 active (circle + speaking)
  const r1 = await coord.runTurn('指出播放按钮', async () => {
    emitFakeTtsStartAndChunk(v.socket, { runId: 'run-tk-1', turnId: 't1', chunkId: 'c1', text: '正在讲解播放按钮' });
  });
  assert.equal(r1.ok, true);
  assert.equal((await b.frame()).annotations.length, 1);
  assert.equal(v.observed.audio.length, 1);

  // Remote takeover fires mid-answer
  const tk = await b.takeover(true);
  assert.equal(tk.ok, true);
  assert.equal(v.observed.clearAudio.length, 1, '遥控接管必须立刻触发停播');
  assert.deepEqual((await b.frame()).annotations, [], '遥控接管必须立刻清空旧标注');
  assert.equal((await b.frame()).controlState.mode, 'user');
  assert.equal(b.pageInputCount(), 0, '遥控接管本身绝不能触发任何页面点击或按键');

  // Late run-tk-1 audio AND unsolicited new TTS during takeover are both silenced/dropped
  v.socket.event('response.audio.context', { run_id: 'run-tk-1', turn_id: 't1', chunk_id: 'c2-late' });
  v.socket.audio(fakePcmChunk(0xaa));
  v.socket.event('response.audio.started', { run_id: 'run-unsolicited', turn_id: 't1b' });
  v.socket.event('response.audio.context', { run_id: 'run-unsolicited', turn_id: 't1b', chunk_id: 'c1' });
  v.socket.audio(fakePcmChunk(0xab));
  assert.equal(v.observed.audio.length, 1, '接管态下迟到或未授权 TTS 音频不得输出');
  assert.deepEqual((await b.frame()).annotations, []);
  assert.equal(b.pageInputCount(), 0);

  // Attempting to ask vision during takeover is blocked honestly without stealing control
  const blocked = await coord.runTurn('接管态误触发提问');
  assert.equal(blocked.ok, false);
  assert.equal(blocked.vision?.blocked, 'user_in_control');
  assert.equal((await b.frame()).controlState.mode, 'user');

  // Exit takeover -> Turn 2 recovers cleanly
  await b.takeover(false);
  const r2 = await coord.runTurn('退出接管后的下一轮提问', async ({ isCurrent }) => {
    assert.equal(isCurrent(), true);
    emitFakeTtsStartAndChunk(v.socket, { runId: 'run-tk-2', turnId: 't2', chunkId: 'c1', text: '已恢复，继续为你讲解' });
  });
  assert.equal(r2.ok, true);
  assert.equal((await b.frame()).annotations.length, 1);
  assert.equal(v.observed.audio.length, 2);
  assert.equal(v.observed.audio[1].itemId, 'run-tk-2');
  assert.equal(b.pageInputCount(), 0);
  assert.ok(coord.timeline.some(e => e.event === 'interrupt:remote_takeover'));
});

test('隔离打断闭环 3：切页与断连立刻停播清圈、明确失败反馈、丢弃迟到输出并重连恢复下一轮', async t => {
  const b = await setupIsolatedBrowser(t);
  const coordRef = { current: null };
  const v1 = await createFakeVoiceBridge(t, coordRef);

  const guide = new BrowserVisionGuide({
    handoff: b.home.browser,
    visionProvider: async ({ frameSeq, url }) => ({
      frameSeq,
      spokenSummary: `当前页(${url})已标出目标`,
      annotations: [{ id: `ann-${frameSeq}`, kind: 'circle', x: 0.43, y: 0.45, w: 0.12, h: 0.07, label: '当前页标注' }],
    }),
  });
  const coord = new BrowserVoiceCoordinator({
    handoff: b.home.browser,
    visionGuide: guide,
    voiceBridge: v1.bridge,
    targetId,
    now: b.now,
  });
  coordRef.current = coord;
  t.after(() => { coord.close(); guide.close(); });

  // Part A: Mid-answer page navigation
  const rNav = await coord.runTurn('旧页面提问', async () => {
    emitFakeTtsStartAndChunk(v1.socket, { runId: 'run-nav-1', turnId: 't1', chunkId: 'c1', text: '旧页面正在播报' });
  });
  assert.equal(rNav.ok, true);
  assert.equal(v1.observed.audio.length, 1);

  b.page.url = 'https://wildframe.tv/watch/deep-ocean-4k';
  b.event('Page.frameNavigated', { frame: { id: 'root', url: b.page.url } });
  await until(() => coord.timeline.some(e => e.event === 'interrupt:page_changed'));
  assert.equal(v1.observed.clearAudio.length, 1, '切页必须立刻停止旧播报');
  assert.deepEqual((await b.frame()).annotations, [], '切页必须立刻清空旧标注');
  assert.match(coord.lastFeedback, /页面已切换/);
  // Late old-page TTS chunk dropped
  v1.socket.event('response.audio.context', { run_id: 'run-nav-1', turn_id: 't1', chunk_id: 'c2-late' });
  v1.socket.audio(fakePcmChunk(0xcc));
  assert.equal(v1.observed.audio.length, 1);
  assert.equal(b.pageInputCount(), 0);

  // New page frame arrives -> recover cleanly on new page
  b.event('Page.screencastFrame', { data: jpeg, metadata: baseMeta, sessionId: 22 });
  await until(() => b.home.browser.sessions.get(targetId).latestFrameUrl === b.page.url);
  const rNewPage = await coord.runTurn('新页面下一轮提问', async ({ isCurrent }) => {
    assert.equal(isCurrent(), true);
    emitFakeTtsStartAndChunk(v1.socket, { runId: 'run-nav-2', turnId: 't2', chunkId: 'c1', text: '新页面已恢复播报' });
  });
  assert.equal(rNewPage.ok, true);
  assert.equal((await b.frame()).annotations.length, 1);
  assert.equal(v1.observed.audio.length, 2);

  // Part B: Mid-answer voice disconnect -> explicit failure feedback -> reconnect -> next turn recovery
  v1.socket.emit('close', 1006);
  assert.equal(coord.voiceConnected, false);
  assert.deepEqual((await b.frame()).annotations, [], '语音断连必须立刻清空旧标注');
  assert.match(coord.lastFeedback, /语音连接已断开/);
  const blockedWhileOffline = await coord.runTurn('断连期间尝试提问');
  assert.equal(blockedWhileOffline.ok, false);
  assert.equal(blockedWhileOffline.error, 'VOICE_DISCONNECTED');

  // Rebind fresh voice bridge -> next turn works cleanly
  const v2 = await createFakeVoiceBridge(t, coordRef);
  coord.rebindVoiceBridge(v2.bridge);
  const rVoiceRecover = await coord.runTurn('语音重连后恢复提问', async ({ isCurrent }) => {
    assert.equal(isCurrent(), true);
    emitFakeTtsStartAndChunk(v2.socket, { runId: 'run-rec-1', turnId: 't3', chunkId: 'c1', text: '语音重连后正常播报' });
  });
  assert.equal(rVoiceRecover.ok, true);
  assert.equal(v2.observed.audio.length, 1);

  // Part C: Mid-answer browser CDP disconnect -> stops TTS, clears annotations, explicit feedback -> reconnect -> next turn recovery
  b.event('Inspector.detached', { reason: 'target_closed' });
  await until(() => coord.timeline.some(e => e.event === 'interrupt:disconnected'));
  assert.equal(v2.observed.clearAudio.length, 1, '浏览器断连必须立刻停止正在播报的 TTS');
  assert.match(coord.lastFeedback, /浏览器画面连接已断开/);
  // Late audio from run-rec-1 dropped
  v2.socket.event('response.audio.context', { run_id: 'run-rec-1', turn_id: 't3', chunk_id: 'c2-late' });
  v2.socket.audio(fakePcmChunk(0xdd));
  assert.equal(v2.observed.audio.length, 1);
  assert.equal(b.pageInputCount(), 0);

  // Re-establish browser session -> Turn recovers cleanly
  const reopened = await b.frame();
  assert.equal(reopened.ok, true);
  const rBrowserRecover = await coord.runTurn('浏览器重连后下一轮', async ({ isCurrent }) => {
    assert.equal(isCurrent(), true);
    emitFakeTtsStartAndChunk(v2.socket, { runId: 'run-rec-2', turnId: 't4', chunkId: 'c1', text: '画面重连后已恢复播报' });
  });
  assert.equal(rBrowserRecover.ok, true);
  assert.equal((await b.frame()).annotations.length, 1);
  assert.equal(v2.observed.audio.length, 2);
  assert.equal(v2.observed.audio[1].itemId, 'run-rec-2');
  assert.equal(b.pageInputCount(), 0);
});
