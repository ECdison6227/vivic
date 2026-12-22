import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { once } from 'node:events';
import { duplexPair } from 'node:stream';
import { MacAudioClient } from '../lib/mac-audio-client.js';

const meetingId = 'meeting_socket';
function frame(value) {
  const pcm = Buffer.isBuffer(value);
  const body = pcm ? value : Buffer.from(JSON.stringify({ meetingId, ...value }));
  const header = Buffer.alloc(5);
  header.writeUInt32BE(body.length + 1);
  header[4] = pcm ? 2 : 1;
  return Buffer.concat([header, body]);
}

function readCommand(peer) {
  const frame = peer.read();
  assert.equal(frame[4], 1);
  assert.equal(frame.readUInt32BE(), frame.length - 4);
  return JSON.parse(frame.subarray(5));
}

function fixture(t) {
  const [socket, peer] = duplexPair({ allowHalfOpen: false });
  const events = [], audio = [];
  t.after(() => { socket.destroy(); peer.destroy(); });
  t.mock.method(net, 'createConnection', path => {
    assert.match(path, /\.openclaw\/vivic-audio-tap\.sock$/);
    return socket;
  });
  const started = new MacAudioClient().start({ meetingId, includeMic: true, excludePids: [10],
    onEvent: data => events.push(data), onPcm: pcm => audio.push(pcm) });
  return { socket, peer, events, audio, started };
}

test('收音助手协议按大端长度拆包、粘包，尾帧先于 stopped，控制应答一一对应', async t => {
  const { socket, peer, events, audio, started } = fixture(t);
  assert.deepEqual(readCommand(peer), { meetingId, action: 'start', includeMic: true, excludePids: [10] });
  const pcm = Buffer.from([1, 0, 3, 0]);
  const batch = Buffer.concat([frame({ event: 'ready' }), frame({ event: 'level', level: 0.4 }), frame(pcm)]);
  peer.write(batch.subarray(0, 2));
  peer.write(batch.subarray(2, 9));
  peer.write(batch.subarray(9));
  const tap = await started;
  assert.deepEqual(audio, [pcm]);
  for (const [action, event] of [['pause', 'paused'], ['resume', 'resumed'], ['stop', 'stopped']]) {
    const ack = tap[action]();
    assert.deepEqual(readCommand(peer), { meetingId, action });
    if (action === 'stop') peer.write(frame(pcm));
    peer.write(frame({ event }));
    await ack;
  }
  assert.deepEqual(events.map(e => e.event), ['ready', 'level', 'paused', 'resumed', 'stopped']);
  assert.deepEqual(audio, [pcm, pcm]);
  assert.equal(socket.destroyed, true);
});

test('拒绝越界、错误会议和畸形帧，拒绝权限单独上报，断连只报一次', async t => {
  for (const [name, payload] of [
    ['too big', Buffer.from([0, 2, 0, 0])], ['empty', Buffer.alloc(5)],
    ['wrong id', frame({ event: 'ready', meetingId: 'other' })], ['odd', frame(Buffer.of(1))],
    ['permission', frame({ event: 'permission', message: '请检查权限' })],
  ]) await t.test(name, async t => {
    const { peer, socket, started, events } = fixture(t);
    peer.write(payload);
    await assert.rejects(started, { code: 'UNAVAILABLE' });
    assert.equal(socket.destroyed, true);
    assert.deepEqual(events.map(data => data.event), [name === 'permission' ? name : 'error']);
  });
  const { peer, socket, started, events } = fixture(t);
  peer.write(frame({ event: 'ready' }));
  await started;
  const closed = once(socket, 'close');
  peer.resume();
  peer.end();
  await closed;
  assert.deepEqual(events.map(e => e.event), ['ready', 'error']);
});

test('收音服务未启动时返回指定的中文错误', async () => {
  const client = new MacAudioClient({ socketPath: './no-such-mac-audio-service-' + process.pid });
  await assert.rejects(client.start({ meetingId }), {
    code: 'UNAVAILABLE', message: '电脑系统收音服务未启动，请先在 Mac 上启动收音助手',
  });
});
