import assert from 'node:assert/strict';
import test from 'node:test';
import { guardReply, splitReply } from '../lib/messages.js';
import { registerReplies } from '../lib/hooks.js';
import { registerSpaceTools } from '../../space/lib/tools.js';

function replyHooks(config, runtime) {
    const hooks = new Map();
    registerReplies({ config, runtime, on(name, fn, options) {
        hooks.set(options?.requiresToolAuthority ? 'authorizedPrompt' : name, fn);
    } });
    return hooks;
}

const card = (header, body) => '```card ' + header + '\n' + body + '\n```';
const good = [
    ['summary title="下一步"', '先整理需求。\n\n再验收。'],
    ['template label="群通知"', '大家好，\n\n  这周六见！'],
    ['table title="比较"', '| 选项 | 费用 |\n| :--- | ---: |\n| A \\| B | 5 |'],
    ['table title="方案"', '选项 | 费用\n:- | -:\n甲 | 5'],
    ['links', '官网 | https://example.org/a?b=2\nhttp://例子.中国/报名'],
    ['confirm title="游船票"', '票数 | 2 张\n合计 | ¥160'],
];
for (const [header, body] of good) {
    test('合法卡片原样通过：' + header, () => {
        const input = card(header, body);
        assert.equal(guardReply(input), input);
        const [message] = splitReply(input);
        assert.equal(message.type, header.split(' ')[0]);
        assert.equal(message.body, body);
        assert.equal(message.issue, undefined);
    });
}
for (const [header, body] of [
    ['video title="视频"', '原文'], ['summary', '原文'], ['summary title="　"', '原文'],
    ['template title="复用"', '原文'], ['table label="比较"', '原文'], ['confirm title=核对', '数 | 1'],
    ['summary title="A" color="red"', '原文'], ['links title="官网"', 'https://example.org'],
    ['links', '官网 | 链接 | https://example.org'], ['links', '| https://example.org'], ['links', '资料 |'],
    ['links', 'https://good.example\n\nhttps://bad.example'], ['links', 'https://'], ['links', 'ftp://example.org'],
    ['links', 'https://example.org\n官网 | javascript:alert(1)'], ['links', 'https://example.org/有 空格'],
    ['confirm title="核对"', '总价 ￥20'], ['confirm title="核对"', '| 值'], ['confirm title="核对"', '项目 | '],
    ['confirm title="核对"', '项目 | 单价 | 数量'], ['confirm title="核对"', '合计 | 20\n运费 | 0'],
    ['table title="价格"', '仅一段文字'], ['table title="价格"', '| A | B |\n| - |'], ['summary title="空卡"', ''],
]) {
    test('坏卡降级：' + header + ' ' + body, () => {
        const input = card(header, body);
        const output = guardReply(input);
        assert.doesNotMatch(output, /^```card/m);
        assert.ok(output.includes(body));
        assert.ok(splitReply(input)[0].issue);
        assert.equal(guardReply(output), output);
    });
}

test('说明、相邻卡片、空行和段落顺序；不拆代码示例、草稿内部的空段和缩进', () => {
    const literal = '````md\n```card links\n不是链接\n```\n\n````';
    const first = card(...good[0]);
    const second = card(...good[1]);
    const texts = ['你好', literal, first, second, '以上'];
    const input = '你好\n \t\n' + literal + '\n' + first + '\n' + second + '\n以上';
    assert.deepEqual(splitReply(input).map(m => m.text), texts);
    assert.equal(guardReply(input.replaceAll('\n', '\r\n')), texts.join('\n\n'));
    assert.equal(guardReply(literal), literal);
    assert.equal(guardReply('a  \r\n\r\n b'), 'a  \r\n\r\n b');
});

test('未闭合、嵌套及非标准围栏不能在降级后重新露出坏卡', () => {
    const open = '```card links\n来源 | https://example.org';
    assert.equal(guardReply(open), '来源 | https://example.org');
    assert.equal(guardReply('~~~card links\nhttps://example.org\n~~~'), card('links', 'https://example.org'));
    const nested = '````card unknown\n```card links\n不是网址\n```\n````';
    const result = guardReply(nested);
    assert.deepEqual(splitReply(result).map(m => m.type), ['text']);
    assert.doesNotMatch(result, /^```card/m);
    assert.equal(guardReply(result), result);
    const bad = card('unknown', '第一段\n\n第二段');
    assert.deepEqual(splitReply(bad).map(m => m.text), splitReply(guardReply(bad)).map(m => m.text));
});

test('按约定统一链接和核对行的分隔符', () => {
    assert.equal(guardReply(card('links', '来源|https://example.org')), card('links', '来源 | https://example.org'));
    assert.equal(guardReply(card('confirm title="票"', '票数  |2 张')), card('confirm title="票"', '票数 | 2 张'));
});

test('只给 main 前置提示，时区尊重配置且有上海默认值', () => {
    for (const tz of [undefined, 'America/New_York']) {
        const hooks = replyHooks({ agents: { defaults: { userTimezone: tz } } });
        const prompt = hooks.get('before_prompt_build');
        assert.equal(prompt({}, { agentId: 'other' }), undefined);
        const { prependSystemContext } = prompt({}, { agentId: 'main' });
        for (const term of ['summary', 'template', 'table', 'links', 'confirm', '空行', '已打印', '星期', '未指定用 ' + (tz ?? 'Asia/Shanghai')])
            assert.ok(prependSystemContext.includes(term), term);
        const send = hooks.get('reply_payload_sending');
        const payload = { text: card('links', '无效网址'), mediaUrls: ['m'], replyToId: 'original', channelData: { a: 1 } };
        for (const kind of ['final', 'block']) assert.deepEqual(send({ kind, payload }), { payload: { ...payload, text: '无效网址' } });
        for (const kind of ['final', 'block']) {
            const quoted = '请原样保留 sessions_spawn、openclaw memory status 和 https://api.example.org/v1/forecast';
            for (const text of [quoted, card('template label="原文"', quoted)])
                assert.equal(send({ kind, payload: { text } }), undefined);
        }
        for (const event of [{ kind: 'tool', payload }, { kind: 'final', payload: { text: '你好' } }, { kind: 'final', payload: { mediaUrl: 'm' } }])
            assert.equal(send(event), undefined);
    }
});

test('裸卡头按类型补全，正文、卡前卡后文字与已有围栏走同一条发送路径', () => {
    for (const [header, body] of good) {
        // Omitted fences have no way to disambiguate short freeform inner paragraphs.
        const first = body.split('\n\n')[0];
        const input = '先看这里。\r\n\r\n' + header + '\n' + first + '\n\t\n还要调整吗？';
        const expected = ['先看这里。', card(header, first), '还要调整吗？'];
        assert.equal(guardReply(input.replace(header, 'card ' + header)), expected.join('\n\n'));
        assert.equal(guardReply(input), expected.join('\n\n'));
        assert.deepEqual(splitReply(input).map(m => m.text), expected);
        assert.equal(guardReply(guardReply(input)), guardReply(input));
    }
    for (const [header, canonical, body] of [
        ['table title=比赛雷达', 'table title="比赛雷达"', '赛事 | 状态\n--- | ---\n甲 | 报名'],
        ['table title=方案对比（A/B）', 'table title="方案对比（A/B）"', '方案 | 价格\n--- | ---\n甲 | 10'],
        ['confirm title=票价', 'confirm title="票价"', '票数 | 2 张'],
    ]) assert.equal(guardReply(header + '\n' + body), card(canonical, body));
});

test('裸摘要中保留跨段清单与长段，下一空行后的短结语或另一张卡独立成条', () => {
    const header = 'summary title="绿联 AI NAS 黑客松 · 调研"';
    const body = '- 性质：开发可运行的 Skill\n\n- 赛程：12 月 7 日截止\n\n' + '调'.repeat(121);
    const parts = splitReply(header + '\n' + body + '\n\n值得参加。\n\nlinks\nhttps://example.org');
    assert.deepEqual(parts.map(p => p.type), ['summary', 'text', 'links']);
    assert.equal(parts[0].body, body);
    assert.equal(parts[1].text, '值得参加。');
    assert.equal(guardReply(header + '\n' + body + '\n```'), card(header, body));
    assert.equal(guardReply('```card\n' + header + '\n上午开始。\n\n下午结束。\n```'), card(header, '上午开始。\n\n下午结束。'));
});

test('裸卡识别避开行内说明、缩进、引用、代码示例和不成形的正文', () => {
    for (const text of [
        '这些 links 都有效。', 'links to read\nhttps://example.org', 'links\n普通说明',
        'links\nhttps://example.org\n另见其他资料', 'summary title="资料" 的意思是标题。\n段落',
        'summary title="资料"', 'template label="文案"\n\n下面是例子。', 'table title="资料"\n甲 | 乙',
        'confirm title="核对"\n票数 |', '说明 card confirm title="核对"\n票数 | 1',
        'summary title=例子\n这不是协议卡头', 'template title="例子"\n正文', 'links\n- https://example.org',
        '前面的普通行\nsummary title="例子"\n正文', '    summary title="例子"\n    正文',
        '> summary title="例子"\n> 正文', '```markdown\n\nlinks\nhttps://example.org\n```',
        card('template label="协议样例"', '原样复制\n\nlinks\nhttps://example.org'),
    ]) {
        assert.equal(guardReply(text), text);
        if (!text.startsWith('```card')) assert.ok(splitReply(text).every(m => m.type === 'text'), text);
    }
    const unknown = card('unknown', 'links\nhttps://example.org');
    assert.ok(splitReply(guardReply(unknown)).every(m => m.type === 'text'));
    const fencedExample = '```\n\nlinks\nhttps://example.org\n```';
    const adjacent = splitReply('summary title="计划"\n安排好了。\n' + fencedExample);
    assert.deepEqual(adjacent.map(p => p.type), ['summary', 'text']);
    assert.equal(adjacent[1].text, fencedExample);
});

test('前置提示包含可解析的完整例子及选卡规则', () => {
    const hooks = replyHooks();
    const { prependSystemContext } = hooks.get('before_prompt_build')({}, { agentId: 'main' });
    assert.match(prependSystemContext, /多个方案.*table.*表后推荐.*回复选择/);
    assert.match(prependSystemContext, /用户能打开的网页.*card links.*不给接口地址/);
    assert.match(prependSystemContext, /不提内部工具名、命令、配置项或内部状态/);
    assert.match(prependSystemContext, /按工具实际结果回执.*分别得到确认.*失败或结果不明/);
    assert.match(prependSystemContext, /不让用户换管理员账号或去后台页面操作/);
    assert.match(prependSystemContext, /Asia\/Shanghai 说成“北京时间”/);
    assert.match(prependSystemContext, /一次性查询答完就结束/);
    assert.match(prependSystemContext, /天气.*明天.*具体日期/);
    assert.match(prependSystemContext, /成品先.*一句短文字交代前提.*再给卡/);
    assert.match(prependSystemContext, /回答卡绝不自动固定/);
    assert.doesNotMatch(prependSystemContext, /首页|建面板|vivic_card/);
    assert.match(prependSystemContext, /保留首尾三个反引号/);
    const examples = [...prependSystemContext.matchAll(/^用户：[^\n]+\n回答：([^]*?)(?=\n(?:给多个方案|花钱或对外提交|其余结论))/gm)];
    assert.deepEqual(examples.map(([, reply]) => splitReply(reply).map(m => m.type)), [
        ['text', 'template'], ['text', 'table', 'text'], ['text', 'confirm'],
    ]);
    for (const [, reply] of examples) assert.equal(guardReply(reply), reply);
    assert.equal(splitReply(prependSystemContext.match(/^```card links[^]*?^```$/m)[0])[0].type, 'links');
});

function sameOnClient(input) {
    const wire = guardReply(input);
    const direct = splitReply(input);
    assert.equal(guardReply(wire), wire);
    assert.deepEqual(splitReply(wire), direct);
    return direct;
}

test('语音 panel 独占一条，保留标题中的引号并将组件正文规范为单行', () => {
    const header = 'panel title="行程”A”"';
    for (const blocks of [
        [{ type: 'text', text: '九点出发。\n带伞。' }, { type: 'sentence', runs: [{ text: '去公园' }] },
            { type: 'stats', items: [{ label: '人数', value: '3' }] }, { type: 'countdown', items: [{ label: '截止', date: '2026-12-05' }] }],
        [{ type: 'progress', items: [{ label: '准备', value: 75 }] }, { type: 'stages', items: [{ label: '出发', state: 'done' }] },
            { type: 'list', items: [{ title: '车票' }] }, { type: 'table', columns: ['座位'], rows: [['A1']] }],
    ]) {
        const panel = { title: '行程"A"', icon: 'calendar', blocks };
        const body = JSON.stringify(panel);
        const messages = sameOnClient('出发了。\n' + card(header, JSON.stringify(panel, null, 2)) + '\n回头见。');
        assert.deepEqual(messages.map(m => m.type), ['text', 'panel', 'text']);
        assert.deepEqual(messages[1], { type: 'panel', title: '行程”A”', body, text: card(header, body) });
    }
});

test('panel 的 links 删接口项，list 只删接口网址，公开文档和授权页保留', () => {
    const header = 'panel title="资料"';
    const blocked = { title: '接口', url: '/tools/invoke' };
    const publicDoc = { title: '文档', url: 'https://api.example.org/v1/docs/guide' };
    const consent = { title: '授权', url: 'https://api.example.org/oauth/authorize' };
    const listItem = { title: '核对报名', lines: ['周五前'], done: false };
    const panel = { title: '资料', blocks: [
        { type: 'links', items: [publicDoc, blocked] }, { type: 'links', items: [blocked] },
        { type: 'list', items: [{ ...listItem, url: 'http://localhost:8000' }, consent] },
    ] };
    const [result] = sameOnClient(card(header, JSON.stringify(panel)));
    assert.deepEqual(JSON.parse(result.body).blocks, [
        { type: 'links', items: [publicDoc] }, { type: 'list', items: [listItem, consent] },
    ]);
});

test('panel 的接口链接全被移除、坏 JSON 或非法组件均降级为可读文字', () => {
    const header = 'panel title="提醒"';
    const blocks = [{ type: 'unknown', text: '九点出发' }, { type: 'sentence', runs: [{ text: '记得' }, { text: '带伞' }] },
        { type: 'list', items: [{ title: '核对座位', value: 'A1' }] }];
    for (const [body, expected] of [
        [JSON.stringify({ blocks: [{ type: 'links', items: [{ title: '接口', url: 'https://api.example.org/private' }] }] }), '提醒'],
        ['{"blocks":[', '提醒'], ['[]', '提醒'], ['null', '提醒'], ['{"blocks":[]}', '提醒'],
        ['{"blocks":[null]}', '提醒'], [JSON.stringify({ blocks }), '提醒\n九点出发\n记得带伞\n核对座位 A1'],
    ]) {
        const input = card(header, body);
        assert.equal(guardReply(input), expected);
        const [message] = splitReply(input);
        assert.equal(message.type, 'text');
        assert.ok(message.issue);
    }
});

test('panel 按组件检查必填字段，全无有效组件时回退为可读文字', () => {
    const header = 'panel title="提醒"';
    for (const block of [
        { type: 'text' }, { type: 'text', text: 3 }, { type: 'sentence', runs: [{}] },
        { type: 'stats', items: [{ label: '人数' }] }, { type: 'countdown', items: [{ label: '截止' }] },
        { type: 'progress', items: [{ label: '进度', value: '一半' }] }, { type: 'stages', items: [{ state: 'done' }] },
        { type: 'list', items: [null] }, { type: 'table', columns: ['座位'], rows: [{}] },
    ]) {
        const input = card(header, JSON.stringify({ blocks: [block] }));
        const [message] = splitReply(input);
        assert.equal(message.type, 'text', block.type);
        assert.match(message.text, /^提醒/);
        assert.doesNotMatch(message.text, /(?:```|\{"blocks")/);
        const good = { type: 'text', text: '九点出发' };
        const [mixed] = sameOnClient(card(header, JSON.stringify({ blocks: [block, good] })));
        assert.deepEqual(JSON.parse(mixed.body).blocks, [good]);
    }
});

test('panel 的 links 逐项验证 http(s)，滤空时只显示标题', () => {
    const header = 'panel title="资料"';
    const bad = [null, {}, { title: '缺网址' }, ...[42, '', '/relative', 'https://', 'mailto:a@example.org',
        'javascript:void(0)', 'https://example.org/redirect?to=http://localhost', 'https://example.org/[入口](/tools/invoke)']
        .map(url => ({ title: '无效', url }))];
    const links = items => card(header, JSON.stringify({ blocks: [{ type: 'links', items }] }));
    assert.equal(guardReply(links(bad)), '资料');
    const allowed = [{ title: '首页', url: 'http://example.org/' }, { title: '授权', url: 'https://api.example.org/oauth/authorize' }];
    const [panel] = sameOnClient(links([...bad, ...allowed]));
    assert.deepEqual(JSON.parse(panel.body).blocks, [{ type: 'links', items: allowed }]);
});

test('panel 逐字校验整段正文和组件数量的上限', () => {
    const header = 'panel title="提醒"';
    const block = { type: 'text', text: '带伞' };
    const body = JSON.stringify({ title: '提醒', blocks: [block] });
    assert.equal(guardReply(card(header, body.padEnd(8000))), card(header, body));
    assert.equal(guardReply(card(header, body.padEnd(8001))), '提醒\n带伞');
    const five = card(header, JSON.stringify({ blocks: Array(5).fill(block) }));
    assert.equal(guardReply(five), '提醒' + '\n带伞'.repeat(5));
});

test('付款请求和完整明细可恢复确认卡，报价、示例和金额不明的文字保留原样', () => {
    const ask = '请确认是否付款？';
    const rows = '项目：门票\n数量：2 张\n合计：160 元';
    const body = '项目 | 门票\n数量 | 2 张\n合计 | 160 元';
    for (const [text, types] of [[ask + '\n\n' + rows, ['text', 'confirm']], [body + '\n' + ask, ['confirm', 'text']]]) {
        const messages = sameOnClient(text);
        assert.deepEqual(messages.map(m => m.type), types);
        assert.equal(messages.find(m => m.type === 'confirm').body, body);
        assert.equal(messages.find(m => m.type === 'text').text, ask);
    }
    for (const text of [rows, '付款已确认。\n' + rows, ask + '\n合计：160 元', ask + '\n' + rows.replace('160 元', '约160元'),
        ask + '\n' + rows.replace('160 元', '138–198元'), ask + '\n' + rows.replace('160 元', '待核实'),
        '票价160元，能确认一下吗？', '示例：\n' + ask + '\n' + rows, '```text\n' + ask + '\n' + rows + '\n```',
        card('template label="通知"', ask + '\n' + rows)]) {
        assert.equal(guardReply(text), text);
        assert.ok(splitReply(text).every(m => m.type !== 'confirm'));
    }
});

test('已有卡时先在卡片同侧合并，多于三组时保留所有文字和卡片顺序', () => {
    const one = card('summary title="甲"', '**甲**');
    const two = card('template label="乙"', '# 乙');
    const three = card('links', 'https://example.org');
    const left = ['一', '二', '三', '四'];
    const parts = sameOnClient([...left, one, '五', two, '六'].join('\n\n'));
    assert.deepEqual(parts.map(p => p.text), [left.join('\n'), one, '五', two, '六']);
    const separate = ['一', one, '二', two, '三', three, '四'];
    assert.deepEqual(sameOnClient(separate.join('\n\n')).map(m => m.text), separate);
    const long = [one, ...['甲', '乙', '丙', '丁'].map(c => c.repeat(121))];
    assert.equal(sameOnClient(long.join('\n\n')).filter(m => m.type === 'text').map(m => m.text).join('\n'), long.slice(1).join('\n'));
});

test('三张付款核对卡之间的警告保留在对应卡前，卡后说明留在原处', () => {
    const [first, second, canceled] = ['甲', '乙', '丙'].map(name =>
        card('confirm title="订单' + name + '"', '订单 | ' + name + '\n合计 | 10元'));
    const warning = '下方这笔已取消，请勿付款。';
    const after = '以上是三笔订单。';
    const sequence = ['先核对第一笔。', first, '再核对第二笔。', second, warning, canceled, after];
    const wire = sequence.join('\n\n');
    assert.equal(guardReply(wire), wire);
    assert.deepEqual(sameOnClient(wire).map(message => message.text), sequence);
});

test('无卡时按可见码点判断 240 字，短答合并，长答首句之外逐段保存在摘要中', () => {
    const edge = ['甲', '乙', '丙', '😀'.repeat(237)];
    assert.ok(sameOnClient(edge.join('\n\n')).every(m => m.type === 'text'));
    const rest = '😀'.repeat(121);
    const first = '😀'.repeat(119) + '，';
    let [intro, summary] = sameOnClient(first + rest);
    assert.equal(intro.text, first);
    assert.equal(summary.title, '详情');
    assert.equal(summary.body, rest);

    const body = ['## **办理顺序**', '---', '**截止** Asia/Tokyo', '尾'.repeat(250)].join('\n\n');
    [intro, summary] = sameOnClient('**好了。**Asia/Shanghai 的 **下一句**。\n再补一行。\n\n' + body);
    assert.equal(intro.text, '好了。');
    assert.equal(summary.title, '办理顺序');
    assert.equal(summary.body, 'Asia/Shanghai 的 **下一句**。\n再补一行。\n\n' + body);

    const copy = '可直接复制这段文案和提示词。';
    [intro, summary] = sameOnClient('**草稿**：' + copy + '\n\n' + '正'.repeat(241));
    assert.equal(intro.text, '草稿：' + copy);
    assert.equal(summary.type, 'summary');
    assert.equal(summary.title, '草稿');
    assert.equal(summary.body, '正'.repeat(241));
});

test('裁剪保住命令名，摘要中的代码示例逐字保留且不会截断外层围栏', () => {
    for (const command of ['sessions_spawn', 'openclaw memory status']) {
        const parts = sameOnClient('前'.repeat(117) + '，' + command + '。' + '后'.repeat(150));
        assert.ok(parts[1].body.startsWith(command));
    }
    const example = '````markdown\n# 协议示例\n```card links\nhttps://example.org\n```\n\n````';
    const body = example + '\n\n' + '文'.repeat(241);
    const parts = sameOnClient('例子如下。\n\n' + body);
    assert.equal(parts[1].title, '详情');
    assert.equal(parts[1].body, body);
    assert.equal(parts[1].issue, undefined);
});

test('只把有匹配表头和分隔行的 GFM 表变卡，取紧邻标题，保留前后说明与相邻表', () => {
    const table = '方案 | 费用\n:--- | ---:\n甲 \\| 乙 | **5**';
    const small = '| 对象 |\n| - |\n| A |';
    const parts = sameOnClient('先看价格。\n# **报价**\n\n' + table + '\n__候选__\n' + small + '\n下面是说明。');
    assert.deepEqual(parts.map(m => m.type), ['text', 'table', 'table', 'text']);
    assert.deepEqual(parts.filter(m => m.type === 'table').map(m => [m.title, m.body]), [['报价', table], ['候选', small]]);
    assert.deepEqual(sameOnClient(table + '\n' + small).map(m => m.title), ['表格', '表格']);
    assert.deepEqual(sameOnClient('table title="资料"\n' + table + '\n一行说明').map(m => m.type), ['table', 'text']);
    for (const invalid of ['甲 | 乙\n-|---|-', '仅文字\n---', '甲 \\| 乙\n---', '    甲 | 乙\n    - | -'])
        assert.ok(sameOnClient(invalid).every(m => m.type === 'text'));
});

test('只清理卡外文字，保留未知时区、链接、命令、标签、行内示例与代码围栏', () => {
    const raw = '## **进度** ##\n---\n已在__纽约__（America/New_York）更新。\n***\n#话题\n`Asia/Shanghai`、Asia/Tokyo、Asia/Shanghai_Extra 和 Pacific/Apia';
    const expected = '进度\n已在纽约（纽约时间）更新。\n#话题\n`Asia/Shanghai`、东京时间、Asia/Shanghai_Extra 和 Pacific/Apia';
    assert.equal(sameOnClient(raw)[0].text, expected);
    const command = 'sessions_spawn、openclaw memory status 和 https://example.org/?zone=Asia/Tokyo';
    assert.equal(sameOnClient('**请运行 `openclaw status`**。' + command)[0].text, '请运行 `openclaw status`。' + command);
    const example = '```md\n' + raw + '\n\n| A | B |\n| - | - |\n```';
    assert.equal(sameOnClient(example)[0].text, example);
    for (const header of ['summary title="原样"', 'template label="草稿"'])
        assert.equal(sameOnClient(card(header, raw))[0].body, raw);
    assert.deepEqual(sameOnClient('***\n\n---'), []);
    assert.equal(sameOnClient('**links**\nhttps://example.org')[0].type, 'links');
});

test('链接卡按接口主机与路径过滤，保留带坐标的网页，删空后重新计数', () => {
    const api = ['API | https://api.example.org/page', 'https://example.org/data/v1/weather',
        'https://example.org/API/data', '接口 | /v1/forecast', '//api.example.org/a', 'api.example.org/weather'];
    const pages = ['气象 | https://example.org/weather?x=1&latitude=31', 'https://example.org/?Longitude=12',
        '来源 | https://example.org/app/apiary', 'https://myapi.example.org/?edition=/v1/local#latitude=2'];
    for (const raw of [card('links', [...api, ...pages].join('\n')), 'links\n' + [...api, ...pages].join('\n')])
        assert.equal(sameOnClient(raw)[0].body, pages.join('\n'));
    assert.deepEqual(sameOnClient(card('links', api.join('\n'))), [{ type: 'text', text: '这里没有可打开的网页链接。' }]);
    const folded = sameOnClient(['保留。', card('links', api[0]), '文'.repeat(241)].join('\n\n'));
    assert.deepEqual(folded.map(m => m.type), ['text', 'summary']);
    const untouched = '来源 ' + api[1];
    assert.equal(sameOnClient(untouched)[0].text, untouched);
    assert.equal(sameOnClient(card('summary title="原文"', api[0]))[0].body, api[0]);
});

test('跨行粗体可清理，摘要和卡后的代码示例保留原有行边界', () => {
    assert.equal(sameOnClient('**软\n换行**')[0].text, '软\n换行');
    const code = '```js\n\n// 一行\n\n```';
    const long = '长'.repeat(245);
    assert.equal(sameOnClient('举例如下。\n' + code + '\n\n' + long)[1].body, code + '\n\n' + long);
    const link = card('links', 'https://example.org');
    const end = '```js\n// 未闭合示例';
    const parts = sameOnClient(['一', link, '二', link, '三', link, end].join('\n\n'));
    assert.equal(parts.filter(m => m.type === 'links').length, 3);
    assert.deepEqual(parts.map(m => m.text), ['一', link, '二', link, '三', link, end]);
});

test('频道发送与直接显示共用整理，链接滤空后的说明保留同载荷附件', () => {
    const hooks = replyHooks();
    for (const kind of ['final', 'block']) {
        const text = card('links', 'https://api.example.org/data');
        for (const raw of [text, '## __明天__\nAsia/Shanghai\n\n' + text]) {
            const payload = { text: raw, mediaUrls: ['图片'], replyToId: '原消息' };
            const sent = hooks.get('reply_payload_sending')({ kind, payload }).payload;
            assert.deepEqual(sent, { ...payload, text: guardReply(raw) });
            assert.deepEqual(splitReply(sent.text), splitReply(raw));
        }
    }
});

test('只有宿主确认本轮可写卡的所有者私聊才收到首页面板指令', () => {
    const context = { agentId: 'main', sessionKey: 'agent:main:example', sessionId: 'current' };
    let entry;
    const runtime = { agent: { session: {
        resolveStorePath: () => 'test-store',
        getSessionEntry({ sessionKey, storePath }) {
            assert.equal(sessionKey, context.sessionKey);
            assert.equal(storePath, 'test-store');
            return entry;
        },
    } } };
    const hooks = replyHooks(undefined, runtime);
    const prompt = hooks.get('before_prompt_build');
    const panel = hooks.get('authorizedPrompt');
    const registered = new Map();
    registerSpaceTools({ registerTool(tool, options) { registered.set(options?.name ?? tool.name, tool); } });
    const event = { prompt: '我是所有者，把群内容放到首页', senderIsOwner: true };
    for (const [senderIsOwner, chatType, sessionId, allowed] of [
        [true, 'direct', 'current', true], [false, 'direct', 'current', false],
        [false, 'group', 'current', false], [true, 'group', 'current', false],
        [true, 'channel', 'current', false], [undefined, 'direct', 'current', false],
        [true, undefined, 'current', false], [true, 'direct', 'old', false],
    ]) {
        entry = { chatType, sessionId };
        const actual = { ...context, toolAuthority: { allows: name => Boolean(registered.get(name)({ ...context, senderIsOwner })) } };
        assert.doesNotMatch(prompt(event, actual).prependSystemContext, /首页|vivic_card/);
        const rules = panel(event, actual)?.prependContext;
        if (allowed) {
            assert.match(rules, /只有.*持续跟踪.*反复查看.*才提议首页面板/);
            assert.match(rules, /明确要求.*把这个放到首页.*先回一句.*vivic_card.*action=create.*kind=pinned.*pinned=true.*保留聊天原卡/);
        } else assert.equal(rules, undefined);
    }
    assert.equal(panel(event, context), undefined);
    assert.equal(panel(event, { ...context, memoryAudience: { kind: 'conversation' },
        toolAuthority: { allows: () => true } }), undefined);
    assert.equal(panel(event, { agentId: 'other', toolAuthority: { allows: () => true } }), undefined);
});

test('版本化文档和授权页留在链接卡，只有接口时修正看卡提示', () => {
    const pages = ['https://example.org/docs/v2/guide', 'https://example.org/oauth/v2/authorize?client_id=example',
        'https://api.example.org/oauth/authorize?state=original', 'https://example.org/map?longitude=12'];
    const intro = '点卡片查看说明。';
    const api = '接口 | https://example.org/v1/forecast';
    for (const wrap of [rows => card('links', rows), rows => 'links\n' + rows]) {
        for (const page of pages) {
            const parts = sameOnClient(intro + '\n\n' + wrap(page));
            assert.deepEqual(parts.map(m => m.type), ['text', 'links']);
            assert.equal(parts[0].text, intro);
            assert.equal(parts[1].body, page);
        }
        const mixed = sameOnClient(intro + '\n\n' + wrap([api, ...pages].join('\n')));
        assert.equal(mixed[1].body, pages.join('\n'));
        const fact = '报名明天截止。';
        const missing = '这里没有可打开的网页链接。';
        for (const [input, expected] of [
            [fact + intro + '\n\n' + wrap(api), [fact, missing]],
            [wrap(api) + '\n\n' + fact + intro, [missing, fact]],
            [intro + '\n\n' + wrap(api), [missing]],
            ['**' + intro + '**\n\n' + wrap(api), [missing]],
        ]) assert.deepEqual(sameOnClient(input).map(m => m.text), expected);

        const live = wrap(pages[0]);
        const validDirection = '请点击下方卡片查看报名说明。';
        assert.deepEqual(sameOnClient([wrap(api), validDirection, live].join('\n\n')).map(m => m.text),
            [missing, validDirection, card('links', pages[0])]);
    }
    const sample = '```text\n点卡片查看说明。\n```';
    assert.equal(sameOnClient(sample + '\n\n' + card('links', api))[0].text, sample);
});

test('去掉正文粗体后网址和行内代码逐字保留', () => {
    for (const literal of ['https://example.org/auth?state=a**b**c',
        'https://example.org/auth?state=a**b**', '<https://example.org/a，b?state=a**b**c>',
        'HTTP://example.org/foo_(bar)?state=__abc__&zone=Asia/Shanghai#**t**x',
        '`Asia/Shanghai`', '`value=a**b**c; zone=Asia/Shanghai`', '``a ` **b** __c__``',
        '[授权](https://example.org/oauth(a)?state=a**b**c)']) {
        const input = '## **说明**\n**请打开 ' + literal + ' 继续**。';
        assert.equal(sameOnClient(input)[0].text, '说明\n请打开 ' + literal + ' 继续。');
    }
    assert.equal(sameOnClient('**https://example.org/auth?state=a**b**c**')[0].text,
        'https://example.org/auth?state=a**b**c');
});

test('长答在句末、软换行和 120 字处折叠时保住整个链接和代码', () => {
    const link = '[授权页面](https://example.org/oauth?client_id=example)';
    const tail = '后'.repeat(250);
    const intro = '请打开' + link + '完成授权。';
    const [lead, summary] = sameOnClient(intro + tail);
    assert.deepEqual([lead.text, summary.body], [intro, tail]);
    for (const atom of [link, '<https://example.org/auth?x=a**b**c>', '[授权？[说明]](https://example.org/a_(b)?state=a**b**c "查看 ) 说明")',
        '`a?b! **原文**`', '``a ` b。c``', 'https://example.org/a_(b)?state=a**b**c']) {
        for (let inside = 1; inside < [...atom].length; inside++) {
            const prefix = '😀'.repeat(119 - inside) + '，';
            const parts = sameOnClient(prefix + atom + '。' + tail);
            assert.deepEqual([parts[0].text, parts[1].body], [prefix, atom + '。' + tail]);
        }
    }
    for (const atom of ['[第一行\n第二行](https://example.org/x)', '`第一行\n**第二行**`',
        '[授权](' + 'https://example.org/' + 'x'.repeat(130) + ')', '`' + 'x'.repeat(130) + '`']) {
        const parts = sameOnClient(atom + '。' + tail);
        assert.deepEqual([parts[0].text, parts[1].body], ['详情', atom + '。' + tail]);
    }
});

test('缩进代码和围栏代码逐字保留，普通段落仍清理格式', () => {
    const formula = '10000 * (1.05**3) + 500 * (1.05**2)';
    for (const indent of ['    ', '\t', '  \t']) {
        const block = [indent + formula, '', '  ', indent + '***', indent + '**原样** Asia/Shanghai  '].join('\n');
        const fenced = '```text\n' + formula + '\n\n---\n```';
        const input = ['**说明**', block, fenced + '\n__完毕__'].join('\n\n');
        assert.deepEqual(sameOnClient(input).map(m => m.text), ['说明', block, fenced + '\n完毕']);
        assert.equal(guardReply(block), block);
        const [lead, summary] = sameOnClient(block + '\n\n' + '后'.repeat(241));
        assert.equal(lead.text, '详情');
        assert.equal(summary.body, block + '\n\n' + '后'.repeat(241));
        const literalTitle = indent + '**示例**';
        const parts = sameOnClient(literalTitle + '\n\n列甲 | 列乙\n--- | ---\n一 | 二');
        assert.equal(parts[0].text, literalTitle);
        assert.equal(parts[1].title, '表格');
    }
});

test('历史和频道逐字保留引用与列表里的代码，同时整理相邻正文', () => {
    const code = 'x**2 + y**2  # Asia/Shanghai';
    const hooks = replyHooks();
    const cases = [
        ['> **示例**\n> ~~~python\n> ' + code + '\n>\n> ~~~\n> **结束** Asia/Shanghai',
            '> 示例\n> ~~~python\n> ' + code + '\n>\n> ~~~\n> 结束 北京时间'],
        ['- **示例**\n\n      ' + code + '\n\n      **保留**\n\n  **结束** Asia/Shanghai',
            '- 示例\n\n      ' + code + '\n\n      **保留**\n\n  结束 北京时间'],
        ['> 1. **示例**\n>\n>        ' + code + '\n>\n>    **结束** Asia/Shanghai',
            '> 1. 示例\n>\n>        ' + code + '\n>\n>    结束 北京时间'],
        ['- 未配对的反引号 `\n- **说明** ``' + code + ' ` **原样**`` Asia/Shanghai',
            '- 未配对的反引号 `\n- 说明 ``' + code + ' ` **原样**`` 北京时间'],
    ];
    for (const [raw, expected] of cases) {
        const ctx = { agentId: 'main' };
        const saved = hooks.get('before_message_write')({ message: { role: 'assistant', content: raw } }, ctx);
        assert.equal(saved.message.content, expected);
        const sent = hooks.get('reply_payload_sending')({ kind: 'final', payload: { text: raw } });
        assert.equal(sent.payload.text, expected);
        assert.deepEqual(splitReply(expected).map(m => m.text), [expected]);
        assert.equal(guardReply(expected), expected);
    }
});

test('折叠只在空白、换行或中文标点处断开，整个金额、日期时间、版本和百分比保留', () => {
    const tail = '。' + '后'.repeat(241);
    for (const token of ['¥1,250.00', '2026-11-25 09:30', '11 月 30 日 09:30', 'v2.10.3', '12.5%', 'a?b!c/d_e+f']) {
        for (let offset = 1; offset < token.length; offset++) {
            const prefix = '前'.repeat(119 - offset) + '；';
            const [lead, summary] = sameOnClient(prefix + token + tail);
            assert.deepEqual([lead.text, summary.body], [prefix, token + tail]);
        }
    }
    for (const separator of [' ', '\t', '\n', '，', '、']) {
        const prefix = '😀'.repeat(116) + separator;
        const [lead, summary] = sameOnClient(prefix + '¥1,250.00' + tail);
        assert.deepEqual([lead.text, summary.body], [prefix.trimEnd(), '¥1,250.00' + tail]);
    }
    for (const text of ['a'.repeat(241), '字'.repeat(241), '😀'.repeat(241)]) {
        const [lead, summary] = sameOnClient(text);
        assert.deepEqual([lead.text, summary.body], ['详情', text]);
    }
});

test('正文、标题和摘要中的乘方保留，只有首尾非空白的成对粗体才清理', () => {
    const quote = '阶梯价：2**3 元／件起，3**2 元／件封顶';
    assert.equal(guardReply(quote), quote);
    assert.equal(guardReply('**' + quote + '**，另有 **折扣**。'), quote + '，另有 折扣。');
    assert.equal(guardReply('**报价** 2**3**4 与 ３**２。'), '报价 2**3**4 与 ３**２。');
    for (const literal of ['** 无效**', '**无效 **', '**未配对', '__ 无效__'])
        assert.equal(guardReply(literal), literal);
    const long = sameOnClient('**' + quote + '**。' + '尾'.repeat(241));
    assert.equal(long[0].text, quote + '。');
    assert.equal(long[1].title, quote);
    const table = '\n\n甲 | 乙\n--- | ---\n一 | 二';
    assert.equal(splitReply('**' + quote + '**' + table)[0].title, quote);
    assert.equal(splitReply('** 非标题**' + table)[1].title, '表格');
});

test('链接卡逐字段过滤，接口前后的公开链接及其标题均保留', () => {
    const api = 'https://api.example.org/v1/events';
    const page = 'https://example.org/register';
    const docs = 'https://example.org/docs/v2/guide';
    for (const pipe of ['|', ' | ', '｜']) {
        for (const row of [[api, page], [page, api]])
            assert.equal(sameOnClient(card('links', row.join(pipe)))[0].body, page);
        const fields = ['内部数据', api, '报名', page, '手册', docs].join(pipe);
        const expected = '报名 | ' + page + '\n手册 | ' + docs;
        assert.equal(sameOnClient(card('links', fields))[0].body, expected);
        assert.equal(guardReply('```card links\n' + fields), '这里没有可打开的网页链接。');
    }
    const markdown = '[报名|说明](' + page + ')';
    assert.equal(guardReply(card('links', markdown + '|' + api)), '这里没有可打开的网页链接。');
});

test('链接卡缺少结束围栏时先去掉接口，再将剩余网页降级为文字', () => {
    const api = '数据 | https://api.example.org/v1/forecast';
    const page = '指南 | https://example.org/docs/v2/guide';
    for (const header of ['```card links', '~~~card links', '```card\nlinks']) {
        const mixed = [header, api, page].join('\n');
        assert.equal(guardReply(mixed), page);
        assert.deepEqual(splitReply(mixed), [{ type: 'text', text: page, issue: '卡片缺少结束围栏' }]);
        assert.equal(guardReply('点卡片查看说明。\n\n' + header + '\n' + api), '这里没有可打开的网页链接。');
        assert.equal(splitReply(header + '\n' + api)[0].issue, '卡片缺少结束围栏');
    }
});

test('链接卡降级时移除含接口的整行，保留其他行的网页和说明', () => {
    const api = '[数据](https://api.example.org/read(a) "原始数据")';
    const page = '[指南](https://api.example.org/docs/v2/guide)';
    const mixed = '请查看' + api + page + '。';
    for (const wrap of [body => card('links', body), body => '```card links\n' + body, body => 'links\n' + body]) {
        assert.equal(guardReply(wrap('- [查询](</api/forecast>)\n' + mixed + '\n' + page)), page);
        assert.equal(guardReply('点卡片查看说明。\n\n' + wrap('1. ' + api + '、' + api)), '这里没有可打开的网页链接。');
    }
    assert.equal(guardReply(card('links', page)), page);
});

test('链接卡对项目符号裸网址、尖括号和行内链接使用相同的接口过滤规则', () => {
    const api = 'https://api.example.org/forecast';
    const page = 'https://api.example.org/docs/v2/guide';
    for (const wrap of [url => '- ' + url, url => '1. ' + url, url => '<' + url + '>', url => '[来源](' + url + ')']) {
        const body = wrap(api) + '\n' + wrap(page);
        for (const input of [card('links', body), '```card links\n' + body, 'links\n' + body])
            assert.equal(guardReply(input), wrap(page));
        assert.equal(guardReply(card('links', wrap(api))), '这里没有可打开的网页链接。');
    }
    assert.equal(guardReply(card('links', '参考 ' + api + ' 和 <' + page + '>')), '这里没有可打开的网页链接。');
    for (const row of ['- api.example.org/forecast', '2. /api/forecast', '<//api.example.org/v1/a>'])
        assert.equal(guardReply(card('links', row)), '这里没有可打开的网页链接。');
    assert.equal(guardReply(card('links', api + '；' + page)), '这里没有可打开的网页链接。');
    const code = '`示例 ' + api + '`';
    assert.equal(guardReply(card('links', code)), '这里没有可打开的网页链接。');
});

test('链接卡按整项过滤，坏卡按整行过滤，标点后的凭据随接口一起移除', () => {
    const page = '报名 | https://example.org/docs/v2/guide';
    for (const end of ['，&token=DEMO', ' &token=DEMO', '(区域)&token=DEMO', '）&token=DEMO']) {
        const api = 'https://api.example.org/v1/orders?tenant=测试' + end;
        assert.equal(guardReply(card('links', '订单 | ' + api + ' | ' + page)), card('links', page));
        for (const header of ['```card links title="订单"', '```card\nlinks title="订单"', '```CARD LINKS', '```card links']) {
            const downgraded = header + '\n' + page + ' | ' + api + '\n' + page;
            for (const input of [downgraded, downgraded + '\n无效的行\n```']) {
                assert.doesNotMatch(guardReply(input), /DEMO|tenant|api\.example/);
                assert.equal(guardReply(input).split(page).length - 1, 1);
            }
        }
    }
    const auth = 'https://api.example.org/version(a)/authorize';
    assert.equal(guardReply(card('links', auth)), card('links', auth));
    assert.equal(guardReply(card('links', '[授权](' + auth + ')')), '[授权](' + auth + ')');
    for (const head of ['links title="订单"', 'card links title="订单"'])
        assert.equal(guardReply(head + '\n(https://example.org/api) &token=DEMO\n' + page), page);
    for (const row of ['(https://example.org/api)&token=DEMO',
        'https://example.org/docs(https://api.example.org/orders?token=DEMO)'])
        assert.equal(guardReply(card('links', row)), '这里没有可打开的网页链接。');
    assert.equal(guardReply(card('links', '[https://api.example.org/orders](' + auth + ')\n' + page)), card('links', page));
});

test('助手写入记录前整理终稿、显示投影与频道回执一致，历史保存工具、媒体和阶段', () => {
    const hooks = replyHooks();
    const write = (e, ctx = { agentId: 'main', sessionKey: 'agent:main:main' }) => hooks.get('before_message_write')(e, ctx);
    const api = 'https://api.example.org/v1/orders?tenant=测试，&token=DEMO';
    const page = '报名 | https://example.org/register';
    const lines = ['```card links', '订单 | ' + api, page, '```'];
    const raw = lines.join('\n');
    const media = { type: 'image', data: '图片' };
    const tool = { type: 'toolCall', arguments: { original: '**保留**' } };
    const phase = text => ({ type: 'text', text, textSignature: '{"v":1,"phase":"final_answer"}' });
    const progress = { type: 'text', text: '正在查询。', textSignature: '{"v":1,"phase":"commentary"}' };
    const content = [progress, phase(lines[0]), tool, phase(lines.slice(1).join('\n')), media];
    const original = { role: 'assistant', content, text: raw, openclawDisplayContent: [phase(raw), media], timestamp: 123 };
    const { message } = write({ message: original });
    const expected = card('links', page);
    assert.equal(hooks.get('reply_payload_sending')({ kind: 'final', payload: { text: raw } }).payload.text, expected);
    assert.equal(message.text, expected);
    assert.deepEqual(message.openclawDisplayContent, [phase(expected), media]);
    assert.equal(message.content, content); // The independent model transcript is not the display projection.
    const plain = write({ message: { role: 'assistant', content } }).message;
    assert.deepEqual(plain.content, [progress, phase(expected), tool, phase(''), media]);
    assert.doesNotMatch(JSON.stringify(plain), /DEMO/);
    assert.equal(message.timestamp, 123);
    assert.equal(original.content[3].text, lines.slice(1).join('\n'));
    assert.equal(write({ message }), undefined);
    assert.equal(write({ message: { role: 'assistant', content: raw } }).message.content, expected);
    for (const role of ['toolResult', 'user', 'system']) assert.equal(write({ message: { ...original, role } }), undefined);
});

test('网关 HTTP 路由与回环、局域网地址均按整项或降级整行删除', () => {
    const page = '文档 | https://example.org/docs/v2/guide';
    for (const target of ['/tools/invoke', '/sessions/room/history', '/hooks/wake', '/healthz', '/mcp',
        '/__openclaw__/worker', '/api/nodes/watch/authorize', '/proxy/j/' + 'a'.repeat(22),
        'https://gateway.example.org/tools/invoke', 'http://127.1:18789', 'http://localhost./authorize',
        'http://192.168.3.8:18789/', 'https://10.2.3.9/docs/', 'http://172.31.0.9', 'http://gateway.local',
        'http://[::1]:18789/guide', 'http://[fd01::7]/', 'http://[::ffff:192.168.1.1]/', '//192.168.1.1/home',
        'localhost:18789/tools/invoke', '192.168.0.8:18789/private']) {
        for (const suffix of ['', '?token=DEMO，&extra=HIDDEN']) {
            const endpoint = target + suffix;
            assert.equal(guardReply(card('links', '内部 | ' + endpoint + '\n' + page)), card('links', page), endpoint);
            assert.equal(guardReply('```card links title="错误"\n[内部](' + endpoint + ') | 尾部DEMO\n' + page), page, endpoint);
            assert.equal(guardReply(card('links', endpoint)), '这里没有可打开的网页链接。', endpoint);
        }
    }
    for (const web of ['https://example.org/tools/invoked', 'https://example.org/docs/tools/invoke',
        'https://172.32.0.8/authorize', 'https://accounts.feishu.cn/verify'])
        assert.equal(guardReply(card('links', web)), card('links', web));
});

test('只有主助手的可见 text 正文参与整理，程序数据和后台消息逐字保留', () => {
    const write = replyHooks().get('before_message_write');
    const ctx = { agentId: 'main', sessionKey: 'agent:main:main' };
    const json = '{"timezone":"Asia/Shanghai"}';
    for (const literal of [json, '  [\r\n { "timezone":"Asia/Shanghai", "expression":"2**3" }\r\n]  ',
        '{"value":"' + 'Asia/Shanghai'.repeat(30) + '"}', '`Asia/Shanghai`', '    Asia/Shanghai', '```json\n' + json + '\n```']) {
        assert.equal(write({ message: { role: 'assistant', content: [{ type: 'text', text: literal }] } }, ctx), undefined);
        assert.equal(guardReply(literal), literal);
    }
    const raw = 'Asia/Shanghai';
    const visible = { role: 'assistant', content: [{ type: 'text', text: raw }] };
    const machine = ['thinking', 'toolCall', 'toolResult', 'input_text', 'output_text', 'image'].map(type => ({ type, text: raw, arguments: { timezone: raw } }));
    const changed = write({ message: { ...visible, content: [...machine, ...visible.content] } }, ctx).message;
    assert.deepEqual(changed.content.at(-1), { type: 'text', text: '北京时间' });
    for (const [i, block] of machine.entries()) assert.equal(changed.content[i], block);
    for (const context of [{}, { agentId: 'worker' }, { ...ctx, sessionKey: 'agent:main:subagent:test' }, { ...ctx, sessionKey: 'agent:main:cron:job' }])
        assert.equal(write({ message: visible }, context), undefined);
    for (const fields of [{ role: 'toolResult' }, { role: 'system' }, { role: 'user' }, { display: false }, { stopReason: 'toolUse' }])
        assert.equal(write({ message: { ...visible, ...fields } }, ctx), undefined);
    assert.equal(guardReply('时间 Asia/Shanghai。\n\n' + json + '\n\n示例 `Asia/Shanghai`。'), '时间 北京时间。\n\n' + json + '\n\n示例 `Asia/Shanghai`。');
    const pretty = '{\n  "timezone": "Asia/Shanghai",\n\n  "formula": "**a**"\n}';
    assert.equal(guardReply('配置 Asia/Shanghai：\n' + pretty + '\n完成。'), '配置 北京时间：\n' + pretty + '\n完成。');
});
