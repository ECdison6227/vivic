import { randomUUID } from 'node:crypto';
import { nodeInvokeError } from './errors.js';
import { isDeepStrictEqual } from 'node:util';

// Public commands of the supplied thirdParty Android InvokeDispatcher (including gated commands).
export const tabletCommands = [
  'mobile.ui.observe', 'mobile.ui.act', 'system.notify', 'talk.ptt.start', 'talk.ptt.stop', 'talk.ptt.cancel', 'talk.ptt.once',
  'camera.list', 'camera.snap', 'camera.clip', 'location.get', 'device.status', 'device.info', 'device.permissions',
  'device.health', 'device.apps', 'notifications.list', 'notifications.actions', 'photos.latest', 'contacts.search',
  'contacts.add', 'calendar.events', 'calendar.add', 'motion.activity', 'motion.pedometer', 'sms.send', 'sms.search',
  'callLog.search', 'debug.logs', 'debug.ed25519',
];
export const tabletName = 'vivic-tablet-agent';
export const useTablet = '请使用 vivic_tablet 操作虚拟平板。';

// Keys never leave the service except on its authenticated, loopback node.invoke.
// Keep them separate from public task and tool call IDs. Check live authority at dispatch.
export class NodePermits {
  #pending = new Map();
  async dispatch(rpc, p, guard) {
    guard();
    const key = randomUUID();
    this.#pending.set(key, { nodeId: p.nodeId, command: p.command, params: structuredClone(p.params), guard });
    const request = { ...p, idempotencyKey: key };
    try {
      const response = await rpc('node.invoke', request);
      if (response?.ok === false) throw response.error;
      return response;
    } catch (error) {
      guard();
      throw await nodeInvokeError(request, error);
    } finally { this.#pending.delete(key); }
  }
  consume({ nodeId, command, params, idempotencyKey }, delivery = false) {
    const grant = this.#pending.get(idempotencyKey);
    if (!grant || grant.nodeId !== nodeId || grant.command !== command || !isDeepStrictEqual(params, grant.params, true)) return false;
    if (Boolean(grant.atGateway) !== delivery) return false;
    try { grant.guard(); }
    catch { this.#pending.delete(idempotencyKey); return false; }
    if (delivery) this.#pending.delete(idempotencyKey);
    else grant.atGateway = true;
    return true;
  }
}

export function tabletNodePolicy(readBinding, consume, checkPolicy = () => {}) {
  // linux-node owns camera/location on stock hosts. Never claim those names.
  // The final link rejects every command lacking a consumed mobile UI permit.
  return { commands: tabletCommands.filter(c => !c.startsWith('camera.') && c !== 'location.get'), async handle(ctx) {
    try {
      const binding = readBinding();
      if (ctx.nodeId && ctx.nodeId === binding.legacyId) return { ok: false, code: 'FORBIDDEN', message: useTablet };
      if (binding.nodeId ? ctx.nodeId !== binding.nodeId : ctx.node?.displayName !== tabletName) return ctx.invokeNode();
      checkPolicy();
      if (['mobile.ui.observe', 'mobile.ui.act'].includes(ctx.command) && typeof ctx.idempotencyKey === 'string' &&
          await consume({ nodeId: ctx.nodeId, command: ctx.command, params: ctx.params, idempotencyKey: ctx.idempotencyKey }))
        return ctx.invokeNode();
    } catch (error) {
      if (error?.clientCode === 'GROUP_SHARED_SESSION') return { ok: false, code: error.clientCode, message: error.message };
      // A missing service or an unreadable binding cannot authorize a dispatch.
    }
    return { ok: false, code: 'FORBIDDEN', message: useTablet };
  } };
}
