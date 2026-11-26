import { join } from 'node:path';
import { definePluginEntry, buildJsonPluginConfigSchema } from 'openclaw/plugin-sdk/plugin-entry';
import { resolveGatewayPort } from 'openclaw/plugin-sdk/gateway-config-runtime';
import manifest from './openclaw.plugin.json' with { type: 'json' };
import { Phone } from './lib/control.js';
import { TabletActivation, toolIdentity } from './lib/activation.js';
import { AndroidDevice } from './lib/device.js';
import { backgroundRpc } from './lib/background.js';
import { registerGateway } from './lib/gateway.js';
import { beforeTool, tabletTool } from './lib/mobile.js';
import { tabletNodePolicy } from './lib/node-policy.js';
import { Enrollment } from './lib/enrollment.js';
import { handleLocal, listen, localCall } from './lib/transport.js';

const string = { type: 'string', minLength: 1, maxLength: 160 };
const choice = values => ({ type: 'string', enum: values });
const description = '管理本对话的专用虚拟平板。先 begin 填 intent 和 plan。若 phase 为 awaiting_activation，请向用户展示 activation.notice，并结束本轮等待用户在任务面板明确确认。' +
  '直接调用顶层工具 vivic_tablet，先用 observe 读取原任务节点。每次 act 只提交一个 mobileAction，带最近的 snapshotId 及 confirmed:true。交还、快照过期后重新 observe。禁止直接运行 adb、emulator 或改用 nodes.invoke。' +
  'progress 更新已完成步数和当前动作。桌面日历的登录提示和普通登录按钮可继续观察。遇到密码或验证码输入框、实际需要用户认证或人机验证时立即 request_user，填写 app 和 reason，然后结束本轮等待用户，勿索取或读取凭据。' +
  '支付或对外发送前必须核对回答卡。动作被拦截时先 status 查看 confirmationRequired，再调用 confirm，填 kind。卡片内容取自设备。' +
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
    const root = () => join(api.runtime.state.resolveStateDir(), 'vivic-phone');
    // Older AVDs contain sessions whose human owner cannot be established.
    const directory = () => join(root(), 'owner-bound');
    const binding = () => ({ ...new Enrollment(directory()).record, legacyId: new Enrollment(root()).record.nodeId });
    const socket = () => join(root(), 'control.sock');
    const call = (b, signal) => localCall(socket(), b, signal);
    let phone, closeSocket;
    api.on('before_tool_call', (event, ctx) => beforeTool(event, ctx, binding));
    api.on('agent_end', async (event, ctx) => {
      const runId = ctx.runId ?? event.runId;
      if (ctx.sessionKey && ctx.sessionId && runId)
        await call({ method: 'endRun', ctx: { sessionKey: ctx.sessionKey, sessionId: ctx.sessionId, runId } }, AbortSignal.timeout(1500)).catch(() => {});
    });
    const policy = tabletNodePolicy(binding,
      params => phone ? phone.permits.consume(params) : call({ method: 'consumeNodePermit', params }, AbortSignal.timeout(1500)));
    for (const command of policy.commands) api.registerNodeInvokePolicy({ commands: [command], handle: policy.handle });
    api.registerTool(ctx => tabletTool(ctx, call), { name: 'vivic_tablet' });
    const gateway = registerGateway(api, () => phone);
    api.on('session_end', event => {
      const t = phone?.task;
      if (phone?.hasOpenTask && t.sessionId === event.sessionId && event.reason !== 'compaction') {
        phone.end('stopped');
        gateway.releaseViewer();
      }
    });
    api.registerService({
      id: manifest.id, apiVersion: 2,
      async start(ctx) {
        if (api.config?.plugins?.entries?.[manifest.id]?.hooks?.allowConversationAccess !== true)
          api.logger.warn('[vivic-phone] agent_end 未获会话访问权限，无法在轮次结束时及时收回唤醒授权。请设置 plugins.entries.vivic-phone.hooks.allowConversationAccess=true。');
        const tls = api.config?.gateway?.tls;
        const cert = tls?.certPath?.trim();
        const device = new AndroidDevice(directory(), resolveGatewayPort(api.config), tls?.enabled === true,
          cert ? api.resolvePath(cert) : join(root(), '..', 'gateway', 'tls', 'gateway-cert.pem'));
        device.enrollment = new Enrollment(directory());
        device.nodeId = device.enrollment.record.nodeId;
        const activation = new TabletActivation(directory());
        device.enrolled = activation.confirmed;
        if (device.enrolled && !device.nodeId) throw Error('首次启用记录缺少专用节点身份');
        const service = new Phone(device, event => {
          gateway.progress(service, event);
          ctx.gatewayEvents?.emit('progress', event, { scope: 'operator.write' });
        }, activation, api.pluginConfig?.idleMinutes);
        device.admitDelivery = request => service.permits.consume(request, true);
        service.rpc = backgroundRpc(device.gatewayPort, device.tls);
        closeSocket = await listen(socket(), (b, guard) => handleLocal(service, b, guard));
        gateway.start(ctx.scheduler, service.rpc);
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
      if (!ctx.sessionKey || !ctx.sessionId || ctx.sandboxed) return null;
      const identity = toolIdentity(ctx);
      if ((!identity.runId && !identity.senderIsOwner) || (phone && !phone.directOwner(identity) && !phone.isWake(identity))) return null;
      // Some loaders have no local service. The executing service always authenticates the turn.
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
