import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectSnapshot, approvalKind, redactScreenCodes } from '../lib/screen.js';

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
    assert.deepEqual(inspectSnapshot(p), { app: p.package, sensitive: 'verification_code' }, text);
    assert.ok(!redactScreenCodes(text).includes(value), text);
  }
  const p = page(node('访问码'), node('', { ref: 'value', contentDescription: 'xy' }));
  assert.equal(inspectSnapshot(p).sensitive, 'verification_code');
});

test('破坏性目标、弹窗提示和中性确认按钮一律人工处理，普通输入和导航可继续', () => {
  for (const word of ['删除','清除','重置','卸载','恢复出厂','注销','格式化','停用','Delete','Clear','Erase',
    'Reset','Uninstall','Remove','Factory reset','Sign out','Deactivate']) {
    for (const action of [{ type: 'tap', x: 2, y: 2 }, { type: 'activate', ref: 'button' }]) {
      assert.equal(approvalKind(action, page(node(word))), 'review', word);
      const dialog = page(node('发送'), node(word, { ref: 'warning', flags: {}, bounds: [0, 90, 100, 120] }));
      dialog.package = 'com.android.settings';
      assert.equal(approvalKind(action, dialog), 'review', word);
      dialog.nodes.pop();
      dialog.windowTitle = word;
      assert.equal(approvalKind(action, dialog), 'review', word);
    }
  }
  const action = { type: 'activate', ref: 'button' };
  assert.equal(approvalKind(action, page(node('菜单'))), null);
  assert.equal(approvalKind(action, page(node('继续'))), 'review');
  const input = page(node('搜索', { role: 'text_field', flags: { enabled: true, editable: true }, actions: ['set_text'] }));
  assert.equal(approvalKind({ type: 'set_text', ref: 'button' }, input), null);
  assert.equal(approvalKind({ type: 'set_text', ref: 'button' }, page(node('菜单'))), 'review');
});
