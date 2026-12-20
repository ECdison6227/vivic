import '../../../test/fixtures/local-http.mjs';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer, get } from 'node:http';
import test from 'node:test';
import { WebSocket } from 'openclaw/plugin-sdk/websocket-runtime';
import { isAllowedHttpPath as clientAllows, RelayClient } from '../lib/client.js';
import { isAllowedHttpPath as serverAllows, isBlockedResponseContentType } from '../../../services/vivic-relay/src/protocol.ts';
import { createRelayServer } from '../../../services/vivic-relay/src/relay.ts';

test('公网中继和本机插件的路径白名单表达式逐字一致', () => {
  function expression(file) {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8');
    const match = /^const ALLOWED_HTTP_PATH_RE = (.+);$/m.exec(source);
    assert.ok(match, file);
    return match[1];
  }
  assert.equal(expression('../lib/client.js'), expression('../../../services/vivic-relay/src/protocol.ts'));
});

test('双端只转发白名单路径，查询参数保留，拒绝上级目录', () => {
  for (const allow of [clientAllows, serverAllows]) {
    for (const path of [
      '/__openclaw__/assistant-media?ticket=abc', '/__openclaw__/assistant-media/clip?name=../demo',
      '/api/chat/media/1', '/api/artifacts/download/2', '/health', '/healthz',
    ]) assert.equal(allow(path), true, path);
    for (const path of [
      '/__openclaw__/assistant-media/../etc', '/__openclaw__/assistant-media/nested/%2e%2e/file',
      '/__openclaw__/assistant-media/..%2fetc', '/__openclaw__/assistant-media/..#fragment',
      '/__openclaw__/assistant-media-file',
      '/__openclaw__/other', '/', '/vivic-phone', '/vivic-phone/legacy',
    ]) assert.equal(allow(path), false, path);
  }
});

test('允许媒体路由后仍拦截主动内容的响应类型', () => {
  for (const type of ['text/html; charset=utf-8', 'image/svg+xml', 'application/javascript', 'text/javascript']) {
    assert.equal(isBlockedResponseContentType(type), true);
  }
  assert.equal(isBlockedResponseContentType('audio/mpeg'), false);
});

test('公网入口经真实隧道原样转发媒体查询，并在转发前拒绝上级目录', { timeout: 10_000 }, async t => {
  const host = '127.0.0.1';
  const logger = { info() {}, warn() {}, error() {} };
  const received = [];
  const gateway = createServer((req, res) => {
    received.push(req.url);
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(req.url);
  });
  gateway.listen(0, host);
  await once(gateway, 'listening');
  let relay, client;
  t.after(async () => {
    await client?.stop();
    await relay?.close();
    await new Promise(resolve => gateway.close(resolve));
  });
  relay = await createRelayServer({ host, port: 0, publicOrigin: 'ws://' + host, publicPrefix: '/r', logger });
  const tunnelId = 'mediatest001';
  const publicBaseUrl = `ws://${host}:${relay.port}/r`;
  const ready = Promise.withResolvers();
  client = new RelayClient({
    WebSocketImpl: WebSocket, relayUrl: publicBaseUrl + '/_tunnel', publicBaseUrl, tunnelId,
    secret: 'assistant-media-test'.repeat(2), localPort: gateway.address().port, logger,
    onStatusChange: status => { if (status.connected) ready.resolve(); },
  });
  client.start();
  await ready.promise;
  const forwarded = [];
  client.tunnelWs.on('message', data => {
    const message = JSON.parse(data.toString());
    if (message.type === 'http_req') forwarded.push(message.path);
  });

  async function request(target) {
    // http.get's path option preserves the request target, including literal dot segments.
    const req = get({ host, port: relay.port, path: '/r/' + tunnelId + target, signal: t.signal });
    const [res] = await once(req, 'response');
    const chunks = [];
    for await (const chunk of res) chunks.push(chunk);
    return { status: res.statusCode, body: Buffer.concat(chunks).toString() };
  }
  const media = '/__openclaw__/assistant-media';
  const allowed = media + '?ticket=abc&foo=bar';
  assert.deepEqual(await request(allowed), { status: 200, body: allowed });
  assert.deepEqual(forwarded, [allowed]);
  assert.deepEqual(received, [allowed]);
  for (const suffix of ['/../healthz', '/%2e%2e/healthz', '/nested/../clip']) {
    const response = await request(media + suffix);
    assert.ok([403, 404].includes(response.status), suffix);
    assert.deepEqual(forwarded, [allowed], suffix);
    assert.deepEqual(received, [allowed], suffix);
  }
});
