import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import { signedUrl } from '../lib/baidu.js';
import { registerMaps } from '../lib/tools.js';

const qq = 'apis.map.qq.com';
const bd = 'api.map.baidu.com';
const point = { lat: 30.25, lng: 120.16 };
const end = { lat: 30.26, lng: 120.18 };
const geocoded = { status: 0, result: { location: point } };
const fixture = {
  TENCENT_LBS_KEY: 'qq-key-' + randomUUID(), TENCENT_LBS_SK: 'qq-sk-' + randomUUID(),
  BAIDU_MAP_AK: 'bd-key-' + randomUUID(), BAIDU_MAP_SK: 'bd-sk-' + randomUUID(),
};
const baiduOnly = { TENCENT_LBS_KEY: undefined, TENCENT_LBS_SK: undefined };

function validBaiduSignature(url, sk) {
  const sn = /&sn=([a-f0-9]{32})$/.exec(url.search);
  if (!sn || !/^\d+$/.test(url.searchParams.get('timestamp'))) return false;
  const payload = url.pathname + url.search.slice(0, sn.index) + sk;
  const quoted = encodeURIComponent(payload)
    .replace(/[!'()*]/g, char => '%' + char.charCodeAt(0).toString(16).toUpperCase()).replaceAll('%20', '+');
  return createHash('md5').update(quoted).digest('hex') === sn[1];
}

function setup(t, respond, env = {}, { config = {}, now = () => 1_700_000_000_987 } = {}) {
  for (const [name, value] of Object.entries({ ...fixture, ...env })) {
    const old = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
    t.after(() => {
      if (old === undefined) delete process.env[name]; else process.env[name] = old;
    });
  }
  const requests = [], logs = [], tools = new Map();
  const logger = {};
  for (const level of ['debug', 'info', 'warn', 'error', 'log', 'trace']) {
    logger[level] = (...args) => logs.push(args);
    t.mock.method(console, level, logger[level]);
  }
  registerMaps({ pluginConfig: config, logger, registerTool: tool => tools.set(tool.name, tool) }, {
    now,
    async fetch(url) {
      requests.push(url);
      if (url.hostname === bd && !validBaiduSignature(url, process.env.BAIDU_MAP_SK)) return Response.json({ status: 211 });
      const reply = respond(url);
      return reply instanceof Response ? reply : Response.json(reply);
    },
  });
  const call = (tool = 'vivic_geocode', input = { address: '书店', city: '杭州' }) => tools.get(tool).execute('test', input);
  return { call, requests, logs };
}

function success(result) {
  assert.ok(!result.isError, result.details.error);
  assert.deepEqual(JSON.parse(result.content[0].text), result.details);
  return result.details;
}

test('百度 sn 与官方 Python 示例的固定向量一致，请求地址使用第一步编码串', () => {
  const path = '/geocoding/v3/';
  const sk = "test /:=&?#+!$,;'@()*[]~%密";
  const params = { address: "杭州 A+B/&~*()'!", city: '杭 州', output: 'json', ret_coordtype: 'gcj02ll', timestamp: 1700000000, ak: 'demo-AK' };
  // Python quote(value, safe="/:=?!$,;@()*[]") 逐值编码，再取 md5(quote_plus(path + '?' + query + sk))。
  const sn = 'a379b4d4d6ea68a42e11b60593852b6d';
  const query = 'address=%E6%9D%AD%E5%B7%9E%20A%2BB/%26~*()%27!&city=%E6%9D%AD%20%E5%B7%9E'
    + '&output=json&ret_coordtype=gcj02ll&timestamp=1700000000&ak=demo-AK';
  assert.equal(signedUrl(path, params, sk).href, 'https://' + bd + path + '?' + query + '&sn=' + sn);
});

for (const [failure, reason] of [
  [121, 'daily_quota_exhausted'], ['120', 'rate_limited'], [110, 'source_unauthorized'], [111, 'signature_invalid'],
  [112, 'ip_unauthorized'], [113, 'feature_unauthorized'], [190, 'invalid_key'], [199, 'webservice_not_enabled'],
  [311, 'invalid_key'], ['network', 'network_error'], ['timeout', 'timeout'], ['5xx', 'server_error'], [510, 'server_error'],
]) {
  test(`腾讯 ${failure} 时同次查询切到百度，返回来源及原因`, async t => {
    const ctx = setup(t, url => {
      if (url.hostname === bd) return geocoded;
      if (failure === 'network') throw new Error('offline');
      if (failure === 'timeout') throw new DOMException('deadline', 'TimeoutError');
      if (failure === '5xx') return Response.json({ status: 2 }, { status: 502 });
      return { status: failure };
    });
    const result = success(await ctx.call());
    assert.equal(result.source, 'baidu');
    assert.equal(result.fallbackReason, reason);
    assert.deepEqual(result.location, point);
    assert.deepEqual(ctx.requests.map(url => url.hostname), [qq, bd]);
  });
}

test('腾讯成功、查无结果、参数错误和城市聚合都保留腾讯结果', async t => {
  const ctx = setup(t, url => {
    const query = url.searchParams.get('keyword');
    if (query === '无匹配') return { status: 0, data: [] };
    if (query === '参数错误') return { status: 310, message: '参数错误' };
    if (query === '聚合') return { status: 0, cluster: [{ title: '杭州', count: 2 }] };
    return { status: 0, data: [{ title: '书店', location: point }] };
  });
  for (const keyword of ['书店', '无匹配', '参数错误', '聚合']) {
    const result = await ctx.call('vivic_place_search', { keyword });
    assert.equal(Boolean(result.isError), ['无匹配', '参数错误'].includes(keyword));
    assert.equal(result.details.source, 'tencent');
    assert.equal(Object.hasOwn(result.details, 'fallbackReason'), false);
    if (keyword === '聚合') assert.deepEqual(result.details.cities, [{ city: '杭州', count: 2 }]);
  }
  assert.deepEqual(ctx.requests.map(url => url.hostname), [qq, qq, qq, qq]);
});

test('只有百度凭据时直接解析地址和坐标，同一 GCJ-02 坐标可用于腾讯标点', async t => {
  const quality = { precise: 0, confidence: 35, level: '道路' };
  const ctx = setup(t, url => url.pathname === '/geocoding/v3/' ? { status: 0, result: { location: point, ...quality } }
    : { status: 0, result: { formatted_address: '杭州湖滨路', pois: [
      { name: '码头', addr: '湖滨路1号', distance: '17', point: { x: end.lng, y: end.lat } },
    ] } }, baiduOnly);
  const forward = success(await ctx.call());
  const reverse = success(await ctx.call('vivic_reverse_geocode', { location: forward.location }));
  const withoutCity = success(await ctx.call('vivic_geocode', { address: '杭州湖滨路' }));
  for (const data of [forward, withoutCity]) {
    assert.deepEqual({ precise: data.precise, confidence: data.confidence, level: data.level }, quality);
  }
  assert.equal(ctx.requests[2].searchParams.has('city'), false);
  for (const data of [forward, reverse]) {
    assert.equal(data.source, 'baidu');
    assert.equal(Object.hasOwn(data, 'fallbackReason'), false);
    assert.deepEqual(data.location, point);
    assert.equal(new URL(data.mapUrl).hostname, qq);
    assert.match(new URL(data.mapUrl).searchParams.get('marker'), /^coord:30\.25,120\.16;/);
  }
  assert.equal(reverse.address, '杭州湖滨路');
  assert.deepEqual(reverse.landmarks, [{ name: '码头', address: '湖滨路1号', distanceMeters: 17, location: end }]);
  const [geo, rev] = ctx.requests;
  assert.deepEqual(ctx.requests.map(url => url.hostname), [bd, bd, bd]);
  assert.equal(geo.pathname, '/geocoding/v3/');
  assert.deepEqual([...geo.searchParams.keys()], ['address', 'city', 'output', 'ret_coordtype', 'timestamp', 'ak', 'sn']);
  assert.equal(geo.searchParams.get('ret_coordtype'), 'gcj02ll');
  assert.equal(rev.pathname, '/reverse_geocoding/v3/');
  assert.deepEqual(Object.fromEntries(rev.searchParams), {
    ak: fixture.BAIDU_MAP_AK, output: 'json', coordtype: 'gcj02ll', ret_coordtype: 'gcj02ll',
    location: '30.25,120.16', extensions_poi: '1', timestamp: '1700000000', sn: rev.searchParams.get('sn'),
  });
});

test('百度地点检索区分周边和城市，保留缺失字段，返回距离、电话和标点', async t => {
  const ctx = setup(t, () => ({ status: 0, total: 2, results: [
    { name: '书店', uid: '1', address: '湖滨路', location: point, telephone: '0571-00000000', detail_info: { distance: 17, tag: '文化' } },
    { uid: '2' },
  ] }), baiduOnly);
  const search = args => ctx.call('vivic_place_search', { keyword: '书店', city: '杭州', ...args });
  const nearby = success(await search({ center: point, radius: 750 }));
  const city = success(await search({}));
  const [around, regional] = ctx.requests;
  assert.equal(around.pathname, '/place/v2/search');
  assert.deepEqual(Object.fromEntries(around.searchParams), {
    query: '书店', location: '30.25,120.16', radius: '750', radius_limit: 'true', coord_type: '2', city_limit: 'true', output: 'json',
    scope: '1', page_size: '5', page_num: '0', ret_coordtype: 'gcj02ll', timestamp: '1700000000', ak: fixture.BAIDU_MAP_AK, sn: around.searchParams.get('sn'),
  });
  assert.equal(regional.searchParams.get('region'), '杭州');
  assert.equal(regional.searchParams.has('location'), false);
  assert.equal(regional.searchParams.has('coord_type'), false);
  assert.equal(regional.searchParams.has('radius_limit'), false);
  assert.equal(regional.searchParams.get('timestamp'), '1700000000');
  assert.deepEqual(nearby.places[0], {
    name: '书店', address: '湖滨路', category: '文化', location: point, phone: '0571-00000000',
    distanceMeters: 17, mapUrl: nearby.mapUrl,
  });
  assert.equal(new URL(nearby.mapUrl).hostname, qq);
  assert.equal(city.places[0].distanceMeters, undefined);
  assert.deepEqual(nearby.places[1], { name: '', address: '', category: '', phone: '' });
});

test('百度签名后城市和周边搜索均能还原包含加号、与号和井号的原词', async t => {
  const ctx = setup(t, () => ({ status: 0, total: 1, results: [{ name: '书店', location: point }] }), baiduOnly);
  for (const keyword of ['A+B', 'a&b#c']) {
    for (const area of [{ city: '杭 州' }, { center: point }]) {
      success(await ctx.call('vivic_place_search', { keyword, ...area }));
      const url = ctx.requests.at(-1);
      assert.deepEqual(url.searchParams.getAll('query'), [keyword]);
      assert.equal(url.hash, '');
      assert.equal(url.searchParams.get('timestamp'), '1700000000');
    }
  }
  assert.equal(ctx.requests.length, 4);
});

for (const total of [5, undefined]) {
  test(`百度周边搜索连续遇到短页仍取得末页（总数${total ?? '缺失'}）`, async t => {
    const pages = [['甲', '乙'], ['丙'], ['丁', '戊'], []];
    const ctx = setup(t, url => ({
      status: 0, total, results: pages[Number(url.searchParams.get('page_num'))].map(name => ({ name, location: point })),
    }), baiduOnly);
    const data = success(await ctx.call('vivic_place_search', { keyword: '书店', center: point, limit: 8 }));
    assert.deepEqual(data.places.map(poi => poi.name), pages.flat());
    assert.deepEqual(ctx.requests.map(url => url.searchParams.get('page_num')), total ? ['0', '1', '2'] : ['0', '1', '2', '3']);
    assert.ok(!data.truncated);
  });
}

test('腾讯在第二页失败时重做整次百度查询，从第零页开始且不混入腾讯地点', async t => {
  const page = (provider, n) => Array.from({ length: n }, (_, i) => ({ name: provider + i, title: provider + i, location: point }));
  const ctx = setup(t, url => {
    if (url.hostname === qq) return url.searchParams.get('page_index') === '1'
      ? { status: 0, count: 21, data: page('腾讯', 20) } : { status: 121 };
    return { status: 0, total: 21, results: url.searchParams.get('page_num') === '0' ? page('百度', 20) : page('末页', 1) };
  });
  const data = success(await ctx.call('vivic_place_search', { keyword: '书店', limit: 21 }));
  assert.deepEqual(ctx.requests.map(url => url.hostname), [qq, qq, bd, bd]);
  assert.deepEqual(ctx.requests.slice(2).map(url => url.searchParams.get('page_num')), ['0', '1']);
  assert.equal(data.fallbackReason, 'daily_quota_exhausted');
  assert.equal(data.places.length, 21);
  assert.equal(data.places[0].name, '百度0');
  assert.equal(data.places.at(-1).name, '末页0');
});

// 固定时钟和测试 AK、SK，按上面的 Python 公式把 timestamp 一并签入各路线请求。
for (const [mode, path, sn] of [
  ['driving', 'driving', '62190f5e5df3a7b738f73bb12ce8f971'],
  ['walking', 'walking', 'b5412ea4e26b3f0c93a2f1de894f385e'],
  ['bicycling', 'riding', 'ab7c4dce07cfe6856f784b6c959f85db'],
  ['transit', 'transit', '248188ea14f2554729775d32ae65ca99'],
]) {
  test(`百度 ${mode} 路线签入秒级时间戳，返回 GCJ-02 路线、纯文本指引和整数分钟`, async t => {
    const vehicle = name => ({ instructions: `乘坐<b>${name}</b>`, vehicle_info: { type: 3, detail: { name, on_station: '湖东', off_station: '湖西', stop_num: 3 } } });
    const steps = mode === 'transit' ? [
      [{ instructions: '步行至<b>湖东</b>', distance: 25, vehicle_info: { type: 5 } }],
      [vehicle('1 路'), vehicle('同段备选')], [vehicle('2 路')],
      [{ instructions: '从<strong>A 口</strong>出站', vehicle_info: { type: 4 } }],
    ] : [
      { instruction: '向<b title="距离 > 0"><em>东</em></b>', distance: 80 },
      { road_name: '<b>湖滨路</b>', distance: 20 },
    ];
    const ctx = setup(t, url => url.pathname === '/geocoding/v3/' ? geocoded
      : { status: 0, result: { routes: [{ duration: 90, distance: 800, steps }] } },
    { ...baiduOnly, BAIDU_MAP_AK: 'demo-AK', BAIDU_MAP_SK: 'demo-SK' });
    const result = success(await ctx.call('vivic_route', { from: '杭州湖滨路', to: end, mode }));
    assert.deepEqual(ctx.requests.map(url => url.pathname), ['/geocoding/v3/', '/directionlite/v1/' + path]);
    const url = ctx.requests[1];
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      origin: '30.250000,120.160000', destination: '30.260000,120.180000', coord_type: 'gcj02', ret_coordtype: 'gcj02',
      timestamp: '1700000000', ak: 'demo-AK', sn,
    });
    assert.equal(result.mode, mode);
    assert.equal(result.source, 'baidu');
    assert.equal(result.distanceMeters, 800);
    assert.equal(result.durationMinutes, 2);
    if (mode !== 'bicycling') assert.equal(new URL(result.mapUrl).hostname, qq);
    if (mode !== 'transit') assert.deepEqual(result.steps, [
      { instruction: '向东', distanceMeters: 80 }, { instruction: '湖滨路', distanceMeters: 20 },
    ]);
    else {
      assert.deepEqual(result.steps.map(step => step.mode), ['walking', 'transit', 'transit', undefined]);
      assert.deepEqual(result.steps[0], { mode: 'walking', instruction: '步行至湖东', distanceMeters: 25 });
      assert.equal(result.steps[1].instruction, '乘坐1 路');
      assert.equal(result.steps[3].instruction, '从A 口出站');
      assert.deepEqual(result.lines.map(line => line.name), ['1 路', '2 路']);
      assert.deepEqual(result.transfers, [{ from: '1 路', exitStation: '湖西', to: '2 路', boardStation: '湖东' }]);
      assert.equal(result.lines[0].runningStatus, undefined);
    }
  });
}

test('百度路线起终点每个分量均四舍五入到六位小数', async t => {
  const ctx = setup(t, () => ({ status: 0, result: { routes: [{ distance: 30, duration: 60 }] } }), baiduOnly);
  success(await ctx.call('vivic_route', { from: '-30.1234568,120.9876543', to: { lat: 31.0000001, lng: -119.9999999 } }));
  const params = ctx.requests[0].searchParams;
  assert.equal(params.get('origin'), '-30.123457,120.987654');
  assert.equal(params.get('destination'), '31.000000,-120.000000');
});

test('并发和跨秒的百度查询命中同一缓存，过期后才重新取时钟签名', async t => {
  let wallTime = 1_700_000_000_987;
  t.mock.method(Date, 'now', () => wallTime);
  const clock = t.mock.fn(() => wallTime);
  const ctx = setup(t, () => geocoded, baiduOnly, { now: clock });
  const [first, concurrent] = await Promise.all([ctx.call(), ctx.call()]);
  success(first);
  assert.deepEqual(concurrent, first);
  wallTime += 59_999;
  assert.deepEqual(await ctx.call(), first);
  assert.equal(ctx.requests.length, 1);
  assert.equal(clock.mock.callCount(), 1);
  wallTime++;
  success(await ctx.call());
  assert.equal(clock.mock.callCount(), 2);
  assert.deepEqual(ctx.requests.map(url => url.searchParams.get('timestamp')), ['1700000000', '1700000060']);
  assert.notEqual(ctx.requests[0].searchParams.get('sn'), ctx.requests[1].searchParams.get('sn'));
});

test('百度请求等到限流放行才读取签名时间戳', async t => {
  let wallTime = 1_700_000_000_987;
  t.mock.method(Date, 'now', () => wallTime);
  const clock = t.mock.fn(() => wallTime);
  const ctx = setup(t, () => geocoded, baiduOnly, { now: clock });
  const lookup = address => ctx.call('vivic_geocode', { address });
  const initial = await Promise.all(['甲', '乙', '丙', '丁'].map(lookup));
  initial.forEach(success);
  const queued = lookup('戊');
  assert.equal(clock.mock.callCount(), 4);
  wallTime += 1000;
  success(await queued);
  assert.equal(clock.mock.callCount(), 5);
  assert.equal(ctx.requests[4].searchParams.get('timestamp'), '1700000001');
});

for (const [code, category, hint] of [
  [1, 'server_error', /内部错误/], [2, 'invalid_parameters', /参数无效/],
  ...[3, 5, 210, 211, 240, 250, 251, 252].map(code => [code, 'auth', /授权|校验/]),
  ...[4, 301, 302].map(code => [code, 'daily_quota_exhausted', /日配额/]), [401, 'rate_limited', /并发/],
]) {
  test(`百度状态 ${code} 返回中文分类，兜底也失败时保留两个来源的信息`, async t => {
    const ctx = setup(t, url => url.hostname === qq ? { status: 120 } : { status: String(code), message: url.href });
    const result = await ctx.call();
    assert.equal(result.isError, true);
    assert.deepEqual(result.details, { error: result.content[0].text, source: 'baidu', fallbackReason: 'rate_limited', status: code, category });
    assert.match(result.details.error, hint);
    assert.deepEqual(ctx.requests.map(url => url.hostname), [qq, bd]);
    assert.ok(!JSON.stringify(result).includes(ctx.requests[1].searchParams.get('sn')));
  });
}

test('成功结果、错误、地图链接、日志均隐藏原始及编码的凭据和本次签名', async t => {
  const ak = "baidu/+ !*~'密-" + randomUUID(), sk = 'baidu &sk-' + randomUUID();
  const ctx = setup(t, url => {
    const sn = url.searchParams.get('sn');
    const encodedAk = url.search.match(/&ak=([^&]+)/)[1];
    const echo = [url.href, ak, encodedAk, sk, encodeURIComponent(sk), fixture.TENCENT_LBS_KEY, sn].join(' ');
    if (url.searchParams.get('query') === '失败') return { status: 211, message: echo };
    return { status: 0, total: 1, results: [{ name: echo, address: echo, telephone: echo, location: point }] };
  }, { TENCENT_LBS_SK: undefined, BAIDU_MAP_AK: ak, BAIDU_MAP_SK: sk });
  const search = keyword => ctx.call('vivic_place_search', { keyword });
  const good = success(await search('成功'));
  const bad = await search('失败');
  const actual = JSON.stringify([good, bad, ctx.logs, new URL(good.mapUrl).searchParams.get('marker')]);
  assert.equal(bad.isError, true);
  for (const value of [ak, sk, encodeURIComponent(sk), encodeURIComponent(ak), fixture.TENCENT_LBS_KEY,
    ...ctx.requests.flatMap(url => [url.searchParams.get('sn'), url.search.match(/&ak=([^&]+)/)[1]])]) {
    assert.ok(!actual.includes(value), '工具输出或日志包含测试密钥或签名');
  }
});

test('两组环境变量都不完整时提示两组变量名，配置文件无法补齐凭据', async t => {
  const config = { BAIDU_MAP_AK: 'config-ak', BAIDU_MAP_SK: 'config-sk' };
  const ctx = setup(t, assert.fail, { TENCENT_LBS_KEY: undefined, BAIDU_MAP_SK: undefined }, { config });
  const result = await ctx.call();
  assert.equal(result.isError, true);
  assert.match(result.details.error, /缺少密钥.*TENCENT_LBS_KEY.*TENCENT_LBS_SK.*BAIDU_MAP_AK.*BAIDU_MAP_SK/);
  assert.equal(ctx.requests.length, 0);
});

test('腾讯路线失败时百度重新解析地名，链接只引用百度解析的起点', async t => {
  const ctx = setup(t, url => {
    if (url.hostname === qq) return url.pathname === '/ws/geocoder/v1/'
      ? { status: 0, result: { location: { lat: 29, lng: 119 } } } : { status: 113 };
    if (url.pathname === '/geocoding/v3/') return geocoded;
    return { status: 0, result: { routes: [{ duration: 89, distance: 120 }] } };
  });
  const result = success(await ctx.call('vivic_route', { from: '湖滨路', to: end }));
  assert.deepEqual(ctx.requests.map(url => url.hostname), [qq, qq, bd, bd]);
  assert.equal(ctx.requests[1].searchParams.get('from'), '29,119');
  assert.equal(ctx.requests[3].searchParams.get('origin'), '30.250000,120.160000');
  assert.equal(new URL(result.mapUrl).searchParams.get('fromcoord'), '30.25,120.16');
  assert.equal(result.source, 'baidu');
  assert.equal(result.fallbackReason, 'feature_unauthorized');
  assert.equal(result.durationMinutes, 1);
});

test('百度全国城市汇总返回城市和匹配数，无地点坐标时不给出标点', async t => {
  const ctx = setup(t, () => ({ status: 0, result_type: 'city_type', results: [{ name: '杭州', num: 12 }] }), baiduOnly);
  const data = success(await ctx.call('vivic_place_search', { keyword: '书店' }));
  assert.equal(ctx.requests[0].searchParams.get('region'), '全国');
  assert.deepEqual(data.cities, [{ city: '杭州', count: 12 }]);
  assert.deepEqual(data.places, []);
  assert.equal(data.mapUrl, undefined);
});
