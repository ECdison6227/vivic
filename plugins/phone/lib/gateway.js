import { randomUUID } from 'node:crypto';
import { dispatchGatewayMethod } from 'openclaw/plugin-sdk/gateway-method-runtime';
import { eligible, validId } from './enrollment.js';
import { requirePhone } from './control.js';
import { readJson, safeError, sendJson } from './transport.js';

export function registerGateway(api, getPhone, dispatch = dispatchGatewayMethod) {
  let lease;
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
        const check = () => {
          requirePhone(auth && client?.connId && client.connect?.role === 'operator' && client.internal?.authenticatedOperator &&
            !client.internal.syntheticClient && !client.internal.agentToolCaller && !client.internal.operatorRunAuthority &&
            (client.internal.operatorDeviceTokenIdentity || client.internal.operatorRoleActor?.kind === 'system') &&
            !client.connectionSignal?.aborted && req.hasCurrentClientAuthority?.() !== false, '需要原对话的已认证用户连接');
          auth.assertCurrent();
        };
        check();
        const phone = getPhone();
        requirePhone(phone, '虚拟平板服务未连接');
        requirePhone(params && !Array.isArray(params) && typeof params === 'object');
        if (name === 'status' && typeof params.subscribe === 'boolean') subscribe(req, params.subscribe);
        if (name === 'status' && !params.taskId) {
          return respond(true, phone.latestStatus(auth.target));
        }
        requirePhone(typeof params.taskId === 'string', '请指定原任务');
        const t = phone.find(auth.target, params.taskId, false);
        const result = await handler(phone, t, params, { auth, conn: client.connId, connection: client.connectionSignal, check });
        check();
        respond(true, result);
      } catch (e) { respond(false, undefined, { code: 'INVALID_REQUEST', message: safeError(e) }); }
    }, { scope: 'operator.write', sessionAccess: { mode: 'write', requiredTool: 'vivic_phone_task' } });
  }
  const active = (phone, t, p) => {
    requirePhone(p.taskId === t.id && t === phone.task && t.phase === 'running', '任务入口已失效');
  };
  method('status', (phone, t) => phone.status(t));
  method('confirmActivation', async (phone, t, p, c) => {
    const notice = await phone.confirmActivation(t, p.accepted, p.version, dispatch, c.check);
    await wake(t, notice, '用户已阅读第三方账号风险提醒并启用虚拟平板。请查询原任务 ' + t.id + ' 的状态，设备就绪后获取新截图继续。');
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
  method('takeover', async (phone, t, p, c) => {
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
    const l = lease = { conn: c.conn, connection: c.connection, auth, token };
    l.drop = () => drop(l);
    auth.signal.addEventListener('abort', l.drop, { once: true });
    c.connection?.addEventListener('abort', l.drop, { once: true });
    try {
      await phone.busy?.catch(() => {});
      auth.assertCurrent();
      c.check();
      phone.checkController(token);
    } catch (e) { drop(l); throw e; }
    return { ...phone.status(), token, privatePath: '/vivic-phone/private' };
  });

  async function wake(t, notice, message) {
    if (notice.sent) return;
    if (notice.pending) return notice.pending;
    t.retiredRuns.add(notice.key);
    notice.pending = (async () => {
      const response = await dispatch('chat.send', { sessionKey: t.sessionKey, idempotencyKey: notice.key, message });
      requirePhone(response.ok, '操作已生效，通知原对话失败，可重试原请求');
      notice.sent = true;
      if (typeof response.payload?.runId === 'string') {
        t.runId = response.payload.runId;
        t.retiredRuns.add(t.runId);
      }
    })();
    try { await notice.pending; } finally { delete notice.pending; }
  }
  async function resume(phone, t, p, c, intervention) {
    active(phone, t, p);
    if (!(t.resume?.conn === c.conn && t.resume.id === p.interventionId && t.resume.intervention === intervention &&
        t.resume.epoch === phone.epoch)) {
      requirePhone((t.owner === 'waiting_user') === intervention, '控制状态不匹配');
      phone.release(c.conn, p.interventionId, p.safeToResume);
      drop();
      t.resume = { conn: c.conn, id: p.interventionId, intervention, epoch: phone.epoch, key: randomUUID() };
    }
    await wake(t, t.resume, '用户已交还虚拟平板。请查询虚拟平板任务 ' + t.id + '，重新调用 mobile_ui.observe 获取平板状态，再继续。');
    return phone.status(t);
  }
  method('release', (phone, t, p, c) => resume(phone, t, p, c, false));
  method('completeIntervention', (phone, t, p, c) => resume(phone, t, p, c, true));
  method('confirm', async (phone, t, p, c) => {
    active(phone, t, p);
    if (!t.approved || t.approved.id !== p.confirmationId || t.approved.epoch !== phone.epoch) {
      await phone.approve(p.confirmationId, c.check, dispatch);
      t.approved = { id: p.confirmationId, epoch: phone.epoch, key: randomUUID() };
    }
    await wake(t, t.approved, '用户已确认，虚拟平板已执行核对的动作。请查询任务 ' + t.id + '，用 mobile_ui.observe 核实结果。');
    return { ok: true };
  });
  async function terminate(phone, t, p, c, cancel) {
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
    if (t.abortRequested) {
      for (const runId of t.retiredRuns) {
        const response = await dispatch('chat.abort', { sessionKey: t.sessionKey, runId });
        requirePhone(response.ok, '虚拟平板已停止，原对话的中断通知失败，可重试');
      }
      t.abortRequested = false;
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
    releaseViewer: () => drop(),
    progress(phone, event) {
      const t = phone.task, status = phone.status(t);
      for (const watch of watchers.values()) {
        try { watch.push(t, event, status); } catch { watch.close(); }
      }
    },
    close() {
      drop();
      for (const watch of watchers.values()) watch.close();
    },
  };
}
