import { Agent as HttpAgent, createServer as createHttpServer, request as httpRequest } from 'node:http';
import { Agent as HttpsAgent, createServer as createHttpsServer, request as httpsRequest } from 'node:https';
import { createPublicKey, randomUUID, verify, X509Certificate } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { once } from 'node:events';
import { useTablet } from './node-policy.js';
import { PhoneError } from './errors.js';
import { digest } from './screen.js';

const noAuth = '本机网关处于回环免认证模式，专用平板节点转接通道禁止开放。请先启用网关认证。';
export function checkNodeLinkConfig(config, argv = process.argv) {
  if (config?.gateway?.auth?.mode === 'none' || argv.some((v, i) => v === '--auth=none' || v === '--auth' && argv[i + 1] === 'none'))
    throw new PhoneError(noAuth);
}

// The stock Control UI authenticates HEAD before returning its bootstrap status (no document).
// Headless gateways still authenticate /tools/invoke before JSON decoding. An incomplete
// document exercises that boundary without naming or executing any tool.
export async function checkNodeLinkEndpoint(device, agent, request = device.tls ? httpsRequest : httpRequest) {
  const headless = device.controlUi?.enabled === false;
  const base = (device.controlUi?.basePath ?? '').trim().replace(/^\/+|\/+$/g, '');
  const path = headless ? '/tools/invoke' : (base ? '/' + base : '') + '/control-ui-config.json';
  const status = await new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port: device.gatewayPort, path, agent,
      method: headless ? 'POST' : 'HEAD', signal: AbortSignal.timeout(5000),
      ...(headless && { headers: { 'content-type': 'application/json' } }) }, res => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', reject);
    req.end(headless ? '{' : undefined);
  }).catch(cause => { throw new PhoneError('无法连接本机网关核实回环认证，专用平板节点转接通道保持关闭', { cause }); });
  if (status === (headless ? 400 : 200)) throw new PhoneError(noAuth);
  if (status !== 401) throw new PhoneError('未能核实运行中网关要求回环认证，专用平板节点转接通道保持关闭');
}

// Android DeviceAuthPayload.buildV3. Authenticate the original gateway nonce, not a
// self-reported device ID. Before pairing, only the current limited ticket delivered
// privately to the installed APK authorizes presentation of a new public key.
function nodeProof(p, nonce, device) {
  const d = p?.device, client = p?.client, auth = p?.auth;
  if (p?.role !== 'node' || client?.id !== 'openclaw-android' || client.mode !== 'node' ||
      client.platform !== 'android' || client.deviceFamily !== 'Android' ||
      p.scopes !== undefined && (!Array.isArray(p.scopes) || p.scopes.length !== 0) ||
      !d || d.nonce !== nonce || !Number.isSafeInteger(d.signedAt) ||
      typeof d.publicKey !== 'string' || !/^[\w-]{43}$/.test(d.publicKey) ||
      typeof d.signature !== 'string' || !/^[\w-]{86}$/.test(d.signature) || !auth) return;
  const key = Buffer.from(d.publicKey, 'base64url');
  if (digest(key) !== d.id) return;
  const bound = device.nodeId ?? device.enrollment?.record.nodeId;
  const ticket = device.linkTicket;
  const bootstrap = auth.bootstrapToken !== undefined;
  const token = bootstrap ? auth.bootstrapToken : auth.token ?? auth.deviceToken;
  if (typeof token !== 'string' || !token || Object.keys(auth).some(k =>
    bootstrap ? k !== 'bootstrapToken' : !['token', 'deviceToken'].includes(k))) return;
  if (bootstrap) {
    if (bound || !ticket || !(ticket.expiresAtMs > Date.now()) || digest(token) !== ticket.hash) return;
  } else if (bound !== d.id) return;
  const payload = ['v3', d.id, client.id, 'node', 'node', '', d.signedAt, token, nonce, 'android', 'android'].join('|');
  const publicKey = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: d.publicKey }, format: 'jwk' });
  if (verify(null, Buffer.from(payload), publicKey, Buffer.from(d.signature, 'base64url')))
    return { nodeId: d.id, method: bootstrap ? 'bootstrap-token' : 'device-token', ticket: bootstrap ? ticket : undefined };
}

export function relayNodeLink(guest, upstream, admit, device) {
  const replies = new Set();
  let nonce, connectId, proof, authenticated = false, closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    clearTimeout(timeout);
    guest.terminate();
    upstream.terminate();
  };
  const timeout = setTimeout(close, 10000).unref();
  for (const socket of [guest, upstream]) {
    socket.once('error', close);
    socket.once('close', close);
  }
  guest.on('message', (data, binary) => {
    if (closed || binary || upstream.readyState !== 1) return close();
    try {
      const frame = JSON.parse(data.toString());
      if (frame.type !== 'req' || typeof frame.id !== 'string' || !frame.id) return close();
      if (!authenticated) {
        if (!nonce || connectId || frame.method !== 'connect' || data.length > 65536) return close();
        proof = nodeProof(frame.params, nonce, device);
        if (!proof) return close();
        connectId = frame.id;
      } else if (frame.method === 'connect') return close();
      upstream.send(data, { binary: false });
    } catch { close(); }
  });
  upstream.on('message', (data, binary) => {
    try {
      if (closed || binary || guest.readyState !== 1) return close();
      const frame = JSON.parse(data.toString());
      if (!authenticated) {
        if (!nonce && frame.type === 'event' && frame.event === 'connect.challenge' &&
            typeof frame.payload?.nonce === 'string' && frame.payload.nonce.length) {
          nonce = frame.payload.nonce;
        } else {
          if (!proof || frame.type !== 'res' || frame.id !== connectId || frame.ok !== true ||
              frame.payload?.type !== 'hello-ok' || frame.payload.auth?.role !== 'node' ||
              frame.payload.auth.method !== proof.method || !Array.isArray(frame.payload.auth.scopes) ||
              frame.payload.auth.scopes.length) return close();
          const bound = device.nodeId ?? device.enrollment?.record.nodeId;
          if (bound ? bound !== proof.nodeId : !proof.ticket || device.linkTicket !== proof.ticket ||
              proof.ticket.expiresAtMs <= Date.now()) return close();
          // Stock Android only retires its one-use setup code after storing both
          // role slots. Never deliver the extra bearer, even if enrollment is interrupted.
          const auth = frame.payload.auth;
          if (auth.deviceTokens !== undefined) {
            if (!Array.isArray(auth.deviceTokens) || auth.deviceTokens.some(t => t?.role !== 'operator')) return close();
            for (const handoff of auth.deviceTokens) {
              handoff.deviceToken = 'disabled-by-vivic-phone';
              handoff.scopes = [];
            }
            data = JSON.stringify(frame);
          }
          authenticated = true;
          clearTimeout(timeout);
        }
        guest.send(data, { binary: false });
        return;
      }
      if (frame.type === 'res' && replies.delete(frame.id)) return;
      if (frame.type !== 'event' && frame.type !== 'res' || frame.event === 'connect.challenge') return close();
      if (frame.type === 'event' && frame.event === 'node.invoke.request') {
        const p = frame.payload;
        if (!p || typeof p.id !== 'string' || typeof p.nodeId !== 'string') return close();
        if (p.nodeId !== proof.nodeId || !admit({ nodeId: p.nodeId, command: p.command, idempotencyKey: p.idempotencyKey,
          params: p.paramsJSON == null ? null : JSON.parse(p.paramsJSON) })) {
          if (replies.size >= 64) return close();
          const id = randomUUID();
          replies.add(id);
          upstream.send(JSON.stringify({ type: 'req', id, method: 'node.invoke.result', params: {
            id: p.id, nodeId: p.nodeId, ok: false, error: { code: 'FORBIDDEN', message: useTablet },
          } }));
          if (frame.seq !== undefined) guest.send(JSON.stringify({ type: 'event', event: 'vivic.phone.invokeDenied', seq: frame.seq }));
          return;
        }
      }
      guest.send(data, { binary: false });
    } catch { close(); }
  });
}

export async function nodeLinkTransport(device) {
  const url = (device.tls ? 'wss' : 'ws') + '://127.0.0.1:' + device.gatewayPort;
  if (!device.tls) return { listener: createHttpServer(), agent: new HttpAgent(), upstreamTls: {}, connection: { url } };
  try {
    const [cert, key] = await Promise.all([readFile(device.certPath), readFile(device.keyPath)]);
    const pin = new X509Certificate(cert).fingerprint256;
    const listener = createHttpsServer({ cert, key });
    // The gateway's self-signed certificate names no host. Trust exactly its fingerprint.
    const upstreamTls = { ca: cert, rejectUnauthorized: true, allowPartialTrustChain: true, checkServerIdentity: (_host, peer) =>
      peer.fingerprint256 === pin ? undefined : Error('本机网关证书不匹配') };
    const agent = new HttpsAgent(upstreamTls);
    return { listener, agent, upstreamTls, connection: { url, tlsFingerprint: pin.replaceAll(':', '').toLowerCase() } };
  } catch (cause) { throw new PhoneError('无法使用网关 TLS 证书和私钥，请检查文件路径、读取权限及证书与私钥是否匹配后重试', { cause }); }
}

// ws builds its own TLS options and ignores the agent's identity check, so pass the pin directly.
export function openUpstream(WebSocket, { agent, upstreamTls, connection }) {
  return new WebSocket(connection.url, { agent, ...upstreamTls, handshakeTimeout: 5000, maxPayload: 16 * 1024 * 1024, perMessageDeflate: false });
}

export async function startNodeLink(device, admit) {
  const { WebSocket, WebSocketServer } = await import('openclaw/plugin-sdk/websocket-runtime');
  const transport = await nodeLinkTransport(device);
  const { listener, agent, connection } = transport;
  listener.on('request', (_req, res) => { res.writeHead(404); res.end(); });
  let server;
  const close = () => {
    for (const guest of server?.clients ?? []) guest.terminate();
    server?.close();
    listener.close();
    listener.closeAllConnections();
    agent.destroy();
  };
  try {
    await checkNodeLinkEndpoint(device, agent);
    server = new WebSocketServer({ server: listener, path: '/', maxPayload: 16 * 1024 * 1024,
      perMessageDeflate: false, verifyClient: ({ req }) => !req.headers.origin });
    server.on('connection', guest => {
      const upstream = openUpstream(WebSocket, transport);
      relayNodeLink(guest, upstream, admit, device);
    });
    const ready = once(server, 'listening');
    listener.listen(0, '127.0.0.1');
    await ready;
    return { port: listener.address().port, connection, close };
  } catch (error) { close(); throw error; }
}
