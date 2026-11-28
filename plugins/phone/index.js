import { join } from 'node:path';
import { definePluginEntry, buildJsonPluginConfigSchema } from 'openclaw/plugin-sdk/plugin-entry';
import { resolveGatewayPort } from 'openclaw/plugin-sdk/gateway-config-runtime';
import { CONFIG_DIR } from 'openclaw/plugin-sdk/setup-tools';
import manifest from './openclaw.plugin.json' with { type: 'json' };
import { isWakeRunId, Phone, PhoneError, reasons, wakeHistoryNamespace } from './lib/control.js';
import { gatewayOwner, TabletActivation, toolIdentity } from './lib/activation.js';
import { privateHistory, recordWebTurn, recordTurnChat, toolChatContext } from './lib/chat.js';
import { checkSessionPolicy, groupSharesHistory } from './lib/session-policy.js';
import { AndroidDevice } from './lib/device.js';
import { backgroundRpc } from './lib/background.js';
import { registerGateway } from './lib/gateway.js';
import { beforeTool, tabletTool } from './lib/mobile.js';
import { tabletNodePolicy } from './lib/node-policy.js';
import { checkNodeLinkConfig } from './lib/node-link.js';
import { Enrollment } from './lib/enrollment.js';
import { clientError, handleLocal, listen, localCall } from './lib/transport.js';

const string = { type: 'string', minLength: 1, maxLength: 160 };
const choice = values => ({ type: 'string', enum: values });
const description = '管理本对话的专用虚拟平板。先 begin 填 intent 和 plan。若 phase 为 awaiting_activation，请向用户展示 activation.notice，并结束本轮等待用户在任务面板明确确认。' +
  '直接调用顶层工具 vivic_tablet，先用 observe 读取原任务节点。每次 act 只提交一个 mobileAction，带最近的 snapshotId 及 confirmed:true。交还、快照过期后重新 observe。禁止直接运行 adb、emulator 或改用 nodes.invoke。' +
  'progress 的 completed 是已完成的计划步数，可等于 plan.length，current 描述当前进展。原对话已关联当前任务时，progress、finish 和 request_user 都可省略 taskId。返回 ok:false 时读取 error 并按提示处理。桌面日历的登录提示和普通登录按钮可继续观察。遇到密码或验证码输入框、实际需要用户认证或人机验证时立即 request_user，填写 app 和 reason。若已转人工，返回已有状态和提示，结束本轮等待用户交还，勿索取或读取凭据。' +
  '付款、下单、转账、发送消息或邮件、评论、删除、注销、提交表单均由用户亲自按最后一步。这些页面禁用坐标点按，导航请用元素引用（activate ref）。准备好后调用 request_user，reason=review，填 app 和最近观察的 snapshotId、按钮 ref，把 current 提示告诉用户，等待交还。' +
  '交还后先 observe 核实结果，再继续或收尾。finish 前报告全部已完成数，填 summary。只有界面树时可按已核验的文字收尾。看过截图后如画面变化，须重新 observe。';
const parameters = { type: 'object', additionalProperties: false, required: ['action'], properties: {
  action: choice(['begin', 'status', 'progress', 'request_user', 'finish']),
  taskId: string, intent: string, plan: { type: 'array', items: string, minItems: 1, maxItems: 24 },
  completed: { type: 'integer', minimum: 0, maximum: 24 }, current: string, app: string,
  reason: choice(reasons),
  snapshotId: string, ref: string,
  summary: { type: 'string', minLength: 1, maxLength: 320 },
} };

export function phoneTaskTool(ctx, call, phone) {
  if (!ctx.sessionKey || !ctx.sessionId || ctx.sandboxed || ctx.chatType !== 'direct') return null;
  const identity = toolIdentity(ctx);
  if (phone) {
    if (!phone.directOwner(identity) && !phone.isWake(identity)) return null;
  } else if (!identity.senderIsOwner) {
    const personal = identity.requesterSenderId && identity.requesterSenderId !== gatewayOwner;
    if (!identity.runId || (!personal && !isWakeRunId(identity.runId))) return null;
  }
  // In a separate loader, only the executing service can verify a personal binding or retained wake grant.
  return {
    name: 'vivic_phone_task', label: '虚拟平板任务', description, parameters,
    async execute(_callId, params, signal) {
      try {
        ctx.assertInvocationCurrent?.();
        const status = await call({ method: 'task', ctx: identity, params }, signal);
        ctx.assertInvocationCurrent?.();
        if (params.action === 'begin' && status.phase === 'awaiting_activation') {
          let text = status.activation.notice + '\n请在任务面板选择「我已了解风险，启用虚拟平板」。';
          if (ctx.delivery?.send) {
            try { await ctx.delivery.send({ text }); }
            catch {
              throw new PhoneError('风险提醒未能送达，请用 status 取得 activation.notice，在原对话提示用户确认启用');
            }
            text = '风险提醒已发至原对话，等待用户在任务面板确认。';
          }
          return { content: [{ type: 'text', text }], details: status };
        }
        return { content: [{ type: 'text', text: JSON.stringify(status) }], details: status };
      } catch (err) {
        const { code, message } = signal?.aborted || err?.name === 'AbortError'
          ? { code: 'REQUEST_ABORTED', message: '调用已中断，请在原对话用 status 核对任务状态' }
          : clientError(err, '，请在原对话用 status 核对任务状态后再试');
        const details = { ok: false, code, message, error: message };
        return { content: [{ type: 'text', text: JSON.stringify(details) }], details };
      }
    },
  };
}

export function registerPhoneTools(api, getPhone, currentConfig, dispatch) {
  function historyOwner(ctx, taskId) {
    if (!isWakeRunId(ctx?.runId)) return ctx;
    if (ctx.chatType !== 'direct' || !ctx.sessionKey || !ctx.sessionId) return;
    const phone = getPhone();
    if (phone) {
      if (phone.isWake(ctx) && (!taskId || taskId === phone.task.id)) return phone.task.historyOwner;
      return;
    }
    const receipt = api.runContext?.getRunContext({ runId: ctx.runId, namespace: wakeHistoryNamespace });
    if (receipt?.owner?.sessionKey === ctx.sessionKey && receipt.owner.sessionId === ctx.sessionId &&
        (!taskId || receipt.taskId === taskId)) return receipt.owner;
  }
  const historyIsPrivate = owner => privateHistory(owner, currentConfig(), api.runtime?.agent?.session);
  const checkToolPolicy = (b, owner = historyOwner(b.ctx, b.params?.taskId)) => {
    checkSessionPolicy(currentConfig());
    if ((b.method === 'task' || b.method === 'tablet') && !historyIsPrivate(owner))
      throw new PhoneError('无法确认此会话的历史记录仅供私聊查看', { code: 'FORBIDDEN' });
    return owner;
  };
  const call = async (b, signal) => {
    if (b.method === 'endRun') return dispatch(b, signal);
    const owner = checkToolPolicy(b);
    const result = await dispatch(b, signal);
    // These two successful transitions themselves retire the wake. Recheck the
    // current audience for their status receipt; pixel reads still need the live grant.
    const retiredByCall = b.method === 'task' && (b.params.action === 'finish' && result.phase === 'completed' ||
      b.params.action === 'request_user' && result.owner === 'waiting_user');
    checkToolPolicy(b, retiredByCall ? owner : undefined);
    return result;
  };
  function turnContext(ctx) {
    const config = ctx.getRuntimeConfig?.() ?? ctx.runtimeConfig ?? ctx.config;
    const chat = groupSharesHistory(currentConfig()) || groupSharesHistory(config)
      ? { chatType: 'unknown' } : toolChatContext(ctx, api.runContext);
    const turn = { ...ctx, ...chat };
    if (turn.chatType === 'direct' && !historyIsPrivate(historyOwner(turn))) turn.chatType = 'unknown';
    return turn;
  }
  api.on('message_received', (event, ctx) => { recordWebTurn(event, ctx, api.runContext); });
  api.on('reply_dispatch', event => { recordTurnChat(event, api.runContext); });
  api.registerTool(ctx => tabletTool(turnContext(ctx), call), { name: 'vivic_tablet' });
  api.registerTool(ctx => phoneTaskTool(turnContext(ctx), call, getPhone()), { name: 'vivic_phone_task' });
  return { checkToolPolicy, call };
}

export default definePluginEntry({
  id: manifest.id, name: manifest.name, description: manifest.description,
  configSchema: () => buildJsonPluginConfigSchema(manifest.configSchema, { cacheKey: manifest.id }),
  register(api) {
    const root = () => join(api.runtime.state.resolveStateDir(), 'vivic-phone');
    // Older AVDs contain sessions whose human owner cannot be established.
    const directory = () => join(root(), 'owner-bound');
    const binding = () => ({ ...new Enrollment(directory()).record, legacyId: new Enrollment(root()).record.nodeId });
    const socket = () => join(root(), 'control.sock');
    let serviceConfig;
    const currentConfig = () => api.runtime?.config?.current?.() ?? serviceConfig ?? api.config;
    const checkPolicy = () => checkSessionPolicy(currentConfig());
    let phone, closeSocket;
    const { checkToolPolicy, call } = registerPhoneTools(api, () => phone, currentConfig, (b, signal) => localCall(socket(), b, signal));
    api.on('before_tool_call', (event, ctx) => beforeTool(event, ctx, binding));
    api.on('agent_end', async (event, ctx) => {
      const runId = ctx.runId ?? event.runId;
      if (ctx.sessionKey && ctx.sessionId && runId)
        await call({ method: 'endRun', ctx: { sessionKey: ctx.sessionKey, sessionId: ctx.sessionId, runId } }, AbortSignal.timeout(1500)).catch(() => {});
    });
    const policy = tabletNodePolicy(binding,
      params => phone ? phone.permits.consume(params) : call({ method: 'consumeNodePermit', params }, AbortSignal.timeout(1500)), checkPolicy);
    for (const command of policy.commands) api.registerNodeInvokePolicy({ commands: [command], handle: policy.handle });
    const gateway = registerGateway(api, () => phone, undefined, checkPolicy, currentConfig);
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
        const config = serviceConfig = ctx.config ?? api.config;
        try { checkNodeLinkConfig(config); }
        catch (error) { api.logger.error('[vivic-phone] ' + error.message); throw error; }
        if (api.config?.plugins?.entries?.[manifest.id]?.hooks?.allowConversationAccess !== true)
          api.logger.warn('[vivic-phone] agent_end 未获会话访问权限，无法在轮次结束时及时收回唤醒授权。请设置 plugins.entries.vivic-phone.hooks.allowConversationAccess=true。');
        const tls = config.gateway?.tls;
        const tlsPath = (path, filename) => path?.trim() ? api.resolvePath(path.trim()) : join(CONFIG_DIR, 'gateway', 'tls', filename);
        const device = new AndroidDevice(directory(), resolveGatewayPort(config), tls?.enabled === true,
          tlsPath(tls?.certPath, 'gateway-cert.pem'), tlsPath(tls?.keyPath, 'gateway-key.pem'));
        device.controlUi = config.gateway?.controlUi;
        device.enrollment = new Enrollment(directory());
        device.nodeId = device.enrollment.record.nodeId;
        const activation = new TabletActivation(directory());
        device.enrolled = activation.confirmed;
        if (device.enrolled && !device.nodeId) throw Error('首次启用记录缺少专用节点身份');
        const service = new Phone(device, event => {
          if (groupSharesHistory(currentConfig())) return;
          gateway.progress(service, event);
          ctx.gatewayEvents?.emit('progress', event, { scope: 'operator.write' });
        }, activation, api.pluginConfig?.idleMinutes, api.pluginConfig?.debugSnapshots === true ? join(root(), 'debug') : undefined);
        device.admitDelivery = request => service.permits.consume(request, true);
        service.rpc = backgroundRpc(device.gatewayPort, device.tls);
        closeSocket = await listen(socket(), (b, guard) => handleLocal(service, b, guard, () => checkToolPolicy(b)));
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
  },
});
