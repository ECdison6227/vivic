import { networkInterfaces } from 'node:os';
import { isIP } from 'node:net';
import { forbidden, unavailable } from './protocol.js';

function privateLan(ip) {
  return isIP(ip) === 4 && /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|169\.254\.)/.test(ip) ||
    isIP(ip) === 6 && /^f[cd]/i.test(ip);
}

export function lanEndpoints(config, port, interfaces = networkInterfaces()) {
  const gw = config.gateway;
  if (gw?.tls?.enabled !== true || !['lan','custom'].includes(gw.bind)) unavailable();
  // These QR issuer settings take precedence over the pinned local listener.
  if (config.plugins?.entries?.['device-pair']?.config?.publicUrl?.trim() ||
      ['serve','funnel'].includes(gw.tailscale?.mode) || gw.mode !== 'remote' && gw.remote?.url?.trim()) unavailable();
  const urls = new Set();
  for (const [name, rows] of Object.entries(interfaces)) {
    if (gw.bind === 'lan' && !/^(en\d+|eth\d+|wlan\d+|wl\w+|enp\w+)$/.test(name)) continue;
    for (const {internal, address} of rows ?? []) {
      if (internal || !privateLan(address) || gw.bind === 'custom' && gw.customBindHost !== address) continue;
      urls.add('wss://' + (isIP(address) === 6 ? '[' + address + ']' : address) + ':' + port);
    }
  }
  if (!urls.size) unavailable();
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

export class TvPairing {
  constructor(rpc, endpoints) {
    this.rpc = rpc;
    this.endpoints = endpoints;
  }
  async create(deviceId, context, check) {
    const pairing = await this.rpc('device.pair.list', {});
    if (!Array.isArray(pairing?.paired)) unavailable();
    if (!isPairedOwner(pairing.paired.find(device => device.deviceId === deviceId))) forbidden();
    check();
    const allowed = this.endpoints();
    const rawPin = context?.gatewayTlsFingerprint;
    if (typeof rawPin !== 'string') unavailable();
    const tlsFingerprintSha256 = rawPin.replace(/:/g,'').toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(tlsFingerprintSha256)) unavailable();
    // Let the QR issuer resolve the listener. Supplying publicUrl suppresses
    // the certificate pin inside the setup code, which the TV decoder needs.
    const result = await this.rpc('device.pair.setupCode', { bootstrapProfile:'voice-node', includeQr:false });
    check();
    if (typeof result?.setupCode !== 'string' || !result.setupCode || !allowed.has(result.gatewayUrl) ||
        !['gateway.bind=lan','gateway.bind=custom'].includes(result.urlSource) ||
        result.access !== 'limited' || result.accessDowngraded) unavailable();
    return { setupCode:result.setupCode, url:result.gatewayUrl, tlsFingerprintSha256 };
  }
}
