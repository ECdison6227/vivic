import { toolIdentity } from './activation.js';
import { isWakeRunId } from './control.js';
import { useTablet } from './node-policy.js';

const privateDevice = /(?:^|[^\w])(?:adb(?:\.exe)?|emulator(?:\.exe)?|qemu-system-[\w-]+|avdmanager|fastboot|scrcpy)(?:$|[^\w])|ANDROID_ADB_SERVER_PORT|ADB_SERVER_SOCKET|vivic-tablet-agent|vivic-phone\/control\.sock|(?:localhost|127\.0\.0\.1|tcp)[:/]+(?:566[01]|8556)\b/i;

const directError = '禁止通过 exec、adb 或模拟器端口直接操作设备。' + useTablet;

const activationMethod = 'vivic.phone.confirmActivation';
const userConfirmation = { block: true, blockReason: '首次启用须由用户在原任务面板确认，请显示风险提醒并等待。' };

export function beforeTool(event, ctx, readBinding) {
  const { toolName, params: p } = event;
  if (toolName === activationMethod || (toolName === 'gateway' && p?.method === activationMethod)) return userConfirmation;
  if (toolName === 'mobile_ui') {
    const node = typeof p?.node === 'string' && p.node.trim();
    const binding = node && readBinding?.();
    if (binding && (node === binding.nodeId || node === binding.legacyId))
      return { block: true, blockReason: useTablet };
    // The host resolves omitted selectors and aliases. Its node.invoke policy checks the resolved ID.
    return;
  }
  if (['exec', 'bash', 'exec_command', 'process', 'write_stdin', 'shell'].includes(toolName) || ctx.toolKind === 'code_mode_exec') {
    // Inspect argv, shell text, interactive input and environment without logging their contents.
    const text = JSON.stringify(p ?? {}).replace(/['"\\]/g, '');
    if (text.includes(activationMethod)) return userConfirmation;
    if (privateDevice.test(text) || /\b(?:mobile\.ui\.(?:act|observe)|node\.invoke|node\.pair\.approve)\b/i.test(text))
      return { block: true, blockReason: directError };
  }
  if (toolName === 'nodes' && !['status','describe'].includes(p.action)) {
    if (['screen_snapshot','screen_record','approve','notifications_list','notifications_action'].includes(p.action) ||
        p.action === 'invoke' && /^(mobile\.ui\.|screen\.|system\.|debug\.|notifications\.|sms\.|clipboard\.|canvas\.)/i.test(p.invokeCommand?.trim() || ''))
      return { block: true, blockReason: '平板操作和配对须通过 vivic_tablet 与原任务面板' };
  }
}
const string = { type: 'string' }, integer = { type: 'integer' };
// The factory's caller has already verified the wake's session, route and history.
// This model-only description is also available when Code Mode is enabled.
const wakeInstruction = '本轮收到平板任务通知。先调用 vivic_phone_task 的 status 查询原任务。若启动失败，向用户说明 failureReason 并提示在任务面板重试。若平板已就绪或用户已交还，直接调用顶层工具 vivic_tablet 执行 observe，核实当前画面后继续或收尾。';
export function tabletTool(ctx, call) {
  if (!ctx.sessionKey || !ctx.sessionId || ctx.sandboxed || ctx.chatType !== 'direct') return null;
  const identity = toolIdentity(ctx);
  return {
    name: 'vivic_tablet', label: '操作虚拟平板', catalogMode: 'direct-only', executionMode: 'sequential',
    description: (isWakeRunId(identity.runId) ? wakeInstruction : '') +
      '在已有的原对话平板任务中一步观察或操作。先 observe，act 带最近的 snapshotId、confirmed:true 和一项 mobileAction。桌面、最近任务、设置列表和菜单可直接导航，普通无草稿页面可用无文字导航按钮，优先用 ref 激活或滚动。页面有删除或其他需人工确认的控件时，整页禁用坐标点按，请用已核验的元素引用（activate ref）操作安全控件。系统教学浮层可按返回关闭，然后 observe。风险弹窗内的按钮、已填写表单的主按钮、结账或发送页的无标签按钮交给用户。有草稿时，无标签或用途不明的按钮也交给用户。只填写已确认为空的输入框。修改或清空原文、在已有内容的输入页按返回，都交给用户。提交、付款、发送、删除、注销等最后一步由用户亲自按，无文字按钮的控件标识（如 delete、send、pay）也参与判断。停在按钮前，用 vivic_phone_task.request_user 交给用户。交还后先 observe 核实结果。',
    parameters: { type: 'object', required: ['action'], additionalProperties: false, properties: {
      action: { type: 'string', enum: ['observe', 'act'] }, node: string, snapshotId: string, confirmed: { type: 'boolean' },
      mobileAction: { type: 'object', required: ['type'], additionalProperties: false, properties: {
        type: { type: 'string', enum: ['activate','set_text','scroll','tap','global_action','wait'] },
        ref: string, text: string, direction: { type: 'string', enum: ['forward','backward'] },
        name: { type: 'string', enum: ['back','home','recents'] },
        x: integer, y: integer, ms: integer,
      } },
    } },
    async execute(toolCallId, params, signal) {
      ctx.assertInvocationCurrent?.();
      const result = await call({ method: 'tablet', ctx: { ...identity, toolCallId }, params }, signal);
      ctx.assertInvocationCurrent?.();
      signal?.throwIfAborted();
      return result;
    },
  };
}
