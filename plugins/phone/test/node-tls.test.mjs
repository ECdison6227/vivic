import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { duplexPair } from 'node:stream';
import { connect } from 'node:tls';
import { AndroidDevice, appPackage } from '../lib/device.js';
import { Agent as HttpsAgent, createServer as createHttpsServer } from 'node:https';
import { nodeLinkTransport, openUpstream } from '../lib/node-link.js';

test('客体 TLS 握手得到运行中网关的叶证书，上游检查同一指纹，证书或私钥不可用时关闭', async t => {
  const dir = await mkdtemp(join(import.meta.dirname, '.tls-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const certPath = join(dir, 'cert.pem'), keyPath = join(dir, 'key.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=openclaw-gateway', '-out', certPath, '-keyout', keyPath], { stdio: 'ignore' });
  const cert = new X509Certificate(await readFile(certPath));
  const device = new AndroidDevice(dir, 18789, true, certPath, keyPath);
  const { listener, agent, connection } = await nodeLinkTransport(device);
  const [down, up] = duplexPair();
  const client = connect({ socket: down, ...agent.options });
  t.after(() => { client.destroy(); down.destroy(); up.destroy(); listener.close(); agent.destroy(); });
  const ready = once(client, 'secureConnect');
  listener.emit('connection', up);
  await ready;
  assert.equal(client.authorized, true);
  assert.equal(client.getPeerCertificate().fingerprint256, cert.fingerprint256);
  assert.deepEqual(connection, { url: 'wss://127.0.0.1:18789', tlsFingerprint: cert.fingerprint256.replaceAll(':', '').toLowerCase() });
  assert.ok(agent.options.checkServerIdentity('localhost', { fingerprint256: 'other' }) instanceof Error);
  device.keyPath = certPath;
  await assert.rejects(nodeLinkTransport(device), /证书和私钥/);
});

test('已绑定的明文平板写入当前指纹后按 WSS 重连，同一指纹不再停 App，保留身份和其他设置', async t => {
  const dir = await mkdtemp(join(import.meta.dirname, '.guest-tls-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const device = new AndroidDevice(dir, 18789, true), pin = 'ab'.repeat(32);
  device.link = { connection: { tlsFingerprint: pin } };
  device.enrolled = true;
  device.life = new AbortController();
  const file = join(dir, 'shared_prefs/openclaw.node.xml');
  await mkdir(join(dir, 'shared_prefs'));
  await writeFile(file, '<map>\n<string name="node.displayName">saved</string>\n</map>');
  let stops = 0;
  device.privateAdb = async ([shell, cmd, action]) => {
    assert.equal(shell, 'shell');
    if (cmd === 'am' && action === 'force-stop') { stops++; return; }
    if (cmd === 'am' || cmd === 'run-as') return;
    const prefix = 'run-as ' + appPackage + ' ';
    assert.ok(cmd.startsWith(prefix));
    return execFileSync('sh', ['-c', cmd.slice(prefix.length)], { cwd: dir });
  };
  await device.prepareConnection(device.life.signal);
  await device.prepareConnection(device.life.signal);
  assert.equal(stops, 1);
  const xml = await readFile(file, 'utf8');
  assert.ok(xml.includes('<string name="gateway.tls.manual|127.0.0.1|18789">' + pin + '</string>'));
  assert.ok(xml.includes('>saved<'));
  // Capture the real adb argv and stdin without booting or contacting a device.
  device.adb = join(dir, 'adb');
  device.env = { ...device.env, TEST_ADB_ARGS: join(dir, 'args'), TEST_ADB_INPUT: join(dir, 'input') };
  await writeFile(device.adb, '#!/bin/sh\nprintf "%s\\n" "$@" > "$TEST_ADB_ARGS"\ncat > "$TEST_ADB_INPUT"\n', { mode: 0o700 });
  for (const token of ['limited-test-ticket', undefined]) {
    await device.connectApp(token);
    const args = await readFile(device.env.TEST_ADB_ARGS, 'utf8');
    assert.match(args, /--es host 127\.0\.0\.1 --ei port 18789 --ez tls true/);
    assert.equal(args.includes('--es bootstrapToken'), !!token);
    assert.doesNotMatch(args, /limited-test-ticket/);
    assert.equal(await readFile(device.env.TEST_ADB_INPUT, 'utf8'), (token ?? '') + '\n');
  }
});

test('上游 WSS 按指纹信任不含本机地址的网关自签证书，换了证书就拒绝', async t => {
  const { WebSocket, WebSocketServer } = await import('openclaw/plugin-sdk/websocket-runtime');
  const dir = await mkdtemp(join(import.meta.dirname, '.tls-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const make = (name, cn = 'openclaw-gateway') => {
    const certPath = join(dir, name + '-cert.pem'), keyPath = join(dir, name + '-key.pem');
    // Same shape as the gateway's autoGenerate certificate: CN only, no IP or DNS names.
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-subj', '/CN=' + cn, '-out', certPath, '-keyout', keyPath], { stdio: 'ignore' });
    return { certPath, keyPath };
  };
  const gateway = make('gateway'), other = make('other', 'other-gateway');
  const server = createHttpsServer({ cert: await readFile(gateway.certPath), key: await readFile(gateway.keyPath) });
  const wss = new WebSocketServer({ server });
  t.after(() => wss.close());
  // Exercise the real HTTPS agent, TLS handshake and WS upgrade without binding a TCP port.
  function proxyAgent() {
    const [socket, peer] = duplexPair();
    server.emit('connection', peer);
    t.after(() => { socket.destroy(); peer.destroy(); });
    return new HttpsAgent({ socket });
  }
  const port = 18789;

  const transport = await nodeLinkTransport(new AndroidDevice(dir, port, true, gateway.certPath, gateway.keyPath));
  // The gateway proxy swaps in its own agent, dropping any TLS settings carried on ours.
  const proxied = { ...transport, agent: proxyAgent() };
  const ok = openUpstream(WebSocket, proxied);
  t.after(() => { ok.terminate(); transport.agent.destroy(); proxied.agent.destroy(); });
  await once(ok, 'open');

  // Both certificates pass the trust chain, so only the fingerprint check can reject.
  const pinned = await nodeLinkTransport(new AndroidDevice(dir, port, true, other.certPath, other.keyPath));
  const wrong = { ...pinned, agent: proxyAgent(),
    upstreamTls: { ...pinned.upstreamTls, ca: [await readFile(gateway.certPath), await readFile(other.certPath)] } };
  const bad = openUpstream(WebSocket, wrong);
  t.after(() => { bad.terminate(); pinned.agent.destroy(); wrong.agent.destroy(); });
  const error = await new Promise((resolve, reject) => {
    bad.once('open', () => reject(Error('换了证书仍然连上了')));
    bad.once('error', resolve);
  });
  assert.match(error.message, /本机网关证书不匹配/);
});
