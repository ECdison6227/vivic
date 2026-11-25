import { randomUUID } from 'node:crypto';
import { PhoneError } from './control.js';

const privateDevice = /(?:^|[^\w])(?:adb(?:\.exe)?|emulator(?:\.exe)?|qemu-system-[\w-]+|avdmanager|fastboot|scrcpy)(?:$|[^\w])|ANDROID_ADB_SERVER_PORT|ADB_SERVER_SOCKET|vivic-tablet-agent|vivic-phone\/control\.sock|(?:localhost|127\.0\.0\.1|tcp)[:/]+(?:5041|566[01]|8556)\b/i;
const directError = '禁止通过 exec、adb 或模拟器端口直接操作设备。请使用 mobile_ui，先 observe 再 act。';
const nestedMobileError = '请直接调用顶层核心工具 mobile_ui。Code Mode 和工具目录的内嵌调用已拦截。若本轮没有顶层 mobile_ui，请停止平板操作并告知用户。';
function identity(event, ctx) {
  return { sessionKey: ctx.sessionKey, sessionId: ctx.sessionId, runId: ctx.runId ?? event.runId,
    toolCallId: event.toolCallId ?? ctx.toolCallId };
}

function mobileIdentityError(event, ctx) {
  // The stock catalog mints tool_call: IDs even without a parent. Only read
  // host metadata: the guest may choose its own arguments and callable name.
  const ids = [event.toolCallId, ctx.toolCallId];
  if (ids.some(id => typeof id === 'string' && id.startsWith('tool_call:'))) return nestedMobileError;
  if (event.toolCallId !== undefined && ctx.toolCallId !== undefined && event.toolCallId !== ctx.toolCallId)
    return 'mobile_ui 的宿主工具调用标识不一致';
  if (!ctx.sessionKey || !ctx.sessionId) return 'mobile_ui 缺少宿主提供的原会话身份';
  const { runId, toolCallId } = identity(event, ctx);
  if (!runId || typeof toolCallId !== 'string' || !toolCallId.trim()) return 'mobile_ui 缺少宿主提供的运行或工具调用标识';
}

function hiddenResult(text) {
  return { result: { content: [{ type: 'text', text }], details: { status: 'blocked' } } };
}

export function mobileHooks(call) {
  // Hooks may run outside the service process. Send only host identities across
  // the local socket. A cleanup for an old attempt must not unlock a replay.
  const pending = new Map();
  const key = id => JSON.stringify([id.sessionKey, id.sessionId, id.runId, id.toolCallId]);
  const cleanup = async (method, id) => {
    try { await call({ method, ctx: id }, AbortSignal.timeout(1500)); } catch { /* Run end and the service watchdog also release reservations. */ }
  };
  function forget(id) {
    const record = pending.get(key(id));
    if (!record || record.id !== id) return;
    pending.delete(key(id));
    record.signal?.removeEventListener('abort', record.abort);
    clearTimeout(record.timer);
  }
  async function abandon(id) {
    forget(id);
    await cleanup('abandonMobile', id);
  }
  async function before(event, ctx) {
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
    const blockReason = mobileIdentityError(event, ctx);
    if (blockReason) return { block: true, blockReason };
    let admission;
    try {
      const id = identity(event, ctx);
      if (['gatewayUrl','gatewayToken','gatewayPassword'].some(k => k in p)) throw new PhoneError('只允许使用本机网关的 mobile_ui');
      if (pending.has(key(id))) throw new PhoneError('此工具调用正在执行');
      if (ctx.abortSignal?.aborted) throw new PhoneError('操作已中断');
      id.senderIsOwner = ctx.requester?.senderIsOwner === true;
      id.attempt = randomUUID();
      admission = id;
      const abort = () => { void abandon(id); };
      const timer = setTimeout(() => forget(id), 130000).unref();
      pending.set(key(id), { id, abort, signal: ctx.abortSignal, timer });
      ctx.abortSignal?.addEventListener('abort', abort, { once: true });
      // The host's default before hook expires at 15 s without aborting the tool
      // signal. Retire this attempt before a delayed screenshot can admit it.
      const deadline = AbortSignal.timeout(10000);
      const signal = ctx.abortSignal ? AbortSignal.any([ctx.abortSignal, deadline]) : deadline;
      const { node } = await call({ method: 'beforeMobile', ctx: id, params: p }, signal);
      if (signal.aborted) throw new PhoneError('平板操作预检已中断，请重新观察');
      if (pending.get(key(id))?.id !== id || ctx.abortSignal?.aborted) throw new PhoneError('操作已中断');
      return { params: { ...p, node } };
    } catch (e) {
      if (admission) await abandon(admission);
      if (!(e instanceof PhoneError)) console.warn('[vivic-phone] mobile_ui 预检异常：' + (e?.message ?? e));
      return { block: true, blockReason: e instanceof PhoneError ? e.message : '平板安全检查未完成，已拦截' };
    }
  }
  async function result(event, ctx) {
    if (event.toolName !== 'mobile_ui') return;
    const blockReason = mobileIdentityError(event, ctx);
    if (blockReason) return hiddenResult(blockReason);
    const host = identity(event, ctx);
    const id = pending.get(key(host))?.id ?? host;
    try {
      const result = await call({ method: 'mobileResult', ctx: id,
        value: event.isError ? null : event.result?.details });
      return { result };
    } catch (e) {
      await abandon(id);
      const text = e instanceof PhoneError ? e.message : '平板结果已隐藏，请查询原任务状态';
      return hiddenResult(text);
    } finally { forget(id); }
  }
  async function after(event, ctx) {
    // Codex calls onError instead of result middleware when execution throws.
    // A success hook can precede result filtering on other harnesses.
    if (event.toolName !== 'mobile_ui' || event.error === undefined) return;
    if (mobileIdentityError(event, ctx)) return;
    const id = identity(event, ctx);
    await abandon(pending.get(key(id))?.id ?? id);
  }
  async function end(event, ctx) {
    const id = identity(event, ctx);
    if (!id.sessionKey || !id.sessionId || !id.runId) return;
    for (const record of pending.values()) {
      if (record.id.runId === id.runId && record.id.sessionKey === id.sessionKey && record.id.sessionId === id.sessionId) forget(record.id);
    }
    await cleanup('endRun', id);
  }
  return { before, result, after, end };
}
