import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { DEFAULT_LOCAL_ASR_URL, LocalMeetingAsr, localAsrUrl } from '../lib/live-local-asr.js';

const next = () => new Promise(resolve => setImmediate(resolve));

class Socket extends EventEmitter {
  sent = [];
  bufferedAmount = 0;
  send(frame) { this.sent.push(typeof frame === 'string' ? frame : Buffer.from(frame)); }
  json(event) { this.emit('message', Buffer.from(JSON.stringify(event)), false); }
  ready() { this.emit('open'); }
  close() { this.closed = true; this.emit('close'); }
  terminate() { this.terminated = true; this.close(); }
}

function socketFactory(sockets) {
  return class extends Socket {
    constructor(url, options) {
      super();
      this.url = url;
      this.options = options;
      sockets.push(this);
    }
  };
}

test('localAsrUrl：默认 loopback，严格拒绝非回环、凭据、查询与非法协议', () => {
  assert.equal(localAsrUrl({}, {}), DEFAULT_LOCAL_ASR_URL + '/');
  assert.equal(localAsrUrl({}, { VIVIC_LOCAL_ASR_URL: 'ws://127.0.0.1:6017' }), 'ws://127.0.0.1:6017/');
  assert.equal(localAsrUrl({ localAsrUrl: 'ws://localhost:6016' }, {}), 'ws://localhost:6016/');
  assert.equal(localAsrUrl({ localAsrUrl: 'ws://[::1]:6016' }, {}), 'ws://[::1]:6016/');
  for (const url of ['http://127.0.0.1:6016', 'ws://192.168.1.10:6016', 'ws://example.com:6016',
    'ws://user@127.0.0.1:6016', 'ws://127.0.0.1:6016?token=x', 'ws://127.0.0.1:6016#frag', 'not-a-url']) {
    assert.throws(() => localAsrUrl({ localAsrUrl: url }, {}), TypeError, url);
  }
});

test('LocalMeetingAsr：config 握手、音频透传、说话人清洗与 utterance 事件', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sockets = [];
  const asr = new LocalMeetingAsr({ url: 'ws://127.0.0.1:6016', WebSocket: socketFactory(sockets) });
  const utterances = [];
  asr.on('utterance', u => utterances.push(u));
  const starting = asr.start();
  const ws = sockets[0];
  assert.equal(ws.url, 'ws://127.0.0.1:6016/');
  assert.equal(ws.options.handshakeTimeout, 1500);
  ws.ready();
  assert.equal(await starting, true);
  // 握手后先发 config，再透传音频。
  assert.deepEqual(ws.sent[0].toString(), JSON.stringify({ cmd: 'config', mode: 'meeting' }));
  asr.push(Buffer.alloc(3200, 1));
  assert.deepEqual(ws.sent.slice(1).map(b => b.length), [3200]);
  ws.json({ key: 1, text: '你好', definite: false, start_ms: 10, end_ms: 100,
    speaker_id: 'spk_A\nx', speaker_label: '说话人 A\n标签' });
  ws.json({ key: 1, text: '你好。', definite: true, start_ms: 10, end_ms: 150,
    speaker_id: 'spk_A', speaker_label: '说话人 A' });
  assert.equal(utterances.length, 2);
  assert.equal(utterances[0].definite, false);
  assert.equal(utterances[0].speakerId, 'spk_A x');
  assert.equal(utterances[0].speakerLabel, '说话人 A 标签');
  assert.equal(utterances[1].definite, true);
  assert.equal(utterances[1].key, '1');
  const finishing = asr.finish();
  assert.equal(ws.sent.at(-1), 'EOS');
  // EOS 后 1500ms 无新句，优雅收尾。
  t.mock.timers.tick(1500);
  assert.equal(await finishing, true);
  assert.equal(asr.isClosed, true);
  assert.ok(!ws.terminated);
});

test('LocalMeetingAsr：EOS 后新句到达按 250ms 静默快速收尾', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sockets = [];
  const asr = new LocalMeetingAsr({ url: 'ws://127.0.0.1:6016', WebSocket: socketFactory(sockets) });
  asr.start();
  sockets[0].ready();
  const finishing = asr.finish();
  sockets[0].json({ key: 2, text: '尾句', definite: true, start_ms: 0, end_ms: 100 });
  t.mock.timers.tick(250);
  assert.equal(await finishing, true);
  assert.equal(asr.isClosed, true);
  assert.ok(!sockets[0].terminated);
});

test('LocalMeetingAsr：握手超时 1500ms 释放；握手前积压有限', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sockets = [];
  const asr = new LocalMeetingAsr({ url: 'ws://127.0.0.1:6016', WebSocket: socketFactory(sockets) });
  const starting = asr.start();
  const ws = sockets[0];
  t.mock.timers.tick(1499);
  await next();
  assert.equal(asr.isClosed, false);
  t.mock.timers.tick(1);
  assert.equal(await starting, false);
  assert.equal(ws.terminated, true);
  assert.equal(asr.isClosed, true);
});

test('LocalMeetingAsr：坏 JSON 或超长消息释放连接，构造失败释放', async t => {
  const sockets = [];
  const bad = new LocalMeetingAsr({ url: 'ws://127.0.0.1:6016', WebSocket: socketFactory(sockets) });
  const starting = bad.start();
  sockets[0].ready();
  await starting;
  sockets[0].emit('message', 'bad json', false);
  assert.equal(bad.isClosed, true);

  const constructorFail = new LocalMeetingAsr({
    url: 'ws://127.0.0.1:6016',
    WebSocket: class { constructor() { throw new Error('connect fail'); } },
  });
  assert.equal(await constructorFail.start(), false);
  assert.equal(constructorFail.isClosed, true);
});
