import net from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { HomeError } from './protocol.js';

const NOT_RUNNING = '电脑系统收音服务未启动，请先在 Mac 上启动收音助手';
const DISCONNECTED = '电脑收音助手连接已断开';
const BAD_FRAME = '电脑收音助手返回了无效数据';
const replies = { start: 'ready', pause: 'paused', resume: 'resumed', stop: 'stopped' };

// UInt32BE length includes the type byte. Type 1 = UTF-8 JSON, 2 = raw PCM16LE.
function command(body) {
  const json = Buffer.from(JSON.stringify(body));
  const frame = Buffer.allocUnsafe(json.length + 5);
  frame.writeUInt32BE(json.length + 1);
  frame[4] = 1;
  json.copy(frame, 5);
  return frame;
}

export class MacAudioClient {
  constructor({ socketPath = join(homedir(), '.openclaw', 'vivic-audio-tap.sock'), backend } = {}) {
    this.socketPath = socketPath;
    this.backend = backend;
  }

  async start(options) {
    if (this.backend) return this.backend.start(options);
    const { meetingId, includeMic = false, excludePids = [], onEvent, onPcm, signal } = options;
    if (signal?.aborted) throw new HomeError('UNAVAILABLE', DISCONNECTED);
    let socket;
    try { socket = net.createConnection(this.socketPath); }
    catch { throw new HomeError('UNAVAILABLE', NOT_RUNNING); }
    let buffer = Buffer.alloc(0), pending, ready = false, closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      signal?.removeEventListener('abort', close);
      socket.destroy();
      clearTimeout(pending?.timer);
      pending?.reject(new HomeError('UNAVAILABLE', DISCONNECTED));
      pending = undefined;
    };
    const fail = (message, event = 'error') => {
      if (closed) return;
      pending?.reject(new HomeError('UNAVAILABLE', message));
      close();
      onEvent?.({ event, message });
    };
    const issue = (action, params) => {
      if (closed || pending) throw new HomeError('UNAVAILABLE', DISCONNECTED);
      pending = { ...Promise.withResolvers(), reply: replies[action] };
      pending.timer = setTimeout(() => fail('电脑收音助手响应超时'), action === 'start' ? 30_000 : 5000);
      socket.write(command({ action, meetingId, ...params }));
      return pending.promise;
    };
    function receive(type, body) {
      if (type === 2 && ready && body.length && body.length % 2 === 0) {
        onPcm(body);
        return;
      }
      if (type !== 1 || body.length > 16384) return fail(BAD_FRAME);
      const data = JSON.parse(body.toString('utf8'));
      if (!data || data.meetingId !== undefined && data.meetingId !== meetingId) return fail(BAD_FRAME);
      const { event, message, level } = data;
      if (event === 'permission' || event === 'error') {
        return fail(typeof message === 'string' ? message : DISCONNECTED, event);
      }
      if (event === pending?.reply && pending) {
        clearTimeout(pending.timer);
        if (event === 'ready') ready = true;
        pending.resolve();
        pending = undefined;
        if (event === 'stopped') close();
      } else if (!ready || !['level', 'no_system_audio', 'device_reconnected', 'warning'].includes(event) ||
          event === 'level' && !(Number.isFinite(level) && level >= 0 && level <= 1)) {
        return fail(BAD_FRAME);
      }
      onEvent?.(data);
    }
    signal?.addEventListener('abort', close, { once: true });
    socket.on('error', () => fail(ready ? DISCONNECTED : NOT_RUNNING));
    socket.on('close', () => fail(ready ? DISCONNECTED : NOT_RUNNING));
    socket.on('data', chunk => {
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
      try {
        while (!closed && buffer.length >= 4) {
          const length = buffer.readUInt32BE();
          if (length < 2 || length > 65537) return fail(BAD_FRAME);
          if (buffer.length < length + 4) break;
          receive(buffer[4], buffer.subarray(5, length + 4));
          buffer = buffer.subarray(length + 4);
        }
      } catch { fail(BAD_FRAME); }
    });
    await issue('start', { includeMic, excludePids });
    return { pause: () => issue('pause'), resume: () => issue('resume'), stop: () => issue('stop'), close };
  }
}
