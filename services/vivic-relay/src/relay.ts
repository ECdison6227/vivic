import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import {
  MAX_HTTP_BODY_BYTES,
  MAX_HTTP_RESPONSE_BYTES,
  MAX_PREAUTH_MESSAGE_BYTES,
  MAX_SOCKET_BACKPRESSURE_BYTES,
  MAX_TUNNEL_MESSAGE_BYTES,
  MAX_WS_FRAME_BYTES,
  PROTOCOL_VERSION,
  hasUnsafePath,
  isAllowedHttpPath,
  isBlockedResponseContentType,
  isLoopbackIp,
  isValidSecret,
  isValidTunnelId,
  sanitizeCloseCode,
  sanitizeCloseReason,
  sanitizeHttpRequestHeaders,
  sanitizeHttpResponseHeaders,
  sanitizePublicClientIp,
  sanitizeWsRequestHeaders,
  type HttpResMessage,
  type RegisterMessage,
  type TunnelInboundMessage,
  type TunnelOutboundMessage,
  type WsCloseMessage,
  type WsFrameMessage,
  type WsOpenedMessage,
} from './protocol.ts';
import { TunnelStore } from './store.ts';

export interface RelayServerOptions {
  host?: string;
  port?: number;
  publicOrigin: string;
  publicPrefix?: string;
  dataDir?: string;
  registerToken?: string;
  trustProxy?: boolean;
  heartbeatMs?: number;
  registerTimeoutMs?: number;
  wsOpenTimeoutMs?: number;
  httpTimeoutMs?: number;
  httpBodyTimeoutMs?: number;
  staleTtlMs?: number;
  maxActiveTunnels?: number;
  maxUnauthenticatedTunnels?: number;
  maxStreamsPerTunnel?: number;
  maxHttpInflightPerTunnel?: number;
  maxGlobalHttpBodyBytes?: number;
  maxPendingFrames?: number;
  maxPendingBytes?: number;
  maxRegistrationsPerIpPerHour?: number;
  now?: () => number;
  logger?: Pick<Console, 'info' | 'warn' | 'error'>;
}

interface BufferedFrame {
  binary: boolean;
  data: string;
  bytes: number;
}

interface ExternalStream {
  streamId: string;
  ws: WebSocket;
  opened: boolean;
  openTimer: NodeJS.Timeout;
  pendingFrames: BufferedFrame[];
  pendingBytes: number;
}

interface PendingHttpRequest {
  reqId: string;
  res: ServerResponse;
  timer: NodeJS.Timeout;
  settled: boolean;
  forwarded: boolean;
  bodyBytes: number;
}

interface ActiveTunnel {
  tunnelId: string;
  ws: WebSocket;
  alive: boolean;
  streams: Map<string, ExternalStream>;
  httpRequests: Map<string, PendingHttpRequest>;
}

function normalizePrefix(prefix: string | undefined): string {
  const raw = (prefix ?? '/r').trim();
  if (!raw || raw === '/') return '';
  const withLead = raw.startsWith('/') ? raw : `/${raw}`;
  return withLead.replace(/\/+$/, '');
}

function resolveClientIp(req: IncomingMessage, trustProxy: boolean): string {
  const remote = req.socket.remoteAddress ?? '';
  if (trustProxy && isLoopbackIp(remote)) {
    const realIp = req.headers['x-real-ip'];
    if (typeof realIp === 'string' && realIp.trim()) {
      return sanitizePublicClientIp(realIp);
    }
    const xff = req.headers['x-forwarded-for'];
    const first = Array.isArray(xff) ? xff[0] : xff;
    if (typeof first === 'string' && first.trim()) {
      const candidate = first.split(',')[0]?.trim();
      if (candidate) return sanitizePublicClientIp(candidate);
    }
  }
  return sanitizePublicClientIp(remote);
}

function safeTokenEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function parseRoute(
  rawUrl: string | undefined,
  publicPrefix: string,
): { kind: 'healthz' } | { kind: 'tunnel' } | { kind: 'forward'; tunnelId: string; targetPath: string } | { kind: 'not_found' } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl ?? '/', 'http://relay.local');
  } catch {
    return { kind: 'not_found' };
  }

  let pathname = parsed.pathname;
  if (publicPrefix && (pathname === publicPrefix || pathname.startsWith(`${publicPrefix}/`))) {
    pathname = pathname.slice(publicPrefix.length) || '/';
  }

  if (pathname === '/healthz') {
    return { kind: 'healthz' };
  }
  if (pathname === '/_tunnel' || pathname === '/_tunnel/') {
    return { kind: 'tunnel' };
  }

  const trimmed = pathname.replace(/^\/+/, '');
  if (!trimmed) return { kind: 'not_found' };
  const slashIdx = trimmed.indexOf('/');
  const tunnelId = slashIdx === -1 ? trimmed : trimmed.slice(0, slashIdx);
  if (!isValidTunnelId(tunnelId)) return { kind: 'not_found' };
  const restPath = slashIdx === -1 ? '/' : trimmed.slice(slashIdx);
  const targetPath = `${restPath}${parsed.search}`;
  return { kind: 'forward', tunnelId, targetPath };
}

function rejectUpgrade(socket: Duplex, statusCode: number, reasonText: string): void {
  try {
    socket.write(
      `HTTP/1.1 ${statusCode} ${reasonText}\r\n` +
        'Content-Type: text/plain; charset=utf-8\r\n' +
        'Connection: close\r\n' +
        `Content-Length: ${Buffer.byteLength(reasonText)}\r\n\r\n` +
        reasonText,
    );
  } catch {
    // ignore broken pipe
  } finally {
    socket.destroy();
  }
}

function sendJson(ws: WebSocket, payload: TunnelOutboundMessage): boolean {
  if (ws.readyState !== WebSocket.OPEN) return false;
  if (ws.bufferedAmount > MAX_SOCKET_BACKPRESSURE_BYTES) {
    closeWsSafely(ws, 1008, 'backpressure_exceeded');
    return false;
  }
  try {
    ws.send(JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

function writeJsonResponse(res: ServerResponse, status: number, body: Record<string, unknown>): void {
  if (res.headersSent || res.writableEnded) return;
  const text = JSON.stringify(body);
  try {
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Content-Length': String(Buffer.byteLength(text)),
    });
    res.end(text);
  } catch {
    try {
      res.destroy();
    } catch {
      // ignore
    }
  }
}

function closeWsSafely(ws: WebSocket, code?: number, reason?: string): void {
  if (ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) return;
  const safeCode = sanitizeCloseCode(code);
  const safeReason = sanitizeCloseReason(reason);
  try {
    if (safeCode !== undefined) {
      ws.close(safeCode, safeReason);
    } else {
      ws.close();
    }
  } catch {
    try {
      ws.terminate();
    } catch {
      // ignore
    }
  }
}

export interface RunningRelayServer {
  server: Server;
  store: TunnelStore;
  port: number;
  stats: () => { activeTunnels: number; registeredTunnels: number };
  close: () => Promise<void>;
}

export async function createRelayServer(options: RelayServerOptions): Promise<RunningRelayServer> {
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 18798;
  const publicOrigin = options.publicOrigin.replace(/\/+$/, '');
  const publicPrefix = normalizePrefix(options.publicPrefix);
  const trustProxy = options.trustProxy ?? true;
  const heartbeatMs = options.heartbeatMs ?? 20_000;
  const registerTimeoutMs = options.registerTimeoutMs ?? 10_000;
  const wsOpenTimeoutMs = options.wsOpenTimeoutMs ?? 15_000;
  const httpTimeoutMs = options.httpTimeoutMs ?? 30_000;
  const httpBodyTimeoutMs = options.httpBodyTimeoutMs ?? 15_000;
  const maxActiveTunnels = options.maxActiveTunnels ?? 2000;
  const maxUnauthenticatedTunnels = options.maxUnauthenticatedTunnels ?? 64;
  const maxStreamsPerTunnel = options.maxStreamsPerTunnel ?? 32;
  const maxHttpInflightPerTunnel = options.maxHttpInflightPerTunnel ?? 32;
  const maxGlobalHttpBodyBytes = options.maxGlobalHttpBodyBytes ?? 64 * 1024 * 1024;
  const maxPendingFrames = options.maxPendingFrames ?? 64;
  const maxPendingBytes = options.maxPendingBytes ?? 4 * 1024 * 1024;
  const registerToken = options.registerToken?.trim() || '';
  const logger = options.logger ?? console;
  const startedAt = Date.now();

  // Verify storage directory is writable before binding or reporting healthy.
  const store = new TunnelStore({
    dataDir: options.dataDir,
    staleTtlMs: options.staleTtlMs,
    maxRegistrationsPerIpPerHour: options.maxRegistrationsPerIpPerHour,
    now: options.now,
  });

  const activeTunnels = new Map<string, ActiveTunnel>();
  let unauthenticatedTunnels = 0;
  let globalHttpBodyBytes = 0;

  const tunnelWss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_TUNNEL_MESSAGE_BYTES,
  });
  const externalWss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_WS_FRAME_BYTES,
  });

  function releasePendingHttp(tunnel: ActiveTunnel, pending: PendingHttpRequest): void {
    if (pending.bodyBytes > 0) {
      globalHttpBodyBytes = Math.max(0, globalHttpBodyBytes - pending.bodyBytes);
      pending.bodyBytes = 0;
    }
    clearTimeout(pending.timer);
    tunnel.httpRequests.delete(pending.reqId);
  }

  function teardownTunnel(tunnel: ActiveTunnel, closeExternalCode = 1012, reason = 'tunnel_closed'): void {
    if (activeTunnels.get(tunnel.tunnelId) === tunnel) {
      activeTunnels.delete(tunnel.tunnelId);
      try {
        store.touchActive([tunnel.tunnelId], 0);
      } catch {
        // non-fatal on teardown
      }
    }
    for (const stream of tunnel.streams.values()) {
      clearTimeout(stream.openTimer);
      closeWsSafely(stream.ws, closeExternalCode, reason);
    }
    tunnel.streams.clear();

    for (const pending of [...tunnel.httpRequests.values()]) {
      if (pending.settled) continue;
      pending.settled = true;
      releasePendingHttp(tunnel, pending);
      writeJsonResponse(pending.res, 502, {
        error: 'tunnel_disconnected',
        message: '目标 Vivic 网关连接已断开',
      });
    }
    tunnel.httpRequests.clear();
  }

  function handleTunnelMessage(tunnel: ActiveTunnel, msg: TunnelInboundMessage): void {
    switch (msg.type) {
      case 'ws_opened': {
        const m = msg as WsOpenedMessage;
        if (typeof m.streamId !== 'string') return;
        const stream = tunnel.streams.get(m.streamId);
        if (!stream || stream.opened) return;
        clearTimeout(stream.openTimer);
        stream.opened = true;
        const queued = stream.pendingFrames.splice(0, stream.pendingFrames.length);
        stream.pendingBytes = 0;
        for (const frame of queued) {
          if (
            !sendJson(tunnel.ws, {
              type: 'ws_frame',
              streamId: stream.streamId,
              binary: frame.binary,
              data: frame.data,
            })
          ) {
            break;
          }
        }
        break;
      }
      case 'ws_frame': {
        const m = msg as WsFrameMessage;
        if (typeof m.streamId !== 'string' || typeof m.data !== 'string') return;
        const stream = tunnel.streams.get(m.streamId);
        if (!stream || stream.ws.readyState !== WebSocket.OPEN) return;
        if (stream.ws.bufferedAmount > MAX_SOCKET_BACKPRESSURE_BYTES) {
          tunnel.streams.delete(m.streamId);
          clearTimeout(stream.openTimer);
          sendJson(tunnel.ws, { type: 'ws_close', streamId: m.streamId, code: 1008, reason: 'slow_consumer' });
          closeWsSafely(stream.ws, 1008, 'slow_consumer');
          return;
        }
        try {
          if (m.binary) {
            const buf = Buffer.from(m.data, 'base64');
            if (buf.length > MAX_WS_FRAME_BYTES) {
              closeWsSafely(stream.ws, 1009, 'frame_too_large');
              return;
            }
            stream.ws.send(buf, { binary: true });
          } else {
            if (Buffer.byteLength(m.data, 'utf8') > MAX_WS_FRAME_BYTES) {
              closeWsSafely(stream.ws, 1009, 'frame_too_large');
              return;
            }
            stream.ws.send(m.data, { binary: false });
          }
        } catch {
          closeWsSafely(stream.ws, 1011, 'relay_send_failed');
        }
        break;
      }
      case 'ws_close': {
        const m = msg as WsCloseMessage;
        if (typeof m.streamId !== 'string') return;
        const stream = tunnel.streams.get(m.streamId);
        if (!stream) return;
        tunnel.streams.delete(m.streamId);
        clearTimeout(stream.openTimer);
        closeWsSafely(stream.ws, m.code ?? 1000, m.reason);
        break;
      }
      case 'http_res': {
        const m = msg as HttpResMessage;
        if (typeof m.reqId !== 'string') return;
        const pending = tunnel.httpRequests.get(m.reqId);
        if (!pending || pending.settled) return;
        pending.settled = true;
        releasePendingHttp(tunnel, pending);
        if (pending.res.headersSent || pending.res.writableEnded) return;

        const status =
          typeof m.status === 'number' && Number.isInteger(m.status) && m.status >= 100 && m.status <= 599
            ? m.status
            : 502;
        const rawHeaders = m.headers && typeof m.headers === 'object' ? m.headers : {};
        const safeResHeaders = sanitizeHttpResponseHeaders(rawHeaders);

        // Block active web content types on the shared relay origin to prevent cross-tenant XSS.
        if (isBlockedResponseContentType(safeResHeaders['content-type'])) {
          writeJsonResponse(pending.res, 415, {
            error: 'unsupported_media_type',
            message: '远程中继入口仅用于移动 API 与媒体数据，不代理网页文档',
          });
          return;
        }

        const bodyBuf =
          typeof m.bodyBase64 === 'string' && m.bodyBase64.length > 0
            ? Buffer.from(m.bodyBase64, 'base64')
            : Buffer.alloc(0);
        if (bodyBuf.length > MAX_HTTP_RESPONSE_BYTES) {
          writeJsonResponse(pending.res, 502, {
            error: 'response_too_large',
            message: '目标网关响应体过大',
          });
          return;
        }

        safeResHeaders['content-length'] = String(bodyBuf.length);
        safeResHeaders['x-content-type-options'] = 'nosniff';
        safeResHeaders['content-security-policy'] = "default-src 'none'; sandbox";
        safeResHeaders['cross-origin-resource-policy'] = 'same-origin';

        try {
          pending.res.writeHead(status, safeResHeaders);
          pending.res.end(bodyBuf);
        } catch {
          writeJsonResponse(pending.res, 502, {
            error: 'invalid_upstream_response',
            message: '目标网关返回了无效响应头',
          });
        }
        break;
      }
      default:
        break;
    }
  }

  function attachTunnelSocket(ws: WebSocket, req: IncomingMessage): void {
    const clientIp = resolveClientIp(req, trustProxy);
    let registeredTunnel: ActiveTunnel | undefined;
    let countedUnauth = true;
    unauthenticatedTunnels += 1;

    const releaseUnauth = () => {
      if (countedUnauth) {
        countedUnauth = false;
        unauthenticatedTunnels = Math.max(0, unauthenticatedTunnels - 1);
      }
    };

    const regTimer = setTimeout(() => {
      if (!registeredTunnel) {
        sendJson(ws, { type: 'error', code: 'register_timeout', message: '注册超时' });
        closeWsSafely(ws, 4008, 'register_timeout');
      }
    }, registerTimeoutMs);
    regTimer.unref?.();

    ws.on('pong', () => {
      if (registeredTunnel) registeredTunnel.alive = true;
    });

    ws.on('message', (raw, isBinary) => {
      if (isBinary) {
        closeWsSafely(ws, 1003, 'text_json_expected');
        return;
      }

      const rawBuf = Buffer.isBuffer(raw)
        ? raw
        : Array.isArray(raw)
          ? Buffer.concat(raw)
          : Buffer.from(raw as ArrayBuffer);

      if (!registeredTunnel && rawBuf.length > MAX_PREAUTH_MESSAGE_BYTES) {
        sendJson(ws, { type: 'error', code: 'register_too_large', message: '注册报文过大' });
        closeWsSafely(ws, 1009, 'register_too_large');
        return;
      }

      let msg: TunnelInboundMessage;
      try {
        msg = JSON.parse(rawBuf.toString('utf8')) as TunnelInboundMessage;
      } catch {
        closeWsSafely(ws, 1007, 'invalid_json');
        return;
      }
      if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') {
        closeWsSafely(ws, 1007, 'invalid_message');
        return;
      }

      if (!registeredTunnel) {
        if (msg.type !== 'register') {
          sendJson(ws, { type: 'error', code: 'register_required', message: '请先注册通道' });
          closeWsSafely(ws, 4001, 'register_required');
          return;
        }
        clearTimeout(regTimer);
        releaseUnauth();

        const reg = msg as RegisterMessage;
        if (reg.version !== PROTOCOL_VERSION) {
          sendJson(ws, { type: 'error', code: 'unsupported_version', message: '不支持的中继协议版本' });
          closeWsSafely(ws, 4002, 'unsupported_version');
          return;
        }
        if (registerToken && (typeof reg.token !== 'string' || !safeTokenEqual(reg.token, registerToken))) {
          sendJson(ws, { type: 'error', code: 'invalid_token', message: '中继注册令牌无效' });
          closeWsSafely(ws, 4003, 'invalid_token');
          return;
        }
        if (!isValidTunnelId(reg.tunnelId) || !isValidSecret(reg.secret)) {
          sendJson(ws, { type: 'error', code: 'invalid_credentials', message: '通道标识或密钥格式无效' });
          closeWsSafely(ws, 4000, 'invalid_credentials');
          return;
        }
        if (!activeTunnels.has(reg.tunnelId) && activeTunnels.size >= maxActiveTunnels) {
          sendJson(ws, { type: 'error', code: 'relay_busy', message: '中继并发通道已满，请稍后重试' });
          closeWsSafely(ws, 4029, 'relay_busy');
          return;
        }

        let auth: ReturnType<TunnelStore['authenticateOrRegister']>;
        try {
          auth = store.authenticateOrRegister(reg.tunnelId, reg.secret, clientIp, activeTunnels);
        } catch (err) {
          logger.error(`[vivic-relay] storage error during registration: ${(err as Error)?.message || err}`);
          sendJson(ws, { type: 'error', code: 'storage_error', message: '中继存储暂时不可用，请稍后重试' });
          closeWsSafely(ws, 4011, 'storage_error');
          return;
        }

        if (!auth.ok) {
          const codeMap = {
            auth_failed: 4003,
            rate_limited: 4029,
            capacity_full: 4029,
          } as const;
          sendJson(ws, { type: 'error', code: auth.code, message: `通道认证失败（${auth.code}）` });
          closeWsSafely(ws, codeMap[auth.code], auth.code);
          return;
        }

        const previous = activeTunnels.get(reg.tunnelId);
        if (previous) {
          teardownTunnel(previous, 1012, 'tunnel_replaced');
          closeWsSafely(previous.ws, 4009, 'replaced');
        }

        const tunnel: ActiveTunnel = {
          tunnelId: reg.tunnelId,
          ws,
          alive: true,
          streams: new Map(),
          httpRequests: new Map(),
        };
        registeredTunnel = tunnel;
        activeTunnels.set(reg.tunnelId, tunnel);

        const publicUrl = `${publicOrigin}${publicPrefix}/${reg.tunnelId}`;
        sendJson(ws, { type: 'registered', tunnelId: reg.tunnelId, publicUrl });
        logger.info(`[vivic-relay] tunnel online id=${reg.tunnelId.slice(0, 6)}... active=${activeTunnels.size}`);
        return;
      }

      handleTunnelMessage(registeredTunnel, msg);
    });

    const cleanup = () => {
      clearTimeout(regTimer);
      releaseUnauth();
      if (registeredTunnel) {
        teardownTunnel(registeredTunnel);
        logger.info(
          `[vivic-relay] tunnel offline id=${registeredTunnel.tunnelId.slice(0, 6)}... active=${activeTunnels.size}`,
        );
        registeredTunnel = undefined;
      }
    };

    ws.on('close', cleanup);
    ws.on('error', cleanup);
  }

  function attachExternalSocket(
    ws: WebSocket,
    req: IncomingMessage,
    tunnel: ActiveTunnel,
    targetPath: string,
  ): void {
    const streamId = randomBytes(12).toString('hex');
    const clientIp = resolveClientIp(req, trustProxy);
    const protocolsHeader = req.headers['sec-websocket-protocol'];
    const protocols =
      typeof protocolsHeader === 'string'
        ? protocolsHeader
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : undefined;

    const openTimer = setTimeout(() => {
      const s = tunnel.streams.get(streamId);
      if (!s || s.opened) return;
      tunnel.streams.delete(streamId);
      sendJson(tunnel.ws, { type: 'ws_close', streamId, code: 1011, reason: 'open_timeout' });
      closeWsSafely(ws, 1011, 'gateway_open_timeout');
    }, wsOpenTimeoutMs);
    openTimer.unref?.();

    const stream: ExternalStream = {
      streamId,
      ws,
      opened: false,
      openTimer,
      pendingFrames: [],
      pendingBytes: 0,
    };
    tunnel.streams.set(streamId, stream);

    const sent = sendJson(tunnel.ws, {
      type: 'ws_open',
      streamId,
      path: targetPath,
      clientIp,
      headers: sanitizeWsRequestHeaders(req.headers),
      ...(protocols?.length ? { protocols } : {}),
    });
    if (!sent) {
      tunnel.streams.delete(streamId);
      clearTimeout(openTimer);
      closeWsSafely(ws, 1013, 'tunnel_unavailable');
      return;
    }

    ws.on('message', (data, isBinary) => {
      if (!tunnel.streams.has(streamId)) return;
      const buf = Buffer.isBuffer(data)
        ? data
        : Array.isArray(data)
          ? Buffer.concat(data)
          : Buffer.from(data as ArrayBuffer);
      if (buf.length > MAX_WS_FRAME_BYTES) {
        closeWsSafely(ws, 1009, 'frame_too_large');
        return;
      }
      const encoded = isBinary ? buf.toString('base64') : buf.toString('utf8');
      if (!stream.opened) {
        if (
          stream.pendingFrames.length >= maxPendingFrames ||
          stream.pendingBytes + buf.length > maxPendingBytes
        ) {
          tunnel.streams.delete(streamId);
          clearTimeout(openTimer);
          sendJson(tunnel.ws, { type: 'ws_close', streamId, code: 1008, reason: 'early_buffer_overflow' });
          closeWsSafely(ws, 1008, 'early_buffer_overflow');
          return;
        }
        stream.pendingFrames.push({ binary: isBinary, data: encoded, bytes: buf.length });
        stream.pendingBytes += buf.length;
        return;
      }
      sendJson(tunnel.ws, {
        type: 'ws_frame',
        streamId,
        binary: isBinary,
        data: encoded,
      });
    });

    const onEnd = (code?: number, reasonBuf?: Buffer) => {
      if (!tunnel.streams.delete(streamId)) return;
      clearTimeout(openTimer);
      const forwardedCode = code === 1006 ? 1011 : sanitizeCloseCode(code) ?? 1011;
      sendJson(tunnel.ws, {
        type: 'ws_close',
        streamId,
        code: forwardedCode,
        reason: reasonBuf ? sanitizeCloseReason(reasonBuf.toString('utf8')) : '',
      });
    };

    ws.on('close', (code, reasonBuf) => onEnd(code, reasonBuf));
    ws.on('error', () => onEnd(1011));
  }

  function handleHttpForward(
    req: IncomingMessage,
    res: ServerResponse,
    tunnelId: string,
    targetPath: string,
  ): void {
    if (!isAllowedHttpPath(targetPath)) {
      writeJsonResponse(res, 404, {
        error: 'http_route_not_exposed',
        message: '该路径未通过公网中继开放，请使用手机客户端或 WebSocket 连接',
      });
      return;
    }

    const tunnel = activeTunnels.get(tunnelId);
    if (!tunnel || tunnel.ws.readyState !== WebSocket.OPEN) {
      writeJsonResponse(res, 502, {
        error: 'tunnel_offline',
        message: '目标 Vivic 网关当前离线',
      });
      return;
    }
    if (tunnel.httpRequests.size >= maxHttpInflightPerTunnel) {
      writeJsonResponse(res, 503, {
        error: 'tunnel_busy',
        message: '目标 Vivic 网关请求过多，请稍后再试',
      });
      return;
    }

    // Reserve inflight slot BEFORE reading the request body so concurrent uploads cannot bypass limits.
    const reqId = randomBytes(12).toString('hex');
    const pending: PendingHttpRequest = {
      reqId,
      res,
      settled: false,
      forwarded: false,
      bodyBytes: 0,
      timer: setTimeout(() => {
        if (pending.settled) return;
        pending.settled = true;
        releasePendingHttp(tunnel, pending);
        if (pending.forwarded) {
          sendJson(tunnel.ws, { type: 'http_abort', reqId });
        }
        writeJsonResponse(res, 504, {
          error: 'gateway_timeout',
          message: '等待目标 Vivic 网关响应超时',
        });
      }, httpBodyTimeoutMs + httpTimeoutMs),
    };
    pending.timer.unref?.();
    tunnel.httpRequests.set(reqId, pending);

    const chunks: Buffer[] = [];

    const failRequest = (status: number, error: string, message: string) => {
      if (pending.settled) return;
      pending.settled = true;
      releasePendingHttp(tunnel, pending);
      writeJsonResponse(res, status, { error, message });
    };

    res.on('close', () => {
      if (pending.settled) return;
      pending.settled = true;
      releasePendingHttp(tunnel, pending);
      if (pending.forwarded) {
        sendJson(tunnel.ws, { type: 'http_abort', reqId });
      }
    });

    req.on('data', (chunk: Buffer) => {
      if (pending.settled) return;
      if (pending.bodyBytes + chunk.length > MAX_HTTP_BODY_BYTES) {
        failRequest(413, 'payload_too_large', '请求体超过 16MB 限制');
        req.resume();
        return;
      }
      if (globalHttpBodyBytes + chunk.length > maxGlobalHttpBodyBytes) {
        failRequest(503, 'relay_memory_busy', '中继当前负载较高，请稍后重试');
        req.resume();
        return;
      }
      pending.bodyBytes += chunk.length;
      globalHttpBodyBytes += chunk.length;
      chunks.push(chunk);
    });

    req.on('error', () => {
      if (pending.settled) return;
      pending.settled = true;
      releasePendingHttp(tunnel, pending);
    });

    req.on('end', () => {
      if (pending.settled || res.writableEnded) return;
      if (activeTunnels.get(tunnelId) !== tunnel || tunnel.ws.readyState !== WebSocket.OPEN) {
        failRequest(502, 'tunnel_offline', '目标 Vivic 网关当前离线');
        return;
      }

      const bodyBuf = chunks.length > 0 ? Buffer.concat(chunks, pending.bodyBytes) : Buffer.alloc(0);
      // Free body budget immediately once serialized onto the tunnel wire.
      if (pending.bodyBytes > 0) {
        globalHttpBodyBytes = Math.max(0, globalHttpBodyBytes - pending.bodyBytes);
        pending.bodyBytes = 0;
      }

      clearTimeout(pending.timer);
      pending.timer = setTimeout(() => {
        if (pending.settled) return;
        pending.settled = true;
        releasePendingHttp(tunnel, pending);
        sendJson(tunnel.ws, { type: 'http_abort', reqId });
        writeJsonResponse(res, 504, {
          error: 'gateway_timeout',
          message: '等待目标 Vivic 网关响应超时',
        });
      }, httpTimeoutMs);
      pending.timer.unref?.();

      const clientIp = resolveClientIp(req, trustProxy);
      pending.forwarded = true;
      const ok = sendJson(tunnel.ws, {
        type: 'http_req',
        reqId,
        method: req.method ?? 'GET',
        path: targetPath,
        clientIp,
        headers: sanitizeHttpRequestHeaders(req.headers),
        bodyBase64: bodyBuf.toString('base64'),
      });
      if (!ok) {
        failRequest(502, 'tunnel_offline', '目标 Vivic 网关当前离线');
      }
    });
  }

  const server = createServer((req, res) => {
    // Reject traversal before WHATWG URL parsing can normalize it onto an allowed route.
    if (hasUnsafePath((req.url ?? '/').split('?', 1)[0])) {
      writeJsonResponse(res, 404, { error: 'not_found' });
      return;
    }
    const route = parseRoute(req.url, publicPrefix);
    if (route.kind === 'healthz') {
      writeJsonResponse(res, 200, {
        ok: true,
        activeTunnels: activeTunnels.size,
        registeredTunnels: store.size,
        uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
      });
      return;
    }
    if (route.kind === 'forward') {
      handleHttpForward(req, res, route.tunnelId, route.targetPath);
      return;
    }
    writeJsonResponse(res, 404, { error: 'not_found' });
  });

  server.on('upgrade', (req, socket, head) => {
    const route = parseRoute(req.url, publicPrefix);
    if (route.kind === 'tunnel') {
      if (unauthenticatedTunnels >= maxUnauthenticatedTunnels) {
        rejectUpgrade(socket, 429, 'Too Many Requests');
        return;
      }
      tunnelWss.handleUpgrade(req, socket, head, (ws) => {
        attachTunnelSocket(ws, req);
      });
      return;
    }
    if (route.kind === 'forward') {
      const tunnel = activeTunnels.get(route.tunnelId);
      if (!tunnel || tunnel.ws.readyState !== WebSocket.OPEN) {
        rejectUpgrade(socket, 502, 'Bad Gateway');
        return;
      }
      if (tunnel.streams.size >= maxStreamsPerTunnel) {
        rejectUpgrade(socket, 503, 'Service Unavailable');
        return;
      }
      externalWss.handleUpgrade(req, socket, head, (ws) => {
        attachExternalSocket(ws, req, tunnel, route.targetPath);
      });
      return;
    }
    rejectUpgrade(socket, 404, 'Not Found');
  });

  const heartbeat = setInterval(() => {
    for (const tunnel of activeTunnels.values()) {
      if (!tunnel.alive) {
        teardownTunnel(tunnel, 1012, 'heartbeat_timeout');
        try {
          tunnel.ws.terminate();
        } catch {
          // ignore
        }
        continue;
      }
      tunnel.alive = false;
      try {
        tunnel.ws.ping();
      } catch {
        teardownTunnel(tunnel, 1012, 'ping_failed');
      }
    }
    if (activeTunnels.size > 0) {
      try {
        store.touchActive(activeTunnels.keys());
      } catch (err) {
        logger.warn(`[vivic-relay] failed to refresh active tunnel timestamps: ${(err as Error)?.message || err}`);
      }
    }
  }, heartbeatMs);
  heartbeat.unref?.();

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;

  return {
    server,
    store,
    port: actualPort,
    stats: () => ({
      activeTunnels: activeTunnels.size,
      registeredTunnels: store.size,
    }),
    close: async () => {
      clearInterval(heartbeat);
      for (const tunnel of [...activeTunnels.values()]) {
        teardownTunnel(tunnel, 1012, 'server_shutdown');
        closeWsSafely(tunnel.ws, 1012, 'server_shutdown');
      }
      tunnelWss.close();
      externalWss.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
