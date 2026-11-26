// Preloaded only in the isolated CLI subprocess. Run the installed gateway's
// agent method and embedded harness; carry gateway frames in memory and return
// a deterministic model response listing the tablet tools it actually received.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { Phone } from '../lib/control.js';
import { checkSessionPolicy } from '../lib/session-policy.js';
import { clientError, handleLocal } from '../lib/transport.js';

const config = JSON.parse(readFileSync(process.env.OPENCLAW_CONFIG_PATH, 'utf8'));
const requireHost = createRequire(import.meta.resolve('openclaw/plugin-sdk/plugin-runtime'));
// Keep the private socket in memory too. Both the tool and the service execute
// their normal authority checks; status on an idle tablet needs no emulator.
const service = new Phone({}, () => {}, { confirmed: false });
const requestHttp = http.request;
http.request = function (options, callback) {
  if (options.socketPath !== join(process.env.OPENCLAW_STATE_DIR, 'vivic-phone', 'control.sock'))
    return requestHttp.apply(this, arguments);
  return new Writable({ write(bytes, _encoding, done) {
    void (async () => {
      let result, statusCode = 200;
      try { result = await handleLocal(service, JSON.parse(bytes), () => {}, () => checkSessionPolicy(config)); }
      catch (error) { result = clientError(error); statusCode = 409; }
      const response = Readable.from([Buffer.from(JSON.stringify(result))]);
      response.statusCode = statusCode;
      callback(response);
    })().then(() => done(), done);
  } });
};
syncBuiltinESMExports();

const modelFetch = async (url, init) => {
  assert.equal(String(url), 'http://127.0.0.1:15499/v1/chat/completions');
  const request = await new Response(init.body).json();
  const tools = request.tools.map(tool => tool.function.name).filter(name => name.startsWith('vivic_')).sort();
  const reply = request.messages.findLast(message => message.role === 'tool');
  const askStatus = !reply && tools.includes('vivic_phone_task');
  const delta = askStatus ? { role: 'assistant', tool_calls: [{ index: 0, id: 'tablet-status', type: 'function',
    function: { name: 'vivic_phone_task', arguments: '{"action":"status"}' } }] } :
    { role: 'assistant', content: JSON.stringify({ tools, result: reply?.content }) };
  const chunk = { id: 'test', object: 'chat.completion.chunk', model: 'test', created: 1,
    choices: [{ index: 0, delta, finish_reason: askStatus ? 'tool_calls' : 'stop' }] };
  return new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
};
globalThis.fetch = requireHost('undici').fetch = modelFetch;

async function runAgent(client, req, respond) {
  const { hostExport } = await import('./host-scope.mjs');
  const { setRuntimeConfigSnapshot } = await import('openclaw/plugin-sdk/runtime-config-snapshot');
  const acquireLock = await hostExport('gateway-lock', 'acquireGatewayLock');
  const lock = await acquireLock({ port: 18789 });
  try {
    setRuntimeConfigSnapshot(config);
    const publish = await hostExport('prepared-model-runtime', 'refreshPreparedModelRuntimeSnapshots');
    await publish(config, { gatewayLifecycle: true, startup: true, catalogMode: 'static', allowGatewaySubagentBinding: true });
    const chatState = await hostExport('server-chat-state', 'createChatRunState');
    const context = { getRuntimeConfig: () => config, resolveGatewayContext: () => context,
      trackExecution: run => run(), dedupe: new Map(), agentRunSeq: new Map(), chatRunState: chatState(),
      deps: {}, logGateway: console, addChatRun() {}, removeChatRun() {}, registerToolEventRecipient() {},
      broadcast() {}, broadcastToConnIds() {}, nodeSendToSession() {}, getSessionEventSubscriberConnIds: () => new Set() };
    const bindHost = await hostExport('legacy-sdk-resource-host', 'bindLegacyPluginSdkResourceHost');
    const resourceHost = await hostExport('legacy-sdk-resource-host', 'getLegacyPluginSdkResourceHost');
    bindHost(context.resolveGatewayContext, resourceHost());
    const handleRequest = await hostExport('server-methods', 'handleGatewayRequest');
    const scope = { context, client, resolveGatewayContext: context.resolveGatewayContext,
      hasCurrentClientAuthority: () => true, isWebchatConnect: () => false };
    // Admission returns before execution. Keep the host and lock through the final response.
    const { promise, resolve } = Promise.withResolvers();
    await handleRequest({ ...scope, req, respond(ok, result, error) {
      respond(ok, result, error);
      if (!ok || result?.status !== 'accepted') resolve();
    } });
    await promise;
  } finally { await lock?.release(); }
}

class GatewayWire extends EventEmitter {
  static OPEN = 1;
  readyState = GatewayWire.OPEN;
  constructor() {
    super();
    setImmediate(() => {
      this.emit('open');
      this.frame({ type: 'event', event: 'connect.challenge', payload: { nonce: randomUUID(), ts: Date.now() } });
    });
  }
  frame(value) { this.emit('message', Buffer.from(JSON.stringify(value))); }
  close() { this.readyState = 3; this.emit('close', 1000, Buffer.alloc(0)); }
  terminate() { this.close(); }
  send(data, callback) {
    const req = JSON.parse(data);
    const respond = (ok, payload, error) => this.frame({ type: 'res', id: req.id, ok, payload, error });
    callback?.();
    if (req.method === 'connect') {
      const params = req.params;
      assert.equal(params.auth.token, config.gateway.auth.token);
      this.client = { connId: randomUUID(), connect: params, usesSharedGatewayAuth: true,
        authPolicy: { authMethod: 'token' }, internal: { authenticatedOperator: true, operatorRoleActor: { kind: 'system' } },
        connectionSignal: new AbortController().signal };
      setImmediate(() => respond(true, { type: 'hello-ok', protocol: params.maxProtocol,
        server: { version: 'test', connId: this.client.connId }, features: { methods: ['agent'], events: [], capabilities: ['agent-session-id-create-v1'] },
        snapshot: {}, policy: { tickIntervalMs: 30000 } }));
    } else {
      assert.equal(req.method, 'agent');
      void runAgent(this.client, req, respond).catch(error => respond(false, undefined, { code: 'UNAVAILABLE', message: error.message }));
    }
  }
}

const websocket = join(dirname(requireHost.resolve('ws/package.json')), 'lib', 'websocket.js');
requireHost(websocket);
requireHost.cache[websocket].exports = GatewayWire;
