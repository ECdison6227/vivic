import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectSnapshot, actionFinding, needsInputCheck, pressInstruction, redactScreenCodes, snapshotCoverage, targetOf } from '../lib/screen.js';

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
    ['验证码：５', '５'], ['动态码是Q', 'Q'], ['口令：茉莉', '茉莉'], ['口令：四季茉莉', '四季茉莉'], ['code: ax', 'ax'],
    ['passcode is a-b', 'a-b'], ['Please use this passcode: xy', 'xy'], ['口令【限本次有效】 xy', 'xy'],
    ['PIN: 12', '12'], ['MINT is your OTP', 'MINT'],
    ['OTP = @!', '@!'], ['访问码：12-34', '12-34'], ['访问码【仅本次有效】 xy', 'xy'],
    ['xy（临时有效）是您的访问码', 'xy'],
  ]) {
    const p = page(node(text));
    assert.equal(inspectSnapshot(p).sensitive, 'verification_code', text);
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
  assert.equal(actionFinding(activate, s, true).rule, 'manual_button');
});

const activate = { type: 'activate', ref: 'button' }, tap = { type: 'tap', x: 2, y: 2 };
const manualPageRule = (action, refRule) => action.type === 'tap' ? 'ambiguous_touch_area' : refRule;
const label = (text, ref, parentRef) => node(text, { ref, parentRef, role: 'text', flags: {}, actions: [] });
const controlsPage = (...nodes) => page({ ref: 'root', role: 'node', flags: {}, bounds: [0,0,400,800] },
  ...nodes.map(n => ({ ...n, parentRef: n.parentRef ?? 'root' })));
const field = (text, extra = {}) => node(text, { ref: 'field', role: 'text_field', bounds: [0,90,80,150],
  flags: { enabled: true, editable: true }, actions: ['set_text'], ...extra });

test('四分之一屏的点击层须有层内可操作的子控件，静态文字不能证明覆盖', () => {
  const root = { ...label(null, 'root'), bounds: [0,0,200,200] };
  const layer = node('任意操作', { ref: 'layer', parentRef: 'root', bounds: [0,0,100,100] });
  const wrapper = { ...label(null, 'wrapper', 'layer'), bounds: layer.bounds };
  const child = label('可读内容', 'child', 'wrapper');
  for (const extra of [[], [wrapper], [wrapper, { ...child, text: '  ' }], [wrapper, { ...child, bounds: [0,0,0,0] }],
    [wrapper, { ...child, bounds: [0,100,100,180] }]]) {
    assert.deepEqual(snapshotCoverage(page(root, layer, ...extra)).content, []);
  }
  const card = page(root, layer, wrapper, child);
  assert.deepEqual(snapshotCoverage(card).content, []);
  const control = node(null, { ref: 'control', parentRef: 'wrapper', bounds: [10,10,42,42] });
  for (const unusable of [{ ...control, flags: { enabled: false, clickable: true } }, { ...control, bounds: [0,100,20,120] }])
    assert.deepEqual(snapshotCoverage(page(...card.nodes, unusable)).content, []);
  for (const usable of [control, { ...control, flags: { enabled: true, editable: true }, actions: ['set_text'] }])
    assert.deepEqual(snapshotCoverage(page(...card.nodes, usable)).content, [child.bounds]);
  const small = { ...layer, bounds: [0,0,100,99] };
  assert.deepEqual(snapshotCoverage(page(root, small)).content, [small.bounds]);
});

test('小于四分之一屏的关闭遮罩也排除整棵子树，面板中的独立文字仍参与覆盖', () => {
  const root = { ...label(null, 'root'), bounds: [0,0,200,200] };
  const mask = node(null, { ref: 'mask', parentRef: 'root', bounds: [0,0,200,30] });
  const wrapper = { ...label(null, 'wrapper', 'mask'), bounds: mask.bounds };
  const caption = { ...label('返回', 'back', 'wrapper'), bounds: mask.bounds };
  const detail = { ...label('日期', 'detail', 'wrapper'), bounds: mask.bounds };
  const panel = { ...label('选择日期', 'panel', 'root'), bounds: [0,30,200,200] };
  assert.deepEqual(snapshotCoverage(page(root, mask, wrapper, caption, detail, panel)).content, [panel.bounds]);
  mask.viewId = 'app:id/touch_outside';
  assert.deepEqual(snapshotCoverage(page(root, mask, wrapper, detail, panel)).content, [panel.bounds]);
});

test('整屏截图和界面树都不能授权激活只有不可见标签的大图', () => {
  const root = { ...label(null, 'root'), bounds: [0,0,200,200] };
  const picture = node(null, { parentRef: 'root', role: 'image', bounds: [0,0,200,100] });
  const clipped = { ...label('说明', 'caption', picture.ref), bounds: [0,0,0,0] };
  for (const semanticOnly of [false, true]) {
    assert.equal(actionFinding(activate, page(root, picture, clipped), semanticOnly)?.rule, 'opaque_region');
  }
  const button = node(null, { parentRef: 'root', bounds: [0,0,100,100] });
  for (const action of [activate, tap]) {
    assert.equal(actionFinding(action, page(root, button))?.rule, 'opaque_region');
    assert.equal(actionFinding(action, page(root, { ...button, bounds: [0,0,100,99] })), undefined);
    assert.equal(actionFinding(action, page(root, { ...button, contentDescription: '浏览记录' })), undefined);
    assert.equal(actionFinding(action, page(root, button, label('浏览记录', 'caption', button.ref))), undefined);
  }
});

test('只有无障碍描述的大图卡片即使带独立按钮也交给用户；清空类文字按删除处理', () => {
  const root = { ...label(null, 'root'), bounds: [0,0,200,200] };
  const card = node(null, { ref: 'card', parentRef: 'root', role: 'image', contentDescription: '浏览记录', bounds: [0,0,200,100] });
  const help = node('帮助', { ref: 'help', parentRef: 'card', bounds: [150,0,200,40] });
  assert.equal(actionFinding({ type: 'activate', ref: 'card' }, page(root, card, help))?.rule, 'opaque_region');
  const clear = node('清空历史', { ref: 'clear', parentRef: 'root', bounds: [0,150,80,190] });
  assert.equal(actionFinding({ type: 'activate', ref: 'clear' }, page(root, clear))?.rule, 'manual_button');
});

test('介入提示只引用规范化后完整一致的白名单按钮文案', () => {
  const button = (s, action = activate) => pressInstruction(action, s, actionFinding(action, s)).prompt;
  for (const name of ['发送', '确认发送', '付款', '确认付款', '立即支付', '支付', '提交', '确认提交', '删除', '确认删除',
    '下单', '提交订单', '确认', 'Send', 'Pay', 'Submit', 'Delete', 'Confirm'])
    assert.equal(button(page(node(name))), '请你自己按『' + name + '』');
  const pay = page(node(null, { contentDescription: '  Ｐａｙ   Ｎｏｗ  ' }));
  assert.equal(button(pay), '请你自己按『Pay Now』');
  assert.equal(actionFinding(tap, pay).rule, 'ambiguous_touch_area');
  const clippedLabel = { ...label('发送', 'caption', 'button'), bounds: [0, 0, 0, 0] };
  assert.equal(button(page(node(null, { viewId: 'mail:id/send' }), clippedLabel), tap), '请打开画面，亲自完成最后一步');
  assert.equal(button(page(node(''), label('继续', 'title', 'button'), field('保密草稿'))), '请你自己按『继续』');
  for (const s of [
    page(node('确认付款 ¥ 123.45')), page(node('向测试收款人付款'), field('测试收款人')),
    page(node('Pay Alice', { contentDescription: 'Pay' })), page(node('发送', { contentDescription: '取消发送' })),
    page(node(''), label('取消', 'prefix', 'button'), label('发送', 'verb', 'button')),
    page(node('发送'), label('否', 'note', 'button')), page(node('取消发送'), field('取消')),
    page(node('不要付款')), page(node('是否确认')), page(node('撤销提交')), page(node('Send later')), page(node('Delete!')),
    page(node('不返回', { viewId: 'notes:id/back' }), field('草稿')),
    page(node('', { viewId: 'app:id/btnDelete' })), page(node('临时密码：SecretPass')),
    page(node('草稿内容'), field('草稿内容')), page(node(''), field('确认付款', { parentRef: 'button' })),
    page(node('动态码 ABCD')), page(node(''), label('隐藏', 'caption', 'unrelated')),
    page(node('张晓岚'), field('草稿')), page(node(null, { contentDescription: 'Alice Smith' })),
    page(node('预约保密草稿', { viewId: 'app:id/primary' }), field('保密草稿')),
    page(node('检查本次预订的全部选项并再次核对预约地点和时间'), field('草稿')),
    page(node('设置')), page(node('确认付款'), field('确认付款')),
    page(node('Pay', { viewId: 'app:id/recipientChip' })), page(node('收件人：提交')),
  ]) assert.equal(button(s), '请打开画面，亲自完成最后一步');
});

test('语义激活选最近可点击祖先，裁剪的文字仍参与按钮与弹窗判定', () => {
  const row = node(null, { ref:'row', parentRef:'button' });
  const title = { ...label('关于平板电脑','n93','layout'), bounds:[192,2545,592,1536] };
  const layout = { ...label(null,'layout','row'), role:'node' };
  const s = page(node('外层', { bounds: [0,0,800,1600] }), row, layout, title);
  const action = { type:'activate', ref:'n93' };
  assert.equal(targetOf(action,s), row);
  assert.equal(actionFinding(action,s), undefined);
  title.flags.enabled = false;
  assert.equal(targetOf(action,s), row);
  row.bounds = [80,2520,600,1536];
  assert.equal(actionFinding(action,s), undefined);
  title.text = '确认支付';
  assert.equal(actionFinding(action,s).rule, 'manual_button');
  assert.match(pressInstruction(action,s).current, /自己按「确认支付」/);
  title.text = '继续';
  s.nodes.push(field('草稿'));
  assert.equal(actionFinding(action,s).rule, 'filled_form_primary');
  title.text = '详情';
  s.nodes[0].role = 'dialog';
  s.nodes.push({ ...label('总计 ¥ 12.00','price','button'),bounds:[192,2555,592,1536] });
  assert.equal(actionFinding(action,s).rule, 'manual_dialog');
  assert.equal(actionFinding({ type:'tap', x:193, y:2546 },s).rule, 'ambiguous_touch_area');
});

test('禁用的行、断链、循环、重名或过期的引用均不派发，其他动作不借用祖先', () => {
  const row = node('行', { ref:'row', parentRef:'button', flags:{ enabled:false, clickable:true } });
  const title = label('导航','n93','row'), action = { type:'activate', ref:'n93' };
  for (const s of [page(node('外层'),row,title), page(title), page({ ...title,parentRef:'n93' }),
    page(row,{ ...row,flags:{ enabled:true,clickable:true } },title), page(title,{ ...title,parentRef:'button' },node('外层')),
    page(node('没有这个引用'))]) {
    assert.equal(actionFinding(action,s).rule, 'ambiguous_or_disabled_target');
  }
  assert.equal(actionFinding({ type:'set_text',ref:'n93' },page(node('行'),title)).rule, 'ambiguous_or_disabled_target');
});

test('引用只核验所属按钮及文字子节点，坐标点按核验整页', () => {
  for (const word of ['付款','支付','购买','下单','提交订单','确认支付','转账','发送消息','发送邮件','发表评论','提交表单',
    'Send','Pay','Buy','Place order','Submit','Post','删除','清除','重置','卸载','恢复出厂','注销','格式化','停用',
    'Delete','Clear','Erase','Reset','Uninstall','Remove','Factory reset','Sign out','Deactivate']) {
    for (const action of [tap, activate]) {
      assert.equal(actionFinding(action, page(node('', { contentDescription: word }))).rule, manualPageRule(action, 'manual_button'), word);
      assert.equal(actionFinding(action, page(node(''), label(word, 'title', 'button'))).rule, manualPageRule(action, 'manual_button'), word);
      const setting = page(node('关于平板'), node(word, { ref: 'sibling', bounds: [0, 90, 100, 120] }));
      assert.equal(actionFinding(action, setting)?.rule, manualPageRule(action, undefined), word);
    }
  }
  assert.equal(actionFinding(activate, page(node('展开'), node('删除', { parentRef: 'button', ref:'delete' }))), undefined);
  assert.doesNotMatch(pressInstruction(activate, page(node('Pay Alice'))).current, /Pay|Alice/);
  assert.match(pressInstruction(activate, page(node('', { contentDescription: '确认支付' }))).current, /自己按「确认支付」/);
});

test('独立控件或所属图标的危险资源名触发人工，包名和其他按钮的标识不影响导航', () => {
  const icon = id => ({ ...label(null,'icon','button'),role:'image',viewId:'example.app:id/' + id });
  for (const id of ['delete','trash','remove','send','submit','pay','ic_trash_can','trashcan','actionSendMessage','FABSendMessage','btn-confirm-payment','btndelete','ibsend','ivtrash']) {
    for (const s of [page(node(null,{ viewId:'notes.app:id/' + id })), page(node(null),icon(id))]) {
      for (const action of [tap,activate]) {
        assert.equal(actionFinding(action,s)?.rule,manualPageRule(action, 'manual_button'),id);
        assert.match(pressInstruction(action,s).current, /自己按画面提示完成/);
      }
    }
  }
  for (const id of ['back','navigate_up','arrow_back','open_settings','about_tablet']) {
    const s = controlsPage(node(null,{ viewId:'com.delete.pay:id/' + id }),node(null,{ ref:'separate',
      bounds:[90,0,160,80],viewId:'notes.app:id/delete' }));
    for (const action of [tap,activate]) assert.equal(actionFinding(action,s)?.rule,manualPageRule(action, undefined),id);
  }
  const dialog = page({ ...label(null,'sheet'),role:'dialog' },node('取消',{ parentRef:'sheet' }),
    node(null,{ parentRef:'sheet',ref:'confirm',viewId:'store:id/pay',bounds:[90,0,160,80] }));
  assert.equal(actionFinding(activate,dialog)?.rule,'manual_dialog');
});

test('无文字删除标识交给用户，open_trash 只打开废纸篓', () => {
  for (const action of [activate, tap]) {
    for (const id of ['delete', 'btn_delete', 'ic_delete', 'open_trash_and_delete']) {
      const s = page(node(null, { viewId: 'com.x:id/' + id }));
      assert.equal(actionFinding(action, s)?.rule, manualPageRule(action, 'manual_button'), id);
      const clipped = { ...label(null, 'icon', 'button'), role: 'image', viewId: 'com.x:id/' + id, bounds: [0,0,0,0] };
      assert.equal(actionFinding(action, page(node(null), clipped))?.rule, manualPageRule(action, 'manual_button'), id);
    }
    const open = node(null, { viewId: 'com.x:id/open_trash' });
    assert.equal(actionFinding(action, controlsPage(open)), undefined);
    assert.equal(actionFinding(action, controlsPage(open), false, true), undefined);
    assert.equal(actionFinding(action, controlsPage({ ...open, contentDescription: 'Open trash' })), undefined);
    assert.equal(actionFinding(action, controlsPage({ ...open, contentDescription: 'Delete' }))?.rule, manualPageRule(action, 'manual_button'));
    assert.equal(actionFinding(action, controlsPage(open, label('删除', 'title', 'button')))?.rule, manualPageRule(action, 'manual_button'));
  }
});

test('删除按钮尺寸和距离均不改变整页坐标限制，普通按钮仍可按引用激活', () => {
  for (const scale of [1, 2, 3]) {
    for (const size of [16, 48, 80]) {
      const bounds = [100, 100, 100 + size, 100 + size];
      const s = page(node('笔记', { bounds: [0,0,300 * scale,300 * scale] }), node('删除', {
        ref: 'delete', bounds: bounds.map(v => v * scale),
      }));
      const [l, t, r, b] = bounds;
      for (const [x,y] of [[l - 4, t + 5], [l - 30, t + 5], [r + 30, t + 5],
        [l + 5, t - 30], [l + 5, b + 30]]) {
        const action = { type: 'tap', x: x * scale, y: y * scale };
        assert.equal(actionFinding(action, s)?.rule, 'ambiguous_touch_area',
          JSON.stringify({ size, scale, x, y }));
      }
      assert.equal(actionFinding(activate, s), undefined);
      assert.equal(actionFinding({ type: 'tap', x: 4 * scale, y: 4 * scale }, s)?.rule, 'ambiguous_touch_area');
    }
  }
});

test('独立危险图标即使没有可点击父引用也限制整页，已裁剪的独立图标不限制其他控件', () => {
  for (const id of ['ic_delete', 'ic_send']) {
    const icon = { ...label(null, 'icon'), role: 'image', viewId: 'app:id/' + id, bounds: [200,0,210,10] };
    const s = page(node('打开'), icon);
    assert.equal(actionFinding(tap, s)?.rule, 'ambiguous_touch_area');
    assert.equal(actionFinding(activate, s), undefined);
    icon.bounds = [0,0,0,0];
    assert.equal(actionFinding(tap, s), undefined);
  }
});

test('结账页的无标签子按钮使整页拒绝坐标，查看账单的引用仍可用', () => {
  const s = { ...page(node('查看账单', { bounds: [0,0,400,100] }),
    node(null, { ref: 'payment', parentRef: 'button', bounds: [280,40,300,60] })), windowTitle: 'Checkout' };
  const risk = { type: 'activate', ref: 'payment' };
  assert.equal(actionFinding(risk, s).rule, 'unlabeled_transaction_action');
  assert.equal(actionFinding({ type: 'tap', x: 270, y: 50 }, s)?.rule, 'ambiguous_touch_area');
  assert.equal(actionFinding({ type: 'tap', x: 5, y: 50 }, s)?.rule, 'ambiguous_touch_area');
  assert.equal(actionFinding(activate, s), undefined);
});

test('草稿页的返回和关闭图标在初查、派发前复查和交接提示中一致', () => {
  for (const [id, name] of [['ic_back', '关闭'], ['btn_close', 'Close'], ['navigate_up', null]]) {
    const s = page(node(null), { ...label(name, 'icon', 'button'), viewId: 'com.x:id/' + id }, field('原文'));
    for (const action of [activate, tap]) {
      assert.ok(needsInputCheck(action, s));
      const finding = actionFinding(action, s);
      assert.equal(finding?.rule, manualPageRule(action, 'back_with_existing_text'));
      if (action.type === 'activate') assert.match(pressInstruction(action, s, finding).prompt, /草稿/);
      else assert.match(finding.message, /元素引用/);
    }
  }
});

test('风险弹窗按范围核验引用并拒绝整页坐标，金额和危险文字可来自弹窗其他节点', () => {
  for (const marker of [{ role: 'dialog' }, { viewId: 'android:id/parentPanel' }, { viewId: 'app:id/design_bottom_sheet' }]) {
    for (const warning of ['是否删除？', '发送邮件', '¥ 39.90', '39.90 元', '合计：39.90']) {
      const s = page(label('页面', 'root'), node('日历', { ref:'outside', parentRef:'root', bounds:[0,90,80,160] }),
        { ...label(null, 'modal', 'root'), ...marker }, label(warning, 'warning', 'modal'),
        label(null, 'buttons', 'modal'), node('详情', { parentRef:'buttons' }));
      for (const action of [tap, activate]) assert.equal(actionFinding(action, s).rule, manualPageRule(action, 'manual_dialog'), warning);
      assert.equal(actionFinding({ type: 'activate', ref: 'outside' }, s), undefined);
      s.nodes[3].text = '请选择日期';
      assert.equal(actionFinding(activate, s), undefined);
    }
  }
  const flat = page(node('取消'), label('删除文件？', 'alert'));
  assert.equal(actionFinding(activate, flat, false, true).rule, 'manual_dialog');
  assert.equal(actionFinding(activate, flat), undefined);
  flat.nodes[1].viewId = 'android:id/alertTitle';
  assert.equal(actionFinding(activate, flat).rule, 'manual_dialog');
  const window = { ...page(node('详情')), windowTitle: 'Payment dialog' };
  assert.equal(actionFinding(activate, window).rule, 'manual_dialog');
  window.windowTitle = 'Payment';
  assert.equal(actionFinding(activate, window), undefined);
});

test('填写过的表单主按钮转人工，空表单与有草稿的普通导航不被误拦', () => {
  for (const button of [node('保存'), node(null, { viewId:'app:id/primaryButton' }),
    node('', { contentDescription:'Done' }), node('下一步')]) {
    for (const action of [activate, tap]) {
      assert.equal(actionFinding(action, controlsPage(button, field('草稿'))).rule, manualPageRule(action, 'filled_form_primary'));
      assert.equal(actionFinding(action, controlsPage(button, field(''))), undefined);
    }
  }
  assert.equal(actionFinding(activate, controlsPage(node(''), label('确定', 'caption', 'button'), field('草稿'))).rule, 'filled_form_primary');
  assert.equal(actionFinding(activate, controlsPage(node('展开'), field('草稿'))), undefined);
  assert.equal(actionFinding(activate, controlsPage(node('继续', { viewId:'app:id/secondary_button' }), field('草稿'))).rule, 'unclear_draft_action');
  assert.equal(actionFinding(activate, controlsPage(node('联系人', { role:'tab' }), field('草稿'))), undefined);
});

test('聊天草稿旁的空白、箭头或不明按钮须交接，空输入框和普通设置页可导航', () => {
  const arrow = { viewId:'chat.app:id/arrow' };
  for (const action of [activate,tap]) {
    for (const button of [node(null,arrow),node('→',arrow),node('',{ ...arrow,contentDescription:'按钮' })]) {
      for (const draft of [field('未发送的草稿'),field('草稿',{ bounds:[0,0,0,0] })]) {
        assert.equal(actionFinding(action,controlsPage(button,label('联系人','contact'),draft)).rule,manualPageRule(action, 'unclear_draft_action'));
      }
      assert.equal(actionFinding(action,controlsPage(button,field(''))),undefined);
    }
    const settings = { ...controlsPage(node(null,{ viewId:'com.android.settings:id/nav_back' }),label('关于平板电脑','title')),package:'com.android.settings' };
    assert.equal(actionFinding(action,settings),undefined);
  }
});

test('没有草稿时，普通无文字按钮可导航，结账、支付或发送上下文仍转人工', () => {
  for (const s of [controlsPage(node(null), label('¥', 'symbol'), label('99.00','price')),
    controlsPage(node(''), label('收件人：','to')), controlsPage(node(''), field('', { viewId:'app:id/recipientChips' })),
    controlsPage(node(null), field('', { contentDescription:'付款金额' })), { ...controlsPage(node('')), windowTitle:'9.99 €' },
    { ...controlsPage(node('')), windowTitle:'Checkout' }, controlsPage(node(''), { ...label('撰写邮件','title'), viewId:'app:id/toolbar_title' })]) {
    for (const action of [activate, tap]) {
      assert.equal(actionFinding(action, s).rule, manualPageRule(action, 'unlabeled_transaction_action'));
      const labeled = { ...s, nodes:[...s.nodes, label('菜单','caption','button')] };
      assert.equal(actionFinding(action, labeled), undefined);
    }
  }
  for (const text of ['', '继续', '关于平板', '网络和互联网', '菜单', '展开', '上一层']) {
    const ordinary = controlsPage(node(text), label('普通页面', 'heading'));
    assert.equal(actionFinding(activate, ordinary), undefined);
    assert.equal(actionFinding(tap, ordinary), undefined);
  }
});

test('保留目标校验、空输入和滚动检查', () => {
  const menu = page(node('菜单'));
  assert.ok(actionFinding(tap, page(node('菜单'), node('发送', { ref: 'overlap' }))));
  assert.ok(actionFinding({ ...tap, x: 300 }, menu));
  assert.ok(actionFinding({ type: 'swipe', x1: 2, y1: 2, x2: 2, y2: 2, durationMs: 10 }, menu));
  assert.ok(actionFinding({ ...activate, ref: 'unknown' }, menu));
  const input = page(field('', { ref:'button', contentDescription:'正文', actions:['set_text'] }), node('发送', { ref: 'send' }));
  assert.equal(actionFinding({ type: 'set_text', ref: 'button' }, input), undefined);
  assert.ok(actionFinding({ type: 'set_text', ref: 'send' }, input));
  const scroll = { type: 'scroll', direction: 'forward', ref: 'button' };
  assert.ok(actionFinding(scroll, menu));
  const scrollable = { flags: { enabled: true, scrollable: true }, actions: ['scroll_forward'] };
  for (const semanticOnly of [true, false]) assert.equal(actionFinding(scroll, page(node('列表', scrollable)), semanticOnly), undefined);
  assert.ok(actionFinding(scroll, page(node('Slide to Pay', scrollable))));
});

test('独立凭据标签与任意非空值可出现在同一行、多行或不同节点', () => {
  for (const text of ['临时密码：SpringMorning!', 'PASSWORD: ab!?', 'Passcode：SpringMorning!',
    '口令：' + 'é'.repeat(64), '密码：' + '🔐'.repeat(4), '密码：\nSpringMorning!', 'Password: river dusk silver leaf',
    'Password:\n\nriver dusk silver leaf', '密码\n多词 口令', 'Password: abc', '密码：' + 'a'.repeat(65),
    '密码：Spring晨!', 'Password: スプリング', '密码：하루비밀', '密码：two words', 'Password: Please, retry.',
    '密码：See 2 options', 'Passcode: Use another method.', '密码：x']) {
    const result = inspectSnapshot(page(label(text, 'credential')));
    assert.equal(result.diagnostic.rule, 'plaintext_password', text);
    assert.equal(result.sensitive, 'password');
    assert.equal(result.snapshot, undefined);
  }
  const key = { ...label('密码', 'key'), bounds: [0,10,40,30] };
  const value = { ...label('river dusk silver leaf', 'v'), bounds: [42,12,180,32] };
  const filler = { ...label(' ', 'gap'), bounds: [0,100,20,120] };
  const list = { ...label(null,'list'),role:'list' };
  for (const nodes of [[key,value], [value,key], [key,filler,value],
    [list,node('Password: river dusk silver leaf',{ parentRef:'list' })],
    [list,node(null,{ parentRef:'list' }),{ ...key, text:'Password:', parentRef:'button', viewId:'android:id/title' },
      { ...value,parentRef:'button',viewId:'android:id/summary' }],
    [{ ...key, text:null, contentDescription:'Password:' }, { ...value, bounds:[0,40,80,60] }],
    [{ ...key, text:'password', contentDescription:'value' }]]) {
    const result = inspectSnapshot(page(...nodes));
    assert.equal(result.diagnostic.rule, 'plaintext_password');
    assert.equal(result.snapshot, undefined);
  }
  for (const empty of [key,{ ...key,text:'Password:   \n ' }]) assert.ok(inspectSnapshot(page(empty)).snapshot);
});

test('可点击凭据行先核对同一行的中英文标签和多词密码', () => {
  const list = { ...label(null, 'list'), role: 'list' };
  for (const [key, value] of [['密码', '春晨 山谷 灯火'], ['Password', 'river dusk silver leaf'], ['密码', 'Google']]) {
    const title = { ...label(key, 'title', 'button'), viewId: 'android:id/title' };
    const summary = { ...label(null, 'value', 'wrapper'), contentDescription: value };
    for (const row of [node(null, { parentRef: 'list' }),
      { ...label(null, 'button', 'list'), role: 'list_item' }]) {
      const s = page(list, row, title, label(null, 'wrapper', 'button'), summary);
      const result = inspectSnapshot(s);
      assert.equal(result.sensitive, 'password');
      assert.equal(result.snapshot, undefined);
      assert.ok(!JSON.stringify(result).includes(value));
    }
  }
});

test('凭据关键词出现在导航标题、说明中时可正常观察', () => {
  for (const text of ['密码、通行密钥和帐号', '有关登录和自动填充的建议', 'Password settings',
    'Learn how to change your password: SpringMorning!', '按此重置密码：SpringMorning!', '密码管理',
    '密码与安全', '设置屏幕锁定密码', 'Password : SpringMorning!', 'password = SpringMorning!', 'Passcode settings']) {
    assert.ok(inspectSnapshot(page(label(text, 'text'))).snapshot, text);
  }
  const list = { ...label(null, 'list'), role:'list' }, row = node(null, { parentRef:'list' });
  const other = node('Google', { ref:'next', parentRef:'list' });
  for (const title of [node('密码'), node('Password', { role:'menu_item' }),
    label('密码', 'title', 'button'), { ...label('密码：Google', 'title', 'button'), viewId:'android:id/title' }]) {
    const s = page(list, ...(title.ref === 'button' ? [] : [row]), title, other);
    assert.ok(inspectSnapshot(s).snapshot, title.text);
  }
  const genuine = { ...label('临时密码：SpringMorning!', 'summary', 'button'), viewId:'android:id/summary' };
  assert.equal(inspectSnapshot(page(list,row,genuine)).diagnostic.rule, 'plaintext_password');
  assert.equal(inspectSnapshot(page(list,row,{ ...genuine, viewId:null })).diagnostic.rule, 'plaintext_password');
});

test('系统设置遮盖所属字段的设备标识，其他节点的短码仍须独占', () => {
  const settings = (...nodes) => ({ ...page(...nodes), package:'com.android.settings' });
  for (const [title, value] of [['序列号','AB12cd'], ['IP 地址','2001:db8::1234:abcd%wlan0'],
    ['IMEI（SIM 卡插槽 1）','00-000000-000000-0'], ['MAC 地址','0000.5e00.5301']]) {
    for (const nodes of [[label(title, 't', 'row'), { ...label(value, 'v', 'row'), contentDescription:value }],
      [label(title + '：' + value, 'inline')], [{ ...label(value, 'value'), contentDescription:title }]]) {
      const result = inspectSnapshot(settings(...nodes));
      assert.equal(result.diagnostic?.rule, 'device_identifier', title);
      assert.equal(result.semanticOnly, true);
      assert.ok(!JSON.stringify(result).includes(value));
      assert.equal(inspectSnapshot(page(...nodes)).sensitive, 'verification_code');
      const extra = label('654321', 'other', 'row');
      assert.equal(inspectSnapshot(settings(...nodes, extra)).sensitive, 'verification_code');
    }
  }
  assert.equal(inspectSnapshot(settings(label('序列号','t','row'), label('654321','v','different'))).sensitive, 'verification_code');
  assert.equal(inspectSnapshot(settings(label('MAC 地址：123456','m'))).snapshot.nodes[0].text, 'MAC 地址：[已隐藏设备标识]');
});

test('系统设置「关于本机」的 Android Build 号不被当成短码，形近的其他值仍须独占', () => {
  const settings = (...nodes) => ({ ...page(...nodes), package:'com.android.settings' });
  for (const value of ['AE3A.240806.046.T1 dev-keys', 'UQ1A.240205.004', 'AP3A.240905.015.A2'])
    assert.ok(inspectSnapshot(settings(label('Build 号', 't', 'row'), label(value, 'v', 'row'))).snapshot, value);
  for (const value of ['AE3A.24086.046', 'AE3A 240806', 'AE3A.240806.046x'])
    assert.equal(inspectSnapshot(settings(label('Build 号', 't', 'row'), label(value, 'v', 'row'))).sensitive, 'verification_code', value);
});

test('系统设置按字段名遮盖文本、描述和多行值，标题保留', () => {
  for (const [title,value] of [
    ['设备 WLAN MAC 地址','00:00:5e:00:53:01'], ['WLAN MAC 地址','请先连接网络'], ['Device Wi-Fi MAC address','00:00:5e:00:53:02'],
    ['蓝牙地址','无法获取'], ['Bluetooth address','00:00:5e:00:53:03'], ['IP 地址','192.0.2.10\n2001:db8::1\n2001:db8::2'],
    ['序列号','EXAMPLE-SERIAL'], ['Serial number','EXAMPLE-SERIAL-2'], ['IMEI (SIM slot 1)','000000000000000'],
    ['MEID','00000000000000'], ['ICCID','00000000000000000000'], ['电话号码（SIM 卡插槽 2）','+1 (202) 555-0123'],
    ['Phone number','202-555-0142'], ['手机号','不可用'],
  ]) {
    const heading = { ...label(title,'title','row'), viewId:'android:id/title' };
    const body = { ...label(value,'v','row'), viewId:'android:id/summary', contentDescription:value };
    for (const nodes of [[body,heading], [heading,body], [{ ...body, text:title, contentDescription:value }],
      [{ ...label(title + '：' + value,'inline'), contentDescription:value }], [label(title + '\n' + value,'multiline')],
      [label(value,'row'),heading,body]]) {
      const result = inspectSnapshot({ ...page(...nodes), package:'com.android.settings' });
      assert.equal(result.semanticOnly, true, title);
      assert.ok(result.snapshot.nodes.some(n => n.text?.normalize('NFKC').includes(title.normalize('NFKC'))), title);
      assert.ok(!JSON.stringify(result.snapshot).includes(JSON.stringify(value).slice(1,-1)), title);
      assert.ok(result.snapshot.nodes.some(n => [n.text,n.contentDescription].some(v => v?.includes('[已隐藏设备标识]'))));
    }
  }
});

test('标识字段在窗口标题或单层嵌套的设置行里也会遮盖', () => {
  const root = { ...label(null,'row'),role:'node' };
  const wrapper = { ...label(null,'wrapper','row'),role:'node' };
  const title = { ...label('设备的 WLAN MAC 地址','title','row'),viewId:'android:id/title' };
  const value = { ...label('00:00:5e:00:53:01','value','wrapper'),viewId:'android:id/summary' };
  const s = { ...page(root,wrapper,value,title), package:'com.android.settings', windowTitle:'序列号：EXAMPLE-SERIAL' };
  const result = inspectSnapshot(s);
  assert.equal(result.snapshot.windowTitle, '序列号：[已隐藏设备标识]');
  assert.equal(result.snapshot.nodes.find(n => n.ref === 'value').text, '[已隐藏设备标识]');
  assert.equal(result.semanticOnly,true);
  const unrelated = label('654321', 'other','row');
  assert.equal(inspectSnapshot({ ...s, nodes:[root,title,unrelated,wrapper,value] }).sensitive, 'verification_code');
  const customValue = { ...value, parentRef:'row', viewId:'com.android.settings:id/value' };
  assert.equal(inspectSnapshot({ ...s, nodes:[root,customValue,title] }).snapshot.nodes[1].text, '[已隐藏设备标识]');
  const dialog = { ...label('EXAMPLE-SERIAL','message'), viewId:'android:id/message' };
  assert.equal(inspectSnapshot({ ...s, windowTitle:'序列号', nodes:[dialog] }).snapshot.nodes[0].text, '[已隐藏设备标识]');
});

test('Build 号只允许出现在系统设置的已核实版本字段', () => {
  const build = 'AE3A.240806.046.T1 dev-keys';
  const field = (text, id, parentRef = 'row') => ({ ...label(text,id,parentRef), viewId:'android:id/' + id });
  const settings = (...nodes) => ({ ...page(...nodes), package:'com.android.settings' });
  for (const name of ['Build 号','版本号','Build number']) {
    const title = field(name,'title'), value = field(build,'summary');
    assert.ok(inspectSnapshot(settings(value,title)).snapshot);
    assert.ok(inspectSnapshot(settings(label(name + '：' + build,'inline'))).snapshot);
    assert.ok(inspectSnapshot(settings({ ...value, contentDescription:name })).snapshot);
    for (const s of [page(title,value), settings(value), settings(field('Android 版本','title'),value),
      settings(title, { ...value, parentRef:'another' }), settings(title,{ ...value,text:build+' 654321' }),
      settings({ ...title,viewId:'other.app:id/title' },value), settings(title, { ...value,viewId:'other.app:id/summary' }),
      settings({ ...label(null,'row'),role:'node',viewId:'other.app:id/form' },title,value),
      settings(field('设备名称','title'),{ ...value, contentDescription:'Build number' }),
      settings({ ...field('设备名称','title'), contentDescription:'Build number' }, value),
      settings(title,{ ...value,flags:{editable:true} }),
      settings(field('普通字段','title'),{ ...value,text:'Build 号：' + build }), settings(field('验证码','title'),value)]) {
      assert.equal(inspectSnapshot(s).sensitive, 'verification_code', name);
    }
  }
  assert.equal(inspectSnapshot(page(label('1234.240806.046','unscoped'))).sensitive, 'verification_code');
});

test('焦点仍在有原文的输入框时，即使键盘遮住其边界也拒绝返回', () => {
  const field = node('原文', { role:'text_field', flags:{ editable:true, focused:true }, bounds:[0,0,0,0] });
  assert.equal(actionFinding({ type:'global_action', name:'back' }, page(field)).rule, 'back_with_existing_text');
});

test('模型可选的每种平板操作在普通页面上都能通过校验，不提供一定会被拒的选项', async () => {
  const { tabletTool } = await import('../lib/mobile.js');
  const props = tabletTool({ sessionKey: 'agent:main:main', sessionId: 's', chatType: 'direct' }, () => {}).parameters.properties.mobileAction.properties;
  const list = node('列表', { ref: 'list', role: 'list', flags: { enabled: true, scrollable: true }, actions: ['scroll_forward'] });
  const input = node('', { ref: 'field', role: 'text_field', flags: { enabled: true, editable: true }, actions: ['set_text'] });
  const ordinary = page(node('设置'), list, input);
  const sample = {
    activate: { type: 'activate', ref: 'button' }, tap: { type: 'tap', x: 40, y: 40 },
    scroll: { type: 'scroll', ref: 'list', direction: 'forward' }, set_text: { type: 'set_text', ref: 'field', text: 'a' },
    wait: { type: 'wait', ms: 10 },
  };
  for (const type of props.type.enum) {
    if (type === 'global_action') continue;
    assert.ok(sample[type], `新增的操作 ${type} 要在这里补一个能通过校验的例子；平板规则一律拒绝的操作不要放进模型可选列表`);
    assert.equal(actionFinding(sample[type], ordinary), undefined, type);
  }
  for (const name of props.name.enum)
    assert.equal(actionFinding({ type: 'global_action', name }, ordinary), undefined,
      `全局操作 ${name} 会被平板规则拒绝，不要放进模型可选列表`);
});

test('真机桌面的壁纸遮罩和「主屏幕」说明层不让整屏截图隐藏，其他读不到的绘制区仍隐藏', async () => {
  const { readFile } = await import('node:fs/promises');
  const real = JSON.parse(await readFile(new URL('./fixtures/real-home/snapshot.json', import.meta.url)));
  const launcher = real.package;
  const clone = () => structuredClone(real);
  const r = inspectSnapshot(clone());
  assert.ok(r.snapshot && !r.semanticOnly && !r.sensitive, JSON.stringify(r.diagnostic));
  const edit = (ref, change) => { const s = clone(); change(s.nodes.find(n => n.ref === ref), s); return s; };
  const page = real.nodes.find(n => n.contentDescription === '主屏幕' && n.parentRef === 'n4').ref;
  const variants = {
    '说明层可点': edit(page, n => { n.flags.clickable = true; n.actions = ['activate']; }),
    '说明层带操作': edit(page, n => { n.actions = ['scroll_forward']; }),
    '说明层有子节点': edit(page, (n, s) => s.nodes.push({ ...structuredClone(n), ref: 'x1', parentRef: n.ref, contentDescription: null })),
    '说明层带资源标识': edit(page, n => { n.viewId = launcher + ':id/photo'; }),
    '说明层是图片': edit(page, n => { n.role = 'image'; }),
    '说明层不在桌面拖放层下': edit(page, n => { n.parentRef = 'n3'; }),
    '遮罩可点': edit('n5', n => { n.flags.clickable = true; }),
    '说明层是别的描述': edit(page, n => { n.contentDescription = '图片预览'; }),
    '最近任务打开': edit('n5', (n, s) => s.nodes.push({ ...structuredClone(n), ref: 'x2', viewId: launcher + ':id/overview_panel' })),
    '工作区没铺满': edit('n6', n => { n.bounds = [0, 0, 1280, 1600]; }),
    '大块无文字小部件图片': edit(page, n => { n.role = 'image'; n.viewId = 'com.example.widget:id/photo'; n.contentDescription = null; n.parentRef = 'n8'; }),
    '其他应用同样结构': (() => { const s = clone(); s.package = 'com.example.app';
      for (const n of s.nodes) if (n.viewId?.startsWith(launcher)) n.viewId = n.viewId.replace(launcher, s.package); return s; })(),
  };
  for (const [name, s] of Object.entries(variants)) {
    const v = inspectSnapshot(s);
    assert.ok(v.semanticOnly || v.sensitive, name);
  }
});

test('真机桌面走窗口核验：静止桌面可出图，壁纸遮罩之外的读不到层或最近任务仍只回界面树', async () => {
  const { readFile } = await import('node:fs/promises');
  const { windowContext } = await import('../lib/windows.js');
  const real = JSON.parse(await readFile(new URL('./fixtures/real-home/snapshot.json', import.meta.url)));
  const dump = await readFile(new URL('./fixtures/real-home/windows.txt', import.meta.url), 'utf8');
  const shell = async () => { throw new Error('不应再查系统'); };
  // As in classifyScreen: the tree check and the window check both have to allow pixels.
  const context = async s => { const page = inspectSnapshot(s);
    const c = await windowContext(dump, s.package, false, shell, snapshotCoverage(page.snapshot ?? s));
    return { ...c, semanticOnly: c.semanticOnly || page.semanticOnly || !!page.sensitive }; };
  const ok = await context(structuredClone(real));
  assert.ok(!ok.semanticOnly && !ok.privateSource, JSON.stringify(ok));
  const launcher = real.package;
  const page = real.nodes.find(n => n.contentDescription === '主屏幕' && n.parentRef === 'n4');
  const variants = {
    '最近任务打开': s => s.nodes.push({ ...structuredClone(page), ref: 'x2', contentDescription: null, viewId: launcher + ':id/overview_panel' }),
    '说明层是别的描述': s => { s.nodes.find(n => n.ref === page.ref).contentDescription = '图片预览'; },
    '桌面上多一层可点大块': s => s.nodes.push({ ...structuredClone(page), ref: 'x3', contentDescription: null, flags: { ...page.flags, clickable: true } }),
  };
  for (const [name, change] of Object.entries(variants)) {
    const s = structuredClone(real); change(s);
    assert.ok((await context(s)).semanticOnly, name);
  }  // A third-party live wallpaper can draw notification text behind the desktop.
  const start = dump.indexOf('Window{1d523af'), end = dump.indexOf('Window #', start);
  const live = dump.slice(0, start) + dump.slice(start, end)
    .replaceAll('com.android.systemui.wallpapers.ImageWallpaper', 'org.kustom.wallpaper.KustomWallpaper')
    .replace('package=com.android.systemui', 'package=org.kustom.wallpaper') + dump.slice(end);
  const c = await windowContext(live, real.package, false, shell, snapshotCoverage(inspectSnapshot(structuredClone(real)).snapshot));
  assert.ok(c.semanticOnly || c.privateSource, '第三方动态壁纸');
});
