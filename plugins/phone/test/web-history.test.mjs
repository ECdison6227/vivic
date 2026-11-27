import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

test('原版网页消息分发跳过 reply_dispatch 时，私聊保留两个工具，已有群历史仍拒绝', async t => {
  const dir = await mkdtemp(join(import.meta.dirname, '.web-'));
  process.env.OPENCLAW_STATE_DIR = dir;
  process.env.OPENCLAW_CONFIG_PATH = join(dir, 'openclaw.json');
  const { hostExport } = await import('../test-support/host-scope.mjs');
  const flushLogger = await hostExport('logger', 'flushLogger');
  const { initializeGlobalHookRunner, resetGlobalHookRunner } = await import('openclaw/plugin-sdk/hook-runtime');
  const lock = await (await hostExport('gateway-lock', 'acquireGatewayLock'))({ port: 18789 });
  t.after(async () => {
    resetGlobalHookRunner();
    await lock?.release();
    // The host writes its file log on a worker, even after dispatch is idle.
    await flushLogger();
    await rm(dir, { recursive: true, force: true });
  });
  const sessions = await import('openclaw/plugin-sdk/session-store-runtime');
  const plugin = (await import('../index.js')).default;
  const dispatch = await hostExport('dispatch-from-config', 'dispatchReplyFromConfig');
  const callerContext = await hostExport('gateway-client-identity', 'resolveChatSendCallerContext');
  const createDispatcher = await hostExport('reply-dispatcher', 'createReplyDispatcher');
  const storePath = sessions.resolveStorePath(undefined, { agentId: 'main' });
  const config = { session: { store: storePath }, agents: { defaults: { workspace: join(dir, 'workspace') } } };
  const { setRuntimeConfigSnapshot } = await import('openclaw/plugin-sdk/runtime-config-snapshot');
  setRuntimeConfigSnapshot(config);
  const runValues = new Map(), tools = new Map(), typedHooks = [], seen = [];
  plugin.register({ config, runtime: { agent: { session: sessions } }, runContext: {
    setRunContext({ runId, value }) { runValues.set(runId, value); return true; },
    getRunContext({ runId }) { return runValues.get(runId); },
  }, on(hookName, handler) {
    if (['message_received','reply_dispatch'].includes(hookName)) typedHooks.push({
      pluginId: plugin.id, hookName, handler(...args) { seen.push(hookName); return handler(...args); },
    });
  }, registerTool(factory, { name }) { tools.set(name, factory); },
  registerNodeInvokePolicy() {}, registerHttpRoute() {}, registerGatewayMethod() {}, registerService() {} });
  initializeGlobalHookRunner({ plugins: [{ id: plugin.id }], hooks: [], typedHooks });
  const toolOverrides = { mcpToolsDeny: { filesystem: ['read_file'] } };
  for (const chatType of ['direct', 'group']) {
    const sessionId = randomUUID(), runId = randomUUID(), sessionKey = 'agent:main:' + randomUUID();
    const delivery = chatType === 'direct' ? { kind: 'internal' } : {
      kind: 'external', route: { channel: 'telegram', target: { to: '-10042', chatType } },
      context: { channel: 'telegram', to: '-10042' }, origin: { provider: 'telegram', chatType, to: '-10042' },
    };
    await sessions.upsertSessionEntry({ sessionKey, agentId: 'main', storePath, entry: {
      sessionId, updatedAt: Date.now(), chatType, delivery, createdVia: chatType === 'direct' ? 'operator' : 'channel', toolOverrides,
    } });
    const caller = { sessionId, sessionKey, runId, agentId: 'main', messageChannel: 'webchat',
      senderIsOwner: true, deliveryContext: { channel: 'webchat', to: sessionKey } };
    const dispatcher = createDispatcher({ deliver: async () => {} });
    let ran = false;
    await dispatch({
      ctx: { ...callerContext(null), SessionKey: sessionKey, MessageSid: runId, OriginatingTo: sessionKey,
        Body: '查看平板', BodyForAgent: '查看平板', BodyForCommands: '查看平板', CommandAuthorized: true },
      cfg: config, dispatcher, replyOptions: { runId, admittedSessionSettings: { toolOverrides } },
      async replyResolver() {
        ran = true;
        assert.deepEqual([...tools.values()].map(factory => Boolean(factory(caller))),
          chatType === 'direct' ? [true, true] : [false, false]);
        return { text: '已核验' };
      },
    });
    dispatcher.markComplete();
    await dispatcher.waitForIdle();
    assert.equal(ran, true);
    assert.deepEqual(seen.splice(0), ['message_received']);
  }
});
