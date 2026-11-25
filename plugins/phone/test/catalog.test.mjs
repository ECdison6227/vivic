import assert from 'node:assert/strict';
import test from 'node:test';
import '../../voice/scripts/local-sdk.mjs';
import { mobileHooks } from '../lib/mobile.js';

const { createAgentHarnessToolSurfaceRuntimeAsync } = await import('openclaw/plugin-sdk/agent-harness-tool-runtime');
const { initializeGlobalHookRunner, resetGlobalHookRunner } = await import('openclaw/plugin-sdk/hook-runtime');

test('原版宿主的 Code Mode 和目录派发均在读取或操作平板前被拒', async t => {
  const calls = [];
  let serviceCalls = 0, deviceCalls = 0;
  const mobile = mobileHooks(async () => { serviceCalls++; return { node: 'test-tablet' }; });
  const pluginId = 'vivic-phone';
  initializeGlobalHookRunner({ plugins: [{ id: pluginId }], hooks: [], typedHooks: [{
    pluginId, hookName: 'before_tool_call', handler(event, ctx) {
      if (event.toolName === 'mobile_ui') calls.push([event.toolCallId, ctx.toolCallId]);
      return mobile.before(event, ctx);
    },
  }] });
  t.after(resetGlobalHookRunner);
  // Replace only the device implementation. The catalog, executor, generated IDs,
  // before-hook wrapper and result returned to the caller come from the installed SDK.
  const tool = { name: 'mobile_ui', label: 'Mobile UI', description: '测试平板', executionMode: 'sequential',
    parameters: { type: 'object', properties: { action: { type: 'string' } } },
    async execute() { deviceCalls++; return { content: [{ type: 'text', text: 'private-tablet-fixture' }] }; } };
  const ctx = { sessionKey: 'agent:main:test', sessionId: 'test-session', runId: 'test-run', requester: { senderIsOwner: true } };
  for (const codeMode of [true, false]) {
    const config = { tools: { codeMode: { enabled: codeMode, executor: 'node' }, toolSearch: { enabled: !codeMode, mode: 'tools' } } };
    const runtime = await createAgentHarnessToolSurfaceRuntimeAsync({ ...ctx, config, modelToolsEnabled: true });
    t.after(() => runtime.cleanup());
    const { tools } = runtime.compactTools([tool], { hookContext: { ...ctx, config }, localModelLeanApplied: true });
    assert.ok(!tools.some(tool => tool.name === 'mobile_ui'));
    const control = tools.find(tool => tool.name === (codeMode ? 'exec' : 'dispatch_action'));
    assert.ok(control);
    for (const action of ['observe', 'act']) {
      const parentId = control.name + '-' + action;
      const input = action === 'observe' ? { action } : { action, confirmed: true,
        snapshotId: 'test-snapshot', mobileAction: { type: 'global_action', name: 'home' } };
      const params = codeMode ? { code: `return await mobile_ui(${JSON.stringify(input)});`, awaitResults: true }
        : { id: 'openclaw:core:mobile_ui', input };
      const output = JSON.stringify(await control.execute(parentId, params));
      assert.match(output, /直接调用顶层核心工具 mobile_ui/);
      assert.doesNotMatch(output, /private-tablet-fixture/);
      const [eventId, contextId] = calls.at(-1);
      assert.equal(eventId, contextId);
      assert.ok(eventId.startsWith('tool_call:' + parentId + ':'));
    }
  }
  assert.equal(calls.length, 4);
  assert.equal(serviceCalls, 0);
  assert.equal(deviceCalls, 0);
});
