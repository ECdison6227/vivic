import { createHash } from 'node:crypto';

export const digest = data => createHash('sha256').update(data).digest('hex');
export const isHome = name => name === 'com.android.launcher3' || name === 'com.google.android.apps.nexuslauncher';
// Mask only recognizable formatted values, within one accessibility label. A bare year,
// short number, or word containing both letters and digits remains ambiguous.
const formatted = [
  /(?:人民币|[¥￥$€£]|\b(?:CNY|RMB|USD|EUR|GBP)\s*)\s*\d+(?:,\d{3})*(?:\.\d{1,2})?(?![\dA-Za-z])/giu,
  /(?<![\w.])\d+(?:,\d{3})*(?:\.\d{1,2})?\s*(?:元|人民币|美元|欧元|英镑|(?:USD|CNY|EUR|GBP)\b)/giu,
  /(?<!\w)(?:\d{4}[-/.](?:0?[1-9]|1[0-2])[-/.](?:0?[1-9]|[12]\d|3[01])|(?:0?[1-9]|[12]\d|3[01])[-/.](?:0?[1-9]|[12]\d|3[01])[-/.]\d{4})(?!\w)/gu,
  /(?<!\d)\d{4}年(?:\d{1,2}月(?:\d{1,2}[日号])?)?/gu,
  /(?<!\w)(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,6})?)?(?!\w)/gu,
  /(?<!\w)(?:(?:\+?1[-. ]?)?(?:\(\d{3}\)|\d{3})[-. ]\d{3}[-. ]\d{4}|(?:\+86[- ]?)?1[3-9]\d[- ]\d{4}[- ]\d{4}|0\d{2,3}-\d{7,8})(?!\w)/gu,
  /(?:\b(?:tel(?:ephone)?|phone)\s*[:：]|(?:电话|手机号)\s*[:：])\s*\d{7,15}(?!\w)/giu,
  /(?<!\w)(?:(?:v(?:ersion)?\s*|版本\s*)\d+(?:\.\d+)+|\d+\.\d+\.\d+(?:\.\d+)*)(?![\w.])/giu,
];
function codeSpans(text) {
  let masked = text;
  for (const format of formatted) masked = masked.replace(format, match => ' '.repeat(match.length));
  return masked.matchAll(/(?<![a-z0-9])(?=[a-z0-9]{0,7}\d)[a-z0-9]{4,8}(?![a-z0-9])/giu);
}
// Test user-visible values, not resource IDs or accessibility refs. A label and its
// value may be in separate nodes. Explicitly labeled short codes can be all letters.
const codeLabel = /访问码|验证码|校验码|动态码|口令|登[录入]码|安全码|短信验证|\b(?:(?:access|verification|security|one[ -]?time)\s*code|code|passcode|pin|otp|two[ -]factor)\b/iu;
// A value can be next to the label, follow a short explanatory clause ("有效期五分钟："),
// or precede the label ("blue is your OTP"). A separator can also be a node boundary.
const shortValue = /^[\s"'“「(（【\[]*([a-z0-9_@*#+!-]{1,16})(?![a-z0-9_@*#+!-])/iu;
const assignedValue = /^[^\n:：=]{0,24}?(?:[:：=为是]|\bis\b)\s*["'“「(（【\[]?[^\s"'”」，。]{1,16}(?=[\s"'”」，。]|$)/iu;
const precedingValue = /(?:^|[^a-z0-9_@*#!-])([a-z0-9_@*#!-]{1,16})(?:\s+is\s+(?:your\s+)?|\s*是(?:您的|你的)?|\s*[:：=（(]|\n)\s*$/iu;
// Also catch an isolated token with explanatory text between it and the label.
// Bound the local window; this does not inspect the rest of the screen or a whole log.
const isolatedValue = /(?:^|[^a-z0-9_@*#!+\s-])\s*[a-z0-9_@*#!+-]{1,16}\s*(?=$|[^a-z0-9_@*#!+\s-])/iu;
function labeledCode(text) {
  for (const match of text.matchAll(new RegExp(codeLabel, 'giu'))) {
    const end = match.index + match[0].length;
    const after = text.slice(end, end + 64);
    const before = text.slice(Math.max(0, match.index - 64), match.index);
    if (assignedValue.test(after) || shortValue.test(after) || precedingValue.test(before) ||
        isolatedValue.test(before) || isolatedValue.test(after)) return match;
  }
  return false;
}

export function redactScreenCodes(message) {
  const normalized = message.normalize('NFKC');
  if (labeledCode(normalized)) return '[已隐藏含短码的说明]';
  const matches = [...codeSpans(normalized)];
  if (!matches.length) return message;
  let output = normalized;
  for (const match of matches.reverse())
    output = output.slice(0, match.index) + '[已隐藏]' + output.slice(match.index + match[0].length);
  return output;
}
const destructive = /删除|清除|重置|卸载|恢复出厂(?:设置)?|注销|格式化|停用|(?<![a-z])(?:delet(?:e|ing)|clear|eras(?:e|ing)|reset|uninstall|remov(?:e|ing)|factory(?: reset)?|sign\s*out|log\s*out|deactivat(?:e|ing)|format|disable)/iu;
const submission = /(?:立即|确认)?(?:支付|付款|购买|下单|订购|转[账帐]|发送(?:消息|邮件|评论)?|发布(?:消息|评论)?|发表评论|提交(?:订单|表单|申请|评论)?)|确认订单|分享|发帖|评论|寄出|\b(?:confirm payment|pay(?: now)?|payment|buy(?: now)?|purchase|checkout|check out|place (?:an? |the )?order|order now|transfer|subscribe|send(?: (?:message|email))?|submit(?: (?:order|form))?|publish|post(?: comment)?|comment|share)\b/iu;
const normalizedLabel = value => (value || '').normalize('NFKC').replace(/([a-z])([A-Z])/gu, '$1 $2').replace(/[_-]/gu, ' ').trim();
function manualVerb(value) {
  const label = normalizedLabel(value);
  return destructive.exec(label) ?? submission.exec(label);
}
const navigation = /^(?:设置|返回|主页|菜单|打开菜单|更多选项|上一页|下一页|搜索|settings|back|home|menu|open menu|more options|previous page|next page|search)$/iu;
const visible = n => n.bounds[2] > n.bounds[0] && n.bounds[3] > n.bounds[1];
const nodeLabels = n => [n.text, n.contentDescription, n.viewId?.split('/').at(-1)];
const actionable = n => n.flags.enabled && (n.flags.clickable || n.actions?.includes('activate'));
function targetOf(action, s) {
  const matches = s.nodes.filter(n => visible(n) && (action.type === 'tap' ?
    actionable(n) && n.bounds[0] <= action.x && action.x < n.bounds[2] && n.bounds[1] <= action.y && action.y < n.bounds[3] :
    n.ref === action.ref));
  if (matches.length === 1) return matches[0];
}

// Only these fixed Android roles and numeric pixel bounds may enter diagnostic logs.
const roles = new Set(['button','checkbox','switch','radio','text','text_field','image','list','scroll_view',
  'web_view','node','surfaceview','textureview']);
export function diagnostic(rule, node) {
  const type = typeof node?.role === 'string' && node.role.toLowerCase();
  const bounds = node?.bounds;
  return { rule, role: node ? (roles.has(type) ? type : 'unknown') : 'window',
    bounds: Array.isArray(bounds) && bounds.length === 4 && bounds.every(Number.isSafeInteger) ? [...bounds] : null };
}

export function inspectSnapshot(s) {
  if (typeof s?.package !== 'string' || !/^[a-zA-Z][\w.]{0,159}$/.test(s.package))
    return { sensitive: 'review', app: '当前应用', diagnostic: diagnostic('missing_package') };
  const app = s.package, home = isHome(app);
  const block = (reason, rule, node) => ({ app, sensitive: reason, diagnostic: diagnostic(rule, node) });
  // On HOME an incomplete or redacted widget can withhold this observation without changing ownership.
  const withhold = (reason, rule, node) => home
    ? { app, withholdWidgetText: true, diagnostic: diagnostic(rule, node) } : block(reason, rule, node);
  if (typeof s.snapshotId !== 'string' || !s.snapshotId || !Array.isArray(s.nodes) || !s.nodes.length ||
      s.windowTitle != null && typeof s.windowTitle !== 'string') return withhold('review', 'incomplete_snapshot');
  if (s.nodes.length >= 400) return withhold('review', 'node_limit', s.nodes[399]);
  const labels = [];
  const addLabel = (value, node) => {
    if (value) labels.push({ value: value.normalize('NFKC'), node, truncated: value.length === 200 && value.endsWith('…') });
  };
  if (s.windowTitle !== app) addLabel(s.windowTitle);
  let passwordField, codeField, notification;
  const fields = [], codeLabels = new Set();
  const nodes = [];
  const labeled = new Set();
  const hasLabeledChild = new Set();
  for (const n of s.nodes) {
    if (!n || typeof n.ref !== 'string' || !n.flags || !Array.isArray(n.bounds) || n.bounds.length !== 4 ||
        !n.bounds.every(Number.isSafeInteger) || [n.text, n.contentDescription, n.viewId, n.role].some(v => v != null && typeof v !== 'string') ||
        n.actions != null && !Array.isArray(n.actions)) return withhold('review', 'malformed_node', n);
    addLabel(n.text, n);
    addLabel(n.contentDescription, n);
    if (/^com\.android\.systemui:id\/(?:notification|heads_up|keyguard)/i.test(n.viewId)) notification ??= n;
    const hints = [n.text, n.contentDescription, n.viewId?.split('/').at(-1)].filter(Boolean).map(normalizedLabel).join(' ');
    if (n.flags.editable === true || n.role === 'text_field' || n.actions?.includes('set_text')) {
      fields.push(n);
      if (n.isPassword === true || n.flags.isPassword === true || n.flags.password === true ||
          n.text === '[redacted]' || n.contentDescription === '[redacted]') passwordField ??= n;
      if (codeLabel.test(hints)) codeField ??= n;
    } else if (!actionable(n) && codeLabel.test(hints)) {
      codeLabels.add(n.ref);
      if (n.parentRef) codeLabels.add(n.parentRef);
    }
    nodes.push(Object.fromEntries(['ref','parentRef','role','text','contentDescription','viewId','bounds','flags','actions']
      .filter(k => k in n).map(k => [k, n[k]])));
  }
  if (/(?:^|\.)(?:sms|mms|messaging|systemui)(?:\.|$)/i.test(app)) return block('verification_code', 'private_package');
  if (notification) return block('verification_code', 'notification_node', notification);
  if (!home) codeField ??= fields.find(n => codeLabels.has(n.parentRef));
  if (codeField) return withhold('verification_code', 'code_field', codeField);
  if (passwordField) return withhold('password', 'password_field', passwordField);
  const text = labels.map(l => l.value).join('\n');
  const code = labels.find(l => !codeSpans(l.value).next().done);
  if (code) return withhold('verification_code', 'short_code', code.node);
  const match = labeledCode(text);
  if (match) {
    let offset = 0;
    const label = labels.find(l => (offset += l.value.length + 1) > match.index);
    return withhold('verification_code', 'labeled_code', label.node);
  }
  const hidden = labels.find(l => l.value === '[redacted]' || l.truncated);
  if (hidden) return withhold('review', 'redacted_or_truncated', hidden.node);
  const captcha = /人机验证|captcha|verify.{0,12}human/i;
  if (!home && (captcha.test(text) || nodes.some(n => /captcha/i.test(n.viewId))))
    return block('captcha', 'captcha', nodes.find(n => captcha.test(n.text) || captcha.test(n.contentDescription) || /captcha/i.test(n.viewId)));

  // Android emits parents first. A launcher layout may have no text of its own, or only a content description.
  const area = n => Math.max(0, n.bounds[2] - n.bounds[0]) * Math.max(0, n.bounds[3] - n.bounds[1]);
  const largest = Math.max(...nodes.map(area));
  for (const n of nodes.toReversed()) {
    if (n.text?.trim() || n.contentDescription?.trim()) labeled.add(n.ref);
    if (labeled.has(n.ref) && n.parentRef) {
      labeled.add(n.parentRef);
      hasLabeledChild.add(n.parentRef);
    }
  }
  if (!labeled.size) return withhold('review', 'unlabeled_tree');
  const opaque = nodes.find(n => /(?:SurfaceView|TextureView)$/i.test(n.role || '') || !hasLabeledChild.has(n.ref) &&
    (n.role === 'web_view' || ['node','image'].includes(n.role) && !n.text?.trim() && area(n) > 0 && area(n) >= largest / 4));
  const snapshot = { snapshotId: s.snapshotId, package: app, windowTitle: s.windowTitle, nodes };
  if (opaque) {
    if (!home) return block('review', 'opaque_region', opaque);
    // A wallpaper or launcher layer has no accessible descendants. Its pixels are unverifiable,
    // but it does not invalidate the checked semantic labels and references on the rest of the desktop.
    return { app, snapshot, semanticOnly: true, diagnostic: diagnostic('opaque_region', opaque) };
  }
  return { app, snapshot };
}

export function actionFinding(action, s, semanticOnly = false) {
  if (action.type === 'wait') return;
  if (action.type === 'global_action') return ['home', 'back', 'recents'].includes(action.name) ? undefined : diagnostic('global_action');
  const target = targetOf(action, s);
  if (!target || !target.flags.enabled) return diagnostic('ambiguous_or_disabled_target', target);
  // Keep the ordinary navigation/icon checks below. Without pixels only a semantic activation can target a view.
  if (semanticOnly && action.type !== 'activate') return diagnostic('unverified_desktop_target', target);
  if (action.type === 'set_text') return target.role === 'text_field' && target.flags.editable && target.actions?.includes('set_text')
    ? undefined : diagnostic('unverified_text_input', target);
  if (action.type === 'scroll') return target.flags.scrollable && target.actions?.includes('scroll_' + action.direction) &&
    !nodeLabels(target).some(manualVerb) ? undefined : diagnostic('unverified_scroll', target);
  if (!['activate', 'tap'].includes(action.type) || !actionable(target)) return diagnostic('unverified_action', target);
  if (s.windowTitle !== s.package && manualVerb(s.windowTitle)) return diagnostic('manual_window_action');
  const manual = s.nodes.find(n => visible(n) && nodeLabels(n).some(manualVerb));
  if (manual) return diagnostic('manual_button_or_dialog', manual);
  const labels = [target.text, target.contentDescription].filter(Boolean).map(v => v.trim());
  if (labels.length && !s.nodes.some(n => n.parentRef === target.ref) && labels.every(v => navigation.test(v))) return;
  if (!(isHome(s.package) && target.viewId?.endsWith(':id/icon') && labels.length)) return diagnostic('unverified_button', target);
}

// Copy a short button caption only. Form values, recipients and instructions embedded
// in long labels do not belong in the task status or progress event.
export function pressInstruction(action, snapshot) {
  const target = snapshot && targetOf(action, snapshot);
  if (target && actionable(target)) {
    for (const label of [target.text, target.contentDescription].map(normalizedLabel)) {
      const verb = manualVerb(label);
      const neutral = navigation.test(label) || /^(?:好|好的|确定|确认|继续|完成|允许|OK|Yes|Confirm|Continue|Next|Done|Allow)$/iu.test(label);
      const button = neutral ? label : verb?.index === 0 && verb[0];
      if (button) return '请核对独占画面，请你自己按「' + button + '」完成，再交还平板。';
    }
  }
  return '请核对独占画面中的目标和后果。如需继续，请你自己按画面提示完成，再交还平板。';
}

export async function projectFrame(raw) {
  const { getImageMetadata, resizeToJpeg } = await import('openclaw/plugin-sdk/media-runtime');
  const native = await getImageMetadata(raw);
  if (!native?.width || !native.height || native.width * native.height > 12000000) throw Error('画面无效');
  const jpeg = await resizeToJpeg({ buffer: raw, maxSide: 1280, quality: 82, withoutEnlargement: true });
  const { width, height } = await getImageMetadata(jpeg);
  return { format: 'jpeg', base64: jpeg.toString('base64'), width, height, nativeWidth: native.width,
    nativeHeight: native.height, capturedAtMs: Date.now(), signature: digest(raw) };
}
