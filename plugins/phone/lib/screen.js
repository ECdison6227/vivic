import { createHash } from 'node:crypto';
import { isIP } from 'node:net';

export const digest = data => createHash('sha256').update(data).digest('hex');
export const isHome = name => name === 'com.android.launcher3' || name === 'com.google.android.apps.nexuslauncher';
export const systemUi = 'com.android.systemui';
// Native resource names from the API 35 tablet image. Bubbles containing messages
// are not education views. A launcher widget can supply arbitrary text and view IDs.
function tutorialTree(app, nodes) {
  if (!isHome(app) && app !== systemUi) return false;
  return nodes.some(n => {
    const id = n.viewId?.startsWith(app + ':id/') && n.viewId.split('/')[1];
    if (isHome(app)) return /^(?:swipe_animation|taskbar_edu_\w+)$/.test(id) ||
      [n.text, n.contentDescription].some(v => /^(?:缓慢上滑即可显示任务栏|slow-swipe up to show the taskbar)$/iu.test(v));
    return /^(?:immersive_cling_(?:title|description)|(?:stack|user)_education_(?:title|description)|manage_education_view|letterbox_education_dialog_(?:container|title)|odi_captions_tooltip_view|tv_pip_menu_edu_text_container)$/.test(id);
  });
}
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
const codeLabel = /访问码|验证码|校验码|动态码|动态口令|一次性口令|登[录入]码|安全码|短信验证|\b(?:(?:access|verification|security|one[ -]?time)\s*code|one[ -]time passcode|code|pin|otp|two[ -]factor)\b/iu;
const passcodeLabel = /口令|\bpasscode\b/iu;
const passwordLabel = /(?:临时|一次性|初始|默认|登录|账户|账号)?(?:密码|口令)|\b(?:(?:temporary|one[ -]time|initial|default|login|account|your)\s+)*(?:password|passcode|passphrase)\b/iu;
const credentialLabel = new RegExp('^(?:' + passwordLabel.source + ')(?::|$)', 'iu');

const itemRole = /^(?:list[_ -]?item|menu[_ -]?item|tab)$/i;
function navigationCaption({ node, value }, byRef, app) {
  if (!node || /:id\/summary$/.test(node.viewId)) return false;
  const title = /:id\/title$/.test(node.viewId);
  const caption = value.trim();
  const field = credentialLabel.exec(caption)?.[0];
  // A password manager can make an entire credential row clickable for copying.
  if (field?.endsWith(':') && (field === caption || !title && !itemRole.test(node.role))) return false;
  // An inline credential in the body of a clickable row is still a credential.
  if (!title && !itemRole.test(node.role) && !node.flags.clickable && !node.actions?.includes('activate') &&
      field !== caption) return false;
  const seen = new Set();
  let clickable = false;
  for (let n = node; n && !seen.has(n.ref); n = byRef.get(n.parentRef)) {
    seen.add(n.ref);
    clickable ||= n.flags.clickable || n.actions?.includes('activate');
    if (itemRole.test(n.role) || clickable && /^(?:list|menu)$/i.test(n.role)) return true;
  }
  return clickable && app === 'com.android.settings' && title;
}

function credentialReason(name, value) {
  const text = value.trim();
  if (!text) return;
  // Preserve the code reason for tokens previously classified as a labeled short code.
  if (passcodeLabel.test(name) && /^\S{1,16}$/u.test(text) && (/^\S{1,3}$/u.test(text) ||
      /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Bopomofo}]/u.test(text)))
    return 'verification_code';
  return 'password';
}

function shortPasscodeIn(line) {
  const match = passcodeLabel.exec(line);
  if (!match) return false;
  // A labeled one-time code may carry a parenthetical validity note.
  const note = /\s*[【(\[][^【()\[\]】]{1,32}[】)\]]\s*/gu;
  const before = line.slice(0, match.index).replace(note, ' ');
  const raw = line.slice(match.index + match[0].length);
  const after = raw.replace(note, ' ');
  return precedingValue.test(before) || /^(?:\s*[:=为是]|\s+is\b)\s*\S{1,16}\s*$/iu.test(after) ||
    raw !== after && /^\S{1,16}$/u.test(after.trim());
}

function credentialFinding(labels, byRef, app) {
  for (const [i, label] of labels.entries()) {
    if (!passwordLabel.test(label.value) || navigationCaption(label, byRef, app)) continue;
    const lines = label.value.trim().split(/\r?\n/);
    for (const [index, raw] of lines.entries()) {
      const line = raw.trim();
      const match = credentialLabel.exec(line);
      if (match) {
        const reason = credentialReason(match[0], line.slice(match[0].length).trim() || lines.slice(index + 1).join('\n'));
        if (reason) return { reason, label };
      }
      if (shortPasscodeIn(line)) return { reason: 'verification_code', label };
    }
    // A bare field label must be its own node. An adjacent caption on a
    // navigation button or a window title does not label the next view's value.
    const field = label.value.trim();
    if (!label.node || credentialLabel.exec(field)?.[0] !== field ||
        !field.endsWith(':') && (label.node.flags.clickable || label.node.actions?.includes('activate'))) continue;
    const b = label.node.bounds;
    for (const [j, other] of labels.entries()) {
      if (!other.node || j === i || label.node === other.node && field === other.value.trim()) continue;
      const nearby = label.node === other.node || Math.abs(i - j) === 1 && label.node.parentRef === other.node.parentRef ||
        Math.max(b[1], other.node.bounds[1]) < Math.min(b[3], other.node.bounds[3]);
      const reason = nearby && credentialReason(field, other.value);
      if (reason) return { reason, label };
    }
  }
}

const deviceIdLabel = /^(?:序列号|serial number|IMEI(?:\s*\(SIM\s*(?:卡\s*)?(?:插槽|槽位|slot)?\s*\d+\))?|(?:设备的\s*)?(?:(?:WLAN|Wi-Fi|以太网)\s*)?MAC\s*(?:地址|address)|蓝牙地址|IP\s*(?:地址|address))(?=$|[:,\s])/iu;
function identifierValue(name, value) {
  if (/^IP/i.test(name)) return value.split(/\s+/).every(v => isIP(v));
  if (/MAC|蓝牙/i.test(name)) return /^(?:[a-f\d]{2}[:-]){5}[a-f\d]{2}$|^(?:[a-f\d]{4}\.){2}[a-f\d]{4}$/iu.test(value);
  if (/^IMEI/i.test(name)) return /^\d{15,16}$/.test(value.replace(/[ -]/g, ''));
  return /^[a-z\d][a-z\d._-]*$/iu.test(value);
}

// Only a complete identifier value in its own Settings preference can take
// this path. A separate short code on the same screen still stops observation.
function maskedIdentifier(labels, i) {
  const label = labels[i];
  if (!label.node) return;
  const text = label.value.trim();
  const inline = deviceIdLabel.exec(text);
  if (inline && identifierValue(inline[0], text.slice(inline[0].length).replace(/^\s*[:,]\s*/, '').trim()))
    return inline[0] + '：[已隐藏设备标识]';
  const otherKey = label.key === 'text' ? 'contentDescription' : 'text';
  const pairedTitle = label.node[otherKey]?.normalize('NFKC').trim().replace(/:$/, '');
  if (pairedTitle && deviceIdLabel.exec(pairedTitle)?.[0] === pairedTitle && identifierValue(pairedTitle, text))
    return '[已隐藏设备标识]';
  // The collector emits each preference's title before its value. Do not
  // apply a previous row's label to later short codes in a flat list.
  for (let j = i - 1; j >= 0; j--) {
    const title = labels[j];
    if (title.node === label.node && title.value === label.value) continue;
    if (!title.node || title.node !== label.node && title.node.parentRef !== label.node.parentRef) break;
    const name = title.value.trim().replace(/:$/, '').trim();
    if (deviceIdLabel.exec(name)?.[0] === name && identifierValue(name, text)) return '[已隐藏设备标识]';
    break;
  }
}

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
  if (passwordLabel.test(normalized)) return '[已隐藏含凭据的说明]';
  if (labeledCode(normalized)) return '[已隐藏含短码的说明]';
  const matches = [...codeSpans(normalized)];
  if (!matches.length) return message;
  let output = normalized;
  for (const match of matches.reverse())
    output = output.slice(0, match.index) + '[已隐藏]' + output.slice(match.index + match[0].length);
  return output;
}
const destructive = /删除|清除|重置|卸载|恢复出厂(?:设置)?|注销|格式化|停用|(?<![a-z])(?:delet(?:e|ing)|trash(?:can)?\b|clear|eras(?:e|ing)|reset|uninstall|remov(?:e|ing)|factory(?: reset)?|sign\s*out|log\s*out|deactivat(?:e|ing)|format|disable)/iu;
const submission = /(?:立即|确认)?(?:支付|付款|购买|下单|订购|转[账帐]|发送(?:消息|邮件|评论)?|发布(?:消息|评论)?|发表评论|提交(?:订单|表单|申请|评论)?)|确认订单|分享|发帖|评论|寄出|\b(?:confirm payment|pay(?: now)?|payment|buy(?: now)?|purchase|checkout|check out|place (?:an? |the )?order|order now|transfer|subscribe|send(?: (?:message|email))?|submit(?: (?:order|form))?|publish|post(?: comment)?|comment|share)\b/iu;
const normalizedLabel = value => (value || '').normalize('NFKC').replace(/([a-z])([A-Z])/gu, '$1 $2').replace(/[_-]/gu, ' ').trim();
function manualVerb(value) {
  const label = normalizedLabel(value);
  return destructive.exec(label) ?? submission.exec(label);
}
const navigation = /^(?:设置|返回|主页|菜单|打开菜单|更多选项|上一页|下一页|搜索|展开|折叠|收起|settings|back|home|menu|open menu|more options|previous page|next page|search|expand|collapse)$/iu;
const visible = n => n.bounds[2] > n.bounds[0] && n.bounds[3] > n.bounds[1];
const nodeLabels = n => [n.text, n.contentDescription, n.viewId?.split('/').at(-1)];
const clickable = n => n.flags.clickable || n.actions?.includes('activate');
const actionable = n => n.flags.enabled && clickable(n);
export function targetOf(action, s) {
  if (action.type === 'activate') {
    // Android retains references for text and clickable nodes even when their bounds are clipped.
    // Its ACTION_CLICK executor requires the reference of the actual control.
    let ref = action.ref;
    const seen = new Set();
    while (ref && !seen.has(ref)) {
      const matches = s.nodes.filter(n => n.ref === ref);
      if (matches.length !== 1) return;
      const n = matches[0];
      if (clickable(n)) return n;
      if (ref === action.ref && n.role?.toLowerCase() !== 'text') return n;
      seen.add(ref);
      ref = n.parentRef;
    }
    return;
  }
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

export function inspectSnapshot(s, verifiedTutorial = false) {
  if (typeof s?.package !== 'string' || !/^[a-zA-Z][\w.]{0,159}$/.test(s.package))
    return { sensitive: 'review', app: '当前应用', diagnostic: diagnostic('missing_package') };
  const app = s.package;
  let tutorial = verifiedTutorial;
  let desktop = isHome(app) && !verifiedTutorial;
  const block = (reason, rule, node) => ({ app, tutorial, sensitive: reason, diagnostic: diagnostic(rule, node) });
  // On HOME an incomplete or redacted widget can withhold this observation without changing ownership.
  const withhold = (reason, rule, node) => desktop
    ? { app, withholdWidgetText: true, diagnostic: diagnostic(rule, node) } : block(reason, rule, node);
  if (typeof s.snapshotId !== 'string' || !s.snapshotId || !Array.isArray(s.nodes) || !s.nodes.length ||
      s.windowTitle != null && typeof s.windowTitle !== 'string') return withhold('review', 'incomplete_snapshot');
  if (s.nodes.length >= 400) return withhold('review', 'node_limit', s.nodes[399]);
  const labels = [];
  const addLabel = (value, node, key) => {
    if (value) labels.push({ value: value.normalize('NFKC'), node, key, truncated: value.length === 200 && value.endsWith('…') });
  };
  if (s.windowTitle !== app) addLabel(s.windowTitle);
  let passwordField, codeField, notification, keyguard;
  const fields = [], codeLabels = new Set();
  const nodes = [];
  const labeled = new Set();
  const hasLabeledChild = new Set();
  for (const n of s.nodes) {
    if (!n || typeof n.ref !== 'string' || !n.flags || !Array.isArray(n.bounds) || n.bounds.length !== 4 ||
        !n.bounds.every(Number.isSafeInteger) || [n.text, n.contentDescription, n.viewId, n.role].some(v => v != null && typeof v !== 'string') ||
        n.actions != null && !Array.isArray(n.actions)) return withhold('review', 'malformed_node', n);
    const view = Object.fromEntries(['ref','parentRef','role','text','contentDescription','viewId','bounds','flags','actions']
      .filter(k => k in n).map(k => [k, n[k]]));
    nodes.push(view);
    addLabel(n.text, view, 'text');
    addLabel(n.contentDescription, view, 'contentDescription');
    if (/^com\.android\.systemui:id\/(?:notification|heads_up|bubble_flyout_(?:text|name|message))/i.test(n.viewId)) notification ??= n;
    if (/^com\.android\.systemui:id\/keyguard/i.test(n.viewId)) keyguard ??= n;
    const hints = [n.text, n.contentDescription, n.viewId?.split('/').at(-1)].filter(Boolean).map(normalizedLabel).join(' ');
    if (n.flags.editable === true || n.role === 'text_field' || n.actions?.includes('set_text')) {
      fields.push(n);
      if (n.isPassword === true || n.flags.isPassword === true || n.flags.password === true ||
          n.text === '[redacted]' || n.contentDescription === '[redacted]') passwordField ??= n;
      if (codeLabel.test(hints) || passcodeLabel.test(hints)) codeField ??= n;
    } else if (!actionable(n) && codeLabel.test(hints)) {
      codeLabels.add(n.ref);
      if (n.parentRef) codeLabels.add(n.parentRef);
    }
  }
  tutorial ||= tutorialTree(app, nodes);
  desktop &&= !tutorial;
  if (/(?:^|\.)(?:sms|mms|messaging)(?:\.|$)/i.test(app)) return block('verification_code', 'private_package');
  if (notification) return block('verification_code', 'notification_node', notification);
  const byRef = new Map(nodes.map(n => [n.ref, n]));
  const credential = credentialFinding(labels, byRef, app);
  if (credential) return block(credential.reason, credential.reason === 'password' ? 'plaintext_password' : 'labeled_code', credential.label.node);
  if (!desktop && fields.length && !codeField) {
    for (const label of labels) {
      const n = label.node;
      if (n && /^(?:口令|passcode):?$/iu.test(label.value.trim()) && !actionable(n) && !navigationCaption(label, byRef, app)) {
        codeLabels.add(n.ref);
        if (n.parentRef) codeLabels.add(n.parentRef);
      }
    }
    codeField = fields.find(n => codeLabels.has(n.parentRef));
  }
  if (codeField) return withhold('verification_code', 'code_field', codeField);
  if (passwordField) return withhold('password', 'password_field', passwordField);
  if (keyguard) return block('overlay', 'keyguard_window', keyguard);
  if (tutorial && fields.length) return block('overlay', 'overlay_input', fields[0]);
  const text = labels.map(l => l.value).join('\n');
  let hiddenIdentifier;
  for (const [i, label] of labels.entries()) {
    if (codeSpans(label.value).next().done) continue;
    const replacement = app === 'com.android.settings' && maskedIdentifier(labels, i);
    if (!replacement) return withhold('verification_code', 'short_code', label.node);
    label.node[label.key] = replacement;
    hiddenIdentifier = label.node;
  }
  const match = labeledCode(text);
  if (match) {
    let offset = 0;
    const label = labels.find(l => (offset += l.value.length + 1) > match.index);
    return withhold('verification_code', 'labeled_code', label.node);
  }
  const hidden = labels.find(l => l.value === '[redacted]' || l.truncated);
  if (hidden) return withhold('review', 'redacted_or_truncated', hidden.node);
  const captcha = /人机验证|captcha|verify.{0,12}human/i;
  if (!desktop && (captcha.test(text) || nodes.some(n => /captcha/i.test(n.viewId))))
    return block('captcha', 'captcha', nodes.find(n => captcha.test(n.text) || captcha.test(n.contentDescription) || /captcha/i.test(n.viewId)));
  // A resource namespace can identify embedded content, but does not establish
  // that another app owns an interactive WindowManager surface above this one.
  const embedded = tutorial && nodes.find(n => n.viewId?.includes(':id/') &&
    !n.viewId.startsWith(app + ':id/') && !n.viewId.startsWith('android:id/'));
  if (embedded) return block('review', 'unverified_embedded_content', embedded);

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
    if (!desktop && !tutorial) return block('review', 'opaque_region', opaque);
    // A wallpaper or launcher layer has no accessible descendants. Its pixels are unverifiable,
    // but it does not invalidate the checked semantic labels and references on the rest of the desktop.
    return { app, snapshot, tutorial, semanticOnly: true, diagnostic: diagnostic('opaque_region', opaque) };
  }
  if (hiddenIdentifier) return { app, snapshot, tutorial, semanticOnly: true, diagnostic: diagnostic('device_identifier', hiddenIdentifier) };
  return { app, snapshot, tutorial };
}

const backLabel = /^(?:返回(?:上一级|上一页)?|向上导航|上一页|back|go back|navigate up|up|previous page|nav back|arrow back|home as up)$/iu;
const hasExistingText = node => node.text !== null && node.text !== '';
const isInput = n => n.flags.editable || n.role === 'text_field' || n.actions?.includes('set_text');
const activeInput = n => (visible(n) || n.flags.focused) && isInput(n);
const filledField = s => s.nodes.find(n => activeInput(n) && hasExistingText(n));

const captions = n => [n.text, n.contentDescription].filter(v => v?.trim());
// Resource names glue a widget prefix onto the verb (btndelete, ibSend, iv_trash).
const resource = n => normalizedLabel(n.viewId?.split('/').at(-1)?.replace(/([A-Z])([A-Z][a-z])/gu, '$1 $2')
  .replace(/^(btn|button|ib|iv|img|icon|ic|action|fab|menu)(?=[a-z])/iu, '$1 '));

// The Android collector emits parents before children. Text on a non-clickable
// child labels a composite button; a nested clickable control has its own action.
function subtree(nodes, root, ownCaption = false) {
  const refs = new Set([root.ref]);
  const result = [root];
  for (const n of nodes) {
    if (!refs.has(n.parentRef) || ownCaption && actionable(n)) continue;
    refs.add(n.ref);
    result.push(n);
  }
  return result;
}

const modal = /\b(?:dialog|alertdialog|bottom\s*(?:sheet|popup)|action\s*sheet|modal|popup\s*window|parent\s*panel)\b|对话框|底部弹窗|底部面板/iu;
const modalContainerId = /\b(?:dialog|bottom\s*(?:sheet|popup)|action\s*sheet|sheet container|modal|popup\s*window|parent\s*panel)(?:\s+(?:container|layout|root|panel|content|view))*$/iu;
const amount = /(?:\p{Sc}|人民币|\b(?:CNY|RMB|USD|EUR|GBP|JPY|HKD))\s*[-+]?\s*\d|\d\s*(?:\p{Sc}|元|人民币|美元|欧元|英镑|(?:CNY|RMB|USD|EUR|GBP|JPY|HKD)\b)|(?:金额|应付|合计|总[价额]|\b(?:amount|total|balance due)\b)\s*[:：]?\s*\d/iu;
const hasAmount = text => amount.test(text.normalize('NFKC'));
const recipient = /^(?:收件人|收款人|接收者|抄送|密送)(?:\s|[:：]|$)|^(?:recipients?|payee|to|cc|bcc)(?:\s*[:：].*|\s+(?:field|input|address|chip|name))?$/iu;
const recipientId = /\b(?:recipients?|payee|cc|bcc)\b|\b(?:to (?:field|address|input)|(?:field|input|address) to)\b/iu;
const transaction = /结[账帐]|收银|支付|付款|转[账帐]|确认订单|发送|写邮件|撰写邮件|\b(?:checkout|check out|payment|pay|send|compose|transfer)\b/iu;
const primaryCaption = /^(?:确定|确认|完成|保存|继续|下一步|应用|好|好的|ok|yes|confirm|done|save|continue|next|finish|apply|proceed)$/iu;
const primaryId = /\b(?:primary|positive|submit|confirm|save|done|finish|cta|button1)\b/iu;

function dialogFinding(s, target, dialogWindow, semantic) {
  const byRef = new Map(s.nodes.map(n => [n.ref, n]));
  const ancestors = new Set();
  for (let n = target; n && !ancestors.has(n); n = byRef.get(n.parentRef)) ancestors.add(n);
  const containers = s.nodes.filter(n => modal.test(normalizedLabel(n.role)) ||
    modalContainerId.test(resource(n)) || !actionable(n) && captions(n).some(v => /^(?:dialog|bottom sheet|对话框|底部弹窗)$/iu.test(v)));
  const wholeWindow = dialogWindow || s.windowTitle !== s.package && modal.test(normalizedLabel(s.windowTitle)) ||
    (!containers.length && s.nodes.some(n => (semantic || visible(n)) && /^android:id\/(?:alertTitle|buttonPanel|button[123])$/.test(n.viewId)));
  // An embedded sheet can coexist with unrelated page controls in the tree.
  const container = containers.find(n => ancestors.has(n));
  if (!wholeWindow && !container) return;
  const scope = wholeWindow ? s.nodes : subtree(s.nodes, container);
  const controls = semantic ? scope : scope.filter(visible);
  const labels = controls.flatMap(captions);
  if (wholeWindow && s.windowTitle !== s.package && s.windowTitle) labels.push(s.windowTitle);
  if (labels.some(manualVerb) || controls.some(n => manualVerb(resource(n))) || hasAmount(labels.join(' '))) return diagnostic('manual_dialog', target);
}

function transactionPage(s) {
  const title = s.windowTitle !== s.package && s.windowTitle;
  if (title && (hasAmount(title) || transaction.test(normalizedLabel(title)))) return true;
  const nodes = s.nodes.filter(visible);
  return hasAmount(nodes.flatMap(captions).join(' ')) || nodes.some(n =>
    captions(n).some(v => recipient.test(v.trim())) || recipientId.test(resource(n)) ||
    isInput(n) && (resource(n).toLowerCase() === 'to' || [...captions(n), resource(n)].some(v => /金额|\bamount\b/iu.test(v))) ||
    !actionable(n) && (/\b(?:title|heading)\b/iu.test(resource(n)) || n.role === 'heading') && captions(n).some(v => transaction.test(v)));
}

function formPrimary(target, labels) {
  const id = resource(target);
  if (isInput(target) || /^(?:tab|checkbox|radio|switch)$/iu.test(target.role) ||
      /\b(?:secondary|negative|neutral|button[23]|tab)\b/iu.test(id)) return false;
  return labels.some(v => primaryCaption.test(v.trim())) || primaryId.test(id) || submission.test(id);
}

function controlNodes(target, s, action) {
  const scope = subtree(s.nodes, target, true);
  return action.type === 'activate' ? scope : scope.filter(visible);
}
// Detection also checks fragments and resource IDs. Naming a button to the user
// requires one unambiguous, complete caption from the button itself.
const manualButtonNames = new Set([
  '发送', '确认发送', '立即发送', '发送消息', '发送邮件', '发送评论', '发布', '发布消息', '发布评论', '发表评论',
  '支付', '立即支付', '确认支付', '付款', '立即付款', '确认付款', '购买', '立即购买', '确认购买',
  '下单', '立即下单', '确认下单', '订购', '立即订购', '确认订购', '确认订单', '转账', '转帐', '确认转账', '确认转帐',
  '提交', '确认提交', '立即提交', '提交订单', '提交表单', '提交申请', '提交评论', '分享', '发帖', '评论', '寄出',
  '删除', '确认删除', '清除', '重置', '卸载', '恢复出厂', '恢复出厂设置', '注销', '格式化', '停用',
  'send', 'send message', 'send email', 'confirm send', 'pay', 'pay now', 'payment', 'confirm payment',
  'buy', 'buy now', 'purchase', 'checkout', 'check out', 'place order', 'place an order', 'place the order',
  'order now', 'transfer', 'subscribe', 'submit', 'submit order', 'submit form', 'publish', 'post', 'post comment',
  'comment', 'share', 'delete', 'confirm delete', 'trash', 'clear', 'erase', 'reset', 'uninstall', 'remove',
  'factory reset', 'sign out', 'log out', 'deactivate', 'format', 'disable',
]);
const normalizeCaption = caption => caption.normalize('NFKC').trim().replace(/\s+/gu, ' ');

function buttonName(controls, labels, snapshot, action) {
  const name = labels[0];
  if (!name || name.length > 20) return;
  const key = name.toLowerCase();
  if ((!manualButtonNames.has(key) && !primaryCaption.test(name)) || labels.some(label => label.toLowerCase() !== key)) return;
  if (action.type === 'tap' && !controls.some(n => visible(n) && captions(n).length)) return;
  // Recipient chips and editable fields can expose their values through static children.
  const valueRefs = new Set();
  for (const n of snapshot.nodes) {
    if (isInput(n) && captions(n).some(v => normalizeCaption(v).toLowerCase() === key)) return;
    if (valueRefs.has(n.parentRef) || isInput(n) || recipientId.test(resource(n)) ||
        captions(n).some(v => recipient.test(v.trim()))) valueRefs.add(n.ref);
  }
  if (!controls.some(n => valueRefs.has(n.ref))) return name;
}
function backButton(target, labels) {
  return target && (backLabel.test(resource(target)) ||
    labels.some(v => backLabel.test(normalizedLabel(v))));
}
export function needsInputCheck(action, snapshot) {
  if (action.type === 'set_text' || action.type === 'global_action' && action.name === 'back') return true;
  if (!['activate', 'tap'].includes(action.type)) return false;
  const target = targetOf(action, snapshot);
  const child = action.type === 'activate' && action.ref !== target?.ref && snapshot.nodes.find(n => n.ref === action.ref);
  return target && (backButton(target, controlNodes(target, snapshot, action).flatMap(captions)) || child && backButton(child, captions(child)));
}

export function blankTutorialTap(action, snapshot) {
  return action.type === 'tap' && !snapshot.nodes.some(n =>
    (actionable(n) || n.text?.trim() || n.contentDescription?.trim()) &&
    n.bounds[0] <= action.x && action.x < n.bounds[2] && n.bounds[1] <= action.y && action.y < n.bounds[3]);
}

export function actionFinding(action, s, semanticOnly = false, dialogWindow = false) {
  if (action.type === 'wait') return;
  if (action.type === 'global_action') {
    if (action.name === 'back') {
      const field = filledField(s);
      return field && diagnostic('back_with_existing_text', field);
    }
    return ['home', 'recents'].includes(action.name) ? undefined : diagnostic('global_action');
  }
  const target = targetOf(action, s);
  if (!target || !target.flags.enabled) {
    const requested = action.ref && s.nodes.filter(n => n.ref === action.ref);
    return diagnostic('ambiguous_or_disabled_target', target ?? (requested?.length === 1 ? requested[0] : undefined));
  }
  if (semanticOnly && !['activate', 'scroll'].includes(action.type) && !(action.type === 'set_text' && !isHome(s.package)))
    return diagnostic(isHome(s.package) ? 'unverified_desktop_target' : 'unverified_visual_target', target);
  if (action.type === 'set_text') {
    if (!(target.role === 'text_field' && target.flags.editable && target.actions?.includes('set_text')))
      return diagnostic('unverified_text_input', target);
    return hasExistingText(target) ? diagnostic('replace_existing_text', target) : undefined;
  }
  if (action.type === 'scroll') return target.flags.scrollable && target.actions?.includes('scroll_' + action.direction) &&
    !nodeLabels(target).some(manualVerb) ? undefined : diagnostic('unverified_scroll', target);
  if (!['activate', 'tap'].includes(action.type) || !actionable(target)) return diagnostic('unverified_action', target);
  const child = action.type === 'activate' && action.ref !== target.ref && s.nodes.find(n => n.ref === action.ref);
  const controls = controlNodes(target, s, action);
  const labels = controls.flatMap(captions);
  if (backButton(target, labels) || child && backButton(child, captions(child))) {
    const field = filledField(s);
    if (field) return diagnostic('back_with_existing_text', field);
  }
  if (labels.some(manualVerb) || controls.some(n => manualVerb(resource(n)))) return diagnostic('manual_button', target);
  const dialog = dialogFinding(s, child || target, dialogWindow, action.type === 'activate');
  if (dialog) return dialog;
  if (s.nodes.some(n => isInput(n) && n.text?.length)) {
    if (formPrimary(target, labels) || child && formPrimary(child, captions(child))) return diagnostic('filled_form_primary', target);
    const namedTab = target.role === 'tab' && labels.some(v => /[\p{L}\p{N}]/u.test(v));
    if (target.role !== 'text_field' && !namedTab && (!labels.length || !labels.every(v => navigation.test(normalizedLabel(v)))))
      return diagnostic('unclear_draft_action', target);
  }
  if (!labels.length && transactionPage(s)) return diagnostic('unlabeled_transaction_action', target);
}

// Only a visible action name belongs in progress events. An accessible caption
// can also contain a recipient, a price, or the whole draft.
export function pressInstruction(action, snapshot, finding = snapshot && actionFinding(action, snapshot)) {
  const target = snapshot && ['activate', 'tap'].includes(action.type) && targetOf(action, snapshot);
  const controls = target && actionable(target) && !isInput(target) ? subtree(snapshot.nodes, target, true) : [];
  const labels = controls.flatMap(captions).map(normalizeCaption);
  if (finding?.rule === 'back_with_existing_text' && labels.every(label => backLabel.test(label))) return {
    current: '页面中有已填写的输入框，返回可能保存或丢弃内容。请你在独占画面核对草稿后决定是否返回，再交还平板。',
    prompt: '返回可能丢失或保存草稿，请你自己决定',
  };
  const canName = !finding || ['manual_button', 'filled_form_primary', 'manual_dialog'].includes(finding.rule);
  const button = canName && buttonName(controls, labels, snapshot, action);
  const prompt = button ? '请你自己按『' + button + '』' : '请打开画面，亲自完成最后一步';
  let current = '请核对独占画面中的目标和后果。如需继续，请你自己按画面提示完成，再交还平板。';
  if (finding?.rule === 'replace_existing_text') current = '输入框中已有内容或无法核实为空，请你在独占画面核对并亲自修改，再交还平板。';
  else if (finding?.rule === 'unclear_draft_action') current = '页面已有填写内容，当前按钮的用途不明确。请你在独占画面核对后自己按，再交还平板。';
  else if (button) current = '请核对独占画面，请你自己按「' + button + '」完成，再交还平板。';
  return { current, prompt };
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
