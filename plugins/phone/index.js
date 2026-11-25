import { join } from 'node:path';
import { definePluginEntry, buildJsonPluginConfigSchema } from 'openclaw/plugin-sdk/plugin-entry';
import { registerComputerUseProvider } from 'openclaw/plugin-sdk/computer-use';
import manifest from './openclaw.plugin.json' with { type: 'json' };
import { Phone } from './lib/control.js';
import { TabletActivation } from './lib/activation.js';
import { AndroidDevice } from './lib/device.js';
import { registerGateway } from './lib/gateway.js';
import { computerProvider, prepareWindow } from './lib/provider.js';
import { handleLocal, listen, localCall } from './lib/transport.js';

const string = { type: 'string', minLength: 1, maxLength: 160 };
const choice = values => ({ type: 'string', enum: values });
const description = '管理本对话的专用虚拟平板。先 begin 填 intent 和 plan。若 phase 为 awaiting_activation，请向用户展示 activation.notice，并结束本轮等待用户在任务面板明确确认。' +
  '每轮首次及交还后，用内置 computer 的 get_window_state 和返回的 windowRef 选中本机虚拟平板窗口；失败就停止，勿操作其他桌面。随后用 screenshot 取得坐标帧，每次执行一步。' +
  'progress 更新已完成步数和当前动作。到实际登录、密码、验证码或人机验证页面立即 request_user，填写 app 和 reason，然后结束本轮等待用户，勿索取或读取凭据。' +
  '支付或对外发送前必须核对回答卡。computer 返回 confirmationRequired 时调用 confirm，填 kind、对象 recipient、操作和内容 description，付款还要填含币种的 amount 和 method。' +
  '确认卡已送达时结束本轮等待用户。若工具返回卡片正文，把它原样单独发在原对话。交还后先截图。finish 前报告全部已完成数，填 summary。';
const parameters = { type: 'object', additionalProperties: false, required: ['action'], properties: {
  action: choice(['begin', 'status', 'progress', 'request_user', 'confirm', 'finish']),
  taskId: string, intent: string, plan: { type: 'array', items: string, minItems: 1, maxItems: 24 },
  completed: { type: 'integer', minimum: 0, maximum: 24 }, current: string, app: string,
  reason: choice(['login', 'password', 'verification_code', 'captcha']),
  kind: choice(['payment', 'send', 'review']), recipient: string, description: string, amount: string, method: string,
  summary: { type: 'string', minLength: 1, maxLength: 320 },
} };

export default definePluginEntry({
  id: manifest.id, name: manifest.name, description: manifest.description,
  configSchema: () => buildJsonPluginConfigSchema(manifest.configSchema, { cacheKey: manifest.id }),
  register(api) {
    const directory = () => join(api.runtime.state.resolveStateDir(), 'vivic-phone');
    const socket = () => join(directory(), 'control.sock');
    const call = (b, signal) => localCall(socket(), b, signal);
    let phone, closeSocket;
    registerComputerUseProvider(api, computerProvider(call));
    api.on('before_tool_call', prepareWindow(call));
    const gateway = registerGateway(api, () => phone);
    api.on('session_end', event => {
      const t = phone?.task;
      if (phone?.hasOpenTask && t.sessionId === event.sessionId && event.reason !== 'compaction') {
        phone.end('stopped');
        gateway.releaseViewer();
      }
    });
    api.registerService({
      id: manifest.id,
      async start(ctx) {
        const device = new AndroidDevice(directory());
        const service = new Phone(device, event => {
          gateway.progress(service, event);
          ctx.gatewayEvents?.emit('progress', event, { scope: 'operator.write' });
        }, new TabletActivation(directory()), api.pluginConfig?.idleMinutes);
        closeSocket = await listen(socket(), (b, guard) => handleLocal(service, b, guard));
        phone = service;
      },
      async stop() {
        gateway.close();
        const previous = phone;
        phone = undefined;
        const closing = closeSocket?.();
        await previous?.close();
        await closing;
      },
    });
    api.registerTool(ctx => {
      if (!ctx.sessionKey || !ctx.sessionId || ctx.sandboxed || ctx.senderIsOwner !== true) return null;
      const identity = { sessionKey: ctx.sessionKey, sessionId: ctx.sessionId, runId: ctx.runId };
      return {
        name: 'vivic_phone_task', label: '虚拟平板任务', description, parameters,
        async execute(_callId, params, signal) {
          ctx.assertInvocationCurrent?.();
          const status = await call({ method: 'task', ctx: identity, params }, signal);
          ctx.assertInvocationCurrent?.();
          if (params.action === 'begin' && status.phase === 'awaiting_activation') {
            let text = status.activation.notice + '\n请在任务面板选择「我已了解风险，启用虚拟平板」。';
            if (ctx.delivery?.send) {
              await ctx.delivery.send({ text });
              text = '风险提醒已发至原对话，等待用户在任务面板确认。';
            }
            return { content: [{ type: 'text', text }], details: status };
          }
          if (params.action === 'confirm' && ctx.delivery?.send) {
            await ctx.delivery.send({ text: status.confirmation.card });
            return { content: [{ type: 'text', text: '确认卡已发至原对话，等待用户核对。' }], details: { taskId: status.taskId } };
          }
          const text = params.action === 'confirm' ? status.confirmation.card : JSON.stringify(status);
          return { content: [{ type: 'text', text }], details: status };
        },
      };
    }, { name: 'vivic_phone_task' });
  },
});
