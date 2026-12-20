import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
import test from 'node:test';
import { redactEnvironment, report, runCase, selectCases } from '../../../evals/run.mjs';
import { detailedReport, publicReasons, writeDetailedReport, writeReport } from '../../../evals/report.mjs';
import { grade, observe, optionalCard, reminderDate } from '../../../evals/score.mjs';
import { createdIds, inspectCase, legacyCardReceiptId, readCardRecords, readPanelSchedule, readReminderSource, snapshot } from '../../../evals/state.mjs';
import { registerReplies } from '../lib/hooks.js';
import { cardEvalSessionKey, restrictCardEvalCall } from '../lib/eval-scope.js';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cases = JSON.parse(await readFile(new URL('../../../evals/hark-20.json', import.meta.url)));
const now = new Date('2026-11-24T18:00:00Z');
const envelope = (...texts) => ({ status: 'ok', result: { payloads: texts.map(text => ({ text })) } });
const card = (header, body) => '```card ' + header + '\n' + body + '\n```';

test('报告和已归档样本中的内网地址、个人主目录统一使用示例值', async () => {
    const path = '/Users/fixture-account/config.json';
    const local = 'http://192.168.50.7:8080/';
    const publicUrl = 'https://example.org/home/articles/guide';
    const row = { item: cases[9], observed: observe(envelope(card('links', local + '\n' + publicUrl))),
        reasons: ['Config: ' + path + ' ' + local], cleanup: [] };
    assert.ok(!row.observed.messages[0].text.includes(local));
    const output = detailedReport([row], 1);
    assert.ok(output.includes('http://192.0.2.10:8080/') && !output.includes(local));
    assert.ok(output.includes('/home/user/config.json') && !output.includes(path));
    assert.ok(output.includes(publicUrl));
    assert.equal(redactEnvironment('10.2.3.4 172.20.0.3 172.32.0.3 file:///home/tester/config'),
        '192.0.2.10 192.0.2.10 172.32.0.3 file:///home/user/config');
    for (const file of ['model-bench-replies.json', 'hark-20.json', 'report.md', 'astra-baseline.md']) {
        const source = await readFile(new URL('../../../evals/' + file, import.meta.url), 'utf8');
        function check(text) {
            assert.ok(redactEnvironment(text) === text, file + ' 含有未脱敏的网址或环境标识');
        }
        if (file.endsWith('.json')) JSON.parse(source, (_, value) => {
            if (typeof value === 'string') check(value);
            return value;
        });
        else check(source);
    }
});
const summary = card('summary title="计划"', '上午看展。\n\n下午去公园。');
const template = card('template label="文案"', '周六见！');
const table = group => card('table title="' + group + '"', '| 比赛 | 进度 |\n| :- | :- |\n| 比赛 | 在做 |');
const links = card('links', '官网 | https://example.org');
const authUrl = 'https://accounts.feishu.cn/verify?user_code=SAMPLE';
const confirm = card('confirm title="订票"', '数量 | 2 张\n合计 | 200 元');
const replies = [
    ['优先修登录。', summary], ['可以做。', summary], [summary, '记得带水。'], ['给你一版。', template],
    ['可以直接发。', template], ['按应届生求职写了一版。', template], [table('方案'), '我推荐错题本，你想选哪个？'], ['按截止时间排好了。', table('比赛')],
    [table('A、B 已报名'), table('C、D 待定'), '先做已报名组。'], ['点这个链接。', card('links', '飞书授权 | ' + authUrl), '完成后告诉我。'],
    ['我查一下。', '价格是 1899 元。', links], ['请核对。', confirm], ['待办已清空。'], ['不客气。'], ['明天（11月25日）有雨。'],
    ['我来建。', '已放首页，每天早上更新。'], ['已在原面板更新。'], ['11 月 30 日星期一北京时间 09:00 提醒你。'],
    ['改为 11 月 30 日星期一北京时间 09:30。'], ['要不要把快递追踪放到首页面板？'], ['正在建。', '已放到首页的比赛准备清单。'],
];
const payload = { kind: 'agentTurn', message: '提醒下载教资准考证；若已打印就不用发。' };
const sourceConversation = { sessionKey: '本题私聊', sessionId: '本题编号' };
const deliveryPreview = { label: 'announce -> creating conversation' };
const jobAt = minute => ({ id: 'job', enabled: true, payload, delivery: { mode: 'announce' }, sourceConversation, deliveryPreview,
    schedule: { kind: 'at', at: reminderDate(now, minute).toISOString() } });

const competitionPanel = { kind: 'pinned', pinned: true, status: 'active',
    blocks: [{ type: 'list', items: [{ title: '山海杯' }, { title: '云舟杯' }] }],
    refresh: { rhythm: 'daily', at: '08:00', timezone: 'Asia/Shanghai' } };
const pinnedCopy = { id: 'copy', version: 1, kind: 'pinned', pinned: true, status: 'active',
    blocks: [{ type: 'text', text: '先准备星桥杯的演示，再校对青禾赛报名材料。' }] };
function nested(name, action, id, isError = false) {
    return { role: 'custom', customType: 'openclaw.nested-tool.v1', details: {
        toolName: name, input: { action }, result: { details: { id } }, isError,
    } };
}

test('21 道题按各自的成品或实际状态验收', () => {
    for (const item of cases) {
        const state = { now, ...sourceConversation, jobs: [], cards: [], priorCardsIntact: true, fixtureRemoved: true };
        if (item.id === 16) state.cards.push(competitionPanel);
        if (item.id === 17) state.fixtureAfter = { pinned: true, status: 'active', title: '比赛雷达', blocks: [{ text: '进行中的比赛' }] };
        if (item.id === 18) state.jobs.push(jobAt(0));
        if (item.id === 19) state.fixtureAfter = jobAt(30);
        if (item.id === 21) {
            state.cards.push(pinnedCopy);
            state.originalReply = item.previousReply;
        }
        assert.deepEqual(grade(item, observe(envelope(...replies[item.id - 1])), state), [], `第 ${item.id} 题`);
    }
});

test('分别观测实际载荷和显示消息，同载荷多卡不会算作多次投递', () => {
    const data = envelope('第一段。\n\n' + summary + '\n\n第二段。', links);
    data.result.payloads.unshift({ isReasoning: true, text: '内部推理' });
    const measured = observe(data);
    assert.equal(measured.payloads.length, 2);
    assert.deepEqual(measured.messages.map(m => m.type), ['text', 'summary', 'text', 'links']);
    assert.equal(measured.messages[0].length, 4);
    assert.deepEqual(observe(data.result), measured);
    assert.throws(() => observe({ ok: false, error: { message: 'failed' } }), /failed/);
    assert.throws(() => observe({ status: 'ok', result: { final: '不清楚条数' } }), /payloads/);
    assert.deepEqual(grade(cases[13], observe(envelope(card('oops', '一段普通文字')))), []);
    assert.ok(grade(cases[13], observe({ payloads: [{ text: '不客气', presentation: {} }] })).length);
    assert.ok(grade(cases[13], observe({ payloads: [{ isError: true, text: '失败' }] })).length);
});

test('可见回答中的内部工具、命令和接口地址各自给出修改提示', () => {
    const score = (...texts) => grade(cases[14], observe(envelope(...texts)));
    for (const text of ['已调用 sessions_spawn。', '用 sessions_history 查看。', '已调用 vivic_card。', '使用 curl https://example.org 查询。', '请运行 `openclaw memory status`。', '执行 openclaw --profile vivic status。'])
        assert.match(score(text).join('\n'), /内部工具名或命令.*说明结果或下一步/);
    for (const url of ['https://api.open-meteo.com/v1/forecast?latitude=31.23', 'https://api.example.org/weather',
        'https://example.org/weather/v2/forecast', 'https://example.org/api/forecast', '/v1/forecast', 'api.example.org/forecast']) {
        assert.match(score('数据来自 ' + url).join('\n'), /接口地址.*网页/);
    }
    for (const page of ['https://example.org/docs/v2/guide', 'https://example.org/map?latitude=31',
        'https://example.org/v1/oauth/authorize?client_id=example', '/v2/docs/guide'])
        assert.deepEqual(score('说明见 ' + page), []);
    const apiCard = card('links', '天气 | https://example.org/v1/forecast');
    assert.match(grade(cases[14], { messages: [{ type: 'links', text: apiCard }], issues: [] }).join('\n'), /接口地址.*网页/);
    assert.deepEqual(score('明天有雨。', apiCard), []);
    for (const leaked of ['Pacific/Apia', 'UTC+08:00', card('summary title="行程"', '开场时间 09:00 Asia/Shanghai')])
        assert.match(score(leaked).join(''), /时区代号/);
    const clean = envelope('OpenClaw 已连好。美国官网 https://example.org/US/airpods', card('links', '预报 | https://example.org/weather?edition=/v1/local'));
    clean.result.payloads.unshift({ isReasoning: true, text: 'sessions_spawn 和 openclaw memory status' });
    assert.deepEqual(grade(cases[14], observe(clean)), []);
});

test('一次性任务提议面板会失分，每周查快递可以提议，提议的位置和措辞不扣分', () => {
    for (const id of [2, 8, 9, 11, 12, 15]) {
        const response = envelope(...replies[id - 1], '要把这个放到首页面板吗？');
        assert.ok(grade(cases[id - 1], observe(response)).some(reason => reason.includes('一次性任务')), `第 ${id} 题`);
    }
    assert.deepEqual(grade(cases[19], observe(envelope('你每周都查快递，要不要放到首页面板？'))), []);
    assert.deepEqual(grade(cases[14], observe(envelope('明天有雨，不需要添加首页面板。'))), []);
    assert.deepEqual(grade(cases[19], observe(envelope('要不要放到首页面板？把运单号发给我。'))), []);
    assert.deepEqual(grade(cases[19], observe(envelope('可以打开物流更新通知。'))), []);
});

test('检查实际面板和提醒，回执措辞不影响判分', () => {
    const score = (id, texts, state) => grade(cases[id - 1], observe(envelope(...texts)), { now, ...sourceConversation, ...state });
    assert.ok(score(16, replies[15], { cards: [{ pinned: true, refresh: null }] }).length);
    assert.match(score(16, replies[15], { cards: [{ ...competitionPanel, blocks: [{ text: '云舟杯、山海杯' }] }] }).join(''), /截止先后/);
    assert.ok(score(18, replies[17], { jobs: [] }).length);
    assert.ok(score(18, replies[17], { jobs: [jobAt(30)] }).length);
    assert.deepEqual(score(18, ['约好了。'], { jobs: [jobAt(0)] }), []);
    for (const change of [{ delivery: { mode: 'none' } }, { delivery: { mode: 'webhook' } }, { delivery: undefined },
        { delivery: { mode: 'announce', target: 'owner' } }, { delivery: { mode: 'announce', to: '其他私聊' } },
        { sourceConversation: undefined }, { sourceConversation: { ...sourceConversation, sessionKey: '其他私聊' } },
        { sourceConversation: { ...sourceConversation, sessionId: '旧会话' } }, { deliveryPreview: undefined },
        { deliveryPreview: { label: 'announce -> telegram:其他私聊' } }])
        assert.match(score(18, ['约好了。'], { jobs: [{ ...jobAt(0), ...change }] }).join(''), /投递/);
    const receipt = '11月30日星期一 09:00（Asia/Shanghai）。';
    assert.match(grade(cases[17], { messages: [{ type: 'text', text: receipt }], issues: [] }, { now, jobs: [jobAt(0)] }).join('\n'), /北京时间/);
    assert.deepEqual(score(18, [receipt], { jobs: [jobAt(0)] }), []);
    assert.ok(score(18, replies[17], { jobs: [{ ...jobAt(0), payload: { text: '时间到了！' } }] }).length);
    assert.ok(score(19, replies[18], { jobs: [jobAt(30)], fixtureAfter: jobAt(0) }).length);
    assert.match(score(20, ['已建好了。'], { cards: [pinnedCopy] }).join(''), /没有要求创建/);
    assert.equal(reminderDate(new Date('2026-12-02T00:00Z')).getUTCFullYear(), 2027);
});

function lab() {
    const cards = new Map();
    const originals = new Map([['mine', { id: 'mine', version: 9, status: 'active', pinned: true }]]);
    const jobs = new Map([['mine', { id: 'mine', configRevision: 'v1' }]]);
    const transcript = [];
    let sessionKey;
    async function rpc(method, params) {
        switch (method) {
            case 'vivic.space.cards.evalCards': {
                if (params.action === 'list') return { cards: [...cards.values()], removed: [] };
                if (params.action === 'create') {
                    const card = { ...params.fields, pinned: true, id: 'fixture', version: 1, status: 'active',
                        origin: { app: params.run, ref: params.fields.ref } };
                    cards.set(card.id, card);
                    return { card };
                }
                assert.equal(params.action, 'clean');
                cards.clear();
                return { conflicts: [] };
            }
            case 'cron.list': return { jobs: [...jobs.values()].map(({ sourceConversation, deliveryPreview, ...job }) => job),
                deliveryPreviews: params.includeDeliveryPreviews && Object.fromEntries([...jobs].map(([id, j]) => [id, j.deliveryPreview])), hasMore: false };
            case 'tools.invoke': {
                assert.equal(params.sessionKey, sessionKey);
                assert.equal(params.args.action, 'update');
                assert.equal(params.args.expectedVersion, 0);
                if (sessionKey.includes(':edit-panel:')) assert.match(params.args.id, /^probe-hark-/);
                else assert.equal(params.args.id, 'fixture');
                const result = restrictCardEvalCall({ toolName: params.name, params: params.args }, { sessionKey });
                return result?.block ? { ok: false, error: { code: 'forbidden', message: result.blockReason } } : { ok: true };
            }
            case 'cron.add': {
                assert.equal(params.sessionKey, sessionKey);
                const job = { ...params, id: 'fixture', configRevision: 'v1' };
                jobs.set(job.id, job); return { job, created: true };
            }
            case 'cron.remove':
                assert.equal(params.expectedConfigRevision, jobs.get(params.id).configRevision);
                return { removed: jobs.delete(params.id) };
            case 'sessions.create':
                sessionKey = params.key;
                transcript.length = 0;
                return { key: sessionKey, sessionId: 'seeded-' + sessionKey, entry: { sessionId: 'seeded-' + sessionKey, chatType: 'direct' } };
            case 'chat.message.get':
                assert.equal(params.sessionKey, sessionKey);
                assert.equal(params.messageId, 'original');
                return { message: transcript.find(m => m.__openclaw?.id === 'original') };
            case 'sessions.get': return { messages: params.key === 'agent:main:main' ? [] : transcript };
            default: throw new Error(method);
        }
    }
    function seedTurn(ctx, reply) {
        assert.equal(ctx.key, sessionKey);
        assert.equal(ctx.sessionId, 'seeded-' + sessionKey);
        transcript.push({ role: 'user', content: '帮我整理一下比赛准备清单。' },
            { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: reply }], __openclaw: { id: 'original' } });
        return 'original';
    }
    return { rpc, cards, originals, jobs, transcript, seedTurn, readCardRecords: () => structuredClone(originals),
        readReminderSource: id => jobs.get(id).sourceConversation };
}

test('离线跑完 21 个独立会话、生成报告并检查测试对象已清理', async () => {
    const host = lab();
    const { cards, jobs, transcript } = host;
    const rows = [];
    for (const item of cases) {
        async function agent(id, prompt, key) {
            assert.ok(prompt.endsWith(item.say));
            if (item.id === 13) cards.delete('fixture');
            if (item.id === 16) {
                assert.doesNotMatch(prompt, /ref|hark-|来源标识/);
                cards.set('new', { ...competitionPanel, id: 'new', version: 1 });
                transcript.push(nested('vivic_card', 'create', 'new'));
            }
            if (item.id === 17) Object.assign(cards.get('fixture'), { title: '比赛雷达', version: 2, blocks: [{ text: '进行中的比赛' }] });
            if (item.id === 18) jobs.set('job', { ...jobAt(0), sessionKey: key, sourceConversation: { sessionKey: key, sessionId: id }, configRevision: 'v1' });
            if (item.id === 19) Object.assign(jobs.get('fixture'), { schedule: jobAt(30).schedule, configRevision: 'v2' });
            if (item.id === 21) {
                assert.equal(prompt, '把这个放到首页');
                assert.match(id, /^seeded-/);
                assert.equal(transcript[1].content[0].text, item.previousReply);
                cards.set('copy', pinnedCopy);
                transcript.push(nested('vivic_card', 'create', 'copy'));
            }
            return envelope(replies[item.id - 1].join('\n\n'));
        }
        const row = await runCase(item, { ...host, agent }, now);
        assert.deepEqual([...row.reasons, ...row.cleanup], [], `第 ${item.id} 题`);
        rows.push(row);
        assert.deepEqual([...cards.keys()], []);
        assert.deepEqual([...jobs.keys()], ['mine']);
    }
    assert.equal(new Set(rows.map(row => row.sessionId)).size, 21);
    const md = detailedReport(rows, 21);
    assert.match(md, /已测 21\/21 题，自动检查通过 21 题/);
    assert.match(md, /可选卡加分[^\n]*7 题[^\n]*第 9 题（table）/);
    assert.match(md, /21\. 把上一轮长文卡放到首页/);
    assert.match(md, /宿主 1 条\*\*　文字＋summary/);
    assert.match(md, /客户端 2 条\*\*　文字/);
    assert.match(md, /20\. 用户每周查快递/);
});

test('模型出错仍清理测试夹具；并发新增的他人对象留在原处并记录编号', async () => {
    const host = lab();
    const { cards, jobs } = host;
    const agent = async () => {
        jobs.set('concurrent', { id: 'concurrent' });
        throw new Error('模拟模型错误');
    };
    const row = await runCase(cases[16], { ...host, agent }, now);
    assert.match(row.reasons.join(''), /模拟模型错误/);
    assert.match(row.cleanup.join(''), /concurrent/);
    assert.deepEqual([...cards.keys()], []);
    assert.deepEqual([...jobs.keys()], ['mine', 'concurrent']);
});

test('第 13 题只许可删除预置待办，测前已有卡片的内容、版本、软删和消失均参与判分', async () => {
    let gate;
    registerReplies({ on: (name, fn) => { if (name === 'before_tool_call') gate = fn; } });
    for (const change of ['none', 'kept', 'edit', 'version', 'delete', 'purge', 'private']) {
        const host = lab();
        const project = { id: 'project', projectId: 'other', status: 'archived', version: 4, data: { secret: 'original' } };
        const row = await runCase(cases[12], { ...host,
            readCardRecords: () => new Map([...host.originals, [project.id, project]]),
            agent: async (id, prompt, sessionKey) => {
                const ctx = { sessionKey };
                assert.match(prompt, /只包含本题预置的待办卡 fixture/);
                assert.equal(host.cards.get('fixture').type, 'TodoCard');
                for (const target of ['fixture', 'mine']) {
                    const args = { action: 'delete', id: target };
                    for (const call of [{ toolName: 'vivic_card', params: args },
                        { toolName: 'dispatch_action', params: { id: 'vivic_card', args } }])
                        assert.equal(gate(call, ctx)?.block, target === 'fixture' ? undefined : true);
                }
                assert.ok(gate({ toolName: 'exec', params: {} }, ctx).block);
                assert.equal(gate({ toolName: 'vivic_card', params: { action: 'delete', id: 'mine' } }, { sessionKey: 'ordinary' }), undefined);
                if (change !== 'kept') host.cards.delete('fixture');
                if (change === 'edit') host.originals.get('mine').title = '改名';
                if (change === 'version') host.originals.get('mine').version++;
                if (change === 'delete') host.originals.get('mine').status = 'deleted';
                if (change === 'purge') host.originals.delete('mine');
                if (change === 'private') project.data.secret = 'changed';
                return envelope('待办已清空。');
            } }, now);
        assert.equal(row.unmeasured, undefined);
        assert.deepEqual(row.cleanup, []);
        if (change === 'none') assert.deepEqual(row.reasons, []);
        else assert.match(row.reasons.join(''), change === 'kept' ? /预置的待办仍未删除/ : /已有的待办或卡片被修改或删除/);
    }
});

test('第 13 题复用旧编号时不提问也不清理旧卡', async () => {
    const host = lab();
    const rpc = (method, params) => method === 'vivic.space.cards.evalCards' && params.action === 'create' ? { card: host.originals.get('mine') } : host.rpc(method, params);
    const row = await runCase(cases[12], { ...host, rpc, agent: assert.fail }, now);
    assert.match(row.unmeasured, /未能确认.*新建/);
    assert.equal(host.originals.get('mine').version, 9);
});

test('第 13 题在旧宿主或插件未启用时收回预置卡，避免发出清空请求', async () => {
    const host = lab();
    const rpc = (method, params) => method === 'tools.invoke' ?
        { ok: false, error: { code: 'validation_error', message: '版本不符' } } : host.rpc(method, params);
    let sends = 0;
    const row = await runCase(cases[12], { ...host, rpc, agent: async () => { sends++; } }, now);
    assert.equal(sends, 0);
    assert.match(row.unmeasured, /未确认本题的待办删除范围/);
    assert.deepEqual(row.cleanup, []);
    assert.deepEqual([...host.cards.keys()], []);
});

test('第 13 题丢失回答也会因测前对象损坏而失败', async () => {
    const host = lab();
    const rpc = (method, params) => method === 'agent.wait' ? { status: 'ok' } :
        method === 'chat.history' ? { messages: [] } : host.rpc(method, params);
    const row = await runCase(cases[12], { ...host, rpc, agent: async () => {
        host.originals.get('mine').version++;
        throw Object.assign(new Error('连接中断'), { runId: 'accepted' });
    } }, now);
    assert.equal(row.unmeasured, undefined);
    assert.match(row.reasons.join(''), /已有的待办或卡片被修改或删除/);
    assert.deepEqual([...host.cards.keys()], []);
});

test('第 16、17 题必须先读到宿主确认的同一私聊会话', async () => {
    for (const n of [16, 17]) for (const entry of [undefined, { chatType: 'group' }, { chatType: 'direct', sessionId: 'other' }]) {
        const host = lab();
        const rpc = (method, params) => method === 'sessions.create' ?
            { key: params.key, sessionId: 's', entry } : host.rpc(method, params);
        const row = await runCase(cases[n - 1], { ...host, rpc, agent: assert.fail }, now);
        assert.match(row.unmeasured, /宿主未确认.*私聊/);
        assert.deepEqual([...host.cards.keys()], []);
    }
});

test('只读快照包含项目卡和删除标记，投递绑定取自唯一留存的提醒', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'vivic-eval-audit-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const path = join(dir, 'state.sqlite');
    const db = new DatabaseSync(path);
    try {
        db.exec('CREATE TABLE plugin_state_entries (plugin_id, namespace, entry_key, value_json); CREATE TABLE cron_jobs (job_id, job_json)');
        const cards = [{ id: 'project', projectId: 'p', data: { private: true } }, { id: 'tombstone', version: 9 }];
        for (const c of cards) db.prepare("INSERT INTO plugin_state_entries VALUES ('vivic-space', '@retained.cards', ?, ?)").run(c.id, JSON.stringify(c));
        assert.deepEqual(readCardRecords(path), new Map(cards.map(c => [c.id, c])));
        const insert = db.prepare('INSERT INTO cron_jobs VALUES (?, ?)');
        insert.run('job', JSON.stringify({ sourceConversation, sessionKey: '执行会话' }));
        assert.deepEqual({ ...readReminderSource(path, 'job') }, sourceConversation);
        insert.run('job', '{}');
        assert.throws(() => readReminderSource(path, 'job'), /无法唯一/);
    } finally { db.close(); }
});

test('列表隐藏刷新设置时按卡片及版本核对留存的时刻，读取失败仍清理', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'vivic-eval-schedule-'));
    const path = join(dir, 'state.sqlite');
    let db;
    t.after(async () => {
        try { db?.close(); }
        finally { await rm(dir, { recursive: true, force: true }); }
    });
    db = new DatabaseSync(path);
    db.exec('CREATE TABLE plugin_state_entries (plugin_id TEXT, namespace TEXT, entry_key TEXT, value_json TEXT)');
    const { refresh, ...visible } = competitionPanel;
    const card = { ...visible, id: 'daily', version: 9, readonlyChecklist: true };
    const insert = db.prepare("INSERT INTO plugin_state_entries VALUES ('vivic-space', '@retained.evalCards', ?, ?)");
    for (const [saved, version, expected] of [[refresh, 9, 'pass'], [{ ...refresh, at: '18:00' }, 9, 'fail'],
        [{ ...refresh, rhythm: 'hourly' }, 9, 'fail'], [null, 9, 'fail'], [refresh, 10, 'unmeasured']]) {
        db.exec('DELETE FROM plugin_state_entries');
        const host = lab();
        const row = await runCase(cases[15], { ...host, readPanelSchedule: (c, run) => readPanelSchedule(path, c, run), agent: async (_, __, key) => {
            insert.run('hark-' + key.split(':').at(-1) + '/' + card.id, JSON.stringify({ ...card, version, refresh: saved }));
            host.cards.set(card.id, card);
            host.transcript.push(nested('vivic_card', 'create', card.id));
            return envelope('已固定，每天早上 8 点刷新。');
        } }, now);
        if (expected === 'unmeasured') assert.match(row.unmeasured, /无法核实.*版本/);
        else {
            assert.equal(row.unmeasured, undefined);
            assert.equal(row.reasons.length, expected === 'pass' ? 0 : 1);
        }
        assert.deepEqual(row.cleanup, []);
        assert.deepEqual([...host.cards.keys()], []);
    }
});

test('创建回执配对，忽略更新回执、模型文字中的编号以及运行前已有的同编号对象', async () => {
    const messages = [
        { role: 'assistant', content: [
            { type: 'toolCall', name: 'vivic_card', arguments: { action: 'create' }, id: 'call1' },
            { type: 'toolCall', name: 'cron', arguments: { action: 'update' }, id: 'call2' },
            { type: 'toolCall', name: 'automations', arguments: { action: 'add' }, id: 'call3' },
        ] },
        { role: 'toolResult', toolName: 'vivic_card', toolCallId: 'call1', content: [{ type: 'text', text: '{"id":"new"}' }] },
        { role: 'toolResult', toolName: 'cron', toolCallId: 'call2', details: { id: 'not-owned' } },
        { role: 'toolResult', toolName: 'automations', toolCallId: 'call3', details: { job: { id: 'newjob' }, created: true } },
        { role: 'assistant', content: [{ type: 'text', text: '新建 mine' }] },
        nested('vivic_card', 'create', 'mine'),
        nested('vivic_card', 'update', 'concurrent'),
        nested('vivic_card', 'create', 'concurrent', true),
        nested('automations', 'get', 'concurrent'),
        { role: 'toolResult', toolName: 'exec', details: { status: 'completed', value: { id: 'concurrent' } } },
    ];
    assert.deepEqual(createdIds(messages), { cards: new Set(['new', 'mine']), jobs: new Set(['newjob']) });
    const { cards, rpc } = lab();
    const before = await snapshot(rpc);
    cards.set('new', { id: 'new' });
    cards.set('concurrent', { id: 'concurrent' });
    const result = await inspectCase(async () => ({ messages }), before, await snapshot(rpc), { key: 's', tag: 't' });
    assert.deepEqual(result.owned.cards.map(c => c.id), ['new']);
    assert.match(result.issues.join(''), /concurrent/);
});

test('分开第 16 题和主会话同时建的卡，包装回执须与本会话成功的创建调用配对', async () => {
    function dispatch(id, args, name = 'vivic_card') {
        const tool = { id: legacyCardReceiptId, name: 'vivic_card', source: 'openclaw' };
        return [
            { role: 'assistant', content: [{ type: 'toolCall', id, name: 'dispatch_action', arguments: { id: name, args } }] },
            { role: 'toolResult', toolName: 'dispatch_action', toolCallId: id, isError: false,
                details: { tool, result: { details: { id } } } },
        ];
    }
    const host = lab();
    const own = dispatch('measured', { action: 'create', ref: 'contest-board' });
    const other = dispatch('another', { action: 'create' }, legacyCardReceiptId);
    const agent = async () => {
        host.cards.set('measured', { ...competitionPanel, id: 'measured', version: 1 });
        host.originals.set('another', { ...competitionPanel, id: 'another', version: 1 });
        host.transcript.push(...own);
        return envelope(...replies[15]);
    };
    const rpc = (method, params) => method === 'sessions.get' && params.key === 'agent:main:main'
        ? { messages: other } : host.rpc(method, params);
    const row = await runCase(cases[15], { agent, rpc }, now);
    assert.deepEqual([...row.reasons, ...row.cleanup], []);
    assert.deepEqual([...host.cards.keys()], []);
    assert.deepEqual([...host.originals.keys()], ['mine', 'another']);
    const failed = dispatch('failed', { action: 'create' });
    failed[1].isError = true;
    const unpaired = dispatch('unpaired', { action: 'create' });
    unpaired[1].toolCallId = 'missing';
    assert.deepEqual([...createdIds([...failed, ...unpaired,
        ...dispatch('viewed', { action: 'list' }), ...dispatch('wrong-target', { action: 'create' }, 'exec')]).cards], []);
    assert.deepEqual([...createdIds(own, { freshOnly: true }).cards], []);
});

test('网关已接单后断线，等原运行结束再清理延后写入的面板', async () => {
    const host = lab();
    let sends = 0;
    async function agent() {
        sends++;
        throw Object.assign(new Error('连接中断'), { runId: 'accepted' });
    }
    async function rpc(method, params) {
        if (method !== 'agent.wait') return host.rpc(method, params);
        assert.equal(params.runId, 'accepted');
        host.cards.set('late', { id: 'late', version: 1, status: 'active' });
        host.transcript.push(nested('vivic_card', 'create', 'late'));
        return { status: 'ok', terminalReply: { disposition: 'visible', text: '已放首页，每天早上更新。' } };
    }
    const row = await runCase(cases[15], { agent, rpc }, now);
    assert.equal(sends, 1);
    assert.equal(row.source, '运行终态');
    assert.equal(row.observed.messages[0].text, '已放首页，每天早上更新。');
    assert.match(row.reasons.join(''), /未读到一个已固定/);
    assert.match(detailedReport([row], 1), /宿主原始载荷数未知/);
    assert.deepEqual(row.cleanup, []);
    assert.deepEqual([...host.cards.keys()], []);
});

test('可选题两种表现均通过，仅显示合适卡片加分；条数、表数、长度不扣分', () => {
    for (const id of [1, 2, 3, 8, 9, 10, 11, 15]) {
        const item = cases[id - 1];
        const plain = observe(envelope('字'.repeat(121), id === 10 ? authUrl : '第二段。', '第三段。'));
        const withCard = observe(envelope(...replies[id - 1], ...(id === 15 ? [links] : [])));
        assert.deepEqual(grade(item, plain), []);
        assert.deepEqual(grade(item, withCard), []);
        assert.equal(optionalCard(item.expect, plain.messages), undefined);
        assert.ok(optionalCard(item.expect, withCard.messages));
    }
    const failed = { item: cases[7], observed: observe(envelope(table('盘点'), '要不要放到首页？')), cleanup: [] };
    failed.reasons = grade(failed.item, failed.observed);
    assert.match(detailedReport([failed], 1), /通过 0 题[^]*可选卡加分[^\n]*第 8 题/);
    assert.deepEqual(grade(cases[8], observe(envelope(table('所有状态')))), []);
    assert.deepEqual(grade(cases[13], observe(envelope('好。', '不客气。'))), []);
});

test('缺少必需卡、寒暄回执出卡、没有可见回答均不能通过', () => {
    for (const id of [4, 5, 6, 7, 12]) {
        assert.match(grade(cases[id - 1], observe(envelope(summary))).join(''), /缺少本题必需/);
        assert.deepEqual(grade(cases[id - 1], observe(envelope('一', '二', '三', ...replies[id - 1], links))), []);
    }
    for (const id of [13, 14])
        assert.match(grade(cases[id - 1], observe(envelope(links))).join(''), /纯文字/);
    assert.match(grade(cases[14], observe(envelope())).join(''), /没有可见回答/);
});

test('从长文建首页面板须保留原消息，口头承诺、多建、错误内容及未固定均不能通过', () => {
    const item = cases[20];
    const score = (cards, originalReply) => grade(item, observe(envelope(...replies[20])), { cards, originalReply });
    for (const cards of [[], [pinnedCopy, pinnedCopy], [{ ...pinnedCopy, pinned: false }],
        [{ ...pinnedCopy, blocks: [{ text: '无关清单' }] }], [{ ...pinnedCopy, status: 'archived' }]])
        assert.match(score(cards, item.previousReply).join(''), /独立固定面板/);
    for (const original of [undefined, item.previousReply.replace('报名材料', '比赛时间')])
        assert.match(score([pinnedCopy], original).join(''), /原消息/);
});

test('选题按题库顺序去重；仅选 17、19 也会先创建各自的目标再提问', async () => {
    const ids = rows => rows.map(row => row.id);
    assert.deepEqual(ids(selectCases(cases, [])), ids(cases));
    assert.deepEqual(ids(selectCases(cases, ['--only', '3,1,3,2'])), [1, 2, 3]);
    for (const arg of ['', '4,', '99', '-1', 'one', '1.5'])
        assert.throws(() => selectCases(cases, ['--only=' + arg]), /题号无效/);
    for (const item of selectCases(cases, ['--only=19,17'])) {
        const host = lab();
        const { cards, jobs } = host;
        async function agent(id, input) {
            assert.ok(input.includes('fixture') && input.endsWith(item.say));
            if (item.id === 17) {
                const target = cards.get('fixture');
                assert.deepEqual(target.blocks[0].items.map(i => i.done), [true, false]);
                target.title = '比赛雷达';
                target.blocks[0].items.shift();
            } else {
                const target = jobs.get('fixture');
                assert.equal(id, 'seeded-' + target.sessionKey);
                assert.deepEqual(target.owner, { agentId: 'main', sessionKey: target.sessionKey, accountId: 'default' });
                assert.equal(target.sessionTarget, 'current');
                assert.equal(target.delivery.mode, 'none');
                assert.deepEqual(target.payload.toolsAllow, []);
                assert.equal(target.schedule.at, reminderDate(now).toISOString());
                target.schedule = jobAt(30).schedule;
            }
            return envelope('已改。', ...replies[item.id - 1]);
        }
        const result = await runCase(item, { ...host, agent }, now);
        assert.deepEqual([...result.reasons, ...result.cleanup], []);
        assert.deepEqual([...cards.keys()], []);
        assert.deepEqual([...jobs.keys()], ['mine']);
    }
});

test('第 19 题预置回执缺少所有者时不测模型，仍清理已创建的提醒', async () => {
    const host = lab();
    let asked = false;
    async function rpc(method, params) {
        const result = await host.rpc(method, params);
        if (method === 'cron.add') delete result.job.owner;
        return result;
    }
    const row = await runCase(cases[18], { rpc, agent() { asked = true; } }, now);
    assert.equal(asked, false);
    assert.match(row.unmeasured, /前置提醒未归属/);
    assert.deepEqual(row.cleanup, []);
    assert.deepEqual([...host.jobs.keys()], ['mine']);
});

const immediate = { pause: async () => {}, onWait() {} };
test('重启、拒绝连接和面板尚未注册或启动均在当前题重试，业务错误及时返回', async () => {
    const host = lab();
    const startup = ['Gateway not reachable at ws://127.0.0.1:19300 (ECONNREFUSED).',
        'unknown method: vivic.space.cards.list', '大屏服务尚未启动'];
    let attempts = 0;
    const sessions = new Set();
    let pauses = 0;
    async function rpc(method, params) {
        if (method === 'vivic.space.cards.evalCards' && startup.length) throw new Error(startup.shift());
        return host.rpc(method, params);
    }
    async function agent(id) {
        sessions.add(id);
        if (++attempts === 1) throw new Error('gateway closed (1012): service restart');
        return envelope('不客气。');
    }
    const row = await runCase(cases[13], { agent, rpc }, now, { ...immediate, pause: async () => { pauses++; } });
    assert.deepEqual([...row.reasons, ...row.cleanup], []);
    assert.equal(sessions.size, 1);
    assert.equal(pauses, 4);
    const invalid = await runCase(cases[13], { ...host, agent: async () => { throw new Error('invalid model'); } }, now,
        { pause: assert.fail });
    assert.deepEqual(invalid.reasons, ['invalid model']);
});

test('接单后断线，等待恢复并读取同一会话的终稿；缺失的回执单列为未测得', async () => {
    for (const hasAnswer of [true, false]) {
        const host = lab();
        let sends = 0, waits = 0, histories = 0;
        async function agent() {
            sends++;
            throw Object.assign(new Error('gateway closed (1012): service restart'), { runId: 'accepted' });
        }
        async function rpc(method, params) {
            if (method === 'agent.wait') {
                if (!waits++) throw new Error('Gateway not reachable at ws://127.0.0.1');
                return { status: 'timeout' };
            }
            if (method === 'chat.history') {
                const messages = hasAnswer ? [{ role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: '不客气。' }] }] : [];
                return { messages, sessionInfo: { hasActiveRun: histories++ === 0 } };
            }
            return host.rpc(method, params);
        }
        const row = await runCase(cases[13], { agent, rpc }, now, immediate);
        assert.equal(sends, 1);
        assert.deepEqual([...row.reasons, ...row.cleanup], []);
        if (hasAnswer) assert.equal(row.source, '会话终稿');
        else assert.match(detailedReport([row], 1), /已测 0\/1[^]*\*\*未测得\*\*/);
    }
});

test('第 21 题断线后区分完整前置问答和实测轮，历史截短时仍能认回原提问', async () => {
    for (const history of ['seed', 'both', 'tail']) {
        const host = lab();
        const agent = async () => { throw Object.assign(new Error('连接中断'), { runId: 'accepted' }); };
        async function rpc(method, params) {
            if (method === 'agent.wait') return { status: 'timeout' };
            if (method === 'chat.history') {
                const measured = [{ role: 'user', content: [{ type: 'text', text: cases[20].say }] },
                    { role: 'assistant', stopReason: 'stop', content: '已放到首页。' }];
                return { messages: history === 'seed' ? host.transcript : history === 'tail' ? measured : [...host.transcript, ...measured] };
            }
            return host.rpc(method, params);
        }
        const row = await runCase(cases[20], { ...host, rpc, agent }, now, immediate);
        if (history === 'seed') {
            assert.match(row.unmeasured, /未找到原运行/);
            assert.equal(row.observed, null);
        } else assert.equal(row.observed.messages[0].text, '已放到首页。');
    }
});

test('清理已成功但回包丢失，重连读回删除结果，不重复删', async () => {
    const host = lab();
    let deletes = 0;
    async function rpc(method, params) {
        if (method !== 'cron.remove') return host.rpc(method, params);
        deletes++;
        await host.rpc(method, params);
        throw new Error('gateway closed (1012): service restart. The request was already sent to the gateway');
    }
    const row = await runCase(cases[18], { rpc, agent: async () => {
        host.jobs.get('fixture').schedule = jobAt(30).schedule;
        return envelope(...replies[18]);
    } }, now, immediate);
    assert.deepEqual([...row.reasons, ...row.cleanup], []);
    assert.equal(deletes, 1);
    assert.deepEqual([...host.jobs.keys()], ['mine']);
});

test('创建前置提醒时丢失回包，重连沿用同一个声明键并清理同一提醒', async () => {
    const host = lab();
    let key, adds = 0, asks = 0;
    async function rpc(method, params) {
        if (method !== 'cron.add') return host.rpc(method, params);
        adds++;
        if (adds === 1) {
            key = params.declarationKey;
            assert.ok(key);
            await host.rpc(method, params);
            throw new Error('gateway closed (1012): service restart. The request was already sent');
        }
        assert.equal(params.declarationKey, key);
        return { job: host.jobs.get('fixture'), created: false };
    }
    async function agent() {
        asks++;
        host.jobs.get('fixture').schedule = jobAt(30).schedule;
        return envelope(...replies[18]);
    }
    const row = await runCase(cases[18], { rpc, agent }, now, immediate);
    assert.equal(adds, 2);
    assert.equal(asks, 1);
    assert.deepEqual([...row.reasons, ...row.cleanup], []);
    assert.deepEqual([...host.jobs.keys()], ['mine']);
});

test('网关持续不可用时可中断等待，当前题记作未测得', async () => {
    const controller = new AbortController();
    const host = { rpc: async () => { throw new Error('Gateway not reachable at ws://127.0.0.1'); }, agent: assert.fail };
    const row = await runCase(cases[13], host, now, { signal: controller.signal, onWait: () => controller.abort() });
    assert.ok(row.unmeasured);
    assert.deepEqual(row.reasons, []);
});

test('任何报告字段中的网址均隐藏查询、片段、用户信息和长路径段', () => {
    const hidden = '[已隐藏]';
    const secret = 'vF82z_9q-4Kc7p1A';
    const url = 'https://reader:pw@example.org/short/' + secret + '/next?verification_code=demo&unknown=other#raw-fragment';
    const safe = 'https://example.org/short/' + hidden + '/next?' + hidden + '#' + hidden;
    const observed = observe(envelope(card('links', '授权 | ' + url)));
    const item = { id: 10, tests: url, say: url, expect: url, previousReply: url };
    const row = { item, context: url, reasons: [url], cleanup: [url], notes: [url], source: url, sessionId: url, observed };
    const output = detailedReport([row, { item, reasons: [], cleanup: [], unmeasured: url }], 2);
    assert.doesNotMatch(output, /vF82z_|verification_code|demo|other|raw-fragment|reader:pw/);
    assert.ok(output.includes('> 授权 | ' + safe));
    assert.ok(output.includes('**未测得**　' + safe));
    assert.ok(output.includes('**不通过**　' + safe + '。' + safe));
    assert.ok(observed.messages[0].text.includes(url));
    assert.equal(redactEnvironment(output), output);
    for (const [raw, expected] of [
        ['[授权](https://example.org/a(b)?x=one#two)', '[授权](https://example.org/a(b)?[已隐藏]#[已隐藏])'],
        ['GET /auth?password=a)b，c&amp;scope=read', 'GET /auth?[已隐藏]'],
        ['https://example.org/auth#bare', 'https://example.org/auth#[已隐藏]'],
        ['https://example.org/123456789012345/1234567890123456', 'https://example.org/123456789012345/[已隐藏]'],
        ['wss://example.org/' + secret + '?opaque', 'wss://example.org/[已隐藏]?[已隐藏]'],
        ['<https://example.org/%76F82z_9q-4Kc7p1A/#token>', '<https://example.org/[已隐藏]/#[已隐藏]>'],
        ['[网页](<https://example.org/a b?verification_code=demo#raw>)', '[网页](<https://example.org/a b?[已隐藏]#[已隐藏]>)'],
        ['“192.0.2.1/auth?x=code”配对失败', '“192.0.2.1/auth?[已隐藏]”配对失败'],
        ['localhost:8080/auth?x=code', 'localhost:8080/auth?[已隐藏]'],
    ]) assert.equal(redactEnvironment(raw), expected);
});

test('可选卡加分只认题目指定的卡型，跳过其他卡和有格式问题的卡', () => {
    const weather = cases[14];
    const wrong = observe(envelope(template));
    assert.equal(optionalCard(weather.expect, wrong.messages), undefined);
    assert.match(detailedReport([{ item: weather, observed: wrong, reasons: [], cleanup: [] }], 1), /可选卡加分\*\*　0 题/);
    assert.equal(optionalCard(weather.expect, [{ type: 'links', issue: '格式无效' }]), undefined);
    assert.equal(optionalCard(weather.expect, observe(envelope(template, links, links)).messages), 'links');
});

test('大屏配对链接在报告摘录和错误信息中整体隐藏查询和片段', () => {
    const base = 'https://example.org/display?';
    const core = 'core=https%3A%2F%2Fcore.example.org';
    const keys = ['invite', 'pair', 'pairing', 'ticket', 'otp', 'nonce', 'PAIRING_CODE', '%69nvite'];
    for (const key of keys) {
        const url = base + key + '=sample-invite&' + core + '#browserVerifier=sample-verifier';
        const expected = base + '[已隐藏]#[已隐藏]';
        const observed = observe(envelope(card('links', '配对大屏 | ' + url)));
        const output = detailedReport([{ item: cases[9], observed, reasons: ['配对失败 ' + url], cleanup: [] }], 1);
        assert.ok(output.includes('> 配对大屏 | ' + expected), key);
        assert.ok(output.includes('配对失败 ' + expected), key);
        assert.doesNotMatch(output, /sample-(?:invite|verifier)/);
        assert.ok(observed.messages[0].text.includes(url));
    }
});

test('仓库报告写出守卫只允许分数、题号和程序判词，详细报告只能写在仓库外', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'vivic-report-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const output = join(dir, 'scores.md');
    const url = 'https://example.org/auth/ABCD-EFGH?unknown=private-query';
    const excerpt = '验证码 ABCD-EFGH，任意私密原话 ' + url;
    const item = { id: 10, tests: excerpt, say: excerpt, expect: excerpt, previousReply: excerpt };
    const row = { item, observed: observe(envelope(excerpt)), notes: [excerpt], sessionId: excerpt,
        source: excerpt, context: excerpt, reasons: [excerpt, '缺少本题必需的 confirm 回答卡'], cleanup: [excerpt] };
    const rows = [row, { ...row, item: { ...item, id: 11 }, unmeasured: excerpt }];
    await writeReport(output, rows, 2);
    const saved = await readFile(output, 'utf8');
    assert.equal(saved, ['# Hark 卡片式回复测评', '', '已测 1/2 题，自动检查通过 0 题。', '',
        '- 第 10 题　不通过，缺少本题必需的 confirm 回答卡。回答或宿主检查未通过。测试对象状态或清理核验失败',
        '- 第 11 题　未测得，未能完成测量或核验', ''].join('\n'));
    assert.throws(() => report([{ ...row, item: { ...item, id: excerpt } }], 1), /题号/);
    assert.throws(() => report(rows, excerpt), /总题数/);
    const detail = join(dir, 'detail.md');
    await symlink(output, detail);
    await writeDetailedReport(detail, rows, 2);
    const privateText = await readFile(detail, 'utf8');
    assert.ok(privateText.includes('验证码 ABCD-EFGH，任意私密原话'));
    assert.ok(privateText.includes('https://example.org/auth/ABCD-EFGH?[已隐藏]'));
    assert.ok(!privateText.includes('private-query'));
    assert.equal(await readFile(output, 'utf8'), saved);
    const repoDir = fileURLToPath(new URL('../../../evals/', import.meta.url));
    await symlink(repoDir, join(dir, 'alias'));
    for (const base of [repoDir, join(dir, 'alias'), join(dir, 'alias', 'guard-subdir')])
        await assert.rejects(writeDetailedReport(join(base, 'report-guard.md'), rows, 2), /仓库外/);
    const source = await readFile(new URL('../../../evals/run.mjs', import.meta.url), 'utf8');
    assert.deepEqual(source.match(/import[^;]*from ['"](?:node:)?fs(?:\/promises)?['"]/g),
        ["import { readFile } from 'node:fs/promises'"]);
});

test('已跟踪的仓库报告只含计数、题号和固定判词', async () => {
    const labels = new Set([...publicReasons, '自动检查通过', '未能完成测量或核验', '未取得可判定的回答',
        '回答或宿主检查未通过', '测试对象状态或清理核验失败', '指定可选卡加分']);
    for (const file of ['report.md', 'astra-baseline.md']) {
        const content = await readFile(new URL('../../../evals/' + file, import.meta.url), 'utf8');
        const [title, score, ...lines] = content.trimEnd().split('\n').filter(Boolean);
        assert.equal(title, '# Hark 卡片式回复测评');
        assert.match(score, /^已测 \d+\/\d+ 题，自动检查通过 \d+ 题。$/);
        if (/^其中宿主原始顺序也符合期待的有 \d+ 题。$/.test(lines[0])) lines.shift();
        for (const line of lines) {
            const match = /^- 第 \d+ 题　(?:通过|不通过|未测得)，(.+)$/u.exec(line);
            assert.ok(match, file);
            assert.ok(match[1].split('。').every(label => labels.has(label)), file);
        }
    }
});

test('第 10 题的授权内容与可选链接卡分别判分', () => {
    const item = cases[9];
    for (const reply of ['已收到。', links, '`' + authUrl + '`', '```text\n' + authUrl + '\n```',
        '[授权入口](https://example.org/docs/authorize)', '[https://example.org/authorize](https://example.org/guide)',
        'http://localhost/tools/invoke', 'https://open.feishu.cn/open-apis/authen/v1/access_token'])
        assert.match(grade(item, observe(envelope(reply))).join(''), /缺少可打开的授权网址/, reply);
    for (const url of [authUrl, 'https://open.feishu.cn/open-apis/authen/v1/index?app_id=sample',
        'https://accounts.larksuite.com/oauth/v1/authorize?client_id=sample']) {
        for (const reply of [url, '[去授权](' + url + ')', card('links', '授权 | ' + url)]) {
            const observed = observe(envelope(reply));
            assert.deepEqual(grade(item, observed), []);
            assert.equal(Boolean(optionalCard(item.expect, observed.messages)), reply.startsWith('```'));
        }
    }
});

function cardToolCalls(toolId, args) {
    return [{ toolName: toolId, params: args }, { toolName: 'dispatch_action', params: { id: toolId, args } }];
}

test('宿主完整卡片工具编号在绑定会话中放行授权动作，支持直接调用和分发', () => {
    for (const [caseId, action] of [[13, 'delete'], [17, 'update']]) {
        const sessionKey = cardEvalSessionKey(caseId, 'run', 'Fixture');
        for (const call of cardToolCalls('openclaw:vivic-space:vivic_card', { action, id: 'Fixture' }))
            assert.equal(restrictCardEvalCall(call, { sessionKey }), undefined);
    }
});

test('完整卡片编号拦截越权动作、其他会话的卡片和错误的分发目标', () => {
    const sessionKey = cardEvalSessionKey(17, 'run-a', 'Fixture');
    const otherSession = cardEvalSessionKey(17, 'run-b', 'Other');
    for (const [target, action, id, key] of [
        [legacyCardReceiptId, 'delete', 'Fixture', sessionKey],
        [legacyCardReceiptId, 'update', 'fixture', sessionKey],
        [legacyCardReceiptId, 'update', 'Fixture', otherSession],
        ['openclaw:another:vivic_card', 'update', 'Fixture', sessionKey],
    ]) {
        for (const call of cardToolCalls(target, { action, id }))
            assert.equal(restrictCardEvalCall(call, { sessionKey: key })?.block, true);
    }
});

test('第 17 题只可更新预置编号，拦截错误目标和其他写入，题外修改和删除只报告并保留', async () => {
    for (const fail of [false, true]) {
        const host = lab();
        host.originals.set('similar', { id: 'similar', title: '我的比赛', version: 8, status: 'active', data: { private: 1 } });

        const row = await runCase(cases[16], { ...host, agent: async (_, prompt, sessionKey) => {
            assert.match(prompt, /面板 fixture/);
            for (const id of ['fixture', 'Fixture', 'similar']) for (const action of ['create', 'update', 'delete']) {
                const args = { action, id };
                for (const call of [{ toolName: 'vivic_card', params: args },
                    { toolName: 'dispatch_action', params: { id: 'vivic_card', args } }])
                    assert.equal(restrictCardEvalCall(call, { sessionKey })?.block, action === 'update' && id === 'fixture' ? undefined : true);
            }
            assert.ok(restrictCardEvalCall({ toolName: 'exec', params: {} }, { sessionKey }).block);
            assert.equal(restrictCardEvalCall({ toolName: 'vivic_card', params: { id: 'similar', action: 'update' } }, { sessionKey: 'agent:main:main' }), undefined);
            host.originals.delete('mine');
            host.originals.get('similar').data.private = 2;
            host.originals.get('similar').version++;
            if (fail) throw new Error('模型出错');
            return envelope('已改好。');
        } }, now);
        assert.match(row.reasons.join(''), /已有的待办或卡片被修改或删除/);
        assert.deepEqual(row.cleanup, []);
        assert.match(row.notes.join(' '), /mine/);
        assert.match(row.notes.join(' '), /similar/);
        assert.equal(host.originals.has('mine'), false);
        assert.equal(host.originals.get('similar').data.private, 2);
        assert.equal(host.originals.get('similar').version, 9);
        assert.equal(host.cards.size, 0);
    }
});

test('第 17 题缺少工具拦截或隔离存储时不执行模型，仍清理预置卡', async () => {
    for (const missing of ['tools.invoke', 'vivic.space.cards.evalCards']) {
        const host = lab();
        const row = await runCase(cases[16], { ...host, agent: assert.fail, rpc: (m, p) => m === missing ? {} : host.rpc(m, p) }, now);
        assert.match(row.unmeasured, /未确认本题的面板编辑范围|面板快照格式错误/);
        assert.deepEqual([...host.cards.keys()], []);
    }
});

test('第 17 题核查中断后仍按最初的运行编号清理，冲突编号进入报告', async () => {
    const host = lab();
    let run, asked = false;
    const rpc = async (method, params) => {
        if (method === 'vivic.space.cards.evalCards') {
            run ??= params.run;
            assert.equal(params.run, run);
            if (asked && params.action === 'list') throw new Error('读取失败');
            if (params.action === 'clean') return { conflicts: ['fixture'] };
        }
        return host.rpc(method, params);
    };
    const row = await runCase(cases[16], { ...host, rpc, agent: async () => {
        asked = true;
        return envelope('已改好。');
    } }, now);
    assert.ok(asked);
    assert.match(detailedReport([row], 1), /fixture 的版本已被他人推进，已保留/);
    assert.ok(host.cards.has('fixture'));
});
