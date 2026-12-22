import test from 'node:test';
import assert from 'node:assert/strict';
import { dispatchGatewayMethod } from 'openclaw/plugin-sdk/gateway-method-runtime';
import { HomeNodes } from '../lib/node-policy.js';
import { TvPairing, lanEndpoints } from '../lib/devices.js';
import { HomeGateway, registerMethods } from '../lib/gateway.js';
import { hostFunction } from '../test-support/host.mjs';

test('宿主配对和运行时均自动放行安卓声明的十五条策略命令，保留显式 deny', async () => {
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
  assert.equal(commands.length, 15);
  assert.ok(commands.includes('vivic.timer.set'));
  assert.ok(commands.includes('vivic.alarm.set'));
  assert.ok(commands.includes('vivic.tv.apps.list'));
  assert.ok(commands.includes('vivic.tv.screen.click'));
  assert.ok(commands.includes('vivic.tv.screen.select'));
  const android = {platform:'android',deviceFamily:'Android'};
  for (const resolve of [pairing,invoke]) {
    for (const cmd of commands) assert.ok(resolve({},android).has(cmd),cmd);
    assert.ok(!resolve({gateway:{nodes:{commands:{deny:['vivic.tv.key']}}}},android).has('vivic.tv.key'));
    assert.ok(!resolve({gateway:{nodes:{commands:{deny:['vivic.timer.set']}}}},android).has('vivic.timer.set'));
    assert.ok(!resolve({gateway:{nodes:{commands:{deny:['vivic.alarm.set']}}}},android).has('vivic.alarm.set'));
    assert.ok(!resolve({},{platform:'linux',deviceFamily:'linux'}).has('vivic.tv.key'));
    assert.ok(!resolve({},{platform:'linux',deviceFamily:'linux'}).has('vivic.timer.set'));
    assert.ok(!resolve({},{platform:'linux',deviceFamily:'linux'}).has('vivic.alarm.set'));
  }
});

test('只读权限可读电视状态与上报焦点，手机操作需要写权限', async () => {
  const [normalize, satisfied] = await Promise.all([
    hostFunction('descriptor','normalizePluginGatewayMethodScope'), hostFunction('operator-scope-compat','operatorScopeSatisfied'),
  ]);
  const tvScopes = ['operator.read'];
  const admitted = [], denied = [];
  registerMethods({registerGatewayMethod(name, handler, {scope}) {
    const authoritative = normalize(name,scope);
    (satisfied(authoritative.scope,tvScopes) ? admitted : denied).push(name);
  }},assert.fail);
  assert.deepEqual(denied.sort(),[
    'vivic.browser.handoff.input','vivic.browser.handoff.stop','vivic.browser.handoff.takeover','vivic.context.update',
    'vivic.file.convert','vivic.mcp.add','vivic.mcp.remove',
    'vivic.meeting.delete','vivic.meeting.live.audio','vivic.meeting.live.control','vivic.meeting.live.outline','vivic.meeting.live.segment','vivic.meeting.live.start',
    'vivic.meeting.live.stop','vivic.meeting.resummarize','vivic.meeting.save','vivic.meeting.todo.toggle','vivic.meeting.transcribe','vivic.meeting.uploadChunk',
    'vivic.memory.promote','vivic.push.register','vivic.push.unregister','vivic.tv.key','vivic.tv.media','vivic.tv.pair.create','vivic.tv.pair.register','vivic.tv.pair.revoke',
    'vivic.tv.text','vivic.tv.wifi.join','vivic.tv.wifi.list','vivic.voice.prefs.set',
  ]);
  assert.ok(admitted.includes('vivic.tv.focus.report'));
  assert.ok(admitted.includes('vivic.browser.handoff.frame'));
  assert.ok(admitted.includes('vivic.meeting.list'));
  assert.ok(admitted.includes('vivic.meeting.get'));
  for (const method of ['vivic.voice.prefs.get', 'vivic.mcp.list', 'vivic.link.unfurl']) assert.ok(admitted.includes(method));
  assert.equal(admitted.filter(n => n.startsWith('vivic.tv.')).length,2);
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
  const home = new HomeGateway({pairedDeviceId:'phone',tvs:new Set(['tv'])},{registeredTvs:() => []},new HomeNodes());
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
  const client = {connId:'phone-conn',webSocket:{_socket:{remoteAddress:'192.168.1.8'}},clientIp:'192.168.1.8',connect:{role:'operator',scopes:['operator.write'],device:{id:'phone'},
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
  assert.equal(lanEndpoints(config,19876,interfaces).size,0);
  config.gateway.bind = 'loopback';
  assert.equal(lanEndpoints(config,19876,interfaces).size,0);
  config.gateway.bind = 'lan';
  config.gateway.tls.enabled = false;
  assert.equal(lanEndpoints(config,19876,interfaces).size,0);
  config.gateway.tls.enabled = true;
  config.plugins = {entries:{'device-pair':{config:{publicUrl:'wss://remote.example'}}}};
  assert.equal(lanEndpoints(config,19876,interfaces).size,2);
});

test('原版 QR 生成器在设置码内写入 LAN 地址和当前监听证书指纹', async () => {
  const [setup, encode, decode] = await Promise.all([
    hostFunction('setup-code','resolvePairingSetupFromConfig'), hostFunction('setup-code','encodePairingSetupCode'),
    hostFunction('setup-code','decodePairingSetupCode'),
  ]);
  const fingerprint = 'ab'.repeat(32);
  const config = {gateway:{bind:'lan',port:19876,tls:{enabled:true},auth:{mode:'token',token:'offline-test'}}};
  const result = await setup(config,{
    env:{}, bootstrapProfile:{roles:['node','operator'],scopes:['operator.approvals','operator.questions','operator.read','operator.talk.secrets','operator.write']},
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

test('原版 limited 角色、已配置的中继路径和远端证书指纹与手机配对响应一致', async () => {
  const [setup,encode,matches] = await Promise.all([
    hostFunction('setup-code','resolvePairingSetupFromConfig'), hostFunction('setup-code','encodePairingSetupCode'),
    hostFunction('device-bootstrap-profile','isMobilePairingSetupBootstrapProfile'),
  ]);
  const profile = {roles:['node','operator'],scopes:['operator.approvals','operator.questions','operator.read','operator.talk.secrets','operator.write']};
  assert.equal(matches(profile),true);
  assert.equal(matches({...profile,scopes:[...profile.scopes,'operator.admin']}),false);
  const url = 'wss://private-relay.example/r/home';
  const remotePin = 'cd'.repeat(32);
  for (const pinned of [false,true]) {
    const config = {gateway:{auth:{mode:'token',token:'offline'},...(pinned && {remote:{url,tlsFingerprint:remotePin}})},
      ...(!pinned && {plugins:{entries:{'device-pair':{config:{publicUrl:url}}}}})};
    const result = await setup(config,{env:{},bootstrapProfile:profile,
      issuedBootstrap:{setupId:'test',token:'offline',expiresAtMs:Date.now()+60000}});
    assert.equal(result.ok,true);
    const setupCode = encode(result.payload);
    const pairing = new TvPairing(async (method,params) => {
      if (method === 'device.pair.list') return {paired:[{deviceId:'phone',role:'operator',scopes:['operator.admin'],
        tokens:[{role:'operator',scopes:['operator.admin']}]}]};
      assert.deepEqual(params,{bootstrapProfile:'limited',includeQr:false});
      return {setupCode,gatewayUrl:result.payload.url,urlSource:result.urlSource,access:result.access};
    },assert.fail);
    assert.deepEqual(await pairing.create('phone',{gatewayTlsFingerprint:'ab'.repeat(32)},() => {}),
      {setupCode,url,...(pinned && {tlsFingerprintSha256:remotePin})});
  }
});

test('宿主区分物理对端和转发地址，私网来源可经代理，来源地址本身不足以识别直连', async () => {
  const ingress = await hostFunction('ingress-attribution','prepareGatewayIngressAttribution');
  const classify = (peer,headers, trustedProxies) => ingress({
    req:{socket:{remoteAddress:peer},headers},trustedProxies,
  });
  assert.equal(classify('192.168.1.7',{},[]).kind,'direct-remote');
  assert.equal(classify('192.168.1.7',{'x-forwarded-for':'192.168.1.8'},[]).kind,'unattributable-proxy');
  const relay = classify('127.0.0.1',{'x-forwarded-for':'192.168.1.7'},['127.0.0.1']);
  assert.equal(relay.kind,'trusted-proxy');
  assert.equal(relay.clientIp,'192.168.1.7');
});
