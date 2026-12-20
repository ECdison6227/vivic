import { lookup as dnsLookup } from 'node:dns/promises';
import { createRequire } from 'node:module';
import { isIP } from 'node:net';
import { createPinnedDispatcher, isBlockedHostnameOrIp, resolvePinnedHostnameWithPolicy } from 'openclaw/plugin-sdk/ssrf-runtime';
import { HomeError, invalid, unavailable } from './protocol.js';

let hostParser;
function loadParser() {
  if (hostParser === undefined) {
    try {
      const { Parser } = createRequire(import.meta.resolve('openclaw/plugin-sdk/plugin-entry'))('htmlparser2');
      hostParser = typeof Parser === 'function' ? Parser : null;
    } catch { hostParser = null; }
  }
  return hostParser;
}
const maxBytes = 512 * 1024;
const ttl = 15 * 60_000;
const redirects = new Set([301, 302, 303, 307, 308]);
const unsafeChars = /[\p{Cc}\p{Cf}]/u;
const privateSuffix = /(?:^|\.)(?:localhost|local|localdomain|internal|lan|intranet|home|corp|private|home\.arpa|metadata|metadata\.google\.internal)$/i;

function publicAddress(address) {
  const family = isIP(address);
  // In addition to the host's special-use ranges, exclude Azure's platform address,
  // transition mechanisms and IPv6 outside global unicast (including IPv4 aliases).
  return family && address !== '168.63.129.16' && !isBlockedHostnameOrIp(address) &&
    (family === 4 || (/^[23][0-9a-f]{3}:/i.test(address) && !/^2002:/i.test(address)));
}

export function publicUrl(raw, httpsOnly = false) {
  if (typeof raw !== 'string' || raw.length > 4096 || unsafeChars.test(raw) ||
      /[\\<>]/.test(raw) || !/^https?:\/\/[^/]/i.test(raw)) invalid();
  const url = URL.parse(raw);
  if (!url || (httpsOnly && url.protocol !== 'https:') || url.username || url.password) invalid();
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (isIP(host) ? !publicAddress(host) : !host.includes('.') || privateSuffix.test(host) ||
      isBlockedHostnameOrIp(host) || !/^[a-z0-9.-]+$/.test(host) || host.includes('..')) invalid();
  url.hash = '';
  return url;
}

export async function resolvePublicUrl(url, lookup = dnsLookup, signal = AbortSignal.timeout(5000)) {
  try {
    return await resolvePinnedHostnameWithPolicy(url.hostname, {
      signal,
      lookupFn: async host => {
        const records = await lookup(host, { all: true });
        if (!Array.isArray(records) || !records.length || records.some(row => !publicAddress(row?.address))) invalid();
        return records;
      },
    });
  } catch {
    invalid();
  }
}

function clean(text, limit) {
  // Both parsers decode entities first. Remove escaped markup too.
  if (/<\s*(?:script|style|svg|iframe)\b/i.test(text)) return '';
  return (text ?? '').replace(/<[^<>]*>/g, ' ').replace(/[<>\p{Cc}\p{Cf}\s]+/gu, ' ')
    .trim().slice(0, limit).toWellFormed();
}

const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
function decodeEntities(text) {
  return text.replace(/&(amp|lt|gt|quot|apos|nbsp|#\d{1,7}|#x[\da-f]{1,6});/gi, (_, name) => {
    if (name[0] !== '#') return entities[name.toLowerCase()];
    const n = Number(name.slice(1).replace(/^x/i, '0x'));
    return n <= 0x10ffff ? String.fromCodePoint(n) : '';
  });
}

// Only the small subset needed for previews. Limit individual tags and avoid
// searching for a closing tag repeatedly on incomplete, untrusted documents.
function parseBasic(html, handlers) {
  const tags = /<!--|<(\/?)([a-z][\w:-]{0,63})(?=[\s/>])((?:"[^"]*"|'[^']*'|[^<>"'])*)>/gi;
  let last = 0, match;
  while ((match = tags.exec(html))) {
    handlers.ontext(decodeEntities(html.slice(last, match.index)));
    if (match[0] === '<!--') {
      const end = html.indexOf('-->', tags.lastIndex);
      if (end < 0) return;
      last = tags.lastIndex = end + 3;
      continue;
    }
    last = tags.lastIndex;
    const name = match[2].toLowerCase();
    if (match[1]) {
      handlers.onclosetag(name);
      continue;
    }
    const attrs = Object.create(null);
    if (name === 'meta') {
      for (const attr of match[3].slice(0, 8192).matchAll(/(?:^|\s)([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g))
        attrs[attr[1].toLowerCase()] ??= decodeEntities(attr[2] ?? attr[3] ?? attr[4]);
    }
    handlers.onopentag(name, attrs);
  }
  handlers.ontext(decodeEntities(html.slice(last)));
}

function metadata(html) {
  const meta = new Map();
  const keys = new Set(['og:title', 'og:description', 'og:site_name', 'og:image', 'og:image:secure_url',
    'description', 'twitter:title', 'twitter:description', 'twitter:image']);
  let title = '', inTitle = false, skip = 0;
  const ignored = new Set(['script', 'style', 'template', 'noscript', 'svg', 'iframe']);
  const handlers = {
    onopentag(name, attr) {
      if (ignored.has(name)) skip++;
      if (skip) return;
      if (name === 'title') inTitle = !title;
      if (name !== 'meta') return;
      const key = (attr.property || attr.name || '').trim().toLowerCase();
      if (keys.has(key) && !meta.has(key) && attr.content?.trim()) meta.set(key, attr.content.trim());
    },
    ontext(text) {
      if (!skip && inTitle && title.length < 2048) title += text;
    },
    onclosetag(name) {
      if (ignored.has(name) && skip) skip--;
      if (name === 'title') inTitle = false;
    },
  };
  const Parser = loadParser();
  if (Parser) new Parser(handlers).end(html);
  else parseBasic(html, handlers);
  return {
    title: clean(meta.get('og:title') || meta.get('twitter:title') || title, 200),
    description: clean(meta.get('og:description') || meta.get('description') || meta.get('twitter:description'), 500),
    siteName: clean(meta.get('og:site_name'), 100),
    image: meta.get('og:image:secure_url') || meta.get('og:image') || meta.get('twitter:image'),
  };
}

function decodeHtml(bytes, contentType) {
  const charset = /\bcharset\s*=\s*["']?\s*([\w.-]+)/i;
  const header = contentType?.match(charset)?.[1];
  const head = bytes.subarray(0, 8192).toString('latin1');
  const meta = head.match(/<meta\b[^<>]*\bcharset\s*=\s*["']?\s*([\w.-]+)/i)?.[1];
  for (const encoding of [header, meta]) {
    if (!encoding) continue;
    try { return new TextDecoder(encoding).decode(bytes); }
    catch { /* Ignore unsupported declarations and try the next source. */ }
  }
  return new TextDecoder().decode(bytes);
}

async function readHtml(response, signal) {
  const contentType = response.headers.get('content-type');
  const mime = contentType?.split(';')[0].trim().toLowerCase();
  if (!response.ok || !['text/html', 'application/xhtml+xml'].includes(mime) ||
      Number(response.headers.get('content-length')) > maxBytes || !response.body) invalid();
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) invalid();
      chunks.push(value);
    }
    return decodeHtml(Buffer.concat(chunks, size), contentType);
  } finally {
    reader.releaseLock();
  }
}

async function load(url, fetch, lookup, signal) {
  let current = url;
  for (let hops = 0; ; hops++) {
    const pinned = await resolvePublicUrl(current, lookup, signal);
    // The connection must use exactly the set we checked, including after redirects.
    const dispatcher = createPinnedDispatcher(pinned);
    let response, html;
    try {
      response = await fetch(current.href, { redirect: 'manual', credentials: 'omit', dispatcher, signal,
        headers: { Accept: 'text/html, application/xhtml+xml',
          'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' } });
      signal.throwIfAborted();
      if (redirects.has(response.status)) {
        const location = response.headers.get('location');
        if (hops >= 3 || !location) invalid();
        const target = URL.parse(location, current);
        current = publicUrl(target?.href);
        continue;
      }
      html = await readHtml(response, signal);
    } finally {
      response?.body?.cancel().catch(() => {});
      dispatcher.destroy().catch(() => {});
    }
    const { image, ...details } = metadata(html);
    let imageUrl = null;
    if (image && image.length <= 4096) {
      try {
        const candidate = publicUrl(new URL(image, current).href, true);
        if (!/\.svgz?(?:$|\/)/i.test(decodeURIComponent(candidate.pathname))) {
          await resolvePublicUrl(candidate, lookup, signal);
          imageUrl = candidate.href;
        }
      } catch { /* Unsafe or malformed preview images do not invalidate the page. */ }
    }
    signal.throwIfAborted();
    return { url: url.href, finalUrl: current.href, host: current.hostname, ...details, imageUrl };
  }
}

export class LinkUnfurler {
  cache = new Map();

  constructor({ fetch = globalThis.fetch, lookup = dnsLookup, now = Date.now } = {}) {
    this.fetch = fetch;
    this.lookup = lookup;
    this.now = now;
  }

  async unfurl(raw) {
    const url = publicUrl(raw);
    const cached = this.cache.get(url.href);
    this.cache.delete(url.href);
    if (cached && cached.expiresAt > this.now()) {
      this.cache.set(url.href, cached);
      return { ...cached.value };
    }
    const controller = new AbortController();
    let timer;
    try {
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(controller.signal.reason);
        }, 5000);
      });
      const value = await Promise.race([load(url, this.fetch, this.lookup, controller.signal), timeout]);
      this.cache.set(url.href, { value, expiresAt: this.now() + ttl });
      if (this.cache.size > 128) this.cache.delete(this.cache.keys().next().value);
      return { ...value };
    } catch (err) {
      if (!controller.signal.aborted && err instanceof HomeError) throw err;
      unavailable();
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }
}
