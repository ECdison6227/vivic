import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as pause } from 'node:timers/promises';
import { actionFinding, blankTutorialTap, clockWidget, diagnostic, inspectSnapshot, isHome, nativeChronometer, nativeClockClass, needsInputCheck, pressInstruction, sameClockLabel, snapshotCoverage, targetOf } from './screen.js';
import { elapsedSeconds } from './settings-pane.js';
import { packageName } from './desktop.js';
import { debugTarget, debugTreeDiff, observationIds, writeDebugSnapshot } from './debug-snapshots.js';
import { NodePermits } from './node-policy.js';
import { completionPixels, inputNode, refreshPixels } from './pixels.js';
import { activationNotice, activationVersion, gatewayOwnerKey, resolveOwner } from './activation.js';

import { PhoneError } from './errors.js';
import { waitForMobileCommands } from './enrollment.js';
export { PhoneError };
export function requirePhone(value, message = '参数无效', code) { if (!value) throw new PhoneError(message, { code }); }
export function line(s, max = 160, field = '文字') {
  requirePhone(typeof s === 'string' && s.trim() && s.length <= max && !/[\x00-\x1f`|]/.test(s),
    field + ' 须为 1 至 ' + max + ' 字的单行文字，不能包含控制字符、反引号或竖线');
  return s.trim();
}
export const reasons = ['login', 'password', 'verification_code', 'captcha', 'overlay', 'review'];
const knownAppNames = new Map([
  ['com.android.chrome', 'Chrome'], ['com.android.settings', '设置'], ['com.android.systemui', '系统界面'],
]);
function sourceReason(rule) {
  if (['sms_handler', 'notification_window'].includes(rule)) return 'verification_code';
  if (['other_visible_window', 'protected_window'].includes(rule)) return 'overlay';
  return 'review';
}
const interventionText = reason => reason === 'overlay' ? '请在独占画面核对并关闭浮层，再交还平板' :
  reason === 'review' ? '需要用户在独占画面核对当前页面' : '需要用户在独占画面完成验证';
const credentialPrompt = { login: '请你在平板上完成登录', password: '请你在平板上完成密码验证',
  verification_code: '请你在平板上完成验证码验证', captcha: '请你在平板上完成人机验证' };
const tutorialHint = '系统教学提示，请按返回关闭，然后重新观察。页面没有需人工确认的控件时也可点空白处关闭。';
const tutorialFrameHint = '无障碍只能核验教学浮层与底层应用中的一层，本次截图已隐藏。';
const keyboardFrameHint = '系统键盘已展开，本次隐藏截图，可通过界面树中的输入框继续。';
function frameHint(page) {
  if (page.diagnostic?.rule === 'device_identifier') return '本次已隐藏设备标识和截图，可继续读取界面树中的其他设置。';
  if (page.tutorial) return tutorialFrameHint;
  if (page.keyboardVisible) return keyboardFrameHint;
  return isHome(page.app) ? '桌面有无法核验的绘制区域，本次截图已隐藏。可用界面树中的桌面图标继续。' :
    '当前画面有界面树未覆盖的区域，本次隐藏截图，可通过已核验的界面树继续。';
}
const wakePrefix = 'vivic-phone-wake-';
export const wakeHistoryNamespace = 'tablet-wake-history';
export function newWakeRunId() { return wakePrefix + randomUUID(); }

// A wake prefix can identify a candidate for the service to verify, never a grant.
export function isWakeRunId(runId) { return runId?.startsWith(wakePrefix) === true; }
const outcomes = new Set(['completed','accepted_but_unverified','target_stale','target_not_found','action_not_supported',
  'action_rejected','gesture_cancelled','package_changed','service_disabled','secure_content','timed_out_outcome_unknown']);
const staleOutcomes = new Set(['target_stale','target_not_found','package_changed']);
const keyNames = { back: 'back', home: 'home', enter: 'enter', return: 'enter', recent: 'recent', recents: 'recent', app_switch: 'recent' };

function sameWindow(observed, page) {
  return observed.snapshot.package === page.app && observed.snapshot.windowTitle === page.snapshot.windowTitle &&
    observed.tutorial === page.tutorial && Boolean(observed.semanticOnly) === Boolean(page.semanticOnly) &&
    Boolean(observed.dialogWindow) === Boolean(page.dialogWindow) && Boolean(observed.keyboardVisible) === Boolean(page.keyboardVisible) &&
    isDeepStrictEqual(observed.systemBars, page.systemBars) && isDeepStrictEqual(observed.settingsUptime, page.settingsUptime);
}
function samePage(observed, page) {
  return sameWindow(observed, page) && isDeepStrictEqual(observed.snapshot.nodes, page.snapshot.nodes);
}

const finishChanged = '界面树已变化，请重新 observe 核实结果后再调用 finish';
const finishImageChanged = '无法确认画面与助手观察时的截图一致，请重新 observe 核实结果后再调用 finish';

function checkCompletionImage(image, sample) {
  if (image && image.signature !== sample?.signature && !(sample && image.pixels?.check(sample, 'completionImage')))
    image.changed = true;
}

function verifiedCompletionTimer(observed, page, original, current) {
  if (observed.activeUptime?.ref === original.ref && isDeepStrictEqual(observed.activeUptime, page.activeUptime)) return true;
  if (nativeChronometer(original.className)) {
    // A custom accessibility description can carry an independent result.
    return elapsedSeconds(original.text) !== undefined && elapsedSeconds(current.text) !== undefined &&
      (original.contentDescription === current.contentDescription ||
        original.contentDescription === original.text && current.contentDescription === current.text);
  }
  if (clockWidget(original, page.app) || nativeClockClass(original.className))
    return observed.pixels?.clockTextAllowed(original, current, true);
  return false;
}

// Compare every checked read to the assistant's original tree. A panel may
// revoke act references while leaving enough evidence to finish a read-only task.
function checkCompletionTree(candidate, page, sample) {
  const { observed, unproven } = candidate;
  const nodes = observed.snapshot.nodes, latest = page.snapshot.nodes;
  if (!sameWindow(observed, page) || nodes.length !== latest.length) return false;
  for (let i = 0; i < nodes.length; i++) {
    const original = nodes[i], current = latest[i];
    if (isDeepStrictEqual(original, current)) continue;
    candidate.changed = true;
    const { text, contentDescription, ...structure } = original;
    const { text: newText, contentDescription: newDescription, ...newStructure } = current;
    if (!isDeepStrictEqual(structure, newStructure) || inputNode(original) ||
        original.flags.longClickable || (original.role?.toLowerCase() === 'text' &&
          targetOf({ type: 'activate', ref: original.ref }, observed.snapshot)) ||
        !verifiedCompletionTimer(observed, page, original, current)) return false;
    const covered = observed.pixels?.coversSampledText(original, sample);
    for (const [field, before, after] of [['text', text, newText], ['contentDescription', contentDescription, newDescription]]) {
      if (before === after) continue;
      if (typeof before !== 'string' || typeof after !== 'string') return false;
      if (!covered) unproven.set(i + '.' + field, { index: i, field });
    }
  }
  return true;
}

function failedComparison(detail, check, node) {
  if (detail) Object.assign(detail, { check, ref: node?.ref ?? null, bounds: node?.bounds ?? null });
}
function changedClocks(observed, page, detail) {
  if (!sameWindow(observed, page)) return failedComparison(detail, 'changedClocks.sameWindow');
  const before = observed.snapshot.nodes, after = page.snapshot.nodes;
  if (before.length !== after.length) return failedComparison(detail, 'changedClocks.nodeCount');
  const changed = [];
  for (let i = 0; i < before.length; i++) {
    if (isDeepStrictEqual(before[i], after[i])) continue;
    const { text, contentDescription, ...node } = before[i];
    const { text: currentText, contentDescription: currentDescription, ...current } = after[i];
    if (!observed.pixels?.covers(node)) return failedComparison(detail, 'changedClocks.covers', node);
    if (!isDeepStrictEqual(node, current)) return failedComparison(detail, 'changedClocks.nodeFields', node);
    if (!observed.pixels.clockTextAllowed(before[i], after[i])) return failedComparison(detail, 'changedClocks.identity', node);
    if (!sameClockLabel(text, currentText) || !sameClockLabel(contentDescription, currentDescription))
      return failedComparison(detail, 'changedClocks.timeOnly', node);
    changed.push(before[i]);
  }
  return changed;
}

function sameActionPage(observed, page, target, requestedRef, detail) {
  const changed = changedClocks(observed, page, detail);
  if (!changed) return false;
  const clocks = [...(observed.panelClocks ?? []), ...changed];
  if (!clocks.length) return true;
  if (clocks.some(n => !observed.pixels?.covers(n) || !observed.pixels.clockTextAllowed(n))) {
    failedComparison(detail, 'sameActionPage.clockOutsideActionMask');
    return false;
  }
  if (!target) {
    failedComparison(detail, 'sameActionPage.missingTarget');
    return false;
  }
  const requested = requestedRef && requestedRef !== target.ref && observed.snapshot.nodes.find(n => n.ref === requestedRef);
  const receivers = requested ? [requested, target] : [target];
  const conflict = clocks.find(n => receivers.some(r => n.ref === r.ref ||
    (n.bounds[0] < r.bounds[2] && r.bounds[0] < n.bounds[2] && n.bounds[1] < r.bounds[3] && r.bounds[1] < n.bounds[3])));
  if (conflict) failedComparison(detail, 'sameActionPage.clockAtTarget', conflict);
  return !conflict;
}

function mobileAction(a) {
  const schema = {
    activate: ['ref'], set_text: ['ref', 'text'], scroll: ['ref', 'direction'], tap: ['x', 'y'],
    swipe: ['x1', 'y1', 'x2', 'y2', 'durationMs'], global_action: ['name'], wait: ['ms'],
  };
  requirePhone(a && Object.hasOwn(schema, a.type), '不支持的动作');
  const fields = schema[a.type];
  requirePhone(Object.keys(a).length === fields.length + 1 && fields.every(k => Object.hasOwn(a, k)), '动作参数无效');
  if ('ref' in a) requirePhone(typeof a.ref === 'string' && a.ref.trim(), '元素标识无效');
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
  constructor(device, emit, activation, idleMinutes = 15, debugDir) {
    this.device = device;
    this.activation = activation;
    this.emit = emit;
    this.idleMs = idleMinutes * 60000;
    this.debugDir = debugDir;
    this.history = new Map();
    this.permits = new NodePermits();
    this.panelWaiters = 0;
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
  clearObservation(site, details) {
    const o = this.observation;
    if (this.debugDir && o) {
      this.debugLastClear = { site, timestamp: new Date().toISOString(), ...observationIds(o),
        observationToClearMs: o.debugObservedAt == null ? null : Math.round(performance.now() - o.debugObservedAt) };
      if (details && o.node === this.device.nodeId) {
        try { Object.assign(this.debugLastClear, details()); } catch { /* Evidence is optional. */ }
      }
    }
    this.observation = undefined;
    this.completionObservation = undefined;
  }
  debugStale(ctx, params, node, observed, check, details) {
    if (!this.debugDir) return;
    const observationToCheckMs = observed?.debugObservedAt == null ? null : Math.round(performance.now() - observed.debugObservedAt);
    let evidence;
    try { evidence = details?.(); } catch { evidence = { evidenceUnavailable: true }; }
    try {
      const requested = params.mobileAction;
      writeDebugSnapshot(this.debugDir, { kind: 'act-stale-snapshot', check, taskId: this.task.id,
        action: { type: typeof requested?.type === 'string' ? requested.type : null,
          ref: typeof requested?.ref === 'string' ? requested.ref : null,
          ...(requested?.type === 'tap' && Number.isInteger(requested.x) && Number.isInteger(requested.y)
            ? { x: requested.x, y: requested.y } : {}) },
        expected: { runId: ctx.runId, node, snapshotId: typeof params.snapshotId === 'string' ? params.snapshotId : null,
          nativeSnapshotId: null }, // The assistant supplies only its public snapshot ID.
        current: observationIds(observed), lastObservationClear: this.debugLastClear ?? null,
        observationToCheckMs,
        ...evidence });
    } catch { /* A diagnostic failure must not replace the action's own result. */ }
  }
  resetAccess(caller) {
    this.epoch = randomUUID();
    this.finishRunId = undefined;
    if (this.task?.failedNotice) {
      delete this.task.failedNotice;
      delete this.task.notificationError;
    }
    this.revokeWake();
    this.clearObservation('resetAccess.' + caller);
    if (this.debugLastClear) delete this.debugLastClear.treeDifferences;
    this.debugRaw = undefined;
    if (this.mobileFlight) delete this.mobileFlight.debugTarget;
    this.frame = undefined;
    this.cancel = undefined;
    this.controller = undefined;
  }
  begin(ctx, p, ownerId) {
    requirePhone(ctx.sessionKey && ctx.sessionId && ctx.runId, '缺少原对话身份');
    requirePhone(!this.hasOpenTask, '虚拟平板已有任务', 'TASK_BUSY');
    requirePhone(![...this.history.values()].some(t => t.retiredRuns?.has(ctx.runId)), '已结束的运行不能重开虚拟平板');
    requirePhone(Array.isArray(p.plan) && p.plan.length >= 1 && p.plan.length <= 24, 'plan 须包含 1 至 24 个计划步骤');
    const intent = line(p.intent, 160, 'intent'), plan = p.plan.map(x => line(x, 160, 'plan 中的步骤'));
    this.resetAccess('begin');
    delete this.debugLastClear; // The next task must never inherit the previous task's evidence.
    for (const previous of this.history.values()) delete previous.finalFrame;
    clearTimeout(this.timer);
    const enabled = this.activation.confirmed;
    // Retain only the original owner's history identity, never the message or its delivery route.
    const historyOwner = { sessionKey: ctx.sessionKey, sessionId: ctx.sessionId, senderIsOwner: ctx.senderIsOwner === true,
      requesterSenderId: ctx.requesterSenderId ?? null, messageChannel: ctx.messageChannel ?? null, agentAccountId: ctx.agentAccountId ?? null };
    this.task = { id: randomUUID(), ownerId, life: new AbortController(), sessionKey: ctx.sessionKey, sessionId: ctx.sessionId, runId: ctx.runId, originRunId: ctx.runId,
      historyOwner, retiredRuns: new Set([ctx.runId]), appNames: new Map(), intent, plan, completed: 0, current: enabled ? '正在准备虚拟平板' : '等待用户确认首次启用',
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
      '本对话还没有平板任务：先调用 vivic_phone_task，action=begin，写明 intent 和 plan', 'TASK_NOT_FOUND');
    requirePhone(!active || t === this.task && t.phase === 'running',
      t.phase === 'starting' ? '虚拟平板正在启动和配对，请等待原对话的就绪通知' :
      t.phase === 'awaiting_activation' ? '平板等待用户首次启用确认：把 activation.notice 告诉用户并结束本轮，等用户确认'
        : '这个平板任务已结束：如需继续，重新调用 vivic_phone_task begin', 'TASK_NOT_ACTIVE');
    return t;
  }
  directOwner(ctx) {
    // Even after restart, a delegated run cannot promote inherited sender fields to owner authority.
    // This prefix only denies direct access. isWake checks the entire random key and retained grant.
    if (isWakeRunId(ctx.runId) || ctx.chatType !== 'direct') return;
    return resolveOwner(this.activation.ownerId, ctx);
  }
  matchesWake(ctx) {
    const t = this.task, wake = this.wake;
    return wake && wake.taskId === t?.id && ctx.sessionKey === t.sessionKey && ctx.sessionId === t.sessionId &&
      ctx.runId === wake.notice.key;
  }
  isWake(ctx) {
    if (ctx.chatType !== 'direct' || !this.hasOpenTask || !this.matchesWake(ctx)) return false;
    try { this.wake.grant.check(); return true; }
    catch { this.revokeWake(); return false; }
  }
  authorizeWake(t, notice, retain, runs) {
    requirePhone(t === this.task && this.hasOpenTask && this.epoch === notice.epoch, '任务的唤醒授权已失效');
    this.revokeWake();
    const grant = retain();
    const key = { runId: notice.key, namespace: wakeHistoryNamespace };
    const wake = this.wake = { taskId: t.id, notice, grant, revoked: () => this.revokeWake(wake),
      clearHistory: () => runs?.clearRunContext(key) };
    grant.signal.addEventListener('abort', wake.revoked, { once: true });
    // The tool factory can run in a different plugin loader before chat.send acknowledges.
    runs?.setRunContext({ ...key, value: { taskId: t.id, owner: t.historyOwner } });
    return wake;
  }
  revokeWake(wake = this.wake) {
    if (!wake || this.wake !== wake) return;
    this.wake = undefined;
    wake.grant.signal.removeEventListener('abort', wake.revoked);
    wake.grant.release();
    wake.clearHistory();
  }
  latestStatus(ctx, sender = ctx) {
    const t = [...this.history.values()].reverse().find(t => t.sessionKey === ctx.sessionKey && t.sessionId === ctx.sessionId && resolveOwner(t.ownerId, sender));
    return this.status(t ?? null);
  }
  cacheAppName(t, app, node) {
    if (!node || node !== this.device.nodeId || !this.device.readAppName || !packageName.test(app) || t.appNames.has(app)) return;
    // Reserve the package before starting I/O. Misses and pending reads are cached too.
    t.appNames.set(app, undefined);
    void this.device.readAppName(app, t.life.signal).then(name => {
      if (!name || t.life.signal.aborted || t !== this.task) return;
      t.appNames.set(app, name);
      if (name !== knownAppNames.get(app) && (t.app === app && t.appNode === node ||
          t.intervention?.app === app && t.intervention.nodeId === node)) this.event('progress');
    }).catch(() => {});
  }
  setObservedApp(app, node) {
    const t = this.task;
    t.app = app;
    t.appNode = node;
    this.cacheAppName(t, app, node);
  }
  status(t = this.task) {
    const status = this.activation.confirmed ? 'confirmed' : t?.phase === 'starting' ? 'starting' : 'required';
    const activation = { status, version: activationVersion, canConfirm: false, ...(status === 'required' && { notice: activationNotice }) };
    if (!t) return { phase: 'idle', activation };
    const label = (app, node) => {
      const appName = (node === this.device.nodeId && t.appNames.get(app)) || knownAppNames.get(app);
      return appName ? { appName } : {};
    };
    const { id: taskId, originRunId, intent, plan, completed, current, phase, owner, revision, intervention, summary, finalFrame } = t;
    return { taskId, originRunId, intent, plan, completed, current, phase, owner, revision, activation,
      ...(phase === 'running' && { nodeId: this.device.nodeId }),
      ...(t === this.task && this.device.state && { device: phase === 'starting' ? 'starting' : this.device.state }),
      ...(t.failureReason && { failureReason: t.failureReason }),
      ...(t.notificationError && { notificationError: t.notificationError }), ...(t.app && { app: t.app, ...label(t.app, t.appNode) }),
      ...(intervention && { intervention: { ...intervention, ...label(intervention.app, intervention.nodeId) } }),
      ...(t.otherNode && { explicitlyAllowedNode: t.otherNode }),
      ...(summary && { summary }), ...(finalFrame && { finalFrame: true }) };
  }
  async startTask(t, guard = () => {}) {
    try {
      requirePhone(this.activation.confirmed && t === this.task && t.phase === 'starting', '请先确认启用虚拟平板');
      const current = () => { guard(); t.life.signal.throwIfAborted(); requirePhone(t === this.task && t.phase === 'starting', '任务入口已失效', 'TASK_NOT_ACTIVE'); };
      await this.busy?.catch(() => {});
      current();
      // Previously activated tablets predate the operator-token revocation.
      if (this.device.enrollment?.record) {
        await this.device.enrollment.ensureNodeOnly((method, params, signal) => this.rpc(method, params, signal, true), current, t.life.signal);
        current();
      }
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
      t.phase === 'running' && t.startup), '首次启用入口已失效', 'TASK_NOT_ACTIVE');
    if (t.phase !== 'awaiting_activation') return false;
    const firstOwner = t.ownerId === gatewayOwnerKey ? confirmer : t.ownerId;
    this.activation.bind(this.activation.ownerId ?? firstOwner);
    t.ownerId = this.activation.ownerId;
    t.phase = 'starting';
    t.current = '正在启动虚拟平板并配对';
    delete t.failureReason;
    delete t.failedNotice;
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
  lockAgent(message = '虚拟平板已暂停助手访问') {
    requirePhone(this.task?.phase === 'running' && this.task.owner === 'agent', message, 'FRAME_HIDDEN');
  }
  logProtection(app, finding, target = this.mobileFlight?.debugTarget) {
    // app comes from an observation, never from the model's request_user display name.
    const pkg = typeof app === 'string' && packageName.test(app) ? app : 'unknown';
    const entry = { ...finding, package: pkg };
    if (this.debugDir) {
      try {
        entry.debugFile = writeDebugSnapshot(this.debugDir, { ...entry, taskId: this.task.id,
          snapshot: this.debugRaw ?? null, target: target ?? null });
      } catch {
        // A full disk or an insecure directory must never prevent the handover.
        console.warn('[vivic-phone] 无法写入本机调试快照，请检查 debug 目录权限及可用空间');
      }
    }
    console.info('[vivic-phone] ' + JSON.stringify(entry));
  }
  protect(app, reason, node, finding, instruction, target) {
    this.logProtection(this.task.app, finding, target);
    delete this.task.otherNode;
    const prompt = instruction?.prompt ?? credentialPrompt[reason];
    const intervention = { id: randomUUID(), app: line(app), reason, nodeId: node, ...(prompt && { prompt }) };
    const t = this.task;
    this.resetAccess('protect');
    t.owner = 'waiting_user';
    t.intervention = intervention;
    this.cacheAppName(t, intervention.app, node);
    t.current = instruction?.current ?? interventionText(reason);
    this.touch();
    this.event('action_required');
  }
  stopViewing(app, reason, node, finding) {
    this.protect(app, reason, node, finding);
    throw new PhoneError(interventionText(reason), { code: 'SECURE_SCREEN_BLOCKED' });
  }
  exclusive(work, externalGuard = () => {}) {
    requirePhone(!this.busy, '虚拟平板正在完成上一步', 'TASK_BUSY');
    const epoch = this.epoch;
    const guard = () => {
      externalGuard();
      requirePhone(this.epoch === epoch && this.task?.phase === 'running', '操作已中断', 'FRAME_HIDDEN');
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
  async afterPanel(work) {
    if (this.panelRead) {
      this.panelWaiters++;
      try { await this.panelRead; } catch { /* The viewer's result is independent of the agent. */ }
      finally { this.panelWaiters--; }
    }
    return work(); // Reserve the device synchronously before another poll can start.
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
    const { node, observed, action } = await this.beforeMobile(identity, p, check);
    const flight = this.flightFor(identity);
    const current = () => { guard(); requirePhone(flight && this.mobileFlight === flight && !flight.cancelled, '平板操作已中断'); };
    const rpc = (method, params) => this.rpc(method, params, t.life.signal);
    const observe = () => this.nodeValue(rpc, node, 'mobile.ui.observe', {}, current);
    try {
      current();
      let outcome;
      if (p.action === 'act') {
        const dedicated = node === this.device.nodeId;
        const targeted = action.ref !== undefined || action.type === 'tap';
        const target = targeted && targetOf(action, observed.snapshot);
        const requested = p.mobileAction.ref && observed.snapshot.nodes.find(n => n.ref === p.mobileAction.ref);
        observed.pixels?.restrictToAction([target, requested].filter(Boolean));
        const record = (branch, details) => this.debugStale(ctx, p, node, observed, branch, details);
        const reject = (branch, message, details) => {
          record(branch, details);
          throw new PhoneError(message);
        };
        if (!dedicated && action.type !== 'wait')
          throw new PhoneError('此外部设备只提供界面树，无法核验整屏像素，请在该设备上操作');
        const sample = dedicated ? await this.device.captureScreen(current) : undefined;
        current();
        const page = await this.inspectScreen(await observe(), node, current, observe, (raw, foreground) =>
          record('inspectScreen.foregroundSnapshotPending', () => ({ foreground,
            treeDifferences: dedicated ? debugTreeDiff(observed, { snapshot: raw }) : null })));
        current();
        if (page.sensitive) this.stopViewing(page.app, page.sensitive, node, page.diagnostic);
        const comparison = this.debugDir ? {} : undefined;
        const treeDetails = () => ({ comparison: comparison?.check ? comparison : null,
          treeDifferences: dedicated ? debugTreeDiff(observed, page) : null,
          ...(comparison?.check === 'changedClocks.covers' && dedicated ? { pixels: observed.pixels?.debugComparison(sample) ?? null } : {}),
          panelClockDifferences: observed.debugPanelClocks ? [...observed.debugPanelClocks.values()].flat() : [],
          receiver: target?.ref ?? null, receiverBounds: target?.bounds ?? null });
        if (page.app !== observed.snapshot.package) reject('operate.packageChanged', '应用已变化，请重新 observe', treeDetails);
        if (needsInputCheck(action, observed.snapshot)) this.checkMobileAction(action, page, node, flight.debugTarget);
        if (!sameActionPage(observed, page, target, p.mobileAction.ref, comparison))
          reject('operate.sameActionPage', '快照失效，页面或输入目标已变化，请重新 observe', treeDetails);
        this.checkMobileAction(p.mobileAction, page, node, flight.debugTarget);
        if (dedicated) {
          const { pixels } = observed;
          const bounds = target?.bounds;
          const pixelDetails = frame => ({ pixels: pixels?.debugComparison(frame, bounds) ?? observed.debugUnboundPixels ?? null,
            receiverBounds: bounds ?? null });
          if (!pixels?.check(sample, 'operate.beforeTree'))
            reject('operate.beforeTreePixels', '快照失效，画面已变化或未能核实，请重新 observe', () => pixelDetails(sample));
          if (targeted) {
            if (!(bounds && Math.max(0, bounds[0]) < Math.min(sample.width, bounds[2]) &&
              Math.max(0, bounds[1]) < Math.min(sample.height, bounds[3]) &&
              (action.type !== 'tap' || action.x < sample.width && action.y < sample.height)))
              reject('operate.targetBounds', '快照失效，无法核实屏幕上的目标位置，请重新 observe', () => pixelDetails(sample));
          }
          const atDispatch = await this.device.captureScreen(current);
          current();
          if (!pixels.check(atDispatch, 'operate.atDispatch'))
            reject('operate.atDispatchPixels', '快照失效，派发前的画面已变化，请重新 observe', () => pixelDetails(atDispatch));
          // When masked pixels overlap the receiver, both fresh captures must
          // confirm the original target independently of the full-screen mask.
          if (bounds && pixels.overlaps(bounds)) {
            for (const [branch, frame] of [['operate.maskedTargetBeforeTree', sample], ['operate.maskedTargetAtDispatch', atDispatch]])
              if (!pixels.matchesTarget(bounds, frame))
                reject(branch, '快照失效，易变区域内的目标无法确认，请重新 observe', () => pixelDetails(frame));
          }
        }
        const snapshotId = page.snapshot.snapshotId;
        outcome = await this.nodeValue(rpc, node, 'mobile.ui.act', { snapshotId, action }, current,
          10000 + (action.durationMs ?? action.ms ?? 0));
        requirePhone(outcomes.has(outcome?.code), '节点结果未知，请重新观察并核实');
        if (staleOutcomes.has(outcome.code))
          record('mobile.ui.act.' + outcome.code, () => ({ dispatchedNativeSnapshotId: snapshotId,
            nodeReportedNativeSnapshotId: null, ...treeDetails() }));
        if (outcome.code === 'secure_content') this.stopViewing(t.app || '当前应用', 'password', node, diagnostic('secure_content'));
      }
      const requiresReobserve = staleOutcomes.has(outcome?.code);
      if (outcome && node === this.device.nodeId && !requiresReobserve) {
        flight.postAction = true;
        await this.sampleFlight(flight, current, { settle: true });
      }
      const snapshot = flight.anchoredRead ? undefined : await observe();
      return await this.mobileResult(identity, outcome ? { outcome, snapshot, requiresReobserve } : snapshot, current, observe);
    } finally { if (flight) this.clearFlight(flight); }
  }
  checkMobileAction(action, { snapshot, semanticOnly, dialogWindow, tutorial }, node, target) {
    let finding = actionFinding(action, snapshot, semanticOnly, dialogWindow);
    if (finding?.rule === 'ambiguous_touch_area') throw new PhoneError(finding.message);
    if (tutorial && action.type !== 'wait') {
      if (blankTutorialTap(action, snapshot)) {
        action = { type: 'global_action', name: 'back' };
        finding = actionFinding(action, snapshot, semanticOnly, dialogWindow);
      }
      requirePhone(action.type === 'global_action' && action.name === 'back', tutorialHint);
    }
    if (!finding) return action.type === 'activate' ? { ...action, ref: targetOf(action, snapshot).ref } : action;
    // Without a checked image, a coordinate tap cannot be verified, but the same control
    // may still be safe by reference. Point the model there instead of handing over.
    if (action.type === 'tap' && ['unverified_visual_target', 'unverified_desktop_target'].includes(finding.rule)) {
      const ref = targetOf(action, snapshot)?.ref;
      if (ref && !actionFinding({ type: 'activate', ref }, snapshot, semanticOnly, dialogWindow))
        throw new PhoneError('本次截图已隐藏，坐标点按无法核实；请改用 mobileAction {"type":"activate","ref":"' + ref + '"}，快照仍可用');
    }
    const instruction = pressInstruction(action, snapshot, finding);
    this.protect(snapshot.package, 'review', node, finding, instruction, target);
    throw new PhoneError(instruction.current, { code: 'ACTION_REQUIRED' });
  }
  async beforeMobile(ctx, p, check) {
    requirePhone(ctx.sessionKey && ctx.sessionId, '缺少原会话身份');
    requirePhone(typeof ctx.runId === 'string' && typeof ctx.toolCallId === 'string' && ctx.toolCallId.trim(), '缺少运行或工具调用标识');
    requirePhone(!['gatewayUrl','gatewayToken','gatewayPassword'].some(k => k in p), '只允许本机网关');
    const owner = this.directOwner(ctx);
    requirePhone(owner || this.isWake(ctx), '本轮缺少平板所有者或原任务唤醒授权。若从安卓 App 发起，请在私聊中核对操作者连接的所有者权限（默认网关为 operator.admin）。', 'FORBIDDEN');
    const t = this.find(ctx);
    this.lockAgent();
    const epoch = this.epoch;
    return this.afterPanel(() => {
      check();
      requirePhone(this.task === t && this.epoch === epoch, '控制权已改变，请重新观察');
      this.lockAgent();
      requirePhone(owner || this.isWake(ctx), '唤醒轮次已失效');
      return this.prepareMobile(ctx, p, check, t, owner);
    });
  }
  async prepareMobile(ctx, p, check, t, owner) {
    requirePhone(this.device.state === 'ready', '请等虚拟平板就绪后再观察');
    requirePhone(ctx.sessionId === t.sessionId && t.retiredRuns.has(ctx.runId) && ctx.toolCallId, '请在原任务中先查询状态');
    const node = p.node ?? this.device.nodeId;
    requirePhone(node && (node === this.device.nodeId || node === t.otherNode), '只能操作专用平板。其他节点须由用户在原任务中明确指定');
    requirePhone(!this.busy, '请等待上一次平板操作结束', 'TASK_BUSY');
    const o = this.observation;
    let action, target;
    if (p.action === 'act') {
      if (t.needsFreshFrame && !o?.tutorial) {
        this.debugStale(ctx, p, node, o, 'prepareMobile.needsFreshFrame');
        throw new PhoneError('交还后请先用 vivic_tablet.observe 获取专用平板的新截图');
      }
      if (!o || o.node !== node || o.runId !== ctx.runId || o.snapshot.snapshotId !== p.snapshotId) {
        const mismatch = !o ? 'missingObservation' : o.node !== node ? 'node' : o.runId !== ctx.runId ? 'runId' : 'snapshotId';
        this.debugStale(ctx, p, node, o, 'prepareMobile.' + mismatch);
        throw new PhoneError('快照失效，请重新 observe');
      }
      action = mobileAction(p.mobileAction);
      if (this.debugDir && node === this.device.nodeId) target = debugTarget(action, o.snapshot, this.debugRaw);
      if (action.type === 'global_action' && action.name === 'notifications') {
        this.protect(o.snapshot.package, 'verification_code', node, diagnostic('open_notifications'), undefined, target);
        throw new PhoneError('通知可能含验证码，需要用户介入', { code: 'SECURE_SCREEN_BLOCKED' });
      }
      action = this.checkMobileAction(action, o, node, target);
      requirePhone(action.type === 'wait' || p.confirmed === true, '改动操作须带 confirmed=true');
    } else requirePhone(p.action === 'observe', '只支持 observe 和 act');
    if (this.finishRunId !== ctx.runId) this.finishRunId = undefined;
    this.clearObservation('prepareMobile.' + p.action);
    this.frame = undefined;
    const done = Promise.withResolvers();
    const flight = { node, observing: p.action === 'observe', sessionKey: ctx.sessionKey, sessionId: ctx.sessionId, runId: ctx.runId,
      id: ctx.toolCallId, attempt: ctx.attempt, delegated: !owner, epoch: this.epoch, done, debugTarget: target };
    this.mobileFlight = flight;
    // A lost observation is safe to discard. If an action has no terminal signal
    // its physical outcome is unknown; retire the task before granting access again.
    flight.timer = setTimeout(() => {
      if (p.action === 'act' && this.mobileFlight === flight && this.task === t && t.phase === 'running') this.end('stopped');
      this.clearFlight(flight);
    }, 125000).unref();
    try {
      if (p.action === 'observe' && node === this.device.nodeId) {
        const guard = () => {
          check();
          requirePhone(this.mobileFlight === flight && !flight.cancelled && flight.epoch === this.epoch, '操作已中断');
          requirePhone(!flight.delegated || this.isWake(ctx), '唤醒授权已失效');
        };
        const cached = o?.runId === ctx.runId && o.node === node ? o.pixels : undefined;
        const onAnchor = ctx.attempt && (() => {
          const rpc = (method, params) => this.rpc(method, params, t.life.signal);
          const observe = () => this.nodeValue(rpc, node, 'mobile.ui.observe', {}, guard);
          // Start this read after the final observation frame was acquired. Keep the result
          // private until every native frame has been received and validated.
          flight.anchoredRead = (async () => {
            const page = await this.checkedPage(flight, await observe(), guard, observe);
            return { page, after: await this.afterTreeFrame(flight, page, guard) };
          })().catch(error => ({ error }));
        });
        await this.sampleFlight(flight, guard, { cached, onAnchor });
        if (flight.anchoredRead) {
          const result = await flight.anchoredRead;
          if (result.error) throw result.error;
        }
        if (flight.reused) flight.prior = o;
      }
      check();
      requirePhone(this.mobileFlight === flight && flight.epoch === this.epoch, '操作已中断');
      requirePhone(!flight.delegated || this.isWake(ctx), '本任务的唤醒授权已失效');
      this.touch();
      return { node, observed: o, action };
    } catch (e) {
      flight.cancelled = true;
      await flight.anchoredRead;
      this.clearFlight(flight);
      throw e;
    }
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
    if (this.matchesWake(ctx)) {
      this.wake.notice.sent = true; // The host already ran it even if the transport lost its ack.
      this.revokeWake();
    }
    const f = this.mobileFlight;
    if (f && f.runId === ctx.runId && f.sessionId === ctx.sessionId && f.sessionKey === ctx.sessionKey) f.cancelled = true;
    const t = this.task;
    if (t?.phase === 'running' && t.owner === 'agent' && this.finishRunId && ctx.runId === this.finishRunId &&
        ctx.runId === t.runId && ctx.sessionId === t.sessionId && ctx.sessionKey === t.sessionKey) {
      t.failureReason = '本轮已结束，任务未通过收尾核验';
      this.end('stopped');
    }
    return {};
  }
  async sampleFlight(flight, guard, options) {
    const signal = AbortSignal.any([this.task.life.signal, this.device.life.signal]);
    Object.assign(flight, await this.device.sampleObservation(guard, signal, { ...options, debug: Boolean(this.debugDir) }));
  }
  async checkedPage(flight, raw, guard, observe) {
    const page = await this.inspectScreen(raw, flight.node, guard, observe);
    guard();
    if (page.sensitive) this.stopViewing(page.app, page.sensitive, flight.node, page.diagnostic);
    return page;
  }
  afterTreeFrame(flight, page, guard) {
    const capture = this.device.captureScreen(guard);
    return flight.observing && !page.semanticOnly ? capture : capture.catch(() => undefined);
  }
  async readResultPage(flight, raw, guard, observe) {
    if (flight.anchoredRead) {
      const result = await flight.anchoredRead;
      if (result.error) throw result.error;
      guard();
      flight.pixels.bindMotionNodes(result.page.snapshot, result.page.systemBars, flight.before, result.page.settingsUptime);
      return result;
    }
    for (;;) {
      const page = await this.checkedPage(flight, raw, guard, observe);
      if (!flight.before) return { page };
      // Cache credit is speculative until the new agent tree and verified
      // window match the original. On a miss, sample the new page in full.
      if (flight.prior) {
        const prior = flight.prior;
        delete flight.prior;
        if (!samePage(prior, page) || !prior.pixels.check(flight.before, 'readResultPage.reusedFrame')) {
          await this.sampleFlight(flight, guard);
          const rpc = (method, params) => this.rpc(method, params, this.task.life.signal);
          const read = observe ?? (() => this.nodeValue(rpc, flight.node, 'mobile.ui.observe', {}, guard));
          raw = await read();
          continue;
        }
      }
      flight.pixels.bindMotionNodes(page.snapshot, page.systemBars, flight.before, page.settingsUptime);
      const after = await this.afterTreeFrame(flight, page, guard);
      guard();
      if (!flight.postAction || !after || flight.pixels.check(after, 'readResultPage.afterTree') || flight.retried) return { page, after };
      // A new transition began during tree/window verification. Bracket a
      // replacement tree once; a second mismatch leaves the result unusable.
      flight.retried = true;
      await this.sampleFlight(flight, guard, { first: after, settle: true });
      raw = await observe();
    }
  }
  async mobileResult(ctx, value, check, observe) {
    const f = this.flightFor(ctx);
    requirePhone(f, this.task?.owner === 'waiting_user' ? '请等待用户完成介入' : '过期的工具结果已丢弃');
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
        if (this.debugDir && f.node === this.device.nodeId && value.snapshot) this.debugRaw = value.snapshot;
        this.stopViewing(this.task.app || '当前应用', 'password', f.node, diagnostic('secure_content'));
      }
      const { page, after } = await this.readResultPage(f, value?.snapshot ?? value, guard, observe);
      const { snapshot, app, semanticOnly, tutorial, dialogWindow } = page;
      guard();
      if (!value?.requiresReobserve) {
        const before = f.before;
        let pixels;
        if (after) {
          pixels = f.pixels;
          pixels.bindTargets(snapshot.nodes, before, after);
          // As in watch(): verified clock motion alone doesn't hide the frame.
          if (after.signature !== before.signature && !pixels.check(after, 'mobileResult.frame'))
            this.logProtection(app, diagnostic('frame_changed'));
          else if (f.observing && !semanticOnly) {
            const frame = await this.device.privateScreenshot(guard, after);
            guard();
            this.frame = { ...frame, app, tutorial, dialogWindow, systemBars: page.systemBars,
              coverage: page.coverage, pixels: completionPixels(after, page), displayFrameId: randomUUID() };
            delete this.task.needsFreshFrame;
          }
        }
        this.observation = { node: f.node, runId: f.runId, snapshot, semanticOnly, tutorial, dialogWindow, keyboardVisible: page.keyboardVisible, systemBars: page.systemBars, settingsUptime: page.settingsUptime, activeUptime: page.activeUptime,
          nativeSnapshotId: f.node !== this.device.nodeId || pixels?.valid ? snapshot.snapshotId : undefined, pixels };
        this.completionObservation = { observed: this.observation, unproven: new Map() };
        if (this.debugDir) {
          this.observation.debugObservedAt = performance.now();
          if (!after && f.pixels) this.observation.debugUnboundPixels = {
            ...f.pixels.debugComparison(), unavailable: 'mobileResult.missingAfterTreeFrame' };
        }
      }
      this.task.current = value?.outcome ? '已执行一步，请核实结果' : '查看平板界面';
      this.event('progress');
      // Only reconstruct known result fields. Never forward raw errors or duplicate unfiltered text blocks.
      const details = value?.outcome ? { outcome: { code: value.outcome.code }, snapshot,
        requiresReobserve: value.requiresReobserve === true } : snapshot;
      const content = [{ type: 'text', text: JSON.stringify(details) }];
      if (tutorial || semanticOnly) content.push({ type: 'text', text: (tutorial ? tutorialHint : '') +
        (semanticOnly ? frameHint(page) : '') });
      // A new tree or a panel frame cannot replace the last image delivered to the assistant.
      if (this.frame) {
        content.push({ type: 'image', mimeType: 'image/' + this.frame.format, data: this.frame.base64 });
        this.task.observedImage = { signature: this.frame.signature, pixels: this.frame.pixels };
      } else if (f.node === this.device.nodeId && f.before) {
        checkCompletionImage(this.task.observedImage, f.before);
        checkCompletionImage(this.task.observedImage, after);
      }
      return { content, details };
    } finally { this.clearFlight(f); }
  }
  selectOther(id) {
    this.lockAgent();
    if (this.task.otherNode === id) return this.status();
    requirePhone(!this.busy, '平板正在操作', 'TASK_BUSY');
    this.resetAccess('selectOther');
    this.task.otherNode = id;
    this.event('control');
    return this.status();
  }
  async inspectScreen(raw, node, guard, observe, staleForeground) {
    for (let attempt = 0; ; attempt++) {
      guard();
      if (this.debugDir) this.debugRaw = node === this.device.nodeId ? raw : undefined;
      const page = await this.classifyScreen(raw, node, guard);
      guard();
      this.setObservedApp(page.retryForeground ?? page.app, node);
      const missingPackage = page.diagnostic?.rule === 'missing_package' &&
        (raw?.package == null || typeof raw.package === 'string' && !raw.package.trim());
      if (!page.retryForeground && !missingPackage) return page;
      // During an app switch the root can be anonymous or still belong to the launcher.
      // Refresh only the observation, within one retry budget for the whole transition.
      if (!observe || attempt === 3) {
        if (missingPackage) return page;
        this.logProtection(page.retryForeground, diagnostic('foreground_snapshot_pending'));
        staleForeground?.(raw, page.retryForeground);
        throw new PhoneError('前台应用已切换到 ' + page.retryForeground + '，无障碍快照尚未同步，请重新 observe', { code: 'FRAME_HIDDEN' });
      }
      await pause(150 * (attempt + 1), undefined, { signal: this.task.life.signal });
      guard();
      raw = await observe();
    }
  }
  async classifyScreen(raw, node, guard) {
    guard();
    let page = inspectSnapshot(raw);
    if (page.app === '当前应用' || page.sensitive && page.sensitive !== 'review') return page;
    // Only the dedicated device exposes its package resolver and visible windows.
    const coverage = snapshotCoverage(page.snapshot);
    const { privateSource, sourceApp, retryForeground, dialogWindow, tutorial, tutorialOwner, semanticOnly, keyboardVisible, systemBars, settingsUptime, activeUptime } = node === this.device.nodeId ? await this.device.screenContext(page.app, guard, page.tutorial, page.snapshot, coverage) :
      { privateSource: page.app !== 'com.android.settings' && !isHome(page.app) && 'unverified_external_source' };
    guard();
    if (retryForeground) return { retryForeground };
    if (privateSource) return { sensitive: sourceReason(privateSource), app: sourceApp ?? page.app, diagnostic: diagnostic(privateSource) };
    if (page.sensitive) return page;
    if (tutorialOwner === page.app && !page.tutorial) {
      page = inspectSnapshot(raw, true);
      if (page.sensitive) return page;
    }
    if (page.diagnostic) this.logProtection(page.app, page.diagnostic);
    else if (this.debugDir && semanticOnly) this.logProtection(page.app, diagnostic(keyboardVisible ? 'keyboard_visible' : 'unverified_window_pixels'));
    if (page.withholdWidgetText) throw new PhoneError('桌面文字含疑似短码或无法完整核验，已隐藏本次画面和文字。可刷新或在任务面板接管查看', { code: 'FRAME_HIDDEN' });
    return { ...page, tutorial, semanticOnly: semanticOnly || page.semanticOnly, keyboardVisible, dialogWindow, systemBars, settingsUptime, activeUptime, coverage };
  }
  async checkFrameSource(frame, guard) {
    const { privateSource, sourceApp, retryForeground, semanticOnly, tutorial, dialogWindow, systemBars } = await this.device.screenContext(
      frame.app, guard, !!frame.tutorial, undefined, frame.coverage);
    guard();
    if (privateSource) {
      this.setObservedApp(sourceApp ?? frame.app, this.device.nodeId);
      this.stopViewing(this.task.app, sourceReason(privateSource), this.device.nodeId, diagnostic(privateSource));
    }
    if (retryForeground || semanticOnly || tutorial !== frame.tutorial || Boolean(dialogWindow) !== Boolean(frame.dialogWindow) ||
        !isDeepStrictEqual(frame.systemBars, systemBars)) {
      this.frame = undefined;
      return false;
    }
    return true;
  }
  async refreshObservation(node, guard, observe, caller, sample) {
    const previous = this.observation?.node === node ? this.observation : undefined;
    const candidate = this.completionObservation?.observed.node === node ? this.completionObservation : undefined;
    const nativeBeforeRefresh = previous?.nativeSnapshotId ?? null;
    // Even a lost RPC response may have replaced Android's generation. Require a
    // fresh checked tree before dispatch until we know the current native ID.
    if (previous) previous.nativeSnapshotId = undefined;
    const raw = await observe();
    let page;
    try { page = await this.inspectScreen(raw, node, guard, observe); }
    catch (error) {
      // A known foreground mismatch or withheld tree is not a transport failure.
      if (error.clientCode === 'FRAME_HIDDEN' && (previous || candidate) && this.observation === previous)
        this.clearObservation(caller + '.refreshObservation.frameHidden', () => ({ nativeBeforeRefresh,
          refreshedSnapshotId: this.debugRaw?.snapshotId ?? null,
          treeDifferences: Array.isArray(this.debugRaw?.nodes) ? debugTreeDiff(previous, { snapshot: this.debugRaw }) : null }));
      throw error;
    }
    guard();
    if (page.sensitive) this.stopViewing(page.app, page.sensitive, node, page.diagnostic);
    if (previous && this.observation === previous) {
      const comparison = this.debugDir ? {} : undefined;
      const clocks = changedClocks(previous, page, comparison);
      if (!clocks) this.clearObservation(caller + '.refreshObservation.changedClocks', () => ({
        comparison, nativeBeforeRefresh, refreshedSnapshotId: page.snapshot.snapshotId, treeDifferences: debugTreeDiff(previous, page),
        pixels: comparison.check === 'changedClocks.covers' || !previous.pixels?.valid ? previous.pixels?.debugComparison() ?? null : null }));
      else {
        // A panel has no action target. Remember clock changes against the
        // assistant's original tree until the eventual receiver is known.
        for (const clock of clocks) (previous.panelClocks ??= new Set()).add(clock);
        if (this.debugDir && clocks.length && node === this.device.nodeId) {
          const changes = debugTreeDiff(previous, page);
          for (const clock of clocks)
            (previous.debugPanelClocks ??= new Map()).set(clock.ref, changes.filter(d => d.ref === clock.ref));
        }
        if (!previous.panelClocks?.size && (node !== this.device.nodeId || previous.pixels?.valid))
          previous.nativeSnapshotId = page.snapshot.snapshotId;
      }
    }
    if (candidate) {
      candidate.stale ||= !checkCompletionTree(candidate, page, sample);
      this.completionObservation = candidate;
    }
    return page;
  }
  async completionFrame(check) {
    const candidate = this.completionObservation;
    requirePhone(candidate, '请先用 vivic_tablet 的 observe 读取并核实当前结果，再调用 finish');
    const { observed, unproven } = candidate;
    const dedicated = observed.node === this.device.nodeId;
    const image = dedicated && this.task.observedImage;
    this.frame = undefined;
    const rpc = (method, params) => this.rpc(method, params, this.task.life.signal);
    const observe = () => this.nodeValue(rpc, observed.node, 'mobile.ui.observe', {}, check);
    const read = async sample => {
      const page = await this.refreshObservation(observed.node, check, observe, 'completionFrame', sample);
      requirePhone(!candidate.stale && this.completionObservation === candidate, finishChanged);
      checkCompletionImage(image, sample);
      return page;
    };
    const capture = () => this.device.captureScreen(check).catch(() => undefined);
    let before = dedicated && await capture();
    let page = await read(before);
    if (candidate.changed && observed.pixels) requirePhone(observed.pixels.sameDimensions(before), finishChanged);
    if (unproven.size) {
      requirePhone(dedicated && before, finishChanged);
      const first = page;
      // An initial-to-current difference may just be a new static message.
      // Require an independent tick in both the same field and its own pixels.
      const signal = AbortSignal.any([this.task.life.signal, this.device.life.signal]);
      const sample = await this.device.sampleObservation(check, signal, {}).catch(() => undefined);
      check();
      requirePhone(sample && sample.before.width === before.width && sample.before.height === before.height, finishChanged);
      before = sample.before;
      page = await read(before);
      for (const { index, field } of unproven.values()) {
        const original = observed.snapshot.nodes[index];
        const firstValue = first.snapshot.nodes[index][field], latestValue = page.snapshot.nodes[index][field];
        requirePhone(firstValue !== original[field] && latestValue !== original[field] && firstValue !== latestValue &&
          sample.pixels.sampledTextMotion(original.bounds), finishChanged);
      }
    }
    // Only a tree-only completion can use the verified timer exception.
    if (candidate.changed || !before || this.task.needsFreshFrame) {
      requirePhone(!image, finishImageChanged);
      return;
    }
    if (page.semanticOnly && !image) return;
    const after = await capture();
    check();
    if (!page.semanticOnly) requirePhone(await this.checkFrameSource(page, check), finishChanged);
    checkCompletionImage(image, after);
    requirePhone(!image?.changed, finishImageChanged);
    if (page.semanticOnly || before.signature !== after?.signature) return;
    const frame = await this.device.privateScreenshot(check, after).catch(() => undefined);
    check();
    if (frame) return publicFrame({ ...frame, displayFrameId: randomUUID() });
  }
  taskAction(ctx, p, guard = () => {}) {
    guard();
    const owner = this.directOwner(ctx);
    if (!owner) {
      requirePhone(this.isWake(ctx) && p.action !== 'begin' && (!p.taskId || p.taskId === this.task.id),
        '只允许所有者发起任务；唤醒轮次只能继续原任务', 'FORBIDDEN');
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
    const requestUser = p.action === 'request_user';
    const inferTask = p.taskId === undefined && ['request_user', 'progress', 'finish'].includes(p.action);
    if (!inferTask) requirePhone(p.taskId, '请指定原任务：先调用 vivic_phone_task 的 status 取得 taskId');
    const t = this.find(ctx, p.taskId, p.action !== 'status');
    requirePhone(!owner || resolveOwner(t.ownerId, ctx), '当前账户无权访问原任务', 'FORBIDDEN');
    if (p.action === 'status') {
      if (t.phase === 'running' && t.owner === 'agent' && ctx.runId) t.retiredRuns.add(ctx.runId);
      return this.status(t);
    }
    requirePhone(ctx.runId, '缺少原对话运行');
    if (inferTask) requirePhone(t.retiredRuns.has(ctx.runId) || this.isWake(ctx),
      '请先在原对话调用 vivic_phone_task 的 status，带返回的 taskId 重试 ' + p.action);
    // The screen guard may already have handed off during the previous act.
    // Acknowledge that handoff without replacing its reason, card, or exclusive viewer.
    if (requestUser && t.owner !== 'agent') return this.status(t);
    this.lockAgent();
    if (this.finishRunId !== ctx.runId) this.finishRunId = undefined;
    t.runId = ctx.runId;
    t.retiredRuns.add(ctx.runId);
    this.touch();
    switch (p.action) {
      case 'progress':
        requirePhone(Number.isInteger(p.completed) && p.completed >= t.completed && p.completed <= t.plan.length,
          '计划共 ' + t.plan.length + ' 步，已记录 ' + t.completed + ' 步。请将 completed 填为 ' +
          t.completed + ' 至 ' + t.plan.length + ' 之间的累计完成步数（整数），再调用 progress');
        t.current = line(p.current, 160, 'current');
        t.completed = p.completed;
        this.event('progress');
        break;
      case 'request_user': {
        requirePhone(reasons.includes(p.reason), 'request_user 的 reason 须为 ' + reasons.join('、'));
        if (p.reason === 'review') {
          const o = this.observation;
          const sameRun = o?.runId === ctx.runId;
          const current = sameRun && o.nativeSnapshotId && (o.node !== this.device.nodeId || o.pixels?.valid) && p.snapshotId === o.snapshot.snapshotId;
          const action = { type: 'activate', ref: p.ref };
          const instruction = pressInstruction(action, current ? o.snapshot : undefined);
          const target = this.debugDir && o?.node === this.device.nodeId && p.ref ?
            debugTarget(action, current ? o.snapshot : undefined, this.debugRaw) : null;
          this.protect(sameRun ? o.snapshot.package : line(p.app), 'review', sameRun ? o.node : this.device.nodeId,
            diagnostic('agent_requested_review', current && o.snapshot.nodes.find(n => n.ref === p.ref)), instruction, target);
        } else this.protect(line(p.app), p.reason, this.observation?.node ?? this.device.nodeId,
          diagnostic('agent_requested_' + p.reason));
        break;
      }
      case 'finish': {
        requirePhone(t.completed === t.plan.length, '已记录 ' + t.completed + '/' + t.plan.length +
          ' 步。请完成剩余步骤，并用 progress 将 completed 更新到 ' + t.plan.length + '，再调用 finish');
        const summary = line(p.summary, 320, 'summary');
        this.finishRunId = ctx.runId;
        const epoch = this.epoch;
        const current = () => {
          guard();
          requirePhone(this.epoch === epoch, '操作已中断');
          requirePhone(owner || this.isWake(ctx), '本任务的唤醒授权已失效');
        };
        return this.afterPanel(async () => {
          current();
          const frame = await this.exclusive(check => this.completionFrame(check), current);
          current();
          if (frame) t.finalFrame = frame;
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
    requirePhone(t?.phase === 'running', '虚拟平板尚未启用或任务已结束', 'TASK_NOT_ACTIVE');
    requirePhone(!this.controller || this.controller.conn === conn, '虚拟平板正在由另一连接独占', 'TASK_BUSY');
    if (t.owner === 'waiting_user' || interventionId !== undefined)
      requirePhone(t.intervention && t.intervention.id === interventionId, '介入入口已失效', 'TAKEOVER_EXPIRED');
    const owner = t.owner === 'waiting_user' ? 'waiting_user' : 'user';
    this.logProtection(this.observation?.snapshot.package ?? t.app, diagnostic('user_takeover'));
    this.resetAccess('take');
    delete t.otherNode;
    this.controller = { conn, token: randomUUID() };
    t.owner = owner;
    this.touch();
    this.event('control');
    return this.controller.token;
  }
  checkController(token) {
    requirePhone(this.controller?.token && this.controller.token === token && this.task?.phase === 'running', '接管入口已失效', 'TAKEOVER_EXPIRED');
  }
  disconnect(conn) {
    if (this.controller?.conn !== conn) return;
    this.resetAccess('disconnect'); // Remain user/waiting_user until an explicit return.
    this.event('control');
  }
  release(conn, interventionId, safeToResume) {
    requirePhone(this.controller?.conn === conn, '请在独占连接中确认画面可交还', 'TAKEOVER_EXPIRED');
    requirePhone(safeToResume === true, '请在独占连接中确认画面可交还');
    const t = this.task;
    requirePhone(t.owner === 'user' ? !interventionId : interventionId && interventionId === t.intervention?.id, '介入入口已失效', 'TAKEOVER_EXPIRED');
    this.resetAccess('release');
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
    requirePhone(this.controller.frame && p.displayFrameId === this.controller.frame.displayFrameId, '请刷新虚拟平板画面', 'STALE_FRAME_ID');
    const expected = this.controller.frame.signature;
    const action = privateStep(p, this.controller.frame);
    this.controller.frame = undefined;
    return this.exclusive(async guard => {
      const current = await this.device.frameSignature(guard);
      guard();
      requirePhone(current === expected, '平板画面已变化，请刷新后再操作', 'STALE_FRAME_ID');
      await this.device.privatePerform(action, guard);
      return { ok: true };
    }, check);
  }
  watch(check, rpc) {
    this.lockAgent('平板已转由用户控制，普通实时画面已暂停，请在任务卡中打开独占画面');
    requirePhone(!this.panelWaiters && !this.mobileFlight && !(this.deviceWork && !this.panelRead),
      '助手正在操作虚拟平板，请跳过本次刷新，稍后再看画面', 'TASK_BUSY');
    requirePhone(!this.panelRead, '上一帧仍在刷新，请稍后再试', 'TASK_BUSY');
    const read = this.exclusive(async guard => {
      const before = await this.device.captureScreen(guard);
      guard();
      const image = this.task.observedImage;
      const pixels = this.observation?.pixels; // External nodes have no dedicated-screen samples.
      pixels?.check(before, 'watch.beforeTree');
      checkCompletionImage(image, before);
      if (this.frame?.signature === before.signature) {
        const frame = this.frame;
        if (await this.checkFrameSource(frame, guard)) return publicFrame(frame);
      }
      this.frame = undefined;
      const observe = () => this.nodeValue(rpc, this.device.nodeId, 'mobile.ui.observe', {}, guard, 4000);
      const s = await this.refreshObservation(this.device.nodeId, guard, observe, 'watch', before);
      requirePhone(!s.semanticOnly, frameHint(s) + (s.tutorial ? tutorialHint : ''), 'FRAME_HIDDEN');
      const after = await this.device.captureScreen(guard);
      guard();
      // Changes confined to the clock areas verified against the assistant's
      // still-current tree, or against the tree read between these two
      // captures (a ticking second hand), don't hide the live view.
      const refresh = refreshPixels(before, s);
      const verified = pixels?.check(after, 'watch.afterTree') && this.observation?.pixels === pixels ||
        refresh.check(after, 'watch.refreshTree');
      checkCompletionImage(image, after);
      if (!verified) {
        this.logProtection(s.app, diagnostic('frame_changed'));
        throw new PhoneError('画面正在变化，请刷新', { code: 'FRAME_HIDDEN' });
      }
      const frame = await this.device.privateScreenshot(guard, after);
      guard();
      this.frame = { ...frame, app: s.app, tutorial: s.tutorial, dialogWindow: s.dialogWindow, systemBars: s.systemBars,
        coverage: s.coverage, pixels: completionPixels(after, s), displayFrameId: randomUUID() };
      return publicFrame(this.frame);
    }, check);
    this.panelRead = read;
    return read.finally(() => { if (this.panelRead === read) this.panelRead = undefined; });
  }
  cancelTask(conn, challenge) {
    if (challenge === undefined) {
      this.cancel = { conn, token: randomUUID(), expires: Date.now() + 60000 };
      return { confirmationRequired: true, challenge: this.cancel.token };
    }
    requirePhone(this.cancel?.conn === conn && this.cancel.token === challenge && this.cancel.expires >= Date.now(), '取消确认已失效', 'CONFIRMATION_EXPIRED');
    this.end('cancelled');
    return this.status();
  }
  end(phase) {
    this.resetAccess('end');
    delete this.task.observedImage;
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
