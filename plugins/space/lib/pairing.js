import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto';
import { writeQueue } from './storage.js';

export class HttpError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}
const minute = 60_000;
const webLifetime = 30 * 86400;
const proof = /^[A-Za-z0-9_-]{43}$/;
const hash = token => createHash('sha256').update(token).digest('hex');
const loopback = host => host === '[::1]' || host === '::1' || /^(?:::ffff:)?127(?:\.\d{1,3}){3}$/.test(host);
const object = input => input && typeof input === 'object' && !Array.isArray(input);
const validName = name => name === undefined || (typeof name === 'string' && name.length <= 40);

function webTransport(req) {
    const peer = req.socket.remoteAddress ?? '';
    if (req.socket.encrypted || (loopback(peer) && req.headers['x-forwarded-proto'] === 'https')) return 'https';
    if (loopback(peer) && !['forwarded', 'x-forwarded-proto', 'x-forwarded-for', 'cf-connecting-ip', 'tailscale-funnel-request'].some(h => h in req.headers)) {
        const host = req.headers.host?.replace(/:\d+$/, '').toLowerCase();
        if (host === 'localhost' || loopback(host)) return 'http';
    }
    throw new HttpError(403, '网页登录需要 HTTPS');
}

function browserName(agent = '') {
    if (/Edg(?:A|iOS)?\//i.test(agent)) return 'Edge';
    if (/OPR\/|Opera/i.test(agent)) return 'Opera';
    if (/Firefox\/|FxiOS\//i.test(agent)) return 'Firefox';
    if (/Chrome\/|CriOS\//i.test(agent)) return 'Chrome';
    if (/Safari\//i.test(agent)) return 'Safari';
    return '网页';
}

function setWebCookie(res, token, transport) {
    res.setHeader('Set-Cookie', 'vivic_web=' + token + '; Path=/api/display/web-session; Max-Age=' + webLifetime +
        '; HttpOnly; SameSite=Strict' + (transport === 'https' ? '; Secure' : ''));
}

function prune(map) {
    for (const [key, value] of map)
        if (value.expiresAt <= Date.now()) map.delete(key);
}

export async function openPairing(store, onReplaced) {
    const devices = new Map();
    let web;
    for (const { value } of await store.entries()) {
        devices.set(value.hash, value);
        if (value.kind === 'web') web = value;
    }
    const pairs = new Map(), invites = new Map(), tickets = new Map();
    const rates = { start: new Map(), poll: new Map(), redeem: new Map() };
    const queue = writeQueue();

    function authenticate(token) {
        if (!token) return;
        const device = devices.get(hash(token));
        if (device && (!device.expiresAt || device.expiresAt > Date.now())) return device;
    }

    async function issue(kind, display, mode = 'board') {
        const token = randomBytes(32).toString('hex');
        const device = { ...display, kind, hash: hash(token), ...(kind === 'web' && { expiresAt: Date.now() + webLifetime * 1000 }) };
        // A fixed web key atomically replaces the previous browser even after a restart.
        await store.register(kind === 'web' ? 'web' : display.id, device);
        if (kind === 'web') {
            if (web) {
                devices.delete(web.hash);
                onReplaced(web.id);
            }
            web = device;
        }
        devices.set(device.hash, { ...device, mode });
        return { status: 'approved', display, token, kind };
    }

    return {
        authenticate,
        limit(action, req) {
            const map = rates[action], ip = req.socket.remoteAddress;
            const cutoff = Date.now() - minute;
            for (const [key, times] of map) if (times.at(-1) <= cutoff) map.delete(key);
            const times = (map.get(ip) ?? []).filter(t => t > cutoff);
            if (times.length >= (action === 'poll' ? 60 : 10)) throw new HttpError(429, '请一分钟后再试');
            map.set(ip, [...times, Date.now()]);
        },
        start(body, req) {
            const kind = body?.kind === undefined ? 'display' : body.kind;
            if (!object(body) || !['display', 'web'].includes(kind)) throw new HttpError(400, '设备类型无效');
            if (kind === 'web') webTransport(req);
            prune(pairs);
            const used = new Set([...pairs.values()].map(p => p.code));
            const digits = kind === 'web' ? 8 : 6;
            let code;
            do { code = String(randomInt(10 ** digits)).padStart(digits, '0'); } while (used.has(code));
            const pollToken = randomBytes(32).toString('hex'), expiresAt = Date.now() + 10 * minute;
            pairs.set(pollToken, { code, kind, expiresAt });
            return { code, pollToken, expiresAt, kind };
        },
        approve({ code, name, kind = 'display' }) {
            prune(pairs);
            const pair = [...pairs.values()].find(p => p.code === code && p.kind === kind && !p.approved);
            if (!pair) throw new HttpError(400, '配对码不对或已过期');
            if (!validName(name)) throw new HttpError(400, '设备名需为 40 字以内的文字');
            pair.approved = kind === 'web' ? { name: '网页' } : { id: randomUUID(), name: name?.trim() || '电视' };
            return { display: { ...pair.approved, ...(kind === 'display' && { created_at: Date.now() }) } };
        },
        poll(body, req, res) {
            return queue.run(async () => {
                prune(pairs);
                const pair = pairs.get(body?.pollToken);
                if (!pair || pair.kind !== (body.kind ?? 'display')) return { status: 'expired' };
                const transport = pair.kind === 'web' && webTransport(req);
                if (!pair.approved) return { status: 'pending' };
                const display = transport ? { id: randomUUID(), name: browserName(req.headers['user-agent']) } : pair.approved;
                const grant = await issue(pair.kind, display);
                pairs.delete(body.pollToken);
                if (transport) setWebCookie(res, grant.token, transport);
                return grant;
            });
        },
        invite({ kind = 'display', name, mode = 'board', browserChallenge }) {
            if (!['display', 'web'].includes(kind) || !validName(name) || !['board', 'card'].includes(mode) ||
                (browserChallenge !== undefined && !proof.test(browserChallenge)))
                throw new HttpError(400, '邀请参数无效');
            prune(invites);
            if (invites.size >= 5) throw new HttpError(429, '待兑换的设备邀请已满，请稍后再试');
            const invite = randomBytes(32).toString('base64url'), expiresAt = Date.now() + 10 * minute;
            invites.set(invite, { kind, name, mode, browserChallenge, expiresAt });
            return { invite, expiresAt, kind, browserChallenge };
        },
        redeem(body, webRoute, req, res) {
            return queue.run(async () => {
                const kind = body?.kind === undefined ? 'display' : body.kind;
                if (!object(body) || !['display', 'web'].includes(kind) || typeof body.invite !== 'string' ||
                    !proof.test(body.invite) || !validName(body.name) ||
                    (body.browserVerifier !== undefined && (typeof body.browserVerifier !== 'string' || !proof.test(body.browserVerifier))))
                    throw new HttpError(400, '邀请无效');
                prune(invites);
                const invite = invites.get(body.invite);
                if (!invite || invite.kind !== kind) throw new HttpError(404, '邀请已过期');
                if (webRoute !== (kind === 'web')) throw new HttpError(403, '邀请类型与入口不匹配');
                const transport = webRoute && webTransport(req);
                if (webRoute) {
                    const headers = req.headers, origin = new URL(transport + '://' + headers.host).origin;
                    if (headers['x-vivic-web'] !== '1' || (headers.origin && headers.origin !== origin) ||
                        (headers['sec-fetch-site'] && headers['sec-fetch-site'] !== 'same-origin'))
                        throw new HttpError(403, '仅限同源网页');
                    if (invite.browserChallenge && (!body.browserVerifier ||
                        createHash('sha256').update(body.browserVerifier).digest('base64url') !== invite.browserChallenge))
                        throw new HttpError(403, '请在发起配对的浏览器中确认');
                    const previous = /(?:^|;\s*)vivic_web=([^;]+)/.exec(headers.cookie ?? '')?.[1];
                    if (authenticate(previous)?.kind === 'web' && headers.authorization !== 'Bearer ' + previous)
                        throw new HttpError(409, '请先确认切换登录');
                }
                const name = webRoute ? browserName(req.headers['user-agent']) : body.name?.trim() || invite.name?.trim() || '电视';
                const grant = await issue(kind, { id: randomUUID(), name }, invite.mode);
                invites.delete(body.invite);
                if (webRoute) setWebCookie(res, grant.token, transport);
                return grant;
            });
        },
        ticket(device) {
            prune(tickets);
            for (const [key, entry] of tickets) if (entry.device.id === device.id) tickets.delete(key);
            const ticket = randomBytes(32).toString('base64url');
            tickets.set(ticket, { device, expiresAt: Date.now() + 30_000 });
            return { ticket };
        },
        takeTicket(ticket) {
            const entry = tickets.get(ticket);
            tickets.delete(ticket);
            if (!entry || entry.expiresAt <= Date.now() || !devices.has(entry.device.hash) ||
                (entry.device.expiresAt && entry.device.expiresAt <= Date.now())) throw new HttpError(401, '连接已过期');
            return entry.device;
        },
        drain: queue.drain,
    };
}
