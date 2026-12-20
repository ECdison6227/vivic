import { EventEmitter } from 'node:events';
import { WebSocket as HostWebSocket } from 'openclaw/plugin-sdk/websocket-runtime';
import { unavailable } from './protocol.js';

export const DEFAULT_LOCAL_ASR_URL = 'ws://127.0.0.1:6016';
export const LOCAL_ASR_HANDSHAKE_TIMEOUT_MS = 1500;
const MAX_AUDIO_FRAME_BYTES = 64 * 1024;
const MAX_PENDING_BYTES = 320_000;
const MAX_JSON_BYTES = 512 * 1024;
const MAX_TEXT_CHARS = 2_000;
const MAX_SPEAKER_CHARS = 64;
const FINISH_TIMEOUT_MS = 10_000;
const EOS_IDLE_DRAIN_MS = 1_500;
const EOS_SETTLE_MS = 250;

export function localAsrUrl(config, env = process.env) {
  const raw = env.VIVIC_LOCAL_ASR_URL || config?.localAsrUrl || DEFAULT_LOCAL_ASR_URL;
  let url;
  try { url = new URL(raw); } catch { throw new TypeError('本地识别地址无效'); }
  const hostname = url.hostname.toLowerCase();
  if (url.protocol !== 'ws:' || !['127.0.0.1', '::1', '[::1]', 'localhost'].includes(hostname) ||
      url.username || url.password || url.search || url.hash) {
    throw new TypeError('本地识别地址仅允许无凭据的 loopback WebSocket');
  }
  return url.href;
}

function cleanSpeaker(value) {
  if (typeof value !== 'string') return undefined;
  const text = value.replace(/[\r\n\u0000-\u001F\u007F]+/g, ' ').trim();
  return text ? text.slice(0, MAX_SPEAKER_CHARS) : undefined;
}

export class LocalMeetingAsr extends EventEmitter {
  state = 'new';
  pending = [];
  bytes = 0;
  sent = 0;
  index = 0;
  ended = false;
  ready = Promise.withResolvers();
  completion = Promise.withResolvers();

  constructor({ url, config, WebSocket = HostWebSocket, handshakeTimeoutMs = LOCAL_ASR_HANDSHAKE_TIMEOUT_MS } = {}) {
    super();
    this.url = localAsrUrl(config ?? (url ? { localAsrUrl: url } : undefined));
    this.WebSocket = WebSocket;
    this.handshakeTimeoutMs = Math.min(LOCAL_ASR_HANDSHAKE_TIMEOUT_MS, Math.max(1, handshakeTimeoutMs));
  }

  get isClosed() { return this.state === 'closed'; }

  start() {
    if (this.state !== 'new') unavailable();
    this.state = 'waiting';
    let ws;
    try {
      ws = this.ws = new this.WebSocket(this.url, {
        perMessageDeflate: false, maxPayload: MAX_JSON_BYTES,
        handshakeTimeout: this.handshakeTimeoutMs,
      });
    } catch {
      this.close();
      return this.ready.promise;
    }
    this.deadline = setTimeout(() => this.close(), this.handshakeTimeoutMs);
    this.deadline.unref?.();
    const listen = (event, fn) => {
      const handle = (...args) => {
        if (this.isClosed) return;
        try { fn(...args); } catch { this.close(); }
      };
      if (ws.on) ws.on(event, handle);
      else ws.addEventListener(event, handle);
    };
    listen('error', () => this.close());
    listen('close', () => this.close(this.state === 'finishing'));
    listen('open', () => {
      if (this.state !== 'waiting') return;
      clearTimeout(this.deadline);
      this.state = 'streaming';
      try { this.ws.send(JSON.stringify({ cmd: 'config', mode: 'meeting' })); } catch { /* ignore */ }
      this.flush();
      this.ready.resolve(true);
    });
    listen('message', (raw, binary) => {
      if (binary === true || this.state === 'waiting') return;
      const data = raw?.data ?? raw;
      const text = typeof data === 'string' ? data : Buffer.from(data ?? '').toString('utf8');
      if (Buffer.byteLength(text) > MAX_JSON_BYTES) return this.close();
      this.receive(JSON.parse(text));
    });
    return this.ready.promise;
  }

  receive(message) {
    if (!message || typeof message !== 'object' || Array.isArray(message) ||
        typeof message.text !== 'string' || !message.text.trim()) return;
    const startMs = Number.isFinite(message.start_ms) ? Math.max(0, message.start_ms) : 0;
    const endMs = Math.max(startMs, Number.isFinite(message.end_ms) ? message.end_ms : this.sent / 32);
    const key = typeof message.key === 'string' || Number.isSafeInteger(message.key)
      ? String(message.key).slice(0, 128) : String(this.index);
    const utterance = {
      key,
      text: message.text.slice(0, MAX_TEXT_CHARS),
      definite: message.definite === true,
      startMs,
      endMs,
    };
    const speakerId = cleanSpeaker(message.speaker_id);
    const speakerLabel = cleanSpeaker(message.speaker_label);
    if (speakerId) utterance.speakerId = speakerId;
    if (speakerLabel) utterance.speakerLabel = speakerLabel;
    this.emit('utterance', utterance);
    if (utterance.definite) {
      this.index += 1;
      if (this.state === 'finishing') {
        clearTimeout(this.deadline);
        this.deadline = setTimeout(() => this.close(true), EOS_SETTLE_MS);
        this.deadline.unref?.();
      }
    }
  }

  push(pcm) {
    if (this.ended || this.isClosed || this.state === 'new' || !Buffer.isBuffer(pcm) ||
        !pcm.length || pcm.length > MAX_AUDIO_FRAME_BYTES || pcm.length % 2) unavailable();
    this.pending.push(pcm);
    this.bytes += pcm.length;
    if (this.state === 'waiting' && this.bytes > MAX_PENDING_BYTES) this.close();
    else if (this.bytes > MAX_PENDING_BYTES || this.state === 'streaming') this.flush();
    if (this.isClosed) unavailable();
  }

  flush() {
    if (this.state !== 'streaming') return;
    try {
      if (this.bytes) {
        if (this.ws.bufferedAmount > 512_000) return this.close();
        const audio = Buffer.concat(this.pending, this.bytes);
        this.pending = [];
        this.bytes = 0;
        this.ws.send(audio);
        this.sent += audio.length;
      }
      if (this.ended && !this.isClosed) {
        this.state = 'finishing';
        this.deadline = setTimeout(() => this.close(true), Math.min(FINISH_TIMEOUT_MS, EOS_IDLE_DRAIN_MS));
        this.deadline.unref?.();
        this.ws.send('EOS');
      }
    } catch { this.close(); }
  }

  finish() {
    if (!this.ended && !this.isClosed) {
      this.ended = true;
      if (this.state === 'new') this.close();
      else this.flush();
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
    try {
      if (!graceful && ws?.terminate) ws.terminate();
      else ws?.close();
    } catch { graceful = false; }
    finally {
      this.ready.resolve(false);
      this.completion.resolve(graceful);
      this.emit('close', graceful);
    }
  }
}
