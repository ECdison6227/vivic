import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  buildPublicUrl,
  identityFilePath,
  isValidSecret,
  isValidTunnelId,
  loadIdentityIfExists,
  loadOrCreateIdentity,
  readRelayStatus,
  statusFilePath,
  validateRelayUrl,
  writeRelayStatus,
} from '../lib/identity.js';
import { RelayClient } from '../lib/client.js';
import { checkRelayGatewayCompatibility } from '../index.js';

const temps = [];
afterEach(() => {
  while (temps.length) rmSync(temps.pop(), { recursive: true, force: true });
});

function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'vivic-relay-plugin-'));
  temps.push(dir);
  return dir;
}

describe('vivic-relay identity, security & compatibility', () => {
  it('generates and persists a stable tunnel identity with 0600 permissions', () => {
    const stateDir = makeTempDir();
    assert.equal(loadIdentityIfExists(stateDir), null);
    const first = loadOrCreateIdentity(stateDir);
    assert.equal(first.created, true);
    assert.equal(isValidTunnelId(first.tunnelId), true);
    assert.equal(isValidSecret(first.secret), true);

    const mode = statSync(identityFilePath(stateDir)).mode & 0o777;
    assert.equal(mode, 0o600);

    const second = loadOrCreateIdentity(stateDir);
    assert.equal(second.created, false);
    assert.equal(second.tunnelId, first.tunnelId);
    assert.equal(second.secret, first.secret);
    assert.deepEqual(loadIdentityIfExists(stateDir), { tunnelId: first.tunnelId, secret: first.secret });
  });

  it('builds clean public URLs and reads/writes non-secret status file', () => {
    const stateDir = makeTempDir();
    const url = buildPublicUrl('wss://vivic.example.com/r/', '0123456789abcdef01234567');
    assert.equal(url, 'wss://vivic.example.com/r/0123456789abcdef01234567');

    assert.equal(readRelayStatus(stateDir), null);
    writeRelayStatus(stateDir, {
      connected: true,
      tunnelId: '0123456789abcdef01234567',
      publicUrl: url,
      relayEndpoint: 'wss://vivic.example.com/r/_tunnel',
    });
    const parsed = JSON.parse(readFileSync(statusFilePath(stateDir), 'utf8'));
    assert.equal(parsed.connected, true);
    assert.equal(parsed.publicUrl, url);
    assert.equal('secret' in parsed, false);
    assert.equal(readRelayStatus(stateDir)?.connected, true);
  });

  it('rejects cleartext ws:// relay URLs for non-loopback hosts', () => {
    assert.equal(validateRelayUrl('wss://vivic.example.com/r/_tunnel').ok, true);
    assert.equal(validateRelayUrl('ws://127.0.0.1:18798/r/_tunnel').ok, true);
    assert.equal(validateRelayUrl('ws://relay.example.com/r/_tunnel').ok, false);
    assert.throws(
      () =>
        new RelayClient({
          WebSocketImpl: class {},
          relayUrl: 'ws://relay.example.com/r/_tunnel',
          tunnelId: '0123456789abcdef01234567',
          secret: 'a'.repeat(48),
          localPort: 18789,
        }),
      /wss:\/\//,
    );
  });

  it('refuses to start under trusted-proxy auth, insecure auth, or missing loopback trustedProxies', () => {
    assert.equal(
      checkRelayGatewayCompatibility({
        gateway: { auth: { mode: 'trusted-proxy' }, trustedProxies: ['127.0.0.1'] },
      }).ok,
      false,
    );
    assert.equal(
      checkRelayGatewayCompatibility({
        gateway: { auth: { mode: 'none' }, trustedProxies: ['127.0.0.1'] },
      }).ok,
      false,
    );
    assert.equal(
      checkRelayGatewayCompatibility({
        gateway: { auth: { mode: 'token' }, controlUi: { allowInsecureAuth: true }, trustedProxies: ['127.0.0.1'] },
      }).ok,
      false,
    );
    assert.equal(
      checkRelayGatewayCompatibility({
        gateway: { auth: { mode: 'token' } },
      }).ok,
      false,
    );
    assert.equal(
      checkRelayGatewayCompatibility({
        gateway: { auth: { mode: 'token' }, trustedProxies: ['127.0.0.1', '::1'] },
      }).ok,
      true,
    );
  });
});

it('only real loopback hosts may use plaintext relay URLs', async () => {
  const { isLoopbackHostname } = await import('../lib/identity.js');
  for (const h of ['localhost', '127.0.0.1', '127.1.2.3', '::1', '[::1]']) assert.equal(isLoopbackHostname(h), true, h);
  for (const h of ['127.evil.com', '127.0.0.1.nip.io', '127.0.0.256', 'relay.example.com']) assert.equal(isLoopbackHostname(h), false, h);
});

it('ignores server-spoofed publicUrl and tracks per-connection localPort in runtime registry', async () => {
  const { EventEmitter } = await import('node:events');
  const { RelayClient, RELAY_RUNTIME_SYMBOL } = await import('../lib/client.js');
  const prevRt = globalThis[RELAY_RUNTIME_SYMBOL];
  const sockets = [];
  class FakeWs extends EventEmitter {
    static OPEN = 1;
    static CLOSED = 3;
    static CLOSING = 2;
    readyState = 1;
    bufferedAmount = 0;
    constructor(url) {
      super();
      this.url = url;
      this.sent = [];
      this._socket = { localAddress: '127.0.0.1', localPort: url.includes('127.0.0.1') ? 55123 : 44001 };
      sockets.push(this);
    }
    send(d) { this.sent.push(d); }
    close() { this.readyState = 3; this.emit('close', 1000); }
    terminate() { this.readyState = 3; this.emit('close', 1006); }
  }
  try {
    const statuses = [];
    const client = new RelayClient({
      WebSocketImpl: FakeWs,
      relayUrl: 'wss://vivic.example.com/r/_tunnel',
      publicBaseUrl: 'wss://vivic.example.com/r',
      tunnelId: 'abcdef123456',
      secret: 's'.repeat(40),
      localPort: 18789,
      localTls: true,
      logger: { info() {}, warn() {}, error() {} },
      onStatusChange: s => statuses.push(s),
    });
    client.start();
    const tunnelWs = sockets[0];
    tunnelWs.emit('open');
    // Server attempts to spoof publicUrl to an attacker domain
    tunnelWs.emit('message', Buffer.from(JSON.stringify({
      type: 'registered',
      publicUrl: 'wss://evil.attacker.invalid/r/abcdef123456',
    })), false);
    assert.equal(client.publicUrl, 'wss://vivic.example.com/r/abcdef123456');
    assert.equal(statuses.at(-1).publicUrl, 'wss://vivic.example.com/r/abcdef123456');
    assert.equal(globalThis[RELAY_RUNTIME_SYMBOL].connected, true);

    // Local WS stream registers its ephemeral (localAddress|localPort) and cleans it up on close
    tunnelWs.emit('message', Buffer.from(JSON.stringify({
      type: 'ws_open', streamId: 'st-1', path: '/', clientIp: '198.51.100.1',
    })), false);
    const localWs = sockets[1];
    localWs.emit('open');
    assert.equal(globalThis[RELAY_RUNTIME_SYMBOL].activeEndpoints.has('127.0.0.1|55123'), true);
    localWs.close();
    assert.equal(globalThis[RELAY_RUNTIME_SYMBOL].activeEndpoints.has('127.0.0.1|55123'), false);

    await client.stop();
    assert.equal(globalThis[RELAY_RUNTIME_SYMBOL].connected, false);
    assert.equal(globalThis[RELAY_RUNTIME_SYMBOL].activeEndpoints.size, 0);
  } finally {
    if (prevRt === undefined) delete globalThis[RELAY_RUNTIME_SYMBOL];
    else globalThis[RELAY_RUNTIME_SYMBOL] = prevRt;
  }
});
