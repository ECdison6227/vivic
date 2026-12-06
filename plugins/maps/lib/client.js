import { createHash } from 'node:crypto';
import https from 'node:https';
import { setTimeout as delay } from 'node:timers/promises';

const origin = 'https://apis.map.qq.com';
const timeoutMs = 8_000;
const ttlMs = 60_000;
const agent = new https.Agent({ keepAlive: true });
const statusErrors = {
  121: { category: 'daily_quota_exhausted', hint: 'Key 日配额用尽，请在日配额恢复后重试。' },
  120: { category: 'rate_limited', hint: '请求频率超限，请稍后重试。' },
  110: { category: 'source_unauthorized', hint: '请求来源未授权，请核对 Key 的来源授权设置。' },
  111: { category: 'signature_invalid', hint: '签名失败，请核对 Key 与 SK 是否配套。' },
  112: { category: 'ip_unauthorized', hint: '出口 IP 未授权，请核对 Key 的 IP 白名单。' },
  113: { category: 'feature_unauthorized', hint: '该功能未授权，请在腾讯位置服务控制台核对该 Key 的功能授权。' },
  190: { category: 'invalid_key', hint: 'Key 无效，请核对网关环境变量 TENCENT_LBS_KEY 与控制台中的 Key 是否一致。' },
  199: { category: 'webservice_not_enabled', hint: '该 Key 尚未开通 WebService API，请在腾讯位置服务控制台为该 Key 开通 WebService API。' },
  311: { category: 'invalid_key', hint: 'Key 格式错误，请核对网关环境变量 TENCENT_LBS_KEY。' },
};

export class MapsError extends Error {
  constructor(message, category, status) {
    super(message);
    this.category = category;
    this.status = status;
  }
}

export function shouldFallback(error) {
  return error instanceof MapsError && (Object.hasOwn(statusErrors, error.status)
    || ['network_error', 'timeout', 'server_error'].includes(error.category));
}

export function signatureSource(path, params, sk) {
  const query = Object.keys(params).sort().map(name => `${name}=${params[name]}`).join('&');
  return `${path}?${query}${sk}`;
}

export function sign(path, params, sk) {
  return createHash('md5').update(signatureSource(path, params, sk), 'utf8').digest('hex');
}

function httpsFetch(url, options) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { ...options, agent }, res => resolve({
      status: res.statusCode,
      async text() {
        const chunks = [];
        for await (const chunk of res) chunks.push(chunk);
        return Buffer.concat(chunks).toString('utf8');
      },
    }));
    req.on('error', reject);
  });
}

async function fetchBody(fetchImpl, { url, name, headers, signature, statusError }) {
  const signal = AbortSignal.timeout(timeoutMs);
  let httpStatus, text;
  try {
    const response = await fetchImpl(url, { signal, headers });
    httpStatus = response.status;
    text = await response.text();
  } catch (error) {
    if (signal.aborted || error?.name === 'TimeoutError') throw new MapsError(`${name}请求超时（8 秒），请稍后重试。`, 'timeout');
    throw new MapsError(`连接${name}失败，请检查网络后重试。`, 'network_error');
  }
  if (httpStatus >= 500 && httpStatus < 600) throw new MapsError(`${name}请求失败（HTTP ${httpStatus}）。`, 'server_error');
  let body;
  try {
    // 上游有时回显请求。缓存前清理本次签名，包括嵌入字段或错误说明中的签名。
    body = JSON.parse(text, (_key, value) => typeof value === 'string'
      ? value.replaceAll(url.href, '***').replaceAll(signature, '***') : value);
  } catch { body = null; }
  const status = body?.status;
  const code = typeof status === 'string' && /^\d+$/.test(status) ? Number(status) : status;
  if (Number.isInteger(code) && code !== 0) throw statusError(code, body);
  if (httpStatus !== 200) throw new MapsError(`${name}请求失败（HTTP ${httpStatus}）。`);
  if (code !== 0) throw new MapsError(`${name}返回的数据格式异常。`);
  return body;
}

// URLSearchParams 和 Python quote_plus 对星号、波浪号的保留规则不同。
export function quotePlus(value, safe = '') {
  const encoded = new URLSearchParams({ v: value }).toString().slice(2).replaceAll('*', '%2A').replaceAll('%7E', '~');
  if (!safe) return encoded;
  return encoded.replace(/%([0-9A-F]{2})/g, (escape, hex) => {
    const char = String.fromCharCode(parseInt(hex, 16));
    return safe.includes(char) ? char : escape;
  });
}

// 百度 quote 的 safe 字符中，&、#、+ 在查询参数里另有含义，单引号会被 HTTPS URL 再编码。
export function quoteBaiduValue(value) {
  const signatureSafe = "/:=?!$,;@()*[]";
  return quotePlus(value, signatureSafe).replaceAll('+', '%20');
}

function createRedactor() {
  const secrets = new Set();
  for (const name of ['TENCENT_LBS_KEY', 'TENCENT_LBS_SK', 'BAIDU_MAP_AK', 'BAIDU_MAP_SK']) {
    const secret = process.env[name]?.trim();
    if (!secret) continue;
    secrets.add(secret);
    secrets.add(encodeURIComponent(secret));
    secrets.add(new URLSearchParams({ v: secret }).toString().slice(2));
    secrets.add(quotePlus(secret));
    secrets.add(quoteBaiduValue(secret));
  }
  const patterns = [...secrets].sort((a, b) => b.length - a.length);
  return text => {
    for (const pattern of patterns) text = text.replaceAll(pattern, '***');
    return text;
  };
}

export function createTransport(fetchImpl = httpsFetch) {
  const cache = new Map();
  const pending = new Map();
  const starts = [];
  async function takeSlot() {
    for (;;) {
      const now = Date.now();
      while (starts.length && starts[0] <= now - 1000) starts.shift();
      if (starts.length < 4) {
        starts.push(now);
        return;
      }
      await delay(starts[0] + 1000 - now);
    }
  }

  async function request(provider, path, params, prepareRequest) {
    const id = JSON.stringify([provider, path, Object.keys(params).sort().map(key => [key, params[key]])]);
    const now = Date.now();
    for (const [entry, value] of cache) {
      if (value.expires <= now) cache.delete(entry);
    }
    if (cache.has(id)) return cache.get(id).body;
    if (pending.has(id)) return pending.get(id);
    const result = takeSlot().then(() => fetchBody(fetchImpl, prepareRequest())).then(body => {
      cache.set(id, { body, expires: Date.now() + ttlMs });
      return body;
    }).finally(() => pending.delete(id));
    pending.set(id, result);
    return result;
  }
  return { request, redact: createRedactor() };
}

export function createMapsClient(transport = createTransport()) {
  const key = process.env.TENCENT_LBS_KEY?.trim();
  const sk = process.env.TENCENT_LBS_SK?.trim();
  const name = '腾讯地图';
  function statusError(code, body) {
    const message = typeof body.message === 'string' && body.message ? transport.redact(body.message) : '服务未提供错误说明';
    const classification = statusErrors[code];
    const category = code >= 500 && code < 600 ? 'server_error' : classification?.category;
    return new MapsError(`腾讯地图返回错误（${code}）：${classification?.hint ?? ''}${message}`, category, code);
  }
  async function request(path, params) {
    if (!key || !sk) throw new MapsError('地图缺少密钥，请配置 TENCENT_LBS_KEY 和 TENCENT_LBS_SK，或 BAIDU_MAP_AK 和 BAIDU_MAP_SK 后重新加载插件。');
    return transport.request('tencent', path, params, () => {
      const signedParams = { ...params, key };
      const signature = sign(path, signedParams, sk);
      const url = new URL(origin);
      url.pathname = path;
      url.search = new URLSearchParams({ ...signedParams, sig: signature }).toString();
      return { url, name, headers: { 'x-legacy-url-decode': 'no' }, signature, statusError };
    });
  }
  return {
    source: 'tencent', name, configured: Boolean(key && sk), request, redact: transport.redact,
    search({ keyword, region, center, radius, pageSize, page }) {
      const boundary = center ? `nearby(${center},${radius},0)` : `region(${region},0)`;
      return request('/ws/place/v1/search', { keyword, boundary, page_size: pageSize, page_index: page });
    },
    reverse(location) { return request('/ws/geocoder/v1/', { location, get_poi: 1 }); },
    geocode(address, city) { return request('/ws/geocoder/v1/', { address, ...(city ? { region: city } : { policy: 1 }) }); },
    route(mode, from, to) { return request(`/ws/direction/v1/${mode}/`, { from, to }); },
  };
}
