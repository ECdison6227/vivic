import test from 'node:test';
import assert from 'node:assert/strict';
import { HomeGateway, registerMethods } from '../lib/gateway.js';
import { LinkUnfurler } from '../lib/link-unfurl.js';
import { hostFunction } from '../test-support/host.mjs';
import { dispatchGatewayMethod } from 'openclaw/plugin-sdk/gateway-method-runtime';
import { vivicProvider } from '../../voice/src/provider.js';

const phone = 'a'.repeat(64);
const client = {
  connId: 'phone-conn', connect: { device: { id: phone }, role: 'operator', scopes: ['operator.write'],
    client: { id: 'openclaw-android' } }, internal: { authenticatedOperator: true },
};
const secret = 'must-never-leave-host';
const speakers = ['female_vv', 'female_xiaohe_taiwan', 'female_shuangkuaisisi', 'male_m191', 'male_wennuanahu',
  'male_shaonianzixin'].map(value => 'multi_' + value + '_v3_uranus_bigtts');
const endpoint = 'https://tools.example/mcp';
const ok = payload => ({ ok: true, payload });
const invalid = response => assert.equal(response?.error?.code, 'INVALID_REQUEST');

function fixture(t, { config = {}, hash = 'snapshot', dispatch, optional = {} } = {}) {
  const home = new HomeGateway({ pairedDeviceId: phone, tvs: [] }, { registeredTvs: () => [], close() {} });
  home.links = new LinkUnfurler({
    lookup: async host => [{ address: host === 'blocked.example' ? '192.168.0.1' : '8.8.8.8', family: 4 }],
    fetch: async () => new Response('<title>新闻</title>', { headers: { 'content-type': 'text/html' } }),
  });
  t.after(() => home.close());
  const calls = [], methods = new Map(), scopes = new Map();
  registerMethods({ registerGatewayMethod(name, handler, { scope }) {
    methods.set(name, handler);
    scopes.set(name, scope);
  } }, () => home, dispatch ?? (async (method, params) => {
    calls.push({ method, params });
    if (method === 'config.get') return ok({ config, hash, env: { secret } });
    if (method === 'config.patch') return ok({ ok: true, config, secret });
    if (optional[method]) return ok(optional[method]);
    throw Error(secret);
  }));
  async function request(name, params = {}, who = client, context = {}) {
    let result;
    await methods.get('vivic.' + name)({ client: who, params, context, respond(success, payload, error) {
      result = success ? payload : { error };
    } });
    assert.doesNotMatch(JSON.stringify(result), new RegExp(secret));
    return result;
  }
  return { calls, request, home, methods, scopes };
}

test('移动端入口均先验主人、拒绝合成身份及额外字段，不向手机开放配置方法', async t => {
  const f = fixture(t);
  for (const name of ['meeting.live.start', 'meeting.live.audio', 'meeting.live.control', 'meeting.live.stop', 'voice.prefs.get', 'voice.prefs.set',
    'mcp.list', 'mcp.add', 'mcp.remove', 'link.unfurl', 'meeting.todo.toggle']) {
    for (const who of [{ ...client, connect: { ...client.connect, device: { id: 'other' } } },
      { ...client, internal: { authenticatedOperator: true, syntheticClient: true } }, { ...client, invalidated: true }]) {
      assert.equal((await f.request(name, { raw: 'x' }, who)).error.code, 'FORBIDDEN');
    }
    invalid(await f.request(name, { raw: 'x', baseHash: 'fake' }));
    invalid(await f.request(name, []));
  }
  assert.equal(f.methods.has('config.patch'), false);
  assert.equal(f.calls.length, 0);
  assert.equal((await f.request('link.unfurl', { url: endpoint })).title, '新闻');
});

test('音色读取默认只返回三款主力音色和两项偏好，忽略非法旧值及密钥', async t => {
  const vivic = { speaker: speakers[2], cards: false, apiKey: secret, key: secret };
  const { request } = fixture(t, { config: { talk: { realtime: { providers: { vivic } } }, env: { secret } } });
  const prefs = await request('voice.prefs.get');
  assert.deepEqual(prefs, { speaker: speakers[2], cards: false,
    voices: [
      { id: speakers[0], label: 'vivi', desc: '温和女声' },
      { id: speakers[2], label: '思思', desc: '干练女声' },
      { id: speakers[3], label: '云舟', desc: '沉稳男声' },
    ] });
  vivic.speaker = secret;
  vivic.cards = secret;
  prefs.voices[0].id = secret;
  const defaults = await request('voice.prefs.get');
  assert.equal(defaults.speaker, speakers[0]);
  assert.equal(defaults.cards, true);
});

test('音色设置严格验类型、逐款校验，只补传入字段并带原始版本', async t => {
  const { calls, request } = fixture(t);
  for (const p of [{}, { cards: 1 }, { cards: 'false' }, { cards: null }, { speaker: 'vivi' }, { speaker: speakers[0] + ' ' },
    { speaker: 'zh_female_vv_uranus_bigtts' }, { speaker: {} }, { speaker: null }, { speaker: speakers[0], apiKey: secret }]) {
    invalid(await request('voice.prefs.set', p));
  }
  assert.deepEqual(calls, []);
  for (const vivic of [...speakers.map(speaker => ({ speaker })), { cards: false }, { speaker: speakers[0], cards: true }]) {
    assert.deepEqual(await request('voice.prefs.set', vivic), { ok: true });
    const patch = vivic.speaker ? { speaker: vivic.speaker, speakerId: null, ...vivic } : vivic;
    assert.deepEqual(calls.splice(0), [
      { method: 'config.get', params: {} },
      { method: 'config.patch', params: { baseHash: 'snapshot', response: 'summary',
        raw: JSON.stringify({ talk: { realtime: { providers: { vivic: patch } } } }) } },
    ]);
  }
});

test('原版宿主对通话音色和卡片开关的变更不要求重启网关', async () => {
  const plan = await hostFunction('config-reload-plan', 'buildGatewayReloadPlan');
  const result = plan(['talk.realtime.providers.vivic.speaker', 'talk.realtime.providers.vivic.speakerId', 'talk.realtime.providers.vivic.cards']);
  assert.equal(result.restartGateway, false);
  assert.deepEqual(result.hotReasons, []);
  const mcp = plan(['mcp.servers.x']);
  assert.equal(mcp.restartGateway, false);
  assert.equal(mcp.disposeMcpRuntimes, true);
  assert.deepEqual(mcp.hotReasons, ['mcp.servers.x']);
});

test('MCP 禁止本地命令、非 HTTPS、私网、鉴权注入及危险标识', async t => {
  const { calls, request } = fixture(t);
  const server = { id: 'my-tools', url: endpoint };
  for (const id of ['a', 'A1', '_ab', '../ab', 'a.b', 'a'.repeat(41), 'constructor', 'prototype', '__proto__', null]) {
    invalid(await request('mcp.add', { ...server, id }));
    invalid(await request('mcp.remove', { id }));
  }
  for (const extra of [{ transport: 'stdio' }, { command: 'test' }, { env: {} }, { args: [] }, { headers: {} },
    { url: 'http://tools.example' }, { url: 'https://blocked.example' }, { url: 'https://[::ffff:127.0.0.1]' },
    { url: 'https://169.254.169.254' }, { url: 'https://me:pw@tools.example' }, { url: 'https://metadata.google.internal' },
    { url: 'https://tools.example/${AUTH_TOKEN}' }, { name: '${ENV}' }, { transport: 'ws' },
    { authHeaderValue: 'key' }, { authHeaderName: 'Authorization' }, { authHeaderName: 'Cookie', authHeaderValue: 'a' },
    { authHeaderName: 'X-API-Key', authHeaderValue: '\nX: hi' }, { authHeaderName: 'X-API-Key', authHeaderValue: '${ENV}' }]) {
    invalid(await request('mcp.add', { ...server, ...extra }));
  }
  assert.equal(calls.length, 0);
});

test('MCP 新增只写目标路径，删除用 null 和精确 replacePaths，拒绝覆盖和删除 stdio', async t => {
  const servers = { local: { transport: 'stdio', command: secret }, other: { url: endpoint, headers: { Authorization: secret } } };
  const { calls, request } = fixture(t, { config: { mcp: { servers } } });
  for (const transport of ['sse', 'http', 'streamable-http']) {
    const authHeaderName = transport === 'sse' ? 'X-API-Key' : 'Authorization';
    assert.deepEqual(await request('mcp.add', { id: 'my-tools', name: '我的工具', transport, url: endpoint,
      authHeaderName, authHeaderValue: secret }), { ok: true });
    const [get, patch] = calls.splice(0);
    assert.equal(get.method, 'config.get');
    assert.equal(patch.method, 'config.patch');
    assert.equal(patch.params.baseHash, 'snapshot');
    assert.deepEqual(JSON.parse(patch.params.raw), { mcp: { servers: { 'my-tools': {
      name: '我的工具', url: endpoint, transport: transport === 'sse' ? 'sse' : 'streamable-http', headers: { [authHeaderName]: secret },
    } } } });
  }
  assert.deepEqual(await request('mcp.remove', { id: 'other' }), { ok: true });
  assert.deepEqual(calls.splice(0).at(-1), { method: 'config.patch', params: {
    raw: '{"mcp":{"servers":{"other":null}}}', baseHash: 'snapshot', response: 'summary', replacePaths: ['mcp.servers.other'],
  } });
  invalid(await request('mcp.remove', { id: 'local' }));
  for (const id of ['local', 'other']) invalid(await request('mcp.add', { id, url: endpoint }));
  assert.ok(calls.every(c => c.method === 'config.get'));
});

test('MCP 列表按服务数有效工具，忽略敏感路径、命令、环境变量和原始报错，缺插件仍可读', async t => {
  const config = { mcp: { servers: {
    local: { command: secret, env: { secret } },
    good: { name: '服务', url: endpoint + '?token=' + secret, headers: { Authorization: 'Bearer ' + secret } },
    broken: { name: secret, url: endpoint + '/' + secret, headers: { 'X-API-Key': secret }, transport: 'sse' },
    hidden: { url: 'https://user:' + secret + '@tools.example', name: '${TOKEN}' },
  } } };
  const optional = { 'plugins.list': { plugins: [{ id: 'broken', status: 'error', error: secret }] },
    'tools.effective': { groups: [{ tools: [{ mcpServer: 'good', description: secret }, { mcpServer: 'good', deniedBySession: true }] }] } };
  const { request, calls } = fixture(t, { config, optional });
  const { servers, presets } = await request('mcp.list');
  assert.deepEqual(calls.map(c => c.method), ['config.get', 'tools.effective']);
  assert.deepEqual(servers[0], { id: 'good', name: '服务', transport: 'streamable-http', url: endpoint,
    hasAuthHeader: true, toolCount: 1, status: 'ready', errorHint: null });
  assert.equal(servers[1].status, 'unknown');
  assert.equal(servers[1].hasAuthHeader, true);
  assert.equal(servers[2].url, '');
  assert.ok(presets.length);
  assert.equal(servers.length, 3);
  const fallback = await fixture(t, { config }).request('mcp.list');
  assert.equal(fallback.servers[0].status, 'unknown');
  assert.equal(fallback.servers[0].toolCount, 0);
});

test('版本缺失、写冲突和请求撤权都失败关闭，不透传宿主报错和配置', async t => {
  const missing = fixture(t, { hash: null, config: { mcp: { servers: { existing: { url: endpoint } } } } });
  for (const [name, p] of [['voice.prefs.set', { cards: true }], ['mcp.add', { id: 'ab', url: endpoint }], ['mcp.remove', { id: 'existing' }]]) {
    assert.equal((await missing.request(name, p)).error.code, 'UNAVAILABLE');
  }
  assert.ok(missing.calls.every(c => c.method === 'config.get'));
  const who = structuredClone(client);
  const denied = fixture(t, { dispatch: async method => {
    if (method === 'config.get') return ok({ hash: 'stale', config: {} });
    return { ok: false, error: { message: secret } };
  } });
  assert.equal((await denied.request('voice.prefs.set', { cards: true })).error.code, 'UNAVAILABLE');
  let count = 0;
  const lost = fixture(t, { dispatch: async () => { count++; who.invalidated = true; return ok({ hash: 'abc' }); } });
  assert.equal((await lost.request('voice.prefs.set', { cards: true }, who)).error.code, 'FORBIDDEN');
  assert.equal(count, 1);
});

test('真实宿主进程内分发保持原连接权限，普通写权限不能直接取得配置管理权', async t => {
  const withScope = await hostFunction('gateway-request-scope', 'withPluginRuntimeGatewayRequestScope');
  const createRegistry = await hostFunction('server-methods', 'createRequestGatewayMethodRegistry');
  let patches = 0;
  const registry = createRegistry({
    'config.get': ({ respond }) => respond(true, { hash: 'current', config: {} }),
    'config.patch': ({ respond }) => { patches++; respond(true, { ok: true }); },
  });
  const context = { trackExecution: fn => fn(), getRuntimeConfig: () => ({}), getGatewayMethodRegistry: () => registry };
  const f = fixture(t, { dispatch: dispatchGatewayMethod });
  const run = who => withScope({ pluginId: 'vivic-home', gatewayMethodDispatchAllowed: true, context, client: who,
    isWebchatConnect: () => false }, () => f.request('voice.prefs.set', { cards: true }, who, context));
  const result = await run(client);
  assert.ok(result.error);
  assert.equal(patches, 0);
  const admin = { ...client, connect: { ...client.connect, scopes: ['operator.admin'] } };
  assert.deepEqual(await run(admin), { ok: true });
  assert.equal(patches, 1);
});

test('真实宿主在配置写入口检查管理员权限，普通设备不能进入处理函数', async t => {
  const [empty, install, describe, createRegistry, withScope] = await Promise.all([
    hostFunction('registry-empty', 'createEmptyPluginRegistry'), hostFunction('runtime', 'setActivePluginRegistry'),
    hostFunction('descriptor', 'createPluginGatewayMethodDescriptor'),
    hostFunction('server-methods', 'createRequestGatewayMethodRegistry'),
    hostFunction('gateway-request-scope', 'withPluginRuntimeGatewayRequestScope'),
  ]);
  const plugins = empty(), entered = [];
  const { scopes } = fixture(t);
  const names = ['vivic.voice.prefs.set', 'vivic.mcp.add', 'vivic.mcp.remove'];
  for (const name of names) {
    const handler = ({ respond }) => { entered.push(name); respond(true, { ok: true }); };
    plugins.gatewayHandlers[name] = handler;
    plugins.gatewayMethodDescriptors.push(describe({ name, handler, scope: scopes.get(name), pluginId: 'vivic-home' }));
  }
  install(plugins);
  t.after(() => install(empty()));
  const registry = createRegistry();
  const context = { trackExecution: fn => fn(), getRuntimeConfig: () => ({}), getGatewayMethodRegistry: () => registry };
  const run = (name, who) => withScope({ pluginId: 'vivic-home', gatewayMethodDispatchAllowed: true, context, client: who,
    isWebchatConnect: () => false }, () => dispatchGatewayMethod(name, {}));
  for (const name of names) {
    const result = await run(name, client);
    assert.equal(result.ok, false);
    assert.match(result.error.message, /operator\.admin/);
  }
  assert.deepEqual(entered, []);
  const admin = { ...client, connect: { ...client.connect, scopes: ['operator.admin'] } };
  for (const name of names) assert.equal((await run(name, admin)).ok, true);
  assert.deepEqual(entered, names);
});

test('手机读取与真实语音插件一致，旧 speakerId 不阻止切换，单改卡片不影响音色', async t => {
  const vivic = {};
  const config = { talk: { realtime: { providers: { vivic } } },
    plugins: { entries: { 'vivic-voice': { config: { speaker: speakers[3], cards: false } } } } };
  const { request, calls } = fixture(t, { config });
  const compare = async () => {
    const result = await request('voice.prefs.get');
    const expected = vivicProvider.resolveConfig({ cfg: config, rawConfig: vivic });
    assert.equal(result.speaker, expected.speaker);
    assert.equal(result.cards, expected.cards);
  };
  await compare();
  Object.assign(vivic, { speaker: speakers[2], cards: true });
  await compare();
  vivic.speakerId = ' ' + speakers[1] + ' ';
  await compare();
  await request('voice.prefs.set', { cards: false });
  const patch = () => JSON.parse(calls.at(-1).params.raw).talk.realtime.providers.vivic;
  assert.deepEqual(patch(), { cards: false });
  await request('voice.prefs.set', { speaker: speakers[5] });
  assert.deepEqual(patch(), { speaker: speakers[5], speakerId: null });
  const merge = await hostFunction('merge-patch', 'applyMergePatch');
  const updated = merge(config, JSON.parse(calls.at(-1).params.raw));
  config.talk = updated.talk;
  const current = config.talk.realtime.providers.vivic;
  assert.equal(Object.hasOwn(current, 'speakerId'), false);
  assert.equal((await request('voice.prefs.get')).speaker, speakers[5]);
  assert.equal(vivicProvider.resolveConfig({ cfg: config, rawConfig: current }).speaker, speakers[5]);
});

test('MCP 删除不存在的服务不写配置，递归声明目标服务所有数组路径', async t => {
  const service = { url: endpoint, toolFilter: { include: ['read'], exclude: [] }, nested: { level: { values: [1, 2] } } };
  const { request, calls } = fixture(t, { config: { mcp: { servers: { remote: service, other: service } } } });
  assert.equal((await request('mcp.remove', { id: 'missing' })).error.code, 'NOT_FOUND');
  assert.deepEqual(calls.map(c => c.method), ['config.get']);
  assert.deepEqual(await request('mcp.remove', { id: 'remote' }), { ok: true });
  const collect = await hostFunction('patch-replace-paths', 'collectBaseArrayPaths');
  const path = 'mcp.servers.remote';
  assert.deepEqual(calls.at(-1).params.replacePaths, [path, ...collect(service, path)]);
  assert.deepEqual(JSON.parse(calls.at(-1).params.raw), { mcp: { servers: { remote: null } } });
});

test('MCP 脱敏地址、无效地址、同名插件与真实宿主警告分别判定，鉴权提示无敏感内容', async t => {
  const config = { mcp: { servers: {
    online: { url: '__OPENCLAW_REDACTED__' }, invalid: { url: 'not a url' }, pending: { url: '__OPENCLAW_REDACTED__' },
    auth: { url: endpoint }, probe: { url: endpoint, probe: { ok: false, error: { statusCode: 401, message: secret } } },
    badkey: { url: endpoint }, down: { url: endpoint }, stopped: { enabled: false, url: endpoint, error: '401' },
  } } };
  const optional = { 'plugins.list': { plugins: [{ id: 'online', status: 'error', error: secret }] },
    'tools.effective': { tools: ['online', 'invalid', 'auth'].map(mcpServer => ({ mcpServer })), notices: [
      { id: 'mcp-server-diagnostic:auth', severity: 'warning', servers: ['auth'], message: 'HTTP 401 Unauthorized ' + secret },
      { severity: 'error', servers: ['badkey'], message: '鉴权失败 ' + secret },
      { severity: 'error', servers: ['down'], message: secret },
      { severity: 'info', servers: ['pending'], message: 'Not yet listed' },
    ] } };
  const { servers } = await fixture(t, { config, optional }).request('mcp.list');
  assert.deepEqual(servers.map(x => x.status), ['ready', 'error', 'unknown', 'error', 'error', 'error', 'error', 'disabled']);
  assert.equal(servers[0].url, '');
  for (const i of [3, 4, 5]) assert.match(servers[i].errorHint, /401.*鉴权/);
  assert.doesNotMatch(servers[6].errorHint, /401/);
  assert.equal(servers[7].errorHint, null);
});
