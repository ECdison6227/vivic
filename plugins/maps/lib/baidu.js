import { createHash } from 'node:crypto';
import { MapsError, quoteBaiduValue, quotePlus } from './client.js';

const origin = 'https://api.map.baidu.com';
const name = '百度地图';

export function signedUrl(path, params, sk) {
  const url = new URL(path, origin);
  url.search = Object.entries(params).map(([key, value]) => `${key}=${quoteBaiduValue(value)}`).join('&');
  const sn = createHash('md5').update(quotePlus(url.pathname + url.search + sk)).digest('hex');
  url.search += `&sn=${sn}`;
  return url;
}

function statusError(code) {
  // 百度的 message 可能直接回显含签名的请求 URL。
  const error = (category, hint) => new MapsError(`百度地图返回错误（${code}）：${hint}`, category, code);
  switch (code) {
    case 1:
      return error('server_error', '服务内部错误，请稍后重试。');
    case 2:
      return error('invalid_parameters', '请求参数无效，请核对查询条件。');
    case 3: case 5:
      return error('auth', '授权校验失败，请核对 AK、签名和服务权限。');
    case 210: case 211:
      return error('auth', '出口 IP 或签名校验失败，请核对 IP 白名单及配套密钥。');
    case 240: case 250: case 251: case 252:
      return error('auth', '服务未开通或 AK 无效，请核对应用的服务授权。');
    case 4: case 301: case 302:
      return error('daily_quota_exhausted', '日配额用尽，请在配额恢复后重试。');
    case 401:
      return error('rate_limited', '请求频率或并发超限，请稍后重试。');
    default:
      return error(undefined, '查询失败，请核对查询条件或稍后重试。');
  }
}

function number(value) {
  if (typeof value !== 'number' && !(typeof value === 'string' && value.trim())) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function location(point) {
  const lat = number(point?.lat ?? point?.y);
  const lng = number(point?.lng ?? point?.x);
  if (lat !== undefined && lng !== undefined) return { lat, lng };
}

function routeCoordinate(pair) {
  return pair.split(',').map(value => Number(value).toFixed(6)).join(',');
}

function place(poi) {
  return {
    id: poi.uid, title: poi.name ?? '', address: poi.address ?? poi.addr,
    category: poi.detail_info?.tag ?? poi.tag ?? poi.category, tel: poi.telephone,
    location: location(poi.location ?? poi.point), _distance: number(poi.detail_info?.distance ?? poi.distance),
    ad_info: { city: poi.city },
  };
}

function stripTags(text) {
  return typeof text === 'string' ? text.replace(/<\/?[a-z](?:[^<>"']|"[^"]*"|'[^']*')*>/gi, '') : text;
}

// 公交每段可能列出多个备选。同段只选一班，保留站名、站数与相邻段的换乘关系。
function transitSegment(group) {
  const step = Array.isArray(group) ? group[0] : group;
  if (!step) return [];
  const info = step.vehicle_info;
  const detail = info?.detail ?? step.vehicle;
  const type = number(info?.type ?? step.type);
  const instruction = stripTags(step.instructions ?? step.instruction);
  if (type === 5) {
    return [{ mode: 'WALKING', instruction, distance: number(step.distance) }];
  }
  if (detail && type !== 4) return [{ mode: 'TRANSIT', instruction, lines: [{
    title: detail.name, geton: { title: detail.on_station ?? detail.start_name },
    getoff: { title: detail.off_station ?? detail.end_name }, station_count: number(detail.stop_num),
  }] }];
  return [{ mode: 'OTHER', instruction, distance: number(step.distance) }];
}

function routeCandidate(route, mode) {
  const seconds = number(route.duration);
  const steps = route.steps ?? [];
  return {
    distance: number(route.distance), duration: seconds === undefined ? undefined : Math.round(seconds / 60),
    steps: mode === 'transit' ? steps.flatMap(transitSegment) : steps.map(step => ({
      instruction: stripTags(step.instruction), road_name: stripTags(step.road_name), distance: number(step.distance),
    })),
  };
}

export function createBaiduClient(transport, now = Date.now) {
  const ak = process.env.BAIDU_MAP_AK?.trim();
  const sk = process.env.BAIDU_MAP_SK?.trim();
  function request(path, params) {
    return transport.request('baidu', path, params, () => {
      const url = signedUrl(path, { ...params, timestamp: Math.floor(now() / 1000), ak }, sk);
      return { url, name, signature: url.searchParams.get('sn'), statusError };
    });
  }
  return {
    source: 'baidu', name, configured: Boolean(ak && sk), redact: transport.redact,
    async reverse(point) {
      const { result } = await request('/reverse_geocoding/v3/', {
        output: 'json', coordtype: 'gcj02ll', ret_coordtype: 'gcj02ll', location: point, extensions_poi: 1,
      });
      return { result: { address: result?.formatted_address, pois: result?.pois?.map(place) } };
    },
    async geocode(address, city) {
      const { result } = await request('/geocoding/v3/', {
        address, ...(city && { city }), output: 'json', ret_coordtype: 'gcj02ll',
      });
      return { result: {
        location: location(result?.location), address: result?.formatted_address,
        precise: result?.precise, confidence: result?.confidence, level: result?.level,
      } };
    },
    async search({ keyword, region, center, radius, pageSize, page }) {
      const body = await request('/place/v2/search', {
        query: keyword, ...(center ? { location: center, radius, radius_limit: true, coord_type: 2 } : { region }),
        city_limit: true, output: 'json', scope: 1, page_size: pageSize, page_num: page - 1, ret_coordtype: 'gcj02ll',
      });
      const results = body.results;
      if (body.result_type === 'city_type' || (results?.length && results.every(poi => poi.num != null && !poi.location))) {
        return { data: [], cluster: results?.map(poi => ({ title: poi.name, count: number(poi.num) })) };
      }
      return { data: results?.map(place), count: body.total };
    },
    async route(mode, from, to) {
      const service = mode === 'bicycling' ? 'riding' : mode;
      const { result } = await request(`/directionlite/v1/${service}`, {
        origin: routeCoordinate(from), destination: routeCoordinate(to), coord_type: 'gcj02', ret_coordtype: 'gcj02',
      });
      return { result: { routes: result?.routes?.map(candidate => routeCandidate(candidate, mode)) } };
    },
  };
}
