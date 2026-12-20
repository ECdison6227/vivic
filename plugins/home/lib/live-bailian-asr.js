import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { WebSocket as HostWebSocket } from 'openclaw/plugin-sdk/websocket-runtime';
import { unavailable } from './protocol.js';

const endpoint = 'wss://dashscope.aliyuncs.com/api-ws/v1/inference';
const frameBytes = 3200; // 16 kHz mono PCM16, 100 ms.
const startTimeoutMs = 3500;
const finishTimeoutMs = 10_000;
const dashScopeHosts = new Set(['dashscope.aliyuncs.com', 'dashscope-intl.aliyuncs.com', 'dashscope-us.aliyuncs.com']);

function providerKey(provider) {
  if (typeof provider?.baseUrl !== 'string') return;
  const url = URL.parse(provider.baseUrl);
  if (url?.protocol === 'https:' && !url.username && !url.password && !url.port && dashScopeHosts.has(url.hostname))
    return provider.apiKey;
}

export function meetingAsrKey(config) {
  const providers = config?.models?.providers;
  const values = [process.env.DASHSCOPE_API_KEY, config?.env?.DASHSCOPE_API_KEY,
    config?.env?.vars?.DASHSCOPE_API_KEY, providerKey(providers?.dashscope), providerKey(providers?.bailian)];
  return values.find(value => typeof value === 'string' && value.trim() &&
    !/[\r\n]|\$\{|__OPENCLAW_REDACTED__/.test(value))?.trim();
}

export class BailianMeetingAsr extends EventEmitter {
  taskId = randomUUID().replaceAll('-', '');
  state = 'new';
  pending = [];
  bytes = 0;
  sent = 0;
  index = 0;
  ended = false;
  ready = Promise.withResolvers();
  completion = Promise.withResolvers();

  constructor({ apiKey, WebSocket = HostWebSocket }) {
    super();
    this.apiKey = apiKey;
    this.WebSocket = WebSocket;
  }

  get isClosed() { return this.state === 'closed'; }

  start() {
    if (this.state !== 'new' || !this.apiKey?.trim()) unavailable();
    this.state = 'waiting';
    // Node's browser-compatible constructor cannot reliably set Authorization.
    const ws = this.ws = new this.WebSocket(endpoint, {
      headers: { Authorization: 'bearer ' + this.apiKey.trim() },
      perMessageDeflate: false, maxPayload: 512 * 1024, handshakeTimeout: startTimeoutMs,
    });
    this.apiKey = undefined;
    this.deadline = setTimeout(() => this.close(), startTimeoutMs);
    const listen = (event, fn) => {
      const handle = (...args) => {
        if (this.isClosed) return;
        try { fn(...args); } catch { this.close(); }
      };
      if (ws.on) ws.on(event, handle);
      else ws.addEventListener(event, handle);
    };
    listen('error', () => this.close());
    listen('close', () => this.close());
    listen('open', () => this.command('run-task', {
      task_group: 'audio', task: 'asr', function: 'recognition', model: 'fun-asr-realtime',
      parameters: { format: 'pcm', sample_rate: 16000, heartbeat: true }, input: {},
    }));
    listen('message', (raw, binary) => {
      if (!binary) this.receive(JSON.parse((raw?.data ?? raw).toString()));
    });
    return this.ready.promise;
  }

  command(action, payload) {
    this.ws.send(JSON.stringify({ header: { action, task_id: this.taskId, streaming: 'duplex' }, payload }));
  }

  receive(message) {
    const header = message?.header;
    if (header?.task_id && header.task_id !== this.taskId) return;
    switch (header?.event) {
      case 'task-started':
        if (this.state !== 'waiting') return;
        clearTimeout(this.deadline);
        this.state = 'streaming';
        this.flush();
        this.ready.resolve(true);
        break;
      case 'result-generated': {
        if (this.state === 'waiting') return;
        const s = message.payload?.output?.sentence;
        if (s?.heartbeat || typeof s?.text !== 'string' || !s.text.trim()) return;
        const definite = s.sentence_end === true;
        const startMs = Number.isFinite(s.begin_time) ? Math.max(0, s.begin_time) : 0;
        const endMs = Math.max(startMs, Number.isFinite(s.end_time) ? s.end_time : this.sent / 32);
        this.emit('utterance', { key: String(s.sentence_id ?? this.index), text: s.text, definite, startMs, endMs });
        if (definite) this.index++;
        break;
      }
      case 'task-failed': this.close(); break;
      case 'task-finished': this.close(this.state === 'finishing'); break;
    }
  }

  push(pcm) {
    if (this.ended || this.isClosed || this.state === 'new') unavailable();
    this.pending.push(pcm);
    this.bytes += pcm.length;
    if (this.state === 'waiting' && this.bytes > 320_000) this.close();
    if (this.bytes >= frameBytes) this.flush();
    if (this.isClosed) unavailable();
  }

  flush() {
    if (this.state !== 'streaming') return;
    const size = this.ended ? this.bytes : this.bytes - this.bytes % frameBytes;
    try {
      if (size) {
        const audio = Buffer.concat(this.pending, this.bytes);
        this.bytes -= size;
        this.pending = this.bytes ? [audio.subarray(size)] : [];
        for (let offset = 0; offset < size; offset += frameBytes) {
          if (this.isClosed || this.ws.bufferedAmount > 512_000) return this.close();
          const frame = audio.subarray(offset, Math.min(size, offset + frameBytes));
          this.ws.send(frame);
          this.sent += frame.length;
        }
      }
      if (this.ended && !this.isClosed) {
        this.state = 'finishing';
        this.deadline = setTimeout(() => this.close(), finishTimeoutMs);
        this.command('finish-task', { input: {} });
      }
    } catch { this.close(); }
  }

  finish() {
    if (!this.ended && !this.isClosed) {
      this.ended = true;
      if (this.state === 'new') this.close();
      else this.flush(); // task-started will drain the queue if still waiting.
    }
    return this.completion.promise;
  }

  close(graceful = false) {
    if (this.isClosed) return;
    this.state = 'closed';
    clearTimeout(this.deadline);
    this.pending = [];
    this.bytes = 0;
    const ws = this.ws;
    this.ws = undefined;
    this.apiKey = undefined;
    try {
      if (!graceful && ws?.terminate) ws.terminate();
      else ws?.close();
    } catch {
      graceful = false;
    } finally {
      this.ready.resolve(false);
      this.completion.resolve(graceful);
      this.emit('close', graceful);
    }
  }
}
