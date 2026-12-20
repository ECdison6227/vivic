import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import {
  DEFAULT_PUBLIC_BASE_URL,
  DEFAULT_RELAY_URL,
  buildPublicUrl,
  validateRelayUrl,
} from './identity.js';

const PROTOCOL_VERSION = 1;
export const RELAY_RUNTIME_SYMBOL = Symbol.for('vivic.relay.runtime');

function normalizeLoopbackAddr(raw) {
  return String(raw ?? '').trim().replace(/^::ffff:/i, '').toLowerCase() || '127.0.0.1';
}

function relayEndpointKey(addr, port) {
  return `${normalizeLoopbackAddr(addr)}|${port}`;
}

function relayRuntime() {
  let rt = globalThis[RELAY_RUNTIME_SYMBOL];
  if (!rt || typeof rt !== 'object') {
    rt = { connected: false, publicUrl: '', tunnelId: '', activeEndpoints: new Set() };
    globalThis[RELAY_RUNTIME_SYMBOL] = rt;
  }
  return rt;
}
const MAX_HTTP_RESPONSE_BYTES = 32 * 1024 * 1024;
const MAX_SOCKET_BACKPRESSURE_BYTES = 16 * 1024 * 1024;
const LOCAL_HTTP_TIMEOUT_MS = 25_000;
const REGISTER_TIMEOUT_MS = 10_000;
const HEARTBEAT_WATCHDOG_MS = 50_000;
const RECONNECT_DELAYS_MS = [1_000, 2_000, 5_000, 10_000, 30_000];
const AUTH_ERROR_RETRY_MS = 60_000;
const FALLBACK_PUBLIC_CLIENT_IP = '192.0.2.1';

const ALLOWED_HTTP_PATH_RE = /^\/(?:api\/(?:chat\/media|artifacts\/download)(?:\/|$)|__openclaw__\/assistant-media(?:\/|$)|healthz?$)/;

// Inspect the original path before URL parsing can collapse dot segments.
// Query values (including ticket URLs) are never part of the route.
function hasUnsafePath(pathname) {
  if (pathname.includes('#')) return true;
  try {
    const decoded = decodeURIComponent(pathname);
    return decoded.split('/').includes('..') || /[\\\x00-\x1f]/.test(decoded) ||
      /%(?:2e|2f|5c|25)/i.test(decoded);
  } catch {
    return true;
  }
}

const WS_HEADER_ALLOWLIST = new Set([
  'user-agent',
  'origin',
  'accept-language',
]);

const HTTP_HEADER_ALLOWLIST = new Set([
  'accept',
  'accept-language',
  'content-type',
  'authorization',
  'user-agent',
  'range',
  'if-none-match',
  'if-modified-since',
]);

const KNOWN_ERROR_CODES = new Set([
  'register_timeout',
  'register_too_large',
  'register_required',
  'unsupported_version',
  'invalid_token',
  'invalid_credentials',
  'relay_busy',
  'storage_error',
  'auth_failed',
  'rate_limited',
  'capacity_full',
]);

function isLoopbackIp(ip) {
  const clean = String(ip || '').replace(/^::ffff:/i, '').toLowerCase();
  return clean === '127.0.0.1' || clean === '::1' || clean.startsWith('127.');
}

function sanitizeClientIp(rawIp) {
  if (typeof rawIp !== 'string') return FALLBACK_PUBLIC_CLIENT_IP;
  const trimmed = rawIp.trim().replace(/^::ffff:/i, '');
  if (!trimmed || isIP(trimmed) === 0 || isLoopbackIp(trimmed)) {
    return FALLBACK_PUBLIC_CLIENT_IP;
  }
  return trimmed;
}

function isSafeHeaderValue(value) {
  return !/[\r\n\0]/.test(value) && value.length <= 4096;
}

function buildAllowedForwardHeaders(rawHeaders, allowlist, { clientIp, publicHost, publicProto }) {
  const headers = {};
  if (rawHeaders && typeof rawHeaders === 'object') {
    for (const [k, v] of Object.entries(rawHeaders)) {
      if (v === undefined || v === null) continue;
      const lower = String(k).toLowerCase();
      if (!allowlist.has(lower)) continue;
      if (Array.isArray(v)) {
        const clean = v.map(String).filter(isSafeHeaderValue);
        if (clean.length > 0) headers[lower] = clean;
      } else {
        const str = String(v);
        if (isSafeHeaderValue(str)) headers[lower] = str;
      }
    }
  }
  const safeIp = sanitizeClientIp(clientIp);
  // Always rebuild proxy attribution headers cleanly so OpenClaw sees a verified non-loopback client IP.
  headers['x-forwarded-for'] = safeIp;
  headers['x-real-ip'] = safeIp;
  headers['x-forwarded-proto'] = publicProto;
  if (publicHost) {
    headers['x-forwarded-host'] = publicHost;
    headers['host'] = publicHost;
  }
  return headers;
}

function sanitizeLocalPath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.startsWith('/') || rawPath.startsWith('//')) {
    return '/';
  }
  if (/[\r\n\0]/.test(rawPath)) return '/';
  return rawPath;
}

export function isAllowedHttpPath(safePath) {
  const pathname = safePath.split('?', 1)[0] || '/';
  return ALLOWED_HTTP_PATH_RE.test(pathname) && !hasUnsafePath(pathname);
}

function sanitizeMethod(rawMethod) {
  const m = String(rawMethod || 'GET').toUpperCase();
  return /^[A-Z]+$/.test(m) ? m : 'GET';
}

function sanitizeCloseCode(code) {
  if (typeof code !== 'number' || !Number.isInteger(code)) return undefined;
  if (code === 1000) return 1000;
  if (code >= 3000 && code <= 4999) return code;
  if (code >= 1001 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006) {
    return code;
  }
  return undefined;
}

function truncateUtf8Bytes(text, maxBytes = 123) {
  if (typeof text !== 'string') return '';
  let out = '';
  let bytes = 0;
  for (const ch of text) {
    const n = Buffer.byteLength(ch, 'utf8');
    if (bytes + n > maxBytes) break;
    out += ch;
    bytes += n;
  }
  return out;
}

function closeWsSafely(ws, code, reason = '') {
  if (!ws || ws.readyState === ws.CLOSED || ws.readyState === ws.CLOSING) return;
  const safeCode = sanitizeCloseCode(code);
  const safeReason = truncateUtf8Bytes(reason, 123);
  try {
    if (safeCode !== undefined) ws.close(safeCode, safeReason);
    else ws.close();
  } catch {
    try {
      ws.terminate?.();
    } catch {
      // ignore
    }
  }
}

function parsePublicMeta(publicUrl) {
  try {
    const u = new URL(publicUrl);
    const proto = u.protocol === 'ws:' || u.protocol === 'http:' ? 'http' : 'https';
    return { publicHost: u.host, publicProto: proto };
  } catch {
    return { publicHost: 'vivic.example.com', publicProto: 'https' };
  }
}

function sanitizeErrorCode(raw) {
  return typeof raw === 'string' && KNOWN_ERROR_CODES.has(raw) ? raw : 'relay_error';
}

export class RelayClient {
  constructor(options) {
    const rawRelayUrl = options.relayUrl || DEFAULT_RELAY_URL;
    const validated = validateRelayUrl(rawRelayUrl);
    if (!validated.ok) {
      throw new Error(
        validated.reason === 'insecure_relay_url'
          ? '非本机中继地址必须使用 wss:// 加密连接'
          : '无效的中继地址配置',
      );
    }

    this.WebSocketImpl = options.WebSocketImpl;
    this.relayUrl = validated.url;
    this.relayEndpoint = validated.redacted;
    this.publicBaseUrl = options.publicBaseUrl || DEFAULT_PUBLIC_BASE_URL;
    this.tunnelId = options.tunnelId;
    this.secret = options.secret;
    this.token = options.token || '';
    this.localHost = options.localHost || '127.0.0.1';
    this.localPort = options.localPort;
    this.localTls = Boolean(options.localTls);
    this.logger = options.logger ?? console;
    this.onStatusChange = options.onStatusChange ?? (() => {});
    this.localHttpTimeoutMs = options.localHttpTimeoutMs ?? LOCAL_HTTP_TIMEOUT_MS;
    this.registerTimeoutMs = options.registerTimeoutMs ?? REGISTER_TIMEOUT_MS;
    this.heartbeatWatchdogMs = options.heartbeatWatchdogMs ?? HEARTBEAT_WATCHDOG_MS;
    this.reconnectDelaysMs = options.reconnectDelaysMs ?? RECONNECT_DELAYS_MS;

    this.publicUrl = buildPublicUrl(this.publicBaseUrl, this.tunnelId);
    this.stopped = false;
    this.connected = false;
    this.attempt = 0;
    this.tunnelWs = null;
    this.reconnectTimer = null;
    this.registerTimer = null;
    this.watchdogTimer = null;
    this.lastActivityAt = 0;
    this.localStreams = new Map();
    this.activeHttpReqs = new Map();
  }

  start() {
    if (this.stopped) return;
    this._connect();
  }

  async stop() {
    this.stopped = true;
    this._clearTimers();
    this._teardownStreams();
    this._abortAllHttpRequests();
    const ws = this.tunnelWs;
    this.tunnelWs = null;
    if (ws) {
      closeWsSafely(ws, 1000, 'client_shutdown');
    }
    if (this.connected) {
      this.connected = false;
      const rt = relayRuntime();
      rt.connected = false;
      rt.activeEndpoints.clear();
      this.onStatusChange({
        connected: false,
        tunnelId: this.tunnelId,
        publicUrl: this.publicUrl,
        relayEndpoint: this.relayEndpoint,
      });
    } else {
      const rt = relayRuntime();
      rt.connected = false;
      rt.activeEndpoints.clear();
    }
  }

  _clearTimers() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.registerTimer) {
      clearTimeout(this.registerTimer);
      this.registerTimer = null;
    }
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  _send(payload) {
    const ws = this.tunnelWs;
    if (!ws || ws.readyState !== ws.OPEN) return false;
    if (ws.bufferedAmount > MAX_SOCKET_BACKPRESSURE_BYTES) {
      this.logger.warn?.('[vivic-relay] 中继发送缓冲超限，触发重连');
      try {
        ws.terminate?.();
      } catch {
        closeWsSafely(ws, 1008, 'backpressure');
      }
      return false;
    }
    try {
      ws.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  _teardownStreams() {
    const rt = relayRuntime();
    for (const entry of this.localStreams.values()) {
      if (entry.endpointKey) rt.activeEndpoints.delete(entry.endpointKey);
      closeWsSafely(entry.ws, 1001, 'tunnel_disconnected');
    }
    this.localStreams.clear();
  }

  _abortAllHttpRequests() {
    for (const req of this.activeHttpReqs.values()) {
      try {
        req.destroy();
      } catch {
        // ignore
      }
    }
    this.activeHttpReqs.clear();
  }

  _scheduleReconnect(delayMs) {
    if (this.stopped || this.reconnectTimer) return;
    const baseDelay =
      delayMs ?? this.reconnectDelaysMs[Math.min(this.attempt, this.reconnectDelaysMs.length - 1)];
    this.attempt += 1;
    const jitter = Math.floor(Math.random() * 400);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.stopped) this._connect();
    }, baseDelay + jitter);
    this.reconnectTimer.unref?.();
  }

  _startWatchdog(ws) {
    if (this.watchdogTimer) clearInterval(this.watchdogTimer);
    this.lastActivityAt = Date.now();
    this.watchdogTimer = setInterval(() => {
      if (this.tunnelWs !== ws || this.stopped) return;
      if (Date.now() - this.lastActivityAt > this.heartbeatWatchdogMs) {
        this.logger.warn?.('[vivic-relay] 中继心跳超时，正在重连');
        try {
          ws.terminate?.();
        } catch {
          closeWsSafely(ws, 1011, 'heartbeat_timeout');
        }
      }
    }, Math.max(5_000, Math.floor(this.heartbeatWatchdogMs / 3)));
    this.watchdogTimer.unref?.();
  }

  _connect() {
    if (this.stopped) return;
    let ws;
    try {
      ws = new this.WebSocketImpl(this.relayUrl, {
        handshakeTimeout: 10_000,
      });
    } catch {
      this.logger.warn?.(`[vivic-relay] 创建中继连接失败（${this.relayEndpoint}）`);
      this._scheduleReconnect();
      return;
    }

    this.tunnelWs = ws;
    let closed = false;
    let authRejected = false;
    let lastErrorCode = '';

    ws.on('ping', () => {
      this.lastActivityAt = Date.now();
    });
    ws.on('pong', () => {
      this.lastActivityAt = Date.now();
    });

    ws.on('open', () => {
      if (this.stopped || this.tunnelWs !== ws) {
        closeWsSafely(ws, 1000, 'superseded');
        return;
      }
      this.lastActivityAt = Date.now();
      if (this.registerTimer) clearTimeout(this.registerTimer);
      this.registerTimer = setTimeout(() => {
        if (this.tunnelWs === ws && !this.connected) {
          this.logger.warn?.('[vivic-relay] 中继注册确认超时，正在重连');
          try {
            ws.terminate?.();
          } catch {
            closeWsSafely(ws, 1011, 'register_timeout');
          }
        }
      }, this.registerTimeoutMs);
      this.registerTimer.unref?.();

      this._send({
        type: 'register',
        version: PROTOCOL_VERSION,
        tunnelId: this.tunnelId,
        secret: this.secret,
        ...(this.token ? { token: this.token } : {}),
      });
    });

    ws.on('message', (raw, isBinary) => {
      this.lastActivityAt = Date.now();
      if (isBinary || this.tunnelWs !== ws) return;
      let msg;
      try {
        msg = JSON.parse(raw.toString('utf8'));
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'error') {
        lastErrorCode = sanitizeErrorCode(msg.code);
      }
      this._handleMessage(ws, msg);
    });

    const onDisconnect = (code) => {
      if (closed) return;
      closed = true;
      if (this.registerTimer) {
        clearTimeout(this.registerTimer);
        this.registerTimer = null;
      }
      if (this.watchdogTimer) {
        clearInterval(this.watchdogTimer);
        this.watchdogTimer = null;
      }
      if (code === 4003 || code === 4002 || code === 4000) {
        authRejected = true;
        this.logger.error?.(`[vivic-relay] 中继认证或协议被拒（code=${code}）`);
      }
      if (this.tunnelWs === ws) {
        this.tunnelWs = null;
      }
      this._teardownStreams();
      this._abortAllHttpRequests();
      if (this.connected) {
        this.connected = false;
        const rt = relayRuntime();
        rt.connected = false;
        rt.activeEndpoints.clear();
        this.onStatusChange({
          connected: false,
          tunnelId: this.tunnelId,
          publicUrl: this.publicUrl,
          relayEndpoint: this.relayEndpoint,
          lastErrorCode: lastErrorCode || (code ? `disconnected_${code}` : 'disconnected'),
        });
      } else {
        const rt = relayRuntime();
        rt.connected = false;
        rt.activeEndpoints.clear();
      }
      if (!this.stopped) {
        this._scheduleReconnect(authRejected ? AUTH_ERROR_RETRY_MS : undefined);
      }
    };

    ws.on('close', (code) => onDisconnect(code));
    ws.on('error', () => {
      this.logger.warn?.(`[vivic-relay] 中继连接异常（${this.relayEndpoint}）`);
      onDisconnect(1006);
    });
  }

  _handleMessage(ws, msg) {
    switch (msg.type) {
      case 'registered': {
        if (this.registerTimer) {
          clearTimeout(this.registerTimer);
          this.registerTimer = null;
        }
        this.attempt = 0;
        this.connected = true;
        const expectedUrl = buildPublicUrl(this.publicBaseUrl, this.tunnelId);
        if (typeof msg.publicUrl === 'string' && msg.publicUrl && msg.publicUrl !== expectedUrl) {
          this.logger.warn?.('[vivic-relay] 忽略中继服务端返回的不一致 publicUrl，强制沿用本地配置地址');
        }
        this.publicUrl = expectedUrl;
        const rt = relayRuntime();
        rt.connected = true;
        rt.publicUrl = this.publicUrl;
        rt.tunnelId = this.tunnelId;
        this._startWatchdog(ws);
        this.logger.info?.(`[vivic-relay] 公网远程通道已就绪：${this.publicUrl}`);
        this.onStatusChange({
          connected: true,
          tunnelId: this.tunnelId,
          publicUrl: this.publicUrl,
          relayEndpoint: this.relayEndpoint,
        });
        break;
      }
      case 'error': {
        const code = sanitizeErrorCode(msg.code);
        this.logger.warn?.(`[vivic-relay] 中继返回错误码：${code}`);
        break;
      }
      case 'ws_open':
        this._openLocalWs(msg);
        break;
      case 'ws_frame':
        this._forwardWsFrame(msg);
        break;
      case 'ws_close':
        this._closeLocalWs(msg);
        break;
      case 'http_req':
        this._forwardHttpReq(msg);
        break;
      case 'http_abort':
        this._abortHttpReq(msg);
        break;
      default:
        break;
    }
  }

  _openLocalWs(msg) {
    const streamId = msg.streamId;
    if (typeof streamId !== 'string' || !streamId) return;

    const safePath = sanitizeLocalPath(msg.path);
    const { publicHost, publicProto } = parsePublicMeta(this.publicUrl);
    const headers = buildAllowedForwardHeaders(msg.headers, WS_HEADER_ALLOWLIST, {
      clientIp: msg.clientIp,
      publicHost,
      publicProto,
    });
    const localUrl = `${this.localTls ? 'wss' : 'ws'}://${this.localHost}:${this.localPort}${safePath}`;
    const wsOptions = {
      headers,
      handshakeTimeout: 10_000,
      ...(this.localTls ? { rejectUnauthorized: false } : {}),
    };

    let localWs;
    try {
      localWs = Array.isArray(msg.protocols) && msg.protocols.length > 0
        ? new this.WebSocketImpl(localUrl, msg.protocols, wsOptions)
        : new this.WebSocketImpl(localUrl, wsOptions);
    } catch {
      this._send({ type: 'ws_close', streamId, code: 1011, reason: 'local_open_failed' });
      return;
    }

    const entry = { ws: localWs, open: false, queue: [], endpointKey: '' };
    this.localStreams.set(streamId, entry);

    const trackLocalEndpoint = () => {
      const port = localWs._socket?.localPort;
      if (Number.isInteger(port) && port > 0) {
        const key = relayEndpointKey(localWs._socket?.localAddress ?? this.localHost, port);
        if (entry.endpointKey !== key) {
          if (entry.endpointKey) relayRuntime().activeEndpoints.delete(entry.endpointKey);
          entry.endpointKey = key;
          relayRuntime().activeEndpoints.add(key);
        }
      }
    };
    localWs.on('upgrade', trackLocalEndpoint);

    localWs.on('open', () => {
      if (this.localStreams.get(streamId) !== entry) {
        if (entry.endpointKey) relayRuntime().activeEndpoints.delete(entry.endpointKey);
        closeWsSafely(localWs, 1000);
        return;
      }
      trackLocalEndpoint();
      entry.open = true;
      this._send({
        type: 'ws_opened',
        streamId,
        ...(localWs.protocol ? { protocol: localWs.protocol } : {}),
      });
      const queued = entry.queue.splice(0, entry.queue.length);
      for (const item of queued) {
        this._sendToLocalWs(localWs, item);
      }
    });

    localWs.on('message', (data, isBinary) => {
      if (this.localStreams.get(streamId) !== entry) return;
      const buf = Buffer.isBuffer(data)
        ? data
        : Array.isArray(data)
          ? Buffer.concat(data)
          : Buffer.from(data);
      this._send({
        type: 'ws_frame',
        streamId,
        binary: isBinary,
        data: isBinary ? buf.toString('base64') : buf.toString('utf8'),
      });
    });

    const onEnd = (code, reasonBuf) => {
      if (entry.endpointKey) {
        relayRuntime().activeEndpoints.delete(entry.endpointKey);
        entry.endpointKey = '';
      }
      if (this.localStreams.get(streamId) !== entry) return;
      this.localStreams.delete(streamId);
      const forwardedCode = code === 1006 ? 1011 : sanitizeCloseCode(code) ?? 1011;
      this._send({
        type: 'ws_close',
        streamId,
        code: forwardedCode,
        reason: reasonBuf ? truncateUtf8Bytes(reasonBuf.toString('utf8'), 123) : '',
      });
    };

    localWs.on('close', (code, reasonBuf) => onEnd(code, reasonBuf));
    localWs.on('error', () => onEnd(1011, Buffer.from('local_gateway_error')));
  }

  _sendToLocalWs(localWs, frame) {
    if (localWs.readyState !== localWs.OPEN) return;
    if (localWs.bufferedAmount > MAX_SOCKET_BACKPRESSURE_BYTES) {
      closeWsSafely(localWs, 1008, 'local_backpressure');
      return;
    }
    try {
      if (frame.binary) {
        localWs.send(Buffer.from(frame.data, 'base64'), { binary: true });
      } else {
        localWs.send(frame.data, { binary: false });
      }
    } catch {
      closeWsSafely(localWs, 1011, 'local_send_failed');
    }
  }

  _forwardWsFrame(msg) {
    const entry = this.localStreams.get(msg.streamId);
    if (!entry || typeof msg.data !== 'string') return;
    const frame = { binary: Boolean(msg.binary), data: msg.data };
    if (!entry.open) {
      if (entry.queue.length < 64) entry.queue.push(frame);
      return;
    }
    this._sendToLocalWs(entry.ws, frame);
  }

  _closeLocalWs(msg) {
    const entry = this.localStreams.get(msg.streamId);
    if (!entry) return;
    if (entry.endpointKey) {
      relayRuntime().activeEndpoints.delete(entry.endpointKey);
      entry.endpointKey = '';
    }
    this.localStreams.delete(msg.streamId);
    closeWsSafely(entry.ws, msg.code ?? 1000, msg.reason || '');
  }

  _abortHttpReq(msg) {
    const req = this.activeHttpReqs.get(msg.reqId);
    if (!req) return;
    this.activeHttpReqs.delete(msg.reqId);
    try {
      req.destroy();
    } catch {
      // ignore
    }
  }

  _forwardHttpReq(msg) {
    const reqId = msg.reqId;
    if (typeof reqId !== 'string' || !reqId) return;

    const safePath = sanitizeLocalPath(msg.path);
    if (!isAllowedHttpPath(safePath)) {
      this._send({
        type: 'http_res',
        reqId,
        status: 404,
        headers: { 'content-type': 'application/json; charset=utf-8' },
        bodyBase64: Buffer.from(JSON.stringify({ error: 'http_route_not_exposed' })).toString('base64'),
      });
      return;
    }

    const method = sanitizeMethod(msg.method);
    const { publicHost, publicProto } = parsePublicMeta(this.publicUrl);
    const bodyBuf = typeof msg.bodyBase64 === 'string' && msg.bodyBase64.length > 0
      ? Buffer.from(msg.bodyBase64, 'base64')
      : Buffer.alloc(0);

    const headers = buildAllowedForwardHeaders(msg.headers, HTTP_HEADER_ALLOWLIST, {
      clientIp: msg.clientIp,
      publicHost,
      publicProto,
    });
    if (bodyBuf.length > 0 || ['POST', 'PUT', 'PATCH'].includes(method)) {
      headers['content-length'] = String(bodyBuf.length);
    }

    const transport = this.localTls ? https : http;
    let settled = false;
    const replyOnce = (status, resHeaders, resBodyBuf) => {
      if (settled) return;
      settled = true;
      this.activeHttpReqs.delete(reqId);
      this._send({
        type: 'http_res',
        reqId,
        status,
        headers: resHeaders,
        bodyBase64: resBodyBuf.toString('base64'),
      });
    };

    const req = transport.request(
      {
        hostname: this.localHost,
        port: this.localPort,
        path: safePath,
        method,
        headers,
        timeout: this.localHttpTimeoutMs,
        ...(this.localTls ? { rejectUnauthorized: false } : {}),
      },
      (res) => {
        const chunks = [];
        let total = 0;
        let overflow = false;
        res.on('data', (chunk) => {
          if (overflow) return;
          total += chunk.length;
          if (total > MAX_HTTP_RESPONSE_BYTES) {
            overflow = true;
            res.destroy();
            replyOnce(
              502,
              { 'content-type': 'application/json; charset=utf-8' },
              Buffer.from(JSON.stringify({ error: 'response_too_large' })),
            );
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          if (overflow) return;
          const resBody = chunks.length > 0 ? Buffer.concat(chunks, total) : Buffer.alloc(0);
          replyOnce(res.statusCode || 502, res.headers || {}, resBody);
        });
        res.on('error', () => {
          replyOnce(
            502,
            { 'content-type': 'application/json; charset=utf-8' },
            Buffer.from(JSON.stringify({ error: 'local_response_error' })),
          );
        });
      },
    );

    this.activeHttpReqs.set(reqId, req);

    req.on('timeout', () => {
      req.destroy(new Error('local_http_timeout'));
      replyOnce(
        504,
        { 'content-type': 'application/json; charset=utf-8' },
        Buffer.from(JSON.stringify({ error: 'local_gateway_timeout' })),
      );
    });

    req.on('error', () => {
      replyOnce(
        502,
        { 'content-type': 'application/json; charset=utf-8' },
        Buffer.from(JSON.stringify({ error: 'local_gateway_unreachable' })),
      );
    });

    if (bodyBuf.length > 0) req.write(bodyBuf);
    req.end();
  }
}
