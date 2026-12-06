import { AsyncLocalStorage } from 'node:async_hooks';
import { isTrustedProxyAddress, resolveClientIp } from 'openclaw/plugin-sdk/core';
import { isLoopbackHost } from 'openclaw/plugin-sdk/ssrf-runtime';
import { gatewayOwner, isHumanOperator, resolveOwner } from './activation.js';
import { dispatchGatewayMethod } from 'openclaw/plugin-sdk/gateway-method-runtime';
import { eligible, validId } from './enrollment.js';
import { scheduleAccepted } from './background.js';
import { newWakeRunId, PhoneError, requirePhone } from './control.js';
import { clientError, readJson, sendError, sendJson } from './transport.js';
import { sharedHistoryMessage } from './session-policy.js';

const sessionPolicy = { scope: 'operator.write', sessionAccess: { mode: 'write', requiredTool: 'vivic_phone_task' } };
const privatePath = '/vivic-phone/private';
const insecureTransport = { code: 'INSECURE_TRANSPORT', message: '无法核实此连接的加密入口。平板画面和接管需要加密连接或本机回环直连，请直连网关 TLS 后重试' };

function secureViewer(client, trustedProxies) {
  const socket = client.webSocket?._socket;
  const peer = resolveClientIp({ remoteAddr: socket?.remoteAddress });
  const resolvedClient = resolveClientIp({ remoteAddr: client.clientIp });
  // The host exposes the admitted client IP but not the upgrade's forwarding headers.
  // An encrypted upstream socket cannot attest a proxy's public protocol.
  if (!peer || client.remoteControlUiIngress || client.internal?.remoteIngressPrincipal ||
      client.authPolicy?.authMethod === 'trusted-proxy') return false;
  // A direct loopback connection has no forwarding headers (isLocalClient=true)
  // and its attributed clientIp is absent or matches the loopback peer itself.
  if (isLoopbackHost(peer) && client.internal?.isLocalClient === true && (!resolvedClient || resolvedClient === peer)) {
    return true;
  }
  if (isTrustedProxyAddress(peer, trustedProxies)) return false;
  if (isLoopbackHost(peer)) return false;
  return socket.encrypted === true && peer === resolvedClient;
}

function privateTransport(req, trustedProxies) {
  const peer = resolveClientIp({ remoteAddr: req.socket?.remoteAddress });
  if (!peer) return;
  const trusted = isTrustedProxyAddress(peer, trustedProxies);
  const forwarded = Object.keys(req.headers).some(k => /^(forwarded$|x-forwarded-|x-real-ip$|tailscale-)/i.test(k));
  if (!forwarded && isLoopbackHost(peer)) return 'loopback';
  if (req.socket.encrypted !== true) return;
  if (!forwarded && !trusted) return 'tls';
  const protocol = req.headers['x-forwarded-proto'];
  if (!trusted || typeof protocol !== 'string' || protocol.toLowerCase() !== 'https') return;
  // If the proxy also sends RFC 7239, accept only an unambiguous single hop.
  const header = req.headers.forwarded;
  if (header !== undefined && (typeof header !== 'string' || header.includes(',') ||
      header.split(';').some(part => /^\s*proto\b/i.test(part) && !/^\s*proto\s*=\s*(?:https|"https")\s*$/i.test(part)))) return;
  return 'tls';
}

function isAdmin(client) {
  const scopes = client?.connect?.scopes;
  return Array.isArray(scopes) && scopes.includes('operator.admin');
}
function failedNotification(phone, t, client) {
  if (!t?.notificationError) return;
  if (t.abortRequested && !t.abortWork && ['stopped', 'cancelled'].includes(t.phase)) return 'abort';
  if (t !== phone.task || !['running', 'awaiting_activation'].includes(t.phase)) return;
  const notice = t.failedNotice;
  if (!notice || notice.work || notice.sent || notice.epoch !== phone.epoch) return;
  if (notice === t.startup && isAdmin(client)) return 'startup';
  if (notice === t.resume) return 'resume';
}
function forViewer(result, client, phone) {
  if (!result?.activation) return result;
  const t = phone.history.get(result.taskId);
  const retryActions = [];
  if (t && t === phone.task && t.phase === 'awaiting_activation' && t.failureReason && isAdmin(client)) retryActions.push('retryActivation');
  if (failedNotification(phone, t, client)) retryActions.push('retryNotification');
  return { ...result, retryActions, activation: { ...result.activation, canConfirm: isAdmin(client) } };
}

function statusError(cause) {
  if (cause instanceof PhoneError) return clientError(cause);
  // The router returns an error envelope; a retained session grant throws
  // the same envelope on .error when its membership check is pending or revoked.
  const error = cause?.error ?? cause;
  const code = error?.gatewayCode ?? error?.code;
  if (code === 'GROUP_SHARED_SESSION') return { code, message: sharedHistoryMessage };
  if (code === 'FORBIDDEN' || error?.details?.code === 'MISSING_SCOPE')
    return { code: 'FORBIDDEN', message: '当前连接无权查询原会话的虚拟平板任务' };
  if (code === 'INVALID_REQUEST' && !error.retryable)
    return { code, message: '原会话的状态查询参数无效' };
  return { code: 'UNAVAILABLE', message: '暂时无法核验原会话权限，请稍后重试', retryable: true };
}

function gatewaySender(client) {
  const internal = client?.internal;
  requirePhone(isHumanOperator(client), '需要原对话的已认证用户连接', 'FORBIDDEN');
  const profile = client.authenticatedUserProfile?.profileId;
  requirePhone(typeof profile === 'string' && profile.trim(), '无法核验所有者账户', 'FORBIDDEN');
  const actor = internal.operatorRoleActor;
  // Without named roles, even limited device tokens can be attributed to gateway-owner.
  const shared = profile === gatewayOwner;
  requirePhone(!actor || actor.kind === 'system' || !shared && actor.kind === 'operator' && actor.profileId === profile,
    '网关连接与已认证账户不匹配', 'FORBIDDEN');
  const sharedCredential = client.usesSharedGatewayAuth === true && ['token', 'password'].includes(client.authPolicy?.authMethod);
  return { requesterSenderId: profile, senderIsOwner: isAdmin(client) || shared && sharedCredential };
}

export function registerGateway(api, getPhone, dispatch = dispatchGatewayMethod, checkPolicy = () => {}, currentConfig = () => api.config) {
  let lease, scheduler, serviceRpc;
  const proxies = () => currentConfig()?.gateway?.trustedProxies;
  const watchers = new Map();
  function subscribe({ client, context }, enabled, target, auth) {
    watchers.get(client.connId)?.close();
    if (!enabled) return;
    requirePhone(client.connectionSignal && typeof context?.broadcastToConnIds === 'function', '此连接无法订阅进度');
    const conn = client.connId, connection = client.connectionSignal;
    const watch = {
      push(phone, t, event, status) {
        checkPolicy();
        if (t.sessionId !== target.sessionId || t.sessionKey !== target.sessionKey) return;
        requirePhone(!connection.aborted && !auth.signal.aborted, '订阅连接或授权已失效', 'FORBIDDEN');
        requirePhone(resolveOwner(t.ownerId, gatewaySender(client)), '当前账户无权访问原任务', 'FORBIDDEN');
        auth.assertCurrent();
        context.broadcastToConnIds('vivic.phone.progress', { ...event, ...forViewer(status, client, phone),
          ...(t.finalFrame && (secureViewer(client, proxies()) ? { finalSnapshot: t.finalFrame } : { finalSnapshotError: insecureTransport })) }, new Set([conn]));
      },
      close() {
        if (watchers.get(conn) !== watch) return;
        watchers.delete(conn);
        auth.signal.removeEventListener('abort', watch.close);
        connection.removeEventListener('abort', watch.close);
        auth.release();
      },
    };
    watchers.set(conn, watch);
    auth.signal.addEventListener('abort', watch.close, { once: true });
    connection.addEventListener('abort', watch.close, { once: true });
    if (connection.aborted || auth.signal.aborted) watch.close();
  }
  function drop(l = lease) {
    if (!l || lease !== l) return;
    lease = undefined;
    l.auth.signal.removeEventListener('abort', l.drop);
    l.connection?.removeEventListener('abort', l.drop);
    l.auth.release();
    getPhone()?.disconnect(l.conn);
  }
  function checkViewer(req, phone, auth) {
    checkPolicy();
    requirePhone(auth && req.hasCurrentClientAuthority?.() !== false, '需要原对话的已认证用户连接', 'FORBIDDEN');
    const sender = gatewaySender(req.client);
    requirePhone(resolveOwner(phone?.activation.ownerId ?? phone?.task?.ownerId, sender), '当前账户无权访问本网关所有者的平板', 'FORBIDDEN');
    auth.assertCurrent();
    return sender;
  }
  function method(name, handler) {
    api.registerGatewayMethod('vivic.phone.' + name, async req => {
      const { client, params, respond, sessionAccessAuthority: auth } = req;
      try {
        const phone = getPhone();
        const check = () => {
          const sender = checkViewer(req, phone, auth);
          if (name === 'frame' || name === 'takeover')
            requirePhone(secureViewer(client, proxies()), insecureTransport.message, insecureTransport.code);
          if (name === 'confirmActivation') requirePhone(isAdmin(client), '首次启用虚拟平板需要管理员权限', 'ADMIN_REQUIRED');
          return sender;
        };
        const sender = check();
        requirePhone(phone, '虚拟平板服务未连接', 'SERVICE_UNAVAILABLE');
        requirePhone(params && !Array.isArray(params) && typeof params === 'object');
        requirePhone(typeof params.taskId === 'string', '请指定原任务');
        const t = phone.find(auth.target, params.taskId, false);
        requirePhone(resolveOwner(t.ownerId, sender), '当前账户无权访问原任务', 'FORBIDDEN');
        const result = await handler(phone, t, params, { auth, client, sender, conn: client.connId, connection: client.connectionSignal, check });
        check();
        respond(true, forViewer(result, client, phone));
      } catch (e) { respond(false, undefined, clientError(e)); }
    }, sessionPolicy);
  }
  const active = (phone, t, p) => {
    requirePhone(p.taskId === t.id && t === phone.task && t.phase === 'running', '任务入口已失效', 'TASK_NOT_ACTIVE');
  };
  // The host requires a sessionKey before it invokes a method with sessionAccess.
  // Ask the same router for the candidate's authority, bound to the original human request.
  const statusRead = new AsyncLocalStorage();
  api.registerGatewayMethod('vivic.phone.statusAccess', ({ client, sessionAccessAuthority: auth, respond }) => {
    try {
      checkPolicy();
      const read = statusRead.getStore();
      requirePhone(read && !read.closed && client?.connId === read.conn && auth?.target.sessionKey === read.sessionKey,
        '需要原对话的状态查询', 'FORBIDDEN');
      read.target = auth.target;
      read.grant = auth.retain();
      respond(true, {});
    } catch (e) { respond(false, undefined, statusError(e)); }
  }, sessionPolicy);
  api.registerGatewayMethod('vivic.phone.status', async req => {
    const { client, params = {}, respond } = req;
    const discover = params?.sessionKey === undefined;
    const read = { conn: client?.connId };
    try {
      checkPolicy();
      requirePhone(params && typeof params === 'object' && !Array.isArray(params));
      const caller = gatewaySender(client);
      const phone = getPhone();
      requirePhone(phone, '虚拟平板服务未连接', 'SERVICE_UNAVAILABLE');
      const candidate = phone.task;
      if (discover && (!phone.hasOpenTask || !resolveOwner(candidate.ownerId, caller))) return respond(true, { tasks: [] });
      read.sessionKey = discover ? candidate.sessionKey : params.sessionKey;
      const reply = await statusRead.run(read,
        () => dispatch('vivic.phone.statusAccess', { ...params, sessionKey: read.sessionKey }));
      checkPolicy();
      if (!reply.ok || !read.grant) throw reply.error ?? new Error('未取得会话授权');
      const sender = checkViewer(req, phone, read.grant);
      requirePhone(getPhone() === phone, '虚拟平板服务已停止', 'SERVICE_UNAVAILABLE');
      if (discover) {
        const t = candidate;
        const visible = phone.hasOpenTask && phone.task === t && t.sessionId === read.target.sessionId && resolveOwner(t.ownerId, sender);
        return respond(true, { tasks: visible ? [{ taskId: t.id, sessionKey: t.sessionKey, phase: t.phase, owner: t.owner, intent: t.intent }] : [] });
      }
      let result;
      if (params.taskId) {
        const t = phone.find(read.target, params.taskId, false);
        requirePhone(resolveOwner(t.ownerId, sender), '当前账户无权访问原任务', 'FORBIDDEN');
        result = phone.status(t);
      } else result = phone.latestStatus(read.target, sender);
      if (typeof params.subscribe === 'boolean') {
        subscribe(req, params.subscribe, read.target, read.grant);
        if (params.subscribe) delete read.grant; // The watcher now owns the retained grant.
      }
      respond(true, forViewer(result, client, phone));
    } catch (e) {
      const error = statusError(e);
      if (discover && error.code === 'FORBIDDEN') return respond(true, { tasks: [] });
      respond(false, undefined, error);
    } finally {
      read.closed = true;
      read.grant?.release();
    }
  }, { scope: 'operator.read' });
  async function notify(phone, t, notice, message, rpc, guard, retain) {
    // Retrying a transport failure may repeat an acknowledgement, never the device action or the turn.
    for (let attempt = 0; attempt < 2; attempt++) {
      checkPolicy();
      guard();
      if (notice.epoch !== phone.epoch) return;
      try {
        await wake(phone, t, notice, message, rpc, retain);
        if (t.failedNotice === notice) {
          delete t.failedNotice;
          delete t.notificationError;
          phone.event('progress');
        }
        return;
      } catch {
        guard();
        if (attempt === 1 && notice.epoch === phone.epoch) {
          t.failedNotice = notice;
          t.notificationError = '原对话通知未送达，请在任务面板查看结果';
        }
      }
    }
  }
  function finishNotice(phone, t, notice) {
    delete notice.work;
    if (t === phone.task && t.failedNotice === notice && notice.epoch === phone.epoch)
      phone.event('notification_failed');
  }
  function scheduleStartup(phone, t, c, begin) {
    const startup = t.startup;
    if (startup.sent || startup.work) return phone.status(t);
    const revoked = () => {
      if (t.startup === startup) phone.failActivation(t, '启用授权已撤销或服务已停止');
    };
    startup.work = scheduleAccepted(scheduler, t.life.signal, c.auth, serviceRpc, true, async (rpc, check, signal, retain) => {
      const guard = () => {
        checkPolicy();
        check();
        requirePhone(phone.task === t && t.startup === startup, '启用请求已失效', 'TASK_NOT_ACTIVE');
      };
      signal.addEventListener('abort', revoked, { once: true });
      try {
        try { if (begin) await phone.activate(t, rpc, guard); }
        catch (e) {
          guard();
          phone.failActivation(t, e instanceof PhoneError ? e.message :
            (e?.cause ?? e)?.name === 'TimeoutError' ? '等待专用节点配对或连接超时' : '专用平板配对未完成，请检查节点连接和配对设置');
        }
        const message = t.failureReason
          ? '虚拟平板启动失败，可在任务面板查看原因并重试。'
          : '虚拟平板已就绪，助手将继续处理任务。';
        await notify(phone, t, startup, message, rpc, guard, retain);
      } finally { signal.removeEventListener('abort', revoked); }
    }).catch(revoked).finally(() => finishNotice(phone, t, startup));
    return phone.status(t);
  }
  method('confirmActivation', (phone, t, p, c) => {
    requirePhone(scheduler && serviceRpc, '虚拟平板后台服务未就绪', 'SERVICE_UNAVAILABLE');
    const begin = phone.acceptActivation(t, p.accepted, p.version, resolveOwner(undefined, c.sender));
    return scheduleStartup(phone, t, c, begin);
  });
  method('allowNode', async (phone, t, p, c) => {
    active(phone, t, p);
    requirePhone(validId(p.nodeId) && p.confirmed === true, '请明确指定配对节点的完整 ID');
    const r = await dispatch('node.describe', { nodeId: p.nodeId });
    c.check();
    active(phone, t, p);
    requirePhone(r.ok && r.payload?.nodeId === p.nodeId && eligible(r.payload), '指定节点不支持 mobile_ui');
    return phone.selectOther(p.nodeId);
  });
  method('frame', (phone, t, p, c) => {
    if (t.phase === 'completed') {
      requirePhone(t.finalFrame, '任务已完成，最后截图不可用，请查看完成摘要', 'FRAME_HIDDEN');
      return t.finalFrame;
    }
    active(phone, t, p);
    return phone.watch(c.check, dispatch);
  });
  method('takeover', (phone, t, p, c) => {
    active(phone, t, p);
    const auth = c.auth.retain();
    let token;
    try { token = phone.take(c.conn, p.interventionId); }
    catch (e) { auth.release(); throw e; }
    // Replace the retained authority without disconnecting the newly issued controller.
    if (lease) {
      lease.auth.signal.removeEventListener('abort', lease.drop);
      lease.connection?.removeEventListener('abort', lease.drop);
      lease.auth.release();
    }
    const l = lease = { conn: c.conn, client: c.client, connection: c.connection, auth, token };
    l.drop = () => drop(l);
    auth.signal.addEventListener('abort', l.drop, { once: true });
    c.connection?.addEventListener('abort', l.drop, { once: true });
    // The lease revokes agent access immediately. Private frame/input retain the
    // same exclusive gate and will report busy until the already-dispatched step settles.
    phone.checkController(token);
    return { ...phone.status(), token, privatePath, ...(phone.busy && { controlPending: true }) };
  });

  async function wake(phone, t, notice, message, rpc, retain) {
    if (notice.sent) return;
    t.retiredRuns.add(notice.key);
    // chat.send uses idempotencyKey as clientRunId. Reserve our own fresh key
    // before dispatch: the turn can begin before the acknowledgement returns.
    const wakeGrant = phone.authorizeWake(t, notice, retain, api.runContext);
    try {
      const response = await rpc('chat.send', { sessionKey: t.sessionKey, sessionId: t.sessionId, idempotencyKey: notice.key, message });
      requirePhone(response.ok, '原对话通知未送达');
    } catch (error) {
      phone.revokeWake(wakeGrant);
      throw error;
    }
    notice.sent = true;
    // The acknowledgement can describe an already active run. Only our own
    // dispatch belongs to this task, including when collecting runs for Stop.
    t.runId = notice.key;
  }
  function resume(phone, t, p, c, intervention) {
    active(phone, t, p);
    if (!(t.resume?.conn === c.conn && t.resume.id === p.interventionId && t.resume.intervention === intervention &&
        t.resume.epoch === phone.epoch)) {
      requirePhone((t.owner === 'waiting_user') === intervention, '控制状态不匹配', 'TAKEOVER_EXPIRED');
      phone.release(c.conn, p.interventionId, p.safeToResume);
      drop();
      t.resume = { conn: c.conn, id: p.interventionId, intervention, epoch: phone.epoch, key: newWakeRunId() };
    }
    return scheduleResume(phone, t, c);
  }
  function scheduleResume(phone, t, c) {
    const receipt = t.resume;
    if (!receipt.sent && !receipt.work) {
      const current = () => phone.task === t && t.resume === receipt && phone.epoch === receipt.epoch;
      receipt.work = scheduleAccepted(scheduler, t.life.signal, c.auth, serviceRpc, false, (rpc, check, _signal, retain) =>
        notify(phone, t, receipt, '你已把虚拟平板交还给助手，助手将继续处理任务。', rpc, () => {
          check(); requirePhone(current(), '交还入口已失效', 'TAKEOVER_EXPIRED');
        }, retain)).catch(() => {
          if (current()) {
            t.failedNotice = receipt;
            t.notificationError = '交还已生效，原对话通知未送达，可重试交还请求';
          }
        }).finally(() => finishNotice(phone, t, receipt));
    }
    return phone.status(t);
  }
  method('release', (phone, t, p, c) => resume(phone, t, p, c, false));
  method('completeIntervention', (phone, t, p, c) => resume(phone, t, p, c, true));
  function terminate(phone, t, p, c, cancel) {
    requirePhone(p.taskId === t.id);
    const phase = cancel ? 'cancelled' : 'stopped';
    if (t.phase !== phase) {
      requirePhone(t === phone.task && phone.hasOpenTask, '任务入口已失效', 'TASK_NOT_ACTIVE');
      if (cancel) {
        const result = phone.cancelTask(c.conn, p.challenge);
        if (result.confirmationRequired) return result;
      } else phone.end(phase);
      t.abortRequested = true;
      drop();
    }
    return scheduleAbort(phone, t, c);
  }
  function scheduleAbort(phone, t, c) {
    if (t.abortRequested && !t.abortWork) {
      // Device cancellation already retired the task. Abort only its recorded runs, even
      // if the user starts a new task before the gateway acknowledges these requests.
      const runs = [...t.retiredRuns];
      t.abortWork = scheduleAccepted(scheduler, scheduler.signal, c.auth, serviceRpc, false, async rpc => {
        for (const runId of runs) {
          const r = await rpc('chat.abort', { sessionKey: t.sessionKey, runId });
          requirePhone(r.ok);
        }
        t.abortRequested = false;
        const retried = !!t.notificationError;
        delete t.notificationError;
        if (retried && phone.task === t) phone.event('progress');
      }).catch(() => {
        t.notificationError = '平板已停止，原对话中断通知未送达，可重试原请求';
      }).finally(() => {
        delete t.abortWork;
        if (t.abortRequested && phone.task === t) phone.event('notification_failed');
      });
    }
    return phone.status(t);
  }
  method('stop', (phone, t, p, c) => terminate(phone, t, p, c, false));
  method('cancel', (phone, t, p, c) => terminate(phone, t, p, c, true));
  method('retryNotification', (phone, t, _p, c) => {
    const kind = failedNotification(phone, t, c.client);
    if (kind === 'resume') return scheduleResume(phone, t, c);
    if (kind === 'startup') return scheduleStartup(phone, t, c, false);
    if (kind === 'abort') return scheduleAbort(phone, t, c);
    throw new PhoneError('当前没有可重试的原对话通知', { code: 'TASK_NOT_ACTIVE' });
  });

  api.registerHttpRoute({ path: privatePath, match: 'exact', auth: 'plugin',
    async handler(req, res) {
      try {
        checkPolicy();
        const transport = () => {
          const kind = privateTransport(req, proxies());
          requirePhone(kind, insecureTransport.message, insecureTransport.code);
          return kind;
        };
        const kind = transport();
        if (req.headers.origin) {
          const origin = new URL(req.headers.origin);
          requirePhone(origin.protocol === 'https:' || kind === 'loopback' && ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname), '独占画面需要安全来源', 'FORBIDDEN');
        }
        const l = lease;
        const phone = getPhone();
        // The bearer comes only from the authenticated, session-bound takeover response.
        const check = () => {
          checkPolicy();
          transport();
          requirePhone(!res.destroyed && l && l === lease && !l.connection?.aborted &&
            !l.auth.signal.aborted && req.headers.authorization === 'Bearer ' + l.token, '独占入口已失效', 'TAKEOVER_EXPIRED');
          l.auth.assertCurrent();
          phone.checkController(l.token);
          requirePhone(resolveOwner(phone.task.ownerId, gatewaySender(l.client)), '当前账户无权访问原任务', 'FORBIDDEN');
        };
        check();
        requirePhone(req.method === 'POST' && req.headers['content-type']?.split(';')[0] === 'application/json');
        const p = await readJson(req);
        check();
        requirePhone(p && typeof p === 'object' && !Array.isArray(p));
        const result = p.action === 'frame' ? await phone.privateFrame(l.token, check) : await phone.privateInput(l.token, p, check);
        check();
        sendJson(res, 200, result);
      } catch (e) { if (!res.destroyed) sendError(res, e); }
      return true;
    } });
  return {
    start(s, rpc) { scheduler = s; serviceRpc = rpc; },
    releaseViewer: () => drop(),
    progress(phone, event) {
      const t = phone.task, status = phone.status(t);
      for (const watch of watchers.values()) {
        try { watch.push(phone, t, event, status); }
        catch (e) { if (statusError(e).code === 'FORBIDDEN') watch.close(); }
      }
    },
    close() {
      scheduler = serviceRpc = undefined;
      drop();
      for (const watch of watchers.values()) watch.close();
    },
  };
}
