import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { unavailable } from './protocol.js';

export const push = 'vivic.tv.digest.push';
export const answer = 'vivic.tv.answer.push';
export const remoteCommands = ['vivic.tv.key', 'vivic.tv.text', 'vivic.tv.media', 'vivic.tv.wifi.list', 'vivic.tv.wifi.join'];
export const open = 'vivic.inbox.open';

// Each authorization covers one exact node call and the issuer's live guard.
export class HomeNodes {
  grants = new Map();

  register(api) {
    for (const command of [...remoteCommands, push, answer, open]) api.registerNodeInvokePolicy({
      commands: [command], defaultPlatforms: ['android'],
      handle: async ctx => {
        const ticket = this.grants.get(ctx.idempotencyKey);
        if (ticket && ctx.nodeId === ticket.nodeId && ctx.command === ticket.command &&
            (!ticket.connId || ticket.connId === ctx.client?.connId) &&
            isDeepStrictEqual(ctx.params, ticket.params, true) && ticket.current()) {
          this.grants.delete(ctx.idempotencyKey);
          // A node failure may contain the typed text or Wi-Fi password.
          try {
            const result = await ctx.invokeNode();
            if (result.ok) return result;
          } catch { /* Return a content-free node error below. */ }
          return { ok:false, unavailable:true, code:'UNAVAILABLE', message:'节点命令执行失败' };
        }
        return { ok: false, code: 'FORBIDDEN', message: '此节点命令需要 vivic-home 插件的一次性授权' };
      },
    });
  }

  async deliver(call, nodeId, command, params, current, {timeoutMs = 5000, connId} = {}) {
    if (!current()) unavailable();
    const idempotencyKey = randomUUID();
    this.grants.set(idempotencyKey, { nodeId, command, params: structuredClone(params), current, connId });
    try {
      const result = await call({ nodeId, command, params, timeoutMs, idempotencyKey });
      if (result?.ok === false || this.grants.has(idempotencyKey)) unavailable();
      return result;
    } catch { unavailable(); }
    finally { this.grants.delete(idempotencyKey); }
  }
}
