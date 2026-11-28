import { createHash } from 'node:crypto';

export const digest = data => createHash('sha256').update(data).digest('hex');
export const isHome = name => name === 'com.android.launcher3' || name === 'com.google.android.apps.nexuslauncher';
export const systemUi = 'com.android.systemui';
export const nativeListClass = name => ['android.widget.ListView', 'android.widget.GridView', 'android.widget.ScrollView',
  'android.widget.HorizontalScrollView', 'androidx.recyclerview.widget.RecyclerView'].includes(name);
export const nativeClockClass = name => ['android.widget.TextClock', 'android.widget.AnalogClock', 'TextClock', 'AnalogClock'].includes(name);
export const nativeChronometer = name => name === 'android.widget.Chronometer';
export function clockLabels(node) {
  const labels = [node.text, node.contentDescription].filter(v => v != null && v !== '');
  return labels.length > 0 && labels.every(v =>
    /^(?:(?:[01]?[0-9]|2[0-3]):[0-5][0-9]|(?:上午|下午)\s*(?:0?[1-9]|1[0-2]):[0-5][0-9]|(?:0?[1-9]|1[0-2]):[0-5][0-9]\s*(?:AM|PM))$/iu.test(v));
}

// Only applied after the original tree proves ownership of this exact label.
// Keep all surrounding text, whitespace and punctuation for the comparison.
const day = /(?:0?[1-9]|[12]\d|3[01])/.source;
const month = /(?:0?[1-9]|1[0-2])/.source;
const englishMonth = /(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)/.source;
const weekday = /(?:Mon(?:day)?|Tue(?:sday)?|Wed(?:nesday)?|Thu(?:rsday)?|Fri(?:day)?|Sat(?:urday)?|Sun(?:day)?)/.source;
const time12 = /(?:0?[1-9]|1[0-2]):[0-5][0-9]/.source;
const clockParts = new RegExp('(?<![a-z0-9:])(?:' + [
  '(?:\\d{4}年)?' + month + '月' + day + '日(?:\\s*(?:星期|周|礼拜)[一二三四五六日天])?',
  '\\d{4}[-/.]' + month + '[-/.]' + day, month + '/' + day + '/\\d{4}',
  '(?:' + weekday + ',?\\s+)?(?:' + englishMonth + '\\s+' + day + '|' + day + '\\s+' + englishMonth + ')(?:,?\\s+\\d{4})?',
  '(?:上午|下午|AM|PM)\\s*' + time12, time12 + '\\s*(?:AM|PM)', '(?:[01]?\\d|2[0-3]):[0-5]\\d',
].join('|') + ')(?![a-z0-9:])', 'giu');

export function sameClockLabel(before, after) {
  if (before === after) return true;
  return typeof before === 'string' && typeof after === 'string' &&
    before.replace(clockParts, '') === after.replace(clockParts, '');
}

const clockProvider = /^(com\.(?:google\.)?android\.deskclock):id\/(?:base_clock|date_clock|digital_clock|analog_clock|widget_frame)$/;
export function clockWidget(node, app) {
  const provider = clockProvider.exec(node.viewId)?.[1];
  return !!provider && (provider === app || isHome(app));
}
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

function* credentialRows(node, byRef) {
  const seen = new Set();
  for (let n = node; n && !seen.has(n.ref) && !/^(?:list|menu)$/iu.test(n.role); n = byRef.get(n.parentRef)) {
    seen.add(n.ref);
    if (clickable(n) || itemRole.test(n.role)) yield n.ref;
    if (itemRole.test(n.role)) break;
  }
}

function credentialFinding(labels, byRef, app) {
  for (const [i, label] of labels.entries()) {
    if (!passwordLabel.test(label.value)) continue;
    const field = label.value.trim();
    if (label.node && credentialLabel.exec(field)?.[0] === field) {
      const rows = new Set(credentialRows(label.node, byRef));
      if (rows.size) for (const other of labels) {
        if (!other.node || other.node === label.node && other.value.trim() === field) continue;
        if (!credentialRows(other.node, byRef).some(ref => rows.has(ref))) continue;
        const reason = credentialReason(field, other.value);
        if (reason) return { reason, label };
      }
    }
    if (navigationCaption(label, byRef, app)) continue;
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

// Resource IDs identify the title/summary relationship. The visible field
// name determines which value it owns, independently of the value's format.
const buildTitle = /^(?:Build\s*号|版本号|Build number)$/iu;
const buildId = /(?<![\w.])[A-Z0-9]{4}\.\d{6}\.\d{3}(?:\.[A-Z0-9]{1,3})?(?![\w.])/gu;
const buildValue = new RegExp('^' + buildId.source + '(?: (?:dev|test|release)-keys)?$','u');
const deviceNames = [
  /(?:(?:(?:WLAN|Wi[-‐‑ ]?Fi|以太网|Ethernet|无线网卡)\s*)?MAC(?:\s*(?:地址|address))?|无线网卡地址|(?:蓝牙|Bluetooth)\s*(?:MAC\s*)?(?:地址|address))/,
  /IP(?:v[46])?\s*(?:地址|address)|(?:SIM\s*(?:卡|card)?\s*)?(?:序列号|serial number)/,
  /IMEI(?:\s*(?:SV|[12]))?|MEID|ICCID|IMSI|EID/,
  /电话号码|手机号码?|(?:mobile |my )?phone number|mobile number/,
].map(r => r.source).join('|');
const devicePrefix = /(?:(?:设备|本机)(?:的)?\s*|device\s+)?/.source;
const simSlot = /(?:\s*\((?:SIM\s*)?(?:卡\s*)?(?:插槽|槽位|卡槽|slot)?\s*\d+\))?/.source;
const settingName = new RegExp('^(' + devicePrefix + '(?:' + deviceNames + ')' + simSlot +
  '|Build\\s*号|版本号|Build number)(?:\\s*[:,=]\\s*|\\s+|$)([\\s\\S]*)$', 'iu');
const settingsResource = n => !n.viewId || /^(?:android|com\.android\.settings):id\//u.test(n.viewId);
const isTitle = n => /:id\/title$/u.test(n.viewId);
const isSummary = n => /:id\/summary$/u.test(n.viewId);
const isWrapper = n => n && !n.text && !n.contentDescription && !n.flags.clickable && !n.flags.scrollable &&
  !n.flags.editable && !n.actions?.length && n.role === 'node';

function captionOf(value) {
  if (!value) return;
  const match = settingName.exec(value.normalize('NFKC').trim());
  if (match) return { kind: buildTitle.test(match[1]) ? 'build' : 'identifier', name: match[1], value: match[2] };
}

function bareCaption(node) {
  if (!node) return;
  const captions = [node.text, node.contentDescription].filter(v => v?.trim()).map(captionOf);
  const identifier = captions.find(c => c?.kind === 'identifier' && !c.value);
  if (identifier) return identifier;
  if (captions.length && captions.every(c => c?.kind === 'build' && !c.value)) return captions[0];
}

function settingChild(node, children) {
  const seen = new Set();
  while (isWrapper(node) && !seen.has(node.ref) && children.get(node.ref)?.length === 1) {
    seen.add(node.ref);
    node = children.get(node.ref)[0];
  }
  return node;
}

function preferenceTitle(n, children, byRef) {
  if (!n.parentRef || isTitle(n)) return;
  let branch = n;
  const seen = new Set();
  while (branch.parentRef && !seen.has(branch.ref)) {
    seen.add(branch.ref);
    const group = children.get(branch.parentRef);
    const parent = byRef.get(branch.parentRef);
    const peers = group.map(child => settingChild(child, children));
    const titles = peers.filter(isTitle);
    if (isSummary(n) && titles.length === 1) return titles[0];
    // Some Settings rows give their only value a vendor-specific ID.
    // This association can mask an identifier but cannot authorize a Build exception.
    if (peers.length === 2 && titles.length === 1 && /:id\/value$/u.test(n.viewId) &&
        bareCaption(titles[0])?.kind === 'identifier') return titles[0];
    if (bareCaption(parent) && !isSummary(parent)) return parent;
    if (group.length === 1 && isWrapper(parent)) { branch = parent; continue; }
    // Collectors also emit title/value siblings without resource IDs. Use
    // only the immediately preceding title, never another row or trailing node.
    const previous = peers[group.indexOf(branch) - 1];
    if ((isSummary(n) || !n.viewId && !peers.some(isSummary)) && previous && (!previous.viewId || isTitle(previous)))
      return previous;
    break;
  }
}

function settingsOrigin(node, byRef) {
  const seen = new Set();
  while (node) {
    if (!settingsResource(node) || seen.has(node.ref)) return false;
    seen.add(node.ref);
    node = byRef.get(node.parentRef);
  }
  return true;
}

function settingsValue(label, children, byRef, privateDialog) {
  const n = label.node;
  const value = label.value.trim(), inline = captionOf(value);
  if (inline?.kind === 'identifier' && inline.value) return inline;
  if (!n) return;
  if (privateDialog && n.viewId === 'android:id/message') return { kind:'identifier', value };
  const owner = preferenceTitle(n, children, byRef);
  const title = bareCaption(owner);
  if (title?.kind === 'identifier') return { kind:'identifier', value };

  // A row can repeat its summary on the enclosing node. Its own title stays readable.
  const childTitles = children.get(n.ref)?.map(child => settingChild(child, children)).filter(isTitle);
  if (!inline && childTitles?.length === 1 && bareCaption(childTitles[0])?.kind === 'identifier')
    return { kind:'identifier', value };
  const other = captionOf(n[label.key === 'text' ? 'contentDescription' : 'text']);
  if (!inline && other?.kind === 'identifier') return { kind:'identifier', value };

  // A real preference title takes precedence over text asserted by its
  // summary. Build syntax alone (including a numeric-only branch) proves nothing.
  if (inline?.kind !== 'build' && title?.kind !== 'build' && other?.kind !== 'build') return;
  if (n.flags.editable || n.role === 'text_field' || n.actions?.includes('set_text') ||
      !settingsOrigin(n, byRef) || !settingsOrigin(owner, byRef)) return;
  if (owner && (isTitle(owner) || title) && title?.kind !== 'build') return;
  if (inline?.kind === 'build' && inline.value) return inline;
  if (title?.kind === 'build' || other?.kind === 'build' && (!other.value || other.value === value)) return { kind:'build', value };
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
  const raw = message.normalize('NFKC');
  const normalized = raw.replace(buildId, '[已隐藏]');
  if (passwordLabel.test(normalized)) return '[已隐藏含凭据的说明]';
  if (labeledCode(normalized)) return '[已隐藏含短码的说明]';
  const matches = [...codeSpans(normalized)];
  if (!matches.length) return raw === normalized ? message : normalized;
  let output = normalized;
  for (const match of matches.reverse())
    output = output.slice(0, match.index) + '[已隐藏]' + output.slice(match.index + match[0].length);
  return output;
}
const destructive = /删除|清除|清空|重置|卸载|恢复出厂(?:设置)?|注销|格式化|停用|(?<![a-z])(?:delet(?:e|ing)|trash(?:can)?\b|clear|eras(?:e|ing)|reset|uninstall|remov(?:e|ing)|factory(?: reset)?|sign\s*out|log\s*out|deactivat(?:e|ing)|format|disable)/iu;
const submission = /(?:立即|确认)?(?:支付|付款|购买|下单|订购|转[账帐]|发送(?:消息|邮件|评论)?|发布(?:消息|评论)?|发表评论|提交(?:订单|表单|申请|评论)?)|确认订单|分享|发帖|评论|寄出|\b(?:confirm payment|pay(?: now)?|payment|buy(?: now)?|purchase|checkout|check out|place (?:an? |the )?order|order now|transfer|subscribe|send(?: (?:message|email))?|submit(?: (?:order|form))?|publish|post(?: comment)?|comment|share)\b/iu;
const normalizedLabel = value => (value || '').normalize('NFKC').replace(/([a-z])([A-Z])/gu, '$1 $2').replace(/[_-]/gu, ' ').trim();
function manualVerb(value) {
  const label = normalizedLabel(value);
  return destructive.exec(label) ?? submission.exec(label);
}
const navigation = /^(?:设置|返回|主页|菜单|打开菜单|更多选项|上一页|下一页|搜索|展开|折叠|收起|settings|back|home|menu|open menu|more options|previous page|next page|search|expand|collapse)$/iu;
const area = n => Math.max(0, n.bounds[2] - n.bounds[0]) * Math.max(0, n.bounds[3] - n.bounds[1]);
export const contains = (outer, inner) => outer[0] <= inner[0] && outer[1] <= inner[1] && outer[2] >= inner[2] && outer[3] >= inner[3];
const visible = n => n.bounds[2] > n.bounds[0] && n.bounds[3] > n.bounds[1];
const clickable = n => n.flags.clickable || n.actions?.includes('activate');
const actionable = n => n.flags.enabled && clickable(n);
function tapInBounds({ x, y }, [left, top, right, bottom]) {
  return x >= left && x < right && y >= top && y < bottom;
}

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
    actionable(n) && tapInBounds(action, n.bounds) :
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
    if (nativeClockClass(n.className) || nativeChronometer(n.className) || nativeListClass(n.className) || n.className === 'android.widget.ProgressBar' ||
        (isHome(app) && n.className === 'com.android.launcher3.CellLayout')) view.className = n.className;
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
  const hidden = labels.find(l => l.value === '[redacted]' || l.truncated);
  let hiddenIdentifier, windowTitle = s.windowTitle;
  const buildLabels = new Set();
  if (app === 'com.android.settings') {
    const rows = Map.groupBy(nodes, n => n.parentRef);
    // Resolve ownership on the unmodified tree, including a value duplicated
    // between text and contentDescription. Then scan the sanitized labels.
    const dialogCaption = captionOf(s.windowTitle);
    const privateDialog = dialogCaption?.kind === 'identifier' && !dialogCaption.value;
    const values = labels.map(label => settingsValue(label, rows, byRef, privateDialog));
    for (const [i, field] of values.entries()) {
      const label = labels[i];
      if (field?.kind === 'identifier') {
        label.value = (field.name ? field.name + '：' : '') + '[已隐藏设备标识]';
        if (label.node) label.node[label.key] = label.value;
        else windowTitle = label.value;
        hiddenIdentifier ??= diagnostic('device_identifier', label.node);
      } else if (field?.kind === 'build' && buildValue.test(field.value)) buildLabels.add(label);
    }
  }
  for (const label of labels) {
    if (buildLabels.has(label)) continue;
    // A numeric-only build ID also resembles a dotted software version.
    if (label.value.search(buildId) !== -1 || !codeSpans(label.value).next().done)
      return withhold('verification_code', 'short_code', label.node);
  }
  const text = labels.map(l => l.value).join('\n');
  const match = labeledCode(text);
  if (match) {
    let offset = 0;
    const label = labels.find(l => (offset += l.value.length + 1) > match.index);
    return withhold('verification_code', 'labeled_code', label.node);
  }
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
  const largest = Math.max(...nodes.map(area));
  for (const n of nodes.toReversed()) {
    if (n.text?.trim() || n.contentDescription?.trim()) labeled.add(n.ref);
    if (labeled.has(n.ref) && n.parentRef) {
      labeled.add(n.parentRef);
      hasLabeledChild.add(n.parentRef);
    }
  }
  if (!labeled.size) return withhold('review', 'unlabeled_tree');
  const launcherWorkspace = desktop && launcherDesktop(nodes, app);
  const unreadable = s.nodes.filter(n => /(?:SurfaceView|TextureView)$/i.test(n.role || '') || !hasLabeledChild.has(n.ref) &&
    (n.role === 'web_view' || largeUnlabeledDrawing(n, largest)) && !(launcherWorkspace && launcherLayer(n, nodes, app)));
  const snapshot = { snapshotId: s.snapshotId, package: app, windowTitle, nodes };
  if (unreadable.length) {
    // A dismiss layer can keep the checked tree usable. Any other unreadable app content still requires review.
    const opaque = unreadable.find(n => {
      if (!['node','image'].includes(n.role)) return true;
      if (dismissLayer(n)) return false;
      // An empty native touch layout may coexist with readable content. Its
      // own reference still needs review unless the tree identifies a dismiss action.
      return !(n.role === 'node' && ['android.view.View','android.widget.FrameLayout'].includes(n.className) &&
        clickable(n) && !captions(n).length && contains(nodes[0].bounds, n.bounds));
    });
    if (opaque && !desktop && !tutorial) return block('review', 'opaque_region', opaque);
    return { app, snapshot, tutorial, semanticOnly: true, diagnostic: diagnostic('opaque_region', opaque ?? unreadable[0]) };
  }
  if (hiddenIdentifier) return { app, snapshot, tutorial, semanticOnly: true, diagnostic: hiddenIdentifier };
  return { app, snapshot, tutorial };
}

const backLabel = /^(?:返回(?:上一级|上一页)?|关闭|向上导航|上一页|back|close|go back|navigate up|up|previous page|nav back|arrow back|home as up)$/iu;
const hasExistingText = node => node.text !== null && node.text !== '';
const isInput = n => n.flags.editable || n.role === 'text_field' || n.actions?.includes('set_text');
const activeInput = n => (visible(n) || n.flags.focused) && isInput(n);
const filledField = s => s.nodes.find(n => activeInput(n) && hasExistingText(n));

const captions = n => [n.text, n.contentDescription].filter(v => v?.trim());
// Resource names glue a widget prefix onto the verb (btndelete, ibSend, iv_trash).
const widgetPrefix = /^(?:btn|button|ib|iv|img|icon|ic|action|fab|menu)/iu;
function resource(n) {
  const id = normalizedLabel(n.viewId?.split('/').at(-1)?.replace(/([A-Z])([A-Z][a-z])/gu, '$1 $2'));
  const prefix = widgetPrefix.exec(id)?.[0];
  // Keep standard Android IDs such as button1 intact.
  return prefix && /^[a-z]/iu.test(id.slice(prefix.length)) ? prefix + ' ' + id.slice(prefix.length) : id;
}
function manualControl(n, readCaption = true, matches = manualVerb) {
  const id = resource(n);
  const opensTrash = /^open trash$/iu.test(id.replace(widgetPrefix, '').trimStart());
  return !opensTrash && matches(id) || readCaption && captions(n).some(value =>
    !(opensTrash && /^open trash$/iu.test(normalizedLabel(value))) && matches(value));
}
const destructiveVerb = value => destructive.test(normalizedLabel(value));
const destructiveControl = n => manualControl(n, true, destructiveVerb);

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

function modalContainer(n) {
  return modal.test(normalizedLabel(n.role)) || modalContainerId.test(resource(n)) ||
    !actionable(n) && captions(n).some(v => /^(?:dialog|bottom sheet|对话框|底部弹窗)$/iu.test(v));
}

function wholeDialogTree(s, hasContainer, semantic) {
  return s.windowTitle !== s.package && modal.test(normalizedLabel(s.windowTitle)) ||
    !hasContainer && s.nodes.some(n => (semantic || visible(n)) && /^android:id\/(?:alertTitle|buttonPanel|button[123])$/.test(n.viewId));
}

function dismissLayer(n) {
  return /\b(?:scrim|touch outside|outside touch|dim(?:med|ming)?|backdrop|dismiss|mask)\b/iu.test(resource(n)) ||
    captions(n).some(label => /关闭|收起|取消|遮罩|蒙层|空白处|^(?:背景|background)$|\b(?:close|dismiss|cancel|scrim|backdrop|(?:tap|touch|click) outside)\b/iu.test(label.trim()));
}

// Pixel Launcher keeps two empty layers directly in its own drag layer: the
// wallpaper scrim and the page node described 「主屏幕」 / "Home" over the
// workspace. Neither has children or actions; icons and widgets stay checked.
function launcherLayer(n, nodes, app) {
  if (n.role !== 'node' || n.text?.trim() || clickable(n) || n.flags?.scrollable || n.flags?.editable ||
      n.actions?.length || nodes.some(c => c.parentRef === n.ref)) return false;
  if (nodes.find(p => p.ref === n.parentRef)?.viewId !== app + ':id/drag_layer') return false;
  return n.viewId === app + ':id/scrim_view' || !n.viewId && /^(?:主屏幕|Home(?: screen)?)$/i.test(n.contentDescription?.trim() ?? '');
}

// The launcher's own workspace fills its drag layer and no overview is open
// (recent-task thumbnails show other apps' pixels).
function launcherDesktop(nodes, app) {
  if (!isHome(app)) return false;
  const drag = nodes.find(n => n.viewId === app + ':id/drag_layer');
  return !!drag && nodes.some(n => n.parentRef === drag.ref && n.viewId === app + ':id/workspace' && visible(n) &&
      contains(n.bounds, drag.bounds) && contains(drag.bounds, nodes[0].bounds)) &&
    !nodes.some(n => visible(n) && /:id\/(?:overview_panel|snapshot|task\w*|split_\w+)$/.test(n.viewId ?? ''));
}

function largeUnlabeledDrawing(n, largest) {
  return ['node','image'].includes(n.role) && !n.text?.trim() && visible(n) && area(n) >= largest / 4;
}

function dismissSubtreeRefs(nodes) {
  const excluded = new Set(), dismissLabels = new Set();
  // A static caption may be nested inside the actual clickable dismiss surface.
  // Stop at that receiver: the panel next to it still has independently readable content.
  for (const n of nodes.toReversed()) {
    if (dismissLayer(n)) excluded.add(n.ref);
    if (!excluded.has(n.ref) && !backButton(n) && !dismissLabels.has(n.ref)) continue;
    if (clickable(n)) excluded.add(n.ref);
    else if (n.parentRef) dismissLabels.add(n.parentRef);
  }
  for (const n of nodes) if (excluded.has(n.parentRef)) excluded.add(n.ref);
  return excluded;
}

// Keep only geometry with cached frames so source checks can repeat the same coverage test.
export function snapshotCoverage(snapshot) {
  if (!snapshot) return;
  const [root, ...children] = snapshot.nodes;
  const coverage = { root: root.bounds };
  // On the verified desktop the wallpaper shows through the launcher's empty
  // layers; only the root must cover the frame. The window check accepts that
  // only for the system's static image wallpaper (a live one can draw anything).
  const workspace = launcherDesktop(snapshot.nodes, snapshot.package);
  const excluded = dismissSubtreeRefs(workspace ? snapshot.nodes.filter(n => !launcherLayer(n, snapshot.nodes, snapshot.package)) : snapshot.nodes);
  const hasContent = n => !excluded.has(n.ref) && n.text?.trim();
  const parents = new Set(children.map(n => n.parentRef));
  const byRef = new Map(snapshot.nodes.map(n => [n.ref, n]));
  const contentParents = new Set(), controlParents = new Set();
  for (const n of children.toReversed()) {
    const parent = byRef.get(n.parentRef);
    if (!parent || excluded.has(n.ref) || !visible(n) || !contains(parent.bounds, n.bounds)) continue;
    if (hasContent(n) || contentParents.has(n.ref)) contentParents.add(parent.ref);
    const interactive = n.flags.enabled && (clickable(n) || n.flags.editable || n.flags.scrollable ||
      n.actions?.some(a => ['set_text','scroll_forward','scroll_backward'].includes(a)));
    if (interactive || controlParents.has(n.ref)) controlParents.add(parent.ref);
  }
  // A translucent touch surface can fill its entire subtree with static captions.
  // Only a contained, independently operable child distinguishes a card from that surface.
  const largeLayer = area(root) / 4;
  const unverifiedLayer = n => visible(n) && area(n) >= largeLayer &&
    (excluded.has(n.ref) || clickable(n) && (!controlParents.has(n.ref) || !contentParents.has(n.ref)));
  if (wholeDialogTree(snapshot, false, false) || snapshot.nodes.some(n => modalContainer(n) || unverifiedLayer(n)))
    return { ...coverage, content: [] };
  if (workspace) return { ...coverage, desktop: true };
  if (parents.has(root.ref) || root.role?.toLowerCase() === 'node' || !hasContent(root))
    coverage.content = children.filter(n => visible(n) && hasContent(n) &&
      (!parents.has(n.ref) || actionable(n) && area(n) < largeLayer)).map(n => n.bounds);
  return coverage;
}

function dialogFinding(s, target, dialogWindow, semantic) {
  const byRef = new Map(s.nodes.map(n => [n.ref, n]));
  const ancestors = new Set();
  for (let n = target; n && !ancestors.has(n); n = byRef.get(n.parentRef)) ancestors.add(n);
  const containers = s.nodes.filter(modalContainer);
  const wholeWindow = dialogWindow || wholeDialogTree(s, containers.length > 0, semantic);
  // An embedded sheet can coexist with unrelated page controls in the tree.
  const container = containers.find(n => ancestors.has(n));
  if (!wholeWindow && !container) return;
  const scope = wholeWindow ? s.nodes : subtree(s.nodes, container);
  const controls = semantic ? scope : scope.filter(visible);
  const labels = controls.flatMap(captions);
  if (wholeWindow && s.windowTitle !== s.package && s.windowTitle) labels.push(s.windowTitle);
  if (scope.some(n => manualControl(n, semantic || visible(n))) || wholeWindow && s.windowTitle !== s.package && manualVerb(s.windowTitle) ||
      hasAmount(labels.join(' '))) return diagnostic('manual_dialog', target);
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

// Detection also checks fragments and resource IDs. Naming a button to the user
// requires one unambiguous, complete caption from the button itself.
const manualButtonNames = new Set([
  '发送', '确认发送', '立即发送', '发送消息', '发送邮件', '发送评论', '发布', '发布消息', '发布评论', '发表评论',
  '支付', '立即支付', '确认支付', '付款', '立即付款', '确认付款', '购买', '立即购买', '确认购买',
  '下单', '立即下单', '确认下单', '订购', '立即订购', '确认订购', '确认订单', '转账', '转帐', '确认转账', '确认转帐',
  '提交', '确认提交', '立即提交', '提交订单', '提交表单', '提交申请', '提交评论', '分享', '发帖', '评论', '寄出',
  '删除', '确认删除', '清除', '清空', '重置', '卸载', '恢复出厂', '恢复出厂设置', '注销', '格式化', '停用',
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
function backButton(n) {
  return backLabel.test(resource(n).replace(widgetPrefix, '').trimStart()) || captions(n).some(v => backLabel.test(normalizedLabel(v)));
}
export function needsInputCheck(action, snapshot) {
  if (action.type === 'set_text' || action.type === 'global_action' && action.name === 'back') return true;
  if (!['activate', 'tap'].includes(action.type)) return false;
  const target = targetOf(action, snapshot);
  return target && subtree(snapshot.nodes, target, true).some(backButton);
}

export function blankTutorialTap(action, snapshot) {
  return action.type === 'tap' && !snapshot.nodes.some(n =>
    (actionable(n) || n.text?.trim() || n.contentDescription?.trim()) &&
    tapInBounds(action, n.bounds));
}

function pageTapFinding(snapshot, target, dialogWindow) {
  // Android does not report TouchDelegate bounds in the accessibility tree.
  // Even an unambiguous hit in a different row can reach the protected receiver.
  const nodes = snapshot.nodes.filter(visible);
  let message;
  if (nodes.some(destructiveControl))
    message = '这一页有删除类按钮，请改用元素引用（activate ref）操作。删除由用户亲手完成。';
  else {
    const activation = n => actionFinding({ type: 'activate', ref: n.ref }, snapshot, false, dialogWindow);
    const direct = target && activation(target);
    if (direct?.rule === 'opaque_region') return direct;
    if (direct || nodes.some(n => !isInput(n) && manualControl(n)) || nodes.some(n => n !== target && actionable(n) && activation(n)))
      message = '这一页有需要用户亲自操作的控件，无法核实触摸范围，请改用已核验的元素引用（activate ref）操作。';
  }
  if (message) return { ...diagnostic('ambiguous_touch_area', target), message };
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
  if (action.type === 'tap') {
    const finding = pageTapFinding(s, target, dialogWindow);
    if (finding) return finding;
  }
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
    !manualControl(target) ? undefined : diagnostic('unverified_scroll', target);
  if (!['activate', 'tap'].includes(action.type) || !actionable(target)) return diagnostic('unverified_action', target);
  const child = action.type === 'activate' && action.ref !== target.ref && s.nodes.find(n => n.ref === action.ref);
  const controls = subtree(s.nodes, target, true);
  const displayed = action.type === 'activate' ? controls : controls.filter(visible);
  const labels = displayed.flatMap(captions);
  if (controls.some(backButton)) {
    const field = filledField(s);
    if (field) return diagnostic('back_with_existing_text', field);
  }
  if (controls.some(n => manualControl(n, action.type === 'activate' || visible(n)))) return diagnostic('manual_button', target);
  const largest = Math.max(...s.nodes.map(area));
  // A large picture named only by its own accessibility description stays with the user.
  if (action.type === 'activate' && largeUnlabeledDrawing(target, largest) && !dismissLayer(target) ||
      visible(target) && area(target) >= largest / 4 &&
      !controls.some(n => visible(n) && contains(target.bounds, n.bounds) && captions(n).length))
    return diagnostic('opaque_region', target);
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
  const { ScreenSample } = await import('./pixels.js');
  return new ScreenSample(raw).project();
}
