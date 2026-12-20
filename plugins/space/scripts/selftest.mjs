import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { duplexPair } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { registerSpaceGateway } from '../lib/gateway.js';
import { createRefreshHost } from '../lib/refresh-host.js';
import { registerSpaceTools } from '../lib/tools.js';
import { localStores } from '../lib/storage.js';

const directory = await mkdtemp(join(process.cwd(), '.vivic-selftest-'));
const sockets = new Set();
const methods = new Map(), adminMethods = new Map(), notices = [];
const day = 86_400_000;
let at = Date.now(), service, route, stores, space;
const timers = new Map(), tools = new Map();
const tick = () => timers.get(10 * 60_000)();
const panelTick = () => timers.get(60_000)();
const clock = {
    now: () => at,
    setInterval(fn, delay) {
        assert.ok(!timers.has(delay));
        timers.set(delay, fn);
        return { delay, unref() {} };
    },
    clearInterval(timer) { timers.delete(timer.delay); },
};
let onComplete, onRead, mainSessionKey = 'agent:home:dashboard';
const history = [];
const config = { agents: { defaults: { systemAgent: { agentId: 'main' } }, entries: {
    main: {}, planner: { utilityModel: { primary: 'local/panel' } }, writer: {},
} } };
const agentScope = {
    listAgentIds: cfg => Object.keys(cfg.agents.entries),
    resolveAgentConfig: (cfg, id) => cfg.agents.entries[id],
    tryResolveDefaultAgentId: () => 'main',
    resolveDefaultAgentId: () => 'main',
};
const modelText = text => ({ stopReason: 'stop', text });
const markdownTasks = ['# 交接', '- [ ] 交合同', '  附 [清单](https://example.org/a)', '  1. [X] 发回执',
    '     * [ ] 归档', '', '  保留签名原件', '- [x] 跟进', '', '~~~md', '- [x] 示例', '~~~'].join('\n');
const swappedTasks = markdownTasks.replace('[ ] 交合同', '[x] 交合同').replace('[X] 发回执', '[ ] 发回执');
const fencedExample = '~~~md\n- [x] 示例\n~~~';
const pluginApi = {
    registerService(value) { service = value; },
    registerHttpRoute(value) { assert.equal(route, undefined); route = value; },
    registerGatewayMethod(name, handler, options) {
        assert.ok(!methods.has(name));
        const surface = options.scope === 'operator.admin' ? adminMethods : methods;
        assert.ok(!surface.has(name));
        surface.set(name, { handler, ...options });
    },
    registerTool(tool, options) { tools.set(options?.name ?? tool.name, tool); },
    runtime: {
        config: { current: () => config },
        state: { openKeyedStoreV2: ({ namespace }) => stores[namespace] },
        agent: { session: {
            resolveStorePath: () => 'store',
            getSessionEntry: () => ({ sessionId: 'active', chatType: 'direct' }),
        }, resolveAgentTimeoutMs: () => 30_000, resolveAgentWorkspaceDir: (cfg, id) => cfg.agents.entries[id]?.workspace ?? directory },
        llm: { complete(params) {
            if (params.model && params.model !== 'local/panel') throw Object.assign(
                new Error('Plugin LLM completion model is not allowlisted for completions'), { code: 'LLM_COMPLETION_NOT_AUTHORIZED' });
            return onComplete(params);
        } },
        subagent: { run(params) { history.push(params); throw new Error('不应创建刷新会话'); } },
    },
};
const getSpace = registerSpaceGateway(pluginApi, clock, api => {
    const host = createRefreshHost(api, () => agentScope);
    return { ...host, async readSource(...args) {
        const source = await (onRead ?? host.readSource)(...args);
        return Buffer.isBuffer(source) ? { bytes: source } : source;
    } };
}, async () => ({ resolveMainSessionKeyFromConfig: () => mainSessionKey }));
registerSpaceTools(pluginApi, getSpace);
async function useTool(name, input, context = {}) {
    const registered = tools.get(name);
    const tool = typeof registered === 'function' ? registered(context) : registered;
    const result = await tool.execute('selftest', input);
    assert.deepEqual(JSON.parse(result.content[0].text), result.details);
    return result.details;
}

// The host owns this HTTP parser. The plugin only supplies its registered
// handler. In-memory sockets exercise streaming without opening a network port.
const host = http.createServer(async (req, res) => {
    const { pathname } = new URL(req.url, 'http://localhost');
    if (pathname === route.path || pathname.startsWith(route.path + '/')) {
        assert.equal(await route.handler(req, res), true);
    } else {
        res.writeHead(404);
        res.end('unclaimed');
    }
});
async function start(logger = console) {
    stores = await localStores(directory);
    await service.start({ config, logger, gatewayEvents: {
        emit(event, payload, { scope }) {
            assert.equal(event, 'cards-changed');
            assert.equal(scope, 'operator.read');
            notices.push(payload);
        },
    } });
    space = getSpace();
}
async function stop() {
    await service.stop();
    assert.equal(timers.size, 0);
    for (const socket of sockets) socket.destroy();
    stores?.close();
    stores = space = undefined;
}
const owner = { connect: { role: 'operator', scopes: ['operator.admin'] },
    internal: { authenticatedOperator: true, operatorRoleActor: { kind: 'system' } } };
const paired = { connect: { role: 'operator', scopes: ['operator.write'] },
    internal: { authenticatedOperator: true, operatorDeviceTokenIdentity: { deviceId: 'phone' } } };

async function rpc(name, params = {}, client = paired, expectedStatus, hasCurrentClientAuthority, expectedMessage) {
    const method = methods.get('vivic.space.cards.' + name) ?? adminMethods.get('vivic.space.cards.' + name);
    let reply;
    await method.handler({ params, client, hasCurrentClientAuthority, respond(ok, result, error) { reply = { ok, result, error }; } });
    assert.equal(reply.ok, expectedStatus === undefined, JSON.stringify(reply.error));
    if (reply.ok) return reply.result;
    assert.equal(reply.error.details.status, expectedStatus);
    if (expectedMessage) assert.equal(reply.error.message, expectedMessage);
    return reply.error.details;
}
function connect() {
    const [client, server] = duplexPair();
    server.remoteAddress = '127.0.0.1';
    sockets.add(client);
    client.on('close', () => { sockets.delete(client); server.destroy(); });
    server.on('close', () => client.destroy());
    host.emit('connection', server);
    return client;
}
function request(path, { token, method = 'GET', payload, headers, raw } = {}) {
    const content = raw ?? (payload === undefined ? undefined : JSON.stringify(payload));
    return new Promise((resolve, reject) => {
        const req = http.request({
            host: '127.0.0.1', path, method, createConnection: connect,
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

async function testMethodInputs() {
    const input = { kind: 'reply', title: '幂等', blocks: [{ type: 'text', text: '你好' }], ref: 'phone-ref' };
    const unpaired = { connect: { role: 'operator', scopes: ['operator.write'] }, internal: { authenticatedOperator: true } };
    const node = { ...paired, connect: { role: 'node', scopes: ['operator.admin'] } };
    const before = await rpc('list');
    for (const client of [null, unpaired, node]) {
        for (const method of ['create', 'patch', 'delete'])
            await rpc(method, { ...input, id: 'c_fake', client: owner }, client, 403);
    }
    let current = true;
    const delayedWrite = rpc('create', input, paired, 403, () => current);
    current = false;
    await delayedWrite;
    for (const since of [-1, 0.5, '1', null, 1e15]) await rpc('list', { since }, paired, 400);
    await rpc('create', { ...input, kind: undefined }, paired, 400);
    await rpc('create', { ...input, type: 'Rich', data: 'x'.repeat(256 * 1024) }, paired, 413);
    await rpc('patch', { id: 'missing', title: '无' }, paired, 404);
    assert.deepEqual(await rpc('list'), before);

    const [first, duplicate] = await Promise.all([rpc('create', input), rpc('create', input)]);
    assert.deepEqual(first, duplicate);
    assert.equal(first.card.version, before.version + 1);
    const toolCard = await space.editCard({ ...input, action: 'create' });
    assert.notEqual(toolCard.id, first.card.id);
    const patch = { id: first.card.id, expectedVersion: first.card.version };
    const [winner, stale] = await Promise.all([
        rpc('patch', { ...patch, title: '先写' }),
        rpc('patch', { ...patch, title: '后写' }, paired, 409),
    ]);
    assert.deepEqual(stale.card, winner.card);
    await rpc('delete', { id: first.card.id });
    const restored = await rpc('create', { ...input, title: '新内容' });
    assert.equal(restored.card.id, first.card.id);
    assert.equal(restored.card.title, '新内容');
    assert.equal(restored.card.status, 'active');
}

async function testCardFields() {
    const base = { kind: 'reply', title: '字段校验', blocks: [{ type: 'text', text: '内容' }] };
    const flags = { pinned: true, saved: false };
    const rich = { type: 'Fixture', data: { count: 3 }, icon: 'star' };
    let serial = 0;
    async function writer(path) {
        const input = { ...base, ref: 'fields-' + ++serial };
        if (path === 'create') return (fields, status) => rpc('create', { ...input, ...rich, ...flags, ...fields }, paired, status);
        const { card } = await rpc('create', { ...input, ...rich, ...flags });
        if (path === 'patch') return (fields, status) => rpc('patch', { id: card.id, ...fields }, paired, status);
        await rpc('delete', { id: card.id });
        return (fields, status) => rpc('create', { ...input, ...fields }, paired, status);
    }

    for (const path of ['create', 'restore', 'patch']) {
        const write = await writer(path);
        const before = await rpc('list', { since: 0 });
        const noticeCount = notices.length;
        for (const ref of [null, '', ' \t ', false, 0, 42, [], {}, 'x'.repeat(101)])
            await write({ ref }, 400);
        for (const flag of ['pinned', 'saved']) {
            for (const value of [null, 'false', 0, 1, [], {}])
                await write({ [flag]: value }, 400);
        }
        assert.deepEqual(await rpc('list', { since: 0 }), before, path);
        assert.equal(notices.length, noticeCount, path);
        const { card } = await write({ pinned: false, saved: true });
        assert.equal(card.pinned, false);
        assert.equal(card.saved, true);
        for (const field of Object.keys(rich)) assert.deepEqual(card[field], rich[field]);

        // Send one null at a time so clearing one field cannot silently clear its siblings.
        for (const field of Object.keys(rich)) {
            const clear = await writer(path);
            const expected = { ...rich, [field]: null };
            const { card: cleared } = await clear({ [field]: null });
            assert.equal(cleared.pinned, true);
            assert.equal(cleared.saved, false);
            const stored = stores.cards.entries().find(row => row.key === cleared.id).value;
            for (const key of Object.keys(expected)) {
                assert.deepEqual(cleared[key], expected[key], path + '.' + key);
                assert.deepEqual(stored[key], expected[key], path + '.' + key);
            }
        }
    }
    const ref = ' ' + 'x'.repeat(99);
    const boundary = (await rpc('create', { ...base, ref })).card;
    assert.equal(boundary.origin.ref, ref);
    assert.deepEqual((await rpc('create', { ...base, ref })).card, boundary);
    assert.equal((await rpc('patch', { id: boundary.id, ref, title: '边界值' })).card.origin.ref, ref);
    await rpc('delete', { id: boundary.id });
    assert.equal((await rpc('create', { ...base, ref })).card.id, boundary.id);
    const numericText = (await rpc('create', { ...base, ref: '42' })).card;
    await rpc('delete', { id: numericText.id });
    await rpc('create', { ...base, ref: 42 }, paired, 400);
    assert.equal(stores.cards.entries().find(row => row.key === numericText.id).value.status, 'deleted');
    const { card } = await rpc('create', { ...base, data: null, ref: 'fields-idempotent' });
    assert.equal(card.data, null);
    await rpc('create', { ...base, ref: card.origin.ref, saved: null }, paired, 400);

    // Earlier restores could persist a string flag. Reject inheriting it,
    // while allowing a valid boolean to repair the card at the same ref.
    await rpc('delete', { id: card.id });
    const old = stores.cards.entries().find(row => row.key === card.id).value;
    stores.cards.register(card.id, { ...old, saved: 'false' });
    await stop();
    await start();
    const restore = { ...base, ref: card.origin.ref };
    await rpc('create', restore, paired, 400);
    const repaired = await rpc('create', { ...restore, saved: false });
    assert.equal(repaired.card.id, card.id);
    assert.equal(repaired.card.saved, false);
}

const refresh = { rhythm: 'daily', at: '08:00', timezone: 'Asia/Shanghai',
    source: { type: 'memory_file', ref: 'memory/todos.md' }, use: '只看一眼还有哪些待办' };
const panelBlocks = [
    { type: 'sentence', runs: [{ text: '今天 ' }, { text: '休息', secondary: true }], aside: '周末' },
    { type: 'stats', items: [{ label: '未完成', value: '0', suffix: '当前' }] },
    { type: 'list', items: [{ title: '官网', value: '开放', lines: ['上午', '下午'], day: '2028-02-29', url: 'https://example.org/' }] },
    { type: 'list', items: [], empty: '已全部完成' },
];
const sources = [{ brand: 'calendar', label: '日历' }];
const buttons = [
    { kind: 'prompt', label: '新待办', prompt: '添加待办', compose: true },
    { kind: 'url', label: '官网', url: 'https://example.org/' },
];

async function testPanelFields() {
    await mkdir(join(directory, 'memory'));
    await writeFile(join(directory, refresh.source.ref), '待办');
    await writeFile(join(directory, 'outside.md'), '仅用于校验边界');
    await symlink('../outside.md', join(directory, 'memory/outside-link'));
    const base = { kind: 'pinned', title: '面板字段', blocks: panelBlocks, sources, buttons, refresh, ref: 'panel-fields' };
    const guide = tools.get('vivic_card')({}).description;
    for (const word of ['subject', 'use', 'rhythm', '在建', '回执']) assert.ok(guide.includes(word));
    for (const patch of [
        { blocks: [{ type: 'sentence', runs: [] }] },
        { blocks: [{ type: 'sentence', runs: [{ text: 'a', secondary: 'yes' }] }] },
        { blocks: [{ type: 'stats', items: [{ label: '值', value: '1', suffix: {} }] }] },
        ...[{ day: '2027-02-29' }, { day: '2026-1-1' }, { lines: [42] }, { url: 'javascript:void(0)' }]
            .map(fields => ({ blocks: [{ type: 'list', items: [{ title: '行', ...fields }] }] })),
        { sources: [{ label: '缺品牌' }] }, { buttons: [...buttons, buttons[0]] },
        { buttons: [{ ...buttons[0], compose: 'true' }] }, { buttons: [{ ...buttons[1], url: 'file:///tmp/a' }] },
        { buttons: [{ ...buttons[0], kind: 'other' }] }, { refresh: { ...refresh, timezone: 'Somewhere/Invalid' } },
        { refresh: { ...refresh, at: '25:00' } }, { refresh: { ...refresh, rhythm: 'weekly' } },
        ...['todos.md', 'memory-other/file', '/memory/file', 'memory/', 'memory/../file', 'memory/sub/../file', 'memory/outside-link',
            'memory\\..\\outside'].map(ref => ({ refresh: { ...refresh, source: { type: 'memory_file', ref } } })),
        ...['/relative', 'https://reader@feed.example.org/data', 'https://:password@feed.example.org/data',
            'https://reader:password@feed.example.org/data'].map(ref => ({ refresh: { ...refresh, source: { type: 'url', ref } } })),
        { refresh: { ...refresh, use: ' ' } },
    ]) await rpc('create', { ...base, ...patch }, owner, 400);

    const signed = 'https://feed.example.org:8443/private/data?signature=secret-value#private-fragment';
    const url = { ...refresh, source: { type: 'url', ref: signed } };
    for (const config of [refresh, url])
        await rpc('create', { ...base, refresh: config, owner: true }, paired, 403);
    const { card } = await rpc('create', { ...base, refresh: { ...refresh, source: { type: 'memory_file', ref: './memory//./todos.md' } } }, owner);
    const stored = () => stores.cards.entries().find(row => row.key === card.id).value;
    assert.deepEqual(stored().refresh, refresh);
    for (const field of ['blocks', 'sources', 'buttons']) assert.deepEqual(card[field], base[field]);
    const { token } = await post('/space/api/display/pair/redeem', { invite: space.createInvite({}).invite });
    const readHttp = async () => (await get('/space/api/cards?since=' + (card.version - 1), token)).cards.find(c => c.id === card.id);
    const findCard = data => data.cards.find(c => c.id === card.id);
    function checkPublic(value) {
        assert.ok(!('refresh' in value));
        assert.equal(value.readonlyChecklist, true);
        assert.doesNotMatch(JSON.stringify(value), /memory\/todos\.md|private-key|8443|private\/data|secret-value|private-fragment|token=|<private>|private-tail/);
        return value;
    }
    checkPublic(card);
    assert.deepEqual(checkPublic(await readHttp()), card);
    const { ticket } = await post('/space/api/display/stream-token', {}, token);
    const screen = await events('/space/api/display/events?ticket=' + ticket);
    assert.deepEqual(checkPublic(findCard(await screen('snapshot'))), card);
    await screen('ready');
    for (const config of [refresh, url, null]) await rpc('patch', { id: card.id, refresh: config }, paired, 403);
    assert.equal(stored().version, card.version);
    const { card: kept } = await rpc('patch', { id: card.id, title: '改标题', refresh: { rhythm: 'hourly' } });
    assert.deepEqual(stored().refresh, { ...refresh, rhythm: 'hourly' });
    assert.deepEqual(kept.buttons, buttons);
    assert.deepEqual(checkPublic(await screen('card')), kept);
    await rpc('patch', { id: card.id, buttons: [...buttons, buttons[0]] }, paired, 400);

    const stream = await events('/space/api/core/cards/stream?since=' + kept.version, token);
    await stream('ready');
    await rpc('patch', { id: card.id, refresh: { source: { type: 'url', ref: 'https://reader:private-key@feed.example.org/' } } }, owner, 400);
    assert.equal(stored().version, kept.version);
    const { card: changed } = await rpc('patch', { id: card.id, refresh: url }, owner);
    assert.deepEqual(stored().refresh, url);
    assert.deepEqual(checkPublic(changed).sources, [...sources, { brand: 'feed.example.org' }]);
    const replay = await events('/space/api/cards/stream?since=' + kept.version, token);
    for (const result of [await readHttp(), findCard(await get('/space/api/display/state', token)),
        findCard(await get('/space/api/core/cards', token)), findCard(await rpc('list')), findCard(await rpc('list', { since: kept.version })),
        await stream('card'), await replay('card'), await screen('card'),
        (await rpc('patch', { id: card.id, title: '过期', expectedVersion: kept.version }, paired, 409)).card])
        assert.deepEqual(checkPublic(result), changed);
    await rpc('delete', { id: card.id });
    const deleted = await readHttp();
    assert.deepEqual(deleted, { id: card.id, version: changed.version + 1, status: 'deleted' });
    await rpc('create', base, paired, 403);
    const { card: restored } = await rpc('create', { kind: 'pinned', title: '恢复', blocks: panelBlocks, ref: base.ref });
    assert.equal(restored.id, card.id);
    assert.deepEqual(checkPublic(restored).sources, changed.sources);
    assert.deepEqual(stored().refresh, url);
    const { card: badges } = await rpc('patch', { id: card.id, sources: [{ brand: signed.replace('https://', 'https://reader:private-key@'), label: refresh.source.ref }] });
    assert.deepEqual(checkPublic(badges).sources, [{ brand: 'feed.example.org', label: '记忆文件' }]);
    const embedded = [{ brand: '接口（' + signed + '）更新', label: '报表（' + signed.replace('https://', 'HTTPS://reader:private-key@') + '）' },
        { brand: '附件', label: '[甲](https://a.example/r(1)?sig=private-key)、乙（https://b.example/?sig=secret-value）' },
        { brand: 'https://feed.example.org/data?token=<private>',
        label: '报表：https://feed.example.org/data?token=<private>#fragment，今日更新' },
        { brand: '详情', label: '见 (https://feed.example.org/data?token=abc)private-tail 后续' },
        { brand: 'https://feed.example.org/data?token=【private】', label: 'https://feed.example.org/报表（明细）?token=<private>' },
        { brand: '同步（WWW.FIRST.example），再看 https://second.example/path', label: '报告 https://feed.example.org/data?token=甲，private-tail' },
        { brand: '链接 ftp://reader:private-key@files.example:8080/下载', label: 'www.first.example/path?token=甲 private-tail (收件)' },
        { brand: '纯文字（保留），含 空格', label: '不完整的 ://?token=private-tail' },
        { brand: '站点 https://assets.www.example.org/，private-tail', label: '（www.first.example）后缀' }];
    const domain = 'feed.example.org';
    const safe = [{ brand: domain, label: domain }, { brand: '附件', label: 'a.example' },
        { brand: domain, label: domain }, { brand: '详情', label: domain }, { brand: domain, label: domain },
        { brand: 'www.first.example', label: domain }, { brand: 'files.example', label: 'www.first.example' },
        { brand: '纯文字（保留），含 空格', label: '网页来源' }, { brand: 'assets.www.example.org', label: 'www.first.example' }];
    await rpc('patch', { id: card.id, sources: embedded });
    assert.deepEqual(stored().sources, safe);
    stores.cards.register(card.id, { ...stored(), sources: embedded });
    await stop();
    await start();
    assert.deepEqual(checkPublic(await readHttp()).sources, safe);
    await rpc('patch', { id: card.id, refresh: null }, owner);
    assert.deepEqual(stored().sources, safe);
}

async function testMemoryBoundary() {
    const workspace = await mkdtemp(join(directory, 'workspace-'));
    await mkdir(join(workspace, 'memory'));
    await writeFile(join(workspace, 'private.md'), '工作区其他文件');
    const host = createRefreshHost({ runtime: { ...pluginApi.runtime, agent: { resolveAgentWorkspaceDir: () => workspace } } }, () => agentScope);
    const read = ref => host.readSource({ type: 'memory_file', ref }, 'main');
    // The read boundary also applies to pre-existing rows that bypass today's write validation.
    await assert.rejects(read('private.md'), /memory\//);
    await assert.rejects(read('memory/../private.md'), /memory\//);
    await symlink('../private.md', join(workspace, 'memory/file-link'));
    await symlink('..', join(workspace, 'memory/dir-link'));
    await assert.rejects(read('memory/file-link'), /memory\//);
    await assert.rejects(read('memory/dir-link/private.md'), /memory\//);
    const linkedWorkspace = await mkdtemp(join(directory, 'workspace-'));
    await symlink(workspace, join(linkedWorkspace, 'memory'));
    const linked = createRefreshHost({ runtime: { ...pluginApi.runtime, agent: { resolveAgentWorkspaceDir: () => linkedWorkspace } } }, () => agentScope);
    await assert.rejects(linked.readSource({ type: 'memory_file', ref: 'memory/private.md' }, 'main'), /memory\//);
}

async function testFileSourceBinding() {
    const source = refresh.source;
    const writer = await mkdtemp(join(directory, 'writer-'));
    await mkdir(join(writer, 'memory'));
    await writeFile(join(writer, source.ref), '乙的同名文件');
    config.agents.entries.writer.workspace = writer;
    const { card } = await rpc('create', { kind: 'pinned', title: '文件归属', blocks: panelBlocks,
        refresh: { ...refresh, rhythm: 'none' } }, owner);
    const stored = () => stores.cards.entries().find(row => row.key === card.id).value;
    const check = () => useTool('vivic_panel_refresh', { id: card.id });
    assert.equal(stored().refreshAgentId, 'main');
    await assert.rejects(useTool('vivic_card', { action: 'update', id: card.id, refresh: { source } },
        { agentId: 'missing', senderIsOwner: true }), { status: 400, message: /助手不存在/ });
    assert.equal(stored().version, card.version);
    config.agents.defaults.systemAgent.agentId = 'writer';
    await stop();
    await start();
    const read = ({ ref }, id) => readFile(join(pluginApi.runtime.agent.resolveAgentWorkspaceDir(config, id), ref));
    onRead = read;
    onComplete = ({ messages }) => modelText(JSON.stringify({ blocks: [{ type: 'text', text: JSON.parse(messages[0].content).content }] }));
    assert.equal((await check()).refreshStatus, 'ok');
    assert.equal(stored().blocks[0].text, await readFile(join(directory, source.ref), 'utf8'));
    const before = stored();
    const main = config.agents.entries.main;
    delete config.agents.entries.main;
    onRead = undefined; // Exercise the production roster check before resolving any workspace.
    const failure = await check();
    assert.equal(failure.refreshStatus, 'failed');
    assert.match(failure.refreshError, /绑定的助手不存在/);
    assert.equal(stored().refreshError, failure.refreshError);
    assert.deepEqual(stored().blocks, before.blocks);
    assert.equal(stored().refreshHash, before.refreshHash);
    assert.equal(stored().refreshedAt, before.refreshedAt);
    await rpc('patch', { id: card.id, refresh: { source } }, owner);
    assert.equal(stored().refreshAgentId, 'writer');
    assert.ok(!stored().refreshHash);
    onRead = read;
    assert.equal((await check()).refreshStatus, 'ok');
    assert.equal(stored().blocks[0].text, '乙的同名文件');
    config.agents.entries.main = main;
    config.agents.defaults.systemAgent.agentId = 'main';
    delete config.agents.entries.writer.workspace;
    await rpc('delete', { id: card.id });
}

async function testPanelWriteAuthority() {
    const direct = [{ ...buttons[0], compose: false }, buttons[1]];
    const bound = [{ ...direct[0], targetSessionKey: mainSessionKey, agentId: 'home' }, buttons[1]];
    const base = { kind: 'pinned', title: '权限检查', blocks: panelBlocks, buttons: direct };
    const ownerContext = { senderIsOwner: true, agentId: 'planner' };
    const guestContext = { senderIsOwner: false, agentId: 'guest' };
    const write = (action, input, context) => useTool('vivic_card', { ...input, action }, context);
    const stored = id => stores.cards.entries().find(row => row.key === id).value;
    const forbidden = { status: 403, message: /只有所有者.*来源和用途/ };
    for (const context of [guestContext, {}, { senderIsOwner: 'true' }])
        await assert.rejects(write('create', { ...base, refresh, senderIsOwner: true }, context), forbidden);
    const { id } = await write('create', { ...base, refresh, ref: 'owner-panel' }, ownerContext);
    assert.deepEqual(stored(id).buttons, bound);
    const version = stored(id).version;
    for (const config of [{ use: '展示全部明细' }, { source: refresh.source }, null, { agentId: 'guest' }]) {
        const patch = { id, refresh: config, title: '不应写入', senderIsOwner: true };
        await assert.rejects(write('update', patch, guestContext), forbidden);
        await rpc('patch', patch, paired, 403);
    }
    assert.equal(stored(id).version, version);
    const schedule = { rhythm: 'hourly', at: '06:05', timezone: 'UTC' };
    await write('update', { id, refresh: schedule }, guestContext);
    assert.deepEqual(stored(id).refresh, { ...refresh, ...schedule });
    assert.equal(stored(id).refreshAgentId, 'planner');
    assert.deepEqual(stored(id).buttons, bound);
    await rpc('patch', { id, refresh: { use: '只看总数' } }, owner);
    assert.equal(stored(id).refresh.use, '只看总数');
    await write('update', { id, refresh: { use: '看汇总' } }, { ...ownerContext, agentId: 'editor' });
    assert.equal(stored(id).refresh.use, '看汇总');
    assert.equal(stored(id).refreshAgentId, 'planner');
    const source = { type: 'url', ref: 'https://example.org/report' };
    await rpc('patch', { id, refresh: { source } }, owner);
    assert.deepEqual(stored(id).refresh, { ...schedule, source, use: '看汇总' });
    await write('update', { id, refresh: { rhythm: 'none', timezone: 'UTC', source: refresh.source, use: '看汇总' } }, ownerContext);
    assert.ok(!('at' in stored(id).refresh));

    await rpc('patch', { id, buttons: direct });
    assert.deepEqual(stored(id).buttons, buttons);
    assert.deepEqual((await rpc('patch', { id, buttons: direct }, owner)).card.buttons, bound);
    assert.deepEqual(stored(id).buttons, bound);
    const originalKey = mainSessionKey;
    for (const unresolved of [undefined, 'main', 'agent:other:main']) {
        mainSessionKey = unresolved;
        assert.deepEqual((await rpc('list')).cards.find(c => c.id === id).buttons, buttons);
    }
    mainSessionKey = undefined;
    assert.deepEqual((await rpc('patch', { id, buttons: bound }, owner)).card.buttons, buttons);
    assert.deepEqual(stored(id).buttons, buttons);
    mainSessionKey = 'global';
    config.session = { scope: 'global' };
    assert.deepEqual((await rpc('patch', { id, buttons: bound }, owner)).card.buttons, buttons);
    const globalOwner = config.agents.defaults.systemAgent;
    globalOwner.agentId = 'planner';
    const globalBound = [{ ...direct[0], targetSessionKey: 'global', agentId: 'planner' }, direct[1]];
    assert.deepEqual((await rpc('patch', { id, buttons: direct }, owner)).card.buttons, globalBound);
    assert.deepEqual(stored(id).buttons, globalBound);
    globalOwner.agentId = 'writer';
    assert.deepEqual((await rpc('list')).cards.find(c => c.id === id).buttons, buttons);
    const legacy = (await rpc('create', base, owner)).card.id;
    stores.cards.register(legacy, { ...stored(legacy), buttons: [{ ...direct[0], targetSessionKey: 'global' }, buttons[1]] });
    await stop();
    await start();
    assert.deepEqual(stored(id).buttons, globalBound);
    assert.deepEqual((await rpc('list')).cards.find(c => c.id === id).buttons, buttons);
    assert.deepEqual((await rpc('list')).cards.find(c => c.id === legacy).buttons, buttons);
    await rpc('delete', { id: legacy });
    for (const sent of [globalBound[0], { ...direct[0], targetSessionKey: 'global' }, { ...direct[0], agentId: 'writer' }]) {
        assert.deepEqual((await rpc('patch', { id, buttons: [sent] }, owner)).card.buttons, [buttons[0]]);
    }
    assert.equal((await rpc('patch', { id, buttons: direct }, owner)).card.buttons[0].agentId, 'writer');
    delete globalOwner.agentId;
    assert.deepEqual((await rpc('list')).cards.find(c => c.id === id).buttons, buttons);
    assert.deepEqual((await rpc('patch', { id, buttons: direct }, owner)).card.buttons, buttons);
    globalOwner.agentId = 'main';
    delete config.session;
    mainSessionKey = originalKey;
    await write('update', { id, buttons: direct }, guestContext);
    assert.deepEqual(stored(id).buttons, buttons);
    let checks = 0;
    const revoked = { ...ownerContext, assertInvocationCurrent() {
        if (++checks === 2) this.senderIsOwner = false;
    } };
    await assert.rejects(write('update', { id, buttons: direct }, revoked), { status: 403, message: /所有者.*直接发送/ });
    assert.deepEqual(stored(id).buttons, buttons);
    const { card: phone } = await rpc('create', base);
    assert.deepEqual(phone.buttons, buttons);
    stores.cards.register(phone.id, { ...stored(phone.id), buttons: direct });
    await stop();
    await start();
    assert.deepEqual((await rpc('list')).cards.find(c => c.id === phone.id).buttons, buttons);
    const guest = await write('create', base, {});
    assert.deepEqual(stored(guest.id).buttons, buttons);

    await rpc('delete', { id });
    await assert.rejects(write('create', { ...base, ref: 'owner-panel', refresh: { use: '明细' } }, guestContext), forbidden);
    const restored = await write('create', { ...base, ref: 'owner-panel' }, guestContext);
    assert.equal(restored.id, id);
    assert.equal(stored(id).refreshAgentId, 'planner');
    assert.deepEqual(stored(id).buttons, buttons);
    for (const key of [id, phone.id, guest.id]) await rpc('delete', { id: key });
}

async function testRefreshEngine() {
    const previousZone = process.env.TZ;
    process.env.TZ = 'America/New_York';
    try {
        at = Date.parse('2027-01-07T23:58:00Z');
        assert.equal(new Date(at).getHours(), 18);
        const countdown = { type: 'countdown', items: [{ label: '截止', date: '2027-01-10' }] };
        const base = { title: '待办', action: 'create', kind: 'pinned', type: 'Panel', data: { original: true }, icon: 'star',
            blocks: [...panelBlocks, countdown], sources, buttons, refresh };
        const worker = { agentId: 'planner', senderIsOwner: true };
        const { id, receipt } = await useTool('vivic_card', base, worker);
        assert.match(receipt, /已上首页.*08:00.*Asia\/Shanghai.*有变化/);
        const read = async () => (await rpc('list')).cards.find(c => c.id === id);
        assert.deepEqual((await read()).blocks.at(-1).items[0].date, { allDay: true, at: Date.parse('2027-01-10T15:59:00Z') });
        const immediate = () => useTool('vivic_panel_refresh', { id });
        const path = join(directory, refresh.source.ref);
        let runs = 0, reads = 0, outcome = 'ok', duringCompletion, inFlightSignal;
        onRead = async (source, agentId) => {
            assert.equal(agentId, worker.agentId);
            reads++;
            if (source.type === 'url') throw Object.assign(new Error('需要认证'), { status: 401 });
            assert.deepEqual(source, refresh.source);
            return readFile(path);
        };
        onComplete = async params => {
            runs++;
            assert.equal(params.agentId, 'planner');
            assert.equal(params.model, 'local/panel');
            assert.ok(params.signal instanceof AbortSignal);
            assert.deepEqual(Object.keys(params).sort(), ['agentId', 'messages', 'model', 'purpose', 'signal', 'systemPrompt']);
            assert.deepEqual(params.messages.map(message => message.role), ['user']);
            const payload = JSON.parse(params.messages[0].content);
            assert.deepEqual(Object.keys(payload).sort(), ['content', 'title', 'use']);
            assert.equal(payload.use, refresh.use);
            if (duringCompletion) {
                inFlightSignal = params.signal;
                await duringCompletion();
                params.signal.throwIfAborted();
            }
            if (outcome === 'invalid-json') return modelText('不能生成面板');
            if (outcome === 'invalid-done') return modelText('{"blocks":[{"type":"list","items":[{"title":"待办","done":"false"}]}]}');
            if (outcome === 'invalid-block') return modelText('{"blocks":[{"type":"image"}]}');
            if (outcome === 'invalid-date') return modelText('{"blocks":[{"type":"countdown","items":[{"label":"截止","date":{"at":9007199254740991}}]}]}');
            if (outcome === 'extra-field') return modelText('{"data":{},"blocks":[{"type":"text","text":"越界"}]}');
            if (outcome === '429 quota exhausted') throw new Error(outcome);
            if (outcome !== 'ok') return { ...modelText('{"blocks":[{"type":"text","text":"不应发布"}]}'), stopReason: 'length' };
            // Only the summary belongs in the shared card; the source includes a private second line.
            const text = payload.content.split('\n')[0];
            return modelText(JSON.stringify({ blocks: [{ type: 'text', text }], title: '待办进度' }));
        };
        await writeFile(path, '第一版\n只给所有者的备注');
        at += 60_000; // 上海 07:59
        await panelTick();
        assert.equal(reads, 0);
        at += 60_000; // 上海 08:00，美东前一晚 19:00
        await panelTick();
        assert.equal(runs, 1);
        const first = await read();
        assert.equal(first.blocks[0].text, '第一版');
        assert.equal(first.refreshedAt, at);
        assert.equal(first.refreshStatus, 'ok');
        assert.equal(first.title, '待办进度');
        assert.deepEqual(first.data, base.data);
        assert.deepEqual(first.buttons, buttons);
        assert.deepEqual(first.sources, sources);
        assert.equal(first.icon, 'star');
        assert.equal(first.type, 'Panel');
        assert.deepEqual(stores.cards.entries().find(row => row.key === id).value.refresh, refresh);
        assert.equal(stores.cards.entries().find(row => row.key === id).value.refreshHash,
            'prose:text:' + createHash('sha256').update('第一版\n只给所有者的备注').digest('hex'));
        for (const field of ['refreshHash', 'refreshAgentId', 'refreshSince']) assert.ok(!(field in first));
        await panelTick();
        assert.equal(reads, 1);
        await stop();
        await start();
        at += day;
        await panelTick();
        assert.equal(reads, 2);
        assert.equal(runs, 1);
        assert.deepEqual(await read(), { ...first, refreshCheckedAt: at });
        at += 1_000;
        await writeFile(path, '第一版\n来源备注已修改');
        assert.equal((await immediate()).updated, false);
        assert.deepEqual(await read(), { ...first, refreshCheckedAt: at });
        assert.doesNotMatch(JSON.stringify(stores.cards.entries()), /只给所有者的备注|来源备注已修改/);
        assert.deepEqual(history, []);
        assert.equal((await immediate()).updated, false);
        assert.equal(runs, 3);
        await writeFile(path, '第二版');
        const results = await Promise.all([immediate(), immediate(), immediate()]);
        assert.equal(results.filter(r => r.updated).length, 1);
        assert.equal(runs, 6);
        assert.equal((await read()).blocks[0].text, '第二版');
        const secondApplied = at;
        const beforeDenial = stores.cards.entries().find(row => row.key === id).value;
        config.agents.entries.planner.utilityModel.primary = 'cloud/blocked';
        await writeFile(path, '这段内容不能发送给云端');
        const denied = await immediate();
        assert.equal(denied.refreshStatus, 'failed');
        assert.ok(denied.refreshError.includes('plugins.entries.vivic-space.llm.allowedCompletionModels'));
        assert.equal(denied.updated, false);
        assert.equal(runs, 6);
        const afterDenial = stores.cards.entries().find(row => row.key === id).value;
        assert.deepEqual(afterDenial.blocks, beforeDenial.blocks);
        assert.equal(afterDenial.refreshHash, beforeDenial.refreshHash);
        assert.equal(afterDenial.refreshedAt, secondApplied);
        assert.equal((await read()).refreshError, denied.refreshError);
        config.agents.entries.planner.utilityModel.primary = 'local/panel';
        const allowedCompletion = onComplete;
        for (const [reason, field] of [
            ['Plugin LLM completion cannot override the target model.', 'allowModelOverride'],
            ['Plugin LLM completion cannot override the target agent.', 'allowAgentIdOverride'],
            ['Plugin LLM completion model override "local/panel" is not allowlisted.', 'allowedModels'],
        ]) {
            onComplete = () => { throw Object.assign(new Error(reason), { code: 'LLM_COMPLETION_NOT_AUTHORIZED' }); };
            const failure = await immediate();
            assert.equal(failure.refreshStatus, 'failed');
            assert.ok(failure.refreshError.includes('plugins.entries.vivic-space.llm.' + field));
            assert.equal((await read()).refreshError, failure.refreshError);
            assert.equal(stores.cards.entries().find(row => row.key === id).value.refreshHash, beforeDenial.refreshHash);
        }
        onComplete = allowedCompletion;
        await writeFile(path, '第二版');
        const normalRead = onRead;
        at += 1_000;
        onRead = async () => { throw new Error('来源暂时无法读取'); };
        assert.equal((await immediate()).refreshStatus, 'failed');
        at += 1_000;
        onRead = normalRead;
        const recovered = await immediate();
        assert.deepEqual(recovered, { id, refreshStatus: 'ok', refreshCheckedAt: at, refreshedAt: secondApplied, updated: false });
        assert.ok(!('refreshError' in await read()));

        await rpc('patch', { id, refresh: { rhythm: 'hourly', at: '09:15' } });
        await writeFile(path, '第三版');
        at += 14 * 60_000;
        await panelTick();
        assert.equal(runs, 7);
        at += 60_000;
        outcome = '429 quota exhausted';
        await panelTick();
        assert.equal(runs, 8);
        let current = await read();
        assert.equal(current.refreshStatus, 'limited');
        assert.equal(current.refreshCheckedAt, at);
        assert.equal(current.refreshedAt, secondApplied);
        assert.equal(current.blocks[0].text, '第二版');
        const previousHash = stores.cards.entries().find(row => row.key === id).value.refreshHash;
        for (const error of ['invalid-json', 'invalid-block', 'invalid-done', 'invalid-date', 'extra-field', 'stopped']) {
            outcome = error;
            assert.equal((await immediate()).refreshStatus, 'failed');
            const old = await read();
            assert.equal(old.blocks[0].text, '第二版');
            assert.deepEqual(old.data, base.data);
            assert.equal(stores.cards.entries().find(row => row.key === id).value.refreshHash, previousHash);
        }
        outcome = 'ok';
        assert.equal((await immediate()).updated, true);
        assert.equal((await read()).blocks[0].text, '第三版');
        const thirdApplied = at;
        // A foreground change wins even if the completion returns a valid new body.
        await writeFile(path, '第四版');
        duringCompletion = () => rpc('patch', { id, title: '手动编辑' });
        await assert.rejects(immediate(), /面板已被改动/);
        assert.ok(inFlightSignal.aborted);
        duringCompletion = undefined;
        assert.equal((await read()).title, '手动编辑');
        await rpc('patch', { id, refresh: { ...refresh, rhythm: 'none', source: { type: 'url', ref: 'https://example.org/' } } }, owner);
        const lastRead = reads;
        at += 2 * day;
        await panelTick();
        assert.equal(reads, lastRead);
        assert.equal((await immediate()).refreshStatus, 'needs_reconnect');
        current = await read();
        assert.equal(current.refreshCheckedAt, at);
        assert.equal(current.refreshedAt, thirdApplied);
        assert.equal(current.blocks[0].text, '第三版');
        await rpc('patch', { id, refresh, pinned: false }, owner);
        await assert.rejects(immediate(), /可刷新的固定面板/);
        await rpc('patch', { id, pinned: true, status: 'archived' });
        await assert.rejects(immediate(), /可刷新的固定面板/);
        await rpc('delete', { id });
        at += day;
        await panelTick();
        assert.equal(reads, lastRead + 1);
        await assert.rejects(immediate(), /可刷新的固定面板/);
    } finally {
        if (previousZone === undefined) delete process.env.TZ;
        else process.env.TZ = previousZone;
    }
}

async function testRefreshTimezone() {
    const localDate = '2027-12-01 09:00';
    const blocks = [{ type: 'countdown', items: [{ label: '截止', date: localDate }] }];
    const { card } = await rpc('create', { kind: 'pinned', title: '截止时间', blocks, refresh }, owner);
    let reads = 0, renders = 0;
    onRead = () => { reads++; return Buffer.from(localDate); };
    onComplete = () => { renders++; return modelText(JSON.stringify({ blocks })); };
    const check = () => useTool('vivic_panel_refresh', { id: card.id });
    assert.equal((await check()).refreshStatus, 'ok');
    assert.equal(card.blocks[0].items[0].date.at, Date.parse('2027-12-01T01:00:00Z'));
    await rpc('patch', { id: card.id, refresh: { timezone: 'America/New_York' } });
    await stop();
    await start();
    assert.equal((await check()).updated, true);
    const updated = (await rpc('list')).cards.find(row => row.id === card.id);
    assert.equal(updated.blocks[0].items[0].date.at, Date.parse('2027-12-01T14:00:00Z'));
    assert.equal((await check()).updated, false);
    assert.equal(renders, 3);
    at += 2 * day;
    const [, manual] = await Promise.all([panelTick(), check()]);
    assert.equal(manual.refreshStatus, 'ok');
    assert.deepEqual({ reads, renders }, { reads: 5, renders: 4 });
    await rpc('delete', { id: card.id });
}

async function testEditableChecklistIds() {
    const list = items => ({ type: 'list', items });
    const a = { title: '甲', done: false };
    const b = { title: '签收', note: '原件', done: false };
    const c = { title: '签收', note: '复印件', done: true };
    const duplicate = { title: '同名同详情', done: false };
    const label = { title: '说明' };
    const input = { kind: 'doc', title: '普通清单', ref: 'editable-checklist', blocks: [list([a, b, c, label])] };
    const { card } = await rpc('create', input);
    const ids = card.blocks[0].items.map(item => item.id);
    assert.ok(ids.slice(0, 3).every(Boolean));
    assert.equal(ids[3], undefined);
    const patch = async blocks => (await rpc('patch', { id: card.id, blocks })).card.blocks;
    assert.deepEqual(await patch(input.blocks), card.blocks);
    await rpc('delete', { id: card.id });
    assert.deepEqual((await rpc('create', input)).card.blocks, card.blocks);
    const reordered = await patch([list([c, { ...a, done: true }, b, duplicate, duplicate]), list([label])]);
    const rowIds = rows => rows.map(item => item.id);
    const reorderedIds = rowIds(reordered[0].items);
    assert.deepEqual(reorderedIds.slice(0, 3), [ids[2], ids[0], ids[1]]);
    const explicit = { title: '显式编号', done: false, id: ids[0] };
    const updated = await patch([list([explicit, a, duplicate, duplicate])]);
    const updatedIds = rowIds(updated[0].items);
    assert.equal(updatedIds[0], ids[0]);
    assert.equal(new Set(updatedIds).size, 4);
    assert.ok(updatedIds.slice(2).every(id => id && !reorderedIds.includes(id)));
    const claimed = await patch([list([explicit, a, { ...duplicate, id: updatedIds[2] }, duplicate])]);
    assert.deepEqual(rowIds(claimed[0].items), updatedIds);
    await rpc('delete', { id: card.id });
}

async function testChecklistWrites() {
    const fullText = '需要保留的待办说明'.repeat(10);
    const a = { id: 'a', text: fullText, done: false, note: '旧备注', assignee: '小张' };
    const b = { id: 'b', text: '另一项', done: true, day: '2028-01-02' };
    const detail = items => ({ status: 'running', run_id: 'run-1',
        record: { layout: { width: 400 }, displayProps: { title: '待办详情', items } } });
    const base = { kind: 'task', title: '待办', type: 'TodoCard', pinned: true, data: detail([a, b]) };
    const { id } = await useTool('vivic_card', { action: 'create', ...base });
    const read = async () => (await rpc('list')).cards.find(row => row.id === id);
    const stored = () => stores.cards.entries().find(row => row.key === id).value;
    const initial = await read();
    const projected = [{ type: 'list', items: [
        { id: 'a', title: fullText.slice(0, 39) + '…', done: false, note: a.note },
        { id: 'b', title: b.text, done: true, day: b.day },
    ] }];
    assert.deepEqual(initial.blocks, projected);
    assert.deepEqual(stored().blocks, []);
    assert.deepEqual(stored().data, base.data);
    const { token } = await post('/space/api/display/pair/redeem', { invite: space.createInvite({}).invite });
    const stream = await events('/space/api/cards/stream?since=' + initial.version, token);
    await stream('ready');

    for (const data of [null, detail([a, a]), detail([{ ...a, id: '!' }]), detail([{ text: '无编号', done: false }]),
        detail([{ ...a, done: 'false' }]), detail([{ ...a, text: ' ' }]),
        { record: { displayProps: { items: [a], blocks: projected } } }])
        await rpc('patch', { id, data }, paired, 400);
    await rpc('patch', { id, blocks: projected }, paired, 400);
    assert.equal(stored().version, initial.version);

    const checked = detail([{ ...a, done: true }, b]);
    const { card } = await rpc('patch', { id, data: checked, expectedVersion: initial.version });
    assert.deepEqual(card.data, checked);
    assert.deepEqual(card.blocks[0].items.map(i => i.done), [true, true]);
    assert.deepEqual(await stream('card'), card);
    assert.deepEqual((await rpc('patch', { id, data: base.data, expectedVersion: initial.version }, paired, 409)).card, card);

    const edited = detail([b, { id: a.id, text: fullText + '补充', done: true, assignee: '小李' }]);
    await useTool('vivic_card', { action: 'update', id, data: edited });
    await stop();
    await start();
    assert.deepEqual((await read()).data, edited);
    assert.deepEqual((await read()).blocks[0].items.map(i => i.id), ['b', 'a']);
    assert.ok(!('note' in (await read()).blocks[0].items[1]));
    assert.deepEqual(stored().blocks, []);

    const many = Array.from({ length: 13 }, (_, i) => ({ id: 'i' + i, text: '任务' + i, done: false }));
    const extra = [{ type: 'text', text: '补充说明' }];
    const { card: grouped } = await rpc('patch', { id, blocks: extra, data: detail(many) });
    assert.deepEqual(grouped.blocks.slice(0, 2).map(g => g.items.length), [12, 1]);
    assert.deepEqual(stored().blocks, extra);
    await rpc('patch', { id, blocks: [], data: detail([]) });
    assert.deepEqual((await read()).blocks[0].items, []);
    await rpc('patch', { id, data: edited, refresh: { ...refresh, rhythm: 'none' } }, owner);
    const panel = await read();
    assert.equal(panel.readonlyChecklist, true);
    for (const patch of [{ blocks: projected }, { data: checked }, { data: { ...checked, status: 'done' } }]) {
        for (const client of [owner, paired]) await rpc('patch', { id, ...patch }, client, 403);
        await assert.rejects(useTool('vivic_card', { action: 'update', id, ...patch }, { senderIsOwner: true }), { status: 403 });
    }
    let renders = 0;
    const refreshWith = async (source, response) => {
        at += 1_000;
        onRead = () => Buffer.from(source);
        onComplete = ({ systemPrompt, messages }) => {
            renders++;
            assert.deepEqual(Object.keys(JSON.parse(messages[0].content)).sort(), ['content', 'title', 'use']);
            assert.match(systemPrompt, /完整的 items/);
            return modelText(JSON.stringify(response));
        };
        return useTool('vivic_panel_refresh', { id });
    };
    const items = edited.record.displayProps.items;
    const fromSource = items.map(({ id, text, done }) => ({ id, text, done }));
    assert.equal((await refreshWith(JSON.stringify(fromSource), { items: fromSource })).updated, true);
    assert.deepEqual((await read()).data, detail(fromSource));
    const applied = stored();
    const sameBody = JSON.stringify({ items: fromSource });
    assert.equal((await refreshWith(sameBody, { items: fromSource })).updated, false);
    assert.equal(stored().refreshCheckedAt, at);
    assert.notEqual(stored().refreshHash, applied.refreshHash);
    for (const key of ['version', 'refreshedAt', 'updatedAt'])
        assert.equal(stored()[key], applied[key]);
    const before = stored();
    assert.equal((await refreshWith(sameBody, {})).refreshStatus, 'failed');
    assert.equal(renders, 3);

    const newItems = [{ id: 'c', text: fromSource[0].text, done: false }, { id: 'a', text: '新事项', done: true }];
    const source = '# 交接'; // A heading without a preceding Markdown checklist still goes through the model.
    for (const response of [{ items: [] }, { blocks: projected }, { items: '无' }, { items: [null] }, { items: [newItems[0], newItems[0]] },
        { items: [{ ...newItems[0], done: 'false' }] }, { items: [{ ...newItems[0], text: ' ' }] },
        { items: [{ ...newItems[0], id: '!' }] }, { items: [{ text: '无编号', done: false }] },
        { items: [{ ...newItems[0], note: '多余备注' }] }, { items: [{ ...newItems[0], assignee: '负责人' }] },
        { items: newItems, unknown: true }, { items: newItems, blocks: '[]' }, { items: newItems, blocks: projected }]) {
        const failure = await refreshWith(source, { title: '无效刷新', ...response });
        assert.equal(failure.refreshStatus, 'failed');
        assert.equal(failure.updated, false);
        for (const key of ['title', 'blocks', 'data', 'refreshHash', 'refreshedAt', 'updatedAt'])
            assert.deepEqual(stored()[key], before[key], key);
    }
    assert.equal((await refreshWith(source, { title: '新标题', items: newItems })).updated, true);
    const refreshed = await read();
    assert.equal(refreshed.title, '新标题');
    assert.deepEqual(refreshed.data, detail(newItems));
    assert.deepEqual(refreshed.blocks[0].items.map(i => i.id), ['c', 'a']);
    const snapshot = await get('/space/api/display/state', token);
    assert.deepEqual(snapshot.cards.find(c => c.id === id), refreshed);
    const revised = [{ id: 'z', text: '重新整理的第二项', done: true }, { id: 'y', text: '重新整理的第一项', done: false }];
    assert.equal((await refreshWith(source, { items: revised })).updated, true);
    assert.deepEqual(stored().data.record.displayProps.items, revised);
    assert.equal((await refreshWith(fencedExample, { items: newItems })).refreshStatus, 'ok');
    assert.deepEqual(stored().blocks, []);
    const { card: completed } = await rpc('patch', { id, data: { status: 'done', run_id: 'run-2', updated_at: at } });
    assert.equal(completed.expiresAt, at + day);
    assert.deepEqual(completed.data.record, refreshed.data.record);
    const { card: unlocked } = await rpc('patch', { id, refresh: null }, owner);
    assert.ok(!unlocked.readonlyChecklist);
    assert.deepEqual(unlocked.data, completed.data);
    const { card: running } = await rpc('patch', { id, data: { status: 'running', run_id: 'run-3' } });
    assert.equal(running.expiresAt, null);
    assert.deepEqual(running.blocks, refreshed.blocks);

    await rpc('patch', { id, refresh: { ...refresh, rhythm: 'none' } }, owner);
    const sourceAfterRebind = '待办已清空';
    const beforeRetry = renders;
    for (let attempt = 0; attempt < 2; attempt++) {
        const failed = await refreshWith(sourceAfterRebind, { items: [], blocks: extra, title: '不应写入' });
        assert.equal(failed.refreshStatus, 'failed');
        assert.equal(failed.updated, false);
        assert.ok(!Object.hasOwn(stored(), 'refreshHash'));
        assert.deepEqual(stored().data, running.data);
        assert.equal(stored().title, running.title);
        assert.deepEqual(stored().blocks, []);
    }
    assert.equal(renders, beforeRetry + 2);
    assert.equal((await refreshWith(sourceAfterRebind, { items: fromSource })).refreshStatus, 'ok');
    assert.equal(renders, beforeRetry + 3);

    const ref = 'restore-todo';
    const { card: original } = await rpc('create', { ...base, ref, refresh }, owner);
    await rpc('delete', { id: original.id });
    await rpc('create', { ...base, ref, data: edited }, paired, 403);
    const { card: restored } = await rpc('create', { kind: 'task', title: '恢复', ref });
    assert.deepEqual(restored.blocks, original.blocks);
    assert.deepEqual(restored.data, base.data);
    await rpc('patch', { id, refresh: null }, owner);
    await rpc('patch', { id, data: detail([]), refresh }, owner);
    assert.equal((await refreshWith('没有待办', { items: [] })).refreshStatus, 'ok');
    assert.ok(stored().refreshHash);
    await rpc('delete', { id: restored.id });
    await rpc('delete', { id });
}

async function testMarkdownRefresh() {
    const text = '交合同\n附 清单\n保留签名原件';
    const data = { record: { displayProps: { items: [
        { id: 'receipt', text: '发回执', done: false, note: '旧备注' }, { id: 'contract', text, done: true },
    ] } } };
    const blocks = [{ type: 'text', text: '其他组件' }];
    const { card } = await rpc('create', { kind: 'pinned', type: 'TodoCard', title: '交接', data, blocks,
        refresh: { ...refresh, rhythm: 'hourly' } }, owner);
    const stored = () => stores.cards.entries().find(row => row.key === card.id).value;
    const items = () => stored().data.record.displayProps.items;
    let source = markdownTasks.replaceAll('\n', '\r\n'), calls = 0;
    onRead = () => Buffer.from(source);
    onComplete = () => { calls++; throw new Error('Markdown 任务清单不需要模型'); };
    // The old Markdown parser could have certified incorrect content for these same bytes.
    stores.cards.register(card.id, { ...stored(), refreshHash: 'markdown:' + createHash('sha256').update(source).digest('hex') });
    await stop();
    await start();
    at += day;
    await panelTick();
    assert.equal(stored().refreshStatus, 'ok');
    const expected = [
        { id: 'contract', text, done: false }, { id: 'receipt', text: '发回执', done: true },
        { id: items()[2].id, text: '归档', done: false }, { id: items()[3].id, text: '跟进', done: true },
    ];
    assert.deepEqual(items(), expected);
    assert.equal(new Set(items().map(row => row.id)).size, 4);
    assert.deepEqual(stored().blocks, blocks);
    const check = () => useTool('vivic_panel_refresh', { id: card.id });
    assert.equal((await check()).updated, false);
    source = swappedTasks;
    assert.equal((await check()).updated, true);
    assert.deepEqual(items(), expected.map((item, i) => i < 2 ? { ...item, done: !item.done } : item));
    for (const empty of ['# 交接', '-']) {
        source = empty;
        assert.equal((await check()).updated, true);
        assert.deepEqual(items(), []);
        assert.equal((await check()).updated, false);
        source = markdownTasks;
        assert.equal((await check()).updated, true);
    }
    for (const unusable of ['', ' \r\n\t', '\uFEFF', '<!--只有内部说明-->', '<html>登录页面</html>',
        '- [ ] 公开<!--内部说明\n  - [x] 内部任务\n  --> 尾注']) {
        source = unusable;
        const before = stored();
        assert.equal((await check()).refreshStatus, 'failed');
        assert.deepEqual(items(), before.data.record.displayProps.items);
        assert.equal(stored().refreshHash, before.refreshHash);
        assert.equal(stored().refreshedAt, before.refreshedAt);
    }

    source = ['\uFEFF- [ ] 首项<!--内部备注-->继续', '  - [x] **子<!--内部加粗-->项**',
        '    续行[文<!--内部链接-->档](https://example.org/doc)', '', '<!--', '- [x] 内部任务', '-->', '',
        '<section>', '- [x] 内部 HTML', '</section>', '', '~~~md', '- [x] 代码示例', '~~~', '',
        '> - [X] 后续', '- 普通条目', '- [ ] 前<!--内部跨行', '  注释-->后',
        '- [x] 输入 `<!--注释示例-->`'].join('\r\n');
    assert.equal((await check()).refreshStatus, 'ok');
    assert.deepEqual(items().map(({ text, done }) => [text, done]), [
        ['首项继续', false], ['子项\n续行文档', true], ['后续', true],
        ['前后', false], ['输入 <!--注释示例-->', true],
    ]);
    const publicCard = (await rpc('list')).cards.find(row => row.id === card.id);
    assert.doesNotMatch(JSON.stringify(publicCard), /内部|代码示例|普通条目|\uFEFF/);

    source = ['- [ ] 交接 <script type="application/json">内部信息</script>',
        '- [x] 首<span>内部 **隐藏强调** [链接](https://example.org)</span><style>内部样式</style>尾',
        '- [ ] 父<span hidden>内部', '  - [x] 隐藏子项</span>', '  - [x] 可见子项',
        '- [ ] [公开链接](https://example.org/secret) 与 `代码`'].join('\n');
    assert.equal((await check()).refreshStatus, 'ok');
    assert.deepEqual(items().map(({ text, done }) => [text, done]), [
        ['交接', false], ['首尾', true], ['父', false], ['可见子项', true], ['公开链接 与 代码', false],
    ]);
    assert.doesNotMatch(JSON.stringify((await rpc('list')).cards.find(row => row.id === card.id)), /内部|隐藏|secret/);

    source = '- [ ] R&D 合同';
    assert.equal((await check()).updated, true);
    const literal = stored();
    source = '- [ ] R&amp;D 合同';
    assert.equal((await check()).updated, false);
    assert.deepEqual(items(), literal.data.record.displayProps.items);
    assert.equal(stored().version, literal.version);
    source = '- [ ] [R&amp;D](https://example.org/) · &#x4E59; · `&amp;` · &#60;!--示例--&gt;';
    assert.equal((await check()).updated, true);
    assert.equal(items()[0].text, 'R&D · 乙 · &amp; · <!--示例-->');

    source = '- [ ] 核对\n\n  | 名称 | 示例 |\n  | --- | --- |\n' +
        '  | R<span title="甲|乙">内部资料</span>&amp;D | `A|B &amp;` |';
    assert.equal((await check()).updated, true);
    assert.equal(items()[0].text, '核对\n\n名称 | 示例\nR&D | A|B &amp;');

    source = '- [ ] 同名\n- [ ] 同名\n- [x] 同名';
    assert.equal((await check()).updated, true);
    const duplicates = stored();
    assert.equal(new Set(items().map(item => item.id)).size, 3);
    const notifications = notices.length;
    for (const suffix of ['', '\n<!--仅改了注释-->']) {
        source += suffix;
        at += 1_000;
        assert.equal((await check()).updated, false);
        assert.deepEqual(items(), duplicates.data.record.displayProps.items);
        assert.equal(stored().version, duplicates.version);
        assert.equal(stored().refreshedAt, duplicates.refreshedAt);
        assert.equal(stored().refreshCheckedAt, at);
    }
    assert.equal(notices.length, notifications);
    assert.notEqual(stored().refreshHash, duplicates.refreshHash);
    assert.equal(calls, 0);
    source = fencedExample;
    const original = stored();
    onComplete = () => { calls++; return modelText('{"items":[]}'); };
    assert.equal((await check()).refreshStatus, 'failed');
    assert.equal(calls, 1);
    assert.equal(stored().refreshHash, original.refreshHash);
    assert.deepEqual(stored().data, original.data);
    source = '请根据<span>内部 **强调**</span>公开说明整理。<script type="application/json">内部信息</script>' +
        '<style>内部样式</style><!--内部：不要公开-->\n\n<!--\n- [x] 内部待办\n-->';
    let modelSource;
    onComplete = ({ messages }) => {
        modelSource = JSON.parse(messages[0].content).content;
        return modelText(JSON.stringify({ items: [{ id: 'public', text: '公开事项', done: false }] }));
    };
    assert.equal((await check()).refreshStatus, 'ok');
    assert.equal(modelSource, '请根据公开说明整理。');
    await rpc('delete', { id: card.id });

    const panel = await rpc('create', { kind: 'pinned', title: '通知', blocks, refresh }, owner);
    const panelCheck = () => useTool('vivic_panel_refresh', { id: panel.card.id });
    onComplete = ({ messages }) => {
        modelSource = JSON.parse(messages[0].content).content;
        return modelText(JSON.stringify({ blocks }));
    };
    source = '公开<span>内部\n\n- [x] 隐藏条目\n\n内部</span>公告\n\n<script>内部脚本</script>';
    assert.equal((await panelCheck()).refreshStatus, 'ok');
    assert.equal(modelSource.replace(/\s+/gu, ''), '公开公告');
    source = '| 公开<span title="甲|乙">隐藏标题</span> | 例子 |\n|---|---|\n' +
        '| 前<span title="甲|乙">内部资料|隐藏</span>后 | `A|B &amp;` |\n' +
        '| **R&amp;D** | [文档][doc]<!-- 隐藏|注释 --> |\n\n[doc]: https://example.org/';
    assert.equal((await panelCheck()).refreshStatus, 'ok');
    assert.equal(modelSource, '公开 | 例子\n前后 | A|B &amp;\nR&D | 文档');
    source = '**R&amp;D** [通知](https://example.org/) `&amp;`';
    assert.equal((await panelCheck()).refreshStatus, 'ok');
    assert.equal(modelSource, 'R&D 通知 &amp;');
    for (const hidden of ['<script>只有脚本</script>',
        '| <span>内部</span> | <b>私有</b> |\n|---|---|\n| <span title="甲|乙">内部</span> | <!--说明--> |']) {
        source = hidden;
        modelSource = undefined;
        assert.equal((await panelCheck()).refreshStatus, 'failed');
        assert.equal(modelSource, undefined);
    }
    await rpc('delete', { id: panel.card.id });
}

async function testWebChecklistReads() {
    const ref = 'https://example.org/tasks.md';
    const data = { record: { displayProps: { items: [] } } };
    const { card } = await rpc('create', { kind: 'pinned', type: 'TodoCard', title: '网页待办', data,
        refresh: { ...refresh, rhythm: 'none', source: { type: 'url', ref } } }, owner);
    const stored = () => stores.cards.entries().find(row => row.key === card.id).value;
    const check = () => useTool('vivic_panel_refresh', { id: card.id });
    let respond = () => new Response('- [x] 已签收'), released = 0, bodyReads = 0, modelCalls = 0;
    const host = createRefreshHost(pluginApi, () => agentScope, () => ({
        async fetchWithSsrFGuard({ url, init, signal }) {
            assert.equal(url, ref);
            assert.equal(init.method, 'GET');
            assert.ok(signal instanceof AbortSignal);
            return { response: respond(), release() { released++; } };
        },
        async readResponseWithLimit(response, limit) {
            assert.equal(limit, 256 * 1024);
            bodyReads++;
            return Buffer.from(await response.arrayBuffer());
        },
    }));
    onRead = host.readSource;
    onComplete = () => { modelCalls++; throw new Error('无有效来源时不应调用模型'); };
    assert.equal((await check()).refreshStatus, 'ok');
    const before = stored();
    assert.equal(before.data.record.displayProps.items[0].text, '已签收');
    const checkFailure = async (previous = before) => {
        const result = await check();
        assert.equal(result.refreshStatus, 'failed');
        assert.equal(result.updated, false);
        for (const key of ['data', 'blocks', 'title', 'refreshHash', 'refreshedAt'])
            assert.deepEqual(stored()[key], previous[key], key);
    };
    for (const status of [201, 204, 206, 304, 500]) {
        respond = () => new Response([204, 304].includes(status) ? null : '- [x] 不得写入', { status });
        await checkFailure();
    }
    assert.equal(bodyReads, 1);
    for (const body of [null, ' \t\r\n', '\uFEFF', new ReadableStream({ start(controller) { controller.error(new Error('读取中断')); } })]) {
        respond = () => new Response(body);
        await checkFailure();
    }
    assert.equal(released, 10);
    respond = () => { throw new Error('来源无法连接'); };
    await checkFailure();
    assert.equal(released, 10);
    respond = () => new Response('# 网页待办');
    assert.equal((await check()).refreshStatus, 'ok');
    assert.deepEqual(stored().data.record.displayProps.items, []);
    assert.notEqual(stored().refreshHash, before.refreshHash);
    const gbk = Buffer.concat([Buffer.from('- [ ] '), Buffer.from([0xbd, 0xbb, 0xbd, 0xd3])]);
    const encoded = (body, charset) => () => new Response(body, { headers: { 'Content-Type': 'text/markdown; charset="' + charset + '"' } });
    respond = encoded(gbk, 'GBK');
    assert.equal((await check()).refreshStatus, 'ok');
    assert.equal(stored().data.record.displayProps.items[0].text, '交接');
    const decoded = stored();
    for (const [bytes, charset] of [
        [gbk, 'utf-8'], [Buffer.from([0x81]), 'gbk'], [Buffer.from([0xff, 0xfe, 0x61]), 'utf-16le'],
        [Buffer.from([0xef, 0xbb, 0xbf, 0x61]), 'unknown-charset'], [gbk, '429'],
    ]) {
        respond = encoded(bytes, charset);
        await checkFailure(decoded);
    }
    // Unchanged bytes under a different declared encoding are a different source.
    respond = encoded(gbk, 'windows-1252');
    assert.equal((await check()).refreshStatus, 'ok');
    assert.notEqual(stored().refreshHash, decoded.refreshHash);
    assert.equal(stored().data.record.displayProps.items[0].text, '½»½Ó');
    for (const body of [Buffer.from('\uFEFF- [x] 签收', 'utf8'), Buffer.from('\uFEFF- [x] 签收', 'utf16le'),
        Buffer.from('\uFEFF- [x] 签收', 'utf16le').swap16()]) {
        respond = encoded(body, 'gbk');
        assert.equal((await check()).refreshStatus, 'ok');
        assert.deepEqual(stored().data.record.displayProps.items.map(({ text, done }) => [text, done]), [['签收', true]]);
    }
    assert.equal(modelCalls, 0);
    await rpc('delete', { id: card.id });
}

async function testTimestampBounds() {
    const first = Date.UTC(2000, 0, 1), last = Date.UTC(2100, 0, 1), huge = Number.MAX_SAFE_INTEGER;
    const task = { kind: 'task', type: 'Task', title: '任务正文', blocks: [{ type: 'text', text: '保留正文' }] };
    const done = updated_at => ({ status: 'done', run_id: 'job', updated_at });
    const stored = id => stores.cards.entries().find(row => row.key === id).value;
    const before = (await rpc('list')).version;
    for (const time of [first - 1, last + 1, huge, at + 0.5, last - day + 1])
        await rpc('create', { ...task, data: done(time) }, paired, 400);
    assert.equal((await rpc('list')).version, before);
    const { card } = await rpc('create', { ...task, data: done(last - day) });
    assert.equal(card.expiresAt, last);
    const good = stored(card.id);
    for (const fields of [{ due: last + 1 }, { remind: first - 1 }, { updated_at: huge }, { created_at: huge },
        { updatedAt: '2200-01-01T00:00:00Z' }])
        await rpc('patch', { id: card.id, ...fields }, paired, 400);
    for (const date of [{ at: huge }, '2100-01-02'])
        await rpc('patch', { id: card.id, blocks: [{ type: 'countdown', items: [{ label: '截止', date }] }] }, paired, 400);
    await assert.rejects(useTool('vivic_card', { action: 'update', id: card.id, data: done(huge) }), /updated_at/);
    assert.deepEqual(stored(card.id), good);

    const business = { points: [{ at: 5, value: 30, due: 2, remind: 3, updatedAt: 4 }], updated_at: 1,
        record: { displayProps: { items: [{ id: 'chart', text: '样本', done: false, due: 5 }] } } };
    const chart = (await rpc('create', { ...task, kind: 'pinned', type: 'Chart', data: business })).card;
    assert.deepEqual(chart.data, business);
    const edited = (await rpc('patch', { id: chart.id, data: { ...business, count: 2 } })).card;
    const chartRow = stored(chart.id);
    assert.deepEqual(chartRow.data, edited.data);
    await rpc('patch', { id: chart.id, type: 'TodoCard' }, paired, 400);
    assert.deepEqual(stored(chart.id), chartRow);
    // Also load a main-format row inserted independently of the write-time validator.
    stores.cards.register(chart.id, { ...chartRow, data: business });

    const blocks = [{ type: 'countdown', items: [{ label: '截止', date: { at, allDay: true } }] },
        { type: 'stages', items: [{ label: '交付', state: 'done' }] }];
    const item = { id: 'keep', text: '保留完整详情', done: true, note: '保留备注', due: first, remind: last };
    const data = { ...done(at), record: { updatedAt: new Date(at).toISOString(), meetAt: '会议室', displayProps: { items: [item] } } };
    const todo = (await rpc('create', { ...task, type: 'TodoCard', blocks, data })).card;
    const dirty = stored(todo.id);
    dirty.createdAt = first - 1;
    dirty.refreshedAt = last + 1;
    dirty.data.updated_at = dirty.lastCompletion.completedAt = dirty.lastCompletion.latestAt = huge;
    dirty.expiresAt = huge + day;
    Object.assign(dirty.data.record.displayProps.items[0], { due: first - 1, remind: huge, date: { at: huge } });
    dirty.blocks[0].items[0].date.at = huge;
    dirty.blocks[1].items[0].date = { at: first - 1, allDay: false };
    stores.cards.register(todo.id, dirty);
    await stop();
    await start();
    const fixed = stored(todo.id);
    assert.deepEqual(stored(chart.id), { ...chartRow, data: business });
    assert.deepEqual((await rpc('list')).cards.find(row => row.id === chart.id).data, business);
    assert.ok(fixed.version > dirty.version);
    assert.equal(fixed.createdAt, at);
    assert.equal(fixed.refreshedAt, undefined);
    assert.equal(fixed.expiresAt, at + day);
    assert.deepEqual(fixed.lastCompletion, { completedAt: at, latestAt: at, runIds: ['job'] });
    assert.deepEqual(fixed.blocks, blocks);
    assert.deepEqual(fixed.data, { ...data, updated_at: null, record: { ...data.record,
        displayProps: { items: [{ ...item, due: null, remind: null }] } } });
    const delta = await rpc('list', { since: dirty.version });
    const visible = delta.cards.find(row => row.id === todo.id);
    assert.deepEqual(visible.data, fixed.data);
    assert.equal(visible.blocks[0].items[0].done, true);
    await stop();
    await start();
    assert.deepEqual(stored(todo.id), fixed);
    await rpc('delete', { id: chart.id });
    await rpc('delete', { id: todo.id });
    await rpc('delete', { id: card.id });
}

async function testInvalidStoredCards() {
    await tick();
    const { card } = await rpc('create', { kind: 'reply', title: '正常卡', blocks: [{ type: 'text', text: '保留' }] });
    const due = { ...card, id: 'good-due', expiresAt: at, version: card.version + 1 };
    const bad = { ...due, id: 'bad-todo', type: 'TodoCard', blocks: [{ type: 'list', items: [{ title: '交材料', done: true }] }],
        version: due.version + 1 };
    const flat = { ...bad, id: 'bad-flat', data: { items: ['交材料'] }, version: bad.version + 1 };
    stores.cards.register(due.id, due);
    stores.cards.register(bad.id, bad);
    stores.cards.register(flat.id, flat);
    stores.cards.register('bad-version', { ...card, id: 'bad-version', version: '无效' });
    stores.cards.register('bad-date', { ...due, id: 'bad-date', updatedAt: { toString: null } });
    await stop();
    const warnings = [];
    await start({ ...console, warn: message => warnings.push(message) });
    assert.deepEqual(warnings.sort(), ['bad-date', 'bad-flat', 'bad-todo', 'bad-version'].map(key => '跳过格式无效的卡片 ' + key));
    for (const invalid of [bad, flat]) assert.deepEqual(stores.cards.entries().find(row => row.key === invalid.id).value, invalid);
    const archived = { ...due, status: 'archived', updatedAt: at, version: flat.version + 1 };
    const { token } = await post('/space/api/display/pair/redeem', { invite: space.createInvite({}).invite });
    for (const result of [await rpc('list'), await get('/space/api/cards', token), await get('/space/api/display/state', token)]) {
        assert.equal(result.version, archived.version);
        assert.ok(result.cards.some(row => row.id === card.id));
        assert.ok(!result.cards.some(row => row.id.startsWith('bad-')));
    }
    const delta = { version: archived.version, cards: [archived], removed: [] };
    assert.deepEqual(await rpc('list', { since: card.version }), delta);
    assert.deepEqual(await get('/space/api/cards?since=' + card.version, token), delta);
    const replay = await events('/space/api/cards/stream?since=' + card.version, token);
    assert.deepEqual(await replay('card'), archived);
    assert.deepEqual(await replay('ready'), { version: archived.version });
}

async function testHourlyWeek() {
    at = Date.parse('2027-03-10T00:00:00Z');
    const source = { type: 'url', ref: 'https://example.org/feed' };
    const { card } = await rpc('create', { kind: 'pinned', title: '每小时检查', blocks: panelBlocks,
        refresh: { ...refresh, rhythm: 'hourly', at: '00:00', timezone: 'America/New_York', source } }, owner);
    let reads = 0, runs = 0;
    onRead = async (input, agentId) => {
        assert.deepEqual(input, source);
        assert.equal(agentId, 'main');
        return Buffer.from('快照 ' + Math.floor(reads++ / 7));
    };
    onComplete = ({ messages, agentId, model }) => {
        runs++;
        assert.equal(agentId, undefined);
        assert.equal(model, undefined);
        const { content } = JSON.parse(messages[0].content);
        return modelText(JSON.stringify({ blocks: [{ type: 'text', text: content }] }));
    };
    const before = notices.length;
    for (let hour = 0; hour < 168; hour++) {
        at += 3_600_000;
        await panelTick();
    }
    assert.deepEqual({ reads, runs }, { reads: 168, runs: 24 });
    assert.equal(notices.length - before, 24);
    assert.equal((await rpc('list')).cards.find(row => row.id === card.id).blocks[0].text, '快照 23');

    // The agent configuring a new source can only select its own workspace.
    await useTool('vivic_card', { action: 'update', id: card.id, refresh }, { agentId: 'writer', senderIsOwner: true });
    onRead = async (input, agentId) => {
        assert.equal(agentId, 'writer');
        assert.deepEqual(input, refresh.source);
        return Buffer.from('快照 23');
    };
    assert.equal((await useTool('vivic_panel_refresh', { id: card.id })).updated, false);
}

async function testManualUnarchive() {
    const base = { title: '手动移回', blocks: [{ type: 'text', text: '原内容' }] };
    const { card: reply } = await rpc('create', { ...base, kind: 'reply' });
    const { card: task } = await rpc('create', { ...base, kind: 'task', type: 'Task', data: { status: 'done' } });
    const read = async id => (await rpc('list')).cards.find(card => card.id === id);
    at += day;
    await tick();
    for (const { id } of [reply, task]) {
        assert.equal((await read(id)).status, 'archived');
        await rpc('patch', { id, status: 'active' });
    }
    await rpc('patch', { id: reply.id, title: '改了标题' });
    await rpc('patch', { id: task.id, data: { status: 'done', note: '同一次完成' } });
    const kept = [await read(reply.id), await read(task.id)];
    for (const card of kept) {
        assert.equal(card.status, 'active');
        assert.equal(card.expiresAt, null);
    }
    at += day;
    await tick();
    await stop();
    await start();
    for (const card of kept) assert.deepEqual(await read(card.id), card);

    await rpc('patch', { id: reply.id, status: 'archived' });
    await rpc('patch', { id: task.id, data: { status: 'running' } });
    const { card: completed } = await rpc('patch', { id: task.id, data: { status: 'done' } });
    assert.equal(completed.expiresAt, at + day);
    at = completed.expiresAt - 1;
    await tick();
    assert.equal((await read(task.id)).status, 'active');
    at++;
    await tick();
    assert.equal((await read(task.id)).status, 'archived');
    assert.equal((await read(reply.id)).status, 'archived');

    // A producer can also report a later completion timestamp without sending
    // the intervening running state.
    await rpc('patch', { id: task.id, status: 'active' });
    const again = await rpc('patch', { id: task.id, data: { status: 'done', updated_at: at } });
    assert.equal(again.card.expiresAt, at + day);
    at += day;
    await tick();
    assert.equal((await read(task.id)).status, 'archived');
}

async function testCompletionReplays() {
    const first = at;
    const done = (updated_at, run_id) => ({ status: 'done', updated_at, run_id });
    const task = { kind: 'task', ref: 'replay-task', title: '完成补报', type: 'Task',
        blocks: [{ type: 'text', text: '任务' }] };
    const { card: { id } } = await rpc('create', { ...task, data: done(first, 'A') });
    const report = async data => (await rpc('patch', { id, data })).card;
    const read = async () => (await rpc('list')).cards.find(card => card.id === id);
    assert.equal((await report(done(first - 1, 'A'))).expiresAt, first + day);
    at += day;
    await tick();
    assert.equal((await read()).status, 'archived');
    await rpc('patch', { id, status: 'active' });

    async function assertKept(data) {
        assert.equal((await report(data)).expiresAt, null);
        await tick();
        assert.equal((await read()).status, 'active');
    }
    for (const time of [first - 100, first - 1, first]) await assertKept(done(time, 'A'));
    await assertKept(done(first));
    await assertKept(done(undefined, 'A'));
    await report({ status: 'running' });
    await stop();
    await start();
    await assertKept(done(first - 1, 'A'));
    await rpc('delete', { id });
    const restored = (await rpc('create', { ...task, data: done(first - 1, 'A') })).card;
    assert.equal(restored.id, id);
    assert.equal(restored.expiresAt, null);
    await assertKept(done(first, 'A'));

    // A distinct execution can finish earlier. Replaying either execution
    // after a restart must still respect the highest recorded completion time.
    assert.equal((await report(done(first - 2, 'B'))).expiresAt, first - 2 + day);
    await tick();
    assert.equal((await read()).status, 'archived');
    await rpc('patch', { id, status: 'active' });
    await stop();
    await start();
    await assertKept(done(first - 1, 'B'));
    await assertKept(done(first, 'A'));
    const later = at;
    assert.equal((await report(done(later, 'B'))).expiresAt, later + day);
    at = later + day - 1;
    await tick();
    assert.equal((await read()).status, 'active');
    at++;
    await tick();
    assert.equal((await read()).status, 'archived');
}

async function testMainCardScope() {
    const base = { kind: 'doc', title: '主对话资料', blocks: [{ type: 'text', text: '内容' }] };
    const { card: main } = await rpc('create', base);
    const { card: archived } = await rpc('patch', { id: main.id, status: 'archived' });
    const cursor = archived.version;
    const noticeCount = notices.length;
    const projectId = 'project-1';
    let version = cursor;
    function seed(id, fields = {}) {
        stores.cards.register(id, { ...main, id, projectId, version: ++version, origin: { app: 'phone', ref: id }, ...fields });
    }
    seed('project-active', { buttons: [{ ...buttons[0], compose: false, targetSessionKey: mainSessionKey }] });
    seed('project-deleted', { status: 'deleted' });
    seed('project-expiring', { kind: 'reply', saved: false, expiresAt: at });
    seed('project-purged', { status: 'deleted', updatedAt: at - 30 * day });
    for (let i = 0; i < 50; i++) seed('project-archive-' + i, { status: 'archived', updatedAt: at + 1 });
    await stop();
    await start();
    const stored = id => stores.cards.entries().find(row => row.key === id).value;
    assert.equal(stored('project-expiring').status, 'archived');
    assert.equal(stored('project-purged').status, undefined);
    const { token } = await post('/space/api/display/pair/redeem', { invite: space.createInvite({}).invite });
    const display = await get('/space/api/display/state', token);
    assert.deepEqual(display.cards.find(c => c.id === 'project-active').buttons, [buttons[0]]);

    async function checkLists() {
        for (const params of [{}, { since: 0 }]) {
            const list = await rpc('list', params);
            assert.equal(list.version, cursor);
            assert.ok(list.cards.some(c => c.id === main.id));
            assert.ok(list.cards.every(c => !c.id.startsWith('project-')));
            assert.ok(list.removed.every(id => !id.startsWith('project-')));
        }
        assert.deepEqual(await rpc('list', { since: cursor }), { version: cursor, cards: [], removed: [] });
    }
    await checkLists();
    await stop();
    await start();
    await checkLists();
    const before = stores.cards.entries();
    const attempts = [
        ['create', { ...base, projectId }],
        ['create', { ...base, id: 'project-active' }],
        ...['project-active', 'project-deleted'].map(ref => ['create', { ...base, ref }]),
    ];
    for (const method of ['patch', 'delete']) {
        for (const id of ['project-active', 'project-deleted', 'project-purged']) {
            for (const expectedVersion of [stored(id).version, 0])
                attempts.push([method, { id, title: '越界修改', expectedVersion }]);
        }
    }
    for (const [method, params] of attempts)
        assert.deepEqual(await rpc(method, params, paired, 404), { status: 404 }, method);
    assert.deepEqual(stores.cards.entries(), before);
    assert.equal(notices.length, noticeCount);

    const { card } = await rpc('patch', { id: main.id, title: '主对话更新' });
    assert.deepEqual(notices.slice(noticeCount), [{ id: main.id, version: card.version }]);
    assert.deepEqual(await rpc('list', { since: cursor }), { version: card.version, cards: [card], removed: [] });
}

async function testEvalIsolation() {
    const run = 'hark-' + randomUUID(), other = 'hark-' + randomUUID();
    const fields = { kind: 'pinned', ref: 'shared-ref', title: '我的比赛', blocks: [{ type: 'text', text: '本题' }] };
    const { card: original } = await rpc('create', fields, owner);
    const call = (action, runId = run) => rpc('evalCards', { action, run: runId, fields }, owner);
    await rpc('evalCards', { action: 'clean', run }, owner, 403, () => false);
    await rpc('evalCards', { action: 'clean', run: 'phone' }, owner, 400);
    const noticeCount = notices.length;
    const { card: fixture } = await call('create');
    const { card: another } = await call('create', other);
    const runId = run.slice(5), cardHex = Buffer.from(fixture.id).toString('hex');
    const context = suffix => ({ senderIsOwner: true, sessionId: 'active', agentId: 'main', sessionKey: 'agent:main:vivic-eval:' + suffix });
    const testContext = context('case:' + runId);
    const edit = input => useTool('vivic_card', input, testContext);
    assert.deepEqual([...adminMethods].map(([name, method]) => [name, method.scope]), [['vivic.space.cards.evalCards', 'operator.admin']]);
    for (const tool of ['vivic_card', 'vivic_panel_refresh']) {
        assert.equal(tools.get(tool)(context('case:invalid')), null);
        assert.equal(tools.get(tool)({ ...testContext, senderIsOwner: false }), null);
        assert.equal(tools.get(tool)({ ...testContext, sessionId: 'stale' }), null);
    }
    for (const session of ['case:' + runId, 'clear-todo:' + runId + ':' + cardHex, 'edit-panel:' + runId + ':' + cardHex]) {
        await assert.rejects(useTool('vivic_card', { action: 'update', id: original.id, title: '越界', run: other }, context(session)), /卡片不存在/);
        assert.equal((await useTool('vivic_card', { ...fields, action: 'create' }, context(session))).id, fixture.id);
    }
    assert.deepEqual((await call('create')).card.id, fixture.id);
    assert.equal(new Set([original.id, fixture.id, another.id]).size, 3);
    for (const id of [original.id, another.id])
        await assert.rejects(edit({ action: 'update', id, title: '越界' }), /卡片不存在/);
    await edit({ action: 'update', id: fixture.id, title: '本题修改' });
    const { id: deleted } = await edit({ ...fields, ref: 'second', action: 'create' });
    await edit({ action: 'delete', id: deleted });
    const listed = (await call('list')).cards;
    assert.deepEqual(listed.map(c => c.id).sort(), [fixture.id, deleted].sort());
    assert.equal(listed.find(c => c.id === fixture.id).title, '本题修改');
    const tombstone = listed.find(c => c.id === deleted);
    assert.deepEqual(tombstone, { id: deleted, version: tombstone.version, status: 'deleted' });
    const { id: todo } = await edit({ action: 'create', kind: 'pinned', title: '隔离清单', type: 'TodoCard', refresh,
        data: { record: { displayProps: { items: [{ id: 'old', text: '旧条目', done: false }] } } },
        buttons: [{ kind: 'prompt', label: '查看', prompt: '查看清单', compose: false }] });
    const read = onRead;
    try {
        onRead = (source, agentId) => {
            assert.deepEqual(source, refresh.source);
            assert.equal(agentId, testContext.agentId);
            return Buffer.from('- [x] 只在本轮替换');
        };
        await assert.rejects(useTool('vivic_panel_refresh', { id: todo }), /没有可刷新的固定面板/);
        assert.equal((await useTool('vivic_panel_refresh', { id: todo }, testContext)).updated, true);
        const projected = (await call('list')).cards.find(card => card.id === todo);
        assert.deepEqual(projected.blocks[0].items.map(item => [item.title, item.done]), [['只在本轮替换', true]]);
        assert.equal(projected.buttons[0].targetSessionKey, mainSessionKey);
        assert.equal(projected.buttons[0].agentId, 'home');
        assert.equal(projected.refresh, undefined);
    } finally { onRead = read; }
    assert.ok(!(await rpc('list', { since: 0 })).cards.some(card => [fixture.id, deleted, another.id].includes(card.id)));
    assert.equal(notices.length, noticeCount);
    const { card: phone } = await rpc('patch', { id: original.id, title: '手机正常修改' }, owner);
    await stop();
    await start();
    const row = stores.evalCards.lookup(run + '/' + fixture.id);
    stores.evalCards.register(run + '/' + fixture.id, { ...row, title: '题外新版本', version: row.version + 1 });
    await assert.rejects(edit({ action: 'update', id: fixture.id, title: '旧请求' }), /版本已变更/);
    for (let i = 0; i < 2; i++) assert.deepEqual(await call('clean'), { conflicts: [fixture.id] });
    assert.equal(stores.evalCards.lookup(run + '/' + fixture.id).title, '题外新版本');
    assert.equal(stores.evalCards.lookup(run + '/' + deleted), undefined);
    assert.equal(stores.evalCards.lookup(other + '/' + another.id).version, another.version);
    assert.equal(stores.cards.lookup(original.id).version, phone.version);
    assert.equal(stores.cards.lookup(original.id).title, '手机正常修改');
    assert.deepEqual(await call('clean', other), { conflicts: [] });

    // A second writer advances the version between observation and conditional deletion.
    const { card: raced } = await call('create', other);
    const apply = stores.evalCards.compareAndApply.bind(stores.evalCards);
    stores.evalCards.compareAndApply = (key, comparison, intent) => {
        const current = stores.evalCards.lookup(key);
        stores.evalCards.register(key, { ...current, version: current.version + 1, title: '清理期间更新' });
        return apply(key, comparison, intent);
    };
    try { assert.deepEqual(await call('clean', other), { conflicts: [raced.id] }); }
    finally { stores.evalCards.compareAndApply = apply; }
    assert.equal(stores.evalCards.lookup(other + '/' + raced.id).title, '清理期间更新');
}

async function testPinnedBriefExpiry() {
    const brief = { kind: 'reply', title: '今日简报 · 12月12日 周六', pinned: true,
        blocks: [{ type: 'text', text: '今日安排' }] };
    const { card } = await rpc('create', brief);
    const { card: saved } = await rpc('create', { ...brief, saved: true });
    const { card: dynamic } = await rpc('create', { ...brief,
        refresh: { ...refresh, rhythm: 'none', source: { type: 'url', ref: 'https://example.org/' } } }, owner);
    const read = async id => (await rpc('list')).cards.find(c => c.id === id);
    at = card.expiresAt - 1;
    await tick();
    assert.equal((await read(card.id)).status, 'active');
    at++;
    await tick();
    assert.equal((await read(card.id)).status, 'archived');
    assert.equal((await read(saved.id)).status, 'active');
    assert.equal((await read(dynamic.id)).status, 'active');

    await rpc('patch', { id: card.id, status: 'active' });
    await rpc('patch', { id: saved.id, saved: false });
    await rpc('patch', { id: dynamic.id, refresh: null }, owner);
    await tick();
    assert.equal((await read(card.id)).status, 'active');
    assert.equal((await read(saved.id)).status, 'archived');
    assert.equal((await read(dynamic.id)).status, 'archived');
}

async function testRetention() {
    const blocks = [{ type: 'text', text: '保留内容' }];
    const make = async (kind, fields = {}) => (await rpc('create', { kind, title: kind, blocks, ...fields })).card;
    const task = (status, fields = {}) => make('task', { type: 'Task', data: { status }, ...fields });
    const reply = await make('reply'), pinned = await task('done', { pinned: true });
    const saved = await task('done', { saved: true });
    const doc = await make('doc', { saved: false }), fixed = await make('pinned');
    const running = await task('running'), waiting = await task('waiting'), failed = await task('failed');
    const cancelled = await task('cancelled'), later = await task('starting');
    const reopened = await task('done');
    const deleted = await make('doc');
    await rpc('delete', { id: deleted.id });
    const deletedAt = at;
    const status = async id => (await rpc('list')).cards.find(c => c.id === id)?.status;
    at += day / 2;
    const completed = await rpc('patch', { id: later.id, data: { status: 'done' } });
    assert.equal(completed.card.expiresAt, at + day);
    const imported = await task('done', { data: { status: 'done', updated_at: at - day / 2 } });
    assert.equal(imported.expiresAt, reply.expiresAt);
    await rpc('patch', { id: reopened.id, data: { status: 'waiting' } });
    at = reply.expiresAt - 1;
    await tick();
    assert.equal(await status(reply.id), 'active');
    const edited = await rpc('patch', { id: later.id, title: '补充说明', data: { status: 'done' } });
    assert.equal(edited.card.expiresAt, completed.card.expiresAt);
    at++;
    await tick();
    assert.equal(await status(reply.id), 'archived');
    assert.equal(await status(imported.id), 'archived');
    for (const card of [later, pinned, saved, doc, fixed, running, waiting, failed, cancelled, reopened])
        assert.equal(await status(card.id), 'active', card.title);

    // Simulate the existing store format (task rows written with no expiresAt)
    // and a deadline reached while the Gateway was offline.
    const legacy = await task('done');
    stores.cards.register(legacy.id, { ...legacy, expiresAt: null });
    await stop();
    at += day;
    await start();
    assert.equal(await status(later.id), 'archived');
    assert.equal(await status(legacy.id), 'archived');
    assert.equal(await status(pinned.id), 'active');
    assert.equal(await status(saved.id), 'active');
    assert.equal(await status(reopened.id), 'active');
    await rpc('patch', { id: pinned.id, pinned: false });
    await rpc('patch', { id: saved.id, saved: false });
    await tick();
    assert.equal(await status(pinned.id), 'archived');
    assert.equal(await status(saved.id), 'archived');

    at = deletedAt + 30 * day - 1;
    await tick();
    const binRow = () => stores.cards.entries().find(row => row.key === deleted.id).value;
    assert.equal(binRow().status, 'deleted');
    assert.deepEqual(binRow().blocks, blocks);
    const { version } = await rpc('list');
    at++;
    await tick();
    const removal = { id: deleted.id, version: version + 1 };
    assert.deepEqual(binRow(), removal);
    assert.deepEqual(notices.at(-1), removal);
    assert.deepEqual(await rpc('list', { since: version }), { version: removal.version, cards: [], removed: [deleted.id] });
    await tick();
    assert.deepEqual(await rpc('list', { since: removal.version }), { version: removal.version, cards: [], removed: [] });
}

const display = '/space/api/display';
async function testWithoutMarked() {
    registerHooks({ resolve(specifier, context, next) {
        if (specifier === 'marked') throw Object.assign(new Error('找不到 marked'), { code: 'ERR_MODULE_NOT_FOUND' });
        return next(specifier, context);
    } });
    assert.equal((await import('../index.js')).default.id, 'vivic-space');
    const warnings = [];
    await start({ ...console, warn: message => warnings.push(message) });
    const instruction = /marked.*plugins\/space.*npm ci --omit=dev/u;
    assert.ok(warnings.some(message => instruction.test(message)));
    const data = { record: { displayProps: { items: [{ id: 'keep', text: '已有待办', done: true }] } } };
    const { card } = await rpc('create', { kind: 'pinned', type: 'TodoCard', title: '缺依赖', data, refresh }, owner);
    onRead = () => Buffer.from('- [ ] 新待办');
    onComplete = assert.fail;
    const result = await useTool('vivic_panel_refresh', { id: card.id });
    assert.equal(result.refreshStatus, 'failed');
    assert.match(result.refreshError, instruction);
    const stored = stores.cards.entries().find(row => row.key === card.id).value;
    assert.deepEqual(stored.data, data);
    assert.equal(stored.refreshHash, undefined);
    assert.ok((await rpc('list')).cards.some(row => row.id === card.id));
    const updated = await rpc('patch', { id: card.id, title: '仍可使用' });
    assert.equal(updated.card.title, '仍可使用');
}

async function testSpace() {
    execFileSync(process.execPath, [fileURLToPath(import.meta.url), '--without-marked']);
    assert.equal(route.path, '/space');
    assert.equal(route.match, 'prefix');
    assert.equal(route.auth, 'plugin');
    assert.deepEqual([...methods].map(([name, method]) => [name, method.scope]), [
        ['vivic.space.cards.list', 'operator.read'], ['vivic.space.cards.create', 'operator.write'],
        ['vivic.space.cards.patch', 'operator.write'], ['vivic.space.cards.delete', 'operator.write'],
    ]);
    await get('/space/api/health', undefined, 503);
    await start();
    for (const path of ['/', '/display/', '/api/cards', '/api/core/cards', '/api/display/state', '/spaceman/']) {
        assert.equal((await request(path)).statusCode, 404, path);
    }
    const htmlResponse = await request('/space/');
    assert.equal(htmlResponse.statusCode, 200);
    const html = (await bytes(htmlResponse)).toString();
    assert.match(html, /<title>Vivic Space<\/title>/);
    assert.doesNotMatch(html, /\/display\/assets\//);
    const licenses = await request('/space/LICENSES.txt');
    assert.equal(licenses.statusCode, 200);
    assert.match((await bytes(licenses)).toString(), /SIL OPEN FONT LICENSE/i);
    const head = await request('/space/', { method: 'HEAD' });
    assert.equal(head.statusCode, 200);
    assert.equal(Number(head.headers['content-length']), Buffer.byteLength(html));
    assert.equal((await bytes(head)).length, 0);
    const assets = await readdir(new URL('../space/assets/', import.meta.url));
    const linked = [...html.matchAll(/(?:src|href)="(\/[^"]+)"/g)].map(match => match[1]);
    assert.ok(linked.length > 8);
    for (const path of linked) {
        assert.ok(path.startsWith('/space/assets/'), path);
        assert.ok(assets.includes(path.slice('/space/assets/'.length)), path);
    }
    for (const file of assets) {
        const path = '/space/assets/' + file;
        const res = await request(path);
        assert.equal(res.statusCode, 200, path);
        const buf = await bytes(res);
        assert.equal(Number(res.headers['content-length']), buf.length);
        if (file.endsWith('.css') || /^display-.*\.js$/.test(file)) {
            const source = buf.toString();
            assert.doesNotMatch(source, /\/display\/assets\//);
            for (const [, asset] of source.matchAll(/url\(\/space\/assets\/([\w.-]+)\)/g))
                assert.ok(assets.includes(asset), asset);
            if (file.endsWith('.js')) {
                assert.match(source, /`\/space\/api\/display\/pair\/start`/);
                assert.match(source, /`\/space\/api\/display\/pair\/poll`/);
                const helper = source.match(/function [\w$]+\([\w$]+,[\w$]+\)\{return \([^{};]*?\|\|"\/space"\)\+[\w$]+\}/)?.[0];
                assert.ok(helper, file + ' 必须使用本地接口前缀');
                const coreUrl = runInNewContext('(' + helper + ')');
                assert.equal(coreUrl('', '/api/display/events?ticket=t'), '/space/api/display/events?ticket=t');
                assert.equal(coreUrl('', '/api/cards'), '/space/api/cards');
                assert.equal(coreUrl('https://relay.invalid/core/', '/api/cards'), 'https://relay.invalid/core/api/cards');
            }
        } else {
            assert.deepEqual(buf, await readFile(new URL('../space/assets/' + file, import.meta.url)));
        }
    }
    assert.deepEqual(await get('/space/api/health'), { ok: true, app: 'vivicloud', version: '0.1.0' });
    assert.deepEqual(await get('/space/health'), { ok: true, app: 'vivicloud', version: '0.1.0', name: 'OpenClaw' });
    for (const path of [display + '/state', display + '/stream', display + '/events', '/space/api/cards', '/space/api/core/cards/stream'])
        await get(path, undefined, 401);
    await post(display + '/stream-token', {}, undefined, 401);
    await api(display + '/pair/start', { method: 'POST', raw: '{' }, 400);
    const offer = await post(display + '/pair/start');
    assert.match(offer.code, /^\d{6}$/);
    assert.match(offer.pollToken, /^[\da-f]{64}$/);
    assert.equal(offer.kind, 'display');
    assert.ok(offer.expiresAt > at);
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

    const cardEvent = await events('/space/api/core/cards/stream?since=0', token);
    assert.deepEqual(await cardEvent('ready'), { version: 0 });
    const remote = await events(display + '/stream', token);
    assert.deepEqual(await remote('state'), initial.state);
    assert.deepEqual(await remote('ready'), {});

    const blocks = [{ type: 'countdown', items: [{ label: '开幕', date: '2026-12-01' }] }];
    const created = await rpc('create', { title: '日程', kind: 'doc', blocks, pinned: true }, owner);
    const { id } = created.card;
    const card = await displayEvent('card');
    assert.match(id, /^c_[\w-]{12}$/);
    assert.deepEqual(card, {
        id, kind: 'doc', projectId: null, title: '日程', blocks: [{ type: 'countdown', items: [
            { label: '开幕', date: { at: new Date(2026, 11, 1, 23, 59).getTime(), allDay: true } },
        ] }], version: 1, refresh: null, stale: null, saved: true, pinned: true, status: 'active',
        origin: { app: 'phone', ref: null }, createdAt: card.createdAt, updatedAt: card.createdAt, expiresAt: null,
    });
    assert.deepEqual(created.card, card);
    assert.deepEqual(await cardEvent('card'), card);
    assert.deepEqual(await rpc('list'), { version: 1, cards: [card], removed: [] });
    assert.deepEqual((await board()).persistent, [id]);
    assert.deepEqual(await get('/space/api/core/cards', token), { version: 1, cards: [card], removed: [] });
    assert.deepEqual(await get('/space/api/cards', token), await get('/space/api/core/cards', token));
    await get('/space/api/core/cards?ids=' + id, token, 403);
    await get('/space/api/cards?since=x', token, 400);
    await post('/space/api/cards', {}, token, 403);
    await api('/space/api/core/cards/' + id, { method: 'PATCH', payload: { title: '越权修改' }, token }, 403);
    await api('/space/api/cards/' + id, { method: 'DELETE', token }, 403);
    const updated = await rpc('patch', { id, pinned: false, expectedVersion: card.version });
    assert.equal((await displayEvent('card')).pinned, false);
    assert.equal((await cardEvent('card')).version, 2);
    await assert.rejects(space.editCard({ action: 'update', id, title: '过期的修改', expectedVersion: 1 }));
    assert.deepEqual((await board()).persistent, []);
    for (const method of ['patch', 'delete']) {
        const conflict = await rpc(method, { id, expectedVersion: 1 }, paired, 409);
        assert.deepEqual(conflict.card, updated.card);
    }
    assert.deepEqual(await rpc('delete', { id, expectedVersion: 2 }), { removed: true });
    assert.deepEqual(await rpc('delete', { id }), { removed: false });
    await rpc('patch', { id, pinned: true }, paired, 404);
    assert.deepEqual(notices, [1, 2, 3].map(version => ({ id, version })));
    assert.equal(await displayEvent('removed'), id);
    // Vivic deletes native cards into the bin. Only permanent removal (purge)
    // produces an {id,version} removed frame on the generic cards stream.
    const tombstone = await cardEvent('card');
    assert.deepEqual(tombstone, { id, status: 'deleted', version: 3 });
    assert.deepEqual(await get('/space/api/cards?since=2', token), { version: 3, cards: [tombstone], removed: [] });
    const replay = await events('/space/api/cards/stream?since=2', token);
    assert.deepEqual(await rpc('list', { since: 2 }), await get('/space/api/cards?since=2', token));
    assert.deepEqual(await replay('card'), tombstone);
    assert.deepEqual(await replay('ready'), { version: 3 });

    const view = { mode: 'board', focus: null, cardIds: [] };
    assert.deepEqual(await post(display + '/view', view, token), { ok: true });
    await post(display + '/view', { ...view, extra: 1 }, token, 400);
    const record = { id: 'test', kind: 'display', route: '/display', isFatal: false, version: '1.2.0',
        timestamp: Date.now(), message: '检查', ua: 'selftest', webview: '', status: 200 };
    assert.deepEqual(await post(display + '/diagnostics', record, token), { ok: true });
    await post(display + '/diagnostics', { ...record, status: 600 }, token, 400);
    await post(display + '/diagnostics', { ...record, timestamp: Number.MAX_SAFE_INTEGER }, token, 400);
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
    assert.match(webRes.headers['set-cookie'][0], /Path=\/space\/api\/display\/web-session;.*HttpOnly; SameSite=Strict/);
    assert.match(webGrant.token, /^[\da-f]{64}$/);
    await get(display + '/state', webGrant.token);

    const saved = await space.editCard({ action: 'create', kind: 'pinned', title: '重启检查', blocks: [{ type: 'text', text: '保留' }] });
    const last = await board();
    await stop();
    await start();
    assert.equal(notices.at(-1).id, saved.id);
    const restored = await board();
    assert.notEqual(restored.epoch, last.epoch);
    assert.deepEqual(restored.cards, last.cards);
    assert.deepEqual(restored.persistent, [saved.id]);
    assert.equal(restored.version, last.version);
    await stop();

    // The startup sweep after 30 days is the native card's permanent removal.
    at += 31 * day;
    await start();
    const purged = await events('/space/api/cards/stream?since=' + last.version, token);
    assert.deepEqual(await purged('removed'), { id, version: last.version + 1 });
    assert.deepEqual(await purged('ready'), { version: last.version + 1 });
    assert.deepEqual(await get('/space/api/core/cards?since=' + last.version, token),
        { version: last.version + 1, cards: [], removed: [id] });
    await get(display + '/state', webGrant.token, 401);
    assert.deepEqual(await rpc('list', { since: last.version }), { version: last.version + 1, cards: [], removed: [id] });
    assert.deepEqual(notices.at(-1), { id, version: last.version + 1 });
    await testMethodInputs();
    await testRetention();
    await testPinnedBriefExpiry();
    await testCardFields();
    await testManualUnarchive();
    await testCompletionReplays();
    await testMainCardScope();
    await testPanelFields();
    await testMemoryBoundary();
    await testFileSourceBinding();
    await testPanelWriteAuthority();
    await testRefreshEngine();
    await testRefreshTimezone();
    await testEditableChecklistIds();
    await testChecklistWrites();
    await testMarkdownRefresh();
    await testWebChecklistReads();
    await testHourlyWeek();
    await testTimestampBounds();
    await testEvalIsolation();
    // This fixture deliberately retains corrupt records and verifies their startup warnings.
    await testInvalidStoredCards();
    assert.deepEqual(history, []);
    console.log('大屏路由、静态资源、配对、事件流、卡片字段与去留、网关和工具写入权限、按钮草稿、面板只读、待办全文、无会话刷新、跨时区调度、哈希去重、立即刷新、失败保旧和重启持久化通过。');
}

try {
    if (process.argv.includes('--without-marked')) await testWithoutMarked();
    else await testSpace();
} finally {
    try { await stop(); }
    finally { await rm(directory, { recursive: true, force: true }); }
}
