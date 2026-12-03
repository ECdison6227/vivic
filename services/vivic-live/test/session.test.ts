import { test } from 'node:test';
import assert from 'node:assert/strict';
import { announcementParts } from '../src/announcement.ts';
import { harness, llmText, llmTool, sleep } from './helpers.ts';

test('voice-only session pushes a cleaned Space card and speaks the conclusion in the same run', async t => {
  const title = '🌤'.repeat(40);
  const card = {
    title, icon: 'sun', blocks: [
      { type: 'stats', items: [{ label: '气温', value: '24', unit: '℃', suffix: '当前' }] },
      { type: 'sentence', runs: [{ text: '带伞 ' }, { text: '以防阵雨', secondary: true }], aside: '午后出门' },
      { type: 'countdown', items: [{ label: '出发', date: '2028-02-29 12:00' }] },
      { type: 'list', id: 'packing', ordered: true, items: [{ title: '雨伞', done: false, day: '2028-02-29', lines: ['折叠伞'] }] },
    ],
  };
  const args = { ...card, title: title + '超出', debug: true, blocks: [
    { type: 'stats', text: '忽略', items: [{ ...card.blocks[0].items![0], debug: true }] }, ...card.blocks.slice(1),
  ] };
  const answer = '午后可能有雨，出门带把伞。';
  const h = harness({ llm: b => b.messages.some((m: any) => m.role === 'tool')
    ? llmText(answer) : llmTool('weather_card', 'show_card', JSON.stringify(args)) }, { voiceOnly: true });
  t.after(() => h.session.close());
  h.asr.say('午后出门要准备什么', true);
  const [pushed] = await h.waitFor('response.card');
  assert.deepEqual(pushed.data.card, card);
  const { run_id, turn_id, card_id } = pushed.data;
  assert.ok(run_id && turn_id && typeof card_id === 'string' && card_id.length > 0);
  assert.ok(h.requests[0].tools.some((tool: any) => tool.function.name === 'show_card'));
  assert.deepEqual(h.requests[1].messages.find((m: any) => m.role === 'tool'),
    { role: 'tool', tool_call_id: 'weather_card', content: '已显示在屏幕上' });
  const [audio] = await h.waitFor('response.audio.done');
  assert.deepEqual(audio.data, { run_id, turn_id });
  assert.deepEqual(h.find('output.transcript.done').map(e => e.data), [{ run_id, turn_id, text: answer }]);
  assert.ok(h.binaries > 0);
  h.send({ action: 'playback.completed', run_id, turn_id });
  await sleep(30); // let the normal follow-up scheduler drain
  assert.equal(h.requests.length, 2);
  assert.deepEqual(h.find('response.ended').map(e => e.data), [{ run_id, turn_id, status: 'completed' }]);
  assert.equal(h.find('response.card').length, 1);
  assert.equal(h.find('response.function_call_arguments.done').length, 0);
});

test('cards accompanying speech neither repeat it nor start another completion', async t => {
  const cards = [
    { title: '计划', blocks: [
      { type: 'text', text: '甲'.repeat(310) },
      { type: 'progress', items: [{ label: '准备', value: 25 }] },
      { type: 'stages', items: [{ label: '开始', state: 'current' }] },
      { type: 'links', items: [{ title: '详情', url: 'https://example.com/plan' }] },
    ] },
    { title: '比较', blocks: [{ type: 'table', columns: ['选项', '耗时'], rows: [
      ['甲', '半天'], { cells: ['乙', '一天'], tone: 'green', unknown: true },
    ] }] },
  ];
  const answers = ['我给你整理一下。选甲更快。', '选甲更快。'];
  let calls = 0;
  const h = harness({ llm: () => {
    const index = calls++;
    return llmTool('card_' + index, 'show_card', JSON.stringify(cards[index]), answers[index]);
  } });
  t.after(() => h.session.close());
  const ids = new Set();
  for (const [index, question] of ['请说一下计划', '比较一下两个选项'].entries()) {
    h.asr.say(question, true);
    const events = await h.waitFor('response.audio.done', index + 1);
    const audio = events[index].data;
    const event = h.find('response.card')[index].data;
    ids.add(event.card_id);
    assert.deepEqual(audio, { run_id: event.run_id, turn_id: event.turn_id });
    assert.equal(h.find('output.transcript.done')[index].data.text, answers[index]);
    h.send({ action: 'playback.completed', ...audio });
  }
  assert.equal(ids.size, 2);
  const [first, second] = h.find('response.card').map(e => e.data.card);
  assert.deepEqual(first.blocks, [{ type: 'text', text: '甲'.repeat(299) + '…' }, ...cards[0].blocks.slice(1)]);
  assert.deepEqual(second.blocks[0].rows, [{ cells: ['甲', '半天'] }, { cells: ['乙', '一天'], tone: 'green' }]);
  await sleep(30);
  assert.equal(h.requests.length, 2);
  assert.equal(h.find('response.ended').length, 2);
});

test('a card accompanied only by a preamble continues with one spoken conclusion in the same run', async t => {
  const card = { title: '路线', blocks: [{ type: 'text', text: '甲路线约十分钟。' }] };
  const opener = '我给你整理一下。';
  const conclusion = '走甲路线最快。';
  const h = harness({ llm: b => b.messages.some((m: any) => m.tool_call_id === 'route')
    ? llmText(conclusion) : llmTool('route', 'show_card', JSON.stringify(card), opener) });
  t.after(() => h.session.close());
  h.asr.say('该走哪条路线', true);
  const [audio] = await h.waitFor('response.audio.done');
  assert.equal(h.requests.length, 2);
  assert.equal(h.requests[1].tools, undefined);
  assert.equal(h.find('response.card').length, 1);
  assert.equal(h.find('response.card')[0].data.run_id, audio.data.run_id);
  assert.deepEqual(h.find('output.transcript.done').map(e => e.data), [{ ...audio.data, text: opener + conclusion }]);
  assert.equal(h.find('response.audio.started').length, 1);
  h.send({ action: 'playback.completed', ...audio.data });
  assert.equal(h.find('response.ended').length, 1);
});

test('rejected cards return the reason to the model without emitting an event', async t => {
  const textBlock = { type: 'text', text: '说明' };
  const cases: [unknown, RegExp][] = [
    [{ blocks: [textBlock] }, /title/],
    [{ title: '空', blocks: [] }, /blocks/],
    [{ title: '太多', blocks: Array(5).fill(textBlock) }, /blocks/],
    [{ title: '类型', blocks: [textBlock, { type: 'mindmap' }] }, /type/],
    [{ title: '清单', blocks: [{ type: 'list', items: [{ title: '一', done: 'yes' }] }] }, /done/],
    [{ title: '倒计时', blocks: [{ type: 'countdown', items: [{ label: '截止', date: '2027-02-29' }] }] }, /date/],
    [{ title: '链接', blocks: [{ type: 'links', items: [{ title: '打开', url: 'javascript:void(0)' }] }] }, /url/],
    [{ title: '太大', blocks: [{ type: 'sentence', runs: Array(12).fill({ text: '字'.repeat(200) }) }] }, /6 KB/],
  ];
  for (const [args, reason] of cases) {
    await t.test(reason.source, async t => {
      let n = 0;
      const h = harness({ llm: () => ++n === 1 ? llmTool('bad', 'show_card', JSON.stringify(args)) : llmText('我直接告诉你。') });
      t.after(() => h.session.close());
      h.asr.say('帮我整理一下', true);
      await h.waitFor('output.transcript.done');
      assert.equal(h.find('response.card').length, 0);
      assert.match(h.requests[1].messages.find((m: any) => m.tool_call_id === 'bad').content, reason);
    });
  }
});

test('cards:false hides and disables show_card until the session enables it again', async t => {
  const args = JSON.stringify({ title: '事项', blocks: [{ type: 'list', items: [], empty: '暂无事项' }] });
  const h = harness({ llm: () => llmTool('card', 'show_card', args, '今天没有待办。') });
  t.after(() => h.session.close());
  h.send({ action: 'session.update', session: { cards: false } });
  h.send({ action: 'session.update', session: { instructions: '尽量简洁' } });
  h.send({ action: 'session.update', session: { cards: true, tools: [{ name: 'show_card', description: '同名工具' }] } });
  assert.match(h.find('session.updated').at(-1).data.error, /show_card/);
  h.asr.say('说一下今天的事', true);
  const [audio] = await h.waitFor('response.audio.done');
  assert.ok(!h.requests[0].tools.some((tool: any) => tool.function.name === 'show_card'));
  assert.equal(h.find('response.card').length, 0);
  h.send({ action: 'playback.completed', ...audio.data });
  h.send({ action: 'session.update', session: { cards: true } });
  // 体验网关要求 session.updated 的 tools 为空，内置的 show_card 绝不能出现在里面
  assert.ok(h.find('session.updated').every(e => !(e.data.tools ?? []).includes('show_card')));
  assert.deepEqual(h.find('session.updated').at(-1).data.tools, []);
  h.asr.say('再给我看看', true);
  const [shown] = await h.waitFor('response.card');
  assert.deepEqual(shown.data.card, JSON.parse(args));
  assert.ok(h.requests[1].tools.some((tool: any) => tool.function.name === 'show_card'));
  assert.match(h.requests[1].messages.find((m: any) => m.role === 'tool').content, /已关闭/);
});

test('response.ended waits for the client playback.completed (client playback mode)', async () => {
  const h = harness({ llm: () => llmText('你好呀。') });
  h.asr.say('你好', true);
  const [done] = await h.waitFor('response.audio.done');
  assert.ok(done, 'audio.done sent when the last packet goes out');
  await sleep(200);
  assert.equal(h.find('response.ended').length, 0, 'not ended before the player confirms');
  h.send({ action: 'playback.completed', run_id: done.data.run_id, turn_id: done.data.turn_id });
  const ended = await h.waitFor('response.ended');
  assert.equal(ended[0].data.status, 'completed');
  h.session.close();
});

test('interrupt after 100 ms of audio does not claim the whole sentence was heard', async () => {
  const h = harness({ llm: () => llmText('明天上海多云转晴，最高十九度，最低十一度，东北风两级，空气质量很好。'), ttsChunks: 40, ttsDelayMs: 30 });
  h.asr.say('明天天气怎么样', true);
  await h.waitFor('response.audio.started');
  await sleep(120);
  h.asr.say('等一下', false);
  const [interrupted] = await h.waitFor('response.interrupted');
  assert.ok(interrupted.data.text.length < 8, `heard text too long: ${interrupted.data.text}`);
  assert.ok(h.find('response.audio.stop').length === 1);
  h.session.close();
});

test('backchannel and self-echo do not interrupt, stop words do', async () => {
  const h = harness({ llm: () => llmText('我们先看看今天的安排，请等一下吧，我马上就好。'), ttsChunks: 60, ttsDelayMs: 20 });
  h.asr.say('说说今天安排', true);
  await h.waitFor('response.audio.started');
  h.asr.say('嗯', false); h.asr.say('嗯', true);
  h.asr.say('今天的安排', false); // echo of its own voice
  await sleep(100);
  assert.equal(h.find('response.audio.stop').length, 0);
  h.asr.say('停', false);
  await h.waitFor('response.audio.stop');
  h.session.close();
});

test('tool follow-up keeps the original input_turn even after the user spoke again', async () => {
  let n = 0;
  const h = harness({ llm: () => (++n === 1 ? llmTool('call_a', 'lookup', '{"q":"x"}', '好的我查一下。') : n === 2 ? llmText('好的。') : llmText('查到了。')) });
  h.send({ action: 'session.update', session: { tools: [{ type: 'function', name: 'lookup', description: '查', execution_mode: 'async_query', read_only: true }] } });
  h.asr.say('帮我查一下', true); // u1
  const [call] = await h.waitFor('response.function_call_arguments.done');
  assert.equal(call.data.input_turn, 'u1');
  assert.equal(call.data.type, 'response.function_call_arguments.done');
  assert.equal(call.data.execution_mode, 'async_query');
  // finish the first run's playback, then the user says something else (u2)
  const [d1] = await h.waitFor('response.audio.done');
  h.send({ action: 'playback.completed', run_id: d1.data.run_id, turn_id: d1.data.turn_id });
  await h.waitFor('response.ended');
  h.asr.say('顺便问个别的', true);
  const done2 = await h.waitFor('response.audio.done', 2);
  h.send({ action: 'playback.completed', run_id: done2[1].data.run_id, turn_id: done2[1].data.turn_id });
  await h.waitFor('response.ended', 2);
  // late result for u1
  h.send({ action: 'conversation.item.create', item: { type: 'function_call_output', call_id: call.data.call_id, output: '{"ok":1}' } });
  await h.waitFor('conversation.item.created');
  h.send({ action: 'response.create', response: { call_ids: [call.data.call_id] } });
  await h.waitFor('response.audio.started', 3);
  const third = h.requests[2];
  const roles = third.messages.map((m: any) => m.role);
  const toolIdx = third.messages.findIndex((m: any) => m.role === 'tool');
  assert.equal(third.messages[toolIdx].content, '{"ok":1}', 'result stays in its tool message');
  assert.equal(third.messages[toolIdx - 1].tool_calls?.[0]?.id, 'call_a', 'tool message directly follows its assistant tool_calls');
  assert.ok(!third.messages.some((m: any) => m.role === 'system' && m.content.includes('{"ok":1}')), 'tool output is never promoted to system');
  assert.ok(roles.length > 0);
  h.session.close();
});

test('truncated or malformed tool calls are never dispatched and history stays well-formed', async () => {
  let n = 0;
  const h = harness({ llm: () => (++n === 1 ? llmTool('call_t', 'lookup', '{"q":', '', 'length') : n === 2 ? llmTool('call_n', 'delegate_task', 'null') : llmText('好的。')) });
  h.send({ action: 'session.update', session: { tools: [{ type: 'function', name: 'lookup', description: '查' }] } });
  h.asr.say('查一下', true);
  await sleep(300);
  assert.equal(h.find('response.function_call_arguments.done').length, 0);
  h.asr.say('再派个任务', true);
  await sleep(300);
  assert.equal(h.find('session.delegation.created').length, 0);
  h.asr.say('好吧', true);
  await sleep(300);
  const last = h.requests.at(-1);
  for (const [i, m] of last.messages.entries()) {
    if (m.role === 'assistant' && m.tool_calls) {
      for (const [k, c] of m.tool_calls.entries()) assert.equal(last.messages[i + 1 + k]?.tool_call_id, c.id, 'every tool_call has its tool reply');
    }
  }
  h.session.close();
});

test('TTS failure fails the run instead of crashing or reporting completed', async () => {
  const h = harness({ llm: () => llmText('你好，今天过得怎么样？'), ttsFail: true });
  h.asr.say('你好', true);
  const [ended] = await h.waitFor('response.ended');
  assert.equal(ended.data.status, 'failed');
  assert.ok(h.find('error').length >= 1);
  h.session.close();
});

test('sync batch waits for all results; delegation commentary dedupes and rejects after terminal', async () => {
  let n = 0;
  const h = harness({ llm: () => (++n === 1 ? llmTool('call_d', 'delegate_task', '{"objective":"订酒店"}') : llmText('好的，已经订好了。')) });
  h.asr.say('帮我订个酒店', true);
  const [created] = await h.waitFor('session.delegation.created');
  const id = created.data.delegation.id;
  assert.equal(created.data.input_turn, 'u1');
  const msg = { action: 'session.commentary.append', delegation_id: id, status: 'completed', content: '订好了', event_id: 'e1' };
  h.send(msg);
  h.send(msg); // retry: acked, no second follow-up
  const acks = await h.waitFor('session.commentary.appended', 2);
  assert.equal(acks.length, 2);
  h.send({ ...msg, event_id: 'e2', content: '又一条' });
  await sleep(50);
  assert.ok(h.find('error').some(e => e.data.error.code === 'delegation_terminal'));
  h.session.close();
});

test('finished background results are announced proactively, and re-queued if cut off before being heard', async () => {
  const announceReq = (b: any) => b.messages.some((m: any) => m.role === 'system' && String(m.content).includes('现在主动'));
  let delegated = false;
  const h = harness({
    llm: b => {
      if (announceReq(b)) return llmText('对了，你刚才让我查的天气好了，这周晴。');
      if (!delegated) { delegated = true; return llmTool('call_w', 'delegate_task', '{"objective":"查上海这周天气"}'); }
      return llmText('好的，你说。');
    },
    ttsChunks: 10,
  });
  h.asr.say('帮我查一下上海这周天气', true);
  const [created] = await h.waitFor('session.delegation.created');
  await h.waitFor('response.ended', 1);
  h.send({ action: 'session.commentary.append', delegation_id: created.data.delegation.id, status: 'completed', content: '这周晴，10-18度', event_id: 'r1' });
  // The announcement starts; the user starts talking at the same moment.
  await h.waitFor('response.audio.started', 2, 4000);
  h.asr.say('等一下我先说个事', false);
  await h.waitFor('response.interrupted', 1);
  h.asr.say('等一下我先说个事', true);
  await sleep(50);
  const userTurnReq = h.requests.at(-1);
  assert.ok(!announceReq(userTurnReq), 'the user turn is answered first');
  assert.ok(userTurnReq.messages.some((m: any) => m.role === 'system' && String(m.content).includes('还没告诉用户')), 'but the model knows a result is waiting');
  // After the user turn finishes and a quiet gap, the result is announced again and completes.
  const end = Date.now() + 6000;
  while (h.requests.filter(announceReq).length < 2 && Date.now() < end) await sleep(20);
  assert.equal(h.requests.filter(announceReq).length, 2);
  await h.waitFor('response.ended', 4, 6000);
  await sleep(1800);
  assert.equal(h.requests.filter(announceReq).length, 2, 'announced once delivered, never repeated');
  h.session.close();
});

test('delegation_announce=off keeps results silent until asked', async () => {
  let delegated = false;
  const h = harness({ llm: () => (!delegated ? (delegated = true, llmTool('call_x', 'delegate_task', '{"objective":"查资料"}')) : llmText('好的。')) });
  h.send({ action: 'session.update', session: { delegation_announce: 'off' } });
  h.asr.say('帮我查个资料', true);
  const [created] = await h.waitFor('session.delegation.created');
  await h.waitFor('response.ended', 1);
  const before = h.requests.length;
  h.send({ action: 'session.commentary.append', delegation_id: created.data.delegation.id, status: 'completed', content: '查好了', event_id: 'r1' });
  await sleep(2000);
  assert.equal(h.requests.length, before);
  h.session.close();
});

test('unmarked results retain their conditions and ambiguous batches are requested separately', () => {
  const action = '向这家商户转账或发验证码', warning = '核对完成前请勿执行以下操作\n' + action;
  assert.deepEqual(announcementParts(warning, [action], false), [{ index: 0, text: warning }]);
  const other = '明天有雨。';
  assert.deepEqual(announcementParts(warning + other, [action, other], false), []);
  assert.deepEqual(announcementParts(warning + other, [warning, other], false),
    [{ index: 0, text: warning }, { index: 1, text: other }]);
});

for (const scenario of [
  { name: 'only the lead-in played', count: 1, wholeChunks: 1, partialMs: 0, retryIndex: 0 },
  { name: 'the conclusion played but the closing did not', count: 1, wholeChunks: 2, partialMs: 0, retryIndex: -1 },
  { name: 'only the first of two results played', count: 2, wholeChunks: 2, partialMs: 0, retryIndex: 1 },
  { name: 'the first result and half of the second played', count: 2, wholeChunks: 2, partialMs: 50, retryIndex: 1 },
  { name: 'stopping just after 别再 also replays the preceding sentence of that result',
    count: 1, wholeChunks: 2, partialMs: 25, retryIndex: 0, speech: '款项仍在核查。别再给这家店转账。', heardPrefix: '款项仍在核查。别再' },
  { name: 'stopping at a newline before an action replays its governing condition',
    count: 1, wholeChunks: 2, partialMs: 0, retryIndex: 0,
    speech: '核对完成前请勿执行以下操作\n向这家商户转账或发验证码', heardPrefix: '核对完成前请勿执行以下操作' },
  { name: 'stopping at the dot in ABC Inc. replays the whole transfer warning',
    count: 1, wholeChunks: 1, partialMs: 77, retryIndex: 0, speech: '请不要向 ABC Inc. 转账。', heardPrefix: '请不要向 ABC Inc.' },
  { name: 'stopping at the decimal point in 3.5 元 replays the whole payment warning',
    count: 1, wholeChunks: 1, partialMs: 67, retryIndex: 0, speech: '请不要支付 3.5 元。', heardPrefix: '请不要支付 3.' },
  { name: 'stopping at the dot in example.com replays the whole domain warning',
    count: 1, wholeChunks: 1, partialMs: 65, retryIndex: 0, speech: '请不要向 example.com 转账。', heardPrefix: '请不要向 example.' },
  { name: 'the phone reported its stop before ASR detected the interruption',
    count: 1, wholeChunks: 1, partialMs: 0, retryIndex: 0, early: true },
]) {
  test(`interrupted announcement: ${scenario.name}`, async t => {
    const tasks = [
      { objective: '查天气', result: '凌晨最低气温4°C', speech: '清早出门要穿厚外套。' },
      { objective: '查车次', result: 'G101 始发站为北京西', speech: '动车从西站出发。' },
    ].slice(0, scenario.count);
    if (scenario.speech) tasks[0] = { objective: '核对付款信息', result: scenario.speech, speech: scenario.speech };
    const intro = '你刚才让我查的那件事，';
    const closing = '还想听细节吗？';
    const announcements: string[][] = [];
    const h = harness({
      ttsChunks: 1, // one 100 ms chunk per synthesis segment
      llm: b => {
        const note = b.messages.at(-1).content;
        if (b.messages.at(-1).role === 'system' && note.includes('现在主动')) {
          const pending = tasks.filter(task => note.includes(task.objective));
          announcements.push(pending.map(task => task.objective));
          // The model may try to continue from the interruption; replay must use the original full body.
          return llmText(intro + pending.map((task, i) => `[[${i + 1}]]${announcements.length === 1 ? task.speech : '接着上次说。'}[[/]]`).join('') + closing);
        }
        if (b.messages.filter((m: any) => m.role === 'user').length > 1) return llmText('你说吧。');
        const tool_calls = tasks.map((task, index) => ({ index, id: 'call_' + index,
          function: { name: 'delegate_task', arguments: JSON.stringify({ objective: task.objective }) } }));
        return [`data: ${JSON.stringify({ choices: [{ delta: { tool_calls }, finish_reason: 'tool_calls' }] })}\n\n`, 'data: [DONE]\n\n'];
      },
    });
    t.after(() => h.session.close());
    h.asr.say('帮我查一下出门要用的信息', true);
    const [ack] = await h.waitFor('response.audio.done');
    const created = h.find('session.delegation.created');
    for (const [i, task] of tasks.entries()) {
      h.send({ action: 'session.commentary.append', delegation_id: created[i].data.delegation.id, status: 'completed', content: task.result });
    }
    h.send({ action: 'playback.completed', ...ack.data });
    const initial = (await h.waitFor('response.audio.done', 2))[1].data;
    const chunks = h.find('response.audio.context').filter(e => e.data.run_id === initial.run_id);
    assert.ok(chunks.length > scenario.wholeChunks);
    assert.equal(h.find('output.transcript.done')[1].data.text, intro + tasks.map(task => task.speech.replaceAll('\n', '')).join('') + closing);

    // For the lead-in case, let the server clock overestimate playback. For the others,
    // receipts arrive after stop, while the server clock still underestimates playback.
    const stopped = () => {
      for (const chunk of chunks.slice(0, scenario.wholeChunks)) h.send({ action: 'playback.chunk.completed', ...chunk.data });
      h.send({ action: 'playback.stopped', ...initial, played_audio_ms: scenario.partialMs });
    };
    if (scenario.early) stopped();
    if (scenario.wholeChunks === 1) await sleep(250);
    h.asr.say('停一下', false);
    const interrupted = h.find('response.interrupted').at(-1).data;
    assert.equal(interrupted.run_id, initial.run_id);
    if (scenario.early) assert.equal(interrupted.text, intro);
    else stopped();
    h.asr.say('先听我说个别的事情', true);
    const userReply = (await h.waitFor('response.audio.done', 3))[2].data;
    assert.equal(h.find('output.transcript.done')[2].data.text, '你说吧。');
    if (scenario.heardPrefix) {
      assert.ok(h.requests.at(-1).messages.some((m: any) => m.content === intro + scenario.heardPrefix + '（被用户打断）'));
    }
    assert.equal(announcements.length, 1);
    h.send({ action: 'playback.completed', ...userReply });

    if (scenario.retryIndex >= 0) {
      const retry = (await h.waitFor('response.audio.done', 4))[3].data;
      const task = tasks[scenario.retryIndex];
      assert.deepEqual(announcements[1], [task.objective]);
      assert.equal(h.find('output.transcript.done')[3].data.text, task.speech.replaceAll('\n', ''));
      h.send({ action: 'playback.completed', ...retry });
    }
    await sleep(1600); // one quiet gap in which an incorrectly queued result would start again
    assert.equal(announcements.length, scenario.retryIndex < 0 ? 1 : 2);
  });
}

test('three interruptions without new playback progress stop whole-result retries but retain the result', async t => {
  const first = '请核对账单。', last = '别再给这家店转账。';
  let attempts = 0;
  const h = harness({ ttsChunks: 1, llm: b => {
    if (b.messages.at(-1).content.includes('现在主动')) {
      attempts++;
      return llmText(`[[1]]${first}${last}[[/]]`);
    }
    if (b.messages.at(-1).content === '刚才查到什么了') {
      const result = b.messages.find((m: any) => m.tool_call_id === 'lookup');
      assert.ok(result.content.includes(first + last));
      return llmText(last);
    }
    return llmTool('lookup', 'delegate_task', '{"objective":"核对商家"}');
  } });
  t.after(() => h.session.close());
  h.asr.say('请帮我核对商家', true);
  const [ack] = await h.waitFor('response.audio.done');
  const id = h.find('session.delegation.created')[0].data.delegation.id;
  h.send({ action: 'session.commentary.append', delegation_id: id, status: 'completed', content: first + last });
  h.send({ action: 'playback.completed', ...ack.data });
  for (let i = 0; i < 6; i++) {
    const audio = (await h.waitFor('response.audio.done', i + 2))[i + 1].data;
    assert.equal(h.find('output.transcript.done')[i + 1].data.text, first + last);
    h.asr.say('停一下', false);
    // Half of the first segment is new progress on the third attempt, but not on the fourth.
    const stopped = { action: 'playback.stopped', ...audio, played_audio_ms: i === 2 || i === 3 ? 50 : 0 };
    h.send(stopped);
    h.send(stopped);
  }
  await sleep(1700);
  assert.equal(attempts, 6, 'three attempts without any additional playback stopped the retries');
  h.asr.say('刚才查到什么了', true);
  const replies = await h.waitFor('output.transcript.done', 8);
  assert.equal(replies[7].data.text, last);
});

test('repeatedly interrupting the first result in a batch still announces the second result', async t => {
  const tasks = [
    { objective: '查天气', result: '明天有雨。', speech: '明天上海有雨。' },
    { objective: '查车次', result: '九点发车。', speech: '动车九点发车。' },
  ];
  const announced: string[][] = [];
  const h = harness({
    ttsChunks: 1,
    llm: b => {
      const note = b.messages.at(-1).content;
      if (b.messages.at(-1).role === 'system' && note.includes('现在主动')) {
        const pending = tasks.filter(task => note.includes(task.objective));
        announced.push(pending.map(task => task.objective));
        return llmText(pending.map((task, i) => `[[${i + 1}]]${task.speech}[[/]]`).join(''));
      }
      const tool_calls = tasks.map((task, index) => ({ index, id: 'call_' + index,
        function: { name: 'delegate_task', arguments: JSON.stringify({ objective: task.objective }) } }));
      return [`data: ${JSON.stringify({ choices: [{ delta: { tool_calls }, finish_reason: 'tool_calls' }] })}\n\n`, 'data: [DONE]\n\n'];
    },
  });
  t.after(() => h.session.close());
  h.asr.say('帮我查天气和车次', true);
  const [ack] = await h.waitFor('response.audio.done');
  const created = h.find('session.delegation.created');
  for (const [i, task] of tasks.entries()) {
    h.send({ action: 'session.commentary.append', delegation_id: created[i].data.delegation.id, status: 'completed', content: task.result });
  }
  h.send({ action: 'playback.completed', ...ack.data });

  // Attempt 1 makes 50 ms of progress on the first result; attempts 2-4 make none and abandon it.
  // None of them ever reach the second result.
  for (let i = 0; i < 4; i++) {
    const audio = (await h.waitFor('response.audio.done', i + 2))[i + 1].data;
    assert.deepEqual(announced[i], ['查天气', '查车次']);
    h.asr.say('停一下', false);
    h.send({ action: 'playback.stopped', ...audio, played_audio_ms: i === 0 ? 50 : 0 });
  }

  const finalAudio = (await h.waitFor('response.audio.done', 6))[5].data;
  assert.deepEqual(announced[4], ['查车次']);
  assert.equal(h.find('output.transcript.done')[5].data.text, tasks[1].speech);
  h.send({ action: 'playback.completed', ...finalAudio });
  await sleep(1600);
  assert.equal(announced.length, 5);
});

test('interrupting an announcement before audio starts does not exhaust retries', async t => {
  const speech = '明天上海晴。';
  let announceAttempts = 0;
  const h = harness({
    ttsChunks: 1,
    ttsDelayMs: 250,
    llm: b => {
      const note = b.messages.at(-1).content;
      if (b.messages.at(-1).role === 'system' && note.includes('现在主动')) {
        announceAttempts++;
        return llmText(`[[1]]${speech}[[/]]`);
      }
      return llmTool('weather', 'delegate_task', '{"objective":"查天气"}');
    },
  });
  t.after(() => h.session.close());
  h.asr.say('帮我查一下天气', true);
  const [ack] = await h.waitFor('response.audio.done');
  const id = h.find('session.delegation.created')[0].data.delegation.id;
  h.send({ action: 'session.commentary.append', delegation_id: id, status: 'completed', content: speech });
  h.send({ action: 'playback.completed', ...ack.data });

  // Interrupt 4 times while TTS has not produced any audio yet.
  for (let i = 0; i < 4; i++) {
    const deadline = Date.now() + 3000;
    while (announceAttempts < i + 1 && Date.now() < deadline) await sleep(10);
    assert.equal(announceAttempts, i + 1);
    h.asr.say('等一下', false);
    const ended = await h.waitFor('response.ended', i + 2);
    assert.equal(ended[i + 1].data.status, 'aborted');
    assert.equal(h.find('response.audio.started').length, 1);
  }

  const delivered = (await h.waitFor('response.audio.done', 2))[1].data;
  assert.equal(announceAttempts, 5);
  assert.equal(h.find('output.transcript.done')[1].data.text, speech);
  assert.ok(!h.requests.at(-1).messages.some((m: any) => m.role === 'assistant' && m.content === speech));
  h.send({ action: 'playback.completed', ...delivered });
  assert.equal(h.find('response.ended').at(-1).data.status, 'completed');
});

test('returning [[SILENT]] after a partial announcement suppresses replay permanently', async t => {
  const oldResult = '可以给这家商户转账。';
  let announceCalls = 0;
  let retryNote = '';
  const h = harness({
    ttsChunks: 1,
    llm: b => {
      const note = b.messages.at(-1).content;
      if (b.messages.at(-1).role === 'system' && note.includes('现在主动')) {
        announceCalls++;
        if (announceCalls === 1) return llmText(`[[1]]${oldResult}[[/]]`);
        retryNote = note;
        return llmText('[[SILENT]]');
      }
      if (b.messages.filter((m: any) => m.role === 'user').length > 1) return llmText('明白，请勿给这家商户转账。');
      return llmTool('merchant', 'delegate_task', '{"objective":"核查商户"}');
    },
  });
  t.after(() => h.session.close());
  h.asr.say('帮我核查这家商户', true);
  const [ack] = await h.waitFor('response.audio.done');
  const id = h.find('session.delegation.created')[0].data.delegation.id;
  h.send({ action: 'session.commentary.append', delegation_id: id, status: 'completed', content: oldResult });
  h.send({ action: 'playback.completed', ...ack.data });

  const first = (await h.waitFor('response.audio.done', 2))[1].data;
  h.asr.say('停一下', false);
  h.send({ action: 'playback.stopped', ...first, played_audio_ms: 50 });
  h.asr.say('银行确认是诈骗，别播旧结果了', true);
  const corrected = (await h.waitFor('response.audio.done', 3))[2].data;
  assert.equal(h.find('output.transcript.done')[2].data.text, '明白，请勿给这家商户转账。');
  h.send({ action: 'playback.completed', ...corrected });

  // Next proactive turn chooses [[SILENT]]; the old result must not be forced back or retried.
  const ended = await h.waitFor('response.ended', 3);
  assert.equal(ended[2].data.status, 'completed');
  assert.match(retryNote, /只播了一部分|只听到一部分/);
  assert.match(retryNote, /\[\[SILENT\]\]/);
  await sleep(1600);
  assert.equal(announceCalls, 2);
  assert.equal(h.find('response.audio.done').length, 3);
  assert.equal(h.find('output.transcript.done').length, 3);
});

test('normal replay after partial playback still speaks the full result from the start', async t => {
  const fullResult = '核查未通过，请勿给这家商户转账。';
  let announceCalls = 0;
  const h = harness({
    ttsChunks: 1,
    llm: b => {
      const note = b.messages.at(-1).content;
      if (b.messages.at(-1).role === 'system' && note.includes('现在主动')) {
        announceCalls++;
        // Even if the model tries to resume mid-sentence, replay must start from the beginning.
        return llmText(announceCalls === 1 ? `[[1]]${fullResult}[[/]]` : '[[1]]给这家商户转账。[[/]]');
      }
      if (b.messages.filter((m: any) => m.role === 'user').length > 1) return llmText('好的，没事。');
      return llmTool('merchant', 'delegate_task', '{"objective":"核查商户"}');
    },
  });
  t.after(() => h.session.close());
  h.asr.say('帮我核查这家商户', true);
  const [ack] = await h.waitFor('response.audio.done');
  const id = h.find('session.delegation.created')[0].data.delegation.id;
  h.send({ action: 'session.commentary.append', delegation_id: id, status: 'completed', content: fullResult });
  h.send({ action: 'playback.completed', ...ack.data });

  const first = (await h.waitFor('response.audio.done', 2))[1].data;
  h.asr.say('停一下', false);
  h.send({ action: 'playback.stopped', ...first, played_audio_ms: 50 });
  h.asr.say('刚才外面太吵了', true);
  const userReply = (await h.waitFor('response.audio.done', 3))[2].data;
  h.send({ action: 'playback.completed', ...userReply });

  const replay = (await h.waitFor('response.audio.done', 4))[3].data;
  assert.equal(h.find('output.transcript.done')[3].data.text, fullResult);
  h.send({ action: 'playback.completed', ...replay });
  await sleep(1600);
  assert.equal(announceCalls, 2);
});

test('ask-mode announcements hide and reject show_card until the user asks for the result', async t => {
  const card = { title: '班次', blocks: [{ type: 'text', text: '九点发车。' }] };
  let asks = 0;
  const h = harness({ ttsChunks: 1, llm: b => {
    if (b.messages.at(-1).content.includes('现在主动')) {
      if (++asks === 1) return llmTool('early_card', 'show_card', JSON.stringify(card));
      return llmText('[[1]]班次查好了，要听吗？[[/]]');
    }
    if (b.messages.at(-1).content === '告诉我具体班次') return llmTool('requested_card', 'show_card', JSON.stringify(card), '九点发车。');
    return llmTool('train', 'delegate_task', '{"objective":"查班次"}');
  } });
  t.after(() => h.session.close());
  h.send({ action: 'session.update', session: { delegation_announce: 'ask' } });
  h.asr.say('帮我查班次', true);
  const [ack] = await h.waitFor('response.audio.done');
  const id = h.find('session.delegation.created')[0].data.delegation.id;
  h.send({ action: 'session.commentary.append', delegation_id: id, status: 'completed', content: '九点发车。' });
  h.send({ action: 'playback.completed', ...ack.data });
  const ask = (await h.waitFor('response.audio.done', 2))[1].data;
  assert.ok(!h.requests[1].tools.some((tool: any) => tool.function.name === 'show_card'));
  assert.ok(h.requests[2].messages.some((m: any) => m.tool_call_id === 'early_card' && m.content.includes('先询问')));
  assert.equal(h.find('response.card').length, 0);
  assert.equal(h.find('output.transcript.done')[1].data.text, '班次查好了，要听吗？');
  h.send({ action: 'playback.completed', ...ask });
  h.asr.say('告诉我具体班次', true);
  const [shown] = await h.waitFor('response.card');
  assert.deepEqual(shown.data.card, card);
  assert.ok(h.requests.at(-1).tools.some((tool: any) => tool.function.name === 'show_card'));
});

test('length-truncated answer keeps whole sentences and offers to continue', async () => {
  const cut = [
    ...['第一步是准备材料。', '第二步是准'].map(t => `data: ${JSON.stringify({ choices: [{ delta: { content: t } }] })}\n\n`),
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'length' }] })}\n\n`,
  ];
  const h = harness({ llm: () => cut });
  h.asr.say('教我做蛋糕', true);
  const [done] = await h.waitFor('output.transcript.done');
  assert.ok(done.data.text.includes('第一步是准备材料'));
  assert.ok(!done.data.text.includes('第二步是准'), 'unfinished tail dropped');
  assert.ok(done.data.text.endsWith('要我接着讲吗？'));
  h.session.close();
});

test('asking "查到了吗" before search results arrive does not cancel the answer', async () => {
  const realSearch = globalThis.fetch;
  let n = 0;
  const h = harness({ llm: () => (++n === 1 ? llmTool('call_s', 'web_search', '{"query":"北京天气"}') : llmText(n === 2 ? '还在查。' : '北京今天晴。')) });
  const base = globalThis.fetch;
  globalThis.fetch = (async (url: any, init: any) => {
    if (String(url).includes('bing.com') || String(url).includes('/tools/search')) { await sleep(400); return new Response('<li class="b_algo"><h2><a href="https://x.com">北京天气</a></h2><p>晴</p></li>'); }
    return base(url, init);
  }) as typeof fetch;
  try {
    h.asr.say('北京天气怎么样', true);
    await sleep(100);
    h.asr.say('查到了吗', true);
    const end = Date.now() + 5000;
    while (!h.find('output.transcript.done').some(e => e.data.text.includes('晴')) && Date.now() < end) await sleep(30);
    assert.ok(h.find('output.transcript.done').some(e => e.data.text.includes('北京今天晴')), 'result still spoken');
  } finally { globalThis.fetch = realSearch; h.session.close(); }
});
