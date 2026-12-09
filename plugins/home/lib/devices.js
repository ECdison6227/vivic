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
export function isPairedOwner(device) {
  return (device?.role === 'operator' || Array.isArray(device?.roles) && device.roles.includes('operator')) &&
    Array.isArray(device.scopes) && device.scopes.includes('operator.admin') && hasAdminToken(device);
}

export class FamilyDevices {
  constructor(home, rpc, endpoints) {
    this.home = home;
    this.rpc = rpc;
    this.endpoints = endpoints;
  }
  async paired() {
    const {config} = this.home;
    const result = await this.rpc('device.pair.list', {});
    if (!Array.isArray(result?.paired)) unavailable();
    const phones = result.paired.filter(d => config.byPhone.has(d.deviceId));
    return phones.map(device => {
      const user = config.byPhone.get(device.deviceId);
      const activeOwner = isPairedOwner(device);
      return {deviceId:device.deviceId, name:device.operatorLabel || device.displayName || user.name || user.id,
        owner:hasAdminToken(device) || device.deviceId === config.ownerId, activeOwner:activeOwner && user.role === 'adult'};
    });
  }
  async list(check) {
    check();
    const phones = await this.paired();
    check();
    return phones.map(({deviceId,name,owner}) => ({deviceId,name,owner}));
  }
  async revoke(deviceId, check) {
    check();
    const phones = await this.paired();
    if (!phones.some(d => d.activeOwner) || !phones.some(d => d.deviceId === deviceId && !d.owner)) forbidden();
    check();
    const result = await this.rpc('device.pair.remove', { deviceId });
    if (result?.deviceId !== deviceId) unavailable();
    this.home.store.unregisterPush(deviceId);
    this.home.push?.sync();
    return {ok:true};
  }
  async create(deviceId, context, check) {
    if (this.home.config.byPhone.get(deviceId)?.role !== 'adult') forbidden();
    const phones = await this.paired();
    if (!phones.some(d => d.deviceId === deviceId && d.activeOwner)) forbidden();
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
