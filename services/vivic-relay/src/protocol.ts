import { isIP } from 'node:net';

export const PROTOCOL_VERSION = 1;
export const MAX_PREAUTH_MESSAGE_BYTES = 8 * 1024;
export const MAX_WS_FRAME_BYTES = 16 * 1024 * 1024;
export const MAX_HTTP_BODY_BYTES = 16 * 1024 * 1024;
export const MAX_HTTP_RESPONSE_BYTES = 32 * 1024 * 1024;
export const MAX_TUNNEL_MESSAGE_BYTES = 48 * 1024 * 1024;
export const MAX_SOCKET_BACKPRESSURE_BYTES = 16 * 1024 * 1024;

// Non-loopback RFC 5737 fallback when proxy client IP is missing or loopback,
// so downstream OpenClaw never mistakes a relayed request for local loopback.
export const FALLBACK_PUBLIC_CLIENT_IP = '192.0.2.1';

const TUNNEL_ID_RE = /^[a-z0-9]{12,32}$/;
const SECRET_RE = /^[A-Za-z0-9_-]{32,128}$/;

export function isValidTunnelId(value: unknown): value is string {
  return typeof value === 'string' && TUNNEL_ID_RE.test(value);
}

export function isValidSecret(value: unknown): value is string {
  return typeof value === 'string' && SECRET_RE.test(value);
}

export function isLoopbackIp(ip: string | undefined): boolean {
  if (!ip) return false;
  const clean = ip.replace(/^::ffff:/i, '').toLowerCase();
  return clean === '127.0.0.1' || clean === '::1' || clean.startsWith('127.');
}

export function sanitizePublicClientIp(raw: unknown): string {
  if (typeof raw !== 'string') return FALLBACK_PUBLIC_CLIENT_IP;
  const trimmed = raw.trim().replace(/^::ffff:/i, '');
  if (!trimmed || isIP(trimmed) === 0 || isLoopbackIp(trimmed)) {
    return FALLBACK_PUBLIC_CLIENT_IP;
  }
  return trimmed;
}

// Only mobile API & ticketed media endpoints are proxied over HTTP on the shared origin.
// Interactive HTML pages (/web/, /space/, /control-ui/) are never served on the shared relay origin.
const ALLOWED_HTTP_PATH_RE = /^\/(?:api\/(?:chat\/media|artifacts\/download)(?:\/|$)|__openclaw__\/assistant-media(?:\/|$)|healthz?$)/;

// Inspect the original path before URL parsing can collapse dot segments.
// Query values (including ticket URLs) are never part of the route.
export function hasUnsafePath(pathname: string) {
  if (pathname.includes('#')) return true;
  try {
    const decoded = decodeURIComponent(pathname);
    return decoded.split('/').includes('..') || /[\\\x00-\x1f]/.test(decoded) ||
      /%(?:2e|2f|5c|25)/i.test(decoded);
  } catch {
    return true;
  }
}

export function isAllowedHttpPath(targetPath: string): boolean {
  const pathname = targetPath.split('?', 1)[0] || '/';
  return ALLOWED_HTTP_PATH_RE.test(pathname) && !hasUnsafePath(pathname);
}

const BLOCKED_RESPONSE_MIME_PREFIXES = [
  'text/html',
  'application/xhtml+xml',
  'image/svg+xml',
  'text/javascript',
  'application/javascript',
  'application/ecmascript',
  'text/ecmascript',
];

export function isBlockedResponseContentType(value: unknown): boolean {
  const raw = Array.isArray(value) ? value.join(',') : typeof value === 'string' ? value : '';
  const mime = raw.split(';', 1)[0]?.trim().toLowerCase() || '';
  if (!mime) return false;
  return BLOCKED_RESPONSE_MIME_PREFIXES.some((blocked) => mime === blocked);
}

const WS_REQUEST_HEADER_ALLOWLIST = new Set([
  'user-agent',
  'origin',
  'accept-language',
]);

const HTTP_REQUEST_HEADER_ALLOWLIST = new Set([
  'accept',
  'accept-language',
  'content-type',
  'authorization',
  'user-agent',
  'range',
  'if-none-match',
  'if-modified-since',
]);

const HTTP_RESPONSE_HEADER_ALLOWLIST = new Set([
  'content-type',
  'cache-control',
  'etag',
  'last-modified',
  'accept-ranges',
  'content-range',
  'content-disposition',
  'retry-after',
]);

function isSafeHeaderValue(value: string): boolean {
  return !/[\r\n\0]/.test(value) && value.length <= 4096;
}

function filterAllowedHeaders(
  rawHeaders: Record<string, string | string[] | undefined>,
  allowlist: ReadonlySet<string>,
): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(rawHeaders)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (!allowlist.has(lower)) continue;
    if (Array.isArray(value)) {
      const clean = value.map(String).filter(isSafeHeaderValue);
      if (clean.length > 0) out[lower] = clean;
    } else {
      const str = String(value);
      if (isSafeHeaderValue(str)) out[lower] = str;
    }
  }
  return out;
}

export function sanitizeWsRequestHeaders(
  rawHeaders: Record<string, string | string[] | undefined>,
): Record<string, string | string[]> {
  return filterAllowedHeaders(rawHeaders, WS_REQUEST_HEADER_ALLOWLIST);
}

export function sanitizeHttpRequestHeaders(
  rawHeaders: Record<string, string | string[] | undefined>,
): Record<string, string | string[]> {
  return filterAllowedHeaders(rawHeaders, HTTP_REQUEST_HEADER_ALLOWLIST);
}

export function sanitizeHttpResponseHeaders(
  rawHeaders: Record<string, string | string[] | undefined>,
): Record<string, string | string[]> {
  return filterAllowedHeaders(rawHeaders, HTTP_RESPONSE_HEADER_ALLOWLIST);
}

export function sanitizeCloseCode(code: unknown): number | undefined {
  if (typeof code !== 'number' || !Number.isInteger(code)) return undefined;
  if (code === 1000) return 1000;
  if (code >= 3000 && code <= 4999) return code;
  if (code >= 1001 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006) {
    return code;
  }
  return undefined;
}

export function sanitizeCloseReason(reason: unknown): string {
  if (typeof reason !== 'string') return '';
  let result = '';
  let bytes = 0;
  for (const ch of reason) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (bytes + chBytes > 123) break;
    result += ch;
    bytes += chBytes;
  }
  return result;
}

export interface RegisterMessage {
  type: 'register';
  version: number;
  tunnelId: string;
  secret: string;
  token?: string;
}

export interface RegisteredMessage {
  type: 'registered';
  tunnelId: string;
  publicUrl: string;
}

export interface ErrorMessage {
  type: 'error';
  code: string;
  message: string;
}

export interface WsOpenMessage {
  type: 'ws_open';
  streamId: string;
  path: string;
  clientIp: string;
  headers: Record<string, string | string[]>;
  protocols?: string[];
}

export interface WsOpenedMessage {
  type: 'ws_opened';
  streamId: string;
  protocol?: string;
}

export interface WsFrameMessage {
  type: 'ws_frame';
  streamId: string;
  binary: boolean;
  data: string;
}

export interface WsCloseMessage {
  type: 'ws_close';
  streamId: string;
  code?: number;
  reason?: string;
}

export interface HttpReqMessage {
  type: 'http_req';
  reqId: string;
  method: string;
  path: string;
  clientIp: string;
  headers: Record<string, string | string[]>;
  bodyBase64: string;
}

export interface HttpAbortMessage {
  type: 'http_abort';
  reqId: string;
}

export interface HttpResMessage {
  type: 'http_res';
  reqId: string;
  status: number;
  headers: Record<string, string | string[]>;
  bodyBase64: string;
}

export type TunnelInboundMessage =
  | RegisterMessage
  | WsOpenedMessage
  | WsFrameMessage
  | WsCloseMessage
  | HttpResMessage;

export type TunnelOutboundMessage =
  | RegisteredMessage
  | ErrorMessage
  | WsOpenMessage
  | WsFrameMessage
  | WsCloseMessage
  | HttpReqMessage
  | HttpAbortMessage;
