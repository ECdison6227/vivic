import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { fields, forbidden, HomeError, invalid, unavailable } from './protocol.js';

const maxBytes = 512 * 1024;
const login = /login|signin|sign-in|passport|oauth|auth|captcha|verify|2fa|checkout|pay|password|reset-password|bank|wallet|transfer|webmail/i;
const takeoverQuality = { quality: 74, maxWidth: 900 };
const preview = { quality: 62, maxWidth: 720 };
const keys = {
  Enter: 13, Backspace: 8, Escape: 27, Tab: 9,
  ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39,
};
const annotationKinds = new Set(['circle', 'arrow', 'callout']);
const confirmationRisks = new Set(['confirm', 'manual_only']);
const expectKinds = new Set(['url', 'scroll', 'dialog']);
const scrollDirections = new Set(['up', 'down', 'left', 'right']);
const INTERACTIVE_ELEMENTS_JS = `(() => {
  const vw = window.innerWidth || document.documentElement.clientWidth || 1;
  const vh = window.innerHeight || document.documentElement.clientHeight || 1;
  const sel = 'a[href],button,input,select,textarea,[role="button"],[role="link"],[role="tab"],[role="menuitem"],[tabindex]:not([tabindex="-1"])';
  const nodes = Array.from(document.querySelectorAll(sel));
  const out = [];
  const manualRe = /password|passcode|otp|captcha|verify|2fa|cvv|card|pay|checkout|密码|验证码|付款|支付/i;
  const confirmRe = /submit|send|post|publish|delete|remove|confirm|提交|发送|发布|删除|确认/i;
  for (let i = 0; i < nodes.length && out.length < 40; i++) {
    const el = nodes[i];
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
    const st = getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity || '1') <= 0.05) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 8 || r.height < 8 || r.right <= 0 || r.bottom <= 0 || r.left >= vw || r.top >= vh) continue;
    const cx = Math.min(vw - 1, Math.max(0, r.left + r.width / 2));
    const cy = Math.min(vh - 1, Math.max(0, r.top + r.height / 2));
    const hit = document.elementFromPoint(cx, cy);
    if (hit && hit !== el && !el.contains(hit) && !hit.contains(el)) continue;
    const tag = el.tagName;
    const isFormControl = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
    const type = (el.getAttribute('type') || '').toLowerCase();
    const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
    const isSecretAc = /cc-|one-time-code|current-password|new-password/.test(ac);
    const rawLabel = isFormControl
      ? (el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('title') || '')
      : (el.getAttribute('aria-label') || el.innerText || el.getAttribute('title') || '');
    const hint = rawLabel + ' ' + type + ' ' + ac + ' ' + (el.name || '') + ' ' + (el.id || '');
    const risk = (type === 'password' || isSecretAc || manualRe.test(hint)) ? 'manual_only' : (type === 'submit' || confirmRe.test(hint)) ? 'confirm' : 'read';
    // Never read form control input values; strip label completely for password/OTP/card fields.
    const label = (type === 'password' || isSecretAc || (isFormControl && risk === 'manual_only'))
      ? ''
      : rawLabel.replace(/\\s+/g, ' ').trim().slice(0, 60);
    const role = el.getAttribute('role') || (tag === 'A' ? 'link' : tag === 'INPUT' ? ('input:' + (type || 'text')) : tag.toLowerCase());
    out.push({
      id: el.id ? ('#' + el.id.slice(0, 48)) : ('el-' + out.length),
      label: label || (risk === 'manual_only' ? '' : role),
      role,
      x: Math.max(0, Math.min(1, r.left / vw)),
      y: Math.max(0, Math.min(1, r.top / vh)),
      w: Math.max(0, Math.min(1, r.width / vw)),
      h: Math.max(0, Math.min(1, r.height / vh)),
      risk,
    });
  }
  return out;
})()`;
const SENSITIVE_DOM_SCAN_JS = `/* __vivicSensitiveScan */ (() => {
  const secretAcRe = /cc-|one-time-code|current-password|new-password/i;
  const fieldRe = /password|passcode|otp|captcha|verify|2fa|cvv|cvc|card[-_\\s]?num|credit[-_\\s]?card|debit[-_\\s]?card|bank[-_\\s]?card|pay|checkout|密码|验证码|银行卡|卡号|安全码|支付|付款/i;
  const iframeSrcRe = /stripe|adyen|braintree|paypal|alipay|tenpay|unionpay|wxpay|ptlogin|login|signin|sign-in|passport|oauth|auth|captcha|verify|2fa|checkout|pay|password|bank|wallet|transfer|billing|card/i;
  const iframeMetaRe = /password|passcode|otp|captcha|verify|2fa|cvv|card|credit|pay|checkout|login|signin|bank|wallet|密码|验证码|银行卡|支付|付款|登录/i;
  const pageTextSensitive = iframeMetaRe.test(document.title || '');
  const roots = [document];
  let visited = 0;
  while (roots.length && visited < 4000) {
    const root = roots.shift();
    const nodes = root.querySelectorAll ? root.querySelectorAll('*') : [];
    for (let i = 0; i < nodes.length && visited < 4000; i++) {
      visited++;
      const el = nodes[i];
      if (el.shadowRoot) roots.push(el.shadowRoot);
      const tag = el.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') {
        const type = (el.getAttribute('type') || '').toLowerCase();
        if (type === 'password') return { sensitive: true, reason: 'password_input' };
        if (type === 'hidden') continue;
        const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
        if (secretAcRe.test(ac)) return { sensitive: true, reason: 'secret_autocomplete' };
        const meta = [el.name, el.id, el.getAttribute('aria-label'), el.getAttribute('placeholder'), el.getAttribute('title')].filter(Boolean).join(' ');
        if (fieldRe.test(meta)) return { sensitive: true, reason: 'sensitive_field' };
      } else if (tag === 'IFRAME') {
        const src = (el.getAttribute('src') || '').trim();
        const meta = [el.name, el.id, el.getAttribute('title'), el.getAttribute('aria-label')].filter(Boolean).join(' ');
        if (src && iframeSrcRe.test(src)) return { sensitive: true, reason: 'sensitive_iframe' };
        if (meta && iframeMetaRe.test(meta)) return { sensitive: true, reason: 'sensitive_iframe' };
        if ((!src || src === 'about:blank' || src.startsWith('javascript:')) && pageTextSensitive) {
          return { sensitive: true, reason: 'blank_sensitive_iframe' };
        }
      }
    }
  }
  return { sensitive: false, reason: '' };
})()`;
const failure = () => new HomeError('UNAVAILABLE', '暂时无法连接浏览器页面');
const inRange = (n, min, max) => Number.isFinite(n) && n >= min && n <= max;
const validId = s => typeof s === 'string' && s.trim().length > 0 && s.length <= 128;
const pixel = (fraction, extent) => Math.min(Math.round(fraction * extent), Math.ceil(extent) - 1);

function checkInput(p) {
  const allowed = ['targetId', 'takeoverToken', 'kind'];
  switch (p.kind) {
    case 'tap':
    case 'scroll':
      if (!inRange(p.x, 0, 1) || !inRange(p.y, 0, 1)) invalid();
      allowed.push('x', 'y');
      if (p.kind === 'scroll') {
        if (!inRange(p.deltaY, -2000, 2000) || (p.deltaX !== undefined && !inRange(p.deltaX, -2000, 2000))) invalid();
        allowed.push('deltaX', 'deltaY');
      }
      break;
    case 'drag':
      if (![p.fromX, p.fromY, p.toX, p.toY].every(value => inRange(value, 0, 1))) invalid();
      if (p.steps !== undefined && (!Number.isSafeInteger(p.steps) || !inRange(p.steps, 2, 20))) invalid();
      allowed.push('fromX', 'fromY', 'toX', 'toY', 'steps');
      break;
    case 'key':
      if (typeof p.key !== 'string' || !Object.hasOwn(keys, p.key)) invalid();
      allowed.push('key');
      break;
    case 'text':
      if (typeof p.text !== 'string' || !p.text.length || p.text.length > 200) invalid();
      allowed.push('text');
      break;
    case 'reload':
    case 'back':
      break;
    default: invalid();
  }
  if (p.verify !== undefined) {
    if (typeof p.verify !== 'boolean') invalid();
    allowed.push('verify');
  }
  if (p.expect !== undefined) {
    if (p.verify !== true) invalid();
    if (typeof p.expect === 'string') {
      if (!expectKinds.has(p.expect)) invalid();
    } else if (p.expect && typeof p.expect === 'object' && !Array.isArray(p.expect)) {
      if (!expectKinds.has(p.expect.kind)) invalid();
      if (p.expect.kind === 'url') {
        fields(p.expect, ['kind', 'urlIncludes']);
        if (p.expect.urlIncludes !== undefined &&
            (typeof p.expect.urlIncludes !== 'string' || !p.expect.urlIncludes.trim() || p.expect.urlIncludes.length > 160)) {
          invalid();
        }
      } else if (p.expect.kind === 'scroll') {
        fields(p.expect, ['kind', 'direction']);
        if (p.expect.direction !== undefined && !scrollDirections.has(p.expect.direction)) invalid();
      } else {
        fields(p.expect, ['kind', 'open']);
        if (p.expect.open !== undefined && typeof p.expect.open !== 'boolean') invalid();
      }
    } else {
      invalid();
    }
    allowed.push('expect');
  }
  fields(p, allowed);
}

function layoutViewport(metrics) {
  return metrics?.cssVisualViewport ?? metrics?.visualViewport ?? metrics?.cssLayoutViewport ?? metrics?.layoutViewport ?? null;
}

function normalizeExpect(p) {
  if (typeof p.expect === 'string') return { kind: p.expect };
  if (p.expect && typeof p.expect === 'object') return p.expect;
  if (p.kind === 'scroll') {
    const dx = p.deltaX ?? 0;
    const dy = p.deltaY ?? 0;
    let direction;
    if (Math.abs(dy) >= Math.abs(dx) && dy !== 0) direction = dy > 0 ? 'down' : 'up';
    else if (dx !== 0) direction = dx > 0 ? 'right' : 'left';
    return { kind: 'scroll', ...(direction && { direction }) };
  }
  if (p.kind === 'back' || p.kind === 'reload') return { kind: 'url' };
  return { kind: 'semantic' };
}

function evaluatePostcondition(expect, trace) {
  if (trace.concurrent) {
    return {
      confirmed: false,
      ambiguous: 'concurrent_input',
      reason: '存在并发输入，无法可靠区分变化归属，请核对当前画面',
    };
  }
  let confirmed = false;
  if (expect.kind === 'url') {
    confirmed = trace.signals.has('url') &&
      (!expect.urlIncludes || (trace.navigatedUrl ?? '').includes(expect.urlIncludes));
  } else if (expect.kind === 'scroll') {
    if (trace.signals.has('scroll')) {
      if (!expect.direction) confirmed = true;
      else if (expect.direction === 'down') confirmed = trace.scrollDy > 2;
      else if (expect.direction === 'up') confirmed = trace.scrollDy < -2;
      else if (expect.direction === 'right') confirmed = trace.scrollDx > 2;
      else if (expect.direction === 'left') confirmed = trace.scrollDx < -2;
    }
  } else if (expect.kind === 'dialog') {
    confirmed = trace.signals.has('dialog') &&
      (expect.open === undefined || trace.dialogState === expect.open);
  } else {
    // Raw screencast frame updates alone only prove picture refresh, never task completion.
    confirmed = trace.signals.has('url') || trace.signals.has('scroll') || trace.signals.has('dialog');
  }
  if (confirmed) return { confirmed: true, ambiguous: '', reason: '' };
  if (trace.frameUpdated && !trace.signals.has('url') && !trace.signals.has('scroll') && !trace.signals.has('dialog')) {
    return {
      confirmed: false,
      ambiguous: 'frame_only',
      reason: '仅收到新画面帧，未能确认目标操作已生效，请核对当前画面',
    };
  }
  if (trace.signals.size > 0) {
    return {
      confirmed: false,
      ambiguous: 'target_mismatch',
      reason: '页面出现其他变化，但未满足目标后置条件，请核对当前画面',
    };
  }
  return {
    confirmed: false,
    ambiguous: '',
    reason: '动作已发出，尚未观察到目标变化，请核对当前画面',
  };
}

async function findPage(port, targetId, fallback, signal) {
  if (!/^\d{1,5}$/.test(String(port)) || !inRange(Number(port), 1, 65535)) unavailable();
  const host = '127.0.0.1:' + Number(port);
  const response = await fetch('http://' + host + '/json/list', {
    redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
  });
  if (!response.ok) unavailable();
  const pages = (await response.json()).filter(page => page?.type === 'page' && validId(page.id) &&
    /^https?:\/\//i.test(page.url));
  // Chrome lists the most recently active tab first. Only a read may switch tabs.
  const page = pages.find(page => page.id === targetId) ?? (fallback && pages[0]);
  if (!page) throw new HomeError('NO_BROWSER_PAGE', '当前没有正在运行的浏览器页面');
  const ws = URL.parse(page.webSocketDebuggerUrl);
  if (!ws || !page.webSocketDebuggerUrl.startsWith('ws://' + host + '/') ||
      ws.hostname !== '127.0.0.1' || Number(ws.port || 80) !== Number(port) ||
      ws.username || ws.password || ws.hash) unavailable();
  return page;
}

// Screencast metadata describes the device, not the downscaled JPEG. Read the
// SOF dimensions without decoding the image or loading a graphics library.
function jpegSize(bytes) {
  for (let i = 2; i + 8 < bytes.length && bytes[i] === 0xff;) {
    const marker = bytes[i + 1];
    if (marker === 0xda || marker === 0xd9) break;
    if ([0xc0, 0xc1, 0xc2].includes(marker))
      return { height: bytes.readUInt16BE(i + 5), width: bytes.readUInt16BE(i + 7) };
    const length = bytes.readUInt16BE(i + 2);
    if (length < 2) break;
    i += 2 + length;
  }
}

class PageSession {
  pending = new Map();
  waiters = new Set();
  commandId = 0;
  inputs = Promise.resolve();
  preview = preview;
  dialog = false;
  loading = false;
  epoch = 0;
  navEpoch = 0;
  ownerMode = 'ai';
  unconfirmedReason = '';
  annotations = [];
  pendingConfirmation = null;
  expectReconfigureFrame = false;
  reconfigureDone = true;
  lastFrameTimestamp = null;
  latestFrameNavEpoch = null;
  latestFrameUrl = '';
  verifyObserver = null;

  constructor(page, owner) {
    this.owner = owner;
    this.targetId = page.id;
    this.mainFrame = page.id;
    this.url = page.url;
    this.title = page.title ?? '';
    this.ws = new WebSocket(page.webSocketDebuggerUrl);
    const opened = Promise.withResolvers();
    this.opened = opened;
    this.openTimer = setTimeout(() => this.close(), 3000);
    this.ws.onopen = () => {
      if (this.closed) return;
      clearTimeout(this.openTimer);
      this.notify('Page.enable');
      opened.resolve();
    };
    this.ws.onmessage = event => {
      if (this.closed) return;
      try { this.receive(JSON.parse(event.data)); } catch { this.close(); }
    };
    this.ws.onerror = this.ws.onclose = () => this.close();
    this.polling();
  }

  polling() {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.close(), 12000);
    this.idleTimer.unref();
  }

  notify(method, params = {}) {
    if (this.ws.readyState !== WebSocket.OPEN) throw failure();
    const id = ++this.commandId;
    this.ws.send(JSON.stringify({ id, method, params }));
    return id;
  }

  async command(method, params, timeout = 2500, onSent) {
    const id = this.notify(method, params);
    onSent?.(id);
    const pending = Promise.withResolvers();
    this.pending.set(id, pending);
    const timer = setTimeout(() => pending.reject(failure()), timeout);
    try { return await pending.promise; }
    finally {
      this.pending.delete(id);
      clearTimeout(timer);
    }
  }

  receive({ id, method, params: p, result, error }) {
    if (id !== undefined) {
      // CDP errors may echo input, including passwords. Never relay their text.
      const pending = this.pending.get(id);
      if (error) pending?.reject(failure());
      else {
        if (this.verifyObserver && id === this.verifyObserver.ackCommandId) {
          this.verifyObserver.inputAcked = true;
        }
        pending?.resolve(result ?? {});
      }
      return;
    }
    if (method === 'Page.screencastFrame') {
      this.notify('Page.screencastFrameAck', { sessionId: p.sessionId });
      const fromReconfigure = this.expectReconfigureFrame;
      this.expectReconfigureFrame = false;
      if (!this.publish(p.data, p.metadata, { fromReconfigure })) {
        this.fallback(true);
        return;
      }
      clearTimeout(this.firstTimer);
      this.firstTimer = undefined;
      this.screenshot = false;
      return;
    }
    if (method === 'Page.javascriptDialogOpening') {
      this.dialog = true;
      this.annotations = [];
      this.owner.notifyLifecycle({ targetId: this.targetId, epoch: this.epoch, reason: 'dialog_opened' });
      if (this.verifyObserver) {
        this.verifyObserver.dialogState = true;
        this.verifyObserver.signals.add('dialog');
      }
    } else if (method === 'Page.javascriptDialogClosed') {
      this.dialog = false;
      if (this.verifyObserver) {
        this.verifyObserver.dialogState = false;
        this.verifyObserver.signals.add('dialog');
      }
    }
    else if (method === 'Page.frameStartedLoading' && (!p?.frameId || p.frameId === this.mainFrame)) this.loading = true;
    else if (method === 'Page.frameStoppedLoading' && (!p?.frameId || p.frameId === this.mainFrame)) this.loading = false;
    else if (method === 'Page.frameNavigated' && !p.frame.parentId) {
      this.mainFrame = p.frame.id;
      this.url = p.frame.url;
      this.title = '';
      this.dialog = false;
      this.loading = false;
      this.unconfirmedReason = '';
      this.expectReconfigureFrame = false;
      this.annotations = [];
      this.pendingConfirmation = null;
      this.epoch += 1;
      this.navEpoch += 1;
      this.owner.notifyLifecycle({ targetId: this.targetId, epoch: this.epoch, reason: 'page_changed', url: this.url });
      if (this.verifyObserver?.inputAcked) {
        this.verifyObserver.navigatedUrl = this.url;
        this.verifyObserver.signals.add('url');
      }
      if (!this.grant) this.ownerMode = 'ai';
      if (this.ws.readyState === WebSocket.OPEN) {
        this.command('Target.getTargetInfo', { targetId: this.targetId }).then(({ targetInfo }) => {
          if (targetInfo?.url === this.url && typeof targetInfo.title === 'string' && targetInfo.title !== this.title) {
            this.title = targetInfo.title;
            this.changed();
          }
        }).catch(() => {});
      }
    } else if (method === 'Page.navigatedWithinDocument' && p.frameId === this.mainFrame) {
      this.url = p.url;
      this.unconfirmedReason = '';
      this.expectReconfigureFrame = false;
      this.annotations = [];
      this.pendingConfirmation = null;
      this.epoch += 1;
      this.navEpoch += 1;
      this.owner.notifyLifecycle({ targetId: this.targetId, epoch: this.epoch, reason: 'page_changed', url: this.url });
      if (this.verifyObserver?.inputAcked) {
        this.verifyObserver.navigatedUrl = this.url;
        this.verifyObserver.signals.add('url');
      }
      if (!this.grant) this.ownerMode = 'ai';
    } else if (method === 'Inspector.detached' || method === 'Inspector.targetCrashed') return this.close();
    else return;
    this.changed();
  }

  changed() {
    if (!this.latest || this.closed) return;
    this.seq = ++this.owner.seq;
    for (const wake of this.waiters) wake();
  }

  publish(data, meta = {}, { fromReconfigure = false } = {}) {
    if (typeof data !== 'string' || !data.length || data.length > 4 * Math.ceil(maxBytes / 3)) return false;
    const bytes = Buffer.from(data, 'base64');
    if (!bytes.length || bytes.length > maxBytes) return false;
    const size = jpegSize(bytes);
    const deviceWidth = meta.deviceWidth || size?.width || this.settings.maxWidth;
    const deviceHeight = meta.deviceHeight || size?.height || Math.round(deviceWidth * 10 / 16);
    const scale = Math.min(1, this.settings.maxWidth / deviceWidth, this.settings.maxHeight / deviceHeight);
    const frame = {
      width: size?.width || Math.round(deviceWidth * scale), height: size?.height || Math.round(deviceHeight * scale),
      deviceWidth, deviceHeight, pageScaleFactor: meta.pageScaleFactor ?? 1,
      offsetTop: meta.offsetTop ?? 0,
      scrollOffsetX: meta.scrollOffsetX ?? 0, scrollOffsetY: meta.scrollOffsetY ?? 0, jpegBase64: data,
    };
    const ts = Number.isFinite(meta.timestamp) ? meta.timestamp : null;
    if (ts !== null && this.lastFrameTimestamp !== null && ts < this.lastFrameTimestamp) {
      return true;
    }
    const prev = this.latest;
    const pageMetaChanged = this.latestFrameNavEpoch !== this.navEpoch || this.latestFrameUrl !== this.url;
    if (!prev || pageMetaChanged || Object.keys(frame).some(key => frame[key] !== prev[key])) {
      this.latest = frame;
      this.latestFrameNavEpoch = this.navEpoch;
      this.latestFrameUrl = this.url;
      // Drop annotations bound to a previous scroll position immediately.
      this.activeAnnotations();
      const obs = this.verifyObserver;
      if (obs && !fromReconfigure && obs.inputAcked) {
        const staleTs = ts !== null && obs.preTimestamp !== null && ts <= obs.preTimestamp;
        if (!staleTs) {
          obs.frameUpdated = true;
          obs.signals.add('frame');
          const dx = frame.scrollOffsetX - obs.preFrameScrollX;
          const dy = frame.scrollOffsetY - obs.preFrameScrollY;
          if (Math.abs(dx) > 2 || Math.abs(dy) > 2) {
            obs.scrollDx = dx;
            obs.scrollDy = dy;
            obs.signals.add('scroll');
          }
        }
      }
      this.changed();
    }
    if (ts !== null && (this.lastFrameTimestamp === null || ts > this.lastFrameTimestamp)) {
      this.lastFrameTimestamp = ts;
    }
    return true;
  }

  pageState() {
    if (this.dialog) return 'dialog';
    if (login.test(this.url)) return 'login_required';
    if (this.unconfirmedReason) return 'unconfirmed';
    if (this.loading) return 'loading';
    return 'ready';
  }

  activeAnnotations(now = this.owner.now()) {
    if (!this.annotations.length) return [];
    const sx = this.latest?.scrollOffsetX ?? 0;
    const sy = this.latest?.scrollOffsetY ?? 0;
    this.annotations = this.annotations.filter(item =>
      item.url === this.url &&
      item.epoch === this.epoch &&
      now < item.expiresAtMs &&
      Math.abs(sx - item.scrollOffsetX) <= 2 &&
      Math.abs(sy - item.scrollOffsetY) <= 2,
    );
    return this.annotations.map(({ id, kind, x, y, w, h, label, frameSeq, epoch, expiresAtMs }) => ({
      id, kind, x, y, w, h, label, frameSeq, epoch, expiresAtMs,
    }));
  }

  setAnnotations(items) {
    if (this.closed) throw failure();
    if (this.ownerMode !== 'ai' || this.grant || this.pendingConfirmation || this.dialog) {
      return [];
    }
    if (!Array.isArray(items) || items.length > 6) invalid();
    const now = this.owner.now();
    const sx = this.latest?.scrollOffsetX ?? 0;
    const sy = this.latest?.scrollOffsetY ?? 0;
    const stamped = items.map(item => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) invalid();
      fields(item, ['id', 'kind', 'x', 'y', 'w', 'h', 'label', 'ttlMs']);
      if (typeof item.id !== 'string' || !item.id.trim() || item.id.length > 64) invalid();
      if (!annotationKinds.has(item.kind)) invalid();
      if (![item.x, item.y, item.w, item.h].every(v => inRange(v, 0, 1))) invalid();
      const label = item.label === undefined ? '' : item.label;
      if (typeof label !== 'string' || label.length > 40) invalid();
      const ttlMs = item.ttlMs === undefined ? 5000 : item.ttlMs;
      if (!Number.isSafeInteger(ttlMs) || !inRange(ttlMs, 500, 15000)) invalid();
      return {
        id: item.id.trim(), kind: item.kind, x: item.x, y: item.y, w: item.w, h: item.h,
        label: label.trim(), url: this.url, frameSeq: this.seq ?? 0,
        scrollOffsetX: sx, scrollOffsetY: sy, epoch: this.epoch, expiresAtMs: now + ttlMs,
      };
    });
    this.annotations = stamped;
    this.changed();
    return this.activeAnnotations(now);
  }

  clearAnnotations() {
    if (!this.annotations.length) return;
    this.annotations = [];
    this.changed();
  }

  preempt(reason = 'user_interrupt') {
    const prevMode = this.ownerMode;
    this.epoch += 1;
    this.ownerMode = 'user';
    this.unconfirmedReason = '';
    this.annotations = [];
    this.pendingConfirmation = null;
    this.owner.notifyPreempt({ targetId: this.targetId, epoch: this.epoch, reason, prevMode });
    this.changed();
    return { targetId: this.targetId, epoch: this.epoch, mode: this.ownerMode };
  }

  requestConfirmation(spec) {
    if (this.closed) throw failure();
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) invalid();
    fields(spec, ['id', 'action', 'target', 'consequence', 'risk']);
    for (const key of ['id', 'action', 'target', 'consequence']) {
      if (typeof spec[key] !== 'string' || !spec[key].trim() || spec[key].length > 160) invalid();
    }
    if (!confirmationRisks.has(spec.risk)) invalid();
    // AI sketch hints must never remain visible alongside a high-risk confirmation prompt.
    this.annotations = [];
    this.unconfirmedReason = '';
    this.ownerMode = spec.risk === 'manual_only' ? 'manual_required' : 'confirming';
    this.pendingConfirmation = {
      id: spec.id.trim(),
      epoch: this.epoch,
      url: this.url,
      action: spec.action.trim(),
      target: spec.target.trim(),
      consequence: spec.consequence.trim(),
      risk: spec.risk,
      defaultChoice: 'cancel',
    };
    this.changed();
    return { ...this.pendingConfirmation };
  }

  resolveConfirmation(id, choice) {
    if (choice !== 'cancel' && choice !== 'approve') invalid();
    const pending = this.pendingConfirmation;
    if (!pending || pending.id !== id || pending.epoch !== this.epoch || pending.url !== this.url) {
      throw new HomeError('CONFLICT', '确认请求已过期，请核对当前画面');
    }
    if (pending.risk === 'manual_only' && choice === 'approve') {
      throw new HomeError('MANUAL_REQUIRED', '验证码、登录或付款不支持快捷确认，请人工接管处理');
    }
    this.pendingConfirmation = null;
    this.epoch += 1;
    this.ownerMode = this.grant ? 'user' : 'ai';
    this.changed();
    return { ok: true, id, choice, epoch: this.epoch };
  }

  async inspectSensitivity() {
    if (this.closed || this.ws.readyState !== WebSocket.OPEN) {
      return { ok: false, sensitive: true, reason: 'session_unavailable' };
    }
    const res = await this.command('Runtime.evaluate', {
      expression: SENSITIVE_DOM_SCAN_JS,
      returnByValue: true,
    }, 900).catch(() => null);
    if (!res || res.exceptionDetails) {
      return { ok: false, sensitive: true, reason: 'dom_check_failed' };
    }
    const val = res.result?.value;
    if (!val || typeof val !== 'object' || typeof val.sensitive !== 'boolean') {
      return { ok: false, sensitive: true, reason: 'dom_check_failed' };
    }
    return { ok: true, sensitive: val.sensitive, reason: typeof val.reason === 'string' ? val.reason : '' };
  }

  async queryInteractiveElements() {
    if (this.closed || this.ws.readyState !== WebSocket.OPEN) return [];
    const res = await this.command('Runtime.evaluate', {
      expression: INTERACTIVE_ELEMENTS_JS,
      returnByValue: true,
    }, 900).catch(() => null);
    const list = res?.result?.value;
    if (!Array.isArray(list)) return [];
    return list.slice(0, 40).filter(item =>
      item && typeof item.id === 'string' && typeof item.label === 'string' &&
      inRange(item.x, 0, 1) && inRange(item.y, 0, 1) && inRange(item.w, 0, 1) && inRange(item.h, 0, 1),
    );
  }

  configure() {
    if (this.closed) throw failure();
    const { quality, maxWidth } = this.grant ? takeoverQuality : this.preview;
    if (this.settings?.quality === quality && this.settings.maxWidth === maxWidth) return;
    if (this.settings) this.notify('Page.stopScreencast');
    clearTimeout(this.firstTimer);
    this.screenshot = false;
    this.reducedQuality = undefined;
    this.expectReconfigureFrame = Boolean(this.latest);
    this.reconfigureDone = false;
    const settings = this.settings = { format: 'jpeg', quality, maxWidth,
      maxHeight: Math.round(maxWidth * 1.8), everyNthFrame: 1 };
    this.firstTimer = setTimeout(() => this.fallback(), 1200);
    this.command('Page.startScreencast', settings).then(() => {
      if (this.settings === settings) this.reconfigureDone = true;
    }).catch(() => {
      if (this.settings === settings) this.reconfigureDone = true;
      if (!this.closed && this.settings === settings && this.firstTimer) this.fallback();
    });
  }

  fallback(oversized = false) {
    clearTimeout(this.firstTimer);
    this.firstTimer = undefined;
    this.expectReconfigureFrame = false;
    this.reconfigureDone = true;
    this.screenshot = true;
    if (oversized) {
      this.reducedQuality = 30;
      if (this.ws.readyState === WebSocket.OPEN && this.settings) this.notify('Page.stopScreencast');
    }
    this.refresh();
  }

  async capture() {
    const settings = this.settings;
    const layout = this.command('Page.getLayoutMetrics', {}, 350).catch(() => ({}));
    for (const quality of new Set([this.reducedQuality ?? settings.quality, 30])) {
      const { data } = await this.command('Page.captureScreenshot', { format: 'jpeg', quality });
      const metrics = await layout;
      if (this.closed || !this.screenshot || this.settings !== settings) return;
      const view = metrics.cssVisualViewport ?? metrics.visualViewport ?? metrics.cssLayoutViewport ?? metrics.layoutViewport;
      if (this.publish(data, { deviceWidth: view?.clientWidth, deviceHeight: view?.clientHeight,
        pageScaleFactor: view?.scale, scrollOffsetX: view?.pageX, scrollOffsetY: view?.pageY })) return;
    }
    throw failure();
  }

  // At most one capture in flight. Refresh static pages only while the phone is polling.
  refresh() {
    if (this.capturing || this.closed || !this.screenshot) return this.capturing;
    clearTimeout(this.refreshTimer);
    this.capturing = this.capture().catch(() => {
      if (this.screenshot && !this.latest) this.close();
    }).finally(() => {
      this.capturing = undefined;
      if (!this.closed && this.screenshot && this.waiters.size)
        this.refreshTimer = setTimeout(() => this.refresh(), 750);
    });
    return this.capturing;
  }

  async frame({ afterSeq = 0, waitMs = 2000, maxWidth = 720, quality = 62, includeOverlay = false, includeElements = false }, signal, actor = { role: 'phone', deviceId: '' }) {
    if (this.closed || signal?.aborted) throw failure();
    this.expire();
    if (actor?.role === 'tv' && this.grant?.actor === 'phone') {
      throw new HomeError('CONFLICT', '主人手机正在私密操作浏览器，电视画面已暂停');
    }
    this.polling();
    this.preview = { maxWidth, quality };
    this.expire();
    this.configure();
    if (this.screenshot && this.seq <= afterSeq) this.refresh();
    // The first poll needs a real image, even with waitMs=0. Subsequent
    // polls only wait for a change newer than the image the caller has.
    if (!this.latest || (this.seq <= afterSeq && waitMs)) {
      const { promise, resolve } = Promise.withResolvers();
      this.waiters.add(resolve);
      const timer = setTimeout(resolve, this.latest ? waitMs : 4500);
      signal?.addEventListener('abort', resolve, { once: true });
      await promise;
      clearTimeout(timer);
      this.waiters.delete(resolve);
      signal?.removeEventListener('abort', resolve);
      if (!this.waiters.size) clearTimeout(this.refreshTimer);
    }
    if (!this.latest || this.closed || signal?.aborted) throw failure();
    this.expire();
    if (actor?.role === 'tv' && this.grant?.actor === 'phone') {
      throw new HomeError('CONFLICT', '主人手机正在私密操作浏览器，电视画面已暂停');
    }
    const { targetId, url, title, seq } = this;
    const reason = this.dialog ? '页面弹出系统确认框，请在电脑上处理' : login.test(url) ? '需要登录或验证' : '';
    const unchanged = seq <= afterSeq;
    const { jpegBase64, offsetTop: _offsetTop, ...metrics } = this.latest;
    const payload = {
      ok: true, unchanged, seq, targetId, url, title, ...metrics, ...(!unchanged && { jpegBase64 }),
      takeoverRequired: Boolean(reason), takeoverReason: reason, activeTakeover: Boolean(this.grant),
    };
    if (includeOverlay) {
      payload.controlState = {
        mode: this.ownerMode,
        epoch: this.epoch,
        activeTakeover: Boolean(this.grant),
        pageState: this.pageState(),
        unconfirmedReason: this.unconfirmedReason,
      };
      payload.annotations = this.activeAnnotations();
      payload.pendingConfirmation = this.pendingConfirmation ? { ...this.pendingConfirmation } : null;
    }
    if (includeElements) {
      payload.elements = await this.queryInteractiveElements();
    }
    return payload;
  }

  revoke(restorePreview = true) {
    const grant = this.grant;
    if (!grant) return;
    this.grant = undefined;
    grant.signal?.removeEventListener('abort', grant.abort);
    this.epoch += 1;
    this.annotations = [];
    this.pendingConfirmation = null;
    if (!this.closed) this.ownerMode = 'ai';
    if (restorePreview && !this.closed && this.ws.readyState === WebSocket.OPEN) this.configure();
    if (!this.closed) this.changed();
  }

  expire() {
    const now = this.owner.now();
    if (this.grant && (now >= this.grant.expiresAtMs || now >= this.grant.idleAtMs)) this.revoke();
  }

  takeover(client, actor = { role: 'phone', deviceId: '' }) {
    this.expire();
    if (actor.role === 'tv') {
      if (this.grant?.actor === 'phone') {
        throw new HomeError('CONFLICT', '主人手机正在操作浏览器，请待手机退出接管后再试');
      }
      if (this.pendingConfirmation || this.ownerMode === 'confirming' || this.ownerMode === 'manual_required' ||
          this.pageState() === 'login_required') {
        throw new HomeError('MANUAL_REQUIRED', '当前页面存在待确认或敏感验证项，电视不能抢占接管，请转手机处理');
      }
    }
    this.revoke(false);
    this.preempt('user_takeover');
    const now = this.owner.now(), takeoverToken = randomBytes(24).toString('hex'), expiresAtMs = now + 120000;
    const signal = client.connectionSignal;
    const grant = this.grant = {
      takeoverToken, expiresAtMs, hardExpiresAtMs: now + 600000, idleAtMs: now + 60000, signal,
      connId: client.connId, actor: actor.role, deviceId: actor.deviceId, abort: () => this.revoke(),
    };
    signal?.addEventListener('abort', grant.abort, { once: true });
    this.configure();
    return { ok: true, targetId: this.targetId, active: true, takeoverToken, expiresAtMs };
  }

  authorize(p, client, actor) {
    this.expire();
    if (!this.grant || this.grant.connId !== client.connId || this.grant.takeoverToken !== p.takeoverToken ||
        (actor?.deviceId && this.grant.deviceId && this.grant.deviceId !== actor.deviceId) ||
        client.connectionSignal?.aborted || client.invalidated) forbidden();
  }

  async input(p, client, opts = {}) {
    this.authorize(p, client);
    this.polling();
    let preView = null;
    if (p.verify) {
      if (this.screenshot && this.capturing) await this.capturing;
      // FIFO pre-barrier: drain queued reconfigure/late frames prior to baseline capture.
      const preMetrics = await this.command('Page.getLayoutMetrics', {}, 350).catch(() => null);
      this.authorize(p, client);
      preView = layoutViewport(preMetrics);
    }
    const preSeq = this.seq ?? 0;
    const verifyTrace = p.verify ? {
      signals: new Set(),
      frameUpdated: false,
      ackCommandId: null,
      inputAcked: false,
      concurrent: Boolean(opts.concurrent || (this.inFlightInputs ?? 0) > 1),
      preTimestamp: this.lastFrameTimestamp,
      preFrameScrollX: this.latest?.scrollOffsetX ?? 0,
      preFrameScrollY: this.latest?.scrollOffsetY ?? 0,
      scrollDx: 0,
      scrollDy: 0,
      navigatedUrl: null,
      dialogState: null,
      markConcurrent() { this.concurrent = true; },
    } : null;
    if (verifyTrace) this.verifyObserver = verifyTrace;
    const send = (method, params, ack = false) => {
      this.authorize(p, client, opts.actor);
      if ((opts.actor?.role === 'tv' || this.grant?.actor === 'tv') &&
          (this.pageState() === 'login_required' || this.pendingConfirmation?.risk === 'manual_only')) {
        throw new HomeError('MANUAL_REQUIRED', '登录、验证码或付款页不支持电视直接输入，请转手机处理');
      }
      return this.command(method, params, 2500, ack && verifyTrace ? id => { verifyTrace.ackCommandId = id; } : undefined);
    };
    try {
      if (p.kind === 'tap' || p.kind === 'scroll' || p.kind === 'drag') {
        if (!this.latest) unavailable();
        const { deviceWidth, deviceHeight, offsetTop } = this.latest;
        const top = offsetTop > 0 ? Math.round(offsetTop) : 0;
        const toPoint = (x, y) => ({
          x: pixel(x, deviceWidth),
          y: Math.max(0, pixel(y, deviceHeight) - top),
        });
        const point = p.kind === 'drag' ? toPoint(p.fromX, p.fromY) : toPoint(p.x, p.y);
        if (p.kind === 'tap') {
          let pressed = false;
          try {
            await send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
            await send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 }, true);
            pressed = true;
            await send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 });
            pressed = false;
          } finally {
            if (pressed && !this.closed) {
              await this.command('Input.dispatchMouseEvent', {
                type: 'mouseReleased', ...point, button: 'left', clickCount: 1,
              }).catch(() => {});
            }
          }
        } else if (p.kind === 'drag') {
          const end = toPoint(p.toX, p.toY);
          if (point.x !== end.x || point.y !== end.y) {
            const steps = p.steps ?? 8;
            let pressed = false;
            let last = point;
            try {
              await send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
              await send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1, buttons: 1 }, true);
              pressed = true;
              for (let i = 1; i <= steps; i++) {
                if (i > 1) await delay(12);
                const x = Math.round(point.x + (end.x - point.x) * i / steps);
                const y = Math.round(point.y + (end.y - point.y) * i / steps);
                await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'left', buttons: 1 });
                last = { x, y };
              }
              await send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...end, button: 'left', clickCount: 1, buttons: 0 });
              pressed = false;
            } finally {
              if (pressed && !this.closed) {
                await this.command('Input.dispatchMouseEvent', {
                  type: 'mouseReleased',
                  ...last,
                  button: 'left',
                  clickCount: 1,
                  buttons: 0,
                }).catch(() => {});
              }
            }
          }
        } else {
          await send('Input.dispatchMouseEvent', { type: 'mouseWheel', ...point, deltaX: p.deltaX ?? 0, deltaY: p.deltaY }, true);
        }
      } else if (p.kind === 'key') {
        const key = { key: p.key, code: p.key, windowsVirtualKeyCode: keys[p.key] };
        await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...key }, true);
        await send('Input.dispatchKeyEvent', { type: 'keyUp', ...key });
      } else if (p.kind === 'text') {
        await send('Input.insertText', { text: p.text }, true);
      } else if (p.kind === 'back') {
        const { currentIndex, entries } = await send('Page.getNavigationHistory');
        if (currentIndex > 0) {
          await send('Page.navigateToHistoryEntry', { entryId: entries[currentIndex - 1].id }, true);
        }
      } else {
        await send('Page.reload', {}, true);
      }
      if (this.screenshot) {
        if (this.capturing) await this.capturing;
        await this.refresh();
      }
      if (!verifyTrace) return { ok: true, targetId: this.targetId };
      // FIFO post-barrier: receive post-ack browser events and verify layout scroll delta.
      const postMetrics = await this.command('Page.getLayoutMetrics', {}, 350).catch(() => null);
      const postView = layoutViewport(postMetrics);
      if (!verifyTrace.concurrent && preView && postView) {
        const ldx = (postView.pageX ?? 0) - (preView.pageX ?? 0);
        const ldy = (postView.pageY ?? 0) - (preView.pageY ?? 0);
        if (Math.abs(ldx) > 2 || Math.abs(ldy) > 2) {
          verifyTrace.scrollDx = ldx;
          verifyTrace.scrollDy = ldy;
          verifyTrace.signals.add('scroll');
        }
      }
      const postSeq = this.seq ?? 0;
      const changedSignals = [...verifyTrace.signals];
      const evaluation = evaluatePostcondition(normalizeExpect(p), verifyTrace);
      this.unconfirmedReason = evaluation.confirmed ? '' : evaluation.reason;
      return {
        ok: true,
        targetId: this.targetId,
        preSeq,
        postSeq,
        confirmed: evaluation.confirmed,
        frameUpdated: verifyTrace.frameUpdated,
        pageState: this.pageState(),
        changedSignals,
        ...(evaluation.ambiguous && { ambiguous: evaluation.ambiguous }),
        ...(this.unconfirmedReason && { unconfirmedReason: this.unconfirmedReason }),
      };
    } finally {
      if (verifyTrace && this.verifyObserver === verifyTrace) this.verifyObserver = null;
      if (this.reconfigureDone) this.expectReconfigureFrame = false;
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.owner.sessions.delete(this.targetId);
    this.revoke();
    this.owner.notifyLifecycle({ targetId: this.targetId, epoch: this.epoch, reason: 'disconnected' });
    clearTimeout(this.openTimer);
    clearTimeout(this.firstTimer);
    clearTimeout(this.idleTimer);
    clearTimeout(this.refreshTimer);
    this.opened.reject(failure());
    for (const request of this.pending.values()) request.reject(failure());
    for (const wake of this.waiters) wake();
    if (this.ws.readyState === WebSocket.OPEN && this.settings) this.notify('Page.stopScreencast');
    this.ws.close();
    this.latest = undefined;
  }
}

export class BrowserHandoff {
  sessions = new Map();
  connecting = new Set();
  rates = new Map();
  preemptListeners = new Set();
  lifecycleListeners = new Set();
  seq = 0;

  constructor(port, now = Date.now) {
    this.port = port ?? process.env.VIVIC_BROWSER_CDP_PORT ?? 18800;
    this.now = now;
  }

  onPreempt(listener) {
    this.preemptListeners.add(listener);
    return () => this.preemptListeners.delete(listener);
  }

  notifyPreempt(event) {
    for (const listener of this.preemptListeners) {
      try { listener(event); } catch { /* Isolate listener faults from preemption. */ }
    }
  }

  onLifecycle(listener) {
    this.lifecycleListeners.add(listener);
    return () => this.lifecycleListeners.delete(listener);
  }

  notifyLifecycle(event) {
    for (const listener of this.lifecycleListeners) {
      try { listener(event); } catch { /* Isolate listener faults from lifecycle hooks. */ }
    }
  }

  preempt(targetId, reason = 'user_interrupt') {
    if (!validId(targetId)) invalid();
    const session = this.sessions.get(targetId);
    if (!session) return null;
    return session.preempt(reason);
  }

  setAnnotations(targetId, items) {
    if (!validId(targetId)) invalid();
    const session = this.sessions.get(targetId);
    if (!session) throw new HomeError('NO_BROWSER_PAGE', '当前没有正在运行的浏览器页面');
    return session.setAnnotations(items);
  }

  clearAnnotations(targetId) {
    if (!validId(targetId)) invalid();
    this.sessions.get(targetId)?.clearAnnotations();
  }

  requestConfirmation(targetId, spec) {
    if (!validId(targetId)) invalid();
    const session = this.sessions.get(targetId);
    if (!session) throw new HomeError('NO_BROWSER_PAGE', '当前没有正在运行的浏览器页面');
    return session.requestConfirmation(spec);
  }

  resolveConfirmation(targetId, id, choice) {
    if (!validId(targetId)) invalid();
    const session = this.sessions.get(targetId);
    if (!session) throw new HomeError('NO_BROWSER_PAGE', '当前没有正在运行的浏览器页面');
    return session.resolveConfirmation(id, choice);
  }

  async withSession(targetId, client, fallback, run, actor = { role: 'phone', deviceId: '' }) {
    const controller = new AbortController();
    const request = { targetId, controller, fallback, actor: actor.role, deviceId: actor.deviceId };
    this.connecting.add(request);
    try {
      let session = this.sessions.get(targetId);
      if (!session) {
        const signal = client.connectionSignal ?
          AbortSignal.any([controller.signal, client.connectionSignal]) : controller.signal;
        const page = await findPage(this.port, targetId, fallback, signal);
        if (controller.signal.aborted || client.connectionSignal?.aborted) forbidden();
        session = this.sessions.get(page.id);
        if (!session) {
          session = new PageSession(page, this);
          this.sessions.set(page.id, session);
        }
      }
      await session.opened.promise;
      if (controller.signal.aborted || client.connectionSignal?.aborted || client.invalidated) forbidden();
      if (session.closed) throw failure();
      return run(session);
    } finally {
      this.connecting.delete(request);
    }
  }

  async frame(p, client, actor = { role: 'phone', deviceId: '' }) {
    fields(p, ['targetId', 'profile', 'afterSeq', 'waitMs', 'maxWidth', 'quality', 'includeOverlay', 'includeElements']);
    if (!validId(p.targetId) || (p.profile !== undefined && !validId(p.profile))) invalid();
    if (p.includeOverlay !== undefined && typeof p.includeOverlay !== 'boolean') invalid();
    if (p.includeElements !== undefined && typeof p.includeElements !== 'boolean') invalid();
    for (const [value, min, max] of [[p.afterSeq, 0, Number.MAX_SAFE_INTEGER], [p.waitMs, 0, 3000],
      [p.maxWidth, 320, 1280], [p.quality, 30, 85]]) {
      if (value !== undefined && (!Number.isSafeInteger(value) || !inRange(value, min, max))) invalid();
    }
    return this.withSession(p.targetId, client, true, session => session.frame(p, client.connectionSignal, actor), actor);
  }

  async takeover(p, client, actor = { role: 'phone', deviceId: '' }) {
    fields(p, ['targetId', 'active']);
    if (!validId(p.targetId) || typeof p.active !== 'boolean') invalid();
    if (!p.active) {
      for (const req of this.connecting) {
        if (!req.fallback && req.targetId === p.targetId && (actor.role === 'phone' || req.deviceId === actor.deviceId)) {
          req.controller.abort();
        }
      }
      const session = this.sessions.get(p.targetId);
      if (session && (actor.role === 'phone' || session.grant?.deviceId === actor.deviceId)) {
        session.revoke();
      }
      return { ok: true, targetId: p.targetId, active: false };
    }
    return this.withSession(p.targetId, client, false, session => session.takeover(client, actor), actor);
  }

  input(p, client, actor = { role: 'phone', deviceId: '' }) {
    if (!validId(p?.targetId)) invalid();
    const session = this.sessions.get(p.targetId);
    if (!session) forbidden();
    session.authorize(p, client, actor);
    checkInput(p);
    if (actor.role === 'tv' || session.grant.actor === 'tv') {
      if (p.kind === 'text' || p.kind === 'drag') forbidden();
      if (session.pageState() === 'login_required' || session.pendingConfirmation?.risk === 'manual_only') {
        throw new HomeError('MANUAL_REQUIRED', '登录、验证码或付款页不支持电视直接输入，请转手机处理');
      }
    }
    const now = this.now();
    for (const [id, times] of this.rates) if (times.at(-1) <= now - 1000) this.rates.delete(id);
    const times = (this.rates.get(p.targetId) ?? []).filter(t => t > now - 1000);
    if (times.length >= 30) throw new HomeError('RATE_LIMITED', '操作太快，请稍后再试');
    if ((session.queuedInputs ?? 0) >= 8) throw new HomeError('RATE_LIMITED', '操作太快，请稍后再试');
    this.rates.set(p.targetId, [...times, now]);
    session.polling();
    session.grant.idleAtMs = now + 60000;
    session.grant.expiresAtMs = Math.min(session.grant.hardExpiresAtMs, Math.max(session.grant.expiresAtMs, now + 60000));
    const concurrent = (session.inFlightInputs ?? 0) > 0;
    if (concurrent) session.verifyObserver?.markConcurrent();
    session.inFlightInputs = (session.inFlightInputs ?? 0) + 1;
    session.queuedInputs = (session.queuedInputs ?? 0) + 1;
    const result = session.inputs.then(() => session.input(p, client, { concurrent, actor })).finally(() => {
      session.queuedInputs = Math.max(0, (session.queuedInputs ?? 1) - 1);
      session.inFlightInputs = Math.max(0, (session.inFlightInputs ?? 1) - 1);
    });
    session.inputs = result.catch(() => {});
    return result;
  }

  revokeByDevice(deviceId) {
    if (!deviceId) return;
    for (const req of this.connecting) {
      if (req.deviceId === deviceId) req.controller.abort();
    }
    for (const session of this.sessions.values()) {
      if (session.grant?.deviceId === deviceId) session.revoke();
    }
  }

  stop(p, actor = { role: 'phone', deviceId: '' }) {
    fields(p, ['targetId']);
    if (p.targetId !== undefined && !validId(p.targetId)) invalid();
    for (const req of this.connecting) {
      if ((!p.targetId || p.targetId === req.targetId) && (actor.role === 'phone' || req.deviceId === actor.deviceId)) {
        req.controller.abort();
      }
    }
    for (const session of this.sessions.values()) {
      if (!p.targetId || p.targetId === session.targetId) {
        if (actor.role === 'tv') {
          if (session.grant && session.grant.deviceId !== actor.deviceId) continue;
          if (session.grant?.deviceId === actor.deviceId) {
            session.revoke();
            continue;
          }
          continue;
        }
        session.close();
      }
    }
    return { ok: true };
  }
}
