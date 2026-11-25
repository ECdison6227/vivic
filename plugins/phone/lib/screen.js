import { createHash } from 'node:crypto';

export const digest = data => createHash('sha256').update(data).digest('hex');
const payment = /支付|付款|购买|下单|订购|转账|确认订单|\b(pay|buy|purchase|checkout|subscribe)\b/i;
const send = /发送|发布|提交|分享|发帖|评论|寄出|\b(send|submit|publish|post|share)\b/i;

export function inspectSnapshot(s) {
  if (!s || typeof s.snapshotId !== 'string' || !s.snapshotId || !Array.isArray(s.nodes)) throw Error('需要新的语义观察');
  if (typeof s.package !== 'string' || !/^[a-zA-Z][\w.]{0,159}$/.test(s.package)) return { sensitive: 'login', app: '当前应用' };
  // The supplied Android snapshotter stops at 400 nodes and truncates text with an ellipsis.
  if (!s.nodes.length || s.nodes.length >= 400) return { sensitive: 'login', app: s.package };
  const labels = [s.windowTitle || ''];
  const nodes = [];
  const labeled = new Set();
  const hasLabeledChild = new Set();
  for (const n of s.nodes) {
    if (!n || typeof n.ref !== 'string' || !n.flags || !Array.isArray(n.bounds) || n.bounds.length !== 4 ||
        !n.bounds.every(Number.isSafeInteger)) throw Error('语义观察格式无效');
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
  if (/人机验证|captcha|verify.{0,12}human/i.test(label)) sensitive = 'captcha';
  else if (/验证码|校验码|动态码|动态口令|登录码|登入码|短信验证|verification.?code|one.time.?code|two.factor|\b(?:otp|pin|your code|security code)\b|(?<!\d)\d{6}(?!\d)/i.test(label)) sensitive = 'verification_code';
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
  const nodes = s.nodes.filter(n => n.ref === action.ref ||
    action.type === 'tap' && n.bounds[0] <= action.x && action.x < n.bounds[2] && n.bounds[1] <= action.y && action.y < n.bounds[3]);
  const text = nodes.map(n => [n.text, n.viewId, n.contentDescription].join(' ')).join(' ');
  if (payment.test(text)) return 'payment';
  if (send.test(text)) return 'send';
  if (['com.android.settings', 'com.android.launcher3', 'com.google.android.apps.nexuslauncher'].includes(s.package) && action.type !== 'global_action') return null;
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
  const visible = s.nodes.filter(n => n.bounds[2] > n.bounds[0] && n.bounds[3] > n.bounds[1]);
  const fields = visible.flatMap(n => [...new Set([n.text, n.contentDescription].filter(Boolean).map(v => v.trim()))]);
  const targets = visible.filter(n => action.type === 'activate' ? n.ref === action.ref :
    n.flags.clickable && n.bounds[0] <= action.x && action.x < n.bounds[2] && n.bounds[1] <= action.y && action.y < n.bounds[3]);
  if (targets.length !== 1 || !targets[0].flags.enabled ||
      !(targets[0].flags.clickable || targets[0].actions?.includes('activate'))) return;
  const target = (targets[0].text || targets[0].contentDescription || '').trim();
  if (!(kind === 'payment' ? payment : send).test(target)) return;
  const field = pattern => {
    const values = fields.flatMap(value => pattern.exec(value)?.slice(1) ?? []);
    return values.length === 1 ? values[0].trim() : undefined;
  };
  const recipient = field(/^(?:收款方|收款人|收件人|接收人|发送给|商户|recipient|payee|merchant|to)\s*[:：]\s*(.+)$/iu);
  const rows = [['应用', s.package], ['对象', recipient], ['操作', target]];
  if (kind === 'payment') {
    const amount = field(/^(?:实付金额|付款金额|合计|总计|total|amount)\s*[:：]\s*(.+)$/iu);
    const number = '(?:\\d+|\\d{1,3}(?:,\\d{3})+)(?:\\.\\d{1,2})?';
    const currencyAmount = new RegExp('^(?:(?:CNY|RMB|USD|EUR|GBP|[¥￥€£$])\\s*' + number +
      '|人民币\\s*' + number + '\\s*元?|' + number + '\\s*(?:元|人民币|CNY|USD|EUR|GBP))$', 'iu');
    if (!currencyAmount.test(amount ?? '')) return;
    rows.push(['支付方式', field(/^(?:支付方式|付款方式|payment method)\s*[:：]\s*(.+)$/iu)], ['合计', amount]);
  } else rows.push(['正文', field(/^(?:正文|消息内容|邮件内容|message|body)\s*[:：]\s*(.+)$/iu)]);
  if (!rows.every(([, v]) => v && v.length <= 320 && !/[\x00-\x1f`|\u202a-\u202e\u2066-\u2069]/u.test(v) && !/(?:…|\.\.\.)$/.test(v))) return;
  // Android assigns refs in tree order; include all nodes, refs, bounds and labels.
  const fingerprint = digest(JSON.stringify([s.package, s.windowTitle, s.nodes]));
  return { rows, fingerprint };
}
