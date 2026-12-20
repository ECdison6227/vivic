import { HomeError } from './protocol.js';

const sensitiveUrl = /login|signin|sign-in|passport|oauth|auth|captcha|verify|2fa|checkout|pay|password|reset-password|bank|wallet|transfer|webmail|inbox/i;
const loopbackHosts = new Set(['127.0.0.1', '::1', '[::1]', 'localhost']);
const annotationKinds = new Set(['circle', 'arrow', 'callout']);
const inUnitRange = v => Number.isFinite(v) && v >= 0 && v <= 1;

function isSensitiveSession(session) {
  return Boolean(
    session.dialog ||
    sensitiveUrl.test(session.url ?? '') ||
    session.pageState?.() === 'login_required' ||
    session.pendingConfirmation?.risk === 'manual_only',
  );
}

function validateAnnotations(raw) {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 6) return null;
  const cleaned = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const id = typeof item.id === 'string' && item.id.trim() ? item.id.trim().slice(0, 64) : `vg-${i + 1}`;
    const kind = item.kind ?? 'circle';
    if (!annotationKinds.has(kind)) return null;
    if (![item.x, item.y, item.w, item.h].every(inUnitRange) || item.w <= 0 || item.h <= 0) return null;
    if (item.x + item.w > 1.001 || item.y + item.h > 1.001) return null;
    const label = item.label === undefined ? '' : item.label;
    if (typeof label !== 'string' || label.trim().length > 40) return null;
    const ttlMs = item.ttlMs === undefined ? 5000 : item.ttlMs;
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 500 || ttlMs > 15000) return null;
    cleaned.push({
      id,
      kind,
      x: item.x,
      y: item.y,
      w: Math.min(item.w, 1 - item.x),
      h: Math.min(item.h, 1 - item.y),
      label: label.trim(),
      ttlMs,
    });
  }
  return cleaned;
}

/**
 * Local-first visual guidance orchestrator for TV browser companionship.
 * Strictly visual-only: paints temporary explanatory annotations via `setAnnotations`,
 * NEVER invokes `input()`, `takeover()`, or confirmation approval.
 */
export class BrowserVisionGuide {
  inFlight = new Map();
  rateWindows = new Map();
  requestSeq = 0;

  constructor({ handoff, visionProvider, timeoutMs = 4000, minIntervalMs = 0, maxPerMinute = 0, now = Date.now }) {
    if (!handoff || typeof visionProvider !== 'function') {
      throw new HomeError('INVALID_REQUEST', '视觉引导器缺少 handoff 或 visionProvider');
    }
    this.handoff = handoff;
    this.visionProvider = visionProvider;
    this.timeoutMs = timeoutMs;
    this.minIntervalMs = minIntervalMs;
    this.maxPerMinute = maxPerMinute;
    this.now = now;
    this.unsubPreempt = handoff.onPreempt?.(ev => this.cancel(ev.targetId, 'preempted'));
    this.unsubLifecycle = handoff.onLifecycle?.(ev => this.cancel(ev.targetId, ev.reason || 'page_changed'));
  }

  cancel(targetId, reason = 'cancelled') {
    const current = this.inFlight.get(targetId);
    if (current) {
      current.cancelReason = reason;
      current.controller.abort(reason);
      this.inFlight.delete(targetId);
    }
    this.handoff.clearAnnotations(targetId);
  }

  cancelByDevice(deviceId, reason = 'revoked') {
    if (!deviceId) return;
    for (const [targetId, state] of [...this.inFlight.entries()]) {
      if (state.deviceId === deviceId) this.cancel(targetId, reason);
    }
  }

  close() {
    for (const targetId of [...this.inFlight.keys()]) this.cancel(targetId, 'closed');
    this.rateWindows.clear();
    this.unsubPreempt?.();
    this.unsubPreempt = undefined;
    this.unsubLifecycle?.();
    this.unsubLifecycle = undefined;
  }

  #checkRateLimit(key) {
    if (this.minIntervalMs <= 0 && this.maxPerMinute <= 0) return '';
    const t = this.now();
    for (const [k, list] of this.rateWindows) {
      if (!list.length || list.at(-1) <= t - 60_000) this.rateWindows.delete(k);
    }
    const recent = (this.rateWindows.get(key) ?? []).filter(ts => ts > t - 60_000);
    if (this.minIntervalMs > 0 && recent.length > 0 && t - recent.at(-1) < this.minIntervalMs) {
      return '请稍等片刻再重新看图，避免频繁触发视觉定位';
    }
    if (this.maxPerMinute > 0 && recent.length >= this.maxPerMinute) {
      return '本分钟看图次数已达上限，请稍后再试或按方向键手动接管';
    }
    recent.push(t);
    this.rateWindows.set(key, recent);
    return '';
  }

  async ask(targetId, rawQuestion, opts = {}) {
    const question = typeof rawQuestion === 'string' ? rawQuestion.trim() : '';
    if (!question || question.length > 200) {
      throw new HomeError('INVALID_REQUEST', '提问内容无效');
    }
    const session = this.handoff.sessions.get(targetId);
    if (!session || session.closed || !session.latest) {
      return {
        ok: false,
        error: 'NO_BROWSER_PAGE',
        annotations: [],
        spokenSummary: '当前没有可查看的浏览器画面',
      };
    }

    // Hard privacy gate (layer 1): sensitive session/URL/dialog NEVER invoke visionProvider.
    if (isSensitiveSession(session)) {
      this.cancel(targetId, 'sensitive_page');
      return {
        ok: false,
        blocked: 'sensitive_page',
        annotations: [],
        spokenSummary: '识别到登录、密码、验证码或支付类页面，已停止上传画面，请人工处理',
      };
    }

    // Hard control boundary: while user owns control, AI does not annotate or interfere.
    if (session.ownerMode !== 'ai' || session.grant) {
      return {
        ok: false,
        blocked: 'user_in_control',
        annotations: [],
        spokenSummary: '当前由你接管，AI 已停手',
      };
    }

    // Hard frame-to-page binding: refuse to upload a screenshot captured BEFORE a navigation.
    if (session.latestFrameNavEpoch !== session.navEpoch || session.latestFrameUrl !== session.url) {
      this.handoff.clearAnnotations(targetId);
      return {
        ok: false,
        discarded: 'stale_frame',
        annotations: [],
        spokenSummary: '页面刚切换、新画面尚未到达，已暂停本次看图，请稍候再试',
      };
    }

    const rateKey = `${opts.deviceId ?? 'local'}:${targetId}`;
    const rateMsg = this.#checkRateLimit(rateKey);
    if (rateMsg) {
      return {
        ok: false,
        error: 'RATE_LIMITED',
        annotations: [],
        spokenSummary: rateMsg,
      };
    }

    // Supersede any earlier in-flight question and wipe stale circles before capturing baseline.
    this.cancel(targetId, 'superseded');
    this.handoff.clearAnnotations(targetId);

    const reqId = ++this.requestSeq;
    const controller = new AbortController();
    const state = { reqId, controller, cancelReason: '', deviceId: opts.deviceId ?? '' };
    this.inFlight.set(targetId, state);

    const startEpoch = session.epoch;
    const startUrl = session.url;
    const startScrollX = session.latest.scrollOffsetX ?? 0;
    const startScrollY = session.latest.scrollOffsetY ?? 0;
    const startSeq = session.seq ?? 0;
    const jpegBase64 = session.latest.jpegBase64;
    const title = session.title ?? '';

    // Hard privacy gate (layer 2, fail-closed): dedicated unfiltered DOM/ShadowDOM/iframe sensitivity scan.
    const sensitivity = typeof session.inspectSensitivity === 'function'
      ? await session.inspectSensitivity()
      : { ok: false, sensitive: true, reason: 'dom_check_unavailable' };
    if (this.inFlight.get(targetId) !== state || controller.signal.aborted) {
      return {
        ok: false,
        discarded: state.cancelReason || 'superseded',
        annotations: [],
        spokenSummary: '已取消旧问题分析',
      };
    }
    if (!sensitivity.ok || sensitivity.sensitive) {
      if (this.inFlight.get(targetId) === state) this.inFlight.delete(targetId);
      this.handoff.clearAnnotations(targetId);
      return {
        ok: false,
        blocked: 'sensitive_page',
        annotations: [],
        spokenSummary: sensitivity.ok
          ? '识别到登录、密码、验证码或支付表单页，已停止上传画面，请人工处理'
          : '页面安全检查暂未通过，为保护隐私已暂停上传画面，请稍候再试或按方向键接管',
      };
    }

    const elements = await session.queryInteractiveElements().catch(() => []);
    if (this.inFlight.get(targetId) !== state || controller.signal.aborted) {
      return {
        ok: false,
        discarded: state.cancelReason || 'superseded',
        annotations: [],
        spokenSummary: '已取消旧问题分析',
      };
    }
    // Hard privacy gate (layer 3): belt-and-suspenders check on interactive elements list.
    if (Array.isArray(elements) && elements.some(el => el?.risk === 'manual_only')) {
      if (this.inFlight.get(targetId) === state) this.inFlight.delete(targetId);
      this.handoff.clearAnnotations(targetId);
      return {
        ok: false,
        blocked: 'sensitive_page',
        annotations: [],
        spokenSummary: '识别到登录、密码、验证码或支付表单页，已停止上传画面，请人工处理',
      };
    }
    // Re-check session hasn't transitioned while querying read-only DOM elements.
    const preGuard = this.#checkAnchor(session, startEpoch, startUrl, startScrollX, startScrollY, startSeq);
    if (preGuard) {
      if (this.inFlight.get(targetId) === state) this.inFlight.delete(targetId);
      return { ok: false, discarded: preGuard, annotations: [], spokenSummary: '画面已变化，已取消本次标注' };
    }

    let timer;
    let timedOut = false;
    let result;
    try {
      const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          controller.abort('timeout');
          reject(new Error('VISION_TIMEOUT'));
        }, this.timeoutMs);
        timer.unref?.();
      });
      result = await Promise.race([
        Promise.resolve().then(() => this.visionProvider({
          question,
          targetId,
          frameSeq: startSeq,
          epoch: startEpoch,
          url: startUrl,
          title,
          jpegBase64,
          elements,
          signal: controller.signal,
        })),
        timeoutPromise,
      ]);
    } catch {
      if (this.inFlight.get(targetId) === state) this.inFlight.delete(targetId);
      if (state.cancelReason && !timedOut) {
        return {
          ok: false,
          discarded: state.cancelReason,
          annotations: [],
          spokenSummary: '已中断本次画面分析',
        };
      }
      return {
        ok: false,
        error: timedOut ? 'VISION_TIMEOUT' : 'VISION_UNAVAILABLE',
        annotations: [],
        spokenSummary: '暂时未能定位画面目标，未执行任何页面操作，可按方向键自行接管',
      };
    } finally {
      clearTimeout(timer);
    }

    if (this.inFlight.get(targetId) !== state || controller.signal.aborted) {
      return {
        ok: false,
        discarded: state.cancelReason || 'superseded',
        annotations: [],
        spokenSummary: '已忽略过期或被新问题取代的分析结果',
      };
    }
    this.inFlight.delete(targetId);

    // Reject if vision provider returned coordinates computed from an older frame.
    if (result?.frameSeq !== undefined && (!Number.isSafeInteger(result.frameSeq) || result.frameSeq !== session.seq)) {
      return {
        ok: false,
        discarded: 'stale_frame',
        annotations: [],
        spokenSummary: '分析结果基于旧画面帧，已丢弃以免错位标注',
      };
    }

    const postGuard = this.#checkAnchor(session, startEpoch, startUrl, startScrollX, startScrollY, startSeq);
    if (postGuard) {
      return {
        ok: false,
        discarded: postGuard,
        annotations: [],
        spokenSummary: '画面或控制权已变化，已丢弃迟到标注且未操作页面',
      };
    }

    const validated = validateAnnotations(result?.annotations);
    if (!validated) {
      return {
        ok: false,
        error: 'VISION_INVALID',
        annotations: [],
        spokenSummary: '视觉定位结果格式无效，未绘制标注且未操作页面',
      };
    }

    const applied = this.handoff.setAnnotations(targetId, validated);
    const spokenSummary = typeof result?.spokenSummary === 'string' && result.spokenSummary.trim()
      ? result.spokenSummary.trim().slice(0, 120)
      : (applied[0]?.label ? `已在画面标出：${applied[0].label}` : '已在画面标出参考位置');

    return {
      ok: true,
      targetId,
      frameSeq: session.seq,
      epoch: session.epoch,
      spokenSummary,
      annotations: applied,
      visualOnly: true,
    };
  }

  #checkAnchor(session, startEpoch, startUrl, startScrollX, startScrollY, startSeq) {
    if (session.closed || !session.latest) return 'session_closed';
    if (session.epoch !== startEpoch || session.ownerMode !== 'ai' || session.grant) return 'preempted';
    if (isSensitiveSession(session)) return 'sensitive_page';
    if (session.url !== startUrl) return 'page_changed';
    const curX = session.latest.scrollOffsetX ?? 0;
    const curY = session.latest.scrollOffsetY ?? 0;
    if (Math.abs(curX - startScrollX) > 2 || Math.abs(curY - startScrollY) > 2) return 'scrolled';
    if ((session.seq ?? 0) !== startSeq) return 'stale_frame';
    return '';
  }
}

/**
 * Coordinates existing VivicVoiceBridge (TTS/barge-in), BrowserHandoff (takeover/annotations/lifecycle),
 * and BrowserVisionGuide (visual-only circle/callout) under a single monotonic turn/epoch fence.
 * Strictly local coordination: NEVER touches auth/gateway permissions or sends browser input actions.
 */
export class BrowserVoiceCoordinator {
  turnSeq = 0;
  lastFeedback = '';
  voiceConnected = true;
  timeline = [];

  constructor({ handoff, visionGuide, voiceBridge, targetId, now = Date.now }) {
    if (!handoff || !visionGuide || !targetId) {
      throw new HomeError('INVALID_REQUEST', '协调器缺少必要依赖');
    }
    this.handoff = handoff;
    this.visionGuide = visionGuide;
    this.voiceBridge = voiceBridge ?? null;
    this.targetId = targetId;
    this.now = now;
    this.unsubPreempt = handoff.onPreempt?.(ev => {
      if (ev.targetId !== this.targetId) return;
      this.interrupt('remote_takeover', '你已接管，已停止语音播报并清空旧标注');
    });
    this.unsubLifecycle = handoff.onLifecycle?.(ev => {
      if (ev.targetId !== this.targetId) return;
      const reason = ev.reason || 'page_changed';
      const msg = reason === 'disconnected'
        ? '浏览器画面连接已断开，已停止播报并清空标注，重连后可继续提问'
        : reason === 'dialog_opened'
          ? '页面弹出系统确认框，已停止播报并清空标注，请先核对画面'
          : '页面已切换，已停止旧播报并清空过期标注';
      this.interrupt(reason, msg);
    });
  }

  record(event, detail = '') {
    const session = this.handoff.sessions.get(this.targetId);
    const annotations = session && !session.closed ? session.activeAnnotations().length : 0;
    const speaking = Boolean(this.voiceBridge?.output?.active && !this.voiceBridge.output.active.stopped);
    this.timeline.push({
      seq: this.timeline.length + 1,
      atMs: this.now(),
      turn: this.turnSeq,
      epoch: session?.epoch ?? null,
      event,
      detail,
      annotations,
      speaking,
    });
  }

  interrupt(reason, feedback) {
    this.turnSeq += 1;
    this.visionGuide.cancel(this.targetId, reason);
    this.handoff.clearAnnotations(this.targetId);
    if (this.voiceBridge?.isConnected?.()) {
      this.voiceBridge.handleBargeIn();
    } else if (this.voiceBridge?.output) {
      this.voiceBridge.output.interrupt();
    }
    if (feedback) this.lastFeedback = feedback;
    this.record(`interrupt:${reason}`, feedback ?? '');
    return this.turnSeq;
  }

  /**
   * Wire directly into VivicVoiceBridge's existing request.onEvent callback.
   * No new voice wire protocol invented.
   */
  onVoiceEvent(ev) {
    if (!ev || typeof ev !== 'object') return;
    if (ev.type === 'input_audio_buffer.speech_started') {
      this.interrupt('user_speech', '检测到你开口说话，已停止旧播报并清空旧标注');
      return;
    }
    const session = this.handoff.sessions.get(this.targetId);
    if ((ev.type === 'response.created' || ev.type === 'response.audio.delta') &&
        (session?.ownerMode === 'user' || session?.grant || !this.voiceConnected)) {
      this.voiceBridge?.handleBargeIn?.();
      this.record('voice:blocked_stale_output', ev.responseId ?? '');
      return;
    }
    if (ev.type === 'response.audio.delta') {
      this.record('voice:audio_delta', ev.responseId ?? '');
    } else if (ev.type === 'response.cancelled') {
      this.record('voice:cancelled', ev.responseId ?? '');
    }
  }

  /** Wire directly into VivicVoiceBridge's existing request.onError / request.onClose callbacks. */
  onVoiceDisconnect(reason = 'voice_disconnected') {
    if (!this.voiceConnected) return;
    this.voiceConnected = false;
    this.interrupt(reason, '语音连接已断开，已停止播报并清空标注，重连后可继续下一轮');
  }

  rebindVoiceBridge(nextBridge) {
    this.voiceBridge = nextBridge;
    this.voiceConnected = Boolean(nextBridge?.isConnected?.() ?? true);
    this.lastFeedback = '语音连接已恢复，可以开始下一轮提问';
    this.record('recover:voice_rebound', this.lastFeedback);
  }

  rebindTarget(nextTargetId) {
    this.targetId = nextTargetId;
    this.lastFeedback = '浏览器画面已恢复，可以开始下一轮提问';
    this.record('recover:browser_rebound', nextTargetId);
  }

  /**
   * Runs one coordinated turn: visual guidance (circle + short text) -> guarded TTS emission.
   * If interrupted, disconnected, or page changed mid-flight, returns honestly without leaking
   * old annotations or old TTS output.
   */
  async runTurn(question, emitTts) {
    const turn = ++this.turnSeq;
    const session = this.handoff.sessions.get(this.targetId);
    const startEpoch = session?.epoch ?? null;
    this.record('turn:start', question);

    if (!this.voiceConnected) {
      this.lastFeedback = '语音连接未就绪，请先恢复连接后再提问';
      this.record('turn:blocked', 'voice_disconnected');
      return { ok: false, turn, error: 'VOICE_DISCONNECTED', feedback: this.lastFeedback };
    }

    const vision = await this.visionGuide.ask(this.targetId, question);
    const liveSession = this.handoff.sessions.get(this.targetId);
    if (this.turnSeq !== turn || !liveSession || liveSession.closed || liveSession.epoch !== startEpoch || !this.voiceConnected) {
      this.handoff.clearAnnotations(this.targetId);
      this.record('turn:discarded_post_vision', vision.discarded || 'interrupted');
      return { ok: false, turn, discarded: vision.discarded || 'interrupted', feedback: this.lastFeedback };
    }
    if (!vision.ok) {
      this.lastFeedback = vision.spokenSummary;
      this.record('turn:vision_failed', vision.error || vision.blocked || vision.discarded || 'failed');
      return { ok: false, turn, vision, feedback: this.lastFeedback };
    }

    this.lastFeedback = vision.spokenSummary;
    this.record('turn:vision_annotated', vision.annotations.map(a => a.id).join(','));

    if (typeof emitTts === 'function') {
      await emitTts({
        turn,
        epoch: startEpoch,
        spokenSummary: vision.spokenSummary,
        isCurrent: () => this.turnSeq === turn && this.voiceConnected &&
          this.handoff.sessions.get(this.targetId)?.epoch === startEpoch &&
          !this.handoff.sessions.get(this.targetId)?.closed,
      });
    }
    return { ok: this.turnSeq === turn, turn, vision, feedback: this.lastFeedback };
  }

  close() {
    this.unsubPreempt?.();
    this.unsubPreempt = undefined;
    this.unsubLifecycle?.();
    this.unsubLifecycle = undefined;
  }
}

function stripJsonFence(rawText) {
  const trimmed = String(rawText ?? '').trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start >= 0 && end > start) return candidate.slice(start, end + 1);
  return candidate;
}

function sanitizeUrlForVision(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl ?? ''));
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    // Send origin only: strip pathname, query string, and hash so share/invite/magic-link tokens never leak.
    return parsed.origin.slice(0, 120);
  } catch {
    return '';
  }
}

/**
 * Resolves an explicitly configured OpenAI-compatible multimodal endpoint from OpenClaw `agents.defaults.imageModel`.
 * Never falls back silently to text chat `agents.defaults.model`; allows `http:` strictly for loopback addresses.
 * Reuses existing credentials only; never creates or logs keys.
 */
export function resolveVisionLlmConfig(config) {
  const providers = config?.models?.providers;
  if (!providers || typeof providers !== 'object') return undefined;
  const block = config?.agents?.defaults?.imageModel;
  const candidates = (typeof block === 'string'
    ? [block]
    : [
      ...(typeof block?.primary === 'string' ? [block.primary] : []),
      ...(Array.isArray(block?.fallbacks) ? block.fallbacks.filter(v => typeof v === 'string') : []),
    ]).filter(ref => ref.includes('/'));

  for (const ref of candidates) {
    const slash = ref.indexOf('/');
    const providerKey = ref.slice(0, slash).trim();
    const modelId = ref.slice(slash + 1).trim();
    const provider = providers[providerKey];
    if (!provider || typeof provider !== 'object') continue;
    const baseUrl = typeof provider.baseUrl === 'string' ? provider.baseUrl.trim() : '';
    const api = typeof provider.api === 'string' ? provider.api.trim() : 'openai-completions';
    if (!baseUrl || !modelId || api !== 'openai-completions') continue;
    try {
      const parsed = new URL(baseUrl);
      if (parsed.protocol === 'http:') {
        if (!loopbackHosts.has(parsed.hostname)) continue;
      } else if (parsed.protocol !== 'https:') {
        continue;
      }
    } catch {
      continue;
    }
    const apiKey = typeof provider.apiKey === 'string' ? provider.apiKey.trim() : '';
    return { baseUrl: baseUrl.replace(/\/+$/, ''), apiKey, model: modelId, providerKey };
  }
  return undefined;
}

/**
 * Plan-A layered on-demand vision grounding provider:
 * sends strictly 1 keyframe + sanitized origin/pathname + non-secret DOM element summary,
 * returns visual-only circle/callout coordinates & short spoken summary.
 * NEVER triggers page clicks, inputs, or confirmations.
 */
export function createOpenAiVisionProvider({ llmConfig, fetchImpl = globalThis.fetch } = {}) {
  return async function openAiVisionProvider({ question, frameSeq, url, title, jpegBase64, elements, signal }) {
    const cfg = typeof llmConfig === 'function' ? llmConfig() : llmConfig;
    if (!cfg?.baseUrl || !cfg?.model || typeof fetchImpl !== 'function') {
      throw new HomeError('VISION_UNAVAILABLE', '当前尚未配置可用的视觉模型');
    }
    if (typeof jpegBase64 !== 'string' || !jpegBase64.length || jpegBase64.length > 720_000) {
      throw new HomeError('VISION_UNAVAILABLE', '当前画面帧不可用或超过尺寸限制');
    }
    const compactElements = (Array.isArray(elements) ? elements : [])
      .filter(el => el?.risk !== 'manual_only')
      .slice(0, 24)
      .map(el => ({
        id: String(el?.id ?? '').slice(0, 48),
        label: String(el?.label ?? '').replace(/[\r\n\u0000-\u001F]+/g, ' ').trim().slice(0, 40),
        role: String(el?.role ?? 'button').slice(0, 24),
        x: Number(el?.x ?? 0),
        y: Number(el?.y ?? 0),
        w: Number(el?.w ?? 0),
        h: Number(el?.h ?? 0),
        risk: el?.risk === 'confirm' ? 'confirm' : 'read',
      }));
    const systemPrompt = [
      '你是 Vivic 电视大屏浏览器视觉引导助手。',
      '你的输出仅用于画面临时画圈与简短口播提示，绝不替用户点击、提交或确认任何操作。',
      '请根据截图和页面元素列表，只返回一个 JSON 对象，不要输出任何额外解释或代码块：',
      '{"spokenSummary":"<=50字中文短句，说明位置并提示未点击","annotations":[{"id":"v1","kind":"circle","x":0.0,"y":0.0,"w":0.1,"h":0.1,"label":"<=16字短标注","ttlMs":7000}]}',
      '规则：x/y/w/h 必须是 [0,1] 归一化坐标且 x+w<=1、y+h<=1，最多 3 个标注；优先直接对齐页面元素坐标；若找不到目标则 annotations 返回空数组并在 spokenSummary 如实说明。',
    ].join('\n');
    const userText = JSON.stringify({
      question: String(question ?? '').slice(0, 200),
      url: sanitizeUrlForVision(url),
      title: String(title ?? '').replace(/[\r\n\u0000-\u001F]+/g, ' ').trim().slice(0, 60),
      elements: compactElements,
    });
    const headers = { 'content-type': 'application/json' };
    if (cfg.apiKey) headers.authorization = `Bearer ${cfg.apiKey}`;
    const resp = await fetchImpl(`${cfg.baseUrl}/chat/completions`, {
      method: 'POST',
      headers,
      signal,
      redirect: 'error',
      body: JSON.stringify({
        model: cfg.model,
        temperature: 0.1,
        max_tokens: 350,
        messages: [
          { role: 'system', content: systemPrompt },
          {
            role: 'user',
            content: [
              { type: 'text', text: userText },
              { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${jpegBase64}` } },
            ],
          },
        ],
      }),
    });
    if (!resp.ok) {
      throw new HomeError('VISION_UNAVAILABLE', `视觉模型服务响应异常（HTTP ${resp.status}）`);
    }
    const payload = await resp.json();
    const rawContent = payload?.choices?.[0]?.message?.content;
    const contentText = typeof rawContent === 'string'
      ? rawContent
      : Array.isArray(rawContent)
        ? rawContent.map(part => (typeof part?.text === 'string' ? part.text : '')).join('\n')
        : '';
    const parsed = JSON.parse(stripJsonFence(contentText));
    return {
      frameSeq,
      spokenSummary: typeof parsed?.spokenSummary === 'string' ? parsed.spokenSummary : '',
      annotations: Array.isArray(parsed?.annotations) ? parsed.annotations : [],
    };
  };
}
