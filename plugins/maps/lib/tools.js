import { createBaiduClient } from './baidu.js';
import { createMapsClient, createTransport, MapsError, shouldFallback } from './client.js';
import { geocode, reverseGeocode, searchPlaces } from './places.js';
import { modes, route } from './routes.js';

const text = description => ({ type: 'string', minLength: 1, description });
const object = (properties, required) => ({ type: 'object', properties, required, additionalProperties: false });
const point = object({
  lat: { type: 'number', minimum: -90, maximum: 90, description: '纬度' },
  lng: { type: 'number', minimum: -180, maximum: 180, description: '经度' },
}, ['lat', 'lng']);
const geoPoint = object({
  latitude: { type: 'number', minimum: -90, maximum: 90, description: '纬度' },
  longitude: { type: 'number', minimum: -180, maximum: 180, description: '经度' },
}, ['latitude', 'longitude']);
const location = { anyOf: [point, geoPoint, text('纬度,经度')], description: '腾讯地图坐标，可传 {lat,lng}、{latitude,longitude} 或“纬度,经度”字符串。' };
const endpoint = { anyOf: [point, geoPoint, text('地名、地址或纬度,经度')], description: '坐标、地址或地名。地名有歧义时先向用户确认城市，再带上城市查询。' };
const city = text('可选城市，例如北京');
const tools = [
  {
    name: 'vivic_place_search', label: '搜索地点', description: '按关键词查地点。中心点优先于城市，距离和半径单位为米。默认返回前 5 条。',
    parameters: object({
      keyword: text('地点关键词'), city, center: location,
      radius: { type: 'integer', minimum: 10, maximum: 1000, default: 1000, description: '中心点周围的搜索半径（10–1000 米）' },
      limit: { type: 'integer', minimum: 1, default: 5, description: '希望返回的地点数，腾讯最多提供 200 条' },
    }, ['keyword']), run: searchPlaces,
  },
  {
    name: 'vivic_reverse_geocode', label: '查询坐标地址', description: '根据坐标查询地址和附近地标，附腾讯地图标点链接。支持 location 或直接传 latitude/longitude。',
    parameters: object({
      location,
      latitude: { type: 'number', minimum: -90, maximum: 90, description: '纬度（可替代 location）' },
      longitude: { type: 'number', minimum: -180, maximum: 180, description: '经度（可替代 location）' },
      lat: { type: 'number', minimum: -90, maximum: 90, description: '纬度（可替代 location）' },
      lng: { type: 'number', minimum: -180, maximum: 180, description: '经度（可替代 location）' },
    }), run: reverseGeocode,
  },
  {
    name: 'vivic_geocode', label: '查询地址坐标', description: '把地址或地名解析为腾讯地图坐标。地名有歧义时先向用户确认城市，并传入 city。',
    parameters: object({ address: text('要查询的地址或地名'), city }, ['address']), run: geocode,
  },
  {
    name: 'vivic_route', label: '规划路线', description: '按坐标或地名规划驾车、步行、骑行或公交路线，返回米数、分钟数和最多 8 个步骤。公交另含线路与换乘。',
    parameters: object({
      from: endpoint, to: endpoint,
      mode: { type: 'string', enum: modes, default: 'driving', description: '驾车、步行、骑行或公交' },
    }, ['from', 'to']), run: route,
  },
];

async function executeTool(run, input, client, backup, fallbackReason) {
  const metadata = { source: client.source };
  if (fallbackReason) metadata.fallbackReason = fallbackReason;
  try {
    const result = await run(client, input);
    const text = JSON.stringify(result, (_key, value) => typeof value === 'string' ? client.redact(value) : value);
    const details = { ...JSON.parse(text), ...metadata };
    return { content: [{ type: 'text', text: JSON.stringify(details) }], details };
  } catch (error) {
    if (backup && shouldFallback(error)) return executeTool(run, input, backup, undefined, error.category);
    const message = error instanceof MapsError ? client.redact(error.message) : `${client.name}查询失败，服务返回的数据异常。`;
    const details = { error: message, ...metadata };
    if (error instanceof MapsError && error.status !== undefined) details.status = error.status;
    if (error instanceof MapsError && error.category) details.category = error.category;
    return { isError: true, content: [{ type: 'text', text: message }], details };
  }
}

export function registerMaps(api, { fetch: fetchImpl, now } = {}) {
  const transport = createTransport(fetchImpl);
  const tencent = createMapsClient(transport);
  const baidu = createBaiduClient(transport, now);
  const primary = !tencent.configured && baidu.configured ? baidu : tencent;
  const backup = tencent.configured && baidu.configured ? baidu : undefined;
  for (const { run, ...tool } of tools) {
    api.registerTool({ ...tool, execute: (_callId, input) => executeTool(run, input, primary, backup) });
  }
}
