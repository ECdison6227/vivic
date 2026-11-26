import { randomUUID } from 'node:crypto';
import { approvalKind, inspectSnapshot, isHome, transactionEvidence } from './screen.js';
import { NodePermits } from './node-policy.js';
import { activationNotice, activationVersion, gatewayOwnerKey, resolveOwner } from './activation.js';

import { PhoneError } from './errors.js';
import { waitForMobileCommands } from './enrollment.js';
export { PhoneError };
export class ChangedConfirmation extends PhoneError {
  constructor() { super('页面已变化，旧卡失效，请重新观察并确认'); }
}
export function requirePhone(value, message = '参数无效') { if (!value) throw new PhoneError(message); }
export function line(s, max = 160) {
  requirePhone(typeof s === 'string' && s.trim() && s.length <= max && !/[\x00-\x1f`|]/.test(s));
  return s.trim();
}
const reasons = ['login', 'password', 'verification_code', 'captcha'];
const wakePrefix = 'vivic-phone-wake-';
export function newWakeRunId() { return wakePrefix + randomUUID(); }
const outcomes = new Set(['completed','accepted_but_unverified','target_stale','target_not_found','action_not_supported',
  'action_rejected','gesture_cancelled','package_changed','service_disabled','secure_content','timed_out_outcome_unknown']);
const keyNames = { back: 'back', home: 'home', enter: 'enter', return: 'enter', recent: 'recent', recents: 'recent', app_switch: 'recent' };

// Cards dispatch the same node command as the core tool, so validate before retaining an act.
function mobileAction(p, snapshot) {
  const a = p.mobileAction;
  const schema = {
    activate: ['ref'], set_text: ['ref', 'text'], scroll: ['ref', 'direction'], tap: ['x', 'y'],
    swipe: ['x1', 'y1', 'x2', 'y2', 'durationMs'], global_action: ['name'], wait: ['ms'],
  };
  requirePhone(a && Object.hasOwn(schema, a.type), '不支持的动作');
  const fields = schema[a.type];
  requirePhone(Object.keys(a).length === fields.length + 1 && fields.every(k => Object.hasOwn(a, k)), '动作参数无效');
  requirePhone(a.type === 'wait' || p.confirmed === true, '改动操作须带 confirmed=true');
  if ('ref' in a) requirePhone(snapshot.nodes.some(n => n.ref === a.ref && n.flags.enabled), '元素已失效');
  if ('text' in a) requirePhone(typeof a.text === 'string' && a.text.length <= 2048, '输入文字无效');
  if ('name' in a) requirePhone(['back', 'home', 'recents', 'notifications'].includes(a.name));
  if ('direction' in a) requirePhone(['forward', 'backward'].includes(a.direction));
  for (const k of fields.filter(k => /^(x|y|durationMs|ms)/.test(k))) requirePhone(Number.isSafeInteger(a[k]) && a[k] >= 0);
  if ('durationMs' in a) requirePhone(a.durationMs >= 1 && a.durationMs <= 60000);
  if ('ms' in a) requirePhone(a.ms <= 100000);
  return a;
}
function point(frame, x, y) {
  requirePhone(Number.isInteger(x) && Number.isInteger(y) && x >= 0 && y >= 0 && x < frame.width && y < frame.height, '坐标超出当前截图');
  return { x: Math.floor(x * frame.nativeWidth / frame.width), y: Math.floor(y * frame.nativeHeight / frame.height) };
}
function privateStep(p, frame) {
  switch (p.action) {
    case 'left_click':
    case 'left_click_drag': {
      requirePhone(frame && p.displayFrameId === frame.displayFrameId &&
        !p.elementRef, '截图已失效，请重新截图');
      const target = point(frame, p.x, p.y);
      if (p.action === 'left_click') return { kind: 'tap', ...target };
      const duration = p.durationMs ?? 350;
      requirePhone(Number.isInteger(duration) && duration >= 50 && duration <= 1200);
      return { kind: 'swipe', ...point(frame, p.fromX, p.fromY), toX: target.x, toY: target.y, duration };
    }
    case 'key': {
      const key = keyNames[String(p.keys).toLowerCase()];
      requirePhone(typeof key === 'string', '仅支持返回、主页、回车、多任务');
      return { kind: 'key', key };
    }
    default: throw new PhoneError('设备不支持该动作');
  }
}

export class Phone {
  constructor(device, emit, activation, idleMinutes = 15) {
    this.device = device;
    this.activation = activation;
    this.emit = emit;
    this.idleMs = idleMinutes * 60000;
    this.history = new Map();
    this.permits = new NodePermits();
  }
  get hasOpenTask() {
    return ['running', 'starting', 'awaiting_activation'].includes(this.task?.phase);
  }
  get busy() {
    return this.mobileFlight?.done.promise ?? this.deviceWork;
  }
  touch() {
    clearTimeout(this.timer);
    if (this.closed) return;
    this.timer = setTimeout(() => {
      if (this.busy || this.task?.phase === 'starting' || this.device.state === 'starting') return this.touch();
      if (this.task?.phase === 'running') this.end('stopped');
      else void this.device.stop();
    }, this.idleMs).unref();
  }
  event(kind) {
    const t = this.task;
    t.revision++;
    this.emit({ taskId: t.id, revision: t.revision, kind });
  }
  resetAccess() {
    this.epoch = randomUUID();
    this.revokeWake();
    this.observation = undefined;
    this.frame = undefined;
    this.approval = undefined;
    this.confirmReservation = undefined;
    this.cancel = undefined;
    this.controller = undefined;
  }
  begin(ctx, p, ownerId) {
    requirePhone(ctx.sessionKey && ctx.sessionId && ctx.runId, '缺少原对话身份');
    requirePhone(!this.hasOpenTask, '虚拟平板已有任务');
    requirePhone(![...this.history.values()].some(t => t.retiredRuns?.has(ctx.runId)), '已结束的运行不能重开虚拟平板');
    requirePhone(Array.isArray(p.plan) && p.plan.length >= 1 && p.plan.length <= 24);
    const intent = line(p.intent), plan = p.plan.map(x => line(x));
    this.resetAccess();
    for (const previous of this.history.values()) delete previous.finalFrame;
    clearTimeout(this.timer);
    const enabled = this.activation.confirmed;
    this.task = { id: randomUUID(), ownerId, life: new AbortController(), sessionKey: ctx.sessionKey, sessionId: ctx.sessionId, runId: ctx.runId, originRunId: ctx.runId,
      retiredRuns: new Set([ctx.runId]), intent, plan, completed: 0, current: enabled ? '正在准备虚拟平板' : '等待用户确认首次启用',
      phase: enabled ? 'starting' : 'awaiting_activation', owner: enabled ? 'agent' : 'waiting_user', revision: 0 };
    this.history.set(this.task.id, this.task);
    if (this.history.size > 16) this.history.delete(this.history.keys().next().value);
    if (enabled) this.touch();
    this.event(enabled ? 'started' : 'activation_required');
    return this.status();
  }
  find(ctx, id = this.task?.id, active = true) {
    const t = this.history.get(id);
    requirePhone(t && t.sessionKey === ctx.sessionKey && (!ctx.sessionId || t.sessionId === ctx.sessionId),
      '本对话还没有平板任务：先调用 vivic_phone_task，action=begin，写明 intent 和 plan');
    requirePhone(!active || t === this.task && t.phase === 'running',
      t.phase === 'starting' ? '虚拟平板正在启动和配对，请等待原对话的就绪通知' :
      t.phase === 'awaiting_activation' ? '平板等待用户首次启用确认：把 activation.notice 告诉用户并结束本轮，等用户确认'
        : '这个平板任务已结束：如需继续，重新调用 vivic_phone_task begin');
    return t;
  }
  directOwner(ctx) {
    // Even after restart, a delegated run cannot promote inherited sender fields to owner authority.
    // This prefix only denies direct access. isWake checks the entire random key and retained grant.
    if (ctx.runId?.startsWith(wakePrefix)) return;
    return resolveOwner(this.activation.ownerId, ctx);
  }
  isWake(ctx) {
    const t = this.task, wake = this.wake;
    if (!wake || !this.hasOpenTask || ctx.sessionKey !== t.sessionKey || ctx.sessionId !== t.sessionId ||
        ctx.runId !== wake.notice.key) return false;
    try { wake.grant.check(); return true; }
    catch { this.revokeWake(); return false; }
  }
  authorizeWake(t, notice, retain) {
    requirePhone(t === this.task && this.hasOpenTask && this.epoch === notice.epoch, '任务的唤醒授权已失效');
    this.revokeWake();
    const grant = retain();
    const wake = this.wake = { notice, grant, revoked: () => this.revokeWake(wake) };
    grant.signal.addEventListener('abort', wake.revoked, { once: true });
    return wake;
  }
  revokeWake(wake = this.wake) {
    if (!wake || this.wake !== wake) return;
    this.wake = undefined;
    wake.grant.signal.removeEventListener('abort', wake.revoked);
    wake.grant.release();
  }
  latestStatus(ctx, sender = ctx) {
    const t = [...this.history.values()].reverse().find(t => t.sessionKey === ctx.sessionKey && t.sessionId === ctx.sessionId && resolveOwner(t.ownerId, sender));
    return this.status(t ?? null);
  }
  status(t = this.task) {
    const status = this.activation.confirmed ? 'confirmed' : t?.phase === 'starting' ? 'starting' : 'required';
    const activation = { status, version: activationVersion, ...(status === 'required' && { notice: activationNotice }) };
    if (!t) return { phase: 'idle', activation };
    const { id: taskId, originRunId, intent, plan, completed, current, phase, owner, revision, intervention, summary, finalFrame } = t;
    return { taskId, originRunId, intent, plan, completed, current, phase, owner, revision, activation,
      ...(phase === 'running' && { nodeId: this.device.nodeId }),
      ...(t === this.task && this.device.state && { device: phase === 'starting' ? 'starting' : this.device.state }),
      ...(t.failureReason && { failureReason: t.failureReason }),
      ...(t.notificationError && { notificationError: t.notificationError }), ...(t.app && { app: t.app }),
      ...(t.approved && t.approved.epoch === this.epoch && { confirmationOutcome: { id: t.approved.id, status: t.approved.status } }),
      ...(intervention && { intervention }), ...(t.otherNode && { explicitlyAllowedNode: t.otherNode }),
      ...(t === this.task && this.approval && { confirmationRequired: this.approval.kind }), ...(summary && { summary }), ...(finalFrame && { finalFrame: true }),
      ...(t === this.task && this.approval?.card && { confirmation: { id: this.approval.id, card: this.approval.card } }) };
  }
  async startTask(t, guard = () => {}) {
    try {
      requirePhone(this.activation.confirmed && t === this.task && t.phase === 'starting', '请先确认启用虚拟平板');
      const current = () => { guard(); t.life.signal.throwIfAborted(); requirePhone(t === this.task && t.phase === 'starting', '任务入口已失效'); };
      await this.busy?.catch(() => {});
      current();
      await this.device.start();
      current();
      const rpc = (method, params, signal = t.life.signal) => this.rpc(method, params, signal);
      await waitForMobileCommands(this.device, rpc, current, { signal: t.life.signal });
      current();
      await this.device.resetDesktop(current, () => this.nodeValue(rpc, this.device.nodeId, 'mobile.ui.observe', {}, current));
      current();
      t.phase = 'running';
      this.touch();
      if (t.owner === 'agent') {
        t.current = '虚拟平板已就绪';
        this.event('ready');
      }
      return this.status(t);
    } catch (error) {
      if (t === this.task && t.phase === 'starting') {
        if (error instanceof PhoneError) t.failureReason = error.message;
        this.end('stopped');
      }
      throw error;
    }
  }
  acceptActivation(t, accepted, version, confirmer) {
    requirePhone(accepted === true && version === activationVersion, '请阅读当前风险提醒并明确确认启用');
    requirePhone(t === this.task && (t.phase === 'awaiting_activation' || t.phase === 'starting' && t.startup ||
      t.phase === 'running' && t.startup), '首次启用入口已失效');
    if (t.phase !== 'awaiting_activation') return false;
    const firstOwner = t.ownerId === gatewayOwnerKey ? confirmer : t.ownerId;
    this.activation.bind(this.activation.ownerId ?? firstOwner);
    t.ownerId = this.activation.ownerId;
    t.phase = 'starting';
    t.current = '正在启动虚拟平板并配对';
    delete t.failureReason;
    delete t.notificationError;
    this.revokeWake();
    t.startup = { key: newWakeRunId(), epoch: this.epoch };
    this.event('started');
    return true;
  }
  async activate(t, rpc, guard) {
    guard();
    await this.device.start();
    guard();
    await this.device.enrollment.enroll(this.device, (method, params, signal) => method === 'node.invoke' ?
      this.permits.dispatch(rpc, params, guard) : rpc(method, params, signal), guard, t.life.signal);
    guard();
    await this.device.resetDesktop(guard, () => this.nodeValue(rpc, this.device.nodeId, 'mobile.ui.observe', {}, guard));
    guard();
    try { this.activation.confirm(); }
    catch { throw new PhoneError('设备已配对，但无法保存本机启用记录，请检查状态目录权限和剩余空间'); }
    this.device.enrolled = true;
    t.phase = 'running';
    t.owner = 'agent';
    t.current = '虚拟平板已就绪';
    this.touch();
    this.event('ready');
  }
  failActivation(t, reason) {
    if (t !== this.task || t.phase !== 'starting') return;
    void this.device.stop();
    t.phase = 'awaiting_activation';
    t.failureReason = reason;
    t.current = '启动失败：' + reason;
    this.event('startup_failed');
  }
  lockAgent() { requirePhone(this.task?.phase === 'running' && this.task.owner === 'agent', '虚拟平板已暂停助手访问'); }
  protect(app, reason, node = this.observation?.node || this.device.nodeId) {
    delete this.task.otherNode;
    const intervention = { id: randomUUID(), app: line(app), reason, nodeId: node };
    const t = this.task;
    this.resetAccess();
    t.owner = 'waiting_user';
    t.intervention = intervention;
    t.current = '需要采取行动';
    this.touch();
    this.event('action_required');
  }
  exclusive(work, externalGuard = () => {}) {
    requirePhone(!this.busy, '虚拟平板正在完成上一步');
    const epoch = this.epoch;
    const guard = () => {
      externalGuard();
      requirePhone(this.epoch === epoch && this.task?.phase === 'running', '操作已中断');
    };
    guard();
    this.touch();
    const promise = Promise.resolve().then(async () => {
      guard();
      requirePhone(this.device.state === 'ready', '设备尚未就绪，请等待就绪事件或重新开始任务');
      const value = await work(guard);
      guard();
      return value;
    }).finally(() => {
      this.deviceWork = undefined;
      if (this.task?.phase === 'running') this.touch();
    });
    this.deviceWork = promise;
    return promise;
  }
  async nodeValue(rpc, nodeId, command, params, guard, timeoutMs = 10000) {
    const r = await this.permits.dispatch(rpc, { nodeId, command, params, timeoutMs }, guard);
    guard();
    const envelope = r.payload;
    try { return envelope.payload ?? JSON.parse(envelope.payloadJSON); }
    catch { throw new PhoneError('节点未返回可核验的结果'); }
  }
  async operate(ctx, p, check) {
    const t = this.task;
    const epoch = this.epoch;
    const guard = () => {
      check();
      requirePhone(t && t === this.task && t.phase === 'running' && this.epoch === epoch && t.owner === 'agent', '任务或控制权已改变');
      requirePhone(this.directOwner(ctx) || this.isWake(ctx), '唤醒授权已失效');
    };
    const identity = { ...ctx, attempt: randomUUID() };
    const { node } = await this.beforeMobile(identity, p, check);
    const flight = this.flightFor(identity);
    const current = () => { guard(); requirePhone(flight && this.mobileFlight === flight && !flight.cancelled, '平板操作已中断'); };
    const rpc = (method, params) => this.rpc(method, params, t.life.signal);
    try {
      current();
      let outcome;
      if (p.action === 'act') {
        outcome = await this.nodeValue(rpc, node, 'mobile.ui.act', { snapshotId: p.snapshotId, action: p.mobileAction }, current,
          10000 + (p.mobileAction.durationMs ?? p.mobileAction.ms ?? 0));
        requirePhone(outcomes.has(outcome?.code), '节点结果未知，请重新观察并核实');
        if (outcome.code === 'secure_content') {
          this.protect('当前应用', 'review', node);
          throw new PhoneError('需要用户在独占画面完成验证');
        }
      }
      const snapshot = await this.nodeValue(rpc, node, 'mobile.ui.observe', {}, current);
      return await this.mobileResult(identity, outcome ? { outcome, snapshot,
        requiresReobserve: ['target_stale','target_not_found','package_changed'].includes(outcome.code) } : snapshot, current);
    } finally { if (flight) this.clearFlight(flight); }
  }
  async beforeMobile(ctx, p, check) {
    requirePhone(ctx.sessionKey && ctx.sessionId, '缺少原会话身份');
    requirePhone(typeof ctx.runId === 'string' && typeof ctx.toolCallId === 'string' && ctx.toolCallId.trim(), '缺少运行或工具调用标识');
    requirePhone(!['gatewayUrl','gatewayToken','gatewayPassword'].some(k => k in p), '只允许本机网关');
    const owner = this.directOwner(ctx);
    requirePhone(owner || this.isWake(ctx), '只允许所有者或本任务已授权的唤醒轮次使用 vivic_tablet');
    const t = this.find(ctx);
    this.lockAgent();
    // A polling client can be refreshing the current frame at every model call.
    // Let that read finish, then recheck the original task and control generation.
    if (this.panelRead) {
      const epoch = this.epoch;
      await this.panelRead.catch(() => {});
      check();
      requirePhone(this.task === t && this.epoch === epoch, '控制权已改变，请重新观察');
      this.lockAgent();
      requirePhone(owner || this.isWake(ctx), '唤醒轮次已失效');
    }
    requirePhone(this.device.state === 'ready', '请等虚拟平板就绪后再观察');
    requirePhone(ctx.sessionId === t.sessionId && t.retiredRuns.has(ctx.runId) && ctx.toolCallId, '请在原任务中先查询状态');
    const node = p.node ?? this.device.nodeId;
    requirePhone(node && (node === this.device.nodeId || node === t.otherNode), '只能操作专用平板。其他节点须由用户在原任务中明确指定');
    requirePhone(!this.busy, '请等待上一次平板操作结束');
    requirePhone(!this.approval && !this.confirmReservation, '请先在原对话完成确认卡');
    if (p.action === 'act') {
      requirePhone(!t.needsFreshFrame, '交还后请先用 vivic_tablet.observe 获取专用平板的新截图');
      const o = this.observation;
      requirePhone(o && o.node === node && o.runId === ctx.runId && o.snapshot.snapshotId === p.snapshotId, '快照失效，请重新 observe');
      const action = mobileAction(p, o.snapshot);
      if (action.type === 'global_action' && action.name === 'notifications') {
        this.protect(o.snapshot.package, 'verification_code');
        throw new PhoneError('通知可能含验证码，需要用户介入');
      }
      const kind = approvalKind(action, o.snapshot);
      if (kind) {
        const evidence = transactionEvidence(kind, action, o.snapshot);
        if (!evidence) {
          this.protect(o.snapshot.package, 'review', node);
          throw new PhoneError('页面无法核验该操作，请用户在独占画面自行操作');
        }
        this.approval = { id: randomUUID(), action, kind, node, evidence };
        this.task.current = '等待核对平板操作';
        this.event('progress');
        throw new PhoneError('需要 ' + kind + ' 确认卡。调用 vivic_phone_task.confirm，然后等待用户');
      }
    } else requirePhone(p.action === 'observe', '只支持 observe 和 act');
    this.observation = undefined;
    this.frame = undefined;
    const done = Promise.withResolvers();
    const flight = { node, sessionKey: ctx.sessionKey, sessionId: ctx.sessionId, runId: ctx.runId,
      id: ctx.toolCallId, attempt: ctx.attempt, delegated: !owner, epoch: this.epoch, done };
    this.mobileFlight = flight;
    // A lost observation is safe to discard. If an action has no terminal signal
    // its physical outcome is unknown; retire the task before granting access again.
    flight.timer = setTimeout(() => {
      if (p.action === 'act' && this.mobileFlight === flight && this.task === t && t.phase === 'running') this.end('stopped');
      this.clearFlight(flight);
    }, 125000).unref();
    try {
      if (p.action === 'observe' && node === this.device.nodeId)
        flight.before = await this.device.frameSignature(check);
      check();
      requirePhone(this.mobileFlight === flight && flight.epoch === this.epoch, '操作已中断');
      requirePhone(!flight.delegated || this.isWake(ctx), '本任务的唤醒授权已失效');
      this.touch();
      return { node };
    } catch (e) { this.clearFlight(flight); throw e; }
  }
  clearFlight(f) {
    if (this.mobileFlight !== f) return;
    clearTimeout(f.timer);
    this.mobileFlight = undefined;
    f.done.resolve();
  }
  flightFor(ctx) {
    const f = this.mobileFlight;
    if (f && f.sessionKey === ctx.sessionKey && f.sessionId === ctx.sessionId && f.runId === ctx.runId &&
        f.id === ctx.toolCallId && (!ctx.attempt || ctx.attempt === f.attempt)) return f;
  }
  endRun(ctx) {
    if (this.isWake(ctx)) {
      this.wake.notice.sent = true; // The host already ran it even if the transport lost its ack.
      this.revokeWake();
    }
    const f = this.mobileFlight;
    if (f && f.runId === ctx.runId && f.sessionId === ctx.sessionId && f.sessionKey === ctx.sessionKey) f.cancelled = true;
    return {};
  }
  async mobileResult(ctx, value, check) {
    const f = this.flightFor(ctx);
    requirePhone(f,
      this.approval ? '请查询 status 中的 confirmationRequired，然后生成确认卡，等待用户' :
        this.task?.owner === 'waiting_user' ? '请等待用户完成介入' : '过期的工具结果已丢弃');
    const guard = () => {
      check();
      this.find(ctx);
      this.lockAgent();
      requirePhone(!f.delegated || this.isWake(ctx), '本任务的唤醒授权已失效');
      requirePhone(this.mobileFlight === f && f.epoch === this.epoch, '控制权已改变，结果已丢弃');
    };
    try {
      guard();
      requirePhone(!value?.outcome || outcomes.has(value.outcome.code), '节点结果未知，请重新观察并核实');
      if (value?.outcome?.code === 'secure_content') {
        this.protect('当前应用', 'review', f.node); throw new PhoneError('需要用户介入');
      }
      const { snapshot, sensitive, app } = await this.inspectScreen(value?.snapshot ?? value, f.node, guard);
      guard();
      if (sensitive) { this.protect(app, sensitive, f.node); throw new PhoneError('需要用户在独占画面完成验证'); }
      if (f.before) {
        const frame = await this.device.privateScreenshot(guard);
        guard();
        if (frame.signature === f.before) {
          this.frame = { ...frame, app, displayFrameId: randomUUID() };
          delete this.task.needsFreshFrame;
        }
      }
      this.task.app = app;
      if (!value?.requiresReobserve) this.observation = { node: f.node, runId: f.runId, snapshot };
      this.task.current = value?.outcome ? '已执行一步，请核实结果' : '查看平板界面';
      this.event('progress');
      // Only reconstruct known result fields. Never forward raw errors or duplicate unfiltered text blocks.
      const details = value?.outcome ? { outcome: { code: value.outcome.code }, snapshot,
        requiresReobserve: value.requiresReobserve === true } : snapshot;
      const content = [{ type: 'text', text: JSON.stringify(details) }];
      if (this.frame) content.push({ type: 'image', mimeType: 'image/jpeg', data: this.frame.base64 });
      return { content, details };
    } finally { this.clearFlight(f); }
  }
  selectOther(id) {
    this.lockAgent();
    requirePhone(!this.busy, '平板正在操作');
    this.resetAccess();
    this.task.otherNode = id;
    this.event('control');
    return this.status();
  }
  async inspectScreen(raw, node, guard) {
    const page = inspectSnapshot(raw);
    if (page.sensitive) return page;
    // Only the dedicated device exposes its package resolver and visible windows.
    const privateSource = node === this.device.nodeId ? await this.device.privateScreenSource(page.app, guard) :
      page.app !== 'com.android.settings' && !isHome(page.app);
    guard();
    if (privateSource) return { sensitive: 'verification_code', app: page.app };
    if (page.withholdWidgetText) throw new PhoneError('桌面文字含疑似短码或无法完整核验，已隐藏本次画面和文字。可刷新或在任务面板接管查看');
    return page;
  }
  async checkFrameSource(frame, guard) {
    const sensitive = await this.device.privateScreenSource(frame.app, guard);
    guard();
    if (sensitive) {
      this.protect(frame.app, 'verification_code', this.device.nodeId);
      throw new PhoneError('需要用户在独占画面查看');
    }
  }
  async currentFrame(check) {
    const saved = this.frame;
    requirePhone(saved, '请先用 vivic_tablet.observe 获取已核验的平板画面');
    await this.checkFrameSource(saved, check);
    const now = await this.device.privateScreenshot(check);
    check();
    requirePhone(this.frame === saved && saved.signature === now.signature, '画面已变化，请重新 observe');
    return saved;
  }
  taskAction(ctx, p, guard = () => {}) {
    guard();
    const owner = this.directOwner(ctx);
    if (!owner) {
      requirePhone(this.isWake(ctx) && p.action !== 'begin' && (!p.taskId || p.taskId === this.task.id),
        '只允许所有者发起任务；唤醒轮次只能继续原任务');
    }
    if (p.action === 'begin') {
      const state = this.begin(ctx, p, owner);
      return state.phase === 'awaiting_activation' ? state : this.startTask(this.task, guard);
    }
    if (p.action === 'status' && !p.taskId) {
      const latest = owner ? this.latestStatus(ctx) : this.status(this.task);
      if (latest.phase === 'running' && latest.owner === 'agent' && ctx.runId) this.task.retiredRuns.add(ctx.runId);
      return latest;
    }
    requirePhone(p.taskId, '请指定原任务');
    const t = this.find(ctx, p.taskId, p.action !== 'status');
    requirePhone(!owner || resolveOwner(t.ownerId, ctx), '当前账户无权访问原任务');
    if (p.action === 'status') {
      if (t.phase === 'running' && t.owner === 'agent' && ctx.runId) t.retiredRuns.add(ctx.runId);
      return this.status(t);
    }
    this.lockAgent();
    requirePhone(ctx.runId, '缺少原对话运行');
    t.runId = ctx.runId;
    t.retiredRuns.add(ctx.runId);
    this.touch();
    switch (p.action) {
      case 'progress':
        requirePhone(Number.isInteger(p.completed) && p.completed >= t.completed && p.completed <= t.plan.length);
        t.current = line(p.current);
        t.completed = p.completed;
        this.event('progress');
        break;
      case 'request_user':
        requirePhone(reasons.includes(p.reason));
        this.protect(line(p.app), p.reason);
        break;
      case 'confirm': {
        const a = this.approval;
        requirePhone(a && !a.card && ['payment', 'send', 'review'].includes(p.kind) &&
          (a.kind === 'review' || p.kind === a.kind), '待核对的动作或卡片类别不匹配');
        return this.exclusive(async check => {
          const current = () => {
            check();
            requirePhone(this.approval === a && (owner || this.isWake(ctx)), '确认卡已失效');
          };
          const rpc = (method, params) => this.rpc(method, params, t.life.signal);
          try { await this.verifyTransaction(a, rpc, current); }
          catch (error) { if (this.approval === a) this.approval = undefined; throw error; }
          current();
          const rows = a.evidence.rows.map(([label, value]) => label + ' | ' + value);
          a.card = ['```card confirm title="确认虚拟平板操作"', ...rows, '```'].join('\n');
          this.event('confirmation');
          return this.status();
        }, guard);
      }
      case 'finish': {
        requirePhone(!this.approval && !t.needsFreshFrame && t.completed === t.plan.length, '请先完成计划、重新观察及待确认动作');
        const summary = line(p.summary, 320);
        const epoch = this.epoch;
        return this.exclusive(check => this.currentFrame(check), guard).then(frame => {
          guard();
          requirePhone(this.epoch === epoch, '操作已中断');
          t.finalFrame = publicFrame(frame);
          t.summary = summary;
          this.end('completed');
          return this.status();
        });
      }
      default: throw new PhoneError('任务动作无效');
    }
    return this.status();
  }
  take(conn, interventionId) {
    const t = this.task;
    requirePhone(t?.phase === 'running', '虚拟平板尚未启用或任务已结束');
    requirePhone(!this.controller || this.controller.conn === conn, '虚拟平板正在由另一连接独占');
    if (t.owner === 'waiting_user') requirePhone(t.intervention.id === interventionId, '介入入口已失效');
    const owner = t.owner === 'waiting_user' ? 'waiting_user' : 'user';
    this.resetAccess();
    delete t.otherNode;
    this.controller = { conn, token: randomUUID() };
    t.owner = owner;
    this.touch();
    this.event('control');
    return this.controller.token;
  }
  checkController(token) {
    requirePhone(this.controller?.token && this.controller.token === token && this.task?.phase === 'running', '接管入口已失效');
  }
  disconnect(conn) {
    if (this.controller?.conn !== conn) return;
    this.resetAccess(); // Remain user/waiting_user until an explicit return.
    this.event('control');
  }
  release(conn, interventionId, safeToResume) {
    requirePhone(this.controller?.conn === conn && safeToResume === true, '请在独占连接中确认画面可交还');
    const t = this.task;
    requirePhone(t.owner === 'user' ? !interventionId : interventionId && interventionId === t.intervention?.id, '介入入口已失效');
    this.resetAccess();
    t.owner = 'agent';
    t.needsFreshFrame = true;
    delete t.intervention;
    t.current = '等待助手重新截图';
    this.touch();
    this.event('resumed');
    return this.status();
  }
  privateFrame(token, check) {
    this.checkController(token);
    requirePhone(!this.task.intervention || this.task.intervention.nodeId === this.device.nodeId, '请在指定的其他设备上直接完成介入');
    return this.exclusive(async guard => {
      const frame = await this.device.privateScreenshot(guard);
      guard();
      const { base64, ...geometry } = frame;
      this.controller.frame = { ...geometry, displayFrameId: randomUUID() };
      return publicFrame({ ...this.controller.frame, base64 });
    }, check);
  }
  privateInput(token, p, check) {
    this.checkController(token);
    // The human types on Android's own soft keyboard. The private input channel accepts no credential strings.
    requirePhone(['left_click', 'left_click_drag', 'key'].includes(p.action) && p.text === undefined, '请直接使用虚拟平板画面上的键盘');
    requirePhone(this.controller.frame && p.displayFrameId === this.controller.frame.displayFrameId, '请刷新虚拟平板画面');
    const expected = this.controller.frame.signature;
    const action = privateStep(p, this.controller.frame);
    this.controller.frame = undefined;
    return this.exclusive(async guard => {
      const current = await this.device.frameSignature(guard);
      guard();
      requirePhone(current === expected, '平板画面已变化，请刷新后再操作');
      await this.device.privatePerform(action, guard);
      return { ok: true };
    }, check);
  }
  watch(check, rpc) {
    this.lockAgent();
    requirePhone(!this.confirmReservation, '正在核对已确认的操作');
    const read = this.exclusive(async guard => {
      const before = await this.device.frameSignature(guard);
      guard();
      if (this.frame?.signature === before) {
        const frame = this.frame;
        await this.checkFrameSource(frame, guard);
        return publicFrame(frame);
      }
      requirePhone(!this.approval, '等待用户核对，暂缓刷新画面');
      // Native observe advances the node's generation. Only refresh a changed image,
      // and retire the old model references before requesting a new generation.
      this.observation = undefined;
      this.frame = undefined;
      const s = await this.inspectScreen(await this.nodeValue(rpc, this.device.nodeId, 'mobile.ui.observe', {}, guard, 4000), this.device.nodeId, guard);
      guard();
      if (s.sensitive) {
        this.protect(s.app, s.sensitive, this.device.nodeId);
        throw new PhoneError('需要用户在独占画面完成验证');
      }
      const after = await this.device.privateScreenshot(guard);
      guard();
      requirePhone(before === after.signature, '画面正在变化，请刷新');
      this.frame = { ...after, app: s.app, displayFrameId: randomUUID() };
      return publicFrame(this.frame);
    }, check);
    this.panelRead = read;
    return read.finally(() => { if (this.panelRead === read) this.panelRead = undefined; });
  }
  async verifyTransaction(a, rpc, guard) {
    this.observation = undefined;
    this.frame = undefined;
    const fresh = await this.inspectScreen(await this.nodeValue(rpc, a.node, 'mobile.ui.observe', {}, guard), a.node, guard);
    guard();
    if (fresh.sensitive) {
      this.protect(fresh.app, fresh.sensitive, a.node);
      throw new PhoneError('需要用户在独占画面完成验证');
    }
    const evidence = transactionEvidence(a.kind, a.action, fresh.snapshot);
    if (!evidence) {
      this.protect(fresh.app, 'review', a.node);
      throw new PhoneError('页面无法核验，请用户自行操作');
    }
    if (evidence.fingerprint !== a.evidence.fingerprint) throw new ChangedConfirmation();
    return fresh.snapshot;
  }
  approve(id, check, rpc) {
    this.lockAgent();
    const a = this.approval;
    requirePhone(a?.card && id === a.id, '确认卡已失效');
    return this.exclusive(async guard => {
      guard();
      this.approval = undefined;
      this.frame = undefined;
      this.observation = undefined;
      const snapshot = await this.verifyTransaction(a, rpc, guard);
      const outcome = await this.nodeValue(rpc, a.node, 'mobile.ui.act', {
        snapshotId: snapshot.snapshotId, action: a.action }, guard);
      requirePhone(['completed', 'accepted_but_unverified'].includes(outcome?.code),
        '节点未证实动作成功，旧卡已失效。请重新观察，勿自动重放');
      return { ok: true };
    }, check);
  }
  cancelTask(conn, challenge) {
    if (challenge === undefined) {
      this.cancel = { conn, token: randomUUID(), expires: Date.now() + 60000 };
      return { confirmationRequired: true, challenge: this.cancel.token };
    }
    requirePhone(this.cancel?.conn === conn && this.cancel.token === challenge && this.cancel.expires >= Date.now(), '取消确认已失效');
    this.end('cancelled');
    return this.status();
  }
  end(phase) {
    this.resetAccess();
    if (this.mobileFlight) this.mobileFlight.cancelled = true;
    delete this.task.otherNode;
    delete this.task.intervention;
    this.task.phase = phase;
    this.task.life.abort();
    this.task.current = { stopped: '已叫停', cancelled: '已取消', completed: '已完成' }[phase];
    this.event(phase);
    if (phase !== 'completed') void this.device.stop();
  }
  async close() {
    this.closed = true;
    clearTimeout(this.timer);
    if (this.hasOpenTask) this.end('stopped');
    await this.device.stop();
    if (this.mobileFlight) this.clearFlight(this.mobileFlight);
    await this.busy?.catch(() => {});
  }
}
function publicFrame(f) {
  const { base64, format, width, height, capturedAtMs, displayFrameId } = f;
  return { base64, format, width, height, capturedAtMs, displayFrameId, screenIndex: 0 };
}
