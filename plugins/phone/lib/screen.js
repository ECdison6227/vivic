import { createHash } from 'node:crypto';

export const digest = data => createHash('sha256').update(data).digest('hex');
const payment = /支付|付款|购买|下单|订购|转账|确认订单|\b(pay|buy|purchase|checkout|subscribe)\b/i;
const send = /发送|发布|提交|分享|发帖|评论|寄出|\b(send|submit|publish|post|share)\b/i;

// Mask only recognizable formatted values, within one accessibility label. A bare year,
// short number, or word containing both capital letters and digits remains ambiguous.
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
  return masked.matchAll(/(?<![a-zA-Z0-9])(?=[A-Z0-9]*\d)[A-Z0-9]{4,8}(?![a-zA-Z0-9])/gu);
}
const suspectedCode = value => !codeSpans((value || '').normalize('NFKC')).next().done;

export function redactScreenCodes(message) {
  const normalized = message.normalize('NFKC');
  const matches = [...codeSpans(normalized)];
  if (!matches.length) return message;
  let output = normalized;
  for (const match of matches.reverse())
    output = output.slice(0, match.index) + '[已隐藏]' + output.slice(match.index + match[0].length);
  return output;
}
const destructive = /删除|清除|重置|卸载|恢复出厂|注销|格式化|停用|(?<![a-z])(?:delet(?:e|ing)|clear|eras(?:e|ing)|reset|uninstall|remov(?:e|ing)|factory|sign\s*out|deactivat(?:e|ing)|format|disable)/iu;
const destructiveLabel = value => value && destructive.test(value.normalize('NFKC').replace(/([a-z])([A-Z])/gu, '$1 $2').replace(/[_-]/gu, ' '));
const navigation = /^(?:设置|返回|主页|菜单|打开菜单|更多选项|上一页|下一页|搜索|settings|back|home|menu|open menu|more options|previous page|next page|search)$/iu;
const visible = n => n.bounds[2] > n.bounds[0] && n.bounds[3] > n.bounds[1];
const actionable = n => n.flags.enabled && (n.flags.clickable || n.actions?.includes('activate'));
function targetOf(action, s) {
  const matches = s.nodes.filter(n => visible(n) && (action.type === 'tap' ?
    actionable(n) && n.bounds[0] <= action.x && action.x < n.bounds[2] && n.bounds[1] <= action.y && action.y < n.bounds[3] :
    n.ref === action.ref));
  if (matches.length === 1) return matches[0];
}

export function inspectSnapshot(s) {
  if (typeof s?.package !== 'string' || !/^[a-zA-Z][\w.]{0,159}$/.test(s.package)) return { sensitive: 'login', app: '当前应用' };
  // The supplied Android snapshotter stops at 400 nodes and truncates text with an ellipsis.
  if (typeof s.snapshotId !== 'string' || !s.snapshotId || !Array.isArray(s.nodes) ||
      !s.nodes.length || s.nodes.length >= 400 || s.windowTitle != null && typeof s.windowTitle !== 'string') return { sensitive: 'login', app: s.package };
  const labels = [s.windowTitle || ''];
  const nodes = [];
  const labeled = new Set();
  const hasLabeledChild = new Set();
  for (const n of s.nodes) {
    if (!n || typeof n.ref !== 'string' || !n.flags || !Array.isArray(n.bounds) || n.bounds.length !== 4 ||
        !n.bounds.every(Number.isSafeInteger) || [n.text, n.contentDescription, n.viewId, n.role].some(v => v != null && typeof v !== 'string'))
      return { sensitive: 'login', app: s.package };
    labels.push([n.text, n.contentDescription, n.viewId, n.role].filter(Boolean).join(' '));
    nodes.push(Object.fromEntries(['ref','parentRef','role','text','contentDescription','viewId','bounds','flags','actions']
      .filter(k => k in n).map(k => [k, n[k]])));
  }
  // An unrelated toolbar label does not make a blank WebView or a large
  // custom-drawn content area inspectable. Android emits parents first.
  const area = n => Math.max(0, n.bounds[2] - n.bounds[0]) * Math.max(0, n.bounds[3] - n.bounds[1]);
  const largest = Math.max(...nodes.map(area));
  for (const n of nodes.toReversed()) {
    if (n.text?.trim() || n.contentDescription?.trim()) labeled.add(n.ref);
    if (labeled.has(n.ref) && n.parentRef) {
      labeled.add(n.parentRef);
      hasLabeledChild.add(n.parentRef);
    }
  }
  const label = labels.join('\n').normalize('NFKC');
  let sensitive;
  if (/(?:^|\.)(?:sms|mms|messaging|systemui)(?:\.|$)/i.test(s.package) ||
      nodes.some(n => /^com\.android\.systemui:id\/(?:notification|heads_up|keyguard)/i.test(n.viewId)) ||
      [s.windowTitle, ...nodes.flatMap(n => [n.text, n.contentDescription])].some(suspectedCode)) sensitive = 'verification_code';
  else if (/人机验证|captcha|verify.{0,12}human/i.test(label)) sensitive = 'captcha';
  else if (/验证码|校验码|动态码|动态口令|登录码|登入码|短信验证|verification.?code|one.time.?code|two.factor|\b(?:otp|pin|your code|security code)\b/i.test(label)) sensitive = 'verification_code';
  else if (/\[redacted\]|密码|password|passcode/i.test(label)) sensitive = 'password';
  else if (/登录|登入|身份验证|sign[ _-]?in|log[ _-]?in|authenticate|authentication/i.test(label) ||
      nodes.some(n => /(?:SurfaceView|TextureView)$/i.test(n.role || '') || !hasLabeledChild.has(n.ref) &&
        (n.role === 'web_view' || ['node','image'].includes(n.role) && !n.text?.trim() && area(n) > 0 && area(n) >= largest / 4)) ||
      nodes.some(n => [n.text, n.contentDescription].some(v => v?.length === 200 && v.endsWith('…'))) ||
      !labeled.size) sensitive = 'login';
  if (sensitive) return { sensitive, app: s.package };
  return { sensitive, app: s.package, snapshot: { snapshotId: s.snapshotId, package: s.package, windowTitle: s.windowTitle, nodes } };
}

export function approvalKind(action, s) {
  if (action.type === 'wait' || action.type === 'scroll' || action.type === 'global_action' && action.name !== 'notifications') return null;
  const target = targetOf(action, s);
  if (!target) return 'review';
  if (action.type === 'set_text') return target.flags.enabled && target.flags.editable && target.actions?.includes('set_text') ? null : 'review';
  if (!['activate', 'tap'].includes(action.type) || !actionable(target)) return 'review';
  // Android flattens many dialogs to generic nodes. Without a reliable dialog boundary,
  // include the visible window and its title, including warnings above a neutral button.
  if ([s.windowTitle, ...s.nodes.filter(visible).flatMap(n => [n.text, n.contentDescription, n.viewId])].some(destructiveLabel)) return 'review';
  const labels = [target.text, target.contentDescription].filter(Boolean).map(v => v.trim());
  const text = [...labels, target.viewId].join(' ');
  if (payment.test(text) && send.test(text)) return 'review';
  if (payment.test(text)) return 'payment';
  if (send.test(text)) return 'send';
  if (labels.length && !s.nodes.some(n => n.parentRef === target.ref) && labels.every(v => navigation.test(v))) return null;
  if (['com.android.launcher3', 'com.google.android.apps.nexuslauncher'].includes(s.package) &&
      target.viewId?.endsWith(':id/icon') && labels.length) return null;
  return 'review';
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

// Accept only explicit, unambiguous device fields. Never infer a recipient or currency
// from an app name, model arguments or an unlabeled number.
export function transactionEvidence(kind, action, s) {
  if (!['activate', 'tap'].includes(action.type) || !['payment', 'send'].includes(kind)) return;
  const button = targetOf(action, s);
  if (!button || !actionable(button) || !button.parentRef || approvalKind(action, s) !== kind) return;
  if (new Set(s.nodes.map(n => n.ref)).size !== s.nodes.length) return;
  const container = s.nodes.find(n => n.ref === button.parentRef);
  // A whole screen (or split-pane root) is not evidence of association. Require an
  // identified editor/form and direct siblings. Unknown or nested layouts go to the user.
  if (!container || !(container.role === 'form' ||
      /(?:^|:id\/)(?:form|composer|compose_form|message_form|checkout_form|payment_form)$/i.test(container.viewId ?? ''))) return;
  const siblings = s.nodes.filter(n => n.parentRef === container.ref && visible(n));
  const directRefs = new Set(siblings.map(n => n.ref));
  if (s.nodes.some(n => directRefs.has(n.parentRef) && visible(n))) return;
  const submitLabel = kind === 'payment' ? payment : send;
  if (siblings.some(n => n !== button && actionable(n) && submitLabel.test([n.text, n.contentDescription, n.viewId].join(' ')))) return;
  const fieldNames = {
    recipient: /^(?:收款方|收款人|收件人|接收人|发送给|商户|recipient|payee|merchant|to)$/iu,
    amount: /^(?:实付金额|付款金额|合计|总计|total|amount)$/iu,
    method: /^(?:支付方式|付款方式|payment[ _]method)$/iu,
    body: /^(?:正文|消息内容|邮件内容|message|body|message[ _]body)$/iu,
  };
  const fields = new Map();
  const required = kind === 'payment' ? ['recipient','amount','method'] : ['recipient','body'];
  for (const n of siblings.filter(n => n.flags.editable)) {
    if (!n.flags.enabled || !n.actions?.includes('set_text')) return;
    const labels = [n.viewId?.split('/').at(-1), n.contentDescription?.trim()];
    const names = Object.keys(fieldNames).filter(k => labels.some(v => v && fieldNames[k].test(v)));
    if (names.length !== 1 || fields.has(names[0]) || !required.includes(names[0])) return;
    fields.set(names[0], n.text?.trim());
  }
  const target = (button.text || button.contentDescription || '').trim();
  if (!submitLabel.test(target)) return;
  const rows = [['应用', s.package], ['对象', fields.get('recipient')], ['操作', target]];
  if (kind === 'payment') {
    const amount = fields.get('amount');
    const number = '(?:\\d+|\\d{1,3}(?:,\\d{3})+)(?:\\.\\d{1,2})?';
    const currencyAmount = new RegExp('^(?:(?:CNY|RMB|USD|EUR|GBP|[¥￥€£$])\\s*' + number +
      '|人民币\\s*' + number + '\\s*元?|' + number + '\\s*(?:元|人民币|CNY|USD|EUR|GBP))$', 'iu');
    if (!currencyAmount.test(amount ?? '')) return;
    rows.push(['支付方式', fields.get('method')], ['合计', amount]);
  } else rows.push(['正文', fields.get('body')]);
  if (!rows.every(([, v]) => v && v.length <= 320 && !/[\x00-\x1f`|\u202a-\u202e\u2066-\u2069]/u.test(v) && !/(?:…|\.\.\.)$/.test(v))) return;
  // Android assigns refs in tree order; include all nodes, refs, bounds and labels.
  const fingerprint = digest(JSON.stringify([s.package, s.windowTitle, s.nodes]));
  return { rows, fingerprint };
}
