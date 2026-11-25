import { createHash } from 'node:crypto';

export const digest = data => createHash('sha256').update(data).digest('hex');
const payment = /支付|付款|购买|下单|订购|转账|确认订单|\b(pay|buy|purchase|checkout|subscribe)\b/i;
const send = /发送|发布|提交|分享|发帖|评论|寄出|\b(send|submit|publish|post|share)\b/i;

export function inspectSnapshot(s) {
  if (!s || typeof s.snapshotId !== 'string' || !s.snapshotId || !Array.isArray(s.nodes) ||
      typeof s.package !== 'string' || !/^[a-zA-Z][\w.]{0,159}$/.test(s.package) ||
      s.nodes.length === 0 || s.nodes.length > 2000) throw Error('需要新的语义观察');
  const labels = [s.windowTitle || ''];
  const nodes = [];
  for (const n of s.nodes) {
    if (!n || typeof n.ref !== 'string' || !n.flags || !Array.isArray(n.bounds) || n.bounds.length !== 4 ||
        !n.bounds.every(Number.isSafeInteger)) throw Error('语义观察格式无效');
    labels.push([n.text, n.contentDescription, n.viewId].filter(Boolean).join(' '));
    nodes.push(Object.fromEntries(['ref','parentRef','role','text','contentDescription','viewId','bounds','flags','actions']
      .filter(k => k in n).map(k => [k, n[k]])));
  }
  const label = labels.join('\n');
  let sensitive;
  if (/人机验证|captcha|verify.{0,12}human/i.test(label)) sensitive = 'captcha';
  else if (/验证码|校验码|动态口令|短信验证|verification.?code|one.time.?code|two.factor|\botp\b|\b(?:your code|security code)\b|(?<!\d)\d{6}(?!\d)/i.test(label)) sensitive = 'verification_code';
  else if (/\[redacted\]|密码|password|passcode/i.test(label)) sensitive = 'password';
  else if (/扫码登录|扫码登入|请先登录|登录后继续|sign in to continue|log in to continue/i.test(label) ||
      /(?:登录|登入|sign.?in|log.?in)/i.test(label) && nodes.some(n => n.flags.editable)) sensitive = 'login';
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
