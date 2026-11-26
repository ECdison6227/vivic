import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectSnapshot, actionFinding, pressInstruction, redactScreenCodes } from '../lib/screen.js';

const node = (text, extra) => ({ text, ref: 'button', bounds: [0, 0, 80, 80], role: 'button',
  flags: { clickable: true, enabled: true }, actions: ['activate'], ...extra });
const page = (...nodes) => ({ snapshotId: 's', package: 'example.app', nodes });
test('以独立短码的结构判定，明确的数值格式仅豁免自身所在片段', () => {
  for (const label of ['1234.', '码９８７６５４３２', '今日（1AB9）', 'X4Y5Z6W7', '€1234 另有 5678', '2026-11-25 / AB12'])
    assert.equal(inspectSnapshot(page(node(label))).sensitive, 'verification_code', label);
  for (const label of ['¥ 123456.78', '1,234.00 元', '2026-11-25', '25/11/2026', '2026年11月25日',
    '12:34:56.1234', '(212) 555-1234', '138 1234 5678', '010-87654321', '版本 2.2026.10',
    'v2026.1234', '123', 'abcdef1234', 'APP', 'MENU'])
    assert.ok(inspectSnapshot(page(node(label))).snapshot, label);
  for (const field of ['windowTitle','contentDescription']) {
    const p = page(node('普通'));
    (field === 'windowTitle' ? p : p.nodes[0])[field] = 'A2B3';
    assert.equal(inspectSnapshot(p).sensitive, 'verification_code');
  }
});

test('登录文案可以观察，密码或验证码输入框才按表单结构转人工', () => {
  for (const text of ['登录即可查看您的日程', '登录', 'Sign in', 'Log in', '验证码登录', '密码设置']) {
    assert.ok(inspectSnapshot(page(node(text))).snapshot, text);
  }
  const field = (extra = {}) => node('', { role: 'text_field', flags: { editable: true }, ...extra });
  for (const n of [field({ isPassword: true }), field({ flags: { editable: true, isPassword: true } }),
    field({ text: '[redacted]' }), field({ contentDescription: '[redacted]' })]) {
    assert.equal(inspectSnapshot(page(n)).sensitive, 'password');
  }
  assert.ok(inspectSnapshot(page(field({ text: '密码管理' }))).snapshot);
  const label = node('验证码', { role: 'text', flags: {}, parentRef: 'form' });
  assert.equal(inspectSnapshot(page(label, field({ ref: 'entry', parentRef: 'form' }))).sensitive, 'verification_code');
  for (const n of [field({ contentDescription: '输入验证码' }), field({ viewId: 'app:id/otp_input' }),
    field({ viewId: 'app:id/verificationCode' }), field({ text: 'one-time code' })]) {
    assert.equal(inspectSnapshot(page(n)).sensitive, 'verification_code');
  }
});

test('大小写混合和标签前后、分节点、全角的短码都隐藏', () => {
  for (const [text, value] of [
    ['取件 x2yz', 'x2yz'], ['t7AbCd90', 't7AbCd90'], ['访问码：blue', 'blue'],
    ['验证码：５', '５'], ['动态码是Q', 'Q'], ['口令：茉莉', '茉莉'], ['code: ax', 'ax'],
    ['passcode is a-b', 'a-b'], ['PIN: 12', '12'], ['MINT is your OTP', 'MINT'],
    ['OTP = @!', '@!'], ['访问码：12-34', '12-34'], ['访问码【仅本次有效】 xy', 'xy'],
    ['xy（临时有效）是您的访问码', 'xy'],
  ]) {
    const p = page(node(text));
    assert.equal(inspectSnapshot(p).sensitive, /口令|passcode/i.test(text) ? 'password' : 'verification_code', text);
    assert.ok(!redactScreenCodes(text).includes(value), text);
  }
  const p = page(node('访问码'), node('', { ref: 'value', contentDescription: 'xy' }));
  assert.equal(inspectSnapshot(p).sensitive, 'verification_code');
});

test('跨节点短码记录命中标签的位置，窗口标题、未知角色及坏边界均不泄露原值', () => {
  const p = page(node('说明'), node('访问码', { role: 'text', ref: 'sensitive-ref', bounds: [5,6,70,80] }),
    node('purple', { ref: 'value' }));
  const match = inspectSnapshot(p);
  assert.deepEqual(match.diagnostic, { rule: 'labeled_code', role: 'text', bounds: [5,6,70,80] });
  p.windowTitle = 'PIN: purple';
  assert.deepEqual(inspectSnapshot(p).diagnostic, { rule: 'labeled_code', role: 'window', bounds: null });
  const bad = page(node('sensitive value', { role: 'private-role', bounds: ['private-coordinate'] }));
  assert.deepEqual(inspectSnapshot(bad).diagnostic, { rule: 'malformed_node', role: 'unknown', bounds: null });
});

test('只提供桌面界面树时仍核验目标，支持无资源名的设置按钮并拦截坐标和提交', () => {
  const s = { ...page(node('设置')), package: 'com.google.android.apps.nexuslauncher' };
  const activate = { type: 'activate', ref: 'button' };
  assert.equal(actionFinding(activate, s, true), undefined);
  assert.equal(actionFinding({ type: 'tap', x: 2, y: 2 }, s, true).rule, 'unverified_desktop_target');
  s.nodes[0].text = '发送';
  assert.equal(actionFinding(activate, s, true).rule, 'manual_button_or_dialog');
});

test('提交和破坏性按钮、资源标识及弹窗文字在点按和激活前均要求人工操作', () => {
  for (const word of ['付款','支付','购买','下单','提交订单','确认支付','转账','发送消息','发送邮件','发表评论','提交表单',
    'Send','Pay','Buy','Place order','Submit','Post','删除','清除','重置','卸载','恢复出厂','注销','格式化','停用',
    'Delete','Clear','Erase','Reset','Uninstall','Remove','Factory reset','Sign out','Deactivate']) {
    for (const action of [{ type: 'tap', x: 2, y: 2 }, { type: 'activate', ref: 'button' }]) {
      assert.ok(actionFinding(action, page(node(word))), word);
      // A known navigation label would otherwise pass, even in this flattened dialog.
      const dialog = page(node('返回'), node(word, { ref: 'warning', flags: {}, bounds: [0, 90, 100, 120] }));
      assert.ok(actionFinding(action, dialog), word);
      dialog.nodes.pop();
      dialog.windowTitle = word;
      assert.ok(actionFinding(action, dialog), word);
      assert.match(pressInstruction(action, dialog), /自己按「返回」/);
    }
  }
  const action = { type: 'activate', ref: 'button' };
  assert.ok(actionFinding(action, page(node('搜索', { viewId: 'shop:id/placeOrderButton' }))));
  assert.match(pressInstruction(action, page(node('Pay Alice'))), /自己按「Pay」/);
  assert.match(pressInstruction(action, page(node('', { contentDescription: '确认支付' }))), /自己按「确认支付」/);
});

test('普通准备动作可执行，歧义目标、无可核验标签和未识别的手势交给用户', () => {
  const activate = { type: 'activate', ref: 'button' }, tap = { type: 'tap', x: 2, y: 2 };
  const menu = page(node('菜单'));
  assert.equal(actionFinding(activate, menu), undefined);
  assert.equal(actionFinding(tap, menu), undefined);
  for (const p of [page(node('')), page(node('继续')), page(node('菜单'), node('发送', { ref: 'overlap' }))])
    assert.ok(actionFinding(tap, p));
  assert.ok(actionFinding({ ...tap, x: 300 }, menu));
  assert.ok(actionFinding({ type: 'swipe', x1: 2, y1: 2, x2: 2, y2: 2, durationMs: 10 }, menu));
  assert.ok(actionFinding({ ...activate, ref: 'unknown' }, menu));
  const input = page(node('', { contentDescription: '正文', role: 'text_field', flags: { enabled: true, editable: true }, actions: ['set_text'] }),
    node('发送', { ref: 'send' }));
  assert.equal(actionFinding({ type: 'set_text', ref: 'button' }, input), undefined);
  assert.ok(actionFinding({ type: 'set_text', ref: 'send' }, input));
  const scroll = { type: 'scroll', direction: 'forward', ref: 'button' };
  assert.ok(actionFinding(scroll, menu));
  const scrollable = { flags: { enabled: true, scrollable: true }, actions: ['scroll_forward'] };
  assert.equal(actionFinding(scroll, page(node('列表', scrollable))), undefined);
  assert.ok(actionFinding(scroll, page(node('Slide to Pay', scrollable))));
});

test('明文凭据按标签、任意长度的值、同行和相邻视图判定', () => {
  for (const value of ['临时密码：SpringMorning!', 'password: A', '口令：=', 'Password：空 格 密 码',
    'pässwörtchen / passcode', '默认密码：' + '长'.repeat(80)]) {
    const result = inspectSnapshot(page(node(value)));
    assert.equal(result.diagnostic.rule, 'plaintext_password', value);
    assert.equal(result.sensitive, 'password');
    assert.equal(result.snapshot, undefined);
  }
  const label = node('密码', { bounds: [0,10,40,30] });
  const value = node(' arbitrary long value !', { ref: 'v', bounds: [42,12,180,32] });
  for (const nodes of [[label,value], [value,label], [node('', { text:'password', contentDescription:'value' })]]) {
    const result = inspectSnapshot(page(...nodes));
    assert.equal(result.diagnostic.rule, 'plaintext_password');
    assert.equal(result.sensitive, 'password');
  }
  // Whitespace-only intermediate nodes have no value. A nonadjacent label on the same row is sufficient.
  const filler = node(' ', { bounds: [0,100,20,120] });
  assert.equal(inspectSnapshot(page(label,filler,filler,value)).diagnostic.rule, 'plaintext_password');
  assert.ok(inspectSnapshot(page(label)).snapshot);
});

test('焦点仍在有原文的输入框时，即使键盘遮住其边界也拒绝返回', () => {
  const field = node('原文', { role:'text_field', flags:{ editable:true, focused:true }, bounds:[0,0,0,0] });
  assert.equal(actionFinding({ type:'global_action', name:'back' }, page(field)).rule, 'back_with_existing_text');
});
