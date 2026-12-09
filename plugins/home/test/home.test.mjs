import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import plugin, { registerHome } from '../index.js';
import { shouldMask } from '../lib/classify.js';
import { week } from '../lib/store.js';
import manifest from '../openclaw.plugin.json' with { type: 'json' };
import classificationCases from '../../../docs/inbox-classification-cases.json' with { type: 'json' };
import cases from '../../../docs/inbox-mask-cases.json' with { type: 'json' };
import { hostFunction } from '../test-support/host.mjs';

const createGatewayEvents = await hostFunction('gateway-events','createPluginServiceGatewayEvents');

const adult = 'a'.repeat(64), other = 'b'.repeat(64), child = 'c'.repeat(64), guest = 'd'.repeat(64);
const tv = '1'.repeat(64), tv2 = '2'.repeat(64), stranger = 'e'.repeat(64);
const people = [
  { id: 'a', role: 'adult', pairedDeviceId: adult, familyGroups: ['家庭群'], familyContacts: ['妈妈'] },
  { id: 'b', role: 'adult', pairedDeviceId: other },
  { id: 'c', role: 'child', pairedDeviceId: child },
  { id: 'd', role: 'guest', pairedDeviceId: guest },
];
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=';
const parcelKey = randomUUID(), groupKey = randomUUID();
const parcel = (extra = {}) => ({ change: 'posted', key: parcelKey, packageName: 'com.cainiao.wireless',
  appName: '菜鸟', postedAt: Date.now(), title: '包裹到站', text: '取件码 3-28-1946', ...extra });
const group = (extra = {}) => parcel({ key: groupKey, packageName: 'com.tencent.mm', appName: '微信',
  title: '妈妈', text: '几点回家？', isGroup: true, conversationTitle: '家庭群', ...extra });
const directory = fileURLToPath(new URL('.', import.meta.url));

function fixture(t, packages, overrides = {}) {
  const root = mkdtempSync(join(directory, '.test-home-'));
  const methods = new Map(), policies = new Map(), hooks = new Map(), pushes = [], logs = [], broadcasts = [];
  const logger = Object.fromEntries(['debug','info','warn','error','trace'].map(l => [l, (...args) => logs.push(args)]));
  let service, rpcHook;
  const jobs = [], calls = [], devices = [
    {deviceId:other, createdAtMs:20}, {deviceId:adult,createdAtMs:10,displayName:'主人手机',roles:['operator'],scopes:['operator.admin'],tokens:[{role:'operator',scopes:['operator.admin']}]},
    {deviceId:child,createdAtMs:30}, {deviceId:stranger,createdAtMs:1}, {deviceId:tv,createdAtMs:0},
  ];
  const scheduler = {signal:new AbortController().signal, schedule: job => jobs.push(job)};
  const online = new Map([tv,tv2].map(id => [id,{connId:'node-'+id}]));
  const context = {gatewayTlsFingerprint:'aa:'.repeat(31)+'aa',nodeRegistry:online};
  const api = { pluginConfig: { users: overrides.users ?? people, tvDeviceIds: overrides.tvDeviceIds ?? [tv, tv2], packages,
      push:{fcm:{serviceAccountPath:join(root,'missing-fcm.json')}} }, config: { gateway: { bind:'lan', port: 18789, tls: { enabled: true } } },
    runtime: { llm:overrides.llm, state: { resolveStateDir: () => root } }, logger,
    on(name, handler) { hooks.set(name,handler); },
    registerGatewayMethod(name, handler, { scope }) { methods.set(name, { handler, scope }); },
    registerNodeInvokePolicy(policy) {
      assert.deepEqual(policy.defaultPlatforms, ['android']);
      for (const command of policy.commands) policies.set(command, policy.handle);
    },
    registerService(record) { service = record; },
  };
  async function route(request) {
    return policies.get(request.command)({ client:{connId:'connection'}, ...structuredClone(request), invokeNode: () => {
      pushes.push({ nodeId: request.nodeId, command: request.command, params: request.params });
      return overrides.nodeReply ? overrides.nodeReply(request) : { ok: true, payload:true };
    } });
  }
  const install = () => {
    registerHome(api, async (method, options, request, runtime) => {
      calls.push({method,request,scopes:runtime.scopes});
      if (method === 'device.pair.list') return {paired:structuredClone(devices)};
      if (method === 'device.pair.remove') {
        const index = devices.findIndex(d => d.deviceId === request.deviceId);
        assert.notEqual(index,-1);
        return devices.splice(index,1)[0];
      }
      if (method === 'device.pair.setupCode') return {access:'limited',setupCode:'host-issued-code',
        urlSource:'gateway.bind=lan',gatewayUrl:'wss://192.168.1.10:18789'};
      assert.equal(method, 'node.invoke');
      assert.equal(options.expectUrl, 'wss://127.0.0.1:18789');
      assert.deepEqual(runtime.scopes, ['operator.write']);
      return rpcHook ? rpcHook(request, route) : route(request);
    }, () => new Set(['wss://192.168.1.10:18789']), async (method,request) => {
      assert.equal(method,'node.invoke');
      const result = rpcHook ? await rpcHook(request,route) : await route(request);
      return result.ok ? {ok:true,payload:result} : {ok:false,error:result};
    });
    const gatewayEvents = createGatewayEvents({
      pluginId: service.id, lease: { assertActive() {} }, broadcast: (...frame) => broadcasts.push(frame),
    });
    const beforeStart = logs.length;
    service.start({ config: api.config, scheduler, logger, gatewayEvents });
    assert.deepEqual(logs.splice(beforeStart),[['未配置 FCM 服务帐号，安卓系统推送已关闭']]);
  };
  install();
  t.after(() => { service.stop(); rmSync(root, { recursive: true, force: true }); });
  async function request(device, name, params = {}, extra = {}) {
    const method = methods.get('vivic.' + name);
    const scopes = extra.connect?.scopes ?? ([tv, tv2].includes(device) ? ['operator.read','operator.talk'] : ['operator.read','operator.write']);
    if (!scopes.includes(method.scope)) return { error: { code: 'FORBIDDEN' } };
    const client = { connId: 'connection', connect: { role: 'operator', scopes, device: { id: device } },
      internal: { authenticatedOperator: true }, ...extra };
    let response;
    await method.handler({ client, context, params, respond(ok, value, error) { response = ok ? value : { error }; } });
    return response;
  }
  const storeDir = join(root, manifest.id);
  function query(sql) {
    const db = new DatabaseSync(join(storeDir, 'inbox.sqlite'), { readOnly: true });
    try { return db.prepare(sql).all().map(r => ({ ...r })); } finally { db.close(); }
  }
  return { methods, policies, hooks, pushes, logs, broadcasts, request, storeDir, query, route, jobs, calls, devices, context,
    intercept(fn) { rpcHook = fn; }, restart() { service.stop(); install(); },
    select: (device = adult, userId = 'a', tvId = tv) => request(device, 'tv.users.switch', { tvId, userId }),
    digest: (userId = 'a', device = tv) => request(device, 'tv.digest.list', { userId }),
    ingest: (p, device = adult) => request(device, 'inbox.ingest', p),
    list: (device = adult) => request(device, 'inbox.list'),
  };
}

function missing(result) { assert.equal(result.error?.code, 'FORBIDDEN'); }
function ok(result) { assert.equal(result.ok, true); }
function stateFrame(tvId,userId) { return ['plugin.vivic-home.state',{tvId,userId},'operator.read']; }
function databaseExcludes(dir, secrets) {
  for (const file of readdirSync(dir)) {
    const bytes = readFileSync(join(dir, file));
    for (const value of secrets) assert.equal(bytes.includes(Buffer.from(value)), false, '库文件含测试标记');
  }
}

test('插件入口、宿主权限与节点命令清单', t => {
  const f = fixture(t);
  assert.equal(plugin.id, 'vivic-home');
  assert.deepEqual([...f.hooks.keys()].sort(),['agent_end','message_received','reply_dispatch']);
  assert.deepEqual(manifest.contracts.gatewayMethodDispatch, ['authenticated-request']);
  assert.deepEqual(Object.fromEntries([...f.methods].map(([k,v]) => [k,v.scope])), {
    'vivic.inbox.ingest':'operator.write', 'vivic.inbox.list':'operator.read', 'vivic.tv.users.switch':'operator.read',
    'vivic.push.register':'operator.write', 'vivic.push.unregister':'operator.write',
    'vivic.tv.users.list':'operator.read', 'vivic.tv.ask':'operator.read', 'vivic.tv.state.get':'operator.read',
    'vivic.tv.devices.list':'operator.read', 'vivic.tv.devices.revoke':'operator.read', 'vivic.tv.pair.create':'operator.write',
    'vivic.tv.digest.list':'operator.read', 'vivic.tv.confirm.request':'operator.read', 'vivic.tv.image.get':'operator.read',
    'vivic.tv.focus.report':'operator.read', 'vivic.tv.key':'operator.write', 'vivic.tv.text':'operator.write',
    'vivic.tv.media':'operator.write', 'vivic.tv.wifi.list':'operator.write', 'vivic.tv.wifi.join':'operator.write',
  });
  assert.deepEqual([...f.policies.keys()].sort(), ['vivic.inbox.open','vivic.tv.answer.push','vivic.tv.digest.push',
    'vivic.tv.key','vivic.tv.media','vivic.tv.text','vivic.tv.wifi.join','vivic.tv.wifi.list']);
});

test('手机推送登记按设备持久化，两种写方法都沿用收件箱鉴权', async t => {
  const f = fixture(t);
  const params = {token:'私有登记地址',platform:'fcm'};
  const register = (device, p = params) => f.request(device,'push.register',p);
  for (const device of [tv,guest,stranger]) {
    missing(await register(device));
    missing(await f.request(device,'push.unregister'));
  }
  for (const method of ['push.register','push.unregister']) {
    for (const extra of [{internal:{}},{internal:{authenticatedOperator:true,syntheticClient:true}},{invalidated:true}])
      missing(await f.request(adult,method,method.endsWith('.register') ? params : {},extra));
  }
  for (const p of [{}, {...params,token:'   '}, {...params,token:1}, {...params,token:'a'.repeat(4097)},
    {...params,platform:'apns'}, {...params,deviceId:other}]) assert.equal((await register(adult,p)).error.code,'INVALID_REQUEST');
  ok(await register(adult,{...params,token:'a'.repeat(4096)}));
  ok(await register(adult));
  ok(await register(child,{...params,token:'儿童地址'}));
  f.restart();
  const rows = () => f.query('SELECT device_id,token FROM push_devices ORDER BY device_id');
  assert.deepEqual(rows(),[{device_id:adult,token:params.token},{device_id:child,token:'儿童地址'}]);
  assert.equal((await f.request(child,'push.unregister',{deviceId:adult})).error.code,'INVALID_REQUEST');
  ok(await f.request(child,'push.unregister'));
  ok(await f.request(child,'push.unregister'));
  assert.equal((await register(other)).error.code,'INVALID_REQUEST');
  assert.deepEqual(rows(),[{device_id:adult,token:params.token}]);
  ok(await f.request(adult,'push.unregister'));
  ok(await register(other));
  assert.deepEqual(rows(),[{device_id:other,token:params.token}]);
  assert.doesNotMatch(JSON.stringify(f.logs),/私有登记地址|儿童地址/);
});

test('手机换发推送地址后重新登记，网关重启仍只保留新地址', async t => {
  const f = fixture(t);
  for (const token of ['解绑前的地址','重新绑定后的地址'])
    ok(await f.request(adult,'push.register',{platform:'fcm',token}));
  f.restart();
  assert.deepEqual(f.query('SELECT device_id,token FROM push_devices'),
    [{device_id:adult,token:'重新绑定后的地址'}]);
});

test('手机和网关共享的遮蔽样例，以及标题、替代文字和分隔码', () => {
  for (const {masked, ...notification} of cases)
    assert.equal(shouldMask(notification), masked, notification.title);
  for (const extra of [{ title:'A3K7X2' }, { conversationTitle:'安全码 452681' }, { text:'Sensitive notification content hidden' },
    { category:'verification' }, { text:'Use code X4T9PL to continue' }, { text:'https://example.invalid/a?next=%25253Fsession_token%25253Dhidden' },
    { text:'取件码 ４ ５ ６ ７，30分钟有效。' }])
    assert.equal(shouldMask({ title:'通知', text:'查看详情', ...extra }), true);
  for (const text of ['取件码 ４５６７，30分钟有效。','明天 9:30 开会。','订单 127409 已送达。','https://example.invalid/events?id=341290'])
    assert.equal(shouldMask({ title:'通知', text }), false);
});

test('凭据问句只有位于通知文本末尾时才能按未作答处理', () => {
  for (const title of ['还记得密码吗？','口令呢','PIN?',"What's the Wi-Fi password?",'Do you remember the password for the office?']) {
    for (const reply of ['*','稍后再说','取件码 4567','还有其他问题吗？']) {
      assert.equal(shouldMask({title,text:reply}),true,title);
      assert.equal(shouldMask({title:'消息',text:title+'\u2028'+reply}),true,title);
    }
    assert.equal(shouldMask({title,text:' \t\n',conversationTitle:'家庭群',category:'msg'}),false,title);
  }
});

test('验证码整条遮蔽，只留指定字段，原文、短码、原始键和图片未入库', async t => {
  const f = fixture(t);
  await f.select();
  for (const [i, p] of cases.filter(c => c.masked).entries()) {
    ok(await f.ingest(parcel({ ...p, masked: false, key:'aaaaaaaa-aaaa-4aaa-8aaa-'+i.toString(16).padStart(12,'a'),
      iconPng: png })));
  }
  ok(await f.ingest(parcel({ key:randomUUID(), masked:true, title:undefined, text:undefined, iconPng:png })));
  ok(await f.ingest(parcel({ key:randomUUID(), title:'private-title-marker',
    text:'私有正文', conversationTitle:'重置链接' })));
  const { items } = await f.list();
  assert.equal(items.length, cases.filter(c => c.masked).length + 2);
  for (const item of items) {
    assert.deepEqual(Object.keys(item).sort(), ['appName','id','kind','masked','packageName','postedAt','userId']);
    assert.equal(item.masked, true);
    assert.match(item.id, /^[\da-f-]{36}$/);
  }
  assert.deepEqual(f.query('SELECT DISTINCT source FROM items'), [{ source:null }]);
  for (const {content} of f.query('SELECT content FROM items'))
    assert.deepEqual(JSON.parse(content), {appName:'菜鸟',kind:'private',masked:true});
  databaseExcludes(f.storeDir, ['private-title-marker','私有正文','raw-mask-key',
    '982631','６９２８４３','５ ７ ３ ９ １ ８','A9C3BX','482 961', ...cases.filter(c=>c.masked).map(c=>c.text),
    ...cases.flatMap(c=>c.masked ? c.text.match(/48[0-9]{4}/g) ?? [] : []), 'SECRET_VALUE', '6 9 2 4 8 3']);
  assert.deepEqual(f.query('SELECT * FROM icons'), []);
  assert.deepEqual(f.logs, []);
  assert.deepEqual(await f.digest(), {items:[]});
  assert.deepEqual(f.pushes, []);
  assert.deepEqual(f.broadcasts, [stateFrame(tv,'a')]);
});

test('短信认证口令仅存遮蔽字段，原短信和 ASCII 口令均无法从 SQLite 文件读回', async t => {
  const f = fixture(t);
  const sms = cases.find(c=>c.text==='本次认证口令为 482961');
  ok(await f.ingest(parcel({key:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',packageName:'com.android.mms',appName:'短信',title:sms.title,text:sms.text})));
  const [item] = (await f.list()).items;
  assert.equal(item.masked,true);
  assert.deepEqual(Object.keys(item).sort(), ['appName','id','kind','masked','packageName','postedAt','userId']);
  databaseExcludes(f.storeDir,[sms.title,sms.text,'482961']);
});

test('短信发放凭据时，凭据的长度和字符集均不影响整条遮蔽', async t => {
  const f = fixture(t);
  await f.select();
  const secrets = ['B7f4M2k9pQ','long-alphabetic-passphrase','树@!峰','%$^&!'];
  const labels = ['Your temporary password is ', 'PIN is ', 'API key: ', '初始密码为', 'Wi-Fi 密码：'];
  for (const label of labels) {
    for (const secret of secrets) {
      const result = await f.ingest(parcel({key:randomUUID(),packageName:'com.android.mms',appName:'短信',
        title:'服务通知',text:label+secret,iconPng:png}));
      assert.deepEqual(result,{ok:true,iconStored:false});
    }
  }
  const {items} = await f.list();
  assert.equal(items.length,labels.length*secrets.length);
  assert.ok(items.every(item=>item.masked && !('text' in item) && !('title' in item)));
  databaseExcludes(f.storeDir,secrets);
  assert.deepEqual(f.logs,[]);
  assert.deepEqual(f.pushes,[]);
});

test('取件密码只公开规范化的取件号码，同条有其他凭据时撤下整个摘要', async t => {
  const f = fixture(t);
  await f.select();
  const order = parcel({title:'驿站提醒',text:'取件密码：３-２８-１９４６，请到前台领取。'});
  ok(await f.ingest(order));
  assert.equal((await f.digest()).items[0].body,'包裹待取，取件码 3-28-1946。');
  ok(await f.ingest({...order,text:order.text+' Wi-Fi 密码：pond.tree$moon'}));
  assert.equal((await f.list()).items[0].masked,true);
  assert.deepEqual((await f.digest()).items,[]);
  assert.deepEqual(f.pushes.map(e=>e.params.op),['added','removed']);
  databaseExcludes(f.storeDir,['pond.tree$moon','请到前台领取']);
});

test('家庭日常只存概括，新建、更新、遮蔽、移除及营销更新均定向同步', async t => {
  const f = fixture(t);
  await f.select();
  await f.select(other,'b',tv2);
  const secret = '秘密路甲号202室';
  const key = randomUUID();
  ok(await f.ingest(parcel({key, text:'包裹到站 ' + secret + ' 电话13800138000 订单112233445566 取件码 3-28-1946', iconPng:png})));
  const [first] = (await f.digest()).items;
  assert.deepEqual(Object.keys(first).sort(), ['appIconRef','appName','appPackage','body','id','kind','postedAt','title']);
  assert.equal(first.kind, 'household');
  assert.match(first.body, /3-28-1946/);
  assert.equal(await f.request(tv,'tv.image.get',{ ref:first.appIconRef }), png);
  missing(await f.request(tv2,'tv.image.get',{ ref:first.appIconRef }));
  databaseExcludes(f.storeDir, [secret,'13800138000','112233445566']);
  ok(await f.ingest(parcel({key, text:'包裹已签收', iconPng:png})));
  assert.equal((await f.digest()).items[0].id, first.id);
  assert.deepEqual(f.query('SELECT count(*) AS n FROM icons'),[{n:1}]);
  ok(await f.ingest(parcel({key, text:'私密原文 验证码 682017'})));
  assert.deepEqual(await f.digest(), {items:[]});
  assert.deepEqual(f.pushes.map(e => e.params.op), ['added','updated','removed']);
  assert.ok(f.pushes.every(e => e.nodeId === tv && e.command === 'vivic.tv.digest.push'));
  assert.equal(f.pushes[2].params.item.id, first.id);
  assert.equal(f.pushes[2].params.item.body, '');
  assert.doesNotMatch(JSON.stringify(f.pushes), /私密原文|682017|13800138000/);
  ok(await f.ingest(parcel({key})));
  const prior = await f.digest();
  ok(await f.ingest(parcel({key, title:'活动提醒', text:'优惠券限时抢'})));
  assert.deepEqual(await f.digest(), prior);
  assert.equal((await f.list()).items.length,1);
  assert.deepEqual(f.pushes.map(e => e.params.op), ['added','updated','removed','added']);
  ok(await f.ingest(parcel({key})));
  ok(await f.ingest({change:'removed',key,packageName:'com.cainiao.wireless'}));
  assert.deepEqual(await f.digest(), {items:[]});
  assert.equal(f.pushes.at(-1).params.op,'removed');
});

test('共享分类样例优先识别聊天；营销更新保留同键旧条目及其电视权限', async t => {
  const f = fixture(t);
  await f.select();
  for (const {notification,expected,summary} of classificationCases) {
    const key = randomUUID(), p = parcel({key,title:'通知',text:'',...notification});
    const pushCount = f.pushes.length;
    ok(await f.ingest(p));
    const items = (await f.list()).items;
    assert.deepEqual(items.map(i=>i.kind),expected==='ignore' ? [] : [expected],p.text);
    const publicKinds = expected==='household' || expected==='needsConfirm' ? [expected] : [];
    const digest = await f.digest();
    assert.deepEqual(digest.items.map(i=>i.kind), publicKinds, p.text);
    assert.deepEqual(f.pushes.slice(pushCount).map(e=>e.params.item.kind), publicKinds, p.text);
    if (summary) {
      assert.equal(digest.items[0].body,summary,p.text);
      assert.equal(f.pushes.at(-1).params.item.body,summary,p.text);
    }
    const count = f.pushes.length;
    if (p.packageName !== 'com.tencent.mm' && expected!=='ignore' && !p.isGroup && !p.isMessagingStyle && !p.category && !p.conversationTitle) {
      ok(await f.ingest({...p,title:'活动提醒',text:'优惠券已到账'}));
      assert.deepEqual((await f.list()).items,items);
      assert.deepEqual(await f.digest(),digest);
      assert.equal(f.pushes.length,count);
    }
    ok(await f.ingest({change:'removed',key,packageName:p.packageName}));
  }
});

test('取件号码后接其他字符时，即使来源为短信，完整值也不会进入 SQLite 或电视', async t => {
  const f = fixture(t);
  await f.select();
  const secrets = ['4821 mountain-river','4821A','3-28-1946 @tree','4821!mountain.river'];
  for (const packageName of ['com.android.mms','com.cainiao.wireless']) {
    for (const secret of secrets) {
      ok(await f.ingest(parcel({key:randomUUID(),packageName,title:'驿站',text:'取件密码：'+secret})));
    }
  }
  const {items} = await f.list();
  assert.equal(items.length,secrets.length*2);
  assert.ok(items.every(item=>item.masked && !('text' in item) && !('title' in item)));
  databaseExcludes(f.storeDir,[...secrets,'mountain-river','@tree']);
  assert.deepEqual((await f.digest()).items,[]);
  assert.deepEqual(f.pushes,[]);
  assert.deepEqual(f.logs,[]);
});

test('同一外卖通知从配送中变为送达时，电视收到同一条目的更新', async t => {
  const f = fixture(t);
  await f.select();
  const order = parcel({packageName:'com.sankuai.meituan',appName:'美团',title:'骑手配送中',text:''});
  ok(await f.ingest(order));
  const [first] = (await f.digest()).items;
  assert.equal(first.body,'有一条送餐进度提醒。');
  ok(await f.ingest({...order,title:'您的餐已送达',text:'餐品已放在一楼东门边。'}));
  const [last] = (await f.digest()).items;
  assert.equal(last.id,first.id);
  assert.equal(last.body,'外卖已送达。');
  assert.deepEqual(f.pushes.map(e=>[e.nodeId,e.params.op,e.params.item]),[[tv,'added',first],[tv,'updated',last]]);
  databaseExcludes(f.storeDir,['一楼东门边']);
});

test('同一订单由配送中改为取消和退券，电视更新固定摘要，随后纯促销保留取消状态', async t => {
  const f = fixture(t);
  await f.select();
  const order = parcel({packageName:'com.sankuai.meituan',appName:'美团外卖',title:'外卖订单配送中',text:'外卖红包已送达'});
  ok(await f.ingest(order));
  const [first] = (await f.digest()).items;
  assert.equal(first.body,'有一条送餐进度提醒。');
  ok(await f.ingest({...order,title:'外卖订单已取消',text:'商家暂时无法接单，优惠券已退回。'}));
  const [canceled] = (await f.digest()).items;
  assert.equal(canceled.id,first.id);
  assert.equal(canceled.body,'订单已取消。');
  ok(await f.ingest({...order,title:'会员专享',text:'外卖红包已送达，立即领取！'}));
  assert.deepEqual((await f.digest()).items,[canceled]);
  assert.deepEqual(f.pushes.map(e=>e.params.op),['added','updated']);
  assert.deepEqual(f.pushes.at(-1).params.item,canceled);
  databaseExcludes(f.storeDir,['商家暂时无法接单','优惠券已退回','立即领取']);
});

test('一对一、未知、敏感及未标记群只回本人，认证身份和参数不可冒用', async t => {
  const f = fixture(t);
  await f.select();
  for (const [i, p] of [group({isGroup:false,text:'上次推荐的书能借我吗？'}),group({isGroup:undefined}),group({title:'乙',conversationTitle:'其他'}),
    group({text:'医院报告下来了吗？'}),parcel({text:'支付成功，包裹到站'}),parcel({title:'提醒',text:'今天天气真好'}),
    parcel({packageName:'unknown.app'}),parcel({category:'msg'})].entries())
    ok(await f.ingest({...p, key:randomUUID()}));
  const mine = (await f.list()).items;
  assert.equal(mine.length, 8);
  assert.ok(mine.every(i => i.kind === 'private'));
  assert.ok(mine.some(i => i.text === '医院报告下来了吗？'));
  assert.deepEqual(await f.list(other), { items:[] });
  for (const device of [stranger,tv,guest]) missing(await f.list(device));
  for (const device of [stranger,tv,guest]) missing(await f.ingest(parcel({}),device));
  for (const extra of [{internal:{}},{internal:{authenticatedOperator:true,syntheticClient:true}},{invalidated:true},
    {connect:{role:'node',device:{id:adult}}}]) missing(await f.request(adult,'inbox.list',{},extra));
  assert.equal((await f.request(other, 'inbox.list', {userId:'a'})).error.code,'INVALID_REQUEST');
  assert.equal((await f.ingest(parcel({deviceId:adult}), other)).error.code,'INVALID_REQUEST');
  assert.deepEqual(await f.digest(), {items:[]});
  assert.deepEqual(f.pushes, []);
  assert.deepEqual(f.logs, []);
});

test('电视只读当前成年人，儿童、访客与未登记为空，重启沿用选择', async t => {
  const f = fixture(t);
  for (const device of [adult,other,child]) ok(await f.ingest(parcel(),device));
  assert.deepEqual(await f.digest(), {items:[]});
  await f.select();
  assert.equal((await f.digest()).items.length, 1);
  assert.deepEqual(await f.digest('b'), {items:[]});
  assert.deepEqual(await f.digest('a',stranger), {items:[]});
  assert.deepEqual(await f.select(other,'a'), {tvId:tv,userId:'a'});
  missing(await f.select(stranger,'a'));
  missing(await f.select(adult,'a',stranger));
  for (const role of ['c','d']) {
    assert.deepEqual(await f.select(adult,role), {tvId:tv,userId:role});
    assert.deepEqual(await f.digest(role), {items:[]});
    assert.deepEqual(await f.digest('a'), {items:[]});
    ok(await f.ingest(parcel({key:randomUUID()})));
    ok(await f.ingest(parcel({key:randomUUID()}),child));
  }
  assert.deepEqual(f.pushes, []);
  await f.select();
  f.restart();
  assert.equal((await f.digest()).items.length,3);
  assert.equal((await f.list()).items.length,3);
});

test('回复确认限当前电视、当前用户、登记的群或群内联系人，目标节点不能由调用者指定', async t => {
  const f = fixture(t);
  await f.select();
  await f.select(other,'b',tv2);
  ok(await f.ingest(group({text:'这条正文不许外推，请确认。'})));
  ok(await f.ingest(group({key:randomUUID(), conversationTitle:'亲戚群'})));
  const items = (await f.digest()).items;
  assert.equal(items.length, 2);
  assert.ok(items.every(item => item.kind === 'needsConfirm' && item.confirm.id === item.id));
  const id = items.find(i => i.id === f.pushes[0].params.item.id).confirm.id;
  missing(await f.request(tv2,'tv.confirm.request',{confirmId:id}));
  missing(await f.request(adult,'tv.confirm.request',{confirmId:id}));
  ok(await f.request(tv,'tv.confirm.request',{confirmId:id}));
  assert.deepEqual(f.pushes.at(-1), {nodeId:adult, command:'vivic.inbox.open', params:{itemId:id,key:groupKey,packageName:'com.tencent.mm'}});
  assert.doesNotMatch(JSON.stringify(f.pushes), /这条正文不许外推/);
  ok(await f.ingest({change:'removed',key:groupKey,packageName:'com.tencent.mm'}));
  missing(await f.request(tv,'tv.confirm.request',{confirmId:id}));
  await f.select(adult,'c');
  missing(await f.request(tv,'tv.confirm.request',{confirmId:items[0].confirm.id}));
  assert.deepEqual(f.broadcasts, [stateFrame(tv,'a'),stateFrame(tv2,'b'),stateFrame(tv,'c')]);
});

test('同键隔离、撤回遮蔽条目、持久条目重启和七天主动清理', async t => {
  const start = Date.now(), nativeKey = randomUUID();
  t.mock.timers.enable({apis:['Date','setInterval'], now:start});
  const f = fixture(t);
  await f.select();
  ok(await f.ingest(parcel({postedAt:start-week+1})));
  ok(await f.ingest(parcel(),other));
  ok(await f.ingest(parcel({key:nativeKey,masked:true})));
  ok(await f.ingest(parcel({key:nativeKey,masked:true})));
  assert.equal((await f.list()).items.length, 2);
  ok(await f.ingest({change:'removed',key:nativeKey,packageName:'com.cainiao.wireless'}));
  t.mock.timers.tick(60000);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.query("SELECT id FROM items WHERE user_id='a'"), []);
  assert.equal(f.pushes.at(-1).params.op, 'removed');
  ok(await f.ingest(parcel({postedAt:start-week})));
  assert.deepEqual(await f.list(), {items:[]});
  const key = randomUUID();
  ok(await f.ingest(parcel({key,masked:true})));
  f.restart();
  ok(await f.ingest(parcel({key,masked:true})));
  assert.equal((await f.list()).items.length, 1);
  ok(await f.ingest({change:'removed',key,packageName:'com.cainiao.wireless'}));
  ok(await f.ingest({change:'removed',key:parcelKey,packageName:'com.cainiao.wireless'},other));
  assert.deepEqual(f.query('SELECT id FROM items'), []);
});

test('节点拒绝无授权、篡改、重放以及切换用户时尚未送达的命令', async t => {
  const f = fixture(t);
  await f.select();
  assert.equal((await f.route({nodeId:tv, command:'vivic.tv.digest.push',params:{},idempotencyKey:'unknown'})).ok,false);
  f.intercept(async (req, route) => {
    for (const extra of [{nodeId:tv2},{command:'vivic.inbox.open'},{params:{}},{idempotencyKey:'wrong'}])
      assert.equal((await route({...req,...extra})).ok,false);
    const result = await route(req);
    assert.equal((await route(req)).ok,false);
    return result;
  });
  ok(await f.ingest(parcel()));
  assert.equal(f.pushes.length, 1);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  f.intercept(async (req, route) => { entered.resolve(); await release.promise; return route(req); });
  const posting = f.ingest(parcel({text:'包裹已签收'}));
  await entered.promise;
  const switching = f.select(adult,'d');
  release.resolve();
  await Promise.all([posting,switching]);
  assert.equal(f.pushes.length, 1);
  assert.deepEqual(await f.digest(), {items:[]});
});

test('无效图片、输入及节点失败均不向日志、错误、广播带出正文', async t => {
  const f = fixture(t);
  await f.select();
  const tmark = '不可写入日志的标题', bmark = '不可写入日志的正文';
  const errors = [];
  for (const p of [parcel({title:tmark,text:bmark,iconPng:Buffer.alloc(65537).toString('base64')}),
    parcel({title:tmark,text:bmark,iconPng:'YWJj'}),parcel({title:tmark,text:bmark,masked:'bad'})]) {
    const r = await f.ingest(p);
    assert.equal(r.error.code, 'INVALID_REQUEST');
    errors.push(r.error);
  }
  ok(await f.ingest(group({title:tmark,text:bmark+'？'})));
  const [{ id }] = (await f.digest()).items;
  f.intercept(() => { throw Error(tmark + bmark); });
  const fail = await f.request(tv,'tv.confirm.request',{confirmId:id});
  assert.equal(fail.error.code,'UNAVAILABLE');
  errors.push(fail.error);
  assert.doesNotMatch(JSON.stringify([errors,f.logs,f.broadcasts,f.pushes]), /不可写入日志/);
  assert.deepEqual(f.broadcasts, [stateFrame(tv,'a')]);
});

test('已知日常模板生成固定摘要，私密和营销优先过滤', async t => {
  const f = fixture(t);
  await f.select();
  const examples = [
    ['com.jingdong.app.mall','快递正在派送','快递正在派送。'],
    ['com.sankuai.meituan','您的外卖已送达','外卖已送达。'],
    ['ctrip.android.view','航班开始登机','航班已开始登机。'],
    ['com.coloros.calendar','日程提醒：明天开会','有一条日程提醒。'],
    ['com.miui.weather2','暴雨预警','收到暴雨预警。'],
    ['com.xiaomi.smarthome','洗衣已完成','洗衣已完成。'],
  ];
  for (const [pkg,title,body] of examples) {
    ok(await f.ingest(parcel({packageName:pkg, title, text:'详细地点 MARKER_ONLY'})));
    assert.equal(f.pushes.at(-1).params.item.body,body);
  }
  assert.equal((await f.digest()).items.length, examples.length);
  databaseExcludes(f.storeDir,['MARKER_ONLY']);
  for (const [title,text] of [['促销推荐','买快递券'],['医院复查','挂号成功'],['护照办理','明日取件'],['工资到账','账户余额变动']])
    ok(await f.ingest(parcel({key:randomUUID(),title,text})));
  assert.equal((await f.list()).items.length, examples.length+3);
  assert.equal(f.pushes.length, examples.length);
  assert.equal(plugin.configSchema.safeParse({users:people,tvDeviceIds:[tv]}).success,true);
  assert.equal(plugin.configSchema.safeParse({users:[{id:'guest',role:'guest'}]}).success,true);
  assert.equal(plugin.configSchema.safeParse({users:[{...people[0],role:'owner-admin'}]}).success,false);
});

test('图标按实际入库状态回执，后续公开消息可重传首次被遮蔽的图标', async t => {
  const f = fixture(t);
  await f.select();
  assert.deepEqual(await f.ingest(parcel({title:'登录',iconPng:png})), {ok:true,iconStored:false});
  assert.deepEqual(await f.ingest(parcel({title:'活动提醒',text:'优惠券',category:'promo',iconPng:png})), {ok:true,iconStored:true});
  assert.equal((await f.list()).items[0].masked,true);
  assert.deepEqual(f.query('SELECT package_name FROM icons'),[{package_name:'com.cainiao.wireless'}]);
  assert.deepEqual(await f.ingest(parcel()), {ok:true});
  const [{appIconRef}] = (await f.digest()).items;
  assert.equal(await f.request(tv,'tv.image.get',{ref:appIconRef}),png);
});

test('七天前的补发不覆盖当前条目，包名名单支持替换', async t => {
  const f = fixture(t), now = Date.now();
  ok(await f.ingest(parcel({postedAt:now})));
  ok(await f.ingest(parcel({postedAt:now-week,text:'已签收'})));
  assert.equal((await f.list()).items[0].postedAt,now);
  const custom = fixture(t,{parcel:['custom.parcel']});
  await custom.select();
  ok(await custom.ingest(parcel()));
  ok(await custom.ingest(parcel({packageName:'custom.parcel'})));
  assert.deepEqual((await custom.digest()).items.map(i => i.appPackage),['custom.parcel']);
});

test('电视只读连接可取家庭名单、切换本机、读取状态，重启恢复且不会操作另一台电视', async t => {
  const f = fixture(t);
  const users = people.map(u => ({id:u.id,name:u.name ?? u.id,role:u.role,avatarRef:null,pairedDeviceId:u.pairedDeviceId}));
  assert.deepEqual(await f.request(tv,'tv.users.list'),{users});
  assert.deepEqual(await f.request(adult,'tv.users.list'),{users});
  missing(await f.request(stranger,'tv.users.list'));
  assert.deepEqual(await f.request(tv,'tv.state.get'),{tvId:tv,userId:null});
  assert.deepEqual(await f.request(tv,'tv.users.switch',{userId:'b'}),{tvId:tv,userId:'b'});
  missing(await f.request(tv,'tv.users.switch',{tvId:tv2,userId:'a'}));
  missing(await f.request(tv,'tv.state.get',{tvId:tv2}));
  assert.equal((await f.request(tv,'tv.users.switch',{userId:'陌生用户'})).error.code,'INVALID_REQUEST');
  f.restart();
  assert.deepEqual(await f.request(tv,'tv.state.get'),{tvId:tv,userId:'b'});
  assert.deepEqual(await f.request(adult,'tv.state.get',{tvId:tv}),{tvId:tv,userId:'b'});
  assert.deepEqual(await f.request(tv2,'tv.state.get'),{tvId:tv2,userId:null});
});

test('手机和电视切换成功各广播一次，只向 operator.read 发布电视和用户编号', async t => {
  const f = fixture(t);
  ok(await f.ingest(group({text:'只留在手机的消息正文'})));
  assert.deepEqual(await f.select(adult,'a',tv2),{tvId:tv2,userId:'a'});
  assert.deepEqual(await f.request(tv2,'tv.users.switch',{userId:'b'}),{tvId:tv2,userId:'b'});
  assert.deepEqual(await f.request(tv2,'tv.users.switch',{userId:'b'}),{tvId:tv2,userId:'b'});
  missing(await f.select(stranger,'a',tv2));

  const db = new DatabaseSync(join(f.storeDir,'inbox.sqlite'));
  try {
    db.exec("CREATE TRIGGER reject_switch BEFORE INSERT ON tv_users BEGIN SELECT RAISE(ABORT,'test'); END");
    assert.equal((await f.select(adult,'c',tv2)).error.code,'UNAVAILABLE');
  } finally { db.close(); }
  f.restart();
  assert.deepEqual(await f.request(tv2,'tv.state.get'),{tvId:tv2,userId:'b'});
  assert.deepEqual(f.broadcasts,[stateFrame(tv2,'a'),stateFrame(tv2,'b'),stateFrame(tv2,'b')]);
});

test('通知键只接受手机分配的随机 UUID，发布和撤回拒绝原始通知键并保留已有记录', async t => {
  const f = fixture(t);
  ok(await f.ingest(parcel()));
  for (const change of ['posted','removed']) {
    for (const key of ['0|com.cainiao.wireless|19|tag|10001','parcel-key',123,null]) {
      const reply = await f.ingest(parcel({key,change}));
      assert.equal(reply.error.code,'INVALID');
      assert.doesNotMatch(reply.error.message,/tag|cainiao/);
    }
  }
  assert.equal((await f.list()).items.length,1);
  const removedKey = randomUUID();
  assert.deepEqual(await f.ingest({key:removedKey,change:'removed',packageName:'local.app',iconPng:png}),{ok:true,iconStored:true});
  assert.deepEqual(f.query('SELECT package_name FROM icons'),[{package_name:'local.app'}]);
});

test('电视独立问答只用本人的最近八轮，只向发起电视发送答案', async t => {
  const requests = [];
  const f = fixture(t,undefined,{llm:{async complete(p) {
    requests.push(p);
    return {text:'电视答复'+requests.length,stopReason:'stop'};
  }}});
  for (const device of [tv,tv2]) await f.request(device,'tv.users.switch',{userId:'a'});
  async function ask(userId,text) {
    const params = {userId,text,askId:randomUUID()};
    const receipt = {askId:params.askId,accepted:true};
    assert.deepEqual(await f.request(tv,'tv.ask',params),receipt);
    assert.deepEqual(await f.request(tv,'tv.ask',params),receipt);
    assert.equal(f.jobs.length,1);
    await f.jobs.shift().run();
    return params.askId;
  }
  const id = await ask('a','甲的私有问题');
  assert.deepEqual(requests[0].messages,[{role:'user',content:'甲的私有问题'}]);
  assert.deepEqual(Object.keys(requests[0]).sort(),['messages','purpose','signal','systemPrompt']);
  assert.deepEqual(f.pushes.map(p=>p.params),[{askId:id,delta:'电视答复1'},{askId:id,done:true}]);
  await f.request(tv,'tv.users.switch',{userId:'b'});
  await ask('b','乙的私有问题');
  assert.deepEqual(requests[1].messages,[{role:'user',content:'乙的私有问题'}]);
  f.restart();
  await f.request(tv,'tv.users.switch',{userId:'a'});
  await ask('a','甲再问');
  assert.deepEqual(requests[2].messages,[{role:'user',content:'甲的私有问题'},{role:'assistant',content:'电视答复1'},
    {role:'user',content:'甲再问'}]);
  for (let i=0;i<9;i++) await ask('a','后续问题'+i);
  assert.deepEqual(f.query('SELECT user_id, count(*) AS n FROM tv_turns GROUP BY user_id'),[{user_id:'a',n:8},{user_id:'b',n:1}]);
  assert.equal(requests.at(-1).messages.length,17);
  const db = new DatabaseSync(join(f.storeDir,'inbox.sqlite'));
  try { db.prepare('UPDATE tv_turns SET created_at=? WHERE user_id=?').run(Date.now()-week,'a'); } finally { db.close(); }
  f.restart();
  await ask('a','到期后的问题');
  assert.deepEqual(requests.at(-1).messages,[{role:'user',content:'到期后的问题'}]);
  assert.deepEqual(f.query('SELECT user_id FROM tv_turns ORDER BY user_id'),[{user_id:'a'},{user_id:'b'}]);
  assert.ok(f.pushes.every(p=>p.nodeId===tv && p.command==='vivic.tv.answer.push'));
  assert.doesNotMatch(JSON.stringify([f.logs,f.broadcasts]),/电视答复|私有问题/);
});

test('问答未选择、儿童、访客禁用，禁止跨用户请求及用户切换后的在途回答', async t => {
  const admitted = Promise.withResolvers(), finish = Promise.withResolvers();
  const f = fixture(t,undefined,{llm:{
    async complete() { admitted.resolve(); return finish.promise; },
  }});
  const ask = {userId:'a',askId:'q',text:'提问'};
  for (const userId of [null,'c','d']) {
    if (userId) await f.request(tv,'tv.users.switch',{userId});
    assert.equal((await f.request(tv,'tv.ask',ask)).error.code,'DISABLED');
  }
  await f.select();
  missing(await f.request(tv,'tv.ask',{...ask,userId:'b'}));
  missing(await f.request(adult,'tv.ask',ask));
  assert.equal(f.jobs.length,0);
  await f.request(tv,'tv.ask',ask);
  const work = f.jobs[0].run(); await admitted.promise;
  await f.request(tv,'tv.users.switch',{userId:'b'});
  finish.resolve({stopReason:'stop',text:'旧用户回答'});
  await work;
  assert.deepEqual(f.pushes,[]);
  assert.deepEqual(f.query('SELECT * FROM tv_turns'),[]);
});

test('清除登记后重启，旧选择不会启用问答或公开摘要', async t => {
  const users = [...people];
  const f = fixture(t,undefined,{users});
  await f.select();
  ok(await f.ingest(parcel()));
  users.splice(0,1);
  f.restart();
  assert.deepEqual(await f.digest(),{items:[]});
  const result = await f.request(tv,'tv.ask',{userId:'a',text:'提问',askId:'question'});
  assert.equal(result.error.code,'DISABLED');
  assert.equal(f.jobs.length,0);
});

test('受理后的代理故障只向发起电视回固定错误码', async t => {
  const f = fixture(t,undefined,{llm:{complete() { throw Error('原始故障正文'); }}});
  await f.select();
  const ask = {userId:'a',text:'隐私问题',askId:'q'};
  assert.deepEqual(await f.request(tv,'tv.ask',ask),{askId:'q',accepted:true});
  await f.jobs[0].run();
  assert.deepEqual(f.pushes,[{nodeId:tv,command:'vivic.tv.answer.push',params:{askId:'q',done:true,error:'UNAVAILABLE'}}]);
  assert.deepEqual(f.query('SELECT * FROM tv_turns'),[]);
  assert.doesNotMatch(JSON.stringify([f.logs,f.broadcasts,f.pushes]),/原始故障正文|隐私问题/);
});

test('配对手机取网关与家庭登记的交集，成年人才可撤销，主人、电视和未登记设备受保护', async t => {
  const f = fixture(t);
  for (const u of ['c','d']) {
    await f.request(tv,'tv.users.switch',{userId:u});
    missing(await f.request(tv,'tv.devices.list'));
    missing(await f.request(tv,'tv.devices.revoke',{deviceId:other}));
  }
  await f.select();
  missing(await f.request(adult,'tv.devices.list'));
  const phones = await f.request(tv,'tv.devices.list');
  assert.deepEqual(phones,[{deviceId:other,name:'b',owner:false},{deviceId:adult,name:'主人手机',owner:true},{deviceId:child,name:'c',owner:false}]);
  for (const id of [adult,tv,tv2,stranger]) missing(await f.request(tv,'tv.devices.revoke',{deviceId:id}));
  assert.equal(f.calls.filter(c=>c.method==='device.pair.remove').length,0);
  ok(await f.request(tv,'tv.devices.revoke',{deviceId:other}));
  assert.equal((await f.request(tv,'tv.devices.list')).some(d=>d.deviceId===other),false);
  assert.deepEqual(f.calls.filter(c=>c.method==='device.pair.remove'),[
    {method:'device.pair.remove',request:{deviceId:other},scopes:['operator.admin','operator.pairing']},
  ]);
  f.restart();
  assert.equal((await f.request(tv,'tv.devices.list')).find(d=>d.deviceId===adult).owner,true);
});

test('网关当前主人换机、令牌撤销或权限无法核实时，电视不可撤新主人或误撤成员', async t => {
  const f = fixture(t,undefined,{users:people.map(u=>({...u,owner:u.id==='a'}))});
  await f.select();
  const old = f.devices.find(d=>d.deviceId===adult), fresh = f.devices.find(d=>d.deviceId===other);
  old.scopes = ['operator.admin']; // Historical pairing grant survives token revocation.
  old.tokens[0].revokedAtMs = Date.now();
  for (const tokens of [undefined,[],[{role:'node',scopes:['operator.admin']}],
    [{role:'operator',scopes:['operator.read']}],[{role:'operator',scopes:['operator.admin'],revokedAtMs:1}]]) {
    fresh.tokens = tokens;
    missing(await f.request(tv,'tv.devices.revoke',{deviceId:child}));
    missing(await f.request(adult,'tv.pair.create'));
  }
  fresh.tokens = [{role:'operator',scopes:['operator.admin']}];
  fresh.roles = ['node'];
  fresh.scopes = ['operator.admin'];
  missing(await f.request(tv,'tv.devices.revoke',{deviceId:child}));
  fresh.roles = ['operator'];
  fresh.scopes = ['operator.read'];
  missing(await f.request(tv,'tv.devices.revoke',{deviceId:child}));
  fresh.scopes = ['operator.admin'];
  f.restart();
  assert.equal((await f.request(tv,'tv.devices.list')).find(d=>d.deviceId===other).owner,true);
  for (const id of [adult,other]) missing(await f.request(tv,'tv.devices.revoke',{deviceId:id}));
  assert.equal(f.calls.filter(c=>c.method==='device.pair.remove').length,0);
  ok(await f.request(tv,'tv.devices.revoke',{deviceId:child}));
});

test('仅主人手机签发 voice-node 设置码，证书来自运行中网关，电视 read 权限不足', async t => {
  const f = fixture(t,undefined,{users:people.map(u=>({...u, name:'成员'+u.id, owner:u.id==='b'}))});
  const old = f.devices.find(d=>d.deviceId===adult);
  Object.assign(f.devices.find(d=>d.deviceId===other),{roles:old.roles,scopes:old.scopes,tokens:old.tokens});
  delete old.tokens;
  missing(await f.request(tv,'tv.pair.create'));
  missing(await f.request(adult,'tv.pair.create'));
  await f.select();
  missing(await f.request(tv,'tv.devices.revoke',{deviceId:other}));
  assert.equal(f.calls.filter(c=>c.method==='device.pair.setupCode').length,0);
  assert.deepEqual(await f.request(other,'tv.pair.create',{nonce:'qr-nonce'}),{
    setupCode:'host-issued-code',url:'wss://192.168.1.10:18789',tlsFingerprintSha256:'aa'.repeat(32),
  });
  const issued = f.calls.filter(c=>c.method==='device.pair.setupCode');
  assert.deepEqual(issued,[{method:'device.pair.setupCode',request:{bootstrapProfile:'voice-node',includeQr:false},scopes:['operator.admin']}]);
  f.context.gatewayTlsFingerprint = undefined;
  assert.equal((await f.request(other,'tv.pair.create')).error.code,'UNAVAILABLE');
  assert.equal(f.calls.filter(c=>c.method==='device.pair.setupCode').length,1);
});

test('登记电视焦点和失焦只广播当前 tvId 与白名单字段', async t => {
  const f = fixture(t);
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
  for (const id of [adult,stranger]) missing(await f.request(id,'tv.focus.report',{focusField:field}));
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
  const f = fixture(t,undefined,{nodeReply({command}) {
    if (command === 'vivic.tv.wifi.list') return {ok:true,payloadJSON:JSON.stringify(networks)};
    return {ok:true,payload:command !== 'vivic.tv.text'};
  }});
  const commands = [
    ['tv.key',{key:'mic',action:'down',repeat:0},true],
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
    assert.deepEqual(await f.request(other,name,{tvId:tv2,...body}),reply);
  }
  assert.deepEqual(f.pushes,commands.map(([name,body]) => ({nodeId:tv2,command:'vivic.'+name,params:body})));
  assert.deepEqual(f.calls,[]);
  assert.deepEqual(f.logs,[]);
  assert.deepEqual(f.broadcasts,[]);
  assert.equal(f.jobs.length,0);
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
  missing(await f.request(adult,'tv.key',{...params,tvId:stranger}));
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
  assert.equal((await f.request(adult,'tv.key',params)).error.code,'UNAVAILABLE');
  assert.equal(invokes,0);
  f.context.nodeRegistry.set(tv,{connId:'original'});
  assert.equal((await f.request(adult,'tv.key',params)).error.code,'UNAVAILABLE');
  assert.equal(invokes,1);
  assert.deepEqual(f.pushes,[]);
});

test('遥控参数无效或多出字段时不投递；节点和分派抛出的错误都不回显秘密', async t => {
  const secret = '测试文本和无线密码不许出现在错误里';
  const f = fixture(t,undefined,{nodeReply:() => ({ok:false,code:'ERROR',message:secret,details:{password:secret}})});
  const invalid = [
    ['tv.key',{}],['tv.key',{key:'center',action:'press'}],['tv.key',{key:'up',action:'hold'}],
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
    const {error} = await f.request(adult,name,{tvId:tv,...body});
    assert.equal(error.code,'INVALID');
    assert.ok(!error.message.includes(secret));
  }
  assert.equal((await f.request(adult,'tv.key',{key:'back',action:'press'})).error.code,'INVALID');
  assert.deepEqual(f.pushes,[]);
  let policyReply;
  f.intercept(async (req,route) => policyReply = await route(req));
  const text = await f.request(adult,'tv.text',{tvId:tv,op:'commit',fieldSeq:1,text:secret});
  f.intercept(() => { throw Error(secret); });
  const wifi = await f.request(adult,'tv.wifi.join',{tvId:tv,ssid:'home',password:secret});
  assert.equal(text.error.code,'UNAVAILABLE');
  assert.equal(wifi.error.code,'UNAVAILABLE');
  assert.ok(!JSON.stringify([policyReply,text,wifi,f.logs,f.broadcasts]).includes(secret));
  assert.equal(f.jobs.length,0);
  databaseExcludes(f.storeDir,[secret]);
});

test('按键热路径没有 SQLite 操作，每次仅分派一次 node.invoke', async t => {
  const f = fixture(t);
  for (const method of ['exec','prepare']) t.mock.method(DatabaseSync.prototype,method,assert.fail);
  const params = {tvId:tv,key:'right',action:'press'};
  const samples = [];
  for (let i = 0; i < 2200; i++) {
    const start = performance.now();
    const result = await f.request(adult,'tv.key',params);
    if (i >= 200) samples.push(performance.now()-start);
    assert.equal(result,true);
  }
  samples.sort((a,b) => a-b);
  assert.equal(f.pushes.length,2200);
  assert.deepEqual(f.calls,[]);
  t.diagnostic('2000 次插件按键调用，内存节点替身，p50=' + samples[999].toFixed(3) +
    ' ms，p95=' + samples[1899].toFixed(3) + ' ms，p99=' + samples[1979].toFixed(3) + ' ms');
});

test('没有电视时，手机取电视状态得到 NO_TV', async t => {
  const f = fixture(t, undefined, {tvDeviceIds: []});
  assert.equal((await f.request(adult,'tv.state.get')).error.code,'NO_TV');
});
