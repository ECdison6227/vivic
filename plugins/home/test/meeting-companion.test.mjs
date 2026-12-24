import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { readConfig } from '../lib/config.js';
import { HomeGateway, registerMethods } from '../lib/gateway.js';
import { MacAudioClient } from '../lib/mac-audio-client.js';
import { MeetingService } from '../lib/meetings.js';
import { HomeStore } from '../lib/store.js';

const PRIMARY = 'a'.repeat(64);
const COMPANION = 'b'.repeat(64);
const TV_ID = 'c'.repeat(64);
const OTHER = 'd'.repeat(64);

function makeClient(deviceId, connId = `conn-${deviceId.slice(0, 6)}`) {
  return {
    connId,
    connect: { device: { id: deviceId }, role: 'operator' },
    internal: { authenticatedOperator: true },
  };
}

function makeFixture(t, { companions = [COMPANION] } = {}) {
  const root = mkdtempSync(join(import.meta.dirname, '.test-companion-'));
  const cfg = readConfig({
    pairedDeviceId: PRIMARY,
    tvDeviceIds: [TV_ID],
    meetingCompanionDeviceIds: companions,
  });
  const store = new HomeStore(root, cfg.pairedDeviceId);
  const home = new HomeGateway(cfg, store, { deliver: async () => ({ ok: true }) }, async () => ({ ok: true }), undefined, root);
  const events = [];
  const methods = new Map();
  let tapInput;

  class FakeWs extends EventEmitter {
    constructor() {
      super();
      queueMicrotask(() => this.emit('open'));
    }
    send(value) {
      if (value === 'EOS') {
        this.emit('message', JSON.stringify({ key: 'k1', text: '结束字幕', definite: true, startMs: 0, endMs: 1000 }));
        this.emit('close');
      }
    }
    close() { this.emit('close'); }
  }

  const backend = {
    async start(input) {
      tapInput = input;
      input.onEvent({ event: 'ready', includeMic: input.includeMic });
      return {
        pause() { input.onEvent({ event: 'paused' }); },
        resume() { input.onEvent({ event: 'resumed' }); },
        stop() { input.onEvent({ event: 'stopped' }); },
        close() {},
      };
    },
  };

  home.meetings = new MeetingService({
    uploadsDir: root,
    workspaceDir: join(root, 'workspace'),
    store,
    WebSocket: FakeWs,
    meetingAsrMode: 'local-only',
    macAudioClient: new MacAudioClient({ backend }),
    transcriber: async () => ({
      text: '今天确认下周上线。',
      segments: [{ start: 0, end: 2, text: '今天确认下周上线。' }],
    }),
    outlineMapper: async ({ chunk }) => ({ text: chunk.text }),
    outliner: async () => ({
      topic: '上线评审',
      branches: [{ id: 'b1', title: '结论', items: [{ text: '下周上线', atMs: 0 }] }],
    }),
    llmConfig: { baseUrl: 'http://127.0.0.1:0', apiKey: 'unused', model: 'fake' },
  });

  t.after(async () => { await home.close(); rmSync(root, { recursive: true, force: true }); });

  registerMethods(
    { registerGatewayMethod(name, handler, { scope }) { methods.set(name, { handler, scope }); } },
    () => home,
    async () => ({ ok: true, payload: { cards: [] } }),
  );

  async function call(method, params, client) {
    const entry = methods.get(method);
    assert.ok(entry, `missing method ${method}`);
    let result;
    await entry.handler({
      client,
      params,
      context: { broadcastToConnIds: (...args) => events.push(args) },
      respond(ok, payload, error) { result = ok ? { ok: true, payload } : { ok: false, error }; },
    });
    return result;
  }

  return { home, cfg, events, call, getTap: () => tapInput };
}

test('readConfig validates meetingCompanionDeviceIds strictly and normalizes case', () => {
  const valid = readConfig({
    pairedDeviceId: PRIMARY.toUpperCase(),
    tvDeviceIds: [TV_ID.toUpperCase()],
    meetingCompanionDeviceIds: [COMPANION.toUpperCase()],
  });
  assert.equal(valid.pairedDeviceId, PRIMARY);
  assert.ok(valid.tvs.has(TV_ID));
  assert.ok(valid.meetingCompanions.has(COMPANION));

  assert.throws(() => readConfig({ meetingCompanionDeviceIds: [COMPANION] }), /pairedDeviceId/);
  assert.throws(() => readConfig({ pairedDeviceId: PRIMARY, meetingCompanionDeviceIds: [PRIMARY.toUpperCase()] }), /重复/);
  assert.throws(() => readConfig({ pairedDeviceId: PRIMARY, tvDeviceIds: [TV_ID], meetingCompanionDeviceIds: [TV_ID.toUpperCase()] }), /电视/);
  assert.throws(() => readConfig({ pairedDeviceId: PRIMARY, browserHandoffTvIds: [TV_ID], meetingCompanionDeviceIds: [TV_ID] }), /browserHandoffTvIds/);
  assert.throws(() => readConfig({ pairedDeviceId: PRIMARY, meetingCompanionDeviceIds: [COMPANION, OTHER] }), /最多只能登记 1 台/);
  assert.throws(() => readConfig({ pairedDeviceId: PRIMARY, meetingCompanionDeviceIds: ['bad'] }), /64 位/);
  assert.throws(() => readConfig({ pairedDeviceId: PRIMARY.toUpperCase(), tvDeviceIds: [PRIMARY] }), /电视/);
});

test('companion phone can use meeting RPCs and gets directed events, but is FORBIDDEN on non-meeting RPCs', async t => {
  const f = makeFixture(t);
  const companion = makeClient(COMPANION, 'ios-conn');
  const stranger = makeClient(OTHER, 'stranger-conn');

  // Non-meeting owner RPCs must remain FORBIDDEN to companion.
  for (const [method, params] of [
    ['vivic.tv.state.get', {}],
    ['vivic.browser.handoff.frame', {}],
    ['vivic.memory.recent', {}],
    ['vivic.mcp.list', {}],
    ['vivic.voice.prefs.get', {}],
    ['vivic.push.register', { token: 'abc' }],
    ['vivic.file.convert', {}],
    ['vivic.link.unfurl', { url: 'https://example.com' }],
  ]) {
    const res = await f.call(method, params, companion);
    assert.equal(res.ok, false, `${method} should fail for companion`);
    assert.equal(res.error.code, 'FORBIDDEN', `${method} should return FORBIDDEN`);
  }

  // Stranger is denied on meeting RPCs too.
  assert.equal((await f.call('vivic.meeting.list', {}, stranger)).error.code, 'FORBIDDEN');
  assert.equal((await f.call('vivic.meeting.live.start', { meetingId: 'mtg_stranger' }, stranger)).error.code, 'FORBIDDEN');

  // Companion can start Mac computer recording, receive directed events, pause/resume, and stop.
  const started = await f.call('vivic.meeting.live.start', {
    meetingId: 'mtg_ios_01',
    source: 'computer',
    template: 'review',
    includeMic: false,
  }, companion);
  assert.equal(started.ok, true);
  assert.equal(started.payload.source, 'computer');
  assert.equal(started.payload.template, 'review');

  const tap = f.getTap();
  tap.onPcm(Buffer.alloc(3200, 1));
  tap.onEvent({ event: 'level', level: 0.42 });

  const paused = await f.call('vivic.meeting.live.control', { meetingId: 'mtg_ios_01', action: 'pause' }, companion);
  assert.equal(paused.payload.paused, true);
  const resumed = await f.call('vivic.meeting.live.control', { meetingId: 'mtg_ios_01', action: 'resume' }, companion);
  assert.equal(resumed.payload.paused, false);

  // Two-phone contention: primary CANNOT hijack or pause companion's session, CAN stop it.
  const primary = makeClient(PRIMARY, 'android-conn');
  const hijack = await f.call('vivic.meeting.live.start', { meetingId: 'mtg_other_02', source: 'computer' }, primary);
  assert.equal(hijack.ok, false);
  assert.equal(hijack.error.code, 'BUSY');
  const hijackRenew = await f.call('vivic.meeting.live.start', { meetingId: 'mtg_ios_01', source: 'computer' }, primary);
  assert.equal(hijackRenew.error.code, 'BUSY');
  const hijackPause = await f.call('vivic.meeting.live.control', { meetingId: 'mtg_ios_01', action: 'pause' }, primary);
  assert.equal(hijackPause.error.code, 'BUSY');

  const stopped = await f.call('vivic.meeting.live.stop', { meetingId: 'mtg_ios_01' }, primary);
  assert.equal(stopped.ok, true);

  assert.ok(f.events.some(([ev, , ids]) => ev === 'plugin.vivic-home.meeting.capture' && ids.has('ios-conn')));
  assert.ok(f.events.some(([ev, , ids]) => ev === 'plugin.vivic-home.meeting.caption' && ids.has('ios-conn')));

  // Companion can upload chunk, transcribe, save, list, get, toggle todo, resummarize, and delete.
  const upload = await f.call('vivic.meeting.uploadChunk', {
    uploadId: 'up_ios_01',
    index: 0,
    total: 1,
    dataBase64: Buffer.from('fake-m4a-bytes').toString('base64'),
    mimeType: 'audio/mp4',
  }, companion);
  assert.equal(upload.payload.complete, true);

  const tx = await f.call('vivic.meeting.transcribe', { uploadId: 'up_ios_01', durationMs: 2000, template: 'client' }, companion);
  assert.equal(tx.ok, true);
  assert.equal(tx.payload.template, 'client');

  const saved = await f.call('vivic.meeting.save', {
    id: 'mtg_saved_01',
    title: 'iOS 测试会议',
    summaryMd: '## 待办\n- [ ] 确认上线日期',
    transcript: tx.payload.transcript,
    durationMs: 2000,
    template: 'client',
    minutes: { brief: '确认上线', decisions: [], todos: [{ id: 't1', text: '确认上线日期', atMs: 0, owner: '小王', due: '下周', done: false }] },
  }, companion);
  assert.equal(saved.ok, true);

  const listed = await f.call('vivic.meeting.list', { limit: 10 }, companion);
  assert.ok(listed.payload.meetings.some(m => m.id === 'mtg_saved_01'));
  const got = await f.call('vivic.meeting.get', { id: 'mtg_saved_01' }, companion);
  assert.equal(got.payload.meeting.title, 'iOS 测试会议');

  const toggled = await f.call('vivic.meeting.todo.toggle', {
    meetingId: 'mtg_saved_01', index: 0, done: true, todoId: 't1', expectedText: '确认上线日期',
  }, companion);
  assert.equal(toggled.payload.done, true);

  const resum = await f.call('vivic.meeting.resummarize', {
    title: 'iOS 测试会议', durationMs: 2000, transcript: tx.payload.transcript, template: 'standup',
  }, companion);
  assert.equal(resum.payload.template, 'standup');

  const outline = await f.call('vivic.meeting.live.outline', {
    meetingId: 'mtg_saved_01', elapsedMs: 2000, transcript: '00:00 下周上线', template: 'review',
  }, companion);
  assert.equal(outline.ok, true);

  const del = await f.call('vivic.meeting.delete', { id: 'mtg_saved_01' }, companion);
  assert.equal(del.ok, true);
});

test('revoking companion ID immediately blocks RPCs, stops directed events, and auto-stops the active recording', async t => {
  const f = makeFixture(t);
  const companion = makeClient(COMPANION, 'ios-revoke');
  const start = await f.call('vivic.meeting.live.start', { meetingId: 'mtg_rev_01', source: 'computer' }, companion);
  assert.equal(start.ok, true);
  const beforeCount = f.events.length;

  f.cfg.meetingCompanions.delete(COMPANION);
  f.getTap().onEvent({ event: 'level', level: 0.77 });
  await f.home.meetings.streamTransition;
  assert.equal(f.events.length, beforeCount, 'no events should be delivered after revocation');
  assert.equal(f.home.meetings.stream, undefined, 'revoked companion active recording should auto-stop');
  assert.equal((await f.call('vivic.meeting.list', {}, companion)).error.code, 'FORBIDDEN');
  assert.equal((await f.call('vivic.meeting.live.control', { meetingId: 'mtg_rev_01', action: 'pause' }, companion)).error.code, 'FORBIDDEN');

  // Primary phone can still confirm stop via cached finished stream.
  const primary = makeClient(PRIMARY, 'android-cleanup');
  assert.equal((await f.call('vivic.meeting.live.stop', { meetingId: 'mtg_rev_01' }, primary)).ok, true);
});

test('reattachOnly never starts a new recording, and cross-device BUSY protects active phone streams', async t => {
  const f = makeFixture(t);
  const primary = makeClient(PRIMARY, 'android-phone');
  const companion = makeClient(COMPANION, 'ios-comp');

  // reattachOnly on non-existent/ended meeting returns NOT_FOUND and starts nothing.
  const missing = await f.call('vivic.meeting.live.start', {
    meetingId: 'mtg_gone_01', source: 'computer', reattachOnly: true,
  }, companion);
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, 'NOT_FOUND');
  assert.equal(f.home.meetings.stream, undefined);

  // Start computer recording as companion -> reattachOnly succeeds for same owner, BUSY for primary.
  const started = await f.call('vivic.meeting.live.start', {
    meetingId: 'mtg_reattach_01', source: 'computer', template: 'review',
  }, companion);
  assert.equal(started.ok, true);
  const okReattach = await f.call('vivic.meeting.live.start', {
    meetingId: 'mtg_reattach_01', source: 'computer', reattachOnly: true,
  }, companion);
  assert.equal(okReattach.ok, true);
  assert.equal(okReattach.payload.meetingId, 'mtg_reattach_01');
  const busyReattach = await f.call('vivic.meeting.live.start', {
    meetingId: 'mtg_reattach_01', source: 'computer', reattachOnly: true,
  }, primary);
  assert.equal(busyReattach.error.code, 'BUSY');

  assert.equal((await f.call('vivic.meeting.live.stop', { meetingId: 'mtg_reattach_01' }, companion)).ok, true);
  // After stop, reattachOnly returns NOT_FOUND and never restarts recording.
  const afterStop = await f.call('vivic.meeting.live.start', {
    meetingId: 'mtg_reattach_01', source: 'computer', reattachOnly: true,
  }, companion);
  assert.equal(afterStop.error.code, 'NOT_FOUND');
  assert.equal(f.home.meetings.stream, undefined);

  // Cross-device BUSY protection applies to live phone transcription sessions too.
  const phoneStart = await f.call('vivic.meeting.live.start', {
    meetingId: 'mtg_phone_01', source: 'phone',
  }, primary);
  assert.equal(phoneStart.ok, true);
  const blocked = await f.call('vivic.meeting.live.start', {
    meetingId: 'mtg_comp_02', source: 'computer',
  }, companion);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error.code, 'BUSY');
  const blockedPhone = await f.call('vivic.meeting.live.start', {
    meetingId: 'mtg_comp_03', source: 'phone',
  }, companion);
  assert.equal(blockedPhone.ok, false);
  assert.equal(blockedPhone.error.code, 'BUSY');
  const blockedStop = await f.call('vivic.meeting.live.stop', { meetingId: 'mtg_phone_01' }, companion);
  assert.equal(blockedStop.ok, false);
  assert.equal(blockedStop.error.code, 'BUSY');
  assert.equal(f.home.meetings.stream?.meetingId, 'mtg_phone_01');

  assert.equal((await f.call('vivic.meeting.live.stop', { meetingId: 'mtg_phone_01' }, primary)).ok, true);
});
