import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { duplexPair } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import manifest from '../openclaw.plugin.json' with { type: 'json' };
import { sign, signatureSource } from '../lib/client.js';
import { registerMaps } from '../lib/tools.js';

const a = { lat: 30.25, lng: 120.16 };
const b = { lat: 30.26, lng: 120.18 };
const coord = p => `${p.lat},${p.lng}`;
const ok = result => ({ status: 0, result });
const poi = (name, location = a) => ({
  title: name, address: '沿湖路 1 号', category: '文化;书店', location, _distance: 157, tel: '0571-00000000',
});

function useEnv(t, values) {
  for (const [name, value] of Object.entries(values)) {
    const previous = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }
}

function setup(t, respond, options = {}) {
  const key = randomUUID(), sk = randomUUID();
  const config = options.config ?? {};
  useEnv(t, { TENCENT_LBS_KEY: key, TENCENT_LBS_SK: sk, BAIDU_MAP_AK: undefined, BAIDU_MAP_SK: undefined, ...options.env });
  const requests = [], sockets = [], logs = [], agents = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, `https://${req.headers.host}`);
    requests.push(url);
    const body = respond({ url, req, res, key, sk });
    if (body !== undefined) res.end(JSON.stringify(body));
  });

  // 只替换连接的传输层，两端仍用 Node 的 HTTP 解析器、客户端 Agent 和真实的服务端处理请求。
  t.mock.method(https.Agent.prototype, 'createConnection', function (opts) {
    assert.equal(opts.hostname ?? opts.host, 'apis.map.qq.com');
    agents.push(this);
    const [client, peer] = duplexPair();
    for (const socket of [client, peer]) {
      socket.setTimeout = socket.setKeepAlive = socket.setNoDelay = socket.ref = socket.unref = () => socket;
      socket.destroySoon = () => socket.end();
      sockets.push(socket);
    }
    server.emit('connection', peer);
    return client;
  });
  t.after(() => { for (const socket of sockets) socket.destroy(); server.close(); });

  const logger = {};
  for (const level of ['debug', 'info', 'warn', 'error', 'log', 'trace']) {
    logger[level] = (...args) => logs.push(args);
    t.mock.method(console, level, logger[level]);
  }
  const tools = new Map();
  registerMaps({ pluginConfig: config, registerTool: tool => tools.set(tool.name, tool), logger });
  const call = (name, args) => tools.get(name).execute('test-call', args);
  return { call, tools, key, sk, requests, logs, agents };
}

function success(result) {
  assert.ok(!result.isError, '工具应成功');
  assert.deepEqual(JSON.parse(result.content[0].text), result.details);
  return result.details;
}

function link(value, page) {
  const url = new URL(value);
  assert.equal(url.origin, 'https://apis.map.qq.com');
  assert.equal(url.pathname, `/uri/v1/${page}`);
  assert.equal(url.searchParams.get('referer'), 'vivic');
  for (const name of ['key', 'sk', 'sig']) assert.equal(url.searchParams.has(name), false);
  return url.searchParams;
}

function assertPrivate(value, ...secrets) {
  const output = JSON.stringify(value);
  for (const secret of secrets) {
    assert.ok(!output.includes(secret), '输出含测试凭据');
    assert.ok(!output.includes(encodeURIComponent(secret)), '输出含编码后的测试凭据');
  }
}

test('签名原文保留中文、空格和保留字符，按名字典序排序，MD5 与固定向量一致', () => {
  // 公开的人工测试向量，绝不读取本机凭据。
  const path = '/ws/place/v1/search', sk = 'test-salt';
  const params = { output: 'json', keyword: '书 店&A+B/%=1', key: 'test-only', boundary: 'region(杭州,0)' };
  assert.equal(signatureSource(path, params, sk), '/ws/place/v1/search?boundary=region(杭州,0)&key=test-only&keyword=书 店&A+B/%=1&output=jsontest-salt');
  assert.equal(sign(path, params, sk), '8cc5120bdd98ce107170083948956406');
});

test('四个工具与插件声明一致，区域搜索默认 5 条，查询参数先签名后编码', async t => {
  let decodeHeader;
  const ctx = setup(t, ({ req }) => {
    decodeHeader = req.headers['x-legacy-url-decode'];
    return { status: 0, data: Array.from({ length: 6 }, (_, i) => poi(`书店${i}`)), count: 6 };
  });
  assert.deepEqual([...ctx.tools.keys()], manifest.contracts.tools);
  const keyword = '书 店&A+B/%=1#东门';
  const data = success(await ctx.call('vivic_place_search', { keyword, city: '杭州' }));
  assert.equal(data.places.length, 5);
  assert.deepEqual(data.places[0], {
    name: '书店0', address: '沿湖路 1 号', category: '文化;书店', location: a, phone: '0571-00000000', mapUrl: data.mapUrl,
  });
  assert.equal(link(data.mapUrl, 'marker').get('marker'), `coord:${coord(a)};title:书店0;addr:沿湖路 1 号`);
  const [url] = ctx.requests;
  assert.equal(url.pathname, '/ws/place/v1/search');
  assert.equal(url.searchParams.get('boundary'), 'region(杭州,0)');
  assert.equal(url.searchParams.get('keyword'), keyword);
  assert.equal(url.searchParams.get('page_size'), '5');
  assert.ok(url.search.includes('%26A%2BB%2F%25%3D1%23'));
  assert.equal(decodeHeader, 'no');
  const source = `/ws/place/v1/search?boundary=region(杭州,0)&key=${ctx.key}&keyword=${keyword}&page_index=1&page_size=5${ctx.sk}`;
  assert.ok(url.searchParams.get('sig') === createHash('md5').update(source).digest('hex'));
  assert.ok(!url.href.includes(ctx.sk));
  assert.ok(ctx.agents[0] instanceof https.Agent && ctx.agents[0] !== https.globalAgent && ctx.agents[0].keepAlive);
  assertPrivate([data, ctx.logs], ctx.key, ctx.sk);
});

test('周边搜索优先使用中心点，报告距离并生成可点击的标点', async t => {
  const ctx = setup(t, () => ({ status: 0, data: [poi('沿湖书店'), { ...poi('桥边书店', b), _distance: undefined }] }));
  const data = success(await ctx.call('vivic_place_search', { keyword: '书店', center: coord(a), city: '宁波', radius: 800, limit: 2 }));
  assert.equal(ctx.requests[0].searchParams.get('boundary'), `nearby(${coord(a)},800,0)`);
  assert.equal(data.places[0].distanceMeters, 157);
  assert.ok(data.places[1].distanceMeters > 2000 && data.places[1].distanceMeters < 2300);
  assert.ok(link(data.places[1].mapUrl, 'marker').get('marker').includes(coord(b)));
});

test('大于单页的数量按页取满，无城市或中心时按全国区域搜索', async t => {
  const ctx = setup(t, ({ url }) => {
    const first = url.searchParams.get('page_index') === '1' ? 1 : 21;
    return { status: 0, count: 25, data: Array.from({ length: Math.min(20, 26 - first) }, (_, i) => poi(String(first + i))) };
  });
  const data = success(await ctx.call('vivic_place_search', { keyword: '书店', limit: 22 }));
  assert.deepEqual(data.places.map(p => p.name), Array.from({ length: 22 }, (_, i) => String(i + 1)));
  assert.equal(ctx.requests[0].searchParams.get('boundary'), 'region(全国,0)');
  assert.deepEqual(ctx.requests.map(url => url.searchParams.get('page_index')), ['1', '2']);
});

test('全国结果按城市汇总时，返回城市和匹配数，选定城市后能继续查地点', async t => {
  const ctx = setup(t, ({ url }) => url.searchParams.get('boundary') === 'region(全国,0)'
    ? { status: 0, data: [], cluster: [{ title: '北京', count: 35 }, { title: '上海', count: 24 }] }
    : { status: 0, data: [poi('上海博物馆')] });
  const search = args => ctx.call('vivic_place_search', { keyword: '博物馆', ...args });
  const result = success(await search({}));
  assert.deepEqual(result.places, []);
  assert.deepEqual(result.cities, [{ city: '北京', count: 35 }, { city: '上海', count: 24 }]);
  assert.match(result.message, /选择.*城市/);
  assert.equal(result.mapUrl, undefined);
  const scoped = success(await search({ city: result.cities[1].city }));
  assert.equal(ctx.requests.length, 2);
  assert.equal(scoped.places[0].name, '上海博物馆');
});

test('请求 201 条、腾讯报告 234 条时只取前 10 页，返回 200 个不同地点并提示截断', async t => {
  const ctx = setup(t, ({ url }) => {
    const page = Number(url.searchParams.get('page_index'));
    const offset = (Math.min(page, 10) - 1) * 20;
    const data = Array.from({ length: 20 }, (_, i) => ({ ...poi(`地点${offset + i}`), id: String(offset + i) }));
    return { status: 0, count: 234, data };
  });
  const result = success(await ctx.call('vivic_place_search', { keyword: '药店', city: '杭州', limit: 201 }));
  assert.deepEqual(ctx.requests.map(url => Number(url.searchParams.get('page_index'))), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.equal(result.places.length, 200);
  assert.equal(new Set(result.places.map(p => p.name)).size, 200);
  assert.equal(result.truncated, true);
  assert.match(result.message, /截断.*200/);
});

test('请求 201 条、腾讯报告 205 条时，第 10 页仅 19 条且含跨页重复 ID 仍提示截断', async t => {
  const ctx = setup(t, ({ url }) => {
    const page = Number(url.searchParams.get('page_index'));
    const ids = Array.from({ length: page === 10 ? 19 : 20 }, (_, i) => (page - 1) * 20 + i);
    if (page === 10) ids[0] = 179;
    return { status: 0, count: 205, data: ids.map(id => ({ ...poi(`地点${id}`), id })) };
  });
  const result = success(await ctx.call('vivic_place_search', { keyword: '药店', limit: 201 }));
  assert.deepEqual(ctx.requests.map(url => Number(url.searchParams.get('page_index'))), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.equal(result.places.length, 198);
  assert.equal(new Set(result.places.map(p => p.name)).size, 198);
  assert.equal(result.truncated, true);
  assert.match(result.message, /截断.*198/);
});

test('中途遇到短页按有效总数继续，无有效总数时按短页结束', async t => {
  const ctx = setup(t, ({ url }) => {
    const page = Number(url.searchParams.get('page_index'));
    const count = url.searchParams.get('keyword') === '书店' ? '21' : null;
    const data = Array.from({ length: page === 1 ? 19 : 2 }, (_, i) => poi(`第${page}页地点${i}`));
    return { status: 0, count, data };
  });
  const search = keyword => ctx.call('vivic_place_search', { keyword, limit: 21 });
  const known = success(await search('书店'));
  assert.equal(known.places.length, 21);
  assert.equal(known.places.at(-1).name, '第2页地点1');
  assert.ok(!known.truncated);
  const unknown = success(await search('药店'));
  assert.equal(unknown.places.length, 19);
  assert.ok(!unknown.truncated);
  assert.equal(ctx.requests.length, 3);
});

test('页内和跨页重复 ID 仅保留首次，同名不同 ID 保留，结果已耗尽时不误报截断', async t => {
  const ctx = setup(t, ({ url }) => {
    const page = Number(url.searchParams.get('page_index'));
    const ids = page === 1 ? [0, ...Array.from({ length: 19 }, (_, i) => i)] : ['18', 19, 20, 21];
    return { status: 0, count: 24, data: ids.map(id => ({ ...poi('同名药店'), id, address: String(id) })) };
  });
  const result = success(await ctx.call('vivic_place_search', { keyword: '药店', limit: 201 }));
  assert.deepEqual(result.places.map(p => p.address), Array.from({ length: 22 }, (_, i) => String(i)));
  assert.equal(ctx.requests.length, 2);
  assert.ok(!result.truncated);
});

test('周边半径仅接受 10–1000 米的整数，超界在请求前提示范围', async t => {
  const ctx = setup(t, () => ({ status: 0, data: [] }));
  const schema = ctx.tools.get('vivic_place_search').parameters.properties.radius;
  assert.deepEqual([schema.minimum, schema.maximum], [10, 1000]);
  const search = radius => ctx.call('vivic_place_search', { keyword: '药店', center: a, radius });
  for (const radius of [9, 1001, 2000, 12.5]) {
    const result = await search(radius);
    assert.equal(result.isError, true);
    assert.match(result.details.error, /10–1000 米/);
  }
  assert.equal(ctx.requests.length, 0);
  for (const radius of [10, 1000]) success(await search(radius));
  assert.deepEqual(ctx.requests.map(url => url.searchParams.get('boundary')), [
    `nearby(${coord(a)},10,0)`, `nearby(${coord(a)},1000,0)`,
  ]);
});

test('逆地址解析含附近地标，经纬度顺序与标点一致', async t => {
  const ctx = setup(t, () => ok({ address: '杭州市沿湖路', pois: [poi('码头', b)] }));
  const data = success(await ctx.call('vivic_reverse_geocode', { location: a }));
  const [url] = ctx.requests;
  assert.equal(url.pathname, '/ws/geocoder/v1/');
  assert.equal(url.searchParams.get('location'), coord(a));
  assert.equal(url.searchParams.get('get_poi'), '1');
  assert.equal(data.address, '杭州市沿湖路');
  assert.deepEqual(data.landmarks, [{ name: '码头', address: '沿湖路 1 号', location: b, distanceMeters: 157 }]);
  assert.equal(link(data.mapUrl, 'marker').get('marker'), `coord:${coord(a)};title:杭州市沿湖路;addr:杭州市沿湖路`);
});

test('坐标兼容 { latitude, longitude } 嵌套和平铺格式，避免模型传参报错', async t => {
  const ctx = setup(t, ({ url }) => {
    if (url.pathname.includes('/direction/')) return ok({ routes: [{ distance: 1200, duration: 4, steps: [] }] });
    if (url.pathname === '/ws/place/v1/search') return { status: 0, data: [poi('书店')] };
    return ok({ address: '上海市闵行区恒南路', pois: [] });
  });
  const p1 = { latitude: 31.11, longitude: 121.51 };
  const p2 = { latitude: 31.12, longitude: 121.52 };
  const flatLatLng = success(await ctx.call('vivic_reverse_geocode', p1));
  assert.equal(flatLatLng.address, '上海市闵行区恒南路');
  assert.equal(ctx.requests[0].searchParams.get('location'), '31.11,121.51');

  const flatShort = success(await ctx.call('vivic_reverse_geocode', { lat: 31.11, lng: 121.51 }));
  assert.equal(flatShort.address, '上海市闵行区恒南路');

  const nestedLong = success(await ctx.call('vivic_reverse_geocode', { location: p2 }));
  assert.equal(nestedLong.address, '上海市闵行区恒南路');
  assert.equal(ctx.requests[1].searchParams.get('location'), '31.12,121.52');

  const nearby = success(await ctx.call('vivic_place_search', { keyword: '书店', center: p1, radius: 500 }));
  assert.equal(nearby.places.length, 1);
  assert.equal(ctx.requests[2].searchParams.get('boundary'), 'nearby(31.11,121.51,500,0)');

  const route = success(await ctx.call('vivic_route', { from: p1, to: p2 }));
  assert.equal(route.distanceMeters, 1200);
  assert.equal(ctx.requests[3].searchParams.get('from'), '31.11,121.51');
  assert.equal(ctx.requests[3].searchParams.get('to'), '31.12,121.52');

  // 缺失、混用或冲突坐标必须在本地报错，不消耗配额
  const beforeBad = ctx.requests.length;
  for (const bad of [
    {},
    { latitude: 31.11 },
    { lat: 31.11, longitude: 121.51 },
    { lat: 31.11, lng: 121.51, latitude: 30.25, longitude: 120.16 },
    { location: { lat: 31.11, longitude: 121.51 } },
  ]) {
    const res = await ctx.call('vivic_reverse_geocode', bad);
    assert.equal(res.isError, true);
  }
  assert.equal(ctx.requests.length, beforeBad);
});

test('地址解析向腾讯传递地址和城市，返回经纬度与地图', async t => {
  const ctx = setup(t, () => ok({ location: a }));
  const address = '沿湖路 1 号';
  const data = success(await ctx.call('vivic_geocode', { address, city: '杭州' }));
  assert.equal(ctx.requests[0].pathname, '/ws/geocoder/v1/');
  assert.equal(ctx.requests[0].searchParams.get('address'), address);
  assert.equal(ctx.requests[0].searchParams.get('region'), '杭州');
  assert.equal(ctx.requests[0].searchParams.has('policy'), false);
  assert.deepEqual(data.location, a);
  assert.equal(link(data.mapUrl, 'marker').get('marker'), `coord:${coord(a)};title:${address};addr:${address}`);
});

test('无城市的地标和路线终点使用宽松解析，标点使用地址部件', async t => {
  const ctx = setup(t, ({ url }) => {
    if (url.pathname.includes('/direction/')) return ok({ routes: [{ distance: 1400, duration: 5, steps: [] }] });
    if (url.pathname.includes('/place/')) return { status: 0, cluster: [{ title: '桂林', count: 1 }] };
    return ok({
      title: '象鼻山', location: b, reliability: 7, level: 11,
      address_components: { city: '桂林市', district: '象山区', street: '滨江路', street_number: '滨江路1号' },
    });
  });
  const route = success(await ctx.call('vivic_route', { from: a, to: '象鼻山' }));
  assert.equal(ctx.requests[0].searchParams.get('policy'), '1');
  assert.equal(ctx.requests[0].searchParams.has('region'), false);
  assert.equal(ctx.requests[2].searchParams.get('to'), coord(b));
  assert.equal(route.distanceMeters, 1400);
  const place = success(await ctx.call('vivic_geocode', { address: '象鼻山' }));
  assert.equal(link(place.mapUrl, 'marker').get('marker'), `coord:${coord(b)};title:象鼻山;addr:桂林市象山区滨江路1号`);
  assert.equal(ctx.requests.length, 3);
});

test('地名匹配可信度低时，坐标查询和路线均先要求确认城市', async t => {
  const ctx = setup(t, ({ url }) => ok({ location: b, reliability: url.searchParams.has('region') ? 9 : 6 }));
  for (const [tool, args] of [
    ['vivic_geocode', { address: '人民公园' }], ['vivic_route', { from: a, to: '人民公园' }],
  ]) {
    const result = await ctx.call(tool, args);
    assert.equal(result.isError, true);
    assert.match(result.details.error, /人民公园.*确认城市/);
    assert.equal(result.details.location, undefined);
  }
  assert.deepEqual(ctx.requests.map(url => url.pathname), ['/ws/geocoder/v1/']);
  const confirmed = success(await ctx.call('vivic_geocode', { address: '人民公园', city: '成都' }));
  assert.deepEqual(confirmed.location, b);
});

for (const [kind, matches] of [
  ['城市汇总', { cluster: [{ title: '成都市', count: 2 }, { title: '上海市', count: 1 }] }],
  ['同名地点', { data: ['成都市', '上海市'].map(city => ({ title: '人民公园', ad_info: { city } })) }],
]) {
  test(`即使坐标匹配可信度高，${kind}显示跨城重名时也先问城市，避免规划到错误城市`, async t => {
    const ctx = setup(t, ({ url }) => url.pathname.includes('/place/') ? { status: 0, ...matches } : ok({
      title: '人民公园', location: a, level: 11, reliability: 9, address_components: { city: '成都市' },
    }));
    const route = await ctx.call('vivic_route', { from: b, to: '人民公园' });
    assert.equal(route.isError, true);
    assert.match(route.details.error, /成都市.*上海市.*确认城市/);
    assert.deepEqual(ctx.requests.map(url => url.pathname), ['/ws/geocoder/v1/', '/ws/place/v1/search']);
    assert.equal(ctx.requests[1].searchParams.get('boundary'), 'region(全国,0)');
    const place = success(await ctx.call('vivic_geocode', { address: '人民公园', city: '成都' }));
    assert.deepEqual(place.location, a);
    assert.equal(ctx.requests.length, 3);
  });
}

test('标点链接对标题和地址分隔符分别转义，保留中文、空格和查询保留字符', async t => {
  const title = '书店;东门|入口', address = 'A&B 路;甲|乙+1#3';
  const ctx = setup(t, () => ({ status: 0, data: [{ ...poi(title), address }] }));
  const result = success(await ctx.call('vivic_place_search', { keyword: '书店' }));
  const params = link(result.mapUrl, 'marker');
  assert.deepEqual([...params.keys()], ['marker', 'referer']);
  assert.equal(params.get('marker'), `coord:${coord(a)};title:书店；东门｜入口;addr:A&B 路；甲｜乙+1#3`);
});

for (const [mode, type] of Object.entries({ driving: 'drive', walking: 'walk', bicycling: null })) {
  test(`${mode} 路线按地名解析起点，保留终点坐标、单位及前 8 步`, async t => {
    const ctx = setup(t, ({ url }) => url.pathname === '/ws/geocoder/v1/' ? ok({ location: a }) : ok({
      routes: [{ distance: 2800, duration: 13, steps: Array.from({ length: 10 }, (_, i) => ({ instruction: `第${i + 1}段`, distance: 280 })) }],
    }));
    const data = success(await ctx.call('vivic_route', { from: '杭州西湖', to: coord(b), mode }));
    assert.deepEqual(ctx.requests.map(url => url.pathname), ['/ws/geocoder/v1/', `/ws/direction/v1/${mode}/`]);
    assert.equal(ctx.requests[0].searchParams.get('address'), '杭州西湖');
    assert.equal(ctx.requests[1].searchParams.get('from'), coord(a));
    assert.equal(ctx.requests[1].searchParams.get('to'), coord(b));
    assert.equal(data.distanceMeters, 2800);
    assert.equal(data.durationMinutes, 13);
    assert.equal(data.steps.length, 8);
    assert.deepEqual(data.steps.at(-1), { instruction: '第8段', distanceMeters: 280 });
    if (mode === 'bicycling') {
      assert.equal(Object.hasOwn(data, 'mapUrl'), false);
      return;
    }
    const params = link(data.mapUrl, 'routeplan');
    assert.equal(params.get('type'), type);
    assert.equal(params.get('fromcoord'), coord(a));
    assert.equal(params.get('tocoord'), coord(b));
  });
}

test('公交路线解析两个地名，列出接驳、线路及实际换乘站', async t => {
  const ride = (title, on, off) => ({ title, geton: { title: on }, getoff: { title: off }, station_count: 3 });
  const ctx = setup(t, ({ url }) => {
    if (url.pathname === '/ws/geocoder/v1/') return ok({ location: url.searchParams.get('address') === '起点地名' ? a : b });
    return ok({ routes: [{ distance: 9500, duration: 45, steps: [
      { mode: 'WALKING', distance: 120 },
      { mode: 'TRANSIT', lines: [ride('1 路', '湖东', '广场西'), ride('备用 9 路', '湖东', '广场西')] },
      { mode: 'WALKING', distance: 80 },
      { mode: 'TRANSIT', lines: [ride('2 号线', '广场东', '城北')] },
    ] }] });
  });
  const data = success(await ctx.call('vivic_route', { from: '起点地名', to: '终点地名', mode: 'transit' }));
  assert.equal(ctx.requests.length, 3);
  assert.equal(ctx.requests.at(-1).pathname, '/ws/direction/v1/transit/');
  assert.deepEqual(data.lines.map(line => line.name), ['1 路', '2 号线']);
  assert.deepEqual(data.transfers, [{ from: '1 路', exitStation: '广场西', to: '2 号线', boardStation: '广场东' }]);
  assert.deepEqual(data.steps.map(step => step.mode), ['walking', 'transit', 'walking', 'transit']);
  assert.equal(link(data.mapUrl, 'routeplan').get('type'), 'bus');
});

test('公交换乘避开停运班次，正常、末班车风险、首班车未发均保留状态', async t => {
  const bus = (title, running_status) => ({ title, running_status });
  const ctx = setup(t, () => ok({ routes: [{ distance: 8000, duration: 38, steps: [
    { mode: 'TRANSIT', lines: [{ ...bus('停运班次', 303), geton: { title: '湖东' }, getoff: { title: '广场' } }, bus('2 路', 300)] },
    { mode: 'TRANSIT', lines: [bus('6 路', 301)] },
    { mode: 'TRANSIT', lines: [bus('地铁 2 号线', 302)] },
  ] }] }));
  const result = success(await ctx.call('vivic_route', { from: a, to: b, mode: 'transit' }));
  assert.deepEqual(result.lines.map(line => line.name), ['2 路', '6 路', '地铁 2 号线']);
  assert.deepEqual(result.lines.map(line => line.runningStatus), [300, 301, 302]);
  assert.equal(result.lines[0].getOn, '湖东');
  assert.equal(result.lines[0].getOff, '广场');
  assert.match(result.steps[1].serviceNote, /可能错过末班车/);
  assert.match(result.steps[2].serviceNote, /首班车尚未发出/);
  assert.ok(!JSON.stringify(result).includes('停运班次'));
});

test('有一段全线停运时切换整条公交方案，所有方案都停运则不推荐', async t => {
  const closed = { distance: 3500, duration: 10, steps: [
    { mode: 'TRANSIT', lines: [{ title: '1 路', running_status: 300 }] },
    { mode: 'TRANSIT', lines: [{ title: '3 路', running_status: 303 }] },
  ] };
  const open = { distance: 4100, duration: 14, steps: [{ mode: 'TRANSIT', lines: [{ title: '9 路', running_status: 300 }] }] };
  const ctx = setup(t, ({ url }) => ok({ routes: url.searchParams.get('from') === coord(a) ? [closed, open] : [closed] }));
  const alternate = success(await ctx.call('vivic_route', { from: a, to: b, mode: 'transit' }));
  assert.deepEqual(alternate.lines.map(l => l.name), ['9 路']);
  assert.deepEqual([alternate.distanceMeters, alternate.durationMinutes], [4100, 14]);
  const result = await ctx.call('vivic_route', { from: b, to: a, mode: 'transit' });
  assert.equal(result.isError, true);
  assert.match(result.details.error, /停运/);
  assert.equal(result.details.steps, undefined);
  assert.equal(result.details.mapUrl, undefined);
});

for (const [status, category, hint] of [
  [121, 'daily_quota_exhausted', /日配额用尽.*恢复后重试/],
  ['120', 'rate_limited', /频率超限.*稍后重试/],
  [110, 'source_unauthorized', /来源未授权/],
  [111, 'signature_invalid', /签名失败.*核对 Key 与 SK/],
  [112, 'ip_unauthorized', /出口 IP 未授权/],
  [113, 'feature_unauthorized', /功能未授权.*授权/],
  [190, 'invalid_key', /Key 无效.*TENCENT_LBS_KEY/],
  [199, 'webservice_not_enabled', /控制台.*开通 WebService API/],
]) {
  test(`腾讯状态 ${status} 保留原码并给出固定分类和指引`, async t => {
    const ctx = setup(t, ({ key, sk, res }) => {
      res.statusCode = 403;
      return { status, message: `测试原文 ${key} ${sk}` };
    });
    const result = await ctx.call('vivic_geocode', { address: '城北' });
    assert.equal(result.isError, true);
    assert.equal(result.content[0].text, result.details.error);
    assert.equal(result.details.status, Number(status));
    assert.equal(result.details.category, category);
    assert.match(result.details.error, new RegExp(`（${status}）`));
    assert.match(result.details.error, hint);
    assert.match(result.details.error, /测试原文/);
    assertPrivate([result, ctx.logs], ctx.key, ctx.sk);
  });
}

test('成功、错误、链接和日志不回显凭据；保留腾讯状态和错误说明', async t => {
  const ctx = setup(t, ({ url, key, sk, res }) => {
    if (url.searchParams.get('address') === '错误样例') {
      res.statusCode = 403;
      return { status: 311, message: `Key 格式错误 ${key} ${sk}` };
    }
    return ok({ location: a, title: `测试${key} ${sk}` });
  });
  const good = await ctx.call('vivic_geocode', { address: '成功样例' });
  const bad = await ctx.call('vivic_geocode', { address: '错误样例' });
  success(good);
  assert.equal(bad.isError, true);
  assert.match(bad.content[0].text, /311.*Key 格式错误/);
  assertPrivate([good, bad, ctx.logs], ctx.key, ctx.sk);
});

test('环境凭据缺失时，即使插件配置填有明文，两项凭据也不能从配置补齐', async t => {
  const inputs = [{ keyword: '车站' }, { location: a }, { address: '车站' }, { from: a, to: b }];
  const config = { key: randomUUID(), sk: randomUUID() };
  for (const env of [
    { TENCENT_LBS_KEY: undefined },
    { TENCENT_LBS_SK: undefined },
    { TENCENT_LBS_KEY: undefined, TENCENT_LBS_SK: undefined },
  ]) {
    await t.test(Object.keys(env).join('、'), async t => {
      const ctx = setup(t, () => ({ status: 0 }), { config, env });
      for (const [i, tool] of manifest.contracts.tools.entries()) {
        const result = await ctx.call(tool, inputs[i]);
        assert.equal(result.isError, true);
        assert.match(result.content[0].text, /缺少密钥.*TENCENT_LBS_KEY.*TENCENT_LBS_SK/);
        assertPrivate(result, ctx.key, ctx.sk, config.key, config.sk);
      }
      assert.equal(ctx.requests.length, 0);
    });
  }
});

test('从网关环境读取凭据，编码后的凭据不出现在结果中', async t => {
  const key = `a&+${randomUUID()}`, sk = `b/?${randomUUID()}`;
  const ctx = setup(t, () => ok({ location: a, title: `地址 ${encodeURIComponent(key)} ${sk}` }), {
    env: { TENCENT_LBS_KEY: key, TENCENT_LBS_SK: sk },
  });
  const result = await ctx.call('vivic_geocode', { address: '配置测试' });
  success(result);
  assert.ok(ctx.requests[0].searchParams.get('key') === key);
  assertPrivate([result, ctx.logs], key, sk);
});

test('仅用环境凭据签名，遗留环境和配置基址无法改变 HTTPS 目的地，底层异常只返回中文', async t => {
  const ctx = setup(t, assert.fail, {
    config: { key: randomUUID(), sk: randomUUID(), baseUrl: 'https://config.invalid' },
    env: { TENCENT_LBS_BASE_URL: 'https://env.invalid' },
  });
  let options, endpoint;
  t.mock.method(https, 'get', (url, opts) => {
    options = opts;
    endpoint = url;
    throw new Error(`连接中断 ${ctx.key} ${ctx.sk}`);
  });
  const result = await ctx.call('vivic_geocode', { address: '城北' });
  assert.equal(endpoint.origin, 'https://apis.map.qq.com');
  assert.ok(endpoint.searchParams.get('key') === ctx.key);
  const source = `/ws/geocoder/v1/?address=城北&key=${ctx.key}&policy=1${ctx.sk}`;
  assert.ok(endpoint.searchParams.get('sig') === createHash('md5').update(source).digest('hex'));
  assert.ok(options.agent instanceof https.Agent && options.agent !== https.globalAgent && options.agent.keepAlive);
  assert.equal(manifest.configSchema.additionalProperties, false);
  assert.equal(Object.hasOwn(manifest.configSchema.properties, 'key'), false);
  assert.equal(Object.hasOwn(manifest.configSchema.properties, 'sk'), false);
  assert.equal(Object.hasOwn(manifest.configSchema.properties, 'baseUrl'), false);
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /连接腾讯地图失败/);
  assertPrivate([result, ctx.logs], ctx.key, ctx.sk);
});

test('空地点列表不虚构标点或额外消耗解析配额，空路线给出查询提示', async t => {
  const ctx = setup(t, ({ url }) => url.pathname.includes('/direction/') ? ok({ routes: [] }) : { status: 0, data: [] });
  const nearby = success(await ctx.call('vivic_place_search', { keyword: '书店', center: a }));
  assert.deepEqual(nearby.places, []);
  assert.equal(link(nearby.mapUrl, 'marker').get('marker'), `coord:${coord(a)};title:搜索中心;addr:${coord(a)}`);
  const regional = await ctx.call('vivic_place_search', { keyword: '书店', city: '杭州' });
  assert.equal(regional.isError, true);
  assert.match(regional.details.error, /没有找到匹配地点/);
  const route = await ctx.call('vivic_route', { from: a, to: b });
  assert.equal(route.isError, true);
  assert.match(route.details.error, /未找到可用路线/);
  assert.equal(ctx.requests.length, 3);
});

test('非 JSON 响应按 HTTP 状态返回中文提示，正文不会泄漏', async t => {
  const ctx = setup(t, ({ url, res, key, sk }) => {
    res.writeHead(url.searchParams.get('address') === '错误状态' ? 502 : 200);
    res.end(`<html>${key} ${sk}</html>`);
  });
  const unavailable = await ctx.call('vivic_geocode', { address: '错误状态' });
  const invalid = await ctx.call('vivic_geocode', { address: '无效数据' });
  assert.match(unavailable.details.error, /HTTP 502/);
  assert.match(invalid.details.error, /格式异常/);
  assertPrivate([unavailable, invalid, ctx.logs], ctx.key, ctx.sk);
});

test('60 秒缓存含并发合并，路线解析地名也复用同一缓存', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const ctx = setup(t, ({ url }) => url.pathname === '/ws/geocoder/v1/' ? ok({ location: a })
    : ok({ routes: [{ distance: 5, duration: 1, steps: [] }] }));
  const lookup = () => ctx.call('vivic_geocode', { address: '西湖' });
  const [first, second] = await Promise.all([lookup(), lookup()]);
  success(first);
  assert.deepEqual(first, second);
  assert.equal(ctx.requests.length, 1);
  now += 59_999;
  assert.deepEqual(await lookup(), first);
  success(await ctx.call('vivic_route', { from: '西湖', to: b }));
  assert.equal(ctx.requests.length, 2);
  now += 1;
  success(await lookup());
  assert.equal(ctx.requests.length, 3);
});

test('错误不入缓存，同一请求可立即重试', async t => {
  let count = 0;
  const ctx = setup(t, () => ++count === 1 ? { status: 310, message: '服务暂不可用' } : ok({ location: a }));
  assert.equal((await ctx.call('vivic_geocode', { address: '城北' })).isError, true);
  success(await ctx.call('vivic_geocode', { address: '城北' }));
  assert.equal(count, 2);
});

test('四个工具共用每秒四次的额度，第五次等到下一个窗口', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const ctx = setup(t, ({ url }) => {
    if (url.pathname === '/ws/place/v1/search') return { status: 0, data: [poi('城北')] };
    if (url.pathname.includes('/direction/')) return ok({ routes: [{ distance: 5, duration: 1, steps: [] }] });
    return ok({ location: a, address: '城北' });
  });
  await Promise.all([
    ctx.call('vivic_place_search', { keyword: '城北' }), ctx.call('vivic_reverse_geocode', { location: b }),
    ctx.call('vivic_route', { from: a, to: b }), ctx.call('vivic_geocode', { address: '城北' }),
  ]).then(results => results.forEach(success));
  const fifth = ctx.call('vivic_geocode', { address: '城东' });
  await delay(20);
  assert.equal(ctx.requests.length, 4);
  now += 1000;
  success(await fifth);
  assert.equal(ctx.requests.length, 5);
});

test('响应持续传输也在 8 秒总时限内中断并返回中文提示', { timeout: 12_000 }, async t => {
  const ctx = setup(t, ({ res }) => {
    res.writeHead(200);
    res.write('{');
    const timer = setInterval(() => res.write(' '), 250);
    t.after(() => clearInterval(timer));
  });
  const started = performance.now();
  const result = await ctx.call('vivic_geocode', { address: '超时样例' });
  const elapsed = performance.now() - started;
  assert.equal(result.isError, true);
  assert.match(result.details.error, /超时.*8 秒/);
  assert.ok(elapsed >= 7900 && elapsed < 11_000);
  assertPrivate([result, ctx.logs], ctx.key, ctx.sk);
});

test('不合法的坐标、数量或出行方式在本地报错', async t => {
  const ctx = setup(t, assert.fail);
  for (const [name, args] of [
    ['vivic_route', { from: '博物馆', to: '120,40' }], ['vivic_route', { from: a, to: b, mode: 'flight' }],
    ['vivic_reverse_geocode', { location: { lat: 10, lng: 181 } }],
    ['vivic_place_search', { keyword: '书店', limit: 0 }], ['vivic_place_search', { keyword: '书店', center: a, radius: -1 }],
  ]) assert.equal((await ctx.call(name, args)).isError, true);
  assert.equal(ctx.requests.length, 0);
});
