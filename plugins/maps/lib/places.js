import { MapsError } from './client.js';

const coordinatePair = /^\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+))\s*,\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+))\s*$/;

export function requiredText(value, name) {
  if (typeof value !== 'string' || !value.trim()) throw new MapsError(`请提供${name}。`);
  return value.trim();
}

export function isCoordinateText(value) {
  return typeof value === 'string' && coordinatePair.test(value);
}

function extractCoordinatePair(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const hasShort = value.lat !== undefined || value.lng !== undefined;
  const hasLong = value.latitude !== undefined || value.longitude !== undefined;
  if (hasShort && hasLong) {
    if (value.lat === undefined || value.lng === undefined || value.latitude === undefined || value.longitude === undefined) {
      throw new MapsError('坐标字段请保持一致，请成对传入 lat/lng 或 latitude/longitude。');
    }
    if (value.lat !== value.latitude || value.lng !== value.longitude) {
      throw new MapsError('传入了两组不一致的经纬度，请重新确认后只传一组坐标。');
    }
    return { lat: value.lat, lng: value.lng };
  }
  if (hasShort) return { lat: value.lat, lng: value.lng };
  if (hasLong) return { lat: value.latitude, lng: value.longitude };
  return null;
}

export function coordinate(value) {
  let lat, lng;
  if (typeof value === 'string') {
    const match = coordinatePair.exec(value);
    if (match) [lat, lng] = match.slice(1).map(Number);
  } else {
    const pair = extractCoordinatePair(value);
    if (pair) ({ lat, lng } = pair);
  }
  if (!Number.isFinite(lat) || Math.abs(lat) > 90 || !Number.isFinite(lng) || Math.abs(lng) > 180) {
    throw new MapsError('坐标无效，请按纬度、经度顺序填写，纬度须在 ±90 度内，经度须在 ±180 度内。');
  }
  return { lat, lng };
}

export const latLng = point => `${point.lat},${point.lng}`;

export function mapLink(page, params) {
  return `https://apis.map.qq.com/uri/v1/${page}?${new URLSearchParams({ ...params, referer: 'vivic' })}`;
}

function marker(client, point, title, address) {
  // 分号、竖线也是腾讯 marker 内部的字段和标点分隔符。
  const field = value => client.redact(value).replaceAll(';', '；').replaceAll('|', '｜');
  return mapLink('marker', { marker: `coord:${latLng(point)};title:${field(title)};addr:${field(address || latLng(point))}` });
}

function positiveInteger(value, name) {
  if (!Number.isSafeInteger(value) || value < 1) throw new MapsError(`${name}须为正整数。`);
  return value;
}

function straightLineMeters(a, b) {
  const radians = Math.PI / 180;
  const h = Math.sin((b.lat - a.lat) * radians / 2) ** 2
    + Math.cos(a.lat * radians) * Math.cos(b.lat * radians) * Math.sin((b.lng - a.lng) * radians / 2) ** 2;
  return Math.round(2 * 6371000 * Math.asin(Math.sqrt(Math.min(1, h))));
}

export async function searchPlaces(client, { keyword, city, center, radius = 1000, limit = 5 }) {
  keyword = requiredText(keyword, '地点关键词');
  positiveInteger(limit, '返回数量');
  let point, region;
  if (center !== undefined) {
    point = coordinate(center);
    if (!Number.isInteger(radius) || radius < 10 || radius > 1000) {
      throw new MapsError('周边搜索半径须为 10–1000 米的整数，请调整半径后再查。');
    }
  } else {
    region = requiredText(city ?? '全国', '城市');
  }

  const places = [];
  const seenIds = new Set();
  const pageSize = Math.min(limit, 20);
  const maxPages = 10;
  let total;
  let received = 0;
  let truncated = false;
  for (let page = 1; page <= maxPages && places.length < limit; page++) {
    const result = await client.search({ keyword, region, center: point && latLng(point), radius, pageSize, page });
    if (!point && !places.length && !result.data?.length && Array.isArray(result.cluster) && result.cluster.length) {
      const cities = result.cluster.map(({ title, count }) => ({ city: title, count }));
      return { places, cities, message: '请用户选择一个城市，再按该城市搜索。' };
    }
    if (!Array.isArray(result.data)) throw new MapsError(`${client.name}未返回地点列表。`);
    for (const poi of result.data.slice(0, pageSize)) {
      if (poi.id != null && poi.id !== '') {
        const id = String(poi.id);
        if (seenIds.has(id)) continue;
        seenIds.add(id);
      }
      const location = poi.location == null && client.source === 'baidu' ? undefined : coordinate(poi.location);
      const name = client.redact(poi.title || (client.source === 'baidu' ? '' : keyword));
      const place = {
        name, address: poi.address ?? '', category: poi.category ?? '', location, phone: poi.tel ?? '',
        mapUrl: location && marker(client, location, name, poi.address),
      };
      if (point) place.distanceMeters = Number.isFinite(poi._distance) ? poi._distance : location && straightLineMeters(point, location);
      places.push(place);
      if (places.length === limit) break;
    }
    const count = typeof result.count === 'string' && /^\d+$/.test(result.count) ? Number(result.count) : result.count;
    if (Number.isSafeInteger(count) && count >= 0) total = count;
    received += Math.min(result.data.length, pageSize);
    // 短页可能还有下一页，按实际收到的原始条数与总数比较，重复 ID 也占上游的一条。
    const exhausted = total === undefined
      ? (client.source === 'baidu' ? result.data.length === 0 : result.data.length < pageSize)
      : received >= total || (result.data.length === 0 && (page - 1) * pageSize >= total);
    if (exhausted) break;
    truncated = page === maxPages;
  }
  if (!places.length && !point) throw new MapsError('该地区没有找到匹配地点，请更换关键词或城市。');
  const output = { places, mapUrl: places.find(place => place.mapUrl)?.mapUrl ?? (point && marker(client, point, '搜索中心')) };
  if (truncated) {
    output.truncated = true;
    output.message = `已达到 10 页上限，结果已截断，实际返回 ${places.length} 个地点。请缩小搜索范围。`;
  }
  return output;
}

export async function reverseGeocode(client, input = {}) {
  const rawLocation = input?.location !== undefined ? input.location : input;
  const point = coordinate(rawLocation);
  const { result } = await client.reverse(latLng(point));
  if (!result?.address) throw new MapsError(`${client.name}未找到该坐标的地址。`);
  const landmarks = (result.pois ?? []).slice(0, 5).map(poi => ({
    name: poi.title, address: poi.address, location: poi.location && coordinate(poi.location),
    distanceMeters: poi._distance,
  }));
  return { address: result.address, location: point, landmarks, mapUrl: marker(client, point, result.address, result.address) };
}

async function checkLandmarkCity(client, address, result) {
  if (Number.isFinite(result.reliability) && result.reliability < 7) {
    throw new MapsError(`“${address}”的匹配可信度较低，请先确认城市，再用城市和地名查询。`);
  }
  const city = result.address_components?.city?.replace(/市$/, '');
  // 10、11 分别为楼宇小区与 POI。一个坐标的高可信度不能排除异地同名。
  if (![10, 11].includes(result.level) || (city && address.includes(city))) return;
  const search = await client.search({ keyword: address, region: '全国', pageSize: 20, page: 1 });
  const cities = new Map();
  const addCity = name => {
    if (name) cities.set(name.replace(/市$/, ''), name);
  };
  addCity(result.address_components?.city);
  for (const group of search.cluster ?? []) {
    if (group.count > 0) addCity(group.title);
  }
  for (const poi of search.data ?? []) {
    if (poi.title === address) addCity(poi.ad_info?.city);
  }
  if (cities.size > 1) {
    throw new MapsError(`“${address}”在多个城市有匹配（如${[...cities.values()].slice(0, 5).join('、')}），请先确认城市再查。`);
  }
}

export async function geocode(client, { address, city }) {
  address = requiredText(address, '地址或地名');
  if (city !== undefined) city = requiredText(city, '城市');
  const { result } = await client.geocode(address, city);
  if (!result?.location) throw new MapsError(`${client.name}未找到该地址的坐标，请补充城市或街道。`);
  if (!city && client.source === 'tencent') await checkLandmarkCity(client, address, result);
  const location = coordinate(result.location);
  const label = client.redact(result.title || address);
  const { province, city: matchedCity, district, street, street_number: streetNumber } = result.address_components ?? {};
  const streetAddress = streetNumber?.startsWith(street) ? streetNumber : [street, streetNumber].join('');
  const region = [province === matchedCity ? '' : province, matchedCity, district].join('');
  const fullAddress = result.address || (streetAddress ? region + streetAddress : address);
  const quality = client.source === 'baidu'
    ? { precise: result.precise, confidence: result.confidence, level: result.level } : {};
  return { address: label, location, ...quality, mapUrl: marker(client, location, label, fullAddress) };
}
