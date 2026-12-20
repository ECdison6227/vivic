import { publicUrl, resolvePublicUrl } from './link-unfurl.js';
import { HomeError, invalid, unavailable } from './protocol.js';

const presets = [
  { id: 'deepwiki', name: 'DeepWiki', url: 'https://mcp.deepwiki.com/mcp', transport: 'streamable-http' },
  { id: 'context7', name: 'Context7', url: 'https://mcp.context7.com/mcp', transport: 'streamable-http' },
];
const transports = new Set(['streamable-http', 'http', 'sse']);
const validId = id => typeof id === 'string' && /^[a-z0-9][a-z0-9_-]{1,39}$/.test(id) &&
  id !== 'constructor' && id !== 'prototype'; // ignored by the host's merge patch
const validName = s => typeof s === 'string' && /^[\p{L}\p{N} _().-]{1,80}$/u.test(s) && s.trim().length > 0;
const remote = server => server && typeof server.url === 'string' &&
  (server.transport === undefined || transports.has(server.transport)) &&
  !['command', 'args', 'env', 'cwd'].some(k => Object.hasOwn(server, k));

function displayName(id, server) {
  const name = server.name;
  if (!validName(name) || /^(?:bearer |basic |sk-|ghp_|github_pat_|__OPENCLAW_)/i.test(name.trim())) return id;
  const secrets = [server.token, server.apiKey, ...Object.values(server.headers ?? {})];
  return secrets.some(s => typeof s === 'string' && s && name.includes(s.replace(/^(bearer|basic) +/i, '')))
    ? id : name.trim();
}

function displayUrl(raw) {
  try {
    const url = publicUrl(raw, true);
    // Query parameters, fragments and arbitrary URL path components can be bearer secrets.
    return url.origin + (/^\/(?:mcp|sse|http)\/?$/.test(url.pathname) ? url.pathname : '');
  } catch { return ''; }
}

function authFailure(value) {
  if (!value) return false;
  if (typeof value === 'object') return ['status', 'statusCode', 'httpStatus', 'code', 'message', 'error', 'lastError', 'probe']
    .some(key => authFailure(value[key]));
  return /\b401\b|unauthori[sz]ed|auth(?:entication)?[ _-]?(?:required|failed|failure)|invalid[ _-]?(?:api[ _-]?key|token)|鉴权失败|认证失败|未授权/i.test(value);
}

export async function listMcp(dispatch) {
  const { config } = await dispatch('config.get', {});
  const effective = await dispatch('tools.effective', { sessionKey: 'main' }).catch(() => null);
  const tools = Array.isArray(effective?.groups)
    ? effective.groups.flatMap(group => Array.isArray(group?.tools) ? group.tools : [])
    : Array.isArray(effective?.tools) ? effective.tools : [];
  const reports = [effective?.notices, effective?.diagnostics, effective?.probes].filter(Array.isArray).flat();
  const servers = [];
  for (const [id, server] of Object.entries(config?.mcp?.servers ?? {})) {
    if (!validId(id) || !remote(server)) continue;
    const url = displayUrl(server.url);
    const redacted = ['__OPENCLAW_REDACTED__', '***', '[REDACTED]', '[redacted]', '<redacted>', 'REDACTED']
      .includes(server.url.trim());
    const toolCount = tools.filter(tool => tool?.mcpServer === id && !tool.deniedBySession).length;
    const notices = reports.filter(n => (Array.isArray(n?.servers) && n.servers.includes(id)) ||
      n?.serverName === id || n?.mcpServer === id || n?.id === 'mcp-server-diagnostic:' + id);
    const unauthorized = authFailure(server) || notices.some(authFailure);
    const failure = unauthorized || server.error || server.lastError || server.probe?.ok === false ||
      notices.some(n => n.severity === 'error' || n.ok === false || n.id === 'mcp-server-diagnostic:' + id);
    const status = server.enabled === false ? 'disabled' : failure || (!url && !redacted) ? 'error' : toolCount ? 'ready' : 'unknown';
    const hint = unauthorized ? '401 鉴权失败，请检查服务的登录凭证' : '请检查服务地址和鉴权设置';
    servers.push({
      id, name: displayName(id, server), transport: server.transport ?? 'streamable-http', url,
      hasAuthHeader: Object.keys(server.headers ?? {}).some(key => /^(authorization|x-api-key)$/i.test(key)),
      toolCount, status, errorHint: status === 'error' ? hint : null,
    });
  }
  return { servers, presets: presets.map(preset => ({ ...preset })) };
}

function arrayPaths(value, path) {
  if (Array.isArray(value)) return [path];
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, child]) => arrayPaths(child, path + '.' + key));
}

async function changeServer(dispatch, id, server) {
  const { config, hash } = await dispatch('config.get', {});
  if (!config) unavailable();
  const servers = config?.mcp?.servers ?? {};
  if (server === null && !Object.hasOwn(servers, id)) throw new HomeError('NOT_FOUND', '没有找到该工具服务');
  if (typeof hash !== 'string' || !hash) unavailable();
  // Never merge a new endpoint into an existing definition: it could inherit
  // private headers, a local command or a relaxed TLS policy.
  if (Object.hasOwn(servers, id) && (server !== null || !remote(servers[id]))) invalid();
  const path = 'mcp.servers.' + id;
  await dispatch('config.patch', {
    raw: JSON.stringify({ mcp: { servers: { [id]: server } } }),
    baseHash: hash, response: 'summary',
    ...(server === null && { replacePaths: [path, ...arrayPaths(servers[id], path)] }),
  });
  return { ok: true };
}

export async function addMcp(p, dispatch, lookup) {
  const { id, name, transport = 'streamable-http', authHeaderName, authHeaderValue } = p;
  if (!validId(id) || !transports.has(transport) || (name !== undefined && !validName(name))) invalid();
  const url = publicUrl(p.url, true);
  if (p.url.includes('${') || p.url.includes('#')) invalid();
  // OpenClaw accepts streamable-http as the canonical name for HTTP.
  const server = { url: url.href, transport: transport === 'http' ? 'streamable-http' : transport };
  if (name !== undefined) server.name = name.trim();
  if (authHeaderName !== undefined || authHeaderValue !== undefined) {
    if (!['Authorization', 'X-API-Key'].includes(authHeaderName) || typeof authHeaderValue !== 'string' ||
        !/^[\x20-\x7e]{1,4096}$/.test(authHeaderValue) || !authHeaderValue.trim() ||
        authHeaderValue.includes('${') || authHeaderValue.includes('__OPENCLAW_REDACTED__')) invalid();
    server.headers = { [authHeaderName]: authHeaderValue };
  }
  await resolvePublicUrl(url, lookup);
  return changeServer(dispatch, id, server);
}

export function removeMcp({ id }, dispatch) {
  if (!validId(id)) invalid();
  return changeServer(dispatch, id, null);
}
