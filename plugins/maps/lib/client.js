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
};

export class MapsError extends Error {}

export function signatureSource(path, params, sk) {
  const query = Object.keys(params).sort().map(name => `${name}=${params[name]}`).join('&');
  return `${path}?${query}${sk}`;
}

export function sign(path, params, sk) {
  return createHash('md5').update(signatureSource(path, params, sk), 'utf8').digest('hex');
}

async function fetchResponse(url) {
  const deadline = AbortSignal.timeout(timeoutMs);
  try {
    return await new Promise((resolve, reject) => {
      const req = https.get(url, { agent, signal: deadline, headers: { 'x-legacy-url-decode': 'no' } }, async res => {
        try {
          const chunks = [];
          for await (const chunk of res) chunks.push(chunk);
          resolve({ httpStatus: res.statusCode, text: Buffer.concat(chunks).toString('utf8') });
        } catch (error) { reject(error); }
      });
      req.on('error', reject);
    });
  } catch {
    throw new MapsError(deadline.aborted ? '腾讯地图请求超时（8 秒），请稍后重试。' : '连接腾讯地图失败，请检查网络后重试。');
  }
}

function responseBody({ httpStatus, text }, redact) {
  let body;
  try { body = JSON.parse(text); } catch { body = null; }
  const status = body?.status;
  const code = typeof status === 'string' && /^\d+$/.test(status) ? Number(status) : status;
  if (Number.isInteger(code) && code !== 0) {
    const message = typeof body.message === 'string' && body.message ? redact(body.message) : '服务未提供错误说明';
    const classification = statusErrors[code];
    const error = new MapsError(`腾讯地图返回错误（${code}）：${classification?.hint ?? ''}${message}`);
    error.status = code;
    error.category = classification?.category;
    throw error;
  }
  if (httpStatus !== 200) throw new MapsError(`腾讯地图请求失败（HTTP ${httpStatus}）。`);
  if (code !== 0) throw new MapsError('腾讯地图返回的数据格式异常。');
  return body;
}

export function createMapsClient() {
  const key = process.env.TENCENT_LBS_KEY?.trim();
  const sk = process.env.TENCENT_LBS_SK?.trim();
  const secrets = new Set();
  for (const secret of [key, sk].filter(Boolean)) {
    secrets.add(secret);
    secrets.add(encodeURIComponent(secret));
    secrets.add(new URLSearchParams({ v: secret }).toString().slice(2));
  }
  const patterns = [...secrets].sort((a, b) => b.length - a.length);
  function redact(text) {
    for (const pattern of patterns) text = text.replaceAll(pattern, '***');
    return text;
  }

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

  async function request(path, params) {
    if (!key || !sk) throw new MapsError('腾讯地图缺少密钥，请配置 TENCENT_LBS_KEY 和 TENCENT_LBS_SK 后重新加载插件。');
    const url = new URL(origin);
    url.pathname = path;
    url.search = new URLSearchParams(params).toString();
    url.searchParams.sort();
    const id = url.pathname + url.search;
    const now = Date.now();
    for (const [entry, value] of cache) {
      if (value.expires <= now) cache.delete(entry);
    }
    if (cache.has(id)) return cache.get(id).body;
    if (pending.has(id)) return pending.get(id);
    const signedParams = { ...params, key };
    url.search = new URLSearchParams({ ...signedParams, sig: sign(path, signedParams, sk) }).toString();
    const result = takeSlot().then(() => fetchResponse(url)).then(response => {
      const body = responseBody(response, redact);
      cache.set(id, { body, expires: Date.now() + ttlMs });
      return body;
    }).finally(() => pending.delete(id));
    pending.set(id, result);
    return result;
  }
  return { request, redact };
}
