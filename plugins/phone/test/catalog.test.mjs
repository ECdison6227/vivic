import assert from 'node:assert/strict';
import test from 'node:test';
import '../../voice/scripts/local-sdk.mjs';
import { beforeTool } from '../lib/mobile.js';

const { createAgentHarnessToolSurfaceRuntimeAsync } = await import('openclaw/plugin-sdk/agent-harness-tool-runtime');
const { initializeGlobalHookRunner, resetGlobalHookRunner } = await import('openclaw/plugin-sdk/hook-runtime');
const plugin = (await import('../index.js')).default;

test('原版 Code Mode auto 将插件操作工具保留在顶层，核心工具的直接和内嵌访问均被拒', async t => {
  const node = 'a'.repeat(64);
  const binding = () => ({ nodeId: node });
  const calls = [];
  let deviceCalls = 0;
  const factories = new Map();
  plugin.register({ runtime: { agent: { session: { getSessionEntry: () => ({
    sessionId: 'test-session', chatType: 'direct', delivery: { kind: 'internal' },
  }) } } }, registerTool(factory, { name }) { factories.set(name, factory); }, on() {}, registerNodeInvokePolicy() {},
    registerService() {}, registerGatewayMethod() {}, registerHttpRoute() {} });

  const pluginId = 'vivic-phone';
  initializeGlobalHookRunner({ plugins: [{ id: pluginId }], hooks: [], typedHooks: [{
    pluginId, hookName: 'before_tool_call', handler(event, ctx) {
      if (event.toolName === 'mobile_ui') calls.push([event.toolCallId, ctx.toolCallId]);
      return beforeTool(event, ctx, binding);
    },
  }] });
  t.after(resetGlobalHookRunner);
  // Replace only the device implementation. The catalog, executor, generated IDs,
  // before-hook wrapper and result returned to the caller come from the installed SDK.
  const tool = { name: 'mobile_ui', label: 'Mobile UI', description: '测试平板', executionMode: 'sequential',
    parameters: { type: 'object', properties: { action: { type: 'string' }, node: { type: 'string' } } },
    async execute() { deviceCalls++; return { content: [{ type: 'text', text: 'private-tablet-fixture' }] }; } };
  const ctx = { oneShotCliRun: true, sessionKey: 'agent:main:test', sessionId: 'test-session', runId: 'test-run', senderIsOwner: true, requester: { senderIsOwner: true } };
  for (const codeMode of [true, false]) {
    const config = { tools: { codeMode: { enabled: codeMode ? 'auto' : false, executor: 'node' }, toolSearch: { enabled: !codeMode, mode: 'tools' } } };
    const runtime = await createAgentHarnessToolSurfaceRuntimeAsync({ ...ctx, config, model: { compat: { codeMode: 'preferred' } }, modelToolsEnabled: true });
    t.after(() => runtime.cleanup());
    const tablet = factories.get('vivic_tablet')(ctx);
    const { promptToolPolicy } = runtime.compactTools([tool, tablet], { hookContext: { ...ctx, config }, localModelLeanApplied: true });
    const { tools } = promptToolPolicy.apply();
    assert.ok(!tools.some(tool => tool.name === 'mobile_ui'));
    assert.ok(runtime.toolSearchCatalogRef.directOnlyToolNames.has('vivic_tablet'));
    assert.ok(!runtime.toolSearchCatalogRef.current.entries.some(e => e.name === 'vivic_tablet'));
    assert.equal(typeof tools.find(t => t.name === 'vivic_tablet')?.execute, 'function');
    assert.equal(beforeTool({ toolName: 'mobile_ui', params: { action: 'observe', node } }, ctx, binding).block, true);
    const control = tools.find(tool => tool.name === (codeMode ? 'exec' : 'dispatch_action'));
    assert.ok(control);
    for (const action of ['observe', 'act']) {
      const parentId = control.name + '-' + action;
      const input = action === 'observe' ? { action } : { action, confirmed: true,
        snapshotId: 'test-snapshot', mobileAction: { type: 'global_action', name: 'home' } };
      input.node = node;
      const params = codeMode ? { code: `return await mobile_ui(${JSON.stringify(input)});`, awaitResults: true }
        : { id: 'openclaw:core:mobile_ui', input };
      const output = JSON.stringify(await control.execute(parentId, params));
      assert.match(output, /请使用 vivic_tablet/);
      assert.doesNotMatch(output, /private-tablet-fixture/);
      const [eventId, contextId] = calls.at(-1);
      assert.equal(eventId, contextId);
      assert.ok(eventId.startsWith('tool_call:' + parentId + ':'));
    }
  }
  assert.equal(calls.length, 4);
  assert.equal(deviceCalls, 0);
});

test('助手工具不能替管理员调用首次启用确认', () => {
  const method = 'vivic.phone.confirmActivation';
  for (const [toolName, params, ctx] of [
    ['exec', { command: 'openclaw gateway call ' + method }, {}],
    ['exec', { code: 'callGateway("' + method + '")' }, { toolKind: 'code_mode_exec' }],
    ['gateway', { method }, {}],
    [method, { accepted: true, version: 3 }, {}],
  ]) assert.match(beforeTool({ toolName, params }, ctx).blockReason, /用户.*确认/);
});
