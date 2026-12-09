import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable, Writable } from 'node:stream';
import { openFcm } from '../lib/fcm.js';
import { PhonePush } from '../lib/push.js';
import { registerPushTurnHooks } from '../lib/push-turn.js';
import { HomeGateway, registerMethods } from '../lib/gateway.js';
import { Inbox } from '../lib/store.js';
import { readConfig } from '../lib/config.js';
import { hostFunction } from '../test-support/host.mjs';

const dir = fileURLToPath(new URL('.',import.meta.url));
const {privateKey,publicKey} = generateKeyPairSync('rsa',{modulusLength:2048});
const oauth = 'https://oauth2.googleapis.com/token';
const sendUrl = 'https://fcm.googleapis.com/v1/projects/home-test/messages:send';
const deviceId = '1'.repeat(64), second = '2'.repeat(64);
const fcmToken = 'fcm-private-address';
const oauthResult = {status:200,json:{access_token:'private-bearer',expires_in:3600}};
const ok = {status:200,json:{name:'projects/home-test/messages/1'}};
const stale = {status:404,json:{error:{status:'NOT_FOUND',details:[
  {'@type':'type.googleapis.com/google.firebase.fcm.v1.FcmError',errorCode:'UNREGISTERED'},
]}}};
const buildEvent = await hostFunction('approval-shared','buildRequestedApprovalEvent');
const withGateway = await hostFunction('gateway-request-scope','withPluginRuntimeGatewayContextResolver');

function setup(t) {
  const root = mkdtempSync(join(dir,'.test-push-'));
  const serviceAccountPath = join(root,'account.json');
  writeFileSync(serviceAccountPath,JSON.stringify({project_id:'home-test',client_email:'push@example.invalid',
    private_key:privateKey.export({type:'pkcs8',format:'pem'}),token_uri:'https://unused.invalid/token'}),{mode:0o600});
  const store = new Inbox(root), logs = [];
  const logger = {info: s => logs.push(s),warn: s => logs.push(s)};
  const config = readConfig({users:[{id:'a',role:'adult',pairedDeviceId:deviceId},{id:'b',role:'adult',pairedDeviceId:second}]});
  const home = {store,config,now:() => state.now};
  const paired = [deviceId,second].map(id => ({deviceId:id,roles:['operator'],tokens:{
    operator:{role:'operator',scopes:['operator.approvals','operator.write']},
  }}));
  const state = {now:1800000000000,respond: async url => url === oauth ? oauthResult : ok};
  const requests = [];
  const sender = openFcm(serviceAccountPath,logger,async (url,options) => {
    requests.push({url,...options});
    return state.respond(url,options);
  },() => state.now);
  const push = new PhonePush(home,sender,logger,async () => ({paired}));
  store.registerPush(deviceId,fcmToken,true);
  t.after(() => { push.close(); store.close(); rmSync(root,{force:true,recursive:true}); });
  return {root,store,push,state,paired,logger,logs,requests,serviceAccountPath,
    notify:() => push.notify(deviceId,'reminder',() => true)};
}

test('专用 HTTPS Agent 向两个固定端点 POST，签名可验证，并在提前五分钟时合并刷新', async t => {
  const f = setup(t);
  const sender = openFcm(f.serviceAccountPath,f.logger,undefined,() => f.state.now);
  t.after(() => sender.close());
  const wire = [];
  t.mock.method(https,'request',(url,options,callback) => {
    return new Writable({write(chunk,_enc,done) {
      wire.push({url,options,body:chunk.toString()});
      done();
    },final(done) {
      const reply = url === oauth ? oauthResult : ok;
      const res = Readable.from([Buffer.from(JSON.stringify(reply.json))]);
      res.statusCode = reply.status;
      callback(res);
      done();
    }});
  });
  const send = () => sender.send('approval',fcmToken,() => true,() => true,assert.fail);
  await Promise.all([send(),send()]);
  assert.deepEqual(wire.map(r => r.url),[oauth,sendUrl,sendUrl]);
  const {agent} = wire[0].options;
  assert.ok(agent instanceof https.Agent);
  assert.notEqual(agent,https.globalAgent);
  assert.ok(wire.every(r => r.options.agent === agent && r.options.method === 'POST'));
  const grant = new URLSearchParams(wire[0].body);
  assert.equal(grant.get('grant_type'),'urn:ietf:params:oauth:grant-type:jwt-bearer');
  const [header,claims,sig] = grant.get('assertion').split('.');
  assert.deepEqual(JSON.parse(Buffer.from(header,'base64url')),{alg:'RS256',typ:'JWT'});
  const iat = f.state.now / 1000;
  assert.deepEqual(JSON.parse(Buffer.from(claims,'base64url')),{iss:'push@example.invalid',
    scope:'https://www.googleapis.com/auth/firebase.messaging',aud:oauth,iat,exp:iat+3600});
  assert.ok(verify('RSA-SHA256',Buffer.from(header+'.'+claims),publicKey,Buffer.from(sig,'base64url')));
  assert.equal(wire[1].options.headers.authorization,'Bearer private-bearer');
  f.state.now += 3299999;
  await send();
  assert.equal(wire.at(-1).url,sendUrl);
  f.state.now++;
  await Promise.all([send(),send()]);
  assert.deepEqual(wire.map(r => r.url),[oauth,sendUrl,sendUrl,sendUrl,oauth,sendUrl,sendUrl]);
});

test('按真实宿主审批事件和登记身份定向推送，正反两种事件均不携带请求内容', async t => {
  const f = setup(t);
  let onEvent, starts = 0, stops = 0;
  const records = new Map();
  const current = record => records.get(record.id) === record;
  const manager = {getLiveSnapshot:id => records.get(id),isPendingDeliveryCurrent:current};
  const gateway = {execApprovalManager:manager,pluginApprovalManager:manager};
  const client = {start() { starts++; },stop() { stops++; }};
  await withGateway(() => gateway,() => f.push.start({},async config => { onEvent = config.onEvent; return client; }));
  await f.push.connecting;
  assert.equal(starts,1);
  f.store.registerPush(second,'second-private-address',true);
  for (const kind of ['exec','plugin']) {
    f.state.now += 60000;
    const record = {id:kind,createdAtMs:17,expiresAtMs:Date.now()+60000,
      request:{command:'私有命令',title:'联系人姓名',description:'验证码 123456'},
      approvalReviewerDeviceIds:[deviceId,deviceId],requestedByDeviceId:second};
    records.set(kind,record);
    const payload = buildEvent(record,kind);
    await onEvent({event:kind+'.approval.resolved',payload});
    await onEvent({event:kind+'.approval.requested',payload:{...payload,createdAtMs:18}});
    await onEvent({event:kind+'.approval.requested',payload});
    await onEvent({event:kind+'.approval.requested',payload});
  }
  const alerts = f.requests.filter(r => r.url === sendUrl).map(r => JSON.parse(r.body).message);
  const expected = {token:fcmToken,data:{kind:'approval',title:'Vivic',body:'Vivic 需要你确认一下'},
    android:{priority:'HIGH'}};
  assert.deepEqual(alerts,[expected,expected]);
  f.push.close();
  assert.equal(stops,1);
});

test('无审批权限、被撤销、无收件人、伪造设备字段或已结束的审批均跳过', async t => {
  const f = setup(t);
  let record = {id:'a',createdAtMs:1,request:{},requestedByDeviceId:deviceId};
  let active = true;
  const gateway = {execApprovalManager:{getLiveSnapshot:()=>record,isPendingDeliveryCurrent:()=>active}};
  const notify = () => f.push.approval({event:'exec.approval.requested',
    payload:{id:'a',createdAtMs:1,request:{deviceId,approvalReviewerDeviceIds:[deviceId]}}},() => gateway);
  for (const token of [{role:'operator',scopes:['operator.write']},{role:'operator',scopes:['operator.approvals']},
    {role:'operator',scopes:['operator.admin'],revokedAtMs:1}]) {
    f.paired[0].tokens = {operator:token};
    record = {...record};
    await notify();
  }
  f.paired[0].tokens = {operator:{role:'operator',scopes:['operator.admin']}};
  record = {...record,requestedByDeviceId:undefined};
  await notify();
  record = {...record,requestedByDeviceId:deviceId};
  active = false;
  await notify();
  assert.equal(f.requests.filter(r => r.url === sendUrl).length,0);
  active = true;
  await notify();
  assert.equal(f.requests.filter(r => r.url === sendUrl).length,1);
});

test('电视打开原通知成功时免推，节点无应答或离线时只给原属手机发固定提醒', async t => {
  const f = setup(t);
  const tv = '3'.repeat(64);
  const config = f.push.home.config;
  config.tvs.add(tv);
  config.byUser.get('a').familyGroups = ['家庭群'];
  let responsive = true;
  const home = new HomeGateway(config,f.store,{deliver:async () => { if (!responsive) throw Error('节点不可用'); }});
  home.push = f.push;
  home.viewers.set(tv,{ready:true,userId:'a'});
  f.store.registerPush(second,'another-device',true);
  const item = f.store.change('a',{key:'private-notification-key',phoneDeviceId:deviceId,
    postedAt:Date.now(),packageName:'com.tencent.mm',appName:'私有应用'},
  {kind:'needsConfirm',title:'联系人',body:'验证码 123456',rule:'familyGroups',match:'家庭群'}).after;
  const methods = new Map();
  registerMethods({registerGatewayMethod:(name,fn) => methods.set(name,fn)},() => home);
  const client = {connId:'tv',connect:{device:{id:tv},role:'operator',scopes:['operator.read']},
    internal:{authenticatedOperator:true}};
  const context = {nodeRegistry:new Map([[deviceId,{connId:'phone'}]])};
  async function confirm() {
    let code;
    await methods.get('vivic.tv.confirm.request')({client,context,params:{confirmId:item.id},
      respond:(ok,_value,error) => { code = ok ? 'OK' : error.code; }});
    return code;
  }
  assert.equal(await confirm(),'OK');
  assert.equal(f.requests.length,0);
  responsive = false;
  assert.equal(await confirm(),'UNAVAILABLE');
  context.nodeRegistry.clear();
  assert.equal(await confirm(),'UNAVAILABLE');
  await new Promise(resolve => setImmediate(resolve));
  const messages = f.requests.filter(r => r.url === sendUrl).map(r => JSON.parse(r.body).message);
  const expected = {token:fcmToken,data:{kind:'reminder',title:'Vivic',body:'Vivic 有一条提醒'},
    android:{priority:'HIGH'}};
  assert.deepEqual(messages,[expected]);
});

test('FCM 仅按确诊的 token 错误删除当前登记，其他错误保留地址且不重试',async t => {
  const f = setup(t);
  const badRequest = field => ({status:400,json:{error:{status:'INVALID_ARGUMENT',details:[
    {'@type':'type.googleapis.com/google.rpc.BadRequest',fieldViolations:[{field}]},
  ]}}});
  for (const [response,remove] of [[stale,true],[badRequest('message.token'),true],
    [{status:400,json:{error:{status:'INVALID_ARGUMENT',message:'The registration token is not a valid FCM registration token'}}},true],
    [badRequest('message.android.priority'),false],[{status:404,json:{error:{status:'NOT_FOUND',message:'Project not found'}}},false],
    [{status:403},false],[{status:429},false],[{status:503,json:{error:{message:fcmToken}}},false]]) {
    f.state.now += 60000;
    f.store.registerPush(deviceId,fcmToken);
    f.store.registerPush(second,'unrelated');
    let sends = 0;
    f.state.respond = async url => url === oauth ? oauthResult : (++sends,response);
    await f.notify();
    assert.equal(sends,1);
    assert.equal(f.store.pushToken(deviceId),remove ? undefined : fcmToken);
    assert.equal(f.store.pushToken(second),'unrelated');
  }
  assert.doesNotMatch(JSON.stringify(f.logs),/fcm-private-address|private-bearer/);
});

test('FCM 回应前换发的 token 得以保留，授权等待期间注销或服务停止会取消投递',async t => {
  const f = setup(t);
  f.state.respond = async url => {
    if (url === oauth) return oauthResult;
    f.store.registerPush(deviceId,'replacement');
    return stale;
  };
  await f.notify();
  assert.equal(f.store.pushToken(deviceId),'replacement');
  f.state.now += 3600000;
  f.state.respond = async url => {
    assert.equal(url,oauth);
    f.store.unregisterPush(deviceId);
    return oauthResult;
  };
  await f.notify();
  f.store.registerPush(deviceId,'reopened');
  f.state.now += 3600000;
  f.state.respond = async url => { assert.equal(url,oauth); f.push.close(); return oauthResult; };
  await f.notify();
  assert.equal(f.requests.filter(r => r.url === sendUrl).length,1);
  assert.equal(f.store.pushToken(deviceId),'reopened');
});

test('离线解绑后 FCM 返回 404 NOT_FOUND 和 UNREGISTERED，后续提醒跳过旧地址',async t => {
  const f = setup(t);
  const sent = [];
  f.state.respond = async (url,options) => {
    if (url === oauth) return oauthResult;
    const {token} = JSON.parse(options.body).message;
    sent.push(token);
    return token === fcmToken ? stale : ok;
  };
  await f.notify();
  assert.equal(f.store.pushToken(deviceId),undefined);
  f.state.now += 60000;
  await f.notify();
  f.store.registerPush(deviceId,'new-address');
  await f.notify();
  assert.deepEqual(sent,[fcmToken,'new-address']);
});

test('授权失败不发送、不清除设备、不记录服务端回显', async t => {
  const f = setup(t);
  f.state.respond = async () => ({status:404,json:{error:'private-bearer'}});
  await f.notify();
  assert.deepEqual(f.requests.map(r => r.url),[oauth]);
  assert.equal(f.store.pushToken(deviceId),fcmToken);
  assert.deepEqual(f.logs,['FCM 授权或推送失败']);
});

const buildAgentContext = await hostFunction('hook-context','buildAgentHookContext');
const buildChatCaller = await hostFunction('gateway-client-identity','resolveChatSendCallerContext');
const withRequest = await hostFunction('gateway-request-scope','withPluginRuntimeGatewayRequestScope');
const phoneKey = id => 'agent:main:node-' + id.slice(0,12);
const privateReply = '联系人和验证码 123456';
const completed = (content = privateReply) => ({success:true,messages:[{role:'assistant',stopReason:'stop',content}]});

function turnFixture(t) {
  const f = setup(t);
  const hooks = new Map(), sessions = new Map(), jobs = new Map();
  const gateway = {nodeRegistry:new Map(),cron:{getJob:id => jobs.get(id)}};
  f.store.registerPush(second,'second-token',false);
  const api = {on:(hook,fn) => hooks.set(hook,fn), logger:f.logger,
    runtime:{agent:{session:{resolveStorePath:() => '',getSessionEntryAsync:async ({sessionKey}) => sessions.get(sessionKey)}}}};
  f.push.start({},async () => ({start(){},stop(){}}),() => gateway);
  registerPushTurnHooks(api,() => f.push);
  const end = (trigger,event = completed(),ctx = {}) => hooks.get('agent_end')(event,buildAgentContext({
    agentId:'main',sessionKey:phoneKey(deviceId),sessionId:'s',runId:'r',trigger,...ctx}));
  const alerts = () => f.requests.filter(r => r.url === sendUrl).map(r => JSON.parse(r.body).message);
  return {...f,hooks,sessions,jobs,gateway,end,alerts};
}

test('agent_end 按本回合最后的可见答案判断；静默、仅工具或思考、失败及 heartbeat 免推',async t => {
  const f = turnFixture(t);
  const sig = phase => JSON.stringify({v:1,id:'part',phase});
  for (const content of ['', ' \n', ' no_reply ', '[[reply_to_current]] NO_REPLY', '**HEARTBEAT_OK**',
    '<think>内部推理</think>', [{type:'thinking',thinking:privateReply}], [{type:'toolCall',name:'read'}],
    [{type:'text',text:privateReply,textSignature:sig('commentary')},{type:'text',text:'NO_REPLY',textSignature:sig('final_answer')}],
    [{type:'text',text:'NO_'},{type:'text',text:'REPLY'}]]) {
    await f.end('cron',completed(content));
  }
  await f.end('cron',{success:true,messages:[...completed().messages,{role:'user',content:'本轮没有回答'}]});
  await f.end('cron',{success:true,messages:[{role:'assistant',stopReason:'toolUse',content:privateReply}]});
  await f.end('cron',{success:false,messages:completed().messages});
  await f.end('heartbeat');
  await f.end('user',completed('NO_REPLY'));
  await f.end('event');
  assert.equal(f.requests.length,0);
  f.gateway.nodeRegistry.set(deviceId,{connId:'connected'});
  const visible = completed([{type:'text',text:privateReply+'，文中提到 NO_REPLY。'}]);
  visible.messages.push({role:'custom',customType:'openclaw.nested-tool.v1',content:'宿主附加的工具观测'});
  await f.end('cron',visible);
  assert.deepEqual(f.alerts(),[{token:fcmToken,data:{kind:'reminder',title:'Vivic',body:'Vivic 有一条提醒'},
    android:{priority:'HIGH'}}]);
});

test('离线回复按 chat.send 的发起设备或会话归属投递；复查断线、重连及未知网关状态',async t => {
  const f = turnFixture(t), sessionKey = 'agent:main:shared', ctx = {sessionKey};
  const client = {connId:'phone',connect:{role:'operator',device:{id:second},client:{id:'openclaw-android'},scopes:['operator.write']},
    internal:{authenticatedOperator:true}};
  const msg = buildChatCaller(client);
  const dispatch = runId => f.hooks.get('reply_dispatch')({ctx:msg,runId,sessionKey});
  dispatch('r');
  f.gateway.nodeRegistry.set(second,client);
  await f.end('user',completed(),ctx);
  assert.deepEqual(f.requests,[]);
  f.gateway.nodeRegistry.clear();
  f.state.respond = async url => {
    assert.equal(url,oauth);
    f.gateway.nodeRegistry.set(second,client);
    return oauthResult;
  };
  dispatch('reconnect');
  await f.end('user',completed(),{sessionKey,runId:'reconnect'});
  assert.deepEqual(f.alerts(),[]);
  f.gateway.nodeRegistry.clear();
  f.state.respond = async () => ok;
  dispatch('disconnected');
  await f.end('user',completed(),{sessionKey,runId:'disconnected'});
  assert.deepEqual(f.alerts(),[{token:'second-token',data:{kind:'reply',title:'Vivic',body:'Vivic 回复你了'},
    android:{priority:'HIGH'}}]);

  // Tool-restricted chat.send has message_received even when the claiming dispatch hook is skipped.
  const web = {messageId:'r2',sessionKey,content:privateReply,metadata:{provider:'webchat',surface:'webchat'}};
  withRequest({client:{...client,connect:{...client.connect,device:{id:deviceId}}}},
    () => f.hooks.get('message_received')(web,{sessionKey}));
  await f.end('user',completed(),{sessionKey,runId:'r2'});
  assert.equal(f.alerts()[1].token,fcmToken);

  f.state.now += 60000;
  await f.end('user',completed(),{sessionKey,runId:'unknown',senderId:deviceId});
  dispatch('mismatch');
  await f.end('user',completed(),{sessionKey:phoneKey(deviceId),runId:'mismatch'});
  f.push.resolveGateway = () => undefined;
  await f.end('user',completed(),{runId:'offline-unknown'});
  assert.equal(f.alerts().length,2);
});

test('电脑从任一网页入口发起或两个入口的设备冲突时，家人的离线手机都不收回复',async t => {
  const f = turnFixture(t), sessionKey = phoneKey(second);
  const desktop = {connId:'desktop',connect:{device:{id:'3'.repeat(64)},role:'operator',scopes:['operator.write']},
    internal:{authenticatedOperator:true}};
  const dispatch = runId => f.hooks.get('reply_dispatch')({ctx:buildChatCaller(desktop),sessionKey,runId});
  const received = (runId,client) => withRequest({client},() => f.hooks.get('message_received')({
    metadata:{provider:'webchat',surface:'webchat'},messageId:runId,sessionKey},{sessionKey}));
  dispatch('dispatch-only');
  await f.end('user',completed(),{sessionKey,runId:'dispatch-only'});
  received('received-only',desktop);
  await f.end('user',completed(),{sessionKey,runId:'received-only'});
  dispatch('conflict');
  received('conflict',{...desktop,connect:{...desktop.connect,device:{id:deviceId}}});
  await f.end('user',completed(),{sessionKey,runId:'conflict'});
  assert.deepEqual(f.alerts(),[]);

  await f.end('user',completed(),{sessionKey,runId:'no-origin'});
  assert.deepEqual(f.alerts().map(m => m.token),['second-token']);
});

test('明确关闭投递的定时任务跳过手机会话和默认主人，开启投递后才发提醒',async t => {
  const f = turnFixture(t), jobId = 'job', isolated = 'agent:main:cron:job:run:isolated';
  f.paired[0].createdAtMs = 1;
  f.paired[0].tokens.operator.scopes = ['operator.admin'];
  f.paired[0].scopes = ['operator.admin'];
  f.jobs.set(jobId,{delivery:{mode:'none'}});
  for (const sessionKey of [phoneKey(second),isolated])
    await f.end('cron',completed(),{jobId,sessionKey});
  assert.deepEqual(f.alerts(),[]);

  f.jobs.set(jobId,{delivery:{mode:'announce'}});
  for (const sessionKey of [phoneKey(second),isolated])
    await f.end('cron',completed(),{jobId,sessionKey});
  assert.deepEqual(f.alerts().map(m => m.token),['second-token',fcmToken]);
});

test('归属已知的会话和独立 cron 回到对应手机；无法归属的 cron 只找最早配对的有效成年主人',async t => {
  const f = turnFixture(t), sessionKey = 'agent:main:cron:job:run:isolated';
  f.gateway.nodeRegistry.set(second,{connId:'online'});
  f.paired.reverse();
  const owner = (id,since) => {
    const d = f.paired.find(d => d.deviceId === id);
    d.createdAtMs = since;
    d.scopes = ['operator.admin'];
    d.tokens.operator.scopes = d.scopes;
  };
  owner(deviceId,10);
  owner(second,20);
  f.sessions.set(sessionKey,{sessionId:'s',createdActor:{type:'human',source:'profile',id:'a'}});
  f.jobs.set('job',{sourceConversation:{sessionKey:phoneKey(second),sessionId:'source'}});
  await f.end('cron',completed(),{sessionKey,jobId:'job'});
  assert.deepEqual(f.alerts().map(m => m.token),['second-token']);
  f.sessions.clear();
  await f.end('cron',completed(),{sessionKey});
  assert.deepEqual(f.alerts().map(m => m.token),['second-token',fcmToken]);
  f.state.now += 60000;
  f.sessions.set(sessionKey,{sessionId:'s',owner:{actor:{type:'human',id:'b'}}});
  f.gateway.nodeRegistry.clear();
  await f.end('user',completed(),{sessionKey});
  await f.end('user',completed(),{sessionKey,sessionId:'replacement'});
  assert.deepEqual(f.alerts().map(m => m.token),['second-token',fcmToken,'second-token']);
  f.store.unregisterPush(second);
  await f.end('cron',completed(),{sessionKey}); // Known user without a registration never falls through to the owner.
  f.paired.forEach(d => { d.tokens.operator.revokedAtMs = 42; });
  await f.end('cron',completed(),{sessionKey:'agent:main:cron:other'});
  assert.equal(f.alerts().length,3);
});

test('同一用户同 kind 并发及 60 秒窗口内只发一次，类型、用户和窗口边界独立',async t => {
  const f = turnFixture(t);
  await Promise.all([f.end('user'),f.end('user'),f.end('cron'),f.notify(),
    f.end('user',completed(),{sessionKey:phoneKey(second)})]);
  const sent = () => f.alerts().map(m => m.token+' '+m.data.kind).sort();
  assert.deepEqual(sent(),[fcmToken+' reminder',fcmToken+' reply','second-token reply'].sort());
  f.state.now += 59999;
  await f.end('user');
  assert.equal(f.alerts().length,3);
  const reopened = new Inbox(f.root);
  try { assert.equal(reopened.claimPush('a','reply',f.state.now),false); } finally { reopened.close(); }
  f.state.now++;
  await f.end('user');
  assert.equal(f.alerts().length,4);
  assert.equal(f.alerts().at(-1).data.kind,'reply');
  assert.doesNotMatch(JSON.stringify(f.alerts())+JSON.stringify(f.logs),/联系人|123456/);
});

test('最终回复只有宿主标记的可交付媒体时仍发提醒，只传固定字段',async t => {
  const f = turnFixture(t);
  const event = completed([]);
  event.messages[0].openclawDelivery = {mediaUrls:['./私有文件.png']};
  await f.end('cron',event);
  assert.equal(f.alerts().length,1);
  assert.deepEqual(f.alerts()[0].data,{kind:'reminder',title:'Vivic',body:'Vivic 有一条提醒'});
  assert.doesNotMatch(JSON.stringify(f.alerts())+JSON.stringify(f.logs),/私有文件/);
});
