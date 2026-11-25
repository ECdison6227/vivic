import { randomUUID } from 'node:crypto';
import { approvalKind, digest } from './screen.js';
import { activationNotice, activationVersion } from './activation.js';

export class PhoneError extends Error {}
export function requirePhone(value, message = '参数无效') { if (!value) throw new PhoneError(message); }
export function line(s, max = 160) {
  requirePhone(typeof s === 'string' && s.trim() && s.length <= max && !/[\x00-\x1f`|]/.test(s));
  return s.trim();
}
const reasons = ['login', 'password', 'verification_code', 'captcha'];
const labels = { tap: '点按', type: '输入文字', swipe: '滑动', key: '按键', open: '打开应用' };
const keyNames = { back: 'back', home: 'home', enter: 'enter', return: 'enter', recent: 'recent', recents: 'recent', app_switch: 'recent' };

function point(frame, x, y) {
  requirePhone(Number.isInteger(x) && Number.isInteger(y) && x >= 0 && y >= 0 && x < frame.width && y < frame.height, '坐标超出当前截图');
  return { x: Math.floor(x * frame.nativeWidth / frame.width), y: Math.floor(y * frame.nativeHeight / frame.height) };
}
function step(p, frame, tree, screen) {
  requirePhone(!p.modifiers && !p.windowRef && (!p.deliveryMode || p.deliveryMode === 'foreground') && !p.screenIndex);
  switch (p.action) {
    case 'left_click':
    case 'left_click_drag': {
      if (p.elementRef) {
        const node = tree?.refs.get(p.elementRef);
        requirePhone(p.action === 'left_click' && p.x === undefined && p.y === undefined &&
          node && tree.id === p.observationId && tree.signature === screen.signature, '元素已失效，请重新获取界面树');
        const b = node.bounds;
        return { kind: 'tap', x: Math.floor(b.x + b.width / 2), y: Math.floor(b.y + b.height / 2) };
      }
      requirePhone(frame && p.displayFrameId === frame.displayFrameId &&
        (!p.refWidth || [frame.width, frame.referenceWidth].includes(p.refWidth)) &&
        frame.signature === screen.signature, '截图已失效，请重新截图');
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
    case 'launch_app':
      requirePhone(typeof p.app === 'string' && /^[a-zA-Z][\w]*(?:\.[a-zA-Z][\w]*)+$/.test(p.app) && p.app.length <= 200);
      return { kind: 'open', app: p.app };
    case 'type':
      requirePhone(typeof p.text === 'string' && p.text.length > 0 && p.text.length <= 2048 && !p.elementRef);
      return { kind: 'type', text: p.text };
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
  }
  get hasOpenTask() {
    return this.task?.phase === 'running' || this.task?.phase === 'awaiting_activation';
  }
  touch() {
    clearTimeout(this.timer);
    if (this.closed) return;
    this.timer = setTimeout(() => {
      if (this.busy || this.device.state === 'starting') return this.touch();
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
    this.frames = new Map();
    this.trees = new Map();
    this.fresh = new Set();
    this.windowGrant = undefined;
    this.approval = undefined;
    this.cancel = undefined;
    this.controller = undefined;
  }
  begin(ctx, p) {
    requirePhone(ctx.sessionKey && ctx.sessionId && ctx.runId, '缺少原对话身份');
    requirePhone(!this.hasOpenTask, '虚拟平板已有任务');
    requirePhone(![...this.history.values()].some(t => t.retiredRuns?.has(ctx.runId)), '已结束的运行不能重开虚拟平板');
    requirePhone(Array.isArray(p.plan) && p.plan.length >= 1 && p.plan.length <= 24);
    const intent = line(p.intent), plan = p.plan.map(x => line(x));
    this.resetAccess();
    const enabled = this.activation.confirmed;
    this.task = { id: randomUUID(), sessionKey: ctx.sessionKey, sessionId: ctx.sessionId, runId: ctx.runId, originRunId: ctx.runId,
      retiredRuns: new Set([ctx.runId]), intent, plan, completed: 0, current: enabled ? '正在准备虚拟平板' : '等待用户确认首次启用',
      phase: enabled ? 'running' : 'awaiting_activation', owner: enabled ? 'agent' : 'waiting_user', revision: 0 };
    this.history.set(this.task.id, this.task);
    if (this.history.size > 16) this.history.delete(this.history.keys().next().value);
    if (enabled) this.touch();
    this.event(enabled ? 'started' : 'activation_required');
    return this.status();
  }
  find(ctx, id = this.task?.id, active = true) {
    const t = this.history.get(id);
    requirePhone(t && t.sessionKey === ctx.sessionKey && (!ctx.sessionId || t.sessionId === ctx.sessionId) &&
      (!active || t === this.task && t.phase === 'running'), '任务入口已失效');
    return t;
  }
  latestStatus(ctx) {
    const t = [...this.history.values()].reverse().find(t => t.sessionKey === ctx.sessionKey && t.sessionId === ctx.sessionId);
    return this.status(t ?? null);
  }
  status(t = this.task) {
    const activation = this.activation.confirmed ? { status: 'confirmed', version: activationVersion } :
      { status: 'required', version: activationVersion, notice: activationNotice };
    if (!t) return { phase: 'idle', activation };
    const { id: taskId, originRunId, intent, plan, completed, current, phase, owner, revision, intervention, summary, finalFrame } = t;
    return { taskId, originRunId, intent, plan, completed, current, phase, owner, revision, activation,
      ...(phase !== 'awaiting_activation' && this.activation.confirmed && { windowRef: 'vivic-phone:' + taskId }),
      ...(t === this.task && this.device.state && { device: this.device.state }), ...(t.app && { app: t.app }),
      ...(intervention && { intervention }), ...(summary && { summary }), ...(finalFrame && { finalFrame: true }),
      ...(t === this.task && this.approval?.card && { confirmation: { id: this.approval.id, card: this.approval.card } }) };
  }
  async startTask(t, guard = () => {}) {
    try {
      requirePhone(this.activation.confirmed && t === this.task && t.phase === 'running', '请先确认启用虚拟平板');
      await this.device.start();
      guard();
      requirePhone(t === this.task && t.phase === 'running', '任务入口已失效');
      this.touch();
      if (t.owner === 'agent') {
        t.current = '虚拟平板已就绪';
        this.event('ready');
      }
      return this.status(t);
    } catch (error) {
      if (t === this.task && t.phase === 'running') this.end('stopped');
      throw error;
    }
  }
  confirmActivation(t, accepted, version) {
    requirePhone(accepted === true && version === activationVersion, '请阅读当前风险提醒并明确确认启用');
    requirePhone(t === this.task && (t.phase === 'awaiting_activation' || t.phase === 'running' && t.activationWake), '首次启用入口已失效');
    if (t.phase === 'awaiting_activation') {
      this.activation.confirm();
      t.activationWake = { key: randomUUID() };
      t.phase = 'running';
      t.owner = 'agent';
      t.current = '正在准备虚拟平板';
      this.touch();
      this.event('started');
      // Cold boot can outlast a Gateway request. Signal readiness or failure on the task.
      void this.startTask(t).catch(() => {});
    }
    return t.activationWake;
  }
  lockAgent() { requirePhone(this.task?.phase === 'running' && this.task.owner === 'agent', '虚拟平板已暂停助手访问'); }
  grantWindow(ctx, taskId) {
    const t = this.find(ctx, taskId);
    this.lockAgent();
    requirePhone(ctx.sessionId === t.sessionId && t.retiredRuns.has(ctx.runId), '请在原对话先查询虚拟平板任务状态');
    this.windowGrant = { ref: randomUUID(), ctx: { sessionKey: t.sessionKey, sessionId: t.sessionId },
      taskId, epoch: this.epoch, expires: Date.now() + 30000 };
    return { windowRef: this.windowGrant.ref };
  }
  bindWindow(ref, sessionKey) {
    const grant = this.windowGrant;
    this.lockAgent();
    requirePhone(grant && grant.ref === ref && grant.expires >= Date.now() &&
      (!sessionKey || sessionKey === grant.ctx.sessionKey), '请在原对话用 get_window_state 选择虚拟平板任务窗口');
    this.windowGrant = undefined;
    return { ctx: grant.ctx, taskId: grant.taskId, epoch: grant.epoch };
  }
  checkBinding(binding) {
    requirePhone(binding && binding.epoch === this.epoch, '请用 get_window_state 重新选择原对话的虚拟平板任务窗口');
    this.find(binding.ctx, binding.taskId);
    this.lockAgent();
  }
  protect(app, reason) {
    const intervention = { id: randomUUID(), app: line(app), reason };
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
      await this.device.start();
      guard();
      const value = await work(guard);
      guard();
      return value;
    }).finally(() => {
      this.busy = undefined;
      if (this.task?.phase === 'running') this.touch();
    });
    this.busy = promise;
    return promise;
  }
  async safeScreen(guard) {
    const s = await this.device.inspect();
    guard();
    this.task.app = s.app;
    if (s.sensitive) {
      this.protect(s.app || '当前应用', 'login');
      throw new PhoneError('需要用户在虚拟平板上完成验证');
    }
    return s;
  }
  async safeFrame(guard, options) {
    const screen = await this.safeScreen(guard);
    const frame = await this.device.screenshot(options);
    guard();
    const after = await this.safeScreen(guard);
    requirePhone(after.signature === screen.signature, '画面正在变化，请重新截图');
    return { ...frame, signature: after.signature, displayFrameId: randomUUID(), referenceWidth: options?.maxWidth };
  }
  snapshot(ctx, id, exec, options, guard) {
    this.find(ctx, id);
    this.lockAgent();
    requirePhone(!options.screenIndex, '虚拟平板只有一块屏幕');
    return this.exclusive(async check => {
      const f = await this.safeFrame(check, options);
      const { base64, ...geometry } = f;
      this.frames.set(exec, geometry);
      this.fresh.add(exec);
      this.task.current = '查看虚拟平板画面';
      this.event('progress');
      return publicFrame(f);
    }, guard);
  }
  act(ctx, id, exec, params, guard) {
    this.find(ctx, id);
    this.lockAgent();
    return this.exclusive(async check => {
      const screen = await this.safeScreen(check);
      if (params.action === 'get_accessibility_tree') {
        requirePhone(!params.windowRef && !params.depth && !params.query, '仅支持当前虚拟平板的精简界面树');
        const observationId = randomUUID();
        const refs = new Map();
        const elements = [];
        for (const n of screen.nodes) {
          if (!n.label && !n.clickable && !n.scrollable) continue;
          if (elements.length >= Math.min(120, params.maxElements ?? 80)) break;
          const elementRef = 'e' + elements.length;
          refs.set(elementRef, n);
          elements.push({ elementRef, role: n.role || 'View', label: n.label, bounds: n.bounds });
        }
        this.trees.set(exec, { id: observationId, refs, signature: screen.signature });
        return { ok: true, details: { elementBoundsSpace: 'native-screen-pixels' },
          observation: { kind: 'screen', observationId, elements } };
      }
      requirePhone(this.fresh.has(exec), '请先用 computer 截取当前虚拟平板画面');
      requirePhone(!this.approval, '请在原对话完成待核对的确认卡');
      const action = step(params, this.frames.get(exec), this.trees.get(exec), screen);
      const kind = approvalKind(action, screen);
      if (kind) {
        const f = await this.safeFrame(check);
        requirePhone(f.signature === screen.signature, '目标已变化，请重新观察');
        this.approval = { id: randomUUID(), action, kind, app: screen.app, signature: screen.signature, pixels: digest(f.base64) };
        this.task.current = '等待核对' + labels[action.kind];
        this.event('progress');
        return { ok: false, details: { confirmationRequired: kind, app: screen.app, next: '调用 vivic_phone_task 的 confirm 生成回答卡，然后等待用户确认。' } };
      }
      await this.perform(action, check);
      return { ok: true, effect: 'unverifiable' };
    }, guard);
  }
  async perform(action, check) {
    this.frames.clear();
    this.trees.clear();
    this.task.current = labels[action.kind] + (action.app ? ' ' + action.app : '');
    this.event('progress');
    await this.device.perform(action, check);
    check();
  }
  taskAction(ctx, p, guard = () => {}) {
    guard();
    if (p.action === 'begin') {
      const state = this.begin(ctx, p);
      return state.phase === 'awaiting_activation' ? state : this.startTask(this.task, guard);
    }
    if (p.action === 'status' && !p.taskId) {
      const latest = this.latestStatus(ctx);
      if (latest.phase === 'running' && latest.owner === 'agent' && ctx.runId) this.task.retiredRuns.add(ctx.runId);
      return latest;
    }
    requirePhone(p.taskId, '请指定原任务');
    const t = this.find(ctx, p.taskId, p.action !== 'status');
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
        const rows = ['应用 | ' + line(a.app || '当前应用'), '对象 | ' + line(p.recipient), '操作 | ' + line(p.description)];
        if (p.kind === 'payment') rows.push('支付方式 | ' + line(p.method), '合计 | ' + line(p.amount));
        a.card = ['```card confirm title="确认虚拟平板操作"', ...rows, '```'].join('\n');
        this.event('confirmation');
        break;
      }
      case 'finish': {
        requirePhone(!this.approval && t.completed === t.plan.length, '请先完成计划与待确认动作');
        const summary = line(p.summary, 320);
        const epoch = this.epoch;
        return this.exclusive(check => this.safeFrame(check), guard).then(frame => {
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
  closeExec(exec) {
    this.fresh?.delete(exec);
    this.frames?.delete(exec);
    this.trees?.delete(exec);
  }
  take(conn, interventionId) {
    const t = this.task;
    requirePhone(t?.phase === 'running', '虚拟平板尚未启用或任务已结束');
    requirePhone(!this.controller || this.controller.conn === conn, '虚拟平板正在由另一连接独占');
    if (t.owner === 'waiting_user') requirePhone(t.intervention.id === interventionId, '介入入口已失效');
    const owner = t.owner === 'waiting_user' ? 'waiting_user' : 'user';
    this.resetAccess();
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
    delete t.intervention;
    t.current = '等待助手重新截图';
    this.touch();
    this.event('resumed');
    return this.status();
  }
  privateFrame(token, check) {
    this.checkController(token);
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
    // The human types on Android's own soft keyboard. No password or OTP is an Appium argument.
    requirePhone(['left_click', 'left_click_drag', 'key'].includes(p.action) && p.text === undefined, '请直接使用虚拟平板画面上的键盘');
    requirePhone(this.controller.frame && p.displayFrameId === this.controller.frame.displayFrameId, '请刷新虚拟平板画面');
    const action = step(p, this.controller.frame, null, {});
    this.controller.frame = undefined;
    return this.exclusive(async guard => { await this.device.privatePerform(action, guard); return { ok: true }; }, check);
  }
  watch(check) {
    this.lockAgent();
    return this.exclusive(async guard => publicFrame(await this.safeFrame(guard)), check);
  }
  approve(id, check) {
    this.lockAgent();
    const a = this.approval;
    requirePhone(a?.card && id === a.id, '确认卡已失效');
    return this.exclusive(async guard => {
      const f = await this.safeFrame(guard);
      this.approval = undefined;
      requirePhone(f.signature === a.signature && digest(f.base64) === a.pixels, '画面已变化，请重新核对');
      await this.perform(a.action, guard);
      this.event('approved');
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
    delete this.task.intervention;
    this.task.phase = phase;
    this.task.current = { stopped: '已叫停', cancelled: '已取消', completed: '已完成' }[phase];
    this.event(phase);
    if (phase !== 'completed') void this.device.stop();
  }
  async close() {
    this.closed = true;
    clearTimeout(this.timer);
    if (this.hasOpenTask) this.end('stopped');
    await this.device.stop();
    await this.busy?.catch(() => {});
  }
}
function publicFrame(f) {
  const { base64, format, width, height, capturedAtMs, displayFrameId } = f;
  return { base64, format, width, height, capturedAtMs, displayFrameId, screenIndex: 0 };
}
