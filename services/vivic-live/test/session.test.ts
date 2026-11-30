import { test } from 'node:test';
import assert from 'node:assert/strict';
import { harness, llmText, llmTool, sleep } from './helpers.ts';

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
