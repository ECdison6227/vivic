import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectSnapshot, approvalKind } from '../lib/screen.js';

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
