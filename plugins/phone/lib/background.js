// The SDK's in-process dispatch belongs to a single authenticated request. Accepted
// work uses the service scheduler and a separately authenticated, loopback-only SDK client.
import { randomUUID } from 'node:crypto';
import { callGatewayFromCli } from 'openclaw/plugin-sdk/gateway-runtime';
import { PhoneError, nodeInvokeError } from './errors.js';

const enrollmentScopes = {
  'device.pair.setupCode': ['operator.admin'], 'device.pair.setupStatus': ['operator.admin'],
  'device.pair.list': ['operator.admin', 'operator.pairing'],
  'device.token.revoke': ['operator.admin', 'operator.pairing'],
  'node.pair.list': ['operator.admin', 'operator.pairing'],
  'node.pair.approve': ['operator.admin', 'operator.pairing', 'operator.write'],
};

export function backgroundRpc(port, tls, call = callGatewayFromCli) {
  return async (method, params, signal, enrollment) => {
    let scopes;
    if (method === 'chat.send' || method === 'chat.abort' || method === 'node.invoke' &&
        ['mobile.ui.observe', 'mobile.ui.act'].includes(params.command)) scopes = ['operator.write'];
    else if (method === 'node.list') scopes = ['operator.read'];
    else if (enrollment && Object.hasOwn(enrollmentScopes, method)) scopes = enrollmentScopes[method];
    if (!scopes) throw new PhoneError('后台任务未获准调用此网关方法');
    const opts = { port: String(port), expectUrl: (tls ? 'wss' : 'ws') + '://127.0.0.1:' + port, json: true };
    try {
      const payload = await call(method, opts, params, { scopes, signal, sharedStateMode: 'read-only',
        progress: false, expectFinal: false, ...(method === 'node.invoke' && params.timeoutMs && { timeoutMs: params.timeoutMs + 5000 }) });
      return { ok: true, payload };
    } catch (error) {
      signal.throwIfAborted();
      if (method === 'node.invoke') throw await nodeInvokeError(params, error);
      const reason = error?.kind === 'timeout' ? '等待网关响应超时' :
        error?.kind === 'closed' ? '网关连接已关闭' :
        error?.gatewayCode === 'UNAVAILABLE' ? '网关服务暂不可用' :
        '请检查本机网关连接及该方法的授权';
      throw new PhoneError('本机网关未完成 ' + method + '：' + reason, { cause: error });
    }
  };
}

// Retain the actor and session incarnation at admission. An expired RPC or a closed
// browser socket is independent of this lease. Revocation, Stop and service retirement cancel it.
export async function scheduleAccepted(scheduler, lifetime, authority, dispatch, enrollment, work) {
  const lease = authority.retain();
  const signal = AbortSignal.any([lease.signal, lifetime, scheduler.signal]);
  const done = Promise.withResolvers();
  let handle, running = false;
  const check = () => { signal.throwIfAborted(); lease.assertCurrent(); };
  // The chat turn may start before chat.send acknowledges it, and outlive the
  // scheduling callback. Keep its original actor/session grant until that turn ends.
  let holders = 1;
  const release = () => { if (--holders === 0) lease.release(); };
  const retainForWake = () => {
    check();
    holders++;
    return { check, signal, release };
  };
  const abort = () => {
    if (!running) {
      handle?.cancel();
      done.reject(signal.reason);
    }
  };
  try {
    check();
    signal.addEventListener('abort', abort, { once: true });
    handle = scheduler.schedule({ id: randomUUID(), delayMs: 0, async run() {
      running = true;
      try {
        check();
        const rpc = async (method, params, deadline) => {
          check();
          const callSignal = deadline ? AbortSignal.any([signal, deadline]) : signal;
          const result = await dispatch(method, params, callSignal, enrollment);
          check();
          return result;
        };
        done.resolve(await work(rpc, check, signal, retainForWake));
      } catch (e) { done.reject(e); }
    } });
  } catch (e) { done.reject(e); }
  return done.promise.finally(() => {
    signal.removeEventListener('abort', abort);
    release();
  });
}
