import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { spacePath, staticPage } from './display.js';
import { isTimestamp } from './timestamps.js';
import { SpaceError } from './errors.js';
import { openEvalCards } from './eval-cards.js';
import { openCards } from './cards.js';
import { openPairing } from './pairing.js';
import { eventStream } from './streams.js';
import { createPanelRefresh, panelReceipt } from './refresh.js';

const health = { ok: true, app: 'vivicloud', version: '0.1.0' };
function json(res, value, status = 200) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(value));
}

async function body(req, limit, tooLarge = '请求太大', start = false) {
    if (Number(req.headers['content-length']) > limit) throw new SpaceError(413, tooLarge);
    let length = 0;
    const chunks = [];
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        length += chunk.length;
        if (length > limit) throw new SpaceError(413, tooLarge);
        chunks.push(chunk);
    }
    const text = Buffer.concat(chunks).toString();
    if (start && !text) return {};
    try { return JSON.parse(text); }
    catch {
        if (start) throw new SpaceError(400, '配对参数无效');
        return null;
    }
}

const string = (v, min, max) => typeof v === 'string' && v.length >= min && v.length <= max;

function validView(data) {
    return data && ['board', 'card', 'ambient'].includes(data.mode) &&
        (data.focus === null || string(data.focus, 1, 256)) &&
        (data.cardIds === undefined || (Array.isArray(data.cardIds) && data.cardIds.length <= 200 && data.cardIds.every(id => string(id, 1, 256)))) &&
        Object.keys(data).every(k => ['mode', 'focus', 'cardIds'].includes(k));
}

function diagnostic(data) {
    if (!data || data.kind !== 'display' || !string(data.id, 1, 100) || !/^[a-zA-Z0-9_-]+$/.test(data.id) ||
        !isTimestamp(data.timestamp) || !string(data.version, 1, 80) || !string(data.route, 0, 512) ||
        typeof data.isFatal !== 'boolean' || !string(data.message, 0, 4096) || !string(data.ua, 0, 1024) || !string(data.webview, 0, 120) ||
        (data.status !== undefined && (!Number.isInteger(data.status) || data.status < 0 || data.status > 599)))
        throw new SpaceError(400, '诊断记录格式有误');
    const { id, timestamp, version, route, isFatal, kind, message, ua, webview, status } = data;
    return { id, timestamp, version, route, isFatal, kind, message, ua, webview, ...(status !== undefined && { status }) };
}

function* replayCards(feed) {
    const changes = [...feed.cards.map(card => ['card', card]), ...feed.removed.map(row => ['removed', row])];
    yield* changes.sort((a, b) => a[1].version - b[1].version);
    yield ['ready', { version: feed.version }];
}

export async function createSpace({ stores, onCardChange, panelHost, resolveMainSessionTarget, logger = console,
    clock = { now: Date.now, setInterval, clearInterval },
    staticRoot = fileURLToPath(new URL('../space/', import.meta.url)) }) {
    const clients = new Set(), screens = new Map(), requests = new Map();
    const { now } = clock;
    const epoch = randomBytes(12).toString('hex');
    let closing = false, timer;
    const state = device => ({ focus: null, zoom: 1, mode: device.mode ?? 'board' });
    function screen(device) {
        if (!screens.has(device.id)) screens.set(device.id, { kind: device.kind, lastPoll: 0 });
        return screens.get(device.id);
    }
    function changed({ card, removed }) {
        panels?.cardChanged((card ?? removed).id);
        try { onCardChange?.(card ?? removed); }
        catch (error) { logger.error(error); }

        for (const client of clients) {
            if (client.kind === 'cards') client.send(card ? 'card' : 'removed', card ?? { id: removed.id, version: removed.version });
            if (client.kind === 'events') {
                if (card?.status === 'active') client.send('card', card);
                else client.send('removed', card?.id ?? removed.id);
            }
        }
    }

    let cards, pairing, panels, panelTimer;
    const evalCards = openEvalCards(stores.evalCards, now, panelHost, logger, resolveMainSessionTarget);
    try {
        cards = await openCards(stores.cards, changed, now, panelHost, logger, resolveMainSessionTarget);
        pairing = await openPairing(stores.devices, id => {
            for (const client of clients) if (client.id === id) client.close();
            screens.delete(id);
        }, now);
        await cards.sweep();
        panels = createPanelRefresh(cards, panelHost, now);
        panelTimer = clock.setInterval(() => panels.tick().catch(error => { if (!closing) logger.error(error); }), 60_000);
        panelTimer.unref();
        timer = clock.setInterval(() => cards.sweep().catch(error => logger.error(error)), 10 * 60_000);
        timer.unref();
    } catch (error) {
        stores.close?.();
        throw error;
    }

    function snapshot(device) {
        const feed = cards.feed();
        const active = feed.cards.filter(c => c.status === 'active');
        const persistent = active.filter(c => c.pinned).sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id)).map(c => c.id);
        const { say } = screen(device);
        return { persistent, stage: null, ...(say && say.at + 8000 > now() && { say }), version: feed.version,
            cards: active, epoch, seq: 0, commands: [], state: state(device) };
    }

    function stream(res, device, kind, initial) {
        screen(device);
        const client = { id: device.id, kind, ...eventStream(res, initial, {
            cards: kind === 'cards', device, now, onClose: () => clients.delete(client),
        }) };
        clients.add(client);
    }

    async function route(req, res) {
        const { pathname, searchParams } = new URL(req.url, 'http://localhost');
        if (pathname !== spacePath && !pathname.startsWith(spacePath + '/')) throw new SpaceError(404, '未找到');
        const path = pathname.slice(spacePath.length) || '/';
        const method = req.method;
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Access-Control-Allow-Origin', '*');
        if (method === 'OPTIONS') {
            res.setHeader('Access-Control-Allow-Methods', 'GET,HEAD,PUT,POST,DELETE,PATCH');
            const headers = req.headers['access-control-request-headers'];
            if (headers) {
                res.setHeader('Access-Control-Allow-Headers', headers.split(',').map(h => h.trim()).join(','));
                res.setHeader('Vary', 'Access-Control-Request-Headers');
            }
            res.writeHead(204);
            return res.end();
        }
        if (method === 'GET' && path === '/health') return json(res, { ...health, name: 'OpenClaw' });
        if (method === 'GET' && path === '/api/health') return json(res, health);
        if (!path.startsWith('/api/')) {
            if (method === 'GET' || method === 'HEAD') return staticPage(req, res, path, staticRoot);
            throw new SpaceError(404, '未找到');
        }
        const action = {
            '/api/display/pair/start': 'start', '/api/display/pair/poll': 'poll',
            '/api/display/pair/redeem': 'redeem', '/api/display/web-session/redeem': 'redeem',
        }[path];
        if (method === 'POST' && action) {
            pairing.limit(action, req);
            const data = await body(req, 4096, '请求太大', action === 'start');
            if (action === 'start') return json(res, pairing.start(data, req));
            if (action === 'poll') return json(res, await pairing.poll(data, req, res));
            return json(res, await pairing.redeem(data, path.includes('/web-session/'), req, res));
        }
        if (method === 'GET' && path === '/api/display/events') {
            const device = pairing.takeTicket(searchParams.get('ticket'));
            return stream(res, device, 'events', [['snapshot', snapshot(device)], ['ready', {}]]);
        }
        const token = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
        const device = pairing.authenticate(token);
        if (!device) throw new SpaceError(401, '这台手机还没有配对，或已被移除');
        switch (method + ' ' + path.replace(/^\/api\/core\/cards(?=\/|$)/, '/api/cards')) {
            case 'GET /api/display/me':
                return json(res, { display: { id: device.id, name: device.name }, kind: device.kind, server: { name: 'OpenClaw', version: health.version } });
            case 'GET /api/display/state':
                screen(device).lastPoll = now();
                return json(res, snapshot(device));
            case 'POST /api/display/stream-token':
                return json(res, pairing.ticket(device));
            case 'GET /api/display/stream':
                return stream(res, device, 'stream', [['state', state(device)], ['ready', {}]]);
            case 'POST /api/display/view': {
                const view = await body(req, 64 * 1024);
                if (!validView(view)) throw new SpaceError(400, '屏幕状态无效');
                screen(device).view = view;
                return json(res, { ok: true });
            }
            case 'POST /api/display/diagnostics': {
                const entry = diagnostic(await body(req, 256 * 1024, '诊断记录过大'));
                await stores.diagnostics.registerIfAbsent(device.id + '/' + entry.id, { ...entry, deviceId: device.id, receivedAt: now() });
                return json(res, { ok: true });
            }
            case 'GET /api/cards': {
                const since = searchParams.get('since');
                if (since !== null && !/^\d{1,15}$/.test(since)) throw new SpaceError(400, 'since 要是版本号');
                const ids = searchParams.get('ids'), times = searchParams.get('include') === 'replyTimes';
                if ((ids !== null || times) && device.kind === 'display') throw new SpaceError(403, '需要手机设备');
                if (ids !== null) {
                    const refs = ids.split(',');
                    if (refs.length > 100 || refs.some(ref => !/^[\w:-]{1,256}$/.test(ref))) throw new SpaceError(400, '卡片 ID 无效');
                    return json(res, { cards: [...new Set(refs)].map(id => cards.get(id)).filter(c => c?.status && c.status !== 'deleted') });
                }
                if (times && searchParams.has('threadId') && searchParams.get('threadId') !== 'main')
                    throw new SpaceError(404, '对话不存在');
                return json(res, { ...cards.list(since === null ? undefined : Number(since)), ...(times && { replyTimes: {} }) });
            }
            case 'GET /api/cards/stream': {
                const since = searchParams.get('since');
                const feed = cards.feed(since && /^\d+$/.test(since) ? Number(since) : undefined);
                return stream(res, device, 'cards', replayCards(feed));
            }
            default:
                throw new SpaceError(403, device.kind === 'display' ? '显示设备只能查看卡片和接收遥控指令' : '此操作需要在手机上完成');
        }
    }

    function running() {
        if (closing) throw new SpaceError(503, '大屏服务已停止');
    }
    return {
        async handle(req, res) {
            running();
            const pending = route(req, res);
            requests.set(pending, res);
            try { await pending; }
            catch (error) {
                if (!(error instanceof SpaceError)) logger.error(error);
                if (res.headersSent) res.destroy();
                else json(res, { error: error instanceof SpaceError ? error.message : '服务出了点问题，请稍后再试' }, error.status ?? 500);
            } finally { requests.delete(pending); }
        },
        async close() {
            closing = true;
            clock.clearInterval(timer);
            clock.clearInterval(panelTimer);
            panels.stop();
            for (const client of clients) client.close();
            for (const res of requests.values()) res.destroy();
            await Promise.allSettled(requests.keys());
            await Promise.all([cards.drain(), evalCards.drain(), pairing.drain()]);
            stores.close?.();
        },
        listMainCards(since) { running(); return cards.list(since, true); },
        evalCards(input, assertCurrent) { running(); return evalCards.request(input, assertCurrent); },
        async writeMainCard(action, input, assertCurrent) {
            running();
            const card = await cards.write(action, input, { app: 'phone', assertCurrent, mainOnly: true });
            return card && cards.present(card);
        },
        refreshPanel(id, run, assertCurrent) {
            running();
            return run ? evalCards.refresh(run, id, assertCurrent) : panels.refreshNow(id);
        },
        async editCard(input, context = {}, run) {
            running();
            const fields = { ...input, kind: input.kind ?? 'reply' };
            const options = {
                agentId: context.agentId,
                assertCurrent() {
                    context.assertInvocationCurrent?.();
                    return context.senderIsOwner === true;
                },
            };
            const card = run ? await evalCards.write(run, input.action, fields, options) : await cards.write(input.action, fields, options);
            if (!card) throw new SpaceError(404, '卡片不存在');
            return { id: card.id, ...(input.action === 'create' && card.status === 'active' && card.pinned && { receipt: panelReceipt(card) }) };
        },
        approve(input) { running(); return pairing.approve(input); },
        createInvite(input) { running(); return pairing.invite(input); },
        say(text) {
            running();
            if (typeof text !== 'string' || !text.trim()) throw new Error('需要字幕文字');
            const say = { text: Array.from(text.trim()).slice(0, 120).join(''), at: now() };
            const online = new Set([...clients].filter(c => c.kind !== 'cards').map(c => c.id));
            let delivered = 0;
            for (const [id, screen] of screens) {
                if (screen.kind !== 'display' || (!online.has(id) && screen.lastPoll <= say.at - 15_000)) continue;
                delivered++;
                screen.say = say;
                for (const c of clients) if (c.id === id && c.kind !== 'cards') c.send('say', say);
            }
            return { delivered };
        },
    };
}
