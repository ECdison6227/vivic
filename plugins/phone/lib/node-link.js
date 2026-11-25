import { Agent as HttpAgent } from 'node:http';
import { Agent as HttpsAgent } from 'node:https';
import { randomUUID, X509Certificate } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { once } from 'node:events';
import { useTablet } from './node-policy.js';

// Verify the final OpenClaw node.invoke.request envelope even for commands whose
// gateway policy belongs to a different plugin. Handshake and credentials remain
// end-to-end between the Android client and the original, fixed local gateway.
export function relayNodeLink(guest, upstream, admit) {
  const replies = new Set();
  const close = () => { guest.terminate(); upstream.terminate(); };
  guest.once('error', close);
  upstream.once('error', close);
  guest.once('close', () => upstream.terminate());
  upstream.once('close', () => guest.terminate());
  guest.on('message', (data, binary) => {
    if (binary || upstream.readyState !== 1) return close();
    try { upstream.send(data, { binary: false }); } catch { close(); }
  });
  upstream.on('message', (data, binary) => {
    try {
      if (binary || guest.readyState !== 1) return close();
      const frame = JSON.parse(data.toString());
      if (frame.type === 'res' && replies.delete(frame.id)) return;
      if (frame.type !== 'event' && frame.type !== 'res') return close();
      if (frame.type === 'event' && frame.event === 'node.invoke.request') {
        const p = frame.payload;
        if (!p || typeof p.id !== 'string' || typeof p.nodeId !== 'string') return close();
        if (!admit({ nodeId: p.nodeId, command: p.command, idempotencyKey: p.idempotencyKey,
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

export async function startNodeLink(device, admit) {
  const { WebSocket, WebSocketServer } = await import('openclaw/plugin-sdk/websocket-runtime');
  let agent;
  if (device.tls) {
    const ca = await readFile(device.certPath);
    const pin = new X509Certificate(ca).fingerprint256;
    agent = new HttpsAgent({ ca, checkServerIdentity: (_host, cert) =>
      cert.fingerprint256 === pin ? undefined : Error('本机网关证书不匹配') });
  } else agent = new HttpAgent();
  const gateway = (device.tls ? 'wss' : 'ws') + '://127.0.0.1:' + device.gatewayPort;
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0, path: '/', maxPayload: 16 * 1024 * 1024,
    perMessageDeflate: false, verifyClient: ({ req }) => !req.headers.origin });
  server.on('connection', guest => {
    const upstream = new WebSocket(gateway, { agent, handshakeTimeout: 5000, maxPayload: 16 * 1024 * 1024, perMessageDeflate: false });
    relayNodeLink(guest, upstream, admit);
  });
  try { await once(server, 'listening'); }
  catch (error) { agent.destroy(); throw error; }
  return { port: server.address().port, close() {
    for (const guest of server.clients) guest.terminate();
    server.close();
    agent.destroy();
  } };
}
