import { PhoneError } from './control.js';

const privateDevice = /(?:^|[^\w])(?:adb(?:\.exe)?|emulator(?:\.exe)?|qemu-system-[\w-]+|avdmanager|fastboot|scrcpy)(?:$|[^\w])|ANDROID_ADB_SERVER_PORT|ADB_SERVER_SOCKET|vivic-tablet-agent|vivic-phone\/control\.sock|(?:localhost|127\.0\.0\.1|tcp)[:/]+(?:5041|566[01]|8556)\b/i;
const directError = '禁止通过 exec、adb 或模拟器端口直接操作设备。请使用 mobile_ui，先 observe 再 act。';
function identity(event, ctx) {
  return { sessionKey: ctx.sessionKey, sessionId: ctx.sessionId, runId: ctx.runId ?? event.runId,
    toolCallId: event.toolCallId ?? ctx.toolCallId };
}

export function beforeTool(call) {
  return async (event, ctx) => {
    const { toolName, params: p } = event;
    if (['exec', 'bash', 'exec_command', 'process', 'write_stdin', 'shell'].includes(toolName) || ctx.toolKind === 'code_mode_exec') {
      // Inspect argv, shell text, interactive input and environment without logging their contents.
      const text = JSON.stringify(p).replace(/['"\\]/g, '');
      if (privateDevice.test(text) || /\b(?:mobile\.ui\.(?:act|observe)|node\.invoke|node\.pair\.approve)\b/i.test(text))
        return { block: true, blockReason: directError };
    }
    if (toolName === 'nodes' && !['status','describe'].includes(p.action)) {
      if (['screen_snapshot','screen_record','approve','notifications_list','notifications_action'].includes(p.action) ||
          p.action === 'invoke' && /^(mobile\.ui\.|screen\.|system\.|debug\.|notifications\.|sms\.|clipboard\.|canvas\.)/i.test(p.invokeCommand?.trim() || ''))
        return { block: true, blockReason: '平板操作和配对须通过 mobile_ui 与原任务面板' };
    }
    if (toolName !== 'mobile_ui') return;
    try {
      const id = identity(event, ctx);
      if (!id.sessionId || !id.sessionKey || !id.runId || !id.toolCallId || ctx.requester?.senderIsOwner === false ||
          ['gatewayUrl','gatewayToken','gatewayPassword'].some(k => k in p)) throw new PhoneError('只允许原对话使用本机网关的 mobile_ui');
      const { node } = await call({ method: 'beforeMobile', ctx: id, params: p }, ctx.abortSignal);
      return { params: { ...p, node } };
    } catch (e) {
      if (!(e instanceof PhoneError)) console.warn('[vivic-phone] mobile_ui 预检异常：' + (e?.message ?? e));
      return { block: true, blockReason: e instanceof PhoneError ? e.message : '平板安全检查未完成，已拦截' };
    }
  };
}
export function filterMobileResult(call) {
  return async (event, ctx) => {
    if (event.toolName !== 'mobile_ui') return;
    try {
      const result = await call({ method: 'mobileResult', ctx: identity(event, ctx),
        value: event.isError ? null : event.result?.details });
      return { result };
    } catch (e) {
      const text = e instanceof PhoneError ? e.message : '平板结果已隐藏，请查询原任务状态';
      return { result: { content: [{ type: 'text', text }], details: { status: 'blocked' } } };
    }
  };
}
