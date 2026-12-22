import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import plugin, { registerHome } from '../index.js';
import { readConfig } from '../lib/config.js';
import { FileConverter } from '../lib/file-convert.js';
import { HomeGateway } from '../lib/gateway.js';
import { HomeStore } from '../lib/store.js';
import manifest from '../openclaw.plugin.json' with { type: 'json' };
import { hostFunction } from '../test-support/host.mjs';

const createGatewayEvents = await hostFunction('gateway-events','createPluginServiceGatewayEvents');

const phone = 'a'.repeat(64), other = 'b'.repeat(64);
const tv = '1'.repeat(64), tv2 = '2'.repeat(64), stranger = 'e'.repeat(64);
const directory = fileURLToPath(new URL('.', import.meta.url));
const defaultLan = {lanUrls:['wss://192.168.1.10:18789'],tlsFingerprintSha256:'aa'.repeat(32)};

function fixture(t, overrides = {}) {
  const root = mkdtempSync(join(directory, '.test-home-'));
  const methods = new Map(), policies = new Map(), hooks = new Map(), tools = new Map(), pushes = [], logs = [], broadcasts = [];
  const logger = Object.fromEntries(['debug','info','warn','error','trace'].map(l => [l, (...args) => logs.push(args)]));
  let service, rpcHook;
  const calls = [], devices = [
    {deviceId:phone,roles:['operator'],scopes:['operator.admin'],tokens:[{role:'operator',scopes:['operator.admin']}]},
    {deviceId:other,roles:['operator'],scopes:['operator.admin'],tokens:[{role:'operator',scopes:['operator.admin']}]},
  ];
  const online = new Map([tv,tv2].map(id => [id,{connId:'node-'+id,client:{connectionSignal:new AbortController().signal}}]));
  const context = {gatewayTlsFingerprint:'aa:'.repeat(31)+'aa',nodeRegistry:online,getRuntimeConfig:() => api.config};
  const phoneController = new AbortController();
  const pairUrl = 'wss://192.168.1.10:18789';
  const setupCode = Buffer.from(JSON.stringify({url:pairUrl,bootstrapToken:'test',tlsFingerprint:'aa'.repeat(32)})).toString('base64url');
  const api = { pluginConfig: { pairedDeviceId:phone, tvDeviceIds:[tv], ...overrides.config,
      push:{fcm:{serviceAccountPath:join(root,'missing-fcm.json')}} }, config: { gateway: { bind:'lan', port: 18789, tls: { enabled: true } } },
    runtime: { state: { resolveStateDir: () => root } }, logger,
    on(name, handler) { hooks.set(name,handler); },
    registerGatewayMethod(name, handler, { scope }) { methods.set(name, { handler, scope }); },
    registerTool(factory, options = {}) { tools.set(options.name ?? factory.name, factory); },
    registerNodeInvokePolicy(policy) {
      assert.deepEqual(policy.defaultPlatforms, ['android']);
      for (const command of policy.commands) policies.set(command, policy.handle);
    },
    registerService(record) { service = record; },
  };
  async function route(request, connId = 'connection') {
    return policies.get(request.command)({ client:{connId}, ...structuredClone(request), invokeNode: () => {
      pushes.push({ nodeId: request.nodeId, command: request.command, params: request.params });
      return overrides.nodeReply ? overrides.nodeReply(request) : { ok: true, payload:true };
    } });
  }
  const install = () => {
    registerHome(api, async (method, options, request, runtime) => {
      calls.push({method,request,scopes:runtime.scopes});
      if (method === 'device.pair.list') return {paired:structuredClone(devices)};
      if (method === 'device.pair.setupCode') return {access:'limited',setupCode,
        urlSource:'gateway.bind=lan',gatewayUrl:'wss://192.168.1.10:18789'};
      assert.equal(method, 'node.invoke');
      assert.equal(options.expectUrl, 'wss://127.0.0.1:18789');
      assert.deepEqual(runtime.scopes, ['operator.write']);
      const loopback = req => route(req,'local-cli-connection');
      return rpcHook ? rpcHook(request,loopback) : loopback(request);
    }, overrides.endpoints ?? (() => new Set(defaultLan.lanUrls)), async (method,request) => {
      assert.equal(method,'node.invoke');
      const result = rpcHook ? await rpcHook(request,route) : await route(request);
      return result.ok ? {ok:true,payload:result} : {ok:false,error:result};
    });
    const gatewayEvents = createGatewayEvents({
      pluginId: service.id, lease: { assertActive() {} }, broadcast: (...frame) => broadcasts.push(frame),
    });
    const beforeStart = logs.length;
    service.start({ config: api.config, logger, gatewayEvents });
    assert.deepEqual(logs.splice(beforeStart),[['未配置 FCM 服务帐号，安卓系统推送已关闭']]);
  };
  install();
  t.after(async () => { await service.stop(); rmSync(root, { recursive: true, force: true }); });
  async function request(device, name, params = {}, extra = {}) {
    const method = methods.get('vivic.' + name);
    const scopes = extra.connect?.scopes ?? ([tv, tv2].includes(device) ? ['operator.read','operator.write'] : ['operator.read','operator.write']);
    if (!scopes.includes(method.scope)) return { error: { code: 'FORBIDDEN' } };
    const client = { connId: 'connection', clientIp:'192.168.1.7', webSocket:{_socket:{remoteAddress:'::ffff:192.168.1.7'}},
      connectionSignal:phoneController.signal, connect: { role: 'operator', scopes, device: { id: device } },
      internal: { authenticatedOperator: true }, ...extra };
    let response;
    await method.handler({ client, context, params, respond(ok, value, error) { response = ok ? value : { error }; } });
    return response;
  }
  const storeDir = join(root, manifest.id);
  function query(sql) {
    const db = new DatabaseSync(join(storeDir, 'owner.sqlite'), { readOnly: true });
    try { return db.prepare(sql).all().map(r => ({ ...r })); } finally { db.close(); }
  }
  return { setupCode, phoneController, methods, policies, hooks, tools, pushes, logs, broadcasts, request, storeDir, query, route, calls, devices, context,
    intercept(fn) { rpcHook = fn; }, restart() { service.stop(); install(); },
  };
}

function missing(result) { assert.equal(result.error?.code, 'FORBIDDEN'); }
function ok(result) { assert.equal(result.ok, true); }
function databaseExcludes(dir, secrets) {
  for (const file of readdirSync(dir)) {
    const bytes = readFileSync(join(dir, file));
    for (const value of secrets) assert.equal(bytes.includes(Buffer.from(value)), false, '库文件含测试标记');
  }
}

test('网关启动触发转换容器清理，Docker 不可用不阻断家庭服务', async t => {
  const cleanup = t.mock.method(FileConverter.prototype, 'cleanupStale', async () => false);
  const f = fixture(t);
  await f.hooks.get('gateway_start')();
  assert.equal(cleanup.mock.callCount(), 1);
  assert.equal((await f.request(phone, 'tv.state.get')).tvId, tv);
});

test('插件入口、宿主权限与节点命令清单', t => {
  const f = fixture(t);
  assert.equal(plugin.id, 'vivic-home');
  assert.deepEqual([...f.hooks.keys()].sort(),['agent_end','gateway_start','message_received','reply_dispatch']);
  assert.deepEqual(manifest.contracts.gatewayMethodDispatch, ['authenticated-request']);
  assert.deepEqual(manifest.contracts.tools, [
    'vivic_set_timer', 'vivic_set_alarm', 'vivic_search_meetings', 'vivic_get_meeting',
    'vivic_tv_apps', 'vivic_tv_control', 'vivic_tv_screen', 'vivic_tv_click',
  ]);
  assert.deepEqual([...f.tools.keys()], [
    'vivic_set_timer', 'vivic_set_alarm', 'vivic_search_meetings', 'vivic_get_meeting',
    'vivic_tv_apps', 'vivic_tv_control', 'vivic_tv_screen', 'vivic_tv_click',
  ]);
  assert.deepEqual(Object.fromEntries([...f.methods].map(([k,v]) => [k,v.scope])), {
    'vivic.browser.handoff.frame':'operator.read', 'vivic.browser.handoff.takeover':'operator.write',
    'vivic.browser.handoff.input':'operator.write', 'vivic.browser.handoff.stop':'operator.write',
    'vivic.browser.handoff.guide':'operator.read',
    'vivic.context.update':'operator.write',
    'vivic.file.convert':'operator.write',
    'vivic.push.register':'operator.write', 'vivic.push.unregister':'operator.write',
    'vivic.tv.state.get':'operator.read',
    'vivic.tv.pair.create':'operator.write',
    'vivic.tv.pair.register':'operator.write', 'vivic.tv.pair.revoke':'operator.write',
    'vivic.tv.focus.report':'operator.read', 'vivic.tv.key':'operator.write', 'vivic.tv.text':'operator.write',
    'vivic.tv.media':'operator.write', 'vivic.tv.wifi.list':'operator.write', 'vivic.tv.wifi.join':'operator.write',
    'vivic.meeting.uploadChunk':'operator.write', 'vivic.meeting.transcribe':'operator.write',
    'vivic.meeting.resummarize':'operator.write',
    'vivic.meeting.live.segment':'operator.write', 'vivic.meeting.live.outline':'operator.write',
    'vivic.meeting.live.start':'operator.write', 'vivic.meeting.live.audio':'operator.write',
    'vivic.meeting.live.control':'operator.write',
    'vivic.meeting.live.stop':'operator.write', 'vivic.meeting.todo.toggle':'operator.write',
    'vivic.voice.prefs.get':'operator.read', 'vivic.voice.prefs.set':'operator.admin',
    'vivic.voice.sample':'operator.read',
    'vivic.memory.recent':'operator.read', 'vivic.memory.promote':'operator.write',
    'vivic.connectors.list':'operator.read',
    'vivic.mcp.list':'operator.read', 'vivic.mcp.add':'operator.admin', 'vivic.mcp.remove':'operator.admin',
    'vivic.link.unfurl':'operator.read',
    'vivic.meeting.save':'operator.write', 'vivic.meeting.list':'operator.read',
    'vivic.meeting.get':'operator.read', 'vivic.meeting.delete':'operator.write',
  });
  assert.deepEqual([...f.policies.keys()].sort(), [
    'vivic.alarm.set', 'vivic.timer.set',
    'vivic.tv.app.launch', 'vivic.tv.apps.list', 'vivic.tv.key', 'vivic.tv.media',
    'vivic.tv.screen.click', 'vivic.tv.screen.inspect', 'vivic.tv.screen.select', 'vivic.tv.screen.type',
    'vivic.tv.sleep', 'vivic.tv.text', 'vivic.tv.volume', 'vivic.tv.wifi.join', 'vivic.tv.wifi.list',
  ]);
});

test('上一版配置直接通过宿主校验并启动，只沿用明确标记的主人手机', async t => {
  const legacy = {users:[{id:'guest',owner:'true',pairedDeviceId:other},
    {id:'owner',owner:true,pairedDeviceId:phone,familyGroups:['家庭群'],familyContacts:['家人']}],
    notificationGroups:['工作群'],notificationContacts:['同事'],packages:{chat:['com.example.chat']},tvDeviceIds:[tv]};
  const parsed = plugin.configSchema.safeParse(legacy);
  assert.equal(parsed.success,true);
  const settings = readConfig(parsed.data);
  assert.deepEqual(Object.keys(settings).sort(),['pairedDeviceId','serviceAccountPath','tvs']);
  assert.equal(settings.pairedDeviceId,phone);
  assert.equal(readConfig({...legacy,pairedDeviceId:other}).pairedDeviceId,other);
  assert.equal(readConfig({users:[legacy.users[0]]}).pairedDeviceId,undefined);
  assert.equal(readConfig({users:[{owner:true,pairedDeviceId:{}}]}).pairedDeviceId,undefined);

  const f = fixture(t,{config:{pairedDeviceId:undefined,...parsed.data}});
  const params = {platform:'fcm',token:'owner-token'};
  ok(await f.request(phone,'push.register',params));
  missing(await f.request(other,'push.register',params));
  assert.equal(f.methods.has('vivic.inbox.ingest'),false);
});

test('手机推送登记按设备持久化，两种写方法都校验主人身份', async t => {
  const f = fixture(t);
  const params = {token:'私有登记地址',platform:'fcm'};
  const register = (device, p = params) => f.request(device,'push.register',p);
  for (const device of [tv,other,stranger]) {
    missing(await register(device));
    missing(await f.request(device,'push.unregister'));
  }
  for (const method of ['push.register','push.unregister']) {
    for (const extra of [{internal:{}},{internal:{authenticatedOperator:true,syntheticClient:true}},{invalidated:true}])
      missing(await f.request(phone,method,method.endsWith('.register') ? params : {},extra));
  }
  for (const p of [{}, {...params,token:'   '}, {...params,token:1}, {...params,token:'a'.repeat(4097)},
    {...params,platform:'apns'}, {...params,deviceId:other}]) assert.equal((await register(phone,p)).error.code,'INVALID_REQUEST');
  ok(await register(phone,{...params,token:'a'.repeat(4096)}));
  ok(await register(phone));
  f.restart();
  const rows = () => f.query('SELECT device_id,token FROM push_devices');
  assert.deepEqual(rows(),[{device_id:phone,token:params.token}]);
  missing(await f.request(other,'push.unregister'));
  assert.deepEqual(rows(),[{device_id:phone,token:params.token}]);
  ok(await f.request(phone,'push.unregister'));
  ok(await f.request(phone,'push.unregister'));
  assert.deepEqual(rows(),[]);
  assert.doesNotMatch(JSON.stringify(f.logs),/私有登记地址/);
});

test('手机换发推送地址后重新登记，网关重启仍只保留新地址', async t => {
  const f = fixture(t);
  for (const token of ['解绑前的地址','重新绑定后的地址'])
    ok(await f.request(phone,'push.register',{platform:'fcm',token}));
  f.restart();
  assert.deepEqual(f.query('SELECT device_id,token FROM push_devices'),
    [{device_id:phone,token:'重新绑定后的地址'}]);
});

test('只有登记的主人手机持有效管理员令牌才能签发电视设置码', async t => {
  const f = fixture(t);
  missing(await f.request(tv,'tv.pair.create'));
  missing(await f.request(other,'tv.pair.create'));
  const paired = f.devices.find(d=>d.deviceId===phone);
  paired.tokens[0].revokedAtMs = Date.now();
  missing(await f.request(phone,'tv.pair.create'));
  delete paired.tokens[0].revokedAtMs;
  assert.deepEqual(await f.request(phone,'tv.pair.create',{nonce:'qr-nonce'}),{
    setupCode:f.setupCode,url:'wss://192.168.1.10:18789',tlsFingerprintSha256:'aa'.repeat(32),
  });
  const issued = f.calls.filter(c=>c.method==='device.pair.setupCode');
  assert.deepEqual(issued,[{method:'device.pair.setupCode',request:{bootstrapProfile:'limited',includeQr:false},scopes:['operator.admin']}]);
  f.context.gatewayTlsFingerprint = undefined;
  assert.equal((await f.request(phone,'tv.pair.create')).error.code,'UNAVAILABLE');
});

test('登记电视焦点和失焦只广播当前 tvId 与白名单字段', async t => {
  const f = fixture(t,{config:{tvDeviceIds:[tv2]}});
  const values = [
    {fieldSeq:0,kind:'text'}, {fieldSeq:8,kind:'search',hint:'搜'.repeat(80)},
    {fieldSeq:9007199254740991,kind:'password',hint:''}, {fieldSeq:12,kind:'number'}, null,
  ];
  for (const focusField of values) ok(await f.request(tv2,'tv.focus.report',{focusField}));
  assert.deepEqual(f.broadcasts,values.map(focusField =>
    ['plugin.vivic-home.focus',{tvId:tv2,focusField},'operator.read']));
  assert.deepEqual(f.pushes,[]);
});

test('焦点上报拒绝非电视、冒用 tvId、输入内容和非法序号、类型与提示', async t => {
  const f = fixture(t);
  const field = {fieldSeq:3,kind:'text'};
  for (const id of [phone,stranger]) missing(await f.request(id,'tv.focus.report',{focusField:field}));
  const secret = '已经输入的私密文字';
  for (const params of [
    {}, null, {tvId:tv,focusField:field}, {focusField:null,text:secret},
    ...[true,[],{}, {kind:'text'}, {fieldSeq:0}, {...field,text:secret}, {...field,value:secret},
      {...field,kind:'email'}, {...field,fieldSeq:-1}, {...field,fieldSeq:1.5}, {...field,fieldSeq:'4'},
      {...field,fieldSeq:2**53}, {...field,hint:'字'.repeat(81)}, {...field,hint:null},
    ].map(focusField => ({focusField})),
  ]) {
    const result = await f.request(tv,'tv.focus.report',params);
    assert.equal(result.error.code,'INVALID');
    assert.ok(!result.error.message.includes(secret));
  }
  assert.deepEqual(f.broadcasts,[]);
  assert.deepEqual(f.logs,[]);
});

test('五个遥控方法定向透传且返回电视应答，包括 false、Wi-Fi 列表和原样的 fieldSeq', async t => {
  const networks = [{ssid:'家庭网络',signalDbm:-41,security:[2]}];
  const f = fixture(t,{config:{tvDeviceIds:[tv2]},nodeReply({command}) {
    if (command === 'vivic.tv.wifi.list') return {ok:true,payloadJSON:JSON.stringify(networks)};
    return {ok:true,payload:command !== 'vivic.tv.text'};
  }});
  const commands = [
    ['tv.key',{key:'mic',action:'down',repeat:0},true],
    ['tv.key',{key:'mic',action:'up',canceled:true},true],
    ['tv.key',{key:'back',action:'up',canceled:false},true],
    ['tv.key',{key:'volup',action:'up'},true],
    ['tv.text',{op:'set',text:' 原样文本 ',fieldSeq:0},false],
    ['tv.text',{op:'commit',text:'私密测试密码',fieldSeq:4294967297},false],
    ['tv.text',{op:'delete',text:'',fieldSeq:2},false],
    ['tv.media',{op:'seek',positionMs:0},true],
    ['tv.media',{op:'play'},true],['tv.media',{op:'pause'},true],
    ['tv.wifi.list',{},networks],
    ['tv.wifi.join',{ssid:' 家的网络 ',password:'无线测试密码'},true],
    ['tv.wifi.join',{ssid:'开放网络',password:''},true],
  ];
  for (const [name,body,reply] of commands) {
    assert.deepEqual(await f.request(phone,name,{tvId:tv2,...body}),reply);
  }
  assert.deepEqual(f.pushes,commands.map(([name,body]) => ({nodeId:tv2,command:'vivic.'+name,params:body})));
  assert.deepEqual(f.calls,[]);
  assert.deepEqual(f.logs,[]);
  assert.deepEqual(f.broadcasts,[]);
  databaseExcludes(f.storeDir,[' 原样文本 ','私密测试密码','无线测试密码']);
});

test('遥控校验手机身份、电视登记与在线连接，直接 node.invoke 无法绕过', async t => {
  const f = fixture(t);
  const body = {key:'home',action:'press'};
  const params = {tvId:tv,...body};
  missing(await f.request(stranger,'tv.key',params));
  missing(await f.request(tv,'tv.key',params));
  // Even if the host granted a TV write, the plugin must still reject its device identity.
  missing(await f.request(tv,'tv.key',params,{connect:{role:'operator',scopes:['operator.write'],device:{id:tv}}}));
  missing(await f.request(phone,'tv.key',{...params,tvId:stranger}));
  const direct = await f.policies.get('vivic.tv.key')({
    command:'vivic.tv.key',nodeId:tv,params:body,client:{scopes:['operator.admin']},invokeNode:assert.fail,
  });
  assert.equal(direct.code,'FORBIDDEN');
  let invokes = 0;
  f.intercept((req,route) => {
    invokes++;
    f.context.nodeRegistry.set(tv,{connId:'replacement'});
    return route(req);
  });
  f.context.nodeRegistry.delete(tv);
  assert.equal((await f.request(phone,'tv.key',params)).error.code,'UNAVAILABLE');
  assert.equal(invokes,0);
  f.context.nodeRegistry.set(tv,{connId:'original'});
  assert.equal((await f.request(phone,'tv.key',params)).error.code,'UNAVAILABLE');
  assert.equal(invokes,1);
  assert.deepEqual(f.pushes,[]);
});

test('遥控参数无效或多出字段时不投递；节点和分派抛出的错误都不回显秘密', async t => {
  const secret = '测试文本和无线密码不许出现在错误里';
  const f = fixture(t,{nodeReply:() => ({ok:false,code:'ERROR',message:secret,details:{password:secret}})});
  const invalid = [
    ['tv.key',{}],['tv.key',{key:'center',action:'press'}],['tv.key',{key:'up',action:'hold'}],
    ...['down','press'].map(action => ['tv.key',{key:'mic',action,canceled:false}]),
    ...['true',1,null].map(canceled => ['tv.key',{key:'mic',action:'up',canceled}]),
    ...[-1,1.5,2**31,'3'].map(repeat => ['tv.key',{key:'up',action:'down',repeat}]),
    ['tv.text',{op:'insert',text:secret,fieldSeq:0}],['tv.text',{op:'set',text:secret}],
    ['tv.text',{op:'delete',fieldSeq:1}],['tv.text',{op:'commit',text:secret,fieldSeq:-2}],
    ['tv.text',{op:'commit',text:secret,fieldSeq:1.5}],['tv.text',{op:'set',text:4,fieldSeq:1}],
    ['tv.media',{op:'seek'}],['tv.media',{op:'next'}],['tv.media',{op:'seek',positionMs:-1}],
    ['tv.wifi.list',{text:secret}],['tv.wifi.join',{ssid:'',password:secret}],
    ['tv.wifi.join',{ssid:'家'.repeat(11),password:secret}],['tv.wifi.join',{ssid:'home'}],
    ['tv.wifi.join',{ssid:'home',password:2}],['tv.wifi.join',{ssid:'home',password:secret,extra:secret}],
  ];
  for (const [name,body] of invalid) {
    const {error} = await f.request(phone,name,{tvId:tv,...body});
    assert.equal(error.code,'INVALID');
    assert.ok(!error.message.includes(secret));
  }
  assert.equal((await f.request(phone,'tv.key',{key:'back',action:'press'})).error.code,'INVALID');
  assert.deepEqual(f.pushes,[]);
  let policyReply;
  f.intercept(async (req,route) => policyReply = await route(req));
  const text = await f.request(phone,'tv.text',{tvId:tv,op:'commit',fieldSeq:1,text:secret});
  f.intercept(() => { throw Error(secret); });
  const wifi = await f.request(phone,'tv.wifi.join',{tvId:tv,ssid:'home',password:secret});
  assert.equal(text.error.code,'UNAVAILABLE');
  assert.equal(wifi.error.code,'UNAVAILABLE');
  assert.ok(!JSON.stringify([policyReply,text,wifi,f.logs,f.broadcasts]).includes(secret));
  databaseExcludes(f.storeDir,[secret]);
});

test('按键热路径没有 SQLite 操作，每次仅分派一次 node.invoke', async t => {
  const f = fixture(t);
  for (const method of ['exec','prepare']) t.mock.method(DatabaseSync.prototype,method,assert.fail);
  const params = {tvId:tv,key:'right',action:'press'};
  const samples = [];
  for (let i = 0; i < 2200; i++) {
    const start = performance.now();
    const result = await f.request(phone,'tv.key',params);
    if (i >= 200) samples.push(performance.now()-start);
    assert.equal(result,true);
  }
  samples.sort((a,b) => a-b);
  assert.equal(f.pushes.length,2200);
  assert.deepEqual(f.calls,[]);
  t.diagnostic('2000 次插件按键调用，内存节点替身，p50=' + samples[999].toFixed(3) +
    ' ms，p95=' + samples[1899].toFixed(3) + ' ms，p99=' + samples[1979].toFixed(3) + ' ms');
});

test('扫码后由目标电视首次有效上报转正，显式登记和正式撤销跨重启生效', async t => {
  const f = fixture(t,{config:{tvDeviceIds:[]}});
  const state = () => f.request(phone,'tv.state.get');
  const register = (device,id) => f.request(device,'tv.pair.register',{tvId:id});
  assert.equal((await state()).error.code,'NO_TV');
  for (const id of [null,'bad',phone]) {
    assert.equal((await register(phone,id)).error.code,'INVALID_REQUEST');
    assert.equal((await f.request(phone,'tv.pair.create',{tvId:id})).error.code,'INVALID_REQUEST');
  }
  missing(await register(other,tv));
  f.context.gatewayTlsFingerprint = undefined;
  assert.equal((await f.request(phone,'tv.pair.create',{tvId:tv})).error.code,'UNAVAILABLE');
  assert.equal((await state()).error.code,'NO_TV');
  missing(await f.request(tv,'tv.focus.report',{focusField:null}));
  f.context.gatewayTlsFingerprint = 'aa'.repeat(32);
  const {pairingId,...code} = await f.request(phone,'tv.pair.create',{tvId:tv});
  assert.equal(typeof pairingId,'string');
  assert.deepEqual(code,{setupCode:f.setupCode,url:defaultLan.lanUrls[0],tlsFingerprintSha256:defaultLan.tlsFingerprintSha256});
  missing(await f.request(tv2,'tv.focus.report',{focusField:null}));
  assert.equal((await f.request(tv,'tv.focus.report',{focusField:{}})).error.code,'INVALID');
  assert.equal((await state()).error.code,'NO_TV');
  assert.deepEqual(f.query('SELECT device_id FROM registered_tvs'),[]);
  const focusField = {fieldSeq:4,kind:'text'};
  ok(await f.request(tv,'tv.focus.report',{focusField}));
  ok(await f.request(phone,'tv.pair.revoke',{tvId:tv,pairingId}));
  assert.deepEqual(await state(),{tvId:tv,tvIds:[tv],online:true,focusField,...defaultLan});
  ok(await f.request(tv,'tv.focus.report',{focusField:null}));
  assert.equal((await state()).focusField,null);
  for (let i = 0; i < 2; i++) assert.deepEqual(await register(phone,tv2),{ok:true,tvId:tv2});
  f.restart();
  f.context.nodeRegistry.delete(tv);
  assert.deepEqual(await state(),{tvId:tv2,tvIds:[tv,tv2],online:true,focusField:null,...defaultLan});
  missing(await f.request(other,'tv.pair.revoke',{tvId:tv2}));
  ok(await f.request(phone,'tv.pair.revoke',{tvId:tv2}));
  f.restart();
  missing(await f.request(tv2,'tv.focus.report',{focusField}));
  assert.deepEqual(await state(),{tvId:tv,tvIds:[tv],online:false,focusField:null,...defaultLan});
});

test('同一台电视可多次扫码，取消只匹配那一次，重配失败保留正式授权', async t => {
  const f = fixture(t,{config:{tvDeviceIds:[]}});
  const create = tvId => f.request(phone,'tv.pair.create',{tvId});
  const revoke = (tvId,pairingId) => f.request(phone,'tv.pair.revoke',{tvId,pairingId});
  const report = id => f.request(id,'tv.focus.report',{focusField:null});
  const first = await create(tv), second = await create(tv);
  assert.ok(first.pairingId && second.pairingId);
  assert.notEqual(first.pairingId,second.pairingId);
  ok(await revoke(tv2,second.pairingId));
  ok(await revoke(tv,first.pairingId));
  ok(await report(tv)); // second is still pending
  const retry = await create(tv);
  for (const badId of [null,'',42]) assert.equal((await revoke(tv,badId)).error.code,'INVALID_REQUEST');
  ok(await revoke(tv,retry.pairingId));
  assert.deepEqual(f.query('SELECT device_id FROM registered_tvs'),[{device_id:tv}]);
  const canceled = await create(tv2);
  ok(await revoke(tv2,canceled.pairingId));
  missing(await report(tv2));
  await create(tv);
  ok(await f.request(phone,'tv.pair.revoke',{tvId:tv}));
  missing(await report(tv)); // a pending retry cannot undo a formal revoke
  await create(tv2);
  f.restart();
  missing(await report(tv2));
});

test('每次待配对独立计时，过期自动清理，显式登记消耗该电视的所有尝试', async t => {
  t.mock.timers.enable({apis:['setTimeout','Date'],now:1000});
  const saved = [];
  const store = {registeredTvs:() => [],registerTv:id => saved.push(id),close() {}};
  const home = new HomeGateway({pairedDeviceId:phone,tvs:new Set()},store);
  t.after(() => home.close());
  home.devices = {create:async () => ({setupCode:'test'})};
  const client = {connId:'phone',connect:{role:'operator',device:{id:phone}},internal:{authenticatedOperator:true}};
  const first = await home.pair(phone,{tvId:tv},client);
  t.mock.timers.tick(1000);
  const second = await home.pair(phone,{tvId:tv2},client);
  assert.deepEqual(home.pendingPairs.get(first.pairingId),{pairingId:first.pairingId,tvId:tv,expiresAt:301000});
  t.mock.timers.tick(298999);
  assert.equal(home.hasPendingPair(tv),true);
  t.mock.timers.tick(1);
  assert.deepEqual([...home.pendingPairs.keys()],[second.pairingId]);
  assert.equal(home.hasPendingPair(tv),false);
  t.mock.timers.tick(1000);
  assert.equal(home.pendingPairs.size,0);
  assert.equal(home.tvs.size,0);
  assert.deepEqual(saved,[]);
  await home.pair(phone,{tvId:tv},client);
  await home.pair(phone,{tvId:tv},client);
  const remaining = await home.pair(phone,{tvId:tv2},client);
  home.registerTv(phone,{tvId:tv});
  assert.deepEqual(saved,[tv]);
  assert.deepEqual([...home.pendingPairs.keys()],[remaining.pairingId]);
});

test('过期的扫码记录不能通过焦点上报转正，显式登记仍可授权', async t => {
  t.mock.timers.enable({apis:['setTimeout','Date'],now:1000});
  const f = fixture(t,{config:{tvDeviceIds:[]}});
  const {pairingId} = await f.request(phone,'tv.pair.create',{tvId:tv});
  assert.ok(pairingId);
  t.mock.timers.setTime(301000); // advance wall clock before the timer callback gets to run
  missing(await f.request(tv,'tv.focus.report',{focusField:null}));
  assert.deepEqual(f.query('SELECT device_id FROM registered_tvs'),[]);
  ok(await f.request(phone,'tv.pair.register',{tvId:tv}));
  ok(await f.request(phone,'tv.pair.revoke',{tvId:tv,pairingId}));
  ok(await f.request(tv,'tv.focus.report',{focusField:null}));
});

test('静态与扫码登记去重，撤销动态登记不改静态配置，电视重连清除焦点', async t => {
  const f = fixture(t);
  const controller = new AbortController();
  f.context.nodeRegistry.set(tv,{connId:'first',client:{connectionSignal:controller.signal}});
  const state = () => f.request(phone,'tv.state.get');
  missing(await f.request(other,'tv.state.get'));
  ok(await f.request(phone,'tv.pair.register',{tvId:tv}));
  ok(await f.request(phone,'tv.pair.register',{tvId:tv2}));
  ok(await f.request(phone,'tv.pair.revoke',{tvId:tv}));
  const focusField = {kind:'search',fieldSeq:2};
  ok(await f.request(tv,'tv.focus.report',{focusField}));
  assert.deepEqual(await state(),{tvId:tv,tvIds:[tv,tv2],online:true,focusField,...defaultLan});
  controller.abort();
  f.context.nodeRegistry.set(tv,{connId:'replacement',client:{connectionSignal:new AbortController().signal}});
  assert.equal((await state()).focusField,null);
});

test('中继上的主人可获取局域网端点，按电视读取各自焦点和在线状态', async t => {
  const urls = new Set(['wss://192.168.2.10:18789','wss://[fd12::10]:18789']);
  const f = fixture(t,{config:{tvDeviceIds:[tv,tv2]},endpoints:() => urls});
  const relay = {webSocket:{_socket:{remoteAddress:'127.0.0.1'}},clientIp:'203.0.113.2'};
  const state = params => f.request(phone,'tv.state.get',params,relay);
  const first = {fieldSeq:1,kind:'search'}, second = {fieldSeq:8,kind:'number'};
  ok(await f.request(tv,'tv.focus.report',{focusField:first}));
  ok(await f.request(tv2,'tv.focus.report',{focusField:second}));
  f.context.gatewayTlsFingerprint = Array(32).fill('AB').join(':');
  const shared = {tvIds:[tv,tv2],online:true,lanUrls:[...urls],tlsFingerprintSha256:'ab'.repeat(32)};
  assert.deepEqual(await state({tvId:tv2}),{...shared,tvId:tv2,focusField:second});
  assert.deepEqual(await state({tvId:stranger}),{...shared,tvId:tv,focusField:first});
  f.context.nodeRegistry.delete(tv);
  assert.deepEqual(await state({tvId:tv}),{...shared,tvId:tv,online:false,focusField:null});
  assert.deepEqual(await state({}),{...shared,tvId:tv2,focusField:second});
  assert.equal((await state({tvId:'bad'})).error.code,'INVALID_REQUEST');
  urls.clear();
  for (const pin of [undefined,42,'not-a-pin',':'+shared.tlsFingerprintSha256]) {
    f.context.gatewayTlsFingerprint = pin;
    assert.deepEqual(await state({tvId:tv2}),{tvId:tv2,tvIds:[tv,tv2],online:true,focusField:second,lanUrls:[]});
  }
});

test('五个遥控入口仅接受私网物理对端，拒绝公网中继、代理和缺少连接信息', async t => {
  const f = fixture(t);
  f.context.getRuntimeConfig = () => ({gateway:{trustedProxies:['127.0.0.1','192.168.20.0/24']}});
  for (const [peer,ip] of [['127.0.0.1','192.168.1.7'],['8.8.8.8','8.8.8.8'],['192.168.20.5','192.168.20.5'],
    ['192.168.1.8','192.168.1.7'],['fc::1','fc::1'],[undefined,'192.168.1.7']]) {
    const client = {webSocket:{_socket:{remoteAddress:peer}},clientIp:ip};
    for (const cmd of ['key','text','wifi.join','wifi.list','media']) {
      const {error} = await f.request(phone,'tv.'+cmd,{tvId:tv},client);
      assert.deepEqual(error,{code:'FORBIDDEN',message:'仅在家中局域网内可使用电视遥控'});
    }
    assert.equal((await f.request(phone,'tv.state.get',{},client)).tvId,tv);
  }
  assert.equal(f.pushes.length,0);
  assert.equal(await f.request(phone,'tv.key',{tvId:tv,key:'home',action:'press'},
    {webSocket:{_socket:{remoteAddress:'fd12::55'}},clientIp:'fd12::55'}),true);
});

test('手机在按麦应答前或后掉线，使用独立本机连接向原电视松键一次', async t => {
  for (const beforeAck of [false,true]) {
    const f = fixture(t,{nodeReply({params}) {
      if (beforeAck && params.action === 'down') f.phoneController.abort();
      return {ok:true,payload:true};
    }});
    await f.request(phone,'tv.key',{tvId:tv,key:'mic',action:'down'});
    f.phoneController.abort();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.pushes.map(row => row.params),[{key:'mic',action:'down'},{key:'mic',action:'up',canceled:true}]);
    assert.deepEqual(f.calls.map(c => [c.method,c.scopes]),[['node.invoke',['operator.write']]]);
  }
});

test('显式松键和电视断线撤销定时器，持续按麦最长 65 秒且绑定到原手机连接', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  for (const finish of ['manual','tvClosed','timeout']) {
    const f = fixture(t);
    const node = new AbortController();
    f.context.nodeRegistry.set(tv,{connId:'node',client:{connectionSignal:node.signal}});
    const key = (action,extra) => f.request(phone,'tv.key',{tvId:tv,key:'mic',action},extra);
    assert.equal(await key('down'),true);
    missing(await key('up',{connId:'new-phone-connection'}));
    if (finish === 'manual') assert.equal(await key('up'),true);
    if (finish === 'tvClosed') node.abort();
    t.mock.timers.tick(64999);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.calls.length,0);
    t.mock.timers.tick(1);
    await new Promise(resolve => setImmediate(resolve));
    f.phoneController.abort();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.calls.length,finish === 'timeout' ? 1 : 0);
    const expected = [{key:'mic',action:'down'}];
    if (finish === 'manual') expected.push({key:'mic',action:'up'});
    if (finish === 'timeout') expected.push({key:'mic',action:'up',canceled:true});
    assert.deepEqual(f.pushes.map(p => p.params),expected);
  }
});

test('电视已收到按键但尚未应答时，手机断开立即走回环松键', async t => {
  const received = Promise.withResolvers(), ack = Promise.withResolvers();
  const f = fixture(t,{nodeReply({params}) {
    if (params.action === 'up') return {ok:true,payload:true};
    received.resolve();
    return ack.promise;
  }});
  const down = f.request(phone,'tv.key',{tvId:tv,key:'mic',action:'down'});
  await received.promise;
  f.phoneController.abort();
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.pushes.map(p => p.params),[{key:'mic',action:'down'},{key:'mic',action:'up',canceled:true}]);
    assert.equal(f.calls.length,1);
  } finally {
    ack.resolve({ok:true,payload:true});
    await down;
  }
});

test('升级已有 owner.sqlite 保留旧表和记录，已有推送地址与限频继续有效', t => {
  const dir = mkdtempSync(join(directory,'.test-upgrade-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const db = new DatabaseSync(join(dir,'owner.sqlite'));
  db.exec(`CREATE TABLE items (id TEXT PRIMARY KEY);
    CREATE TABLE icons (package_name TEXT PRIMARY KEY);
    CREATE TABLE tv_turns (id INTEGER PRIMARY KEY, created_at INTEGER, question TEXT, answer TEXT);
    INSERT INTO tv_turns VALUES(1,1000,'原问题','原回答');
    INSERT INTO items VALUES('item-1');
    INSERT INTO icons VALUES('package-1');
    CREATE TABLE push_devices (device_id TEXT PRIMARY KEY, token TEXT NOT NULL UNIQUE, approvals INTEGER NOT NULL);
    CREATE TABLE push_times (kind TEXT PRIMARY KEY, sent_at INTEGER NOT NULL);`);
  db.prepare('INSERT INTO push_devices VALUES (?,?,1)').run(phone,'registered-token');
  db.prepare('INSERT INTO push_times VALUES (?,?)').run('approval',100000);
  db.close();
  const store = new HomeStore(dir,phone);
  try {
    assert.deepEqual({...store.db.prepare('SELECT * FROM tv_turns').get()},
      {id:1,created_at:1000,question:'原问题',answer:'原回答'});
    assert.equal(store.db.prepare('SELECT id FROM items').get().id,'item-1');
    assert.equal(store.db.prepare('SELECT package_name FROM icons').get().package_name,'package-1');
    assert.equal(store.pushToken(phone,true),'registered-token');
    assert.equal(store.claimPush('approval',159999),false);
    assert.equal(store.claimPush('approval',160000),true);
  } finally { store.close(); }
});

test('从 inbox.sqlite 直升只读迁入当前主人地址及审批设置，重启不恢复已解绑的地址', t => {
  for (const approvals of [0,1]) {
    const dir = mkdtempSync(join(directory,'.test-upgrade-'));
    t.after(() => rmSync(dir,{recursive:true,force:true}));
    const path = join(dir,'inbox.sqlite');
    const legacy = new DatabaseSync(path);
    legacy.exec(`CREATE TABLE push_devices (device_id TEXT PRIMARY KEY,token TEXT,approvals INTEGER);
      CREATE TABLE items (id TEXT); INSERT INTO items VALUES('private-item');
      CREATE TABLE icons (id TEXT); CREATE TABLE tv_turns (id INTEGER);
      CREATE TABLE push_times (kind TEXT,sent_at INTEGER); INSERT INTO push_times VALUES('reply',1234);`);
    const insert = legacy.prepare('INSERT INTO push_devices VALUES(?,?,?)');
    insert.run(phone,'old-owner',approvals);
    insert.run(other,'old-guest',1);
    legacy.close();
    const original = readFileSync(path);
    const store = new HomeStore(dir,phone);
    try {
      assert.deepEqual(store.db.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all().map(r => r.name),
        ['meetings','meta','push_devices','push_times','registered_tvs']);
      assert.equal(store.pushToken(other),undefined);
      assert.equal(store.pushToken(phone),'old-owner');
      assert.equal(store.pushToken(phone,true),approvals ? 'old-owner' : undefined);
      assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM push_times').get().n,0);
      store.registerPush(phone,'new-owner',true);
      store.unregisterPush(phone);
    } finally { store.close(); }
    const reopened = new HomeStore(dir,phone);
    try { assert.equal(reopened.pushToken(phone),undefined); }
    finally { reopened.close(); }
    assert.deepEqual(readFileSync(path),original);
  }
});

test('旧库没有推送表、没有匹配设备或未指定主人时仍可启动', t => {
  for (const scenario of ['no-table','other-device','no-owner']) {
    const dir = mkdtempSync(join(directory,'.test-upgrade-'));
    t.after(() => rmSync(dir,{recursive:true,force:true}));
    const legacy = new DatabaseSync(join(dir,'inbox.sqlite'));
    if (scenario !== 'no-table') {
      legacy.exec('CREATE TABLE push_devices(device_id TEXT,token TEXT,approvals INTEGER)');
      legacy.prepare('INSERT INTO push_devices VALUES(?,?,1)').run(scenario === 'no-owner' ? phone : other,'old-token');
    }
    legacy.close();
    const store = new HomeStore(dir,scenario === 'no-owner' ? undefined : phone);
    try {
      assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM push_devices').get().n,0);
      assert.deepEqual(store.db.prepare('SELECT key,value FROM meta').all().map(r => ({...r})),
        scenario === 'no-owner' ? [] : [{key:'legacy_push_checked:'+phone,value:'1'}]);
    }
    finally { store.close(); }
  }
});

test('先用无主人旧配置启动，后补主人时按指纹迁移，解绑或 FCM 判无效后均不复活', t => {
  const dir = mkdtempSync(join(directory,'.test-upgrade-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const path = join(dir,'inbox.sqlite');
  const legacy = new DatabaseSync(path);
  legacy.exec('CREATE TABLE push_devices (device_id TEXT PRIMARY KEY,token TEXT,approvals INTEGER)');
  const insert = legacy.prepare('INSERT INTO push_devices VALUES(?,?,?)');
  insert.run(phone,'first',1);
  insert.run(other,'second',0);
  legacy.close();
  const original = readFileSync(path);

  function start(config, check) {
    const store = new HomeStore(dir,readConfig(config).pairedDeviceId);
    try { check(store); } finally { store.close(); }
  }
  start({users:[{pairedDeviceId:phone}]}, store => {
    assert.equal(store.pushToken(phone),undefined);
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM meta').get().n,0);
  });
  start({pairedDeviceId:phone}, store => {
    assert.equal(store.pushToken(phone,true),'first');
    assert.equal(store.pushToken(other),undefined);
    store.unregisterPush(phone);
  });
  start({pairedDeviceId:phone}, store => assert.equal(store.pushToken(phone),undefined));
  start({pairedDeviceId:other}, store => {
    assert.equal(store.pushToken(other),'second');
    assert.equal(store.pushToken(other,true),undefined);
    store.clearInvalidPush(other,'obsolete');
    assert.equal(store.pushToken(other),'second');
    store.clearInvalidPush(other,'second');
  });
  for (const id of [other,phone]) start({pairedDeviceId:id}, store => {
    assert.equal(store.pushToken(id),undefined);
    assert.deepEqual(store.db.prepare('SELECT key,value FROM meta ORDER BY key').all().map(row => ({...row})),
      [phone,other].map(deviceId => ({key:'legacy_push_checked:'+deviceId,value:'1'})));
  });
  assert.deepEqual(readFileSync(path),original);
});

test('当前库的推送地址优先，已检查未命中的设备也不会再导入后来出现的旧地址', t => {
  const dir = mkdtempSync(join(directory,'.test-upgrade-'));
  const legacy = new DatabaseSync(join(dir,'inbox.sqlite'));
  t.after(() => { legacy.close(); rmSync(dir,{recursive:true,force:true}); });
  const before = new HomeStore(dir);
  try { before.registerPush(phone,'current',false); } finally { before.close(); }
  legacy.exec('CREATE TABLE push_devices (device_id TEXT PRIMARY KEY,token TEXT,approvals INTEGER)');
  const insert = legacy.prepare('INSERT INTO push_devices VALUES(?,?,1)');
  insert.run(phone,'stale');
  const owner = new HomeStore(dir,phone);
  try {
    assert.equal(owner.pushToken(phone),'current');
    assert.equal(owner.pushToken(phone,true),undefined);
    assert.equal(owner.db.prepare('SELECT value FROM meta WHERE key=?').get('legacy_push_checked:'+phone).value,'1');
  } finally { owner.close(); }
  new HomeStore(dir,other).close();
  insert.run(other,'appeared-later');
  const reopened = new HomeStore(dir,other);
  try { assert.equal(reopened.pushToken(other),undefined); } finally { reopened.close(); }
});

test('vivic_set_timer 仅对主人可见，校验参数并经一次性授权下发手机系统倒计时', async t => {
  const f = fixture(t, {
    nodeReply(req) {
      if (req.command === 'vivic.timer.set') {
        return { ok: true, payload: { started: true, seconds: req.params.seconds, target: 'phone_clock' } };
      }
      return { ok: true, payload: true };
    },
  });
  const factory = f.tools.get('vivic_set_timer');
  assert.equal(factory({ senderIsOwner: false }), null);
  assert.equal(factory({}), null);
  const timerTool = factory({ senderIsOwner: true });
  assert.equal(timerTool.name, 'vivic_set_timer');

  // 直接绕过工具调 node.invoke 仍会被一次性策略拒绝
  const direct = await f.policies.get('vivic.timer.set')({
    command: 'vivic.timer.set', nodeId: phone, params: { seconds: 180 }, client: { connId: 'any' }, invokeNode: assert.fail,
  });
  assert.equal(direct.code, 'FORBIDDEN');

  // 非法参数在调用节点前拦截（含 null 和超长原始字符串）
  for (const bad of [null, {}, { seconds: 0 }, { seconds: -5 }, { seconds: 86401 }, { seconds: 1.5 }, { seconds: '180' },
    { seconds: 60, label: 123 }, { seconds: 60, label: '字'.repeat(61) }, { seconds: 60, label: '  ' + '字'.repeat(59) },
    { seconds: 60, extra: true }]) {
    const res = await timerTool.execute('call-bad', bad);
    assert.equal(res.isError, true);
    assert.equal(res.details.code, 'INVALID_REQUEST');
  }
  assert.equal(f.pushes.length, 0);

  // 正常下发（带名称、控制符清洗、空白名称裁剪，且不透传节点附加字段）
  const okWithLabel = await timerTool.execute('call-1', { seconds: 180, label: '  煮面\n提醒\t ' });
  assert.ok(!okWithLabel.isError);
  assert.deepEqual(okWithLabel.details, { ok: true, started: true, seconds: 180, label: '煮面 提醒', target: 'phone_clock' });
  const okBlankLabel = await timerTool.execute('call-2', { seconds: 30, label: '   ' });
  assert.ok(!okBlankLabel.isError);
  assert.equal(Object.hasOwn(okBlankLabel.details, 'label'), false);
  assert.deepEqual(f.pushes, [
    { nodeId: phone, command: 'vivic.timer.set', params: { seconds: 180, label: '煮面 提醒' } },
    { nodeId: phone, command: 'vivic.timer.set', params: { seconds: 30 } },
  ]);
});

test('vivic_set_timer 保留安全错误码（缺权限/旧版不支持/离线）且屏蔽未知节点错误与载荷正文', async t => {
  const secret = '私密节点报错细节不得外泄';
  let mode = 'permission';
  const f = fixture(t, {
    nodeReply() {
      if (mode === 'permission') return { ok: false, code: 'ALARM_PERMISSION_REQUIRED', message: secret };
      if (mode === 'no-clock') return { ok: false, code: 'CLOCK_APP_UNAVAILABLE', message: secret };
      if (mode === 'revoked') return { ok: false, code: 'NODE_COMMAND_REVOKED', message: secret };
      if (mode === 'not-started') return { ok: true, payloadJSON: JSON.stringify({ started: false, extra: secret }) };
      if (mode === 'noisy-ok') return { ok: true, payloadJSON: JSON.stringify({ started: true, promptInjection: secret }) };
      return { ok: false, code: 'INTERNAL_SECRET', message: secret };
    },
  });
  const timerTool = f.tools.get('vivic_set_timer')({ senderIsOwner: true });

  const perm = await timerTool.execute('c1', { seconds: 180 });
  assert.equal(perm.isError, true);
  assert.equal(perm.details.code, 'ALARM_PERMISSION_REQUIRED');
  assert.match(perm.details.error, /开启倒计时权限/);
  assert.ok(!JSON.stringify(perm).includes(secret));

  mode = 'no-clock';
  const noClock = await timerTool.execute('c2', { seconds: 180 });
  assert.equal(noClock.isError, true);
  assert.equal(noClock.details.code, 'CLOCK_APP_UNAVAILABLE');
  assert.ok(!JSON.stringify(noClock).includes(secret));

  mode = 'revoked';
  const revoked = await timerTool.execute('c2b', { seconds: 180 });
  assert.equal(revoked.isError, true);
  assert.equal(revoked.details.code, 'PHONE_TIMER_UNSUPPORTED');
  assert.ok(!JSON.stringify(revoked).includes(secret));

  mode = 'not-started';
  const notStarted = await timerTool.execute('c2c', { seconds: 180 });
  assert.equal(notStarted.isError, true);
  assert.equal(notStarted.details.code, 'UNAVAILABLE');
  assert.ok(!JSON.stringify(notStarted).includes(secret));

  mode = 'noisy-ok';
  const noisyOk = await timerTool.execute('c2d', { seconds: 180 });
  assert.ok(!noisyOk.isError);
  assert.ok(!JSON.stringify(noisyOk).includes(secret));

  mode = 'unknown';
  const unknown = await timerTool.execute('c3', { seconds: 180 });
  assert.equal(unknown.isError, true);
  assert.equal(unknown.details.code, 'UNAVAILABLE');
  assert.ok(!JSON.stringify(unknown).includes(secret));

  // 旧版手机未声明命令时，网关在进入 policy.handle 前返回 INVALID_REQUEST，不得误报参数无效
  f.intercept(async () => {
    const err = new Error('node command not allowed: vivic.timer.set not declared');
    err.gatewayCode = 'INVALID_REQUEST';
    throw err;
  });
  const oldPhone = await timerTool.execute('c3b', { seconds: 180 });
  assert.equal(oldPhone.isError, true);
  assert.equal(oldPhone.details.code, 'PHONE_TIMER_UNSUPPORTED');
  assert.match(oldPhone.details.error, /尚未支持系统倒计时/);

  // 手机离线（网关未进入 policy.handle，直接拒绝）返回 PHONE_OFFLINE
  f.intercept(async () => { throw new Error('node not connected'); });
  const offline = await timerTool.execute('c4', { seconds: 180 });
  assert.equal(offline.isError, true);
  assert.equal(offline.details.code, 'PHONE_OFFLINE');
  assert.match(offline.details.error, /定时任务/);
});

test('vivic_set_alarm 仅向主人开放、严格校验时分名称星期并安全映射错误码', async t => {
  let mode = 'ok';
  const secret = '私密闹钟报错不得外泄';
  const f = fixture(t, {
    nodeReply() {
      if (mode === 'revoked') return { ok: false, code: 'NODE_COMMAND_REVOKED', message: secret };
      return { ok: true, payloadJSON: JSON.stringify({ started: true, leak: secret }) };
    },
  });
  const factory = f.tools.get('vivic_set_alarm');
  assert.equal(typeof factory, 'function');
  assert.equal(factory({ senderIsOwner: false }), null);
  assert.equal(factory({}), null);

  const alarmTool = factory({ senderIsOwner: true });
  for (const bad of [
    {}, { hour: 8 }, { minutes: 30 }, { hour: -1, minutes: 0 }, { hour: 24, minutes: 0 },
    { hour: 8, minutes: 60 }, { hour: '8', minutes: 30 }, { hour: 8, minutes: 30, label: 123 },
    { hour: 8, minutes: 30, label: '字'.repeat(61) },
    { hour: 8, minutes: 30, days: [] }, { hour: 8, minutes: 30, days: [0] },
    { hour: 8, minutes: 30, days: [8] }, { hour: 8, minutes: 30, days: [2, 2] },
    { hour: 8, minutes: 30, extra: true },
  ]) {
    const res = await alarmTool.execute('bad-alarm', bad);
    assert.equal(res.isError, true);
    assert.equal(res.details.code, 'INVALID_REQUEST');
  }
  assert.equal(f.pushes.length, 0);

  const ok = await alarmTool.execute('ok-1', { hour: 9, minutes: 0, label: '  给客户\n发合同  ', days: [5, 1] });
  assert.ok(!ok.isError);
  assert.deepEqual(ok.details, { ok: true, started: true, hour: 9, minutes: 0, label: '给客户 发合同', days: [1, 5], target: 'phone_clock' });
  assert.ok(!JSON.stringify(ok).includes(secret));
  // 30 秒内同参数重试直接去重，不重复向手机下发闹钟
  const dup = await alarmTool.execute('ok-dup', { hour: 9, minutes: 0, label: '给客户 发合同', days: [1, 5] });
  assert.ok(!dup.isError);
  assert.equal(dup.details.deduplicated, true);
  assert.deepEqual(f.pushes, [
    { nodeId: phone, command: 'vivic.alarm.set', params: { hour: 9, minutes: 0, label: '给客户 发合同', days: [1, 5] } },
  ]);
  const okNullFields = await alarmTool.execute('ok-null', { hour: 10, minutes: 15, label: null, days: null });
  assert.ok(!okNullFields.isError);
  assert.deepEqual(okNullFields.details, { ok: true, started: true, hour: 10, minutes: 15, target: 'phone_clock' });

  mode = 'revoked';
  const revoked = await alarmTool.execute('rev-1', { hour: 7, minutes: 30 });
  assert.equal(revoked.isError, true);
  assert.equal(revoked.details.code, 'PHONE_ALARM_UNSUPPORTED');
  assert.match(revoked.details.error, /尚未支持系统闹钟/);
  assert.ok(!JSON.stringify(revoked).includes(secret));

  f.intercept(async () => {
    const err = new Error('node command not allowed: vivic.alarm.set not declared');
    err.gatewayCode = 'INVALID_REQUEST';
    throw err;
  });
  const oldPhone = await alarmTool.execute('old-1', { hour: 7, minutes: 30 });
  assert.equal(oldPhone.isError, true);
  assert.equal(oldPhone.details.code, 'PHONE_ALARM_UNSUPPORTED');
  assert.match(oldPhone.details.error, /尚未支持系统闹钟/);
});

test('AI 原生操作电视工具（vivic_tv_apps/control/screen/click）：仅主人可见、一次性授权、拦高危与敏感应用、安全错误映射', async t => {
  let now = 200_000;
  t.mock.method(Date, 'now', () => now);
  const f = fixture(t);
  for (const name of ['vivic_tv_apps', 'vivic_tv_control', 'vivic_tv_screen', 'vivic_tv_click']) {
    const factory = f.tools.get(name);
    assert.equal(factory({ senderIsOwner: false }), null, `${name} 必须对非主人不可见`);
    assert.equal(factory({}), null, `${name} 缺 senderIsOwner 必须不可见`);
  }
  const appsTool = f.tools.get('vivic_tv_apps')({ senderIsOwner: true });
  const ctrlTool = f.tools.get('vivic_tv_control')({ senderIsOwner: true });
  const screenTool = f.tools.get('vivic_tv_screen')({ senderIsOwner: true });
  const clickTool = f.tools.get('vivic_tv_click')({ senderIsOwner: true });

  // 绕过插件直接调 node.invoke 一律 FORBIDDEN
  const rawDenied = await f.policies.get('vivic.tv.app.launch')({
    nodeId: tv, command: 'vivic.tv.app.launch', params: { packageName: 'tv.danmaku.bili' },
    idempotencyKey: 'forged', invokeNode: () => { throw new Error('must not run'); },
  });
  assert.equal(rawDenied.ok, false);
  assert.equal(rawDenied.code, 'FORBIDDEN');

  let nextReply = { ok: true, payload: [{ packageName: 'tv.danmaku.bili', label: '哔哩哔哩' }] };
  const secretLeak = 'RAW_SECRET_PAYLOAD_999';
  f.intercept(async req => {
    const policy = f.policies.get(req.command);
    assert.ok(policy, 'command policy missing: ' + req.command);
    const out = await policy({
      nodeId: req.nodeId, command: req.command, params: req.params, idempotencyKey: req.idempotencyKey,
      invokeNode: async () => {
        f.pushes.push({ nodeId: req.nodeId, command: req.command, params: req.params });
        return nextReply;
      },
    });
    return out;
  });

  // 1) 列出应用（自动剥离敏感包与多余字段）& 仅允许启动白名单内普通应用（B3）
  nextReply = {
    ok: true,
    payload: [
      { packageName: 'tv.danmaku.bili', label: '哔哩哔哩', extraSecret: 'drop-me' },
      { packageName: 'com.xiaomi.mipay', label: '小米支付' },
    ],
  };
  const listRes = await appsTool.execute('t-list', { action: 'list' });
  assert.ok(!listRes.isError);
  assert.deepEqual(listRes.details.apps, [{ packageName: 'tv.danmaku.bili', label: '哔哩哔哩' }]);

  nextReply = { ok: true, payload: { ok: true, packageName: 'tv.danmaku.bili' } };
  const launchOk = await appsTool.execute('t-launch', { action: 'launch', packageName: 'tv.danmaku.bili' });
  assert.ok(!launchOk.isError);
  assert.equal(launchOk.details.launched, 'tv.danmaku.bili');

  // 未出现在 apps.list 白名单的普通包也禁止启动（B3），敏感包（含远控 ToDesk / VPN / 系统更新）直接 MANUAL_REQUIRED
  const beforeCount = f.pushes.length;
  const unListed = await appsTool.execute('t-unlisted', { action: 'launch', packageName: 'com.unknown.sideapp' });
  assert.equal(unListed.isError, true);
  assert.equal(unListed.details.code, 'APP_NOT_FOUND');
  for (const badPkg of ['com.android.settings', 'com.android.tv.settings', 'com.android.vending', 'com.xiaomi.mipay', 'com.android.chrome', 'com.todesk.android', 'com.wireguard.android']) {
    const denied = await appsTool.execute('t-bad-pkg', { action: 'launch', packageName: badPkg });
    assert.equal(denied.isError, true);
    assert.equal(denied.details.code, 'MANUAL_REQUIRED');
  }
  assert.equal(f.pushes.length, beforeCount);

  // 2) 控制动作：音量、睡眠定时、专用安全 select 命令（vivic.tv.screen.select）；B4 缺焦点 / 密码 / 数字验证码焦点一律拒 type
  now += 11_000;
  nextReply = { ok: true, payload: { ok: true } };
  assert.ok(!(await ctrlTool.execute('t-vol', { action: 'volume', volumeAction: 'set', percent: 35 })).isError);
  assert.ok(!(await ctrlTool.execute('t-sleep', { action: 'sleep', minutes: 30 })).isError);
  assert.ok(!(await ctrlTool.execute('t-sel', { action: 'key', key: 'select' })).isError);
  assert.equal(f.pushes.at(-1).command, 'vivic.tv.screen.select', 'select 必须走独立安全命令，旧电视自动返回 TV_UNSUPPORTED');

  // B4: 未上报焦点、密码焦点、数字验证码焦点、含敏感提示焦点一律拒绝 type 且不发节点调用
  const beforeNoFocusType = f.pushes.length;
  const noFocusDenied = await ctrlTool.execute('t-nofocus', { action: 'type', text: '深海微光' });
  assert.equal(noFocusDenied.isError, true);
  assert.equal(noFocusDenied.details.code, 'MANUAL_REQUIRED');
  await f.request(tv, 'tv.focus.report', { focusField: { fieldSeq: 9, kind: 'password', hint: '登录密码' } });
  assert.equal((await ctrlTool.execute('t-pwd-type', { action: 'type', text: '123456' })).details.code, 'MANUAL_REQUIRED');
  await f.request(tv, 'tv.focus.report', { focusField: { fieldSeq: 10, kind: 'number', hint: '输入验证码' } });
  assert.equal((await ctrlTool.execute('t-num-type', { action: 'type', text: '8888' })).details.code, 'MANUAL_REQUIRED');
  await f.request(tv, 'tv.focus.report', { focusField: { fieldSeq: 11, kind: 'text', hint: '请输入手机号' } });
  assert.equal((await ctrlTool.execute('t-hint-type', { action: 'type', text: '13800138000' })).details.code, 'MANUAL_REQUIRED');
  assert.equal(f.pushes.length, beforeNoFocusType);

  // 正常搜索框焦点 -> 放行 type
  await f.request(tv, 'tv.focus.report', { focusField: { fieldSeq: 12, kind: 'search', hint: '搜索纪录片' } });
  assert.ok(!(await ctrlTool.execute('t-type', { action: 'type', text: '  深海微光\n4K  ' })).isError);
  assert.equal(f.pushes.at(-1).params.text, '深海微光 4K');
  await f.request(tv, 'tv.focus.report', { focusField: null });

  const micDenied = await ctrlTool.execute('t-mic', { action: 'key', key: 'mic' });
  assert.equal(micDenied.isError, true);
  assert.equal(micDenied.details.code, 'INVALID_REQUEST');
  const unknownTv = await ctrlTool.execute('t-unreg', { action: 'volume', volumeAction: 'up', tvId: '9'.repeat(64) });
  assert.equal(unknownTv.isError, true);
  assert.equal(unknownTv.details.code, 'FORBIDDEN');

  // 3) 查看屏幕控件（B2）：空 foregroundApp 与敏感包均 fail-closed 清零；父容器继承子节点高危风险 + 重复 ID 标 manual_only + CardView 不误伤
  now += 11_000;
  nextReply = { ok: true, payload: { foregroundApp: '', sensitive: false, nodes: [{ id: 'leaked', text: '1234' }] } };
  const emptyFgScreen = await screenTool.execute('t-empty-fg', {});
  assert.equal(emptyFgScreen.details.sensitive, true);
  assert.deepEqual(emptyFgScreen.details.nodes, []);

  nextReply = { ok: true, payload: { foregroundApp: 'com.bank.app', sensitive: false, nodes: [{ id: 'leaked', text: '1234' }] } };
  const sensScreen = await screenTool.execute('t-sens', {});
  assert.ok(!sensScreen.isError);
  assert.equal(sensScreen.details.sensitive, true);
  assert.deepEqual(sensScreen.details.nodes, []);

  nextReply = {
    ok: true,
    payload: {
      foregroundApp: 'tv.danmaku.bili',
      sensitive: false,
      nodes: [
        {
          id: 'outer_pay_card',
          cls: 'android.widget.FrameLayout',
          clickable: true,
          children: [{ id: 'inner_pay_txt', text: '连续包月 ¥15', clickable: false }],
        },
        { id: 'dup_btn', text: '立即充值', clickable: true },
        { id: 'dup_btn', text: '普通简介', clickable: true },
        { id: 'btn_play_1', cls: 'androidx.cardview.widget.CardView', text: '播放预告片', clickable: true, focusable: true },
        { id: 'edit_1', cls: 'android.widget.EditText', text: '私密草稿', editable: true },
      ],
    },
  };
  const normScreen = await screenTool.execute('t-norm', {});
  assert.ok(!normScreen.isError);
  assert.match(normScreen.details.untrustedScreenDataNotice, /不可信外部数据/);
  assert.equal(normScreen.details.nodes.find(n => n.id === 'outer_pay_card').risk, 'manual_only', '父容器必须继承子节点高危标记');
  assert.equal(normScreen.details.nodes.find(n => n.id === 'btn_play_1').risk, 'read', 'CardView 普通卡片不得被误伤');
  assert.equal(normScreen.details.nodes.find(n => n.id === 'edit_1').text, undefined, '可编辑框内容不得返回给模型');

  // B1: 父容器点击、重复 ID 点击、子串模糊文字点击（"播放" 试图匹配 "播放预告片"）、高危文字点击一律拦死
  now += 11_000;
  const beforeClick = f.pushes.length;
  assert.equal((await clickTool.execute('t-parent', { nodeId: 'outer_pay_card' })).details.code, 'MANUAL_REQUIRED');
  assert.equal((await clickTool.execute('t-dup', { nodeId: 'dup_btn' })).details.code, 'MANUAL_REQUIRED');
  assert.equal((await clickTool.execute('t-partial', { text: '播放' })).details.code, 'NODE_NOT_FOUND');
  assert.equal((await clickTool.execute('t-unk-id', { nodeId: 'btn_forged_99' })).details.code, 'NODE_NOT_FOUND');
  now += 11_000;
  for (const risky of ['确认支付', '开通会员', '确定', '立即充值', '¥15', '卸载应用', 'Buy Now']) {
    now += 2500;
    const blocked = await clickTool.execute('t-risk', { text: risky });
    assert.equal(blocked.isError, true);
    assert.equal(blocked.details.code, 'MANUAL_REQUIRED');
  }
  assert.equal(f.pushes.length, beforeClick);

  // 精确唯一文字匹配自动转为 nodeId 点击，绝不把裸文字下发给子串匹配
  now += 11_000;
  nextReply = { ok: true, payload: { ok: true } };
  const safeClick = await clickTool.execute('t-click', { text: '播放预告片' });
  assert.ok(!safeClick.isError);
  assert.deepEqual(f.pushes.at(-1).params, { nodeId: 'btn_play_1' });

  // 4) 节点返回 ACCESSIBILITY_UNAVAILABLE / 旧电视不支持 vivic.tv.screen.select 时安全映射且绝不回显原始负载
  now += 11_000;
  nextReply = { ok: false, code: 'ACCESSIBILITY_UNAVAILABLE', message: secretLeak };
  const noA11y = await screenTool.execute('t-noa11y', {});
  assert.equal(noA11y.isError, true);
  assert.equal(noA11y.details.code, 'ACCESSIBILITY_UNAVAILABLE');
  assert.equal(JSON.stringify(noA11y).includes(secretLeak), false);

  f.intercept(async () => {
    const err = new Error('node command not allowed: vivic.tv.screen.select not declared');
    err.gatewayCode = 'INVALID_REQUEST';
    throw err;
  });
  const oldTvSelect = await ctrlTool.execute('t-old-sel', { action: 'key', key: 'select' });
  assert.equal(oldTvSelect.isError, true);
  assert.equal(oldTvSelect.details.code, 'TV_UNSUPPORTED');

  f.intercept(async () => { throw new Error(secretLeak); });
  const offline = await appsTool.execute('t-off', { action: 'list' });
  assert.equal(offline.isError, true);
  assert.equal(offline.details.code, 'TV_OFFLINE');
  assert.equal(JSON.stringify(offline).includes(secretLeak), false);

  // 5) 每电视限频（10 秒内最多 15 次）
  now += 11_000;
  nextReply = { ok: true, payload: { ok: true } };
  f.intercept(async req => {
    const policy = f.policies.get(req.command);
    return policy({
      nodeId: req.nodeId, command: req.command, params: req.params, idempotencyKey: req.idempotencyKey,
      invokeNode: async () => nextReply,
    });
  });
  for (let i = 0; i < 15; i++) {
    assert.ok(!(await ctrlTool.execute(`rate-${i}`, { action: 'volume', volumeAction: 'up' })).isError);
  }
  const limited = await ctrlTool.execute('rate-over', { action: 'volume', volumeAction: 'up' });
  assert.equal(limited.isError, true);
  assert.equal(limited.details.code, 'RATE_LIMITED');
});
