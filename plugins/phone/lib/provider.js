import { randomUUID } from 'node:crypto';
import { parseComputerActParamsJSON, parseScreenSnapshotParamsJSON } from 'openclaw/plugin-sdk/computer-use';
import { requirePhone } from './control.js';

export function prepareWindow(call) {
  return async (event, ctx) => {
    const p = event.params;
    if (event.toolName !== 'computer' || p.action !== 'get_window_state' ||
        typeof p.windowRef !== 'string' || !p.windowRef.startsWith('vivic-phone:')) return;
    if ((p.target && p.target !== 'gateway') || p.node || p.environmentId || p.gatewayUrl || p.gatewayToken ||
        !ctx.sessionId || !ctx.sessionKey || !ctx.runId || ctx.requester?.senderIsOwner === false)
      return { block: true, blockReason: '虚拟平板窗口只允许当前所有者对话访问本机提供方' };
    try {
      const { sessionKey, sessionId, runId } = ctx;
      const grant = await call({ method: 'grant', ctx: { sessionKey, sessionId, runId }, taskId: p.windowRef.slice('vivic-phone:'.length) }, ctx.abortSignal);
      return { params: { ...p, target: 'gateway', windowRef: grant.windowRef } };
    } catch { return { block: true, blockReason: '虚拟平板窗口已失效或暂停，请查询原任务状态' }; }
  };
}

export function computerProvider(call) {
  const id = 'vivic-phone', label = 'Vivic 虚拟平板', generation = randomUUID();
  return {
    id, label, isAvailable: () => true,
    capabilities: () => ({ contractVersion: 2, provider: { id, label, generation },
      actions: ['screenshot', 'left_click', 'left_click_drag', 'type', 'key', 'launch_app', 'get_accessibility_tree', 'get_window_state'],
      targets: ['screen', 'element', 'window'], deliveryModes: ['foreground'], observations: ['image', 'accessibility'],
      features: { recording: false, agentCursor: false, multiDisplay: false } }),
    async openExecution({ executionId, sessionKey }) {
      const ctx = { sessionKey };
      let binding;
      const invoke = (method, params, signal) => call({ method, ctx, binding, executionId, params }, signal);
      return {
        snapshot: async (json, signal) => JSON.stringify(await invoke('snapshot', parseScreenSnapshotParamsJSON(json), signal)),
        async act(json, signal) {
          const p = parseComputerActParamsJSON(json);
          const sameWindow = binding && p.windowRef === 'vivic-phone:' + binding.taskId;
          if (p.action !== 'get_window_state') {
            if (p.windowRef) {
              requirePhone(sameWindow, '虚拟平板窗口引用已失效');
              delete p.windowRef;
              if (p.x !== undefined && p.observationId) {
                p.displayFrameId = p.observationId;
                delete p.refWidth; // The built-in tool has already mapped window image pixels.
              }
            }
            return JSON.stringify(await invoke('act', p, signal));
          }
          // The Gateway rewrites executionId and can omit sessionKey in its helper.
          // The host tool hook supplies a one-use window reference from the original conversation.
          if (!sameWindow) {
            binding = undefined;
            binding = await invoke('bind', { windowRef: p.windowRef }, signal);
          }
          if (p.includeScreenshot === false) {
            const result = await invoke('act', { action: 'get_accessibility_tree', maxElements: p.maxElements }, signal);
            result.observation.kind = 'window';
            return JSON.stringify(result);
          }
          const f = await invoke('snapshot', {}, signal);
          return JSON.stringify({ ok: true, details: { coordinateSpace: 'image-pixels' }, observation: { kind: 'window', observationId: f.displayFrameId,
            base64: f.base64, format: f.format, width: f.width, height: f.height } });
        },
        async close() { await invoke('close', {}); },
      };
    },
  };
}
