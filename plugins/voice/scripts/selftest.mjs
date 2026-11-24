import './local-sdk.mjs';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

const { vivicProvider } = await import('../src/provider.js');
const { createStreamingPcmResampler, REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ: format } =
  await import('openclaw/plugin-sdk/realtime-voice-provider');

function wavSamples(bytes) {
  const tag = offset => bytes.toString('ascii', offset, offset + 4);
  if (bytes.length < 12 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') throw new Error('需要 RIFF/WAVE 录音');
  const end = 8 + bytes.readUInt32LE(4);
  if (end > bytes.length) throw new Error('WAV 文件不完整');
  let rate, channels, audio;
  for (let offset = 12; offset + 8 <= end;) {
    const size = bytes.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (body + size > end) throw new Error('WAV 数据块不完整');
    if (tag(offset) === 'fmt ') {
      if (size < 16 || bytes.readUInt16LE(body) !== 1 || bytes.readUInt16LE(body + 14) !== 16) {
        throw new Error('录音须使用 16 位整数 PCM 编码');
      }
      channels = bytes.readUInt16LE(body + 2);
      rate = bytes.readUInt32LE(body + 4);
      if (![1, 2].includes(channels) || rate < 8000 || rate > 192000 || bytes.readUInt16LE(body + 12) !== channels * 2) {
        throw new Error('录音须为 8 至 192 千赫的单声道或立体声');
      }
    } else if (tag(offset) === 'data' && !audio) {
      audio = bytes.subarray(body, body + size);
    }
    offset = body + size + (size % 2);
  }
  if (!rate || !audio?.length || audio.length % (channels * 2)) throw new Error('WAV 缺少完整的音频样本');
  return { rate, channels, audio };
}

// Convert one microphone interval at a time, keeping the 30 s deadline responsive.
function* microphoneFrames({ rate, channels, audio }) {
  const resampler = createStreamingPcmResampler(rate, format.sampleRateHz);
  const stride = 2 * channels * Math.round(rate / 50);
  for (let offset = 0; offset < audio.length; offset += stride) {
    let pcm = audio.subarray(offset, offset + stride);
    if (channels === 2) {
      const mono = Buffer.alloc(pcm.length / 2);
      for (let i = 0; i < pcm.length; i += 4) {
        mono.writeInt16LE(Math.round((pcm.readInt16LE(i) + pcm.readInt16LE(i + 2)) / 2), i / 2);
      }
      pcm = mono;
    }
    yield resampler.process(pcm);
  }
  yield resampler.flush();
}

export async function runSelftest(path, provider = vivicProvider) {
  const controller = new AbortController();
  const { signal } = controller;
  let received = 0;
  let sentInput = false;
  let bridge;
  function stop() {
    controller.abort();
    bridge?.close();
  }
  const deadline = setTimeout(() => {
    console.error('已到 30 秒时限');
    stop();
  }, 30_000);
  try {
    const frames = microphoneFrames(wavSamples(await readFile(path, { signal })));
    bridge = provider.createBridge({
      providerConfig: {}, audioFormat: format,
      onAudio(audio) { if (sentInput) received += audio.length; },
      onTranscript(role, text, final) {
        console.log((role === 'user' ? '用户' : '助手') + (final ? '（定稿）' : '（实时）'), text);
      },
      onClearAudio() {},
      onMark(_name, acknowledge) { acknowledge?.(); },
      onResponseDone() { if (received) stop(); },
      onClose() { controller.abort(); },
      onError(error) { console.error(error.message); },
    });
    await bridge.connect();
    const silence = Buffer.alloc(960); // Open microphone after EOF for voice service VAD.
    while (!signal.aborted) {
      const frame = frames.next();
      if (!frame.done && frame.value.length) sentInput = true;
      bridge.sendAudio(frame.done ? silence : frame.value);
      await delay(20, undefined, { signal });
    }
  } catch (error) {
    if (!signal.aborted) console.error(error.message);
  } finally {
    clearTimeout(deadline);
    stop();
    console.log('收到的回复音频字节数', received);
  }
  return received > 0 ? 0 : 1;
}

if (import.meta.main) {
  if (process.argv.length !== 3) {
    console.error('用法：node scripts/selftest.mjs <录音.wav>');
    process.exitCode = 1;
  } else {
    process.exitCode = await runSelftest(process.argv[2]);
  }
}
