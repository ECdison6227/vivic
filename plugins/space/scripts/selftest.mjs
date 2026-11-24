import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import { join } from 'node:path';
import { duplexPair } from 'node:stream';
import { createSpace } from '../lib/server.js';

// Default exercises the real loopback listener. In a sandbox that denies bind(2),
// feed the same Node HTTP client and server parsers through an in-memory duplex.
let inProcess = false;
const directory = await mkdtemp(join(process.cwd(), '.vivic-selftest-'));
let space, port;
const sockets = new Set();
async function start() {
    space = await createSpace({ stateDir: directory, host: '127.0.0.1', port: 0 });
    if (!inProcess) {
        try { port = (await space.listen()).port; }
        catch (error) {
            if (error.code !== 'EPERM' || error.syscall !== 'listen') throw error;
            inProcess = true;
            console.log('沙箱禁止监听回环端口，使用进程内 HTTP 连接执行相同断言。');
        }
    }
}
async function stop() {
    for (const socket of sockets) socket.destroy();
    await space?.close();
    space = undefined;
}
function connect() {
    const [client, server] = duplexPair();
    server.remoteAddress = '127.0.0.1';
    sockets.add(client);
    client.on('close', () => { sockets.delete(client); server.destroy(); });
    server.on('close', () => client.destroy());
    space.server.emit('connection', server);
    return client;
}
function request(path, { token, method = 'GET', payload, headers, raw } = {}) {
    const content = raw ?? (payload === undefined ? undefined : JSON.stringify(payload));
    return new Promise((resolve, reject) => {
        const req = http.request({
            host: '127.0.0.1', port, path, method,
            ...(inProcess ? { createConnection: connect } : { agent: false }),
            headers: {
                ...(token && { Authorization: 'Bearer ' + token }),
                ...(content !== undefined && { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(content) }),
                ...headers,
            }, signal: AbortSignal.timeout(15_000),
        }, resolve);
        req.on('error', reject);
        req.end(content);
    });
}
async function bytes(res) {
    const chunks = [];
    for await (const chunk of res) chunks.push(chunk);
    return Buffer.concat(chunks);
}
async function api(path, options, status = 200) {
    const res = await request(path, options);
    const data = JSON.parse((await bytes(res)).toString());
    assert.equal(res.statusCode, status, path + ' ' + JSON.stringify(data));
    return data;
}
const post = (path, payload, token, status) => api(path, { method: 'POST', payload, token }, status);
const get = (path, token, status) => api(path, { token }, status);
async function events(path, token) {
    const res = await request(path, { token });
    assert.equal(res.statusCode, 200);
    assert.match(res.headers['content-type'], /^text\/event-stream/);
    assert.equal(res.headers['x-accel-buffering'], 'no');
    res.setEncoding('utf8');
    const chunks = res[Symbol.asyncIterator]();
    let buffer = '';
    return async expected => {
        while (!buffer.includes('\n\n')) {
            const { done, value } = await chunks.next();
            assert.equal(done, false, '事件流在 ' + expected + ' 前结束');
            buffer += value;
        }
        const end = buffer.indexOf('\n\n');
        const frame = buffer.slice(0, end).split('\n');
        buffer = buffer.slice(end + 2);
        assert.equal(frame[0], 'event: ' + expected);
        assert.match(frame[1], /^data: /);
        return JSON.parse(frame[1].slice(6));
    };
}

const display = '/api/display';
try {
    await start();
    const html = await bytes(await request('/space/'));
    assert.deepEqual(html, await readFile(new URL('../space/index.html', import.meta.url)));
    assert.deepEqual(await bytes(await request('/')), html);
    assert.equal((await request('/web/')).statusCode, 404);
    const license = await request('/space/LICENSES.txt');
    assert.equal(license.statusCode, 200);
    assert.deepEqual(await bytes(license), await readFile(new URL('../space/LICENSES.txt', import.meta.url)));
    const assets = [...html.toString().matchAll(/(?:src|href)="(\/space\/assets\/[^"]+)"/g)];
    assert.ok(assets.length > 0, '大屏页面必须引用 /space/assets/ 下的文件');
    for (const [, path] of assets) {
        const res = await request(path);
        assert.equal(res.statusCode, 200, path);
        assert.deepEqual(await bytes(res), await readFile(new URL('..' + path, import.meta.url)));
    }
    assert.deepEqual(await get('/api/health'), { ok: true, app: 'vivicloud', version: '0.1.0' });
    assert.deepEqual(await get('/health'), { ok: true, app: 'vivicloud', version: '0.1.0', name: 'OpenClaw' });
    for (const path of [display + '/state', display + '/stream', display + '/events', '/api/cards', '/api/core/cards/stream'])
        await get(path, undefined, 401);
    await post(display + '/stream-token', {}, undefined, 401);
    await api(display + '/pair/start', { method: 'POST', raw: '{' }, 400);
    const offer = await post(display + '/pair/start');
    assert.match(offer.code, /^\d{6}$/);
    assert.match(offer.pollToken, /^[\da-f]{64}$/);
    assert.equal(offer.kind, 'display');
    assert.ok(offer.expiresAt > Date.now());
    const poll = () => post(display + '/pair/poll', { pollToken: offer.pollToken });
    assert.deepEqual(await poll(), { status: 'pending' });
    const approved = space.approve({ code: offer.code, name: '客厅' });
    assert.throws(() => space.approve({ code: offer.code }));
    const grant = await poll(), { token } = grant;
    assert.match(token, /^[\da-f]{64}$/);
    assert.deepEqual(grant, { token, display: { id: approved.display.id, name: '客厅' }, kind: 'display', status: 'approved' });
    assert.deepEqual(await poll(), { status: 'expired' });
    const board = () => get(display + '/state', token);
    const initial = await board();
    assert.match(initial.epoch, /^[\da-f]{24}$/);
    assert.deepEqual(initial, {
        persistent: [], stage: null, version: 0, cards: [], epoch: initial.epoch,
        seq: 0, commands: [], state: { focus: null, mode: 'board', zoom: 1 },
    });
    const ticket = async () => (await post(display + '/stream-token', {}, token)).ticket;
    const unused = await ticket(), current = await ticket();
    const eventPath = t => display + '/events?ticket=' + t;
    await get(eventPath(unused), undefined, 401);
    const displayEvent = await events(eventPath(current));
    assert.deepEqual(await displayEvent('snapshot'), initial);
    assert.deepEqual(await displayEvent('ready'), {});
    await get(eventPath(current), undefined, 401);

    const cardEvent = await events('/api/core/cards/stream?since=0', token);
    assert.deepEqual(await cardEvent('ready'), { version: 0 });
    const remote = await events(display + '/stream', token);
    assert.deepEqual(await remote('state'), initial.state);
    assert.deepEqual(await remote('ready'), {});

    const blocks = [{ type: 'countdown', items: [{ label: '开幕', date: '2026-12-01' }] }];
    const { id } = await space.editCard({ action: 'create', title: '日程', kind: 'doc', blocks, pinned: true });
    const card = await displayEvent('card');
    assert.match(id, /^c_[\w-]{12}$/);
    assert.deepEqual(card, {
        id, kind: 'doc', projectId: null, title: '日程', blocks: [{ type: 'countdown', items: [
            { label: '开幕', date: { at: new Date(2026, 11, 1, 23, 59).getTime(), allDay: true } },
        ] }], version: 1, refresh: null, stale: null, saved: true, pinned: true, status: 'active',
        origin: { app: 'openclaw', ref: null }, createdAt: card.createdAt, updatedAt: card.createdAt, expiresAt: null,
    });
    assert.deepEqual(await cardEvent('card'), card);
    assert.deepEqual((await board()).persistent, [id]);
    assert.deepEqual(await get('/api/core/cards', token), { version: 1, cards: [card], removed: [] });
    assert.deepEqual(await get('/api/cards', token), await get('/api/core/cards', token));
    await get('/api/core/cards?ids=' + id, token, 403);
    await get('/api/cards?since=x', token, 400);
    await post('/api/cards', {}, token, 403);
    await space.editCard({ action: 'update', id, pinned: false, expectedVersion: card.version });
    assert.equal((await displayEvent('card')).pinned, false);
    assert.equal((await cardEvent('card')).version, 2);
    await assert.rejects(space.editCard({ action: 'update', id, title: '过期的修改', expectedVersion: 1 }));
    assert.deepEqual((await board()).persistent, []);
    await space.editCard({ action: 'delete', id });
    assert.equal(await displayEvent('removed'), id);
    // Vivic deletes native cards into the bin. Only permanent removal (purge)
    // produces an {id,version} removed frame on the generic cards stream.
    const tombstone = await cardEvent('card');
    assert.deepEqual(tombstone, { ...card, title: '', blocks: [], pinned: false, status: 'deleted', version: 3, updatedAt: tombstone.updatedAt });
    assert.deepEqual(await get('/api/cards?since=2', token), { version: 3, cards: [tombstone], removed: [] });
    const replay = await events('/api/cards/stream?since=2', token);
    assert.deepEqual(await replay('card'), tombstone);
    assert.deepEqual(await replay('ready'), { version: 3 });

    const view = { mode: 'board', focus: null, cardIds: [] };
    assert.deepEqual(await post(display + '/view', view, token), { ok: true });
    await post(display + '/view', { ...view, extra: 1 }, token, 400);
    const record = { id: 'test', kind: 'display', route: '/display', isFatal: false, version: '1.2.0',
        timestamp: Date.now(), message: '检查', ua: 'selftest', webview: '', status: 200 };
    assert.deepEqual(await post(display + '/diagnostics', record, token), { ok: true });
    await post(display + '/diagnostics', { ...record, status: 600 }, token, 400);
    assert.deepEqual(space.say('开幕了'), { delivered: 1 });
    const say = await displayEvent('say');
    assert.deepEqual(say, { text: '开幕了', at: say.at });
    assert.deepEqual(await remote('say'), say);
    assert.deepEqual((await board()).say, say);

    const invite = space.createInvite({ name: '书房' });
    const redeem = (payload, status) => post(display + '/pair/redeem', payload, undefined, status);
    const invited = await redeem({ invite: invite.invite });
    assert.equal(invited.display.name, '书房');
    assert.equal(invited.kind, 'display');
    await redeem({ invite: invite.invite }, 404);
    await redeem({ invite: 'bad' }, 400);

    const verifier = randomBytes(32).toString('base64url');
    const web = space.createInvite({ kind: 'web', browserChallenge: createHash('sha256').update(verifier).digest('base64url') });
    const webBody = { kind: 'web', invite: web.invite, browserVerifier: verifier };
    const webPath = display + '/web-session/redeem';
    await redeem(webBody, 403);
    await post(webPath, webBody, undefined, 403);
    const webHeaders = { 'X-Vivic-Web': '1' };
    await api(webPath, { method: 'POST', payload: { ...webBody, browserVerifier: undefined }, headers: webHeaders }, 403);
    const webRes = await request(webPath, { method: 'POST', payload: webBody, headers: webHeaders });
    assert.equal(webRes.statusCode, 200);
    const webGrant = JSON.parse((await bytes(webRes)).toString());
    assert.equal(webGrant.kind, 'web');
    assert.match(webRes.headers['set-cookie'][0], /HttpOnly; SameSite=Strict/);
    assert.match(webGrant.token, /^[\da-f]{64}$/);
    await get(display + '/state', webGrant.token);

    const saved = await space.editCard({ action: 'create', kind: 'pinned', title: '重启检查', blocks: [{ type: 'text', text: '保留' }] });
    const last = await board();
    await stop();
    await start();
    const restored = await board();
    assert.notEqual(restored.epoch, last.epoch);
    assert.deepEqual(restored.cards, last.cards);
    assert.deepEqual(restored.persistent, [saved.id]);
    assert.equal(restored.version, last.version);
    await stop();

    // The startup sweep after 30 days is the native card's permanent removal.
    const now = Date.now;
    try {
        Date.now = () => now() + 31 * 86_400_000;
        await start();
        const purged = await events('/api/cards/stream?since=' + last.version, token);
        assert.deepEqual(await purged('removed'), { id, version: last.version + 1 });
        assert.deepEqual(await purged('ready'), { version: last.version + 1 });
        assert.deepEqual(await get('/api/core/cards?since=' + last.version, token),
            { version: last.version + 1, cards: [], removed: [id] });
        await get(display + '/state', webGrant.token, 401);
    } finally {
        Date.now = now;
    }
    console.log('配对、鉴权、静态资源、双路卡片地址、三条事件流、字幕、邀请和重启持久化断言通过（' +
        (inProcess ? '进程内 HTTP' : '本地 TCP') + '）。');
} finally {
    try { await stop(); }
    finally { await rm(directory, { recursive: true, force: true }); }
}
