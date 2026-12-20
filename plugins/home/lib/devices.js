import { readFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { forbidden, unavailable } from './protocol.js';

export function privateLan(ip) {
  return isIP(ip) === 4 && /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|169\.254\.)/.test(ip) ||
    isIP(ip) === 6 && /^(?:f[cd][0-9a-f]{2}|fe[89ab][0-9a-f]):/i.test(ip);
}

export function lanEndpoints(config, port, interfaces = networkInterfaces()) {
  const gw = config.gateway;
  const urls = new Set();
  if (gw?.tls?.enabled !== true || !['lan','custom'].includes(gw.bind)) return urls;
  for (const [name, rows] of Object.entries(interfaces)) {
    if (gw.bind === 'lan' && !/^(en\w+|eth\d+|wl\w+)$/.test(name)) continue;
    for (const {internal, address} of rows ?? []) {
      if (internal || !privateLan(address) || gw.bind === 'custom' && gw.customBindHost !== address) continue;
      if (address.includes('%')) continue;
      const host = isIP(address) === 6 ? '[' + address + ']' : address;
      urls.add(new URL('wss://' + host + ':' + port).origin);
    }
  }
  return urls;
}

function hasAdminToken(device) {
  return Array.isArray(device?.tokens) && device.tokens.some(token =>
    token?.role === 'operator' && token.revokedAtMs == null &&
    Array.isArray(token.scopes) && token.scopes.includes('operator.admin'));
}

// device.pair.list exposes the approved role and scopes separately from the
// token summaries. Historical grants or a token alone cannot establish ownership.
function isPairedOwner(device) {
  return (device?.role === 'operator' || Array.isArray(device?.roles) && device.roles.includes('operator')) &&
    Array.isArray(device.scopes) && device.scopes.includes('operator.admin') && hasAdminToken(device);
}

export function tlsFingerprintSha256(value) {
  if (typeof value === 'string' && /^(?:[a-f0-9]{64}|(?:[a-f0-9]{2}:){31}[a-f0-9]{2})$/i.test(value)) {
    return value.replaceAll(':','').toLowerCase();
  }
}

const RELAY_RUNTIME_SYMBOL = Symbol.for('vivic.relay.runtime');
const DEFAULT_RELAY_PUBLIC_BASE = 'wss://vivic.example.com/r';
const TUNNEL_ID_RE = /^[a-z0-9]{12,32}$/;

function isBlockedRelayHost(rawHost) {
  const host = String(rawHost ?? '').replace(/^\[|\]$/g, '').toLowerCase();
  const clean = host.replace(/^::ffff:/i, '');
  if (!clean || clean === 'localhost' || clean === '::1' || clean === '0.0.0.0' || clean === '::') return true;
  if (clean.startsWith('127.') || privateLan(clean)) return true;
  if (/^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(clean)) return true;
  if (/^::ffff:/i.test(host)) return true;
  return false;
}

export function validateRelayPublicUrl(rawUrl, tunnelId, expectedBaseUrl = DEFAULT_RELAY_PUBLIC_BASE) {
  if (typeof rawUrl !== 'string' || typeof tunnelId !== 'string' || !TUNNEL_ID_RE.test(tunnelId)) return undefined;
  let parsed, expected;
  try {
    parsed = new URL(rawUrl.trim());
    expected = new URL(String(expectedBaseUrl || DEFAULT_RELAY_PUBLIC_BASE).trim());
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'wss:' || parsed.username || parsed.password || parsed.search || parsed.hash) return undefined;
  if (isBlockedRelayHost(parsed.hostname)) return undefined;
  if (parsed.host.toLowerCase() !== expected.host.toLowerCase()) return undefined;
  const expectedPrefix = expected.pathname.replace(/\/+$/, '');
  if (!expectedPrefix || parsed.pathname !== `${expectedPrefix}/${tunnelId}`) return undefined;
  return `${parsed.origin}${parsed.pathname}`;
}

export function readConnectedRelayUrl(rootStateDir, expectedBaseUrl = DEFAULT_RELAY_PUBLIC_BASE) {
  const rt = globalThis[RELAY_RUNTIME_SYMBOL];
  if (rt && typeof rt === 'object') {
    if (rt.connected !== true) return undefined;
    return validateRelayPublicUrl(rt.publicUrl, rt.tunnelId, expectedBaseUrl);
  }
  if (typeof rootStateDir !== 'string' || !rootStateDir.trim()) return undefined;
  try {
    const raw = JSON.parse(readFileSync(join(rootStateDir, 'vivic-relay', 'status.json'), 'utf8'));
    if (raw?.connected !== true) return undefined;
    return validateRelayPublicUrl(raw.publicUrl, raw.tunnelId, expectedBaseUrl);
  } catch {
    return undefined;
  }
}

export class TvPairing {
  constructor(rpc, endpoints) {
    this.rpc = rpc;
    this.endpoints = endpoints;
  }
  async create(deviceId, context, check, options = {}) {
    const pairing = await this.rpc('device.pair.list', {});
    if (!Array.isArray(pairing?.paired)) unavailable();
    if (!isPairedOwner(pairing.paired.find(device => device.deviceId === deviceId))) forbidden();
    check();
    const result = await this.rpc('device.pair.setupCode', { bootstrapProfile:'limited', includeQr:false });
    check();
    if (result?.access !== 'limited' || result.accessDowngraded || typeof result.setupCode !== 'string') unavailable();
    const url = new URL(result.gatewayUrl);
    if (url.protocol !== 'wss:' || url.username || url.password || url.hash) unavailable();
    // 2026.11.13 puts the endpoint pin inside the encoded payload, not the RPC envelope.
    const payload = JSON.parse(Buffer.from(result.setupCode,'base64url').toString('utf8'));
    if (payload.url !== result.gatewayUrl || !payload.bootstrapToken) unavailable();
    const pin = tlsFingerprintSha256(payload.tlsFingerprint);
    if (payload.tlsFingerprint != null && !pin) unavailable();
    if (['gateway.bind=lan','gateway.bind=custom','gateway.bind=tailnet'].includes(result.urlSource)) {
      if (!pin || pin !== tlsFingerprintSha256(context?.gatewayTlsFingerprint)) unavailable();
      if (result.urlSource !== 'gateway.bind=tailnet' && !this.endpoints().has(url.origin)) unavailable();
    } else if (!['plugins.entries.device-pair.config.publicUrl','gateway.publicOrigin','gateway.remote.url',
      'gateway.tailscale.mode=serve','gateway.tailscale.mode=funnel'].includes(result.urlSource)) unavailable();
    if (typeof options.relayPublicUrl === 'string' && options.relayPublicUrl.startsWith('wss://')) {
      const relayCode = Buffer.from(JSON.stringify({
        url: options.relayPublicUrl,
        bootstrapToken: payload.bootstrapToken,
      }), 'utf8').toString('base64url');
      return { setupCode: relayCode, url: options.relayPublicUrl };
    }
    return { setupCode:result.setupCode, url:result.gatewayUrl, ...(pin && {tlsFingerprintSha256:pin}) };
  }
}
