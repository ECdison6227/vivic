import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const DEFAULT_RELAY_URL = 'wss://vivic.edsionc.top/r/_tunnel';
export const DEFAULT_PUBLIC_BASE_URL = 'wss://vivic.edsionc.top/r';

const TUNNEL_ID_RE = /^[a-z0-9]{12,32}$/;
const SECRET_RE = /^[A-Za-z0-9_-]{32,128}$/;

export function isValidTunnelId(value) {
  return typeof value === 'string' && TUNNEL_ID_RE.test(value);
}

export function isValidSecret(value) {
  return typeof value === 'string' && SECRET_RE.test(value);
}

export function isLoopbackHostname(hostname) {
  const clean = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (clean === 'localhost' || clean === '::1') return true;
  const octets = clean.split('.');
  return octets.length === 4 && octets[0] === '127' && octets.every((o) => /^\d{1,3}$/.test(o) && Number(o) <= 255);
}

export function hasLoopbackTrustedProxy(proxies) {
  if (!Array.isArray(proxies)) return false;
  return proxies.some((entry) => {
    const v = String(entry ?? '').trim().toLowerCase();
    return v === '127.0.0.1' || v === '127.0.0.1/32' || v === '127.0.0.0/8' || v === '::1' || v === '::1/128';
  });
}

export function checkRelayGatewayCompatibility(config, { requireTrustedProxies = true } = {}) {
  const authMode = String(config?.gateway?.auth?.mode ?? '').trim().toLowerCase();
  if (authMode === 'trusted-proxy') {
    return {
      ok: false,
      reason: 'trusted_proxy_auth',
      message: '当前网关启用了 trusted-proxy 登录代理，为避免绕过原身份代理，默认不启动公网远程中继。',
    };
  }
  if (authMode === 'none' || config?.gateway?.controlUi?.allowInsecureAuth === true) {
    return {
      ok: false,
      reason: 'insecure_auth',
      message: '当前网关处于免认证或不安全认证模式，禁止启动公网远程中继。',
    };
  }
  if (requireTrustedProxies && !hasLoopbackTrustedProxy(config?.gateway?.trustedProxies)) {
    return {
      ok: false,
      reason: 'missing_trusted_proxies',
      message: '未配置 gateway.trustedProxies 包含 127.0.0.1/::1，OpenClaw 会拒绝中继回源。请重新运行 Vivic 安装或在配置中添加 gateway.trustedProxies=["127.0.0.1","::1"]。',
    };
  }
  return { ok: true };
}

export function validateRelayUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    return { ok: false, reason: 'invalid_relay_url' };
  }
  if (parsed.protocol === 'wss:') {
    return { ok: true, url: parsed.toString(), redacted: `${parsed.protocol}//${parsed.host}${parsed.pathname}` };
  }
  if (parsed.protocol === 'ws:' && isLoopbackHostname(parsed.hostname)) {
    return { ok: true, url: parsed.toString(), redacted: `${parsed.protocol}//${parsed.host}${parsed.pathname}` };
  }
  return { ok: false, reason: 'insecure_relay_url' };
}

export function buildPublicUrl(publicBaseUrl, tunnelId) {
  const base = String(publicBaseUrl || DEFAULT_PUBLIC_BASE_URL).trim().replace(/\/+$/, '');
  return `${base}/${tunnelId}`;
}

export function relayStateDir(stateDir) {
  return join(stateDir, 'vivic-relay');
}

export function identityFilePath(stateDir) {
  return join(relayStateDir(stateDir), 'identity.json');
}

export function statusFilePath(stateDir) {
  return join(relayStateDir(stateDir), 'status.json');
}

function atomicWriteJson(filePath, data, mode) {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n', { mode });
  renameSync(tmpPath, filePath);
}

export function loadIdentityIfExists(stateDir) {
  const filePath = identityFilePath(stateDir);
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    if (isValidTunnelId(parsed?.tunnelId) && isValidSecret(parsed?.secret)) {
      return { tunnelId: parsed.tunnelId, secret: parsed.secret };
    }
  } catch {
    // ignore missing or malformed
  }
  return null;
}

export function loadOrCreateIdentity(stateDir, { preferredTunnelId } = {}) {
  const existing = loadIdentityIfExists(stateDir);
  if (existing && (!preferredTunnelId || preferredTunnelId === existing.tunnelId)) {
    return { ...existing, created: false };
  }

  const tunnelId = isValidTunnelId(preferredTunnelId)
    ? preferredTunnelId
    : randomBytes(12).toString('hex');
  const secret = randomBytes(36).toString('base64url');
  atomicWriteJson(
    identityFilePath(stateDir),
    { tunnelId, secret, createdAt: new Date().toISOString() },
    0o600,
  );
  return { tunnelId, secret, created: true };
}

export function writeRelayStatus(stateDir, status) {
  const filePath = statusFilePath(stateDir);
  atomicWriteJson(
    filePath,
    {
      connected: Boolean(status.connected),
      tunnelId: status.tunnelId,
      publicUrl: status.publicUrl,
      relayEndpoint: status.relayEndpoint || '',
      updatedAt: new Date().toISOString(),
      ...(status.lastErrorCode ? { lastErrorCode: String(status.lastErrorCode) } : {}),
    },
    0o644,
  );
}

export function readRelayStatus(stateDir) {
  try {
    const parsed = JSON.parse(readFileSync(statusFilePath(stateDir), 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}
