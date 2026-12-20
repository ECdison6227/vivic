import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import '../scripts/local-sdk.mjs';

const dist = dirname(dirname(fileURLToPath(import.meta.resolve('openclaw/plugin-sdk/plugin-entry'))));
const stockRelay = join(dist, 'handlers-D0yWjaxZ.mjs');

test('原版 OpenClaw 2026.11.10 聊天历史保留已播口播和同轮卡片', {
  skip: !existsSync(stockRelay) && '需要 OpenClaw 2026.11.10 网关发行包',
}, async t => {
  const dir = await mkdtemp(join(import.meta.dirname, '.relay-'));
  const previous = process.env.OPENCLAW_STATE_DIR;
  process.env.OPENCLAW_STATE_DIR = dir;
  let projection;
  t.after(async () => {
    try {
      projection?.dispose();
      const { closeOpenClawAgentDatabasesAsync } = await import(join(dist, 'openclaw-agent-db-lifecycle-7r9BIt0-.mjs'));
      const { closeOpenClawStateDatabaseByPathAsync } = await import(join(dist, 'openclaw-state-db-DdbgbiDZ.mjs'));
      await closeOpenClawAgentDatabasesAsync(dir);
      await closeOpenClawStateDatabaseByPathAsync(join(dir, 'state/openclaw.sqlite'));
    } finally {
      if (previous === undefined) delete process.env.OPENCLAW_STATE_DIR;
      else process.env.OPENCLAW_STATE_DIR = previous;
      await rm(dir, { recursive: true, force: true });
    }
  });
  const { vivicProvider } = await import('../src/provider.js');
  const { talkHandlers } = await import(stockRelay);
  const { t: createRegistry } = await import(join(dist, 'registry-empty-DczuQDzf.mjs'));
  const { C: setRegistry } = await import(join(dist, 'runtime-c1HkDuL5.mjs'));
  const { O: setConfig } = await import(join(dist, 'runtime-snapshot-7A_MWYPP.mjs'));
  const { i: prepareTarget } = await import(join(dist, 'session-sharing-authorization-async-C1M9X5ql.mjs'));
  const { t: replaceEntry } = await import(join(dist, 'session-accessor.sqlite-entry-replace-Dw0j09sU.mjs'));
  const { t: chatHandlers } = await import(join(dist, 'chat-history-handler-BQYgLr95.mjs'));
  const { t: createProjection } = await import(join(dist, 'session-row-projection-Dmvd_RTw.mjs'));
  const { t: bindProjection } = await import(join(dist, 'session-row-projection-access-CqA3osho.mjs'));
  let socket;
  class VoiceSocket extends EventEmitter {
    constructor() { super(); socket = this; this.bufferedAmount = 0; }
    event(action, data = {}) { this.emit('message', Buffer.from(JSON.stringify({ action, data })), false); }
    send() {}
    terminate() {}
  }
  const registry = createRegistry();
  registry.plugins.push({ id: 'vivic-voice', status: 'loaded', enabled: true });
  registry.realtimeVoiceProviders.push({ pluginId: 'vivic-voice', provider: {
    ...vivicProvider, createBridge(request) {
      const bridge = vivicProvider.createBridge(request);
      bridge.Socket = VoiceSocket;
      return bridge;
    },
  } });
  setRegistry(registry);
  const cfg = {
    logging: { file: join(dir, 'gateway.log') },
    agents: { defaults: { workspace: dir } },
    talk: { realtime: { provider: 'vivic', providers: { vivic: { apiKey: 'fixture-key' } } } },
    plugins: { entries: { 'vivic-voice': { enabled: true } } },
  };
  setConfig(cfg);
  const sessionKey = 'agent:main:explicit:card-test';
  const target = await prepareTarget(cfg, sessionKey);
  const entry = { sessionId: 'card-test', updatedAt: Date.now() };
  replaceEntry({ ...target, sessionId: entry.sessionId }, entry);
  const events = [];
  const context = {
    getRuntimeConfig: () => cfg, logGateway: { warn: console.warn, debug() {} },
    broadcastToConnIds: (_name, event) => events.push(event),
  };
  projection = await createProjection({ cfg });
  bindProjection(context, () => projection);
  const handlers = { ...talkHandlers, ...chatHandlers };
  const client = { connId: 'android-test', connect: { role: 'operator', scopes: ['operator.talk', 'operator.read'] } };
  async function rpc(method, params) {
    let result;
    await handlers[method]({
      req: { method }, params, context, client,
      sessionMutationAuthorization: { talkSessionTarget: target, assertCurrent() {}, assertTargetCurrent() {} },
      respond(ok, payload, error) { result = { ok, payload, error }; },
    });
    assert.ok(result?.ok, JSON.stringify(result?.error));
    return result.payload;
  }
  async function openCall() {
    const { sessionId } = await rpc('talk.session.create', { sessionKey, mode: 'realtime', transport: 'gateway-relay' });
    socket.emit('open');
    socket.event('session_attached');
    socket.event('session.updated');
    return sessionId;
  }
  const sessionId = await openCall();
  async function stopAfterCard(id, card, heardFirst = false) {
    const run = { run_id: id, turn_id: 'turn-' + id };
    const data = { ...run, card_id: id, card };
    socket.event('output.transcript.updated', { ...run, text: '九点出发，下午回来' });
    socket.event('response.audio.context', { ...run, chunk_id: 'first', char_offset: '九点出发，'.length });
    socket.emit('message', Buffer.alloc(1920, 1), true);
    if (heardFirst) await rpc('talk.session.acknowledgeMark', { sessionId, markName: events.at(-1).markName });
    socket.event('response.card', data);
    const { turnId } = events.findLast(e => e.type === 'audio').talkEvent;
    const cancelled = await rpc('talk.session.cancelOutput', { sessionId, turnId });
    assert.equal(cancelled.status, 'applied');
    socket.event('response.card', data); // duplicate during the cancellation/terminal gap
    return run;
  }
  async function history() {
    const page = await rpc('chat.history', { sessionKey });
    return page.messages.filter(m => m.role === 'assistant').map(m => m.content[0].text);
  }
  const card = { title: '行程', blocks: [{ type: 'text', text: '九点出发' }] };
  const fence = '```card panel title="行程"\n' + JSON.stringify(card) + '\n```';
  const first = await stopAfterCard('first', card, true);
  socket.event('output.transcript.done', { ...first, text: '迟到的合成全文' });
  socket.event('response.interrupted', { ...first, text: '九点' });
  socket.event('response.ended', first);
  const expected = ['九点', fence];
  await t.waitFor(async () => assert.deepEqual(await history(), expected), { interval: 40, timeout: 7000 });
  assert.equal(events.filter(e => e.type === 'audio').length, 1);

  const otherCard = { ...card, title: '回程' };
  await stopAfterCard('second', otherCard);
  await rpc('talk.session.close', { sessionId, disposition: 'detach' });
  expected.push('```card panel title="回程"\n' + JSON.stringify(otherCard) + '\n```');
  assert.deepEqual(await history(), expected);
  assert.ok(!events.some(e => e.type === 'error'));

  function sendChunk(run, id, offset, boardCues = false) {
    const chunk = { ...run, chunk_id: id };
    if (boardCues) socket.event('response.cue', { ...chunk, char_offset: offset });
    else chunk.char_offset = offset;
    socket.event('response.audio.context', chunk);
    socket.emit('message', Buffer.alloc(1920, 1), true);
    assert.equal(events.at(-1).type, 'mark');
    return events.at(-1).markName;
  }
  const firstPart = '上午看展。';
  const full = firstPart + '下午返程。';
  for (const [title, heard, boardCues] of [
    ['正常播完', full, true], ['播到一半挂断', firstPart, true], ['未播即挂断', '', true],
    ['普通口播只听完首句就挂断', firstPart, false],
  ]) {
    await t.test(title, async t => {
      const sessionId = await openCall();
      let closed = false;
      t.after(async () => {
        if (!closed) await rpc('talk.session.close', { sessionId, disposition: 'detach' });
      });
      const run = { run_id: title, turn_id: 'turn-' + title };
      const card = { title, blocks: [{ type: 'text', text: '当日安排' }] };
      const data = { ...run, card_id: title, card };
      const fence = '```card panel title="' + title + '"\n' + JSON.stringify(card) + '\n```';
      const start = events.length;
      socket.event('response.audio.started', run);
      socket.event('output.transcript.updated', { ...run, text: firstPart });
      socket.event('response.card', data);
      socket.event('output.transcript.done', { ...run, text: full });
      const hasFinal = () => events.slice(start).some(e => e.type === 'transcript' && e.role === 'assistant' && e.final);
      assert.equal(hasFinal(), false);
      assert.deepEqual(await history(), expected);
      const first = sendChunk(run, 'first', firstPart.length, boardCues);
      if (heard) await rpc('talk.session.acknowledgeMark', { sessionId, markName: first });
      const last = sendChunk(run, 'last', full.length, boardCues);
      socket.event('response.audio.done', run);
      assert.equal(hasFinal(), false);
      assert.deepEqual(await history(), expected);
      if (heard === full) {
        await rpc('talk.session.acknowledgeMark', { sessionId, markName: last });
        socket.event('response.ended', run);
        await t.waitFor(async () => assert.deepEqual(await history(), [...expected, full, fence]), { interval: 40, timeout: 7000 });
      }
      socket.event('response.card', data);
      await rpc('talk.session.close', { sessionId, disposition: 'detach' });
      closed = true;
      if (heard) expected.push(heard);
      expected.push(fence);
      assert.deepEqual(await history(), expected);
    });
  }

  await t.test('英文普通口播只听完首句就挂断，聊天历史恰好保留首句', async () => {
    const sessionId = await openCall();
    const run = { run_id: 'itinerary', turn_id: 'english' };
    const first = 'The train leaves at nine.';
    const text = first + ' The hotel is near the station.';
    try {
      socket.event('response.audio.started', run);
      socket.event('output.transcript.updated', { ...run, text: first });
      const firstMark = sendChunk(run, 'first', first.length);
      await rpc('talk.session.acknowledgeMark', { sessionId, markName: firstMark });
      socket.event('output.transcript.done', { ...run, text });
      sendChunk(run, 'last', text.length);
      socket.event('response.audio.done', run);
    } finally {
      await rpc('talk.session.close', { sessionId, disposition: 'detach' });
    }
    assert.deepEqual(await history(), [...expected, first]);
  });
});
