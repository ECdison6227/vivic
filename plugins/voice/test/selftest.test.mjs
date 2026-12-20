import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { runSelftest } from '../scripts/selftest.mjs';

async function writeWav(t) {
  const dir = await mkdtemp(join(process.cwd(), '.wav-check-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'question.wav');
  // Stereo, 44.1 kHz, 60 ms. Include an odd-sized, padded ancillary chunk.
  const data = Buffer.alloc(4 * 2646);
  for (let offset = 0; offset < data.length; offset += 4) data.writeInt16LE(6000, offset);
  const header = Buffer.alloc(54);
  header.write('RIFF'); header.writeUInt32LE(header.length + data.length - 8, 4);
  header.write('WAVEJUNK', 8); header.writeUInt32LE(1, 16);
  header.write('fmt ', 22); header.writeUInt32LE(16, 26);
  header.writeUInt16LE(1, 30); header.writeUInt16LE(2, 32);
  header.writeUInt32LE(44100, 34); header.writeUInt32LE(44100 * 4, 38);
  header.writeUInt16LE(4, 42); header.writeUInt16LE(16, 44);
  header.write('data', 46); header.writeUInt32LE(data.length, 50);
  await writeFile(path, Buffer.concat([header, data]));
  return path;
}

test('自测按录音采样率和声道送入 Talk 格式，尾部补静音，收到回复才成功', async t => {
  const path = await writeWav(t);
  const log = t.mock.method(console, 'log', () => {});
  const microphone = [];
  let closed = false;
  const code = await runSelftest(path, {
    createBridge(request) {
      assert.equal(request.audioFormat.sampleRateHz, 24000);
      return {
        async connect() { request.onAudio(Buffer.alloc(2)); }, // before the question
        close() { closed = true; request.onClose('completed'); },
        sendAudio(audio) {
          microphone.push(audio);
          if (audio.length && audio.every(byte => byte === 0)) {
            request.onTranscript('user', '几点了', true);
            request.onTranscript('assistant', '九点', true);
            request.onAudio(Buffer.alloc(960));
            request.onResponseDone({ status: 'completed' });
          }
        },
      };
    },
  });
  assert.equal(code, 0);
  assert.ok(closed);
  const speech = Buffer.concat(microphone.slice(0, -1));
  assert.equal(speech.length, 60 * 48);
  assert.equal(speech.readInt16LE(40), 3000);
  assert.deepEqual(log.mock.calls.map(c => c.arguments), [
    ['用户（定稿）', '几点了'], ['助手（定稿）', '九点'], ['收到的回复音频字节数', 960],
  ]);
});

test('自测从打开文件起最多三十秒，握手无回复时返回失败', async t => {
  const path = await writeWav(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const log = t.mock.method(console, 'log', () => {});
  const error = t.mock.method(console, 'error', () => {});
  const started = Promise.withResolvers();
  const connecting = Promise.withResolvers();
  const exit = runSelftest(path, { createBridge() { return {
    connect() { started.resolve(); return connecting.promise; },
    close() { connecting.reject(new Error('挂断')); },
  }; } });
  await started.promise;
  t.mock.timers.tick(29_999);
  assert.equal(error.mock.callCount(), 0);
  t.mock.timers.tick(1);
  assert.equal(await exit, 1);
  assert.deepEqual(error.mock.calls[0].arguments, ['已到 30 秒时限']);
  assert.deepEqual(log.mock.calls[0].arguments, ['收到的回复音频字节数', 0]);
});

test('无效 WAV 在尝试连接前退出', async t => {
  const log = t.mock.method(console, 'log', () => {});
  const error = t.mock.method(console, 'error', () => {});
  let attempted = false;
  const path = new URL('../package.json', import.meta.url);
  const code = await runSelftest(path, { createBridge() { attempted = true; } });
  assert.equal(code, 1);
  assert.equal(attempted, false);
  assert.match(error.mock.calls[0].arguments[0], /WAVE/);
  assert.deepEqual(log.mock.calls[0].arguments, ['收到的回复音频字节数', 0]);
});
