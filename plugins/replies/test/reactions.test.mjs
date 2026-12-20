import test from 'node:test';
import assert from 'node:assert/strict';
import { createReactionGuard, reactionInstructions } from '../lib/reactions.js';

test('reactionInstructions：引导轻互动单表情、不滥用、不影响纯工具执行', () => {
  const text = reactionInstructions();
  assert.match(text, /react/);
  assert.match(text, /👍/);
  assert.match(text, /单表情|一个/);
  assert.match(text, /不要为工具调用逐项回表情|不影响/);
});

test('createReactionGuard：仅主助手、白名单表情、单条消息一次、拒绝 remove/clearAll', () => {
  const guard = createReactionGuard();
  const ctx = { sessionKey: 'agent:main:explicit:s', agentId: 'main' };
  // 合法 react 放行。
  assert.equal(guard({ toolName: 'message', params: { action: 'react', emoji: '👍', messageId: 'm1' } }, ctx), undefined);
  assert.equal(guard({ toolName: 'openclaw:message', params: { action: 'react', emoji: '🎉', messageId: 'm2' } }, ctx), undefined);
  // 非白名单表情拒绝。
  assert.equal(guard({ toolName: 'message', params: { action: 'react', emoji: '🚀', messageId: 'm3' } }, ctx)?.block, true);
  // 重复同一消息拒绝。
  assert.equal(guard({ toolName: 'message', params: { action: 'react', emoji: '❤️', messageId: 'm1' } }, ctx)?.block, true);
  // remove / clearAll 拒绝。
  assert.equal(guard({ toolName: 'message', params: { action: 'react', emoji: '👍', messageId: 'm1', remove: true } }, ctx)?.block, true);
  assert.equal(guard({ toolName: 'message', params: { action: 'react', emoji: '👍', messageId: 'm1', clearAll: true } }, ctx)?.block, true);
  // 非 react 动作与非 message 工具放行（不干预）。
  assert.equal(guard({ toolName: 'message', params: { action: 'send', message: 'x' } }, ctx), undefined);
  assert.equal(guard({ toolName: 'exec', params: {} }, ctx), undefined);
  // 非主助手与缺失 agentId（且 sessionKey 非 agent:main:*）一律拒绝，子代理/定时任务拒绝，单轮仅一次。
  assert.equal(guard({ toolName: 'message', params: { action: 'react', emoji: '👍', messageId: 'm9' } }, { sessionKey: 's', agentId: 'other' })?.block, true);
  assert.equal(guard({ toolName: 'message', params: { action: 'react', emoji: '👍', messageId: 'm10' } }, {})?.block, true);
  assert.equal(guard({ toolName: 'message', params: { action: 'react', emoji: '👍', messageId: 'm11' } }, { agentId: 'main', sessionKey: 'agent:main:subagent:1' })?.block, true);
  assert.equal(guard({ toolName: 'message', params: { action: 'react', emoji: '👍', messageId: 'm12' } }, { agentId: 'main', sessionKey: 'agent:main:cron:daily' })?.block, true);
  assert.equal(guard({ toolName: 'message', params: { action: 'react', emoji: '👍', messageId: 'm13' } }, { sessionKey: 'agent:main:direct' }), undefined);
  assert.equal(guard({ toolName: 'message', params: { action: 'react', emoji: '👍', messageId: 'm14' } }, { agentId: 'main', runId: 'run-a' }), undefined);
  assert.equal(guard({ toolName: 'message', params: { action: 'react', emoji: '👍', messageId: 'm15' } }, { agentId: 'main', runId: 'run-a' })?.block, true);
});
