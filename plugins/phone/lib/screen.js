import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

// Use the XML and image libraries from the installed UiAutomator2 driver.
const driver = createRequire(join(process.env.APPIUM_HOME || join(homedir(), '.appium'),
  'node_modules/appium-uiautomator2-driver/package.json'));
const authText = /验证码|动态口令|输入.{0,6}密码|人机验证|短信验证|一次性密码|one.time.?((pass)?code|password)|verification.?code|enter.{0,12}password|captcha|two.factor|\botp\b|otp[_-]?(code|input)/i;
const pay = /支付|付款|购买|下单|订购|转账|确认订单|pay\b|buy\b|purchase|place order|checkout|subscribe/i;
const send = /发送|发布|提交|分享|发帖|评论|寄出|send\b|submit|publish|post\b|share\b/i;
export const digest = data => createHash('sha256').update(data).digest('hex');

export function inspectScreen(xml) {
  if (typeof xml !== 'string' || xml.length > 8_000_000 || /<!DOCTYPE/i.test(xml)) throw Error('界面树不可用');
  const { DOMParser } = driver('@xmldom/xmldom');
  const root = new DOMParser({ onError: () => { throw Error('界面树不可用'); } }).parseFromString(xml, 'application/xml');
  if (root.documentElement.tagName !== 'hierarchy') throw Error('界面树不可用');
  const nodes = [];
  let sensitive = false, hasLogin = false, hasAccountField = false;
  let app = '';
  for (const el of root.getElementsByTagName('*')) {
    const get = key => el.getAttribute(key) || '';
    const pkg = get('package');
    if (!app && pkg && pkg !== 'com.android.systemui') app = pkg;
    const label = get('content-desc') || get('text');
    const id = get('resource-id');
    const role = get('class').split('.').pop();
    const description = [get('text'), get('content-desc'), id, get('hint')].join(' ');
    if (get('password') === 'true' || authText.test(description) ||
        (role === 'EditText' && /password|密码/i.test(description))) sensitive = true;
    if (/^(登录|登入|登錄|sign in|log in)$/i.test(label.trim())) hasLogin = true;
    if (role === 'EditText' && /账号|帐号|邮箱|手机|username|email|phone/i.test(description)) hasAccountField = true;
    const bounds = /^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$/.exec(get('bounds'));
    if (!bounds || get('displayed') === 'false') continue;
    const [x, y, right, bottom] = bounds.slice(1).map(Number);
    if (right <= x || bottom <= y) continue;
    nodes.push({ role, label: label.slice(0, 180), id, pkg, clickable: get('clickable') === 'true',
      focused: get('focused') === 'true', scrollable: get('scrollable') === 'true',
      bounds: { x, y, width: right - x, height: bottom - y } });
  }
  if (!nodes.length) throw Error('界面树不可用');
  sensitive ||= hasLogin && hasAccountField;
  return { app, sensitive, nodes: sensitive ? [] : nodes, signature: digest(xml) };
}

export function hit(nodes, x, y) {
  return nodes.filter(({ bounds: b }) => x >= b.x && y >= b.y && x < b.x + b.width && y < b.y + b.height);
}

// Unknown/custom controls can commit just as easily as labelled buttons.
export function approvalKind(action, screen) {
  if (action.kind === 'open' || (action.kind === 'key' && action.key !== 'enter')) return null;
  const touched = action.kind === 'tap' || action.kind === 'swipe'
    ? hit(screen.nodes, action.x, action.y) : screen.nodes.filter(n => n.focused);
  const label = touched.map(n => n.label + ' ' + n.id).join(' ');
  if (pay.test(label)) return 'payment';
  if (send.test(label)) return 'send';
  if ((action.kind === 'tap' || action.kind === 'key') && (!label.trim() || /确认|确定|继续|confirm|continue|\bok\b/i.test(label))) {
    const visible = screen.nodes.map(n => n.label).join(' ');
    if (pay.test(visible)) return 'payment';
    if (send.test(visible)) return 'send';
  }
  // Standard Android list scrolling and editing the native search field have identifiable effects.
  if (action.kind === 'swipe' && action.x === action.toX) {
    const end = hit(screen.nodes, action.toX, action.toY);
    if (touched.some(n => n.scrollable && ['ScrollView', 'ListView', 'RecyclerView'].includes(n.role) && end.includes(n))) return null;
  }
  if (['tap', 'type'].includes(action.kind) && !/[\r\n]/.test(action.text || '') &&
      touched.some(n => n.role === 'EditText' && /:id\/search_src_text$/.test(n.id))) return null;
  if (['com.android.settings', 'com.google.android.apps.nexuslauncher', 'com.android.launcher3'].includes(screen.app) &&
      touched.length && touched.every(n => n.pkg === screen.app) && action.kind !== 'key') return null;
  // Outside known OS navigation, a control (including a gesture or Enter) needs review.
  return 'review';
}

export async function projectFrame(base64, { maxWidth = 1280, format = 'jpeg', quality = 0.82 } = {}) {
  const sharp = driver('sharp');
  const input = Buffer.from(base64, 'base64');
  const bitmap = sharp(input, { limitInputPixels: 12_000_000 });
  const native = await bitmap.metadata();
  const limit = Math.min(1920, Math.max(1, maxWidth));
  bitmap.resize({ width: limit, height: limit, fit: 'inside', withoutEnlargement: true });
  const encoded = format === 'png' ? bitmap.png() : bitmap.jpeg({ quality: Math.max(1, Math.min(100, Math.round(quality * 100))) });
  const { data, info } = await encoded.toBuffer({ resolveWithObject: true });
  return { format, base64: data.toString('base64'), width: info.width, height: info.height,
    nativeWidth: native.width, nativeHeight: native.height, capturedAtMs: Date.now() };
}
