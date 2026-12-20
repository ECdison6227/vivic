import { isTrustedProxyAddress, resolveClientIp } from 'openclaw/plugin-sdk/core';
import { privateLan } from './devices.js';
import { caller, fields, forbidden, HomeError, unavailable } from './protocol.js';

const keys = new Set(['up','down','left','right','select','back','home','playpause','menu','volup','voldown','mute','mic']);
const nonnegativeInteger = value => Number.isSafeInteger(value) && value >= 0;
function invalidControl() { throw new HomeError('INVALID','电视控制参数无效'); }

export function onlineNode(context, tvId) {
  const node = context.nodeRegistry.get(tvId);
  return node?.connId && !node.client?.connectionSignal?.aborted ? node : undefined;
}

export function isDirectLan(client, context) {
  if (!client || !context || typeof context.getRuntimeConfig !== 'function') return false;
  // The handshake rejects forwarding headers on untrusted sockets. On trusted
  // proxies clientIp is the forwarded address, not evidence of a LAN socket.
  const peer = resolveClientIp({remoteAddr:client.webSocket?._socket?.remoteAddress});
  const proxies = context.getRuntimeConfig().gateway?.trustedProxies;
  return Boolean(peer) && privateLan(peer) && peer === client.clientIp && !isTrustedProxyAddress(peer,proxies) &&
    !client.remoteControlUiIngress && !client.internal?.openclawIdPeerKey;
}

const RELAY_RUNTIME_SYMBOL = Symbol.for('vivic.relay.runtime');

export function isTrustedLoopbackRelay(client, context) {
  if (!client || !context || typeof context.getRuntimeConfig !== 'function') return false;
  const peer = resolveClientIp({remoteAddr:client.webSocket?._socket?.remoteAddress});
  if (!peer) return false;
  const cleanPeer = peer.replace(/^::ffff:/i, '').toLowerCase();
  const isLoopback = cleanPeer === '127.0.0.1' || cleanPeer === '::1' || cleanPeer.startsWith('127.');
  const proxies = context.getRuntimeConfig().gateway?.trustedProxies;
  if (!isLoopback || !isTrustedProxyAddress(peer, proxies) ||
      client.remoteControlUiIngress || client.internal?.openclawIdPeerKey) {
    return false;
  }
  // Per-connection attribution: verify this exact (loopbackAddr|remotePort) belongs to our in-process vivic-relay tunnel.
  const remotePort = client.webSocket?._socket?.remotePort;
  const rt = globalThis[RELAY_RUNTIME_SYMBOL];
  const endpointKey = `${cleanPeer}|${remotePort}`;
  return Boolean(rt?.connected) && Number.isInteger(remotePort) && remotePort > 0 &&
    rt.activeEndpoints instanceof Set && rt.activeEndpoints.has(endpointKey);
}

export function requireDirectLan(client, context) {
  if (!isDirectLan(client, context)) {
    throw new HomeError('FORBIDDEN','仅在家中局域网内可使用电视遥控');
  }
}

export function reportFocus(home, deviceId, params, client, context) {
  const registered = home.tvs.has(deviceId);
  if (!registered && !home.hasPendingPair(deviceId)) forbidden();
  fields(params,['focusField'],invalidControl);
  const field = params.focusField;
  let focusField = null;
  if (field !== null) {
    fields(field,['fieldSeq','kind','hint'],invalidControl);
    const {fieldSeq, kind, hint} = field;
    if (!nonnegativeInteger(fieldSeq) || !['text','search','password','number'].includes(kind)) invalidControl();
    if (Object.hasOwn(field,'hint') && (typeof hint !== 'string' || hint.length > 80)) invalidControl();
    focusField = {fieldSeq, kind};
    if (hint !== undefined) focusField.hint = hint;
  }
  if (!home.gatewayEvents) unavailable();
  if (!registered) home.confirmTv(deviceId);
  home.focus.get(deviceId)?.clear();
  const node = onlineNode(context,deviceId);
  if (!node) focusField = null;
  if (focusField) {
    const nodeSignal = node.client.connectionSignal;
    const clear = () => {
      nodeSignal.removeEventListener('abort',clear);
      client.connectionSignal.removeEventListener('abort',clear);
      home.focus.delete(deviceId);
    };
    home.focus.set(deviceId,{field:focusField,nodeConnId:node.connId,clear});
    nodeSignal.addEventListener('abort',clear,{once:true});
    client.connectionSignal.addEventListener('abort',clear,{once:true});
  }
  home.gatewayEvents.emit('focus',{tvId:deviceId,focusField},{scope:'operator.read'});
  return {ok:true};
}

function validateCommand(command, body) {
  switch (command) {
    case 'vivic.tv.key':
      fields(body,['key','action','repeat','canceled'],invalidControl);
      if (!keys.has(body.key) || !['down','up','press'].includes(body.action)) invalidControl();
      if ('canceled' in body && (body.action !== 'up' || typeof body.canceled !== 'boolean')) invalidControl();
      if ('repeat' in body && (!nonnegativeInteger(body.repeat) || body.repeat > 2147483647)) invalidControl();
      break;
    case 'vivic.tv.text':
      fields(body,['op','text','fieldSeq'],invalidControl);
      if (!['set','commit','delete'].includes(body.op) || typeof body.text !== 'string' ||
          !nonnegativeInteger(body.fieldSeq)) invalidControl();
      break;
    case 'vivic.tv.media':
      fields(body,['op','positionMs'],invalidControl);
      if (!['play','pause','seek'].includes(body.op)) invalidControl();
      if ((body.op === 'seek' || 'positionMs' in body) && !nonnegativeInteger(body.positionMs)) invalidControl();
      break;
    case 'vivic.tv.wifi.list':
      fields(body,[],invalidControl);
      break;
    case 'vivic.tv.wifi.join':
      fields(body,['ssid','password'],invalidControl);
      if (typeof body.ssid !== 'string' || !body.ssid || Buffer.byteLength(body.ssid) > 32 ||
          typeof body.password !== 'string') invalidControl();
      break;
    default:
      invalidControl();
  }
}

// Order microphone transitions per TV, including the loopback release. A delayed
// ACK or an old socket closing must never end a newer recording.
export class MicHolds {
  active = new Map();
  pending = new Map();

  constructor(home) { this.home = home; }

  run(id, work) {
    const result = (this.pending.get(id) ?? Promise.resolve()).then(work);
    const tail = result.catch(() => {});
    this.pending.set(id,tail);
    tail.then(() => { if (this.pending.get(id) === tail) this.pending.delete(id); });
    return result;
  }

  clear(id) {
    const hold = this.active.get(id);
    if (!hold) return;
    this.active.delete(id);
    clearTimeout(hold.timer);
    hold.phoneSignal.removeEventListener('abort',hold.release);
    hold.nodeSignal.removeEventListener('abort',hold.cancel);
  }

  arm(id, client, node, context) {
    const phoneSignal = client.connectionSignal;
    const nodeSignal = node.client.connectionSignal;
    const current = () => onlineNode(context,id)?.connId === node.connId;
    if (!current()) return;
    const hold = {phoneConnId:client.connId, phoneSignal, nodeSignal, current};
    hold.release = () => this.release(id,hold);
    hold.cancel = () => { if (this.active.get(id) === hold) this.clear(id); };
    this.active.set(id,hold);
    hold.timer = setTimeout(hold.release,65000);
    hold.timer.unref();
    phoneSignal.addEventListener('abort',hold.release,{once:true});
    nodeSignal.addEventListener('abort',hold.cancel,{once:true});
    if (phoneSignal.aborted || this.home.closed || !this.home.tvs.has(id)) hold.release();
  }

  release(id, hold = this.active.get(id)) {
    if (!hold || hold.releasing || hold.manualUp) return;
    // The phone RPC can still be waiting for a TV acknowledgement. Dispatch
    // independently of that RPC, retaining ownership until the release settles.
    const current = () => this.active.get(id) === hold && hold.current();
    hold.releasing = this.home.nodes.deliver(this.home.call,id,'vivic.tv.key',{key:'mic',action:'up',canceled:true},current)
      .catch(() => this.home.logger?.warn('电视未确认停止录音'))
      .finally(() => { if (this.active.get(id) === hold) this.clear(id); });
  }

  async close() {
    for (const id of this.active.keys()) this.release(id);
    while (this.pending.size) await Promise.all(this.pending.values());
    await Promise.all([...this.active.values()].map(hold => hold.releasing));
  }
}

export async function forwardRemote(home, command, deviceId, params, client, context, dispatch) {
  home.phone(deviceId);
  requireDirectLan(client,context);
  if (typeof params?.tvId !== 'string' || !params.tvId) invalidControl();
  const {tvId, ...body} = params;
  if (!home.tvs.has(tvId)) forbidden();
  validateCommand(command,body);
  const node = onlineNode(context,tvId);
  if (!node) unavailable();
  const current = () => !home.closed && home.tvs.has(tvId) && caller(client) === deviceId &&
    onlineNode(context,tvId)?.connId === node.connId;
  const invoke = async request => {
    const reply = await dispatch('node.invoke',request);
    if (!reply.ok) unavailable();
    return reply.payload;
  };
  const timeoutMs = command.startsWith('vivic.tv.wifi.') ? 30000 : 5000;
  const send = async onInvoke => {
    if (command === 'vivic.tv.key' || command === 'vivic.tv.text') home.tvScreens?.delete(tvId);
    const result = await home.nodes.deliver(invoke,tvId,command,body,current,{timeoutMs,connId:client.connId,onInvoke});
    if (result?.ok !== true) unavailable();
    return result.payload ?? (result.payloadJSON == null ? null : JSON.parse(result.payloadJSON));
  };
  if (command !== 'vivic.tv.key' || body.key !== 'mic' || body.action === 'press') return send();
  if (!client.connectionSignal || !node.client?.connectionSignal) unavailable();
  return home.mics.run(tvId, async () => {
    const hold = home.mics.active.get(tvId);
    if (hold && (hold.phoneConnId !== client.connId || hold.releasing)) forbidden();
    const onInvoke = () => {
      if (body.action === 'down' && !hold) home.mics.arm(tvId,client,node,context);
      if (body.action === 'up' && hold) hold.manualUp = true;
    };
    try {
      const result = await send(onInvoke);
      if (body.action === 'up') home.mics.clear(tvId);
      return result;
    } catch (error) {
      // Delivery may have reached Android even if its acknowledgement was lost.
      if (hold) hold.manualUp = false;
      home.mics.release(tvId);
      throw error;
    }
  });
}
