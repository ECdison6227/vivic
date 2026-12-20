// The voice and replies plugins ship independently. Keep their structured panel rules in sync.
const panelTypes = new Set(['text', 'sentence', 'stats', 'countdown', 'progress', 'stages', 'list', 'table', 'links']);

export function parseLinkUrl(url, allowRelative) {
    try {
        if (/^https?:\/\//i.test(url)) return new URL(url);
        if (allowRelative && url.startsWith('/')) return new URL(url, 'https://example.invalid');
        if (allowRelative && /^(?:api\.|localhost(?:[/:?#]|$)|(?:\d+\.){3}\d+\b|\[[\da-f:]+\]|[\w.-]+\.(?:local|lan|home\.arpa)\b|[\w-]+:\d+\b)/i.test(url))
            return new URL('https://' + url);
    } catch { /* Invalid link row. */ }
}

function localHost(hostname) {
    const host = hostname.toLowerCase().replace(/\.$/, '');
    if (host.startsWith('[')) {
        const ip = host.slice(1, -1);
        const mapped = /^::ffff:([\da-f]+):([\da-f]+)$/.exec(ip);
        if (mapped) {
            const word = parseInt(mapped[1], 16);
            return localHost(`${word >> 8}.${word & 255}.0.0`);
        }
        return ip === '::' || ip === '::1' || /^(?:f[cd][\da-f]{2}|fe[89ab][\da-f]):/.test(ip);
    }
    if (!host.includes('.') || /\.(?:localhost|local|lan|home\.arpa)$/.test(host)) return true;
    if (!/^\d+\.\d+\.\d+\.\d+$/.test(host)) return false;
    const [a, b] = host.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) ||
        (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

const gatewayRoute = /^\/(?:tools\/invoke|sessions\/[^/]+\/(?:kill|history)|oauth\/(?:provider|mcp)\/callback|__openclaw__|hooks|mcp|healthz?|readyz?|startupz?|api\/(?:nodes\/watch|chat\/media|artifacts\/download)|\.well-known\/oauth-(?:authorization-server|protected-resource))(?:\/|$)/i;

export function isApiUrl(url) {
    if (!url) return false;
    const path = url.pathname;
    if (localHost(url.hostname) || gatewayRoute.test(path) || /^\/j(?:\/|$)/.test(path) ||
        /\/j\/[\w-]{22}$/.test(path)) return true;
    // Documentation and interactive authorization can live on a versioned API host.
    if (/^\/(?:v\d+\/)?(?:docs?|documentation|guides?|reference)(?:\/|$)/i.test(path) ||
        /\/(?:auth|authorize|authorise|consent|login)\/?$/i.test(path) ||
        /^\/(?:v\d+\/)?(?:auth|oauth2?)(?:\/v\d+)?\/?$/i.test(path)) return false;
    return /^api\./i.test(url.hostname) || /\/api(?:\/|$)/i.test(path) ||
        /^\/(?:v\d+|(?:data|weather)\/v\d+)\/[^/]/i.test(path);
}

export const bareRowUrls = /(?:https?:\/\/|(?<![^\s|`\[｜(（，「：、])\/|\bapi\.|(?<![\w.-])(?=(?:localhost\b|(?:\d+\.){3}\d+\b|\[[\da-f:]+\]|[\w.-]+\.(?:local|lan|home\.arpa)\b|[\w-]+:\d+\b)))(?:(?!https?:\/\/)[^\s<>"`|｜（），。！？；、])+/gi;
export const endpoint = address => isApiUrl(parseLinkUrl(address, true));
export function bareEndpoint(address) {
    // An unmatched closing bracket terminates a parenthesized URL in prose.
    // These bounds are for classification only. Removal always uses the enclosing field or line.
    let depth = 0;
    for (const match of address.matchAll(/[()]/g)) {
        depth += match[0] === '(' ? 1 : -1;
        if (depth < 0) return endpoint(address.slice(0, match.index)) ||
            (!/^\)+$/.test(address.slice(match.index)) && endpoint(address));
    }
    return endpoint(address);
}

function publicPanelUrl(value) {
    if (typeof value !== 'string' || /[\s\\<>|`]/u.test(value)) return false;
    const url = parseLinkUrl(value, false);
    if (!url || isApiUrl(url)) return false;
    // Inspect embedded destinations too (for example, a redirect query or Markdown link).
    return value.split('](').every(part => ![...part.matchAll(bareRowUrls)].some(([address]) => bareEndpoint(address)));
}

function filterPanelUrls(block) {
    if (block?.type === 'links') {
        if (!Array.isArray(block.items)) return;
        const items = block.items.filter(item => typeof item?.title === 'string' && publicPanelUrl(item.url));
        if (items.length) return { ...block, items };
        return;
    }
    if (block?.type === 'list' && Array.isArray(block.items)) {
        const items = block.items.map(item => {
            if (item?.url === undefined || publicPanelUrl(item.url)) return item;
            const { url, ...display } = item;
            return display;
        });
        return { ...block, items };
    }
    return block;
}

const strings = values => Array.isArray(values) && values.every(value => typeof value === 'string');
const all = (items, valid) => Array.isArray(items) && items.length > 0 && items.every(valid);
const labelled = item => typeof item?.label === 'string';

function validBlock(block) {
    switch (block.type) {
        case 'text': return typeof block.text === 'string';
        case 'sentence': return all(block.runs, run => typeof run?.text === 'string');
        case 'stats': return all(block.items, item => labelled(item) && (typeof item.value === 'string' || Number.isFinite(item.value)));
        case 'countdown': return all(block.items, item => labelled(item) && typeof item.date === 'string');
        case 'progress': return all(block.items, item => labelled(item) && Number.isFinite(item.value) && item.value >= 0 && item.value <= 100);
        case 'stages': return all(block.items, item => labelled(item) && ['done', 'current', 'todo', 'blocked'].includes(item.state));
        case 'list': return Array.isArray(block.items) && block.items.every(item => typeof item?.title === 'string');
        case 'table': return strings(block.columns) && block.columns.length > 0 && all(block.rows, row => strings(row?.cells ?? row));
        case 'links': return true; // filterPanelUrls kept only valid rows.
    }
}

export function readPanelBlocks(raw) {
    const display = raw.map(filterPanelUrls).filter(Boolean);
    const supported = raw.length <= 4 && raw.every(block => panelTypes.has(block?.type));
    return { display, blocks: supported ? display.filter(validBlock) : [] };
}
