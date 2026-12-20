import '../../../test/fixtures/local-http.mjs';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { WebSocket, WebSocketServer } from 'ws';
import { createRelayServer, type RunningRelayServer } from '../src/relay.ts';
import { TunnelStore } from '../src/store.ts';
import { RelayClient } from '../../../plugins/relay/lib/client.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

function randomIdentity() {
  return {
    tunnelId: randomBytes(12).toString('hex'),
    secret: randomBytes(36).toString('base64url'),
  };
}

function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'vivic-relay-test-'));
  cleanups.push(() => {
    try {
      chmodSync(dir, 0o700);
    } catch {
      // ignore
    }
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

async function waitFor<T>(fn: () => T | undefined | false, timeoutMs = 4000): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const res = fn();
    if (res) return res;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('waitFor timed out');
}

async function startLocalEchoGateway() {
  let lastHttpHeaders: Record<string, string | string[] | undefined> = {};
  let lastWsHeaders: Record<string, string | string[] | undefined> = {};
  let lastWsUrl = '';
  let abortedCount = 0;

  const server = createServer((req, res) => {
    lastHttpHeaders = req.headers;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      if (req.url === '/api/chat/media/slow') {
        req.on('close', () => {
          if (!res.writableEnded) abortedCount += 1;
        });
        setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { 'content-type': 'application/octet-stream' });
            res.end('late');
          }
        }, 600);
        return;
      }
      if (req.url === '/api/chat/media/evil-html') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<script>alert(1)</script>');
        return;
      }
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-internal-secret': 'should-not-leak',
      });
      res.end(
        JSON.stringify({
          method: req.method,
          url: req.url,
          body: body.toString('utf8'),
          xff: req.headers['x-forwarded-for'],
          xRealIp: req.headers['x-real-ip'],
          xProto: req.headers['x-forwarded-proto'],
          host: req.headers['host'],
          spoofedAuthHeader: req.headers['x-remote-user'] ?? null,
          cookie: req.headers['cookie'] ?? null,
        }),
      );
    });
  });

  const wss = new WebSocketServer({ server });
  wss.on('connection', (ws, req) => {
    lastWsHeaders = req.headers;
    lastWsUrl = req.url ?? '';
    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        ws.send(data, { binary: true });
      } else {
        const text = data.toString('utf8');
        if (text === '__close_1000__') {
          ws.close(1000, 'bye');
        } else {
          ws.send(`echo:${text}`);
        }
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  cleanups.push(async () => {
    for (const c of wss.clients) c.terminate();
    wss.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  return {
    port,
    getLastHttpHeaders: () => lastHttpHeaders,
    getLastWsHeaders: () => lastWsHeaders,
    getLastWsUrl: () => lastWsUrl,
    getAbortedCount: () => abortedCount,
  };
}

describe('vivic-relay end-to-end', () => {
  it('relays WS and allowed mobile HTTP APIs, strips custom identity headers, and blocks HTML/unexposed routes', async () => {
    const dataDir = makeTempDir();
    const relay: RunningRelayServer = await createRelayServer({
      host: '127.0.0.1',
      port: 0,
      publicOrigin: 'wss://vivic.example.com',
      publicPrefix: '/r',
      dataDir,
      logger: { info() {}, warn() {}, error() {} },
    });
    cleanups.push(() => relay.close());

    const localGw = await startLocalEchoGateway();
    const id = randomIdentity();

    let readyUrl = '';
    const client = new RelayClient({
      WebSocketImpl: WebSocket,
      relayUrl: `ws://127.0.0.1:${relay.port}/r/_tunnel`,
      publicBaseUrl: 'wss://vivic.example.com/r',
      tunnelId: id.tunnelId,
      secret: id.secret,
      localPort: localGw.port,
      localTls: false,
      logger: { info() {}, warn() {}, error() {} },
      onStatusChange: (s: { connected: boolean; publicUrl: string }) => {
        if (s.connected) readyUrl = s.publicUrl;
      },
    });
    client.start();
    cleanups.push(() => client.stop());

    await waitFor(() => readyUrl);
    assert.equal(readyUrl, `wss://vivic.example.com/r/${id.tunnelId}`);

    // 1. Disallowed web page routes are rejected (prevents same-origin tenant HTML sharing)
    const webRes = await fetch(`http://127.0.0.1:${relay.port}/r/${id.tunnelId}/web/`);
    assert.equal(webRes.status, 404);

    // 2. Allowed mobile API route forwards cleanly, strips spoofed identity/cookie headers, and adds CSP sandbox
    const httpRes = await fetch(`http://127.0.0.1:${relay.port}/r/${id.tunnelId}/api/chat/media/outgoing/1?mediaTicket=abc`, {
      method: 'POST',
      headers: {
        'content-type': 'text/plain',
        'x-real-ip': '203.0.113.77',
        'x-forwarded-for': '198.51.100.9',
        'x-remote-user': 'admin',
        cookie: 'session=stolen',
      },
      body: 'hello-vivic',
    });
    assert.equal(httpRes.status, 200);
    assert.equal(httpRes.headers.get('content-security-policy'), "default-src 'none'; sandbox");
    assert.equal(httpRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(httpRes.headers.get('x-internal-secret'), null);

    const payload = (await httpRes.json()) as Record<string, unknown>;
    assert.equal(payload.url, '/api/chat/media/outgoing/1?mediaTicket=abc');
    assert.equal(payload.body, 'hello-vivic');
    assert.equal(payload.xff, '203.0.113.77');
    assert.equal(payload.xRealIp, '203.0.113.77');
    assert.equal(payload.xProto, 'https');
    assert.equal(payload.host, 'vivic.example.com');
    assert.equal(payload.spoofedAuthHeader, null);
    assert.equal(payload.cookie, null);

    // 3. Even on an allowed path, active HTML/SVG response is blocked with 415
    const htmlRes = await fetch(`http://127.0.0.1:${relay.port}/r/${id.tunnelId}/api/chat/media/evil-html`);
    assert.equal(htmlRes.status, 415);

    // 4. WebSocket root path (no trailing slash, exact Android pairing URL format)
    const ws = new WebSocket(`ws://127.0.0.1:${relay.port}/r/${id.tunnelId}`, {
      headers: {
        'x-real-ip': '198.51.100.42',
        'x-remote-user': 'spoofed-admin',
      },
    });
    cleanups.push(() => ws.terminate());

    const received: Array<{ binary: boolean; text?: string; hex?: string }> = [];
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => {
        ws.send('first-early-frame');
        ws.send(Buffer.from([0xde, 0xad, 0xbe, 0xef]), { binary: true });
      });
      ws.on('message', (data, isBinary) => {
        if (isBinary) {
          received.push({ binary: true, hex: Buffer.from(data as Buffer).toString('hex') });
        } else {
          received.push({ binary: false, text: data.toString('utf8') });
        }
        if (received.length === 2) resolve();
      });
      ws.once('error', reject);
    });

    assert.deepEqual(received, [
      { binary: false, text: 'echo:first-early-frame' },
      { binary: true, hex: 'deadbeef' },
    ]);
    assert.equal(localGw.getLastWsUrl(), '/');
    assert.equal(localGw.getLastWsHeaders()['x-forwarded-for'], '198.51.100.42');
    assert.equal(localGw.getLastWsHeaders()['x-remote-user'], undefined);

    const closePromise = new Promise<{ code: number; reason: string }>((resolve) => {
      ws.once('close', (code, reason) => resolve({ code, reason: reason.toString('utf8') }));
    });
    ws.send('__close_1000__');
    const closed = await closePromise;
    assert.equal(closed.code, 1000);
    assert.equal(closed.reason, 'bye');
  });

  it('preserves ownership of long-lived active tunnels past stale TTL and across store restarts', () => {
    const dataDir = makeTempDir();
    let clock = 1_000_000;
    const id1 = randomIdentity();
    const id2 = randomIdentity();

    const store = new TunnelStore({
      dataDir,
      staleTtlMs: 10_000,
      now: () => clock,
    });

    assert.deepEqual(store.authenticateOrRegister(id1.tunnelId, id1.secret, '203.0.113.1'), {
      ok: true,
      created: true,
    });

    // Advance clock well past staleTtlMs while id1 is still online
    clock += 100_000;
    const activeSet = new Set([id1.tunnelId]);
    assert.deepEqual(store.authenticateOrRegister(id2.tunnelId, id2.secret, '203.0.113.2', activeSet), {
      ok: true,
      created: true,
    });

    // Active id1 ownership MUST NOT have been pruned, so hijacking with another secret still fails
    assert.deepEqual(
      store.authenticateOrRegister(id1.tunnelId, randomBytes(36).toString('base64url'), '203.0.113.9', activeSet),
      { ok: false, code: 'auth_failed' },
    );

    // Touch active and reload store from disk: ownership survives restart
    store.touchActive(activeSet, 0);
    const reloaded = new TunnelStore({ dataDir, staleTtlMs: 10_000, now: () => clock });
    assert.deepEqual(
      reloaded.authenticateOrRegister(id1.tunnelId, randomBytes(36).toString('base64url'), '203.0.113.9'),
      { ok: false, code: 'auth_failed' },
    );
    assert.deepEqual(reloaded.authenticateOrRegister(id1.tunnelId, id1.secret, '203.0.113.1'), {
      ok: true,
      created: false,
    });
  });

  it('rejects oversized pre-auth messages, enforces registerToken, and propagates HTTP abort on timeout', async () => {
    const relay = await createRelayServer({
      host: '127.0.0.1',
      port: 0,
      publicOrigin: 'wss://vivic.example.com',
      publicPrefix: '/r',
      registerToken: 'secret-deploy-token',
      httpTimeoutMs: 120,
      logger: { info() {}, warn() {}, error() {} },
    });
    cleanups.push(() => relay.close());

    // Pre-auth oversized frame rejected with 1009
    const hugeWs = new WebSocket(`ws://127.0.0.1:${relay.port}/r/_tunnel`);
    cleanups.push(() => hugeWs.terminate());
    const hugeCode = await new Promise<number>((resolve, reject) => {
      hugeWs.once('open', () => hugeWs.send('x'.repeat(20_000)));
      hugeWs.once('close', (code) => resolve(code));
      hugeWs.once('error', reject);
    });
    assert.equal(hugeCode, 1009);

    const localGw = await startLocalEchoGateway();
    const id = randomIdentity();
    let ready = false;
    const client = new RelayClient({
      WebSocketImpl: WebSocket,
      relayUrl: `ws://127.0.0.1:${relay.port}/r/_tunnel`,
      publicBaseUrl: 'wss://vivic.example.com/r',
      tunnelId: id.tunnelId,
      secret: id.secret,
      token: 'secret-deploy-token',
      localPort: localGw.port,
      localTls: false,
      logger: { info() {}, warn() {}, error() {} },
      onStatusChange: (s: { connected: boolean }) => {
        if (s.connected) ready = true;
      },
    });
    client.start();
    cleanups.push(() => client.stop());
    await waitFor(() => ready);

    const slowRes = await fetch(`http://127.0.0.1:${relay.port}/r/${id.tunnelId}/api/chat/media/slow`);
    assert.equal(slowRes.status, 504);
    await waitFor(() => localGw.getAbortedCount() > 0);
  });

  it('fails fast at startup when dataDir is not writable', async () => {
    if (process.getuid?.() === 0) return;
    const roDir = makeTempDir();
    chmodSync(roDir, 0o500);
    await assert.rejects(
      () =>
        createRelayServer({
          host: '127.0.0.1',
          port: 0,
          publicOrigin: 'wss://vivic.example.com',
          dataDir: join(roDir, 'nested'),
          logger: { info() {}, warn() {}, error() {} },
        }),
    );
  });
});
