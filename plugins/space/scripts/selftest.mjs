import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { join } from 'node:path';
import { duplexPair } from 'node:stream';
import { runInNewContext } from 'node:vm';
import { migrateLegacyTodoCard } from '../lib/cards.js';
import { registerSpaceGateway } from '../lib/gateway.js';
import { createRefreshHost } from '../lib/refresh-host.js';
import { registerSpaceTools } from '../lib/tools.js';
import { localStores } from '../lib/storage.js';

const directory = await mkdtemp(join(process.cwd(), '.vivic-selftest-'));
const sockets = new Set();
const methods = new Map(), notices = [];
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
let onComplete, onRead;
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
const pluginApi = {
    registerService(value) { service = value; },
    registerHttpRoute(value) { assert.equal(route, undefined); route = value; },
    registerGatewayMethod(name, handler, options) {
        assert.ok(!methods.has(name));
        methods.set(name, { handler, ...options });
    },
    registerTool(tool, options) { tools.set(options?.name ?? tool.name, tool); },
    runtime: {
        config: { current: () => config },
        state: { openKeyedStoreV2: ({ namespace }) => stores[namespace] },
        agent: { resolveAgentTimeoutMs: () => 30_000, resolveAgentWorkspaceDir: (cfg, id) => cfg.agents.entries[id]?.workspace ?? directory },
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
    return { ...host, readSource: (...args) => (onRead ?? host.readSource)(...args) };
});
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
    const method = methods.get('vivic.space.cards.' + name);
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
        assert.doesNotMatch(JSON.stringify(value), /memory\/todos\.md|private-key|8443|private\/data|secret-value|private-fragment/);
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
    assert.equal(deleted.refresh, null);
    for (const key of ['sources', 'buttons', 'refreshedAt', 'refreshCheckedAt', 'refreshStatus']) assert.ok(!(key in deleted));
    await rpc('create', base, paired, 403);
    const { card: restored } = await rpc('create', { kind: 'pinned', title: '恢复', blocks: panelBlocks, ref: base.ref });
    assert.equal(restored.id, card.id);
    assert.deepEqual(checkPublic(restored).sources, changed.sources);
    assert.deepEqual(stored().refresh, url);
    const { card: badges } = await rpc('patch', { id: card.id, sources: [{ brand: signed.replace('https://', 'https://reader:private-key@'), label: refresh.source.ref }] });
    assert.deepEqual(checkPublic(badges).sources, [{ brand: 'feed.example.org', label: '记忆文件' }]);
    await rpc('patch', { id: card.id, refresh: null }, owner);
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
    const base = { kind: 'pinned', title: '权限检查', blocks: panelBlocks, buttons: direct };
    const ownerContext = { senderIsOwner: true, agentId: 'planner' };
    const guestContext = { senderIsOwner: false, agentId: 'guest' };
    const write = (action, input, context) => useTool('vivic_card', { ...input, action }, context);
    const stored = id => stores.cards.entries().find(row => row.key === id).value;
    const forbidden = { status: 403, message: /只有所有者.*来源和用途/ };
    for (const context of [guestContext, {}, { senderIsOwner: 'true' }])
        await assert.rejects(write('create', { ...base, refresh, senderIsOwner: true }, context), forbidden);
    const { id } = await write('create', { ...base, refresh, ref: 'owner-panel' }, ownerContext);
    assert.deepEqual(stored(id).buttons, direct);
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
    assert.deepEqual(stored(id).buttons, direct);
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
    await rpc('patch', { id, buttons: direct }, owner);
    assert.deepEqual(stored(id).buttons, direct);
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
            createHash('sha256').update('第一版\n只给所有者的备注').digest('hex'));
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
        assert.equal(runs, 2);
        await writeFile(path, '第二版');
        const results = await Promise.all([immediate(), immediate()]);
        assert.equal(results.filter(r => r.updated).length, 1);
        assert.equal(runs, 3);
        assert.equal((await read()).blocks[0].text, '第二版');
        const secondApplied = at;
        const beforeDenial = stores.cards.entries().find(row => row.key === id).value;
        config.agents.entries.planner.utilityModel.primary = 'cloud/blocked';
        await writeFile(path, '这段内容不能发送给云端');
        const denied = await immediate();
        assert.equal(denied.refreshStatus, 'failed');
        assert.match(denied.refreshError, /模型许可名单/);
        assert.equal(denied.updated, false);
        assert.equal(runs, 3);
        const afterDenial = stores.cards.entries().find(row => row.key === id).value;
        assert.deepEqual(afterDenial.blocks, beforeDenial.blocks);
        assert.equal(afterDenial.refreshHash, beforeDenial.refreshHash);
        assert.equal(afterDenial.refreshedAt, secondApplied);
        assert.equal((await read()).refreshError, denied.refreshError);
        config.agents.entries.planner.utilityModel.primary = 'local/panel';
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
        assert.equal(runs, 3);
        at += 60_000;
        outcome = '429 quota exhausted';
        await panelTick();
        assert.equal(runs, 4);
        let current = await read();
        assert.equal(current.refreshStatus, 'limited');
        assert.equal(current.refreshCheckedAt, at);
        assert.equal(current.refreshedAt, secondApplied);
        assert.equal(current.blocks[0].text, '第二版');
        for (const error of ['invalid-json', 'invalid-block', 'invalid-done', 'extra-field', 'stopped']) {
            outcome = error;
            assert.equal((await immediate()).refreshStatus, 'failed');
            const old = await read();
            assert.equal(old.blocks[0].text, '第二版');
            assert.deepEqual(old.data, base.data);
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
    const refreshWith = async (source, response) => {
        onRead = () => Buffer.from(source);
        onComplete = ({ systemPrompt, messages }) => {
            assert.deepEqual(Object.keys(JSON.parse(messages[0].content)).sort(), ['content', 'title', 'use']);
            assert.match(systemPrompt, /完整的 items/);
            return modelText(JSON.stringify(response));
        };
        return useTool('vivic_panel_refresh', { id });
    };
    const items = edited.record.displayProps.items;
    const fromSource = items.map(({ id, text, done }) => ({ id, text, done }));
    assert.equal((await refreshWith(JSON.stringify(fromSource), { items: fromSource })).updated, false);
    assert.equal((await refreshWith(JSON.stringify({ title: '新标题', items: fromSource }), { title: '新标题', items: fromSource })).updated, true);
    assert.deepEqual((await read()).data, edited);
    for (const response of [{ blocks: projected }, { items: [{ id: 'a', title: '简称', done: false }] }])
        assert.equal((await refreshWith('简称不能覆盖全文', response)).refreshStatus, 'failed');
    assert.deepEqual((await read()).data, edited);
    const newItems = [{ id: 'c', text: '新增', done: false }, { ...fromSource[1], done: false }];
    assert.equal((await refreshWith(JSON.stringify(newItems), { items: newItems })).updated, true);
    const refreshed = await read();
    assert.deepEqual(refreshed.data, detail([newItems[0], { ...items[1], done: false }]));
    assert.deepEqual(refreshed.blocks[0].items.map(i => i.id), ['c', 'a']);
    const snapshot = await get('/space/api/display/state', token);
    assert.deepEqual(snapshot.cards.find(c => c.id === id), refreshed);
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

    const ref = 'restore-todo';
    const { card: original } = await rpc('create', { ...base, ref, refresh }, owner);
    await rpc('delete', { id: original.id });
    await rpc('create', { ...base, ref, data: edited }, paired, 403);
    const { card: restored } = await rpc('create', { kind: 'task', title: '恢复', ref });
    assert.deepEqual(restored.blocks, original.blocks);
    assert.deepEqual(restored.data, base.data);
    await rpc('delete', { id: restored.id });
    await rpc('delete', { id });
}

async function testTodoRefreshIdentity() {
    const text = '这两项待办在大屏上有相同的简称'.repeat(4);
    const a = { id: 'a', text: text + '甲', done: false, note: '带原件', assignee: '小李' };
    const b = { id: 'b', text: text + '乙', done: false, note: '带复印件' };
    const data = { record: { displayProps: { items: [a, b] } } };
    const { card } = await rpc('create', { kind: 'pinned', title: '交接', type: 'TodoCard', data, refresh }, owner);
    const { id } = card;
    const stored = () => stores.cards.entries().find(row => row.key === id).value;
    const read = async () => (await rpc('list')).cards.find(row => row.id === id);
    const immediate = (source, items, title) => {
        onRead = () => Buffer.from(source);
        onComplete = () => modelText(JSON.stringify({ items, title }));
        return useTool('vivic_panel_refresh', { id });
    };
    const source = '- [ ] ' + b.text + '\n- [x] ' + a.text;
    const items = [{ id: 'row1', text: b.text, done: false }, { id: 'row2', text: a.text, done: true }];
    assert.equal((await immediate(source, items)).refreshStatus, 'ok');
    const expected = [b, { ...a, done: true }];
    assert.deepEqual((await read()).data.record.displayProps.items, expected);
    await stop();
    await start();
    const before = stored();
    for (const [input, response] of [
        [source + '\n', [items[0]]],
        [source + '\n', [{ ...items[0], done: true }, items[1]]],
        [source + '\n', [items[0], { ...items[1], done: false }]],
        [source + '\n', [...items, { id: 'extra', text: '来源中没有', done: false }]],
        [source + '\n', [items[0], { ...items[1], text: a.text.slice(0, 40) }]],
        [source + '\n', [{ ...items[0], id: 'a' }, items[1]]],
        [source + '\n', [items[0], { ...items[1], text: b.text }]],
        [source + '\n', [items[0], { ...items[1], text: '编号和全文都变了' }]],
        ['# 交接\r\n  * [ ] ' + b.text, []],
        ['+ [X] ' + a.text, []],
        ['> 1. [x] ' + a.text, []],
        [source + '\n', []],
    ]) {
        at += 1_000;
        const failed = await immediate(input, response, '不应写入');
        assert.equal(failed.refreshStatus, 'failed');
        assert.match(failed.refreshError, /无法确认/);
        assert.equal(failed.updated, false);
        const after = stored();
        for (const key of ['data', 'blocks', 'title', 'refreshHash', 'refreshTodoIds', 'refreshedAt', 'updatedAt'])
            assert.deepEqual(after[key], before[key], key);
    }
    assert.equal((await immediate(source + '\n', items)).refreshStatus, 'ok');
    assert.deepEqual((await read()).data.record.displayProps.items, expected);
    const reordered = ['# 待办', '* [X] ' + a.text, '> 1. [ ] ' + b.text, '~~~', '- [ ] 示例', '~~~'].join('\r\n');
    assert.equal((await immediate(reordered, items)).refreshStatus, 'ok');
    assert.deepEqual((await read()).data.record.displayProps.items, expected);

    const numbered = items.map((item, i) => ({ ...item, id: 'source-' + i }));
    assert.equal((await immediate(JSON.stringify(numbered), items)).updated, false);
    await stop();
    await start();
    numbered[0].text = '来源有编号，改了全文';
    assert.equal((await immediate(JSON.stringify(numbered), numbered)).refreshStatus, 'ok');
    const renamed = await read();
    assert.deepEqual(renamed.data.record.displayProps.items, [{ ...b, text: numbered[0].text }, expected[1]]);
    assert.ok(!('refreshTodoIds' in renamed));
    // A new source ID happens to equal an existing card-local ID.
    const reused = [{ ...numbered[0], id: b.id, text: '另一个来源条目' }, numbered[1]];
    assert.equal((await immediate(JSON.stringify(reused), reused)).refreshStatus, 'failed');
    assert.deepEqual((await read()).data, renamed.data);
    assert.equal((await immediate('暂无待办。以下只是格式示例：\n~~~markdown\n- [ ] 示例\n~~~', [])).refreshStatus, 'ok');
    assert.deepEqual((await read()).data.record.displayProps.items, []);
    const repeated = '- [ ] 复核\n* [x] 复核';
    const repeatedItems = [{ id: 'first', text: '复核', done: false }, { id: 'second', text: '复核', done: true }];
    assert.equal((await immediate(repeated, repeatedItems.slice(0, 1))).refreshStatus, 'failed');
    assert.equal((await immediate(repeated, repeatedItems.map(item => ({ ...item, done: true })))).refreshStatus, 'failed');
    assert.equal((await immediate(repeated, repeatedItems)).refreshStatus, 'ok');
    assert.deepEqual((await read()).data.record.displayProps.items, repeatedItems);
    await rpc('delete', { id });
}

async function testInvalidStoredCards() {
    await tick();
    const { card } = await rpc('create', { kind: 'reply', title: '正常卡', blocks: [{ type: 'text', text: '保留' }] });
    const due = { ...card, id: 'good-due', expiresAt: at, version: card.version + 1 };
    const bad = { ...due, id: 'bad-todo', type: 'TodoCard', blocks: [{ type: 'list', items: [{ title: ' ', done: true }] }],
        version: due.version + 1 };
    stores.cards.register(due.id, due);
    stores.cards.register(bad.id, bad);
    stores.cards.register('bad-version', { ...card, id: 'bad-version', version: '无效' });
    stores.cards.register('bad-date', { ...due, id: 'bad-date', updatedAt: { toString: null } });
    await stop();
    const warnings = [];
    await start({ ...console, warn: message => warnings.push(message) });
    assert.deepEqual(warnings.sort(), ['跳过格式无效的卡片 bad-date', '跳过格式无效的卡片 bad-todo', '跳过格式无效的卡片 bad-version']);
    assert.deepEqual(stores.cards.entries().find(row => row.key === bad.id).value, bad);
    const archived = { ...due, status: 'archived', updatedAt: at, version: bad.version + 1 };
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

async function testNumberedTodoRefresh() {
    const a = { id: '1', text: '准备旧材料', done: false };
    const b = { id: '2', text: '联系财务', done: true };
    const details = [{ ...a, note: '附旧合同', assignee: '小张', due: '2027-03-01' }, { ...b, note: '带原件' }];
    const config = { ...refresh, rhythm: 'none', source: { type: 'url', ref: 'https://example.org/old' } };
    const { card } = await rpc('create', { kind: 'pinned', title: '交接', type: 'TodoCard',
        data: { record: { displayProps: { items: details } } }, refresh: config }, owner);
    const { id } = card;
    const stored = () => stores.cards.entries().find(row => row.key === id).value;
    let calls = 0;
    const run = (source, items, title) => {
        onRead = () => Buffer.from(typeof source === 'string' ? source : JSON.stringify(source));
        onComplete = () => { calls++; return modelText(JSON.stringify({ items, title })); };
        at += 1_000;
        return useTool('vivic_panel_refresh', { id });
    };
    const reject = async (source, items) => {
        const before = stored();
        const result = await run(source, items, '不应保存');
        assert.equal(result.refreshStatus, 'failed');
        assert.equal(result.updated, false);
        const after = stored();
        assert.equal(after.refreshStatus, 'failed');
        for (const key of ['title', 'data', 'blocks', 'refreshHash', 'refreshTodoIds', 'refreshedAt', 'updatedAt'])
            assert.deepEqual(after[key], before[key], key);
        return result;
    };
    await reject([a, b], []); // No bindings yet.
    assert.equal((await run([a, b], [a, b])).refreshStatus, 'ok');
    const checked = [{ ...a, done: true }, b];
    // Compare the source flag even when the model renumbers an item and only its text matches.
    const wrongCheck = await reject({ items: [a, b] }, [{ ...a, id: 'model-1', done: true }, b]);
    assert.match(wrongCheck.refreshError, /无法确认/);
    const wrongUncheck = await reject(checked, [a, b]);
    assert.match(wrongUncheck.refreshError, /无法确认/);
    await reject(checked, checked.slice(0, 1));
    await reject([a, { id: b.id, title: b.text }], [a]);
    await reject([a, { text: a.text }, b], [{ ...a, id: 'unnumbered' }, b]);
    await reject(checked, [checked[0], { ...b, id: 'extra', text: '捏造的条目' }]);
    for (const field of ['note', 'assignee', 'due', 'unexpected'])
        await reject(checked, [{ ...checked[0], [field]: '模型写入' }, b]);
    const beforeRetry = calls;
    assert.equal((await run(checked, checked)).refreshStatus, 'ok');
    assert.equal(calls, beforeRetry + 1);
    assert.deepEqual(stored().data.record.displayProps.items, [{ ...details[0], done: true }, details[1]]);

    const sameTitles = [b, { ...checked[0], text: b.text }];
    assert.equal((await run(sameTitles, sameTitles)).refreshStatus, 'ok');
    assert.deepEqual(stored().data.record.displayProps.items, [details[1], { ...details[0], done: true, text: b.text }]);

    const next = { ...config, source: { type: 'url', ref: 'https://example.org/new' } };
    await rpc('patch', { id, refresh: next }, owner);
    await stop();
    await start();
    const replacements = [{ ...a, text: '核对新发票' }, b]; // Even an identical ID and title belong to the new source.
    await reject('- [ ] 核对新发票', []);
    await reject(replacements, [b]);
    assert.equal((await run(replacements, replacements)).refreshStatus, 'ok');
    assert.deepEqual(stored().data.record.displayProps.items, replacements);
    const unspecified = [{ id: a.id, text: replacements[0].text }, { ...b, done: 'false' }];
    assert.equal((await run(unspecified, replacements)).refreshStatus, 'ok');
    await rpc('delete', { id });
}

async function testLegacyTodoMigration() {
    const text = '需要保存到详情里的完整说明'.repeat(5);
    const extra = [{ type: 'text', text: '交接说明' }, { type: 'list', ordered: true, items: [{ title: '第一步' }] }];
    const { card } = await rpc('create', { kind: 'doc', title: '主线待办', blocks: extra });
    const lists = [
        { type: 'list', items: [{ id: 'b', title: '乙', tag: '今天', done: false }] },
        { type: 'list', items: [{ id: 'check_main', title: text.slice(0, 39) + '…', done: true }] },
    ];
    const original = [{ text, assignee: '小张', note: '完整备注' }, { id: 'b', text: '乙', done: true }];
    const blocks = [lists[0], extra[0], lists[1], extra[1]];
    const cached = [{ type: 'list', items: [{ id: 'b', title: '乙', done: true }] }, extra[0], lists[1], extra[1]];
    const record = { layout: { width: 400 }, displayProps: { title: '完整详情', items: original, blocks: cached } };
    const legacy = { ...card, type: 'TodoCard', data: { record, status: 'running' }, blocks };
    const expected = [{ ...original[0], id: 'check_main', done: true }, { ...original[1], tag: '今天', done: false }];
    const migrated = migrateLegacyTodoCard(legacy);
    assert.deepEqual(migrated.data, { ...legacy.data, record: { ...record, displayProps: { title: '完整详情', items: expected } } });
    assert.deepEqual(migrated.blocks, extra);
    assert.equal(migrateLegacyTodoCard(migrated), migrated);
    assert.equal(legacy.blocks.length, 4);
    assert.ok(!Object.hasOwn(original[0], 'id'));
    stores.cards.register(card.id, legacy);
    await stop();
    await start();
    const read = async () => (await rpc('list')).cards.find(row => row.id === card.id);
    const stored = () => stores.cards.entries().find(row => row.key === card.id).value;
    const persisted = stored();
    assert.ok(persisted.version > legacy.version);
    assert.deepEqual(persisted, { ...migrated, version: persisted.version });
    const visible = await read();
    assert.deepEqual(visible.blocks.slice(1), extra);
    assert.deepEqual(visible.blocks[0].items.map(({ id, done }) => [id, done]), [['check_main', true], ['b', false]]);
    assert.deepEqual((await rpc('list', { since: legacy.version })).cards.find(row => row.id === card.id), visible);
    await stop();
    await start();
    assert.deepEqual(stored(), persisted);
    assert.deepEqual(await read(), visible);
}

async function testLegacyTodoItemFormats() {
    const full = '采购材料时需要保存的完整说明'.repeat(6);
    const extra = { type: 'text', text: '交接说明' };
    const fixtures = [
        {
            data: { items: ['买牛奶', full], owner: '小张' },
            rows: [{ id: 'long', title: full.slice(0, 39) + '…', done: false }, { title: '买牛奶', done: true }],
            expected: [{ text: '买牛奶', done: true }, { id: 'long', text: full, done: false }],
        },
        {
            data: { items: [{ id: 'file', text: full, assignee: '小李', done: false }, { title: '签收', note: '带原件', done: true }] },
            rows: [{ title: '签收', done: false }, { id: 'file', title: '材料', done: true }],
            expected: [{ id: 'file', text: full, assignee: '小李', done: true }, { text: '签收', note: '带原件', done: false }],
        },
        {
            rows: [{ title: '同名', done: true }, { id: 'legacy_1', title: '同名', done: false }, { title: full, note: '保留' }],
            expected: [{ text: '同名', done: true }, { id: 'legacy_1', text: '同名', done: false }, { text: full, note: '保留', done: false }],
        },
        { data: { items: ['仅详情'] }, expected: [{ text: '仅详情', done: false }] },
    ];
    const { card: base } = await rpc('create', { kind: 'doc', title: '旧待办', blocks: [extra] });
    const originals = fixtures.map(({ data, rows }, i) => ({
        ...base, id: 'legacy-format-' + i, version: base.version + i + 1, type: 'TodoCard',
        ...(data && { data }), blocks: [...(rows ? [{ type: 'list', items: rows }] : []), extra],
    }));
    for (const card of originals) stores.cards.register(card.id, card);
    await stop();
    await start();
    const snapshot = await rpc('list');
    const delta = await rpc('list', { since: originals.at(-1).version });
    for (const [i, original] of originals.entries()) {
        const card = snapshot.cards.find(row => row.id === original.id);
        assert.ok(card, original.id);
        const items = card.data.record.displayProps.items;
        assert.equal(items.length, fixtures[i].expected.length);
        assert.equal(new Set(items.map(item => item.id)).size, items.length);
        for (const [j, item] of items.entries()) {
            assert.match(item.id, /^[A-Za-z0-9_-]{1,64}$/);
            assert.partialDeepStrictEqual(item, fixtures[i].expected[j]);
        }
        assert.ok(!Object.hasOwn(card.data, 'items'));
        assert.equal(card.data.owner, original.data?.owner);
        assert.deepEqual(delta.cards.find(row => row.id === original.id), card);
        const persisted = stores.cards.entries().find(row => row.key === original.id).value;
        assert.deepEqual(persisted.blocks, [extra]);
        assert.deepEqual(migrateLegacyTodoCard(original), { ...persisted, version: original.version });
    }
    await stop();
    await start();
    assert.deepEqual(await rpc('list'), snapshot);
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
    seed('project-active');
    seed('project-deleted', { status: 'deleted' });
    seed('project-expiring', { kind: 'reply', saved: false, expiresAt: at });
    seed('project-purged', { status: 'deleted', updatedAt: at - 30 * day });
    for (let i = 0; i < 50; i++) seed('project-archive-' + i, { status: 'archived', updatedAt: at + 1 });
    await stop();
    await start();
    const stored = id => stores.cards.entries().find(row => row.key === id).value;
    assert.equal(stored('project-expiring').status, 'archived');
    assert.equal(stored('project-purged').status, undefined);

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

async function testRetention() {
    const blocks = [{ type: 'text', text: '保留内容' }];
    const make = async (kind, fields = {}) => (await rpc('create', { kind, title: kind, blocks, ...fields })).card;
    const task = (status, fields = {}) => make('task', { type: 'Task', data: { status }, ...fields });
    const reply = await make('reply'), pinned = await make('reply', { pinned: true });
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
try {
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
    assert.deepEqual(tombstone, { ...card, title: '', blocks: [], pinned: false, status: 'deleted', version: 3, updatedAt: tombstone.updatedAt });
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
    await testCardFields();
    await testManualUnarchive();
    await testCompletionReplays();
    await testMainCardScope();
    await testPanelFields();
    await testMemoryBoundary();
    await testFileSourceBinding();
    await testPanelWriteAuthority();
    await testRefreshEngine();
    await testChecklistWrites();
    await testTodoRefreshIdentity();
    await testNumberedTodoRefresh();
    await testLegacyTodoMigration();
    await testLegacyTodoItemFormats();
    await testHourlyWeek();
    await testInvalidStoredCards();
    assert.deepEqual(history, []);
    console.log('大屏路由、静态资源、配对、事件流、卡片字段与去留、网关和工具写入权限、按钮草稿、面板只读、待办全文、无会话刷新、跨时区调度、哈希去重、立即刷新、失败保旧和重启持久化通过。');
} finally {
    try { await stop(); }
    finally { await rm(directory, { recursive: true, force: true }); }
}
