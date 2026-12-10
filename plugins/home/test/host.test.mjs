import test from 'node:test';
import assert from 'node:assert/strict';
import { dispatchGatewayMethod } from 'openclaw/plugin-sdk/gateway-method-runtime';
import { HomeNodes } from '../lib/node-policy.js';
import { lanEndpoints } from '../lib/devices.js';
import { HomeGateway, registerMethods } from '../lib/gateway.js';
import { hostFunction } from '../test-support/host.mjs';

test('宿主配对和运行时均自动放行安卓声明的八条策略命令，保留显式 deny', async () => {
  const [empty, install, pairing, invoke] = await Promise.all([
    hostFunction('registry-empty','createEmptyPluginRegistry'), hostFunction('runtime','setActivePluginRegistry'),
    hostFunction('node-command-policy','resolveNodePairingCommandAllowlist'), hostFunction('node-command-policy','resolveNodeCommandAllowlist'),
  ]);
  const registry = empty();
  new HomeNodes().register({registerNodeInvokePolicy(policy) {
    registry.nodeInvokePolicies.push({pluginId:'vivic-home',policy});
  }});
  install(registry);
  const commands = registry.nodeInvokePolicies.flatMap(r => r.policy.commands);
  assert.equal(commands.length,8);
  const android = {platform:'android',deviceFamily:'Android'};
  for (const resolve of [pairing,invoke]) {
    for (const cmd of commands) assert.ok(resolve({},android).has(cmd),cmd);
    assert.ok(!resolve({gateway:{nodes:{commands:{deny:['vivic.tv.key']}}}},android).has('vivic.tv.key'));
    assert.ok(!resolve({},{platform:'linux',deviceFamily:'linux'}).has('vivic.tv.key'));
  }
});

test('宿主的 voice-node 配对配置只授予 node 和只读、通话 operator', async () => {
  const matches = await hostFunction('device-bootstrap-profile','isVoiceNodePairingSetupBootstrapProfile');
  const profile = {roles:['node','operator'],scopes:['operator.read','operator.talk'],purpose:'voice-node'};
  assert.equal(matches(profile),true);
  assert.equal(matches({...profile,scopes:[...profile.scopes,'operator.write']}),false);
});

test('电视只读 scope 支持六个只读方法，手机遥控、配对和通知写入需要 write', async () => {
  const [normalize, satisfied] = await Promise.all([
    hostFunction('descriptor','normalizePluginGatewayMethodScope'), hostFunction('operator-scope-compat','operatorScopeSatisfied'),
  ]);
  const tvScopes = ['operator.read','operator.talk'];
  const admitted = [], denied = [];
  registerMethods({registerGatewayMethod(name, handler, {scope}) {
    const authoritative = normalize(name,scope);
    (satisfied(authoritative.scope,tvScopes) ? admitted : denied).push(name);
  }},assert.fail);
  assert.deepEqual(denied.sort(),['vivic.inbox.ingest','vivic.push.register','vivic.push.unregister','vivic.tv.key','vivic.tv.media','vivic.tv.pair.create',
    'vivic.tv.text','vivic.tv.wifi.join','vivic.tv.wifi.list']);
  assert.ok(admitted.includes('vivic.tv.focus.report'));
  assert.equal(admitted.filter(n => n.startsWith('vivic.tv.')).length,6);
});

test('正规插件事件接口固定线上的命名空间，拒绝含点号的事件短名', async () => {
  const create = await hostFunction('gateway-events','createPluginServiceGatewayEvents');
  const frames = [];
  const events = create({pluginId:'vivic-home',broadcast:(...args) => frames.push(args),lease:{assertActive(){}}});
  const focus = {tvId:'tv',focusField:null};
  events.emit('focus',focus,{scope:'operator.read'});
  assert.deepEqual(frames,[['plugin.vivic-home.focus',focus,'operator.read']]);
  assert.throws(() => events.emit('vivic.tv.focus',focus,{scope:'operator.read'}));
});

test('真实宿主进程内 node.invoke 沿用手机连接，只有该连接能消费遥控授权', async () => {
  const [withScope, methods] = await Promise.all([
    hostFunction('gateway-request-scope','withPluginRuntimeGatewayRequestScope'),
    hostFunction('server-methods','createRequestGatewayMethodRegistry'),
  ]);
  const home = new HomeGateway({pairedDeviceId:'phone',tvs:new Set(['tv'])},undefined,new HomeNodes());
  const handlers = new Map(), policies = new Map();
  home.nodes.register({registerNodeInvokePolicy(p) { policies.set(p.commands[0],p.handle); }});
  registerMethods({registerGatewayMethod(name,fn) { handlers.set(name,fn); }},() => home,dispatchGatewayMethod);
  let dispatches = 0;
  const registry = methods({'node.invoke':async ({client,params,respond}) => {
    dispatches++;
    assert.equal(client.connId,'phone-conn');
    assert.equal(params.nodeId,'tv');
    assert.deepEqual(params.params,{op:'commit',text:'',fieldSeq:123});
    const policy = policies.get(params.command);
    const stolen = await policy({...params,client:{connId:'other-conn'},invokeNode:assert.fail});
    assert.equal(stolen.code,'FORBIDDEN');
    const result = await policy({...params,client:{connId:client.connId},invokeNode:() => ({ok:true,payload:false})});
    respond(true,result);
  }});
  const context = {trackExecution:fn => fn(),getRuntimeConfig:() => ({}),getGatewayMethodRegistry:() => registry,
    nodeRegistry:new Map([['tv',{connId:'tv-conn'}]])};
  const client = {connId:'phone-conn',connect:{role:'operator',scopes:['operator.write'],device:{id:'phone'},
    client:{id:'openclaw-android'}},internal:{authenticatedOperator:true}};
  let response;
  await withScope({pluginId:'vivic-home',gatewayMethodDispatchAllowed:true,context,client,isWebchatConnect:() => false},
    () => handlers.get('vivic.tv.text')({client,context,params:{tvId:'tv',op:'commit',text:'',fieldSeq:123},
      respond(ok,payload) { response = {ok,payload}; }}));
  assert.deepEqual(response,{ok:true,payload:false});
  assert.equal(dispatches,1);
});

test('配对只公布启用了 TLS 的局域网监听地址，排除本机回环及 VPN', () => {
  const interfaces = {
    lo0:[{address:'127.0.0.1',internal:true}],utun0:[{address:'10.0.0.1'}],
    en0:[{address:'192.168.1.103'}], en1:[{address:'fd00::123'}],
  };
  const config = {gateway:{bind:'lan',tls:{enabled:true}}};
  assert.deepEqual([...lanEndpoints(config,19876,interfaces)],['wss://192.168.1.103:19876','wss://[fd00::123]:19876']);
  config.gateway.bind = 'custom';
  config.gateway.customBindHost = 'fd00::123';
  assert.deepEqual([...lanEndpoints(config,19876,interfaces)],['wss://[fd00::123]:19876']);
  config.gateway.customBindHost = '127.0.0.1';
  assert.throws(() => lanEndpoints(config,19876,interfaces),{code:'UNAVAILABLE'});
  config.gateway.bind = 'loopback';
  assert.throws(() => lanEndpoints(config,19876,interfaces),{code:'UNAVAILABLE'});
  config.gateway.bind = 'lan';
  config.gateway.tls.enabled = false;
  assert.throws(() => lanEndpoints(config,19876,interfaces),{code:'UNAVAILABLE'});
  config.gateway.tls.enabled = true;
  config.plugins = {entries:{'device-pair':{config:{publicUrl:'wss://remote.example'}}}};
  assert.throws(() => lanEndpoints(config,19876,interfaces),{code:'UNAVAILABLE'});
});

test('原版 QR 生成器在设置码内写入 LAN 地址和当前监听证书指纹', async () => {
  const [setup, encode, decode] = await Promise.all([
    hostFunction('setup-code','resolvePairingSetupFromConfig'), hostFunction('setup-code','encodePairingSetupCode'),
    hostFunction('setup-code','decodePairingSetupCode'),
  ]);
  const fingerprint = 'ab'.repeat(32);
  const config = {gateway:{bind:'lan',port:19876,tls:{enabled:true},auth:{mode:'token',token:'offline-test'}}};
  const result = await setup(config,{
    env:{}, bootstrapProfile:{roles:['node','operator'],scopes:['operator.read','operator.talk'],purpose:'voice-node'},
    localTlsFingerprint:fingerprint, issuedBootstrap:{setupId:'offline',token:'offline-bootstrap',expiresAtMs:Date.now()+60000},
    networkInterfaces:() => ({en0:[{address:'192.168.1.10',family:'IPv4',internal:false}]}),
    runCommandWithTimeout:async () => ({code:1,stdout:'',stderr:''}),
  });
  assert.equal(result.ok,true);
  assert.equal(result.access,'limited');
  assert.equal(result.urlSource,'gateway.bind=lan');
  const payload = decode(encode(result.payload));
  assert.equal(payload.url,'wss://192.168.1.10:19876');
  assert.equal(payload.tlsFingerprint,fingerprint);
});
