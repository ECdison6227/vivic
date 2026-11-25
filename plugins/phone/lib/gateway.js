import { gatewayOwner, resolveOwner } from './activation.js';
import { dispatchGatewayMethod } from 'openclaw/plugin-sdk/gateway-method-runtime';
import { NodeInvokeError } from './errors.js';
import { eligible, validId } from './enrollment.js';
import { scheduleAccepted } from './background.js';
import { ChangedConfirmation, newWakeRunId, PhoneError, requirePhone } from './control.js';
import { readJson, safeError, sendJson } from './transport.js';

const resumeInstruction = '请直接调用顶层工具 vivic_tablet，用 observe 观察新画面后继续执行。';

function isAdmin(client) {
  const scopes = client?.connect?.scopes;
  return Array.isArray(scopes) && scopes.includes('operator.admin');
}

function gatewaySender(client) {
  const internal = client?.internal;
  requirePhone(client?.connId && client.connect?.role === 'operator' && internal?.authenticatedOperator === true &&
    !client.invalidated && !client.connectionSignal?.aborted && !internal.syntheticClient && !internal.agentRuntimeIdentity &&
    !internal.agentToolCaller && !internal.operatorRunAuthority, '需要原对话的已认证用户连接');
  const profile = client.authenticatedUserProfile?.profileId;
  requirePhone(typeof profile === 'string' && profile.trim(), '无法核验所有者账户');
  const actor = internal.operatorRoleActor;
  // Stock shared-token connections can have neither a named role actor nor a paired operator device.
  const shared = profile === gatewayOwner;
  requirePhone(!actor || actor.kind === 'system' || !shared && actor.kind === 'operator' && actor.profileId === profile,
    '网关连接与已认证账户不匹配');
  return { requesterSenderId: profile, senderIsOwner: shared || isAdmin(client) };
}

export function registerGateway(api, getPhone, dispatch = dispatchGatewayMethod) {
  let lease, scheduler, serviceRpc;
  const watchers = new Map();
  function subscribe(req, enabled) {
    const { client, context, sessionAccessAuthority: authority } = req;
    watchers.get(client.connId)?.close();
    if (!enabled) return;
    requirePhone(client.connectionSignal && typeof context?.broadcastToConnIds === 'function', '此连接无法订阅进度');
    const conn = client.connId, auth = authority.retain(), connection = client.connectionSignal;
    const target = authority.target;
    const watch = {
      push(t, event, status) {
        if (t.sessionId !== target.sessionId || t.sessionKey !== target.sessionKey) return;
        auth.assertCurrent();
        requirePhone(!connection.aborted && !auth.signal.aborted);
        requirePhone(resolveOwner(t.ownerId, gatewaySender(client)), '当前账户无权访问原任务');
        context.broadcastToConnIds('vivic.phone.progress', { ...event, ...status,
          ...(t.finalFrame && { finalSnapshot: t.finalFrame }) }, new Set([conn]));
      },
      close() {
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
  function method(name, handler) {
    api.registerGatewayMethod('vivic.phone.' + name, async req => {
      const { client, params, respond, sessionAccessAuthority: auth } = req;
      try {
        const phone = getPhone();
        const check = () => {
          requirePhone(auth && req.hasCurrentClientAuthority?.() !== false, '需要原对话的已认证用户连接');
          const sender = gatewaySender(client);
          requirePhone(resolveOwner(phone?.activation.ownerId ?? phone?.task?.ownerId, sender), '当前账户无权访问本网关所有者的平板');
          if (name === 'confirmActivation') requirePhone(isAdmin(client), '首次启用虚拟平板需要管理员权限');
          auth.assertCurrent();
          return sender;
        };
        const sender = check();
        requirePhone(phone, '虚拟平板服务未连接');
        requirePhone(params && !Array.isArray(params) && typeof params === 'object');
        if (name === 'status' && !params.taskId) {
          if (typeof params.subscribe === 'boolean') subscribe(req, params.subscribe);
          return respond(true, phone.latestStatus(auth.target, sender));
        }
        requirePhone(typeof params.taskId === 'string', '请指定原任务');
        const t = phone.find(auth.target, params.taskId, false);
        requirePhone(resolveOwner(t.ownerId, sender), '当前账户无权访问原任务');
        if (name === 'status' && typeof params.subscribe === 'boolean') subscribe(req, params.subscribe);
        const result = await handler(phone, t, params, { auth, client, sender, conn: client.connId, connection: client.connectionSignal, check });
        check();
        respond(true, result);
      } catch (e) { respond(false, undefined, { code: 'INVALID_REQUEST', message: safeError(e) }); }
    }, { scope: 'operator.write', sessionAccess: { mode: 'write', requiredTool: 'vivic_phone_task' } });
  }
  const active = (phone, t, p) => {
    requirePhone(p.taskId === t.id && t === phone.task && t.phase === 'running', '任务入口已失效');
  };
  method('status', (phone, t) => phone.status(t));
  async function notify(phone, t, notice, message, rpc, guard, retain) {
    // Retrying a transport failure may repeat an acknowledgement, never the device action or the turn.
    for (let attempt = 0; attempt < 2; attempt++) {
      guard();
      if (notice.epoch !== phone.epoch) return;
      try {
        await wake(phone, t, notice, message, rpc, retain);
        if (t.notificationError) {
          delete t.notificationError;
          phone.event('progress');
        }
        return;
      } catch {
        guard();
        if (attempt === 1) {
          t.notificationError = '原对话通知未送达，请在任务面板查看结果';
          phone.event('notification_failed');
        }
      }
    }
  }
  method('confirmActivation', (phone, t, p, c) => {
    requirePhone(scheduler && serviceRpc, '虚拟平板后台服务未就绪');
    const begin = phone.acceptActivation(t, p.accepted, p.version, resolveOwner(undefined, c.sender));
    const startup = t.startup;
    if (!begin && (t.phase !== 'running' || startup.sent || startup.work)) return phone.status(t);
    const revoked = () => {
      if (t.startup === startup) phone.failActivation(t, '启用授权已撤销或服务已停止');
    };
    startup.work = scheduleAccepted(scheduler, t.life.signal, c.auth, serviceRpc, true, async (rpc, check, signal, retain) => {
      const guard = () => {
        check();
        requirePhone(phone.task === t && t.startup === startup, '启用请求已失效');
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
          ? '虚拟平板启动失败。请告诉用户原因：' + t.failureReason + '。可回到原任务面板重试。'
          : '虚拟平板已就绪。请查询原任务。' + resumeInstruction;
        await notify(phone, t, startup, message + ' 任务 ' + t.id, rpc, guard, retain);
      } finally { signal.removeEventListener('abort', revoked); }
    }).catch(revoked).finally(() => { delete startup.work; });
    return phone.status(t);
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
    if (t.phase === 'completed' && t.finalFrame) return t.finalFrame;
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
    return { ...phone.status(), token, privatePath: '/vivic-phone/private', ...(phone.busy && { controlPending: true }) };
  });

  async function wake(phone, t, notice, message, rpc, retain) {
    if (notice.sent) return;
    t.retiredRuns.add(notice.key);
    // chat.send uses idempotencyKey as clientRunId. Reserve our own fresh key
    // before dispatch: the turn can begin before the acknowledgement returns.
    const wakeGrant = phone.authorizeWake(t, notice, retain);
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
      requirePhone((t.owner === 'waiting_user') === intervention, '控制状态不匹配');
      phone.release(c.conn, p.interventionId, p.safeToResume);
      drop();
      t.resume = { conn: c.conn, id: p.interventionId, intervention, epoch: phone.epoch, key: newWakeRunId() };
    }
    const receipt = t.resume;
    if (!receipt.sent && !receipt.work) {
      const current = () => phone.task === t && t.resume === receipt && phone.epoch === receipt.epoch;
      receipt.work = scheduleAccepted(scheduler, t.life.signal, c.auth, serviceRpc, false, (rpc, check, _signal, retain) =>
        notify(phone, t, receipt, '用户已交还虚拟平板。请查询任务 ' + t.id + '。' + resumeInstruction, rpc, () => {
          check(); requirePhone(current(), '交还入口已失效');
        }, retain)).catch(() => {
          if (current()) {
            t.notificationError = '交还已生效，原对话通知未送达，可重试交还请求';
            phone.event('notification_failed');
          }
        }).finally(() => { delete receipt.work; });
    }
    return phone.status(t);
  }
  method('release', (phone, t, p, c) => resume(phone, t, p, c, false));
  method('completeIntervention', (phone, t, p, c) => resume(phone, t, p, c, true));
  method('confirm', (phone, t, p, c) => {
    active(phone, t, p);
    let receipt = t.approved;
    const repeat = receipt && receipt.id === p.confirmationId && receipt.epoch === phone.epoch;
    if (repeat && (receipt.sent || receipt.pendingWork)) return { ok: receipt.status !== 'failed', status: receipt.status };
    if (!repeat) {
      requirePhone(phone.approval?.card && phone.approval.id === p.confirmationId, '确认卡已失效');
      requirePhone(!phone.busy && scheduler && serviceRpc, '虚拟平板忙，请稍后确认');
      receipt = t.approved = { id: p.confirmationId, epoch: phone.epoch, key: newWakeRunId(), status: 'pending' };
      phone.confirmReservation = receipt;
      t.current = '正在执行已确认的操作';
      phone.event('progress');
    }
    const current = () => phone.task === t && t.phase === 'running' && t.approved === receipt && phone.epoch === receipt.epoch;
    const failed = error => {
      if (!current() || receipt.status !== 'pending') return;
      phone.approval = undefined;
      if (phone.confirmReservation === receipt) phone.confirmReservation = undefined;
      receipt.status = 'failed';
      receipt.failureReason = error instanceof ChangedConfirmation ? error.message :
        (error instanceof NodeInvokeError ? error.message + '。' : '') + '节点未证实操作成功，旧卡已失效，请重新观察，勿自动重放';
      t.current = receipt.failureReason;
      phone.event('confirmation_failed');
    };
    receipt.pendingWork = scheduleAccepted(scheduler, t.life.signal, c.auth, serviceRpc, false, async (rpc, check, _signal, retain) => {
      const guard = () => { check(); requirePhone(current(), '确认卡已失效'); };
      guard();
      if (!repeat) {
        try {
          await phone.approve(receipt.id, guard, rpc);
          receipt.status = 'approved';
          phone.event('approved');
        } catch (error) { guard(); failed(error); }
        finally { if (phone.confirmReservation === receipt) phone.confirmReservation = undefined; }
      }
      const message = receipt.status === 'approved' ? '用户确认的动作已派发，请重新观察核实。' : receipt.failureReason;
      await notify(phone, t, receipt, message + ' 任务 ' + t.id, rpc, guard, retain);
    }).catch(failed).finally(() => { delete receipt.pendingWork; });
    return { ok: receipt.status !== 'failed', status: receipt.status };
  });
  function terminate(phone, t, p, c, cancel) {
    requirePhone(p.taskId === t.id);
    const phase = cancel ? 'cancelled' : 'stopped';
    if (t.phase !== phase) {
      requirePhone(t === phone.task && phone.hasOpenTask, '任务入口已失效');
      if (cancel) {
        const result = phone.cancelTask(c.conn, p.challenge);
        if (result.confirmationRequired) return result;
      } else phone.end(phase);
      t.abortRequested = true;
      drop();
    }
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
        delete t.notificationError;
      }).catch(() => {
        t.notificationError = '平板已停止，原对话中断通知未送达，可重试原请求';
        if (phone.task === t) phone.event('notification_failed');
      }).finally(() => { delete t.abortWork; });
    }
    return phone.status(t);
  }
  method('stop', (phone, t, p, c) => terminate(phone, t, p, c, false));
  method('cancel', (phone, t, p, c) => terminate(phone, t, p, c, true));

  api.registerHttpRoute({ path: '/vivic-phone/private', match: 'exact', auth: 'plugin',
    async handler(req, res) {
      try {
        const loopback = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket?.remoteAddress);
        requirePhone(req.socket?.encrypted || loopback, '独占画面需要加密连接');
        if (req.headers.origin) {
          const origin = new URL(req.headers.origin);
          requirePhone(origin.protocol === 'https:' || loopback && ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname), '独占画面需要安全来源');
        }
        const l = lease;
        const phone = getPhone();
        // The bearer comes only from the authenticated, session-bound takeover response.
        const check = () => {
          requirePhone(!res.destroyed && l && l === lease && !l.connection?.aborted &&
            !l.auth.signal.aborted && req.headers.authorization === 'Bearer ' + l.token, '独占入口已失效');
          l.auth.assertCurrent();
          phone.checkController(l.token);
          requirePhone(resolveOwner(phone.task.ownerId, gatewaySender(l.client)), '当前账户无权访问原任务');
        };
        check();
        requirePhone(req.method === 'POST' && req.headers['content-type']?.split(';')[0] === 'application/json');
        const p = await readJson(req);
        check();
        const result = p.action === 'frame' ? await phone.privateFrame(l.token, check) : await phone.privateInput(l.token, p, check);
        check();
        sendJson(res, 200, result);
      } catch (e) { if (!res.destroyed) sendJson(res, 409, { error: safeError(e) }); }
      return true;
    } });
  return {
    start(s, rpc) { scheduler = s; serviceRpc = rpc; },
    releaseViewer: () => drop(),
    progress(phone, event) {
      const t = phone.task, status = phone.status(t);
      for (const watch of watchers.values()) {
        try { watch.push(t, event, status); } catch { watch.close(); }
      }
    },
    close() {
      scheduler = serviceRpc = undefined;
      drop();
      for (const watch of watchers.values()) watch.close();
    },
  };
}
