import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { AndroidDevice, appPackage } from '../lib/device.js';
import { nodeInvokeError } from '../lib/errors.js';
import { prepareGuest } from '../lib/android-profile.js';
import '../../voice/scripts/local-sdk.mjs';

test('专用平板拒绝其他 AVD 路径和非平板配置，保留已有平板数据', async t => {
  const dir = await mkdtemp(join(import.meta.dirname, '.avd-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const d = new AndroidDevice(dir);
  const own = join(d.avds, 'vivic-tablet-agent.avd'), personal = join(d.avds, 'vivic-tablet.avd');
  await mkdir(own, { recursive: true });
  await mkdir(personal);
  const config = join(own, 'config.ini'), pointer = join(d.avds, 'vivic-tablet-agent.ini');
  const image = 'image.sysdir.1=system-images/android-35/google_apis_playstore_tablet/arm64-v8a/';
  await writeFile(join(personal, 'config.ini'), 'existing user AVD');
  await writeFile(config, 'hw.device.name=pixel_tablet\n' + image);
  await writeFile(pointer, 'path=' + personal);
  await assert.rejects(d.provision(), /配置不匹配/);
  await writeFile(pointer, 'path=' + own);
  await d.provision();
  await writeFile(config, 'hw.device.name=other\n' + image);
  await assert.rejects(d.provision(), /配置不匹配/);
  assert.equal(await readFile(join(personal, 'config.ini'), 'utf8'), 'existing user AVD');
});

test('每次开机校准动画、电源、锁屏与首次引导，仅退出当前用户已安装的系统引导', async t => {
  const values = new Map();
  const calls = [];
  const shell = async args => {
    calls.push(args.join(' '));
    if (args.at(-1) === 'zen_mode') return '2';
    if (args[0] === 'getprop') return 'Asia/Shanghai';
    if (args[1] === 'get-config') return 'config: zh-rCN-sw800dp';
    if (args[0] === 'settings') {
      assert.deepEqual(args.slice(1, 3), ['--user', '0']);
      const [, , , op, ns, key, v] = args;
      if (op === 'put') values.set(ns + '/' + key, v);
      return values.get(ns + '/' + key);
    }
    if (args[0] === 'pm') return 'package:com.google.android.setupwizard\npackage:example.setupwizard';
    if (args[1] === 'get-disabled') return 'true';
    return '';
  };
  await prepareGuest(shell);
  assert.deepEqual(Object.fromEntries(values), {
    'global/window_animation_scale': '0', 'global/transition_animation_scale': '0',
    'global/animator_duration_scale': '0', 'global/auto_time_zone': '0', 'global/heads_up_notifications_enabled': '0',
    'global/stay_on_while_plugged_in': '15', 'system/screen_off_timeout': '2147483647',
    'global/device_provisioned': '1', 'secure/user_setup_complete': '1', 'secure/skip_first_use_hints': '1',
    'secure/immersive_mode_confirmations': 'confirmed',
  });
  assert.deepEqual(calls.filter(cmd => !cmd.startsWith('settings ')), [
    'locksettings set-disabled --user 0 true', 'locksettings get-disabled --user 0',
    'input keyevent KEYCODE_WAKEUP', 'wm dismiss-keyguard', 'pm list packages -s --user 0 setupwizard',
    'am force-stop --user 0 com.google.android.setupwizard', 'cmd notification set_dnd none', 'getprop persist.sys.timezone', 'am get-config',
  ]);
  values.set('global/window_animation_scale', '1');
  await prepareGuest(shell);
  assert.equal(values.get('global/window_animation_scale'), '0');
  assert.equal(calls.filter(c => c.includes('put secure immersive_mode_confirmations')).length, 1);
  assert.ok(!calls.some(c => /taskbar_edu|taskbar_education|test_harness/.test(c)));
  const warnings = t.mock.method(console, 'warn', () => {});
  await prepareGuest(async args => {
    if (args.includes('immersive_mode_confirmations')) throw Error('unsupported');
    return shell(args);
  });
  assert.match(warnings.mock.calls[0].arguments[0], /沉浸模式教学，继续启动/);
  await assert.rejects(prepareGuest(async args =>
    args[3] === 'get' && args[5] === 'transition_animation_scale' ? '1' : shell(args)), /transition_animation_scale/);
  await assert.rejects(prepareGuest(async args => args[1] === 'get-disabled' ? 'false' : shell(args)), /锁屏/);
});


test('使用实际 shell 校验 App 自有偏好修改，保留其他条目和 TLS 指纹，重复启用幂等', async t => {
  const { execFileSync } = await import('node:child_process');
  const dir = await mkdtemp(join(import.meta.dirname, '.prefs-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const d = new AndroidDevice(dir, 18789), key = 'mobileUi.accessibilityControl.enabled';
  const file = join(dir, 'shared_prefs/openclaw.node.xml');
  await mkdir(join(dir, 'shared_prefs'));
  const pin = '<string name="gateway.tls.manual|127.0.0.1|18789">' + 'ab'.repeat(32) + '</string>';
  await writeFile(file, '<map>\n' + pin + '\n<string name="other">saved</string>\n<boolean name="' + key + '" value="false" />\n</map>');
  d.privateAdb = async ([shell, cmd]) => {
    assert.equal(shell, 'shell');
    const prefix = 'run-as top.edsionc.vivic.debug ';
    assert.ok(cmd.startsWith(prefix));
    return execFileSync('sh', ['-c', cmd.slice(prefix.length)], { cwd: dir });
  };
  for (let i = 0; i < 2; i++) {
    await d.writePreference(key, 'boolean', 'true');
    await d.writePreference('node.displayName', 'string', 'vivic-tablet-agent');
  }
  const xml = await readFile(file, 'utf8');
  for (const name of [key, 'node.displayName', 'gateway.tls.manual|127.0.0.1|18789', 'other']) assert.equal(xml.split('name="' + name + '"').length, 2);
  assert.ok(xml.includes('>vivic-tablet-agent<') && xml.includes(pin));
  assert.ok(xml.includes('value="true"') && xml.includes('>saved<') && xml.includes('>' + 'ab'.repeat(32) + '<'));
});

const nexus = 'com.google.android.apps.nexuslauncher';
const recentHeader = 'ACTIVITY MANAGER RECENT TASKS (dumpsys activity recents)\n' +
  'mRecentsUid=10127\nmRecentsComponent=ComponentInfo{' + nexus + '/.NexusLauncherActivity}\nmFreezeTaskListReordering=false\n';
const pixelSnapshot = { package: nexus, nodes: ['11:39', '日历安排', '登录即可查看您的日程', '预测的应用：设置'].map(text => ({ text })) };
function desktopDevice(t, shell) {
  const d = new AndroidDevice(import.meta.dirname, 18789);
  d.life = new AbortController();
  d.shutdown = assert.fail;
  const calls = [];
  d.privateAdb = async ([prefix, ...args], guard, signal, options) => {
    guard();
    assert.equal(prefix, 'shell');
    assert.equal(signal, d.life.signal);
    assert.equal(options.diagnostic, true);
    assert.ok(!args.includes('force-stop') && !args.includes('kill'));
    calls.push(args);
    return Buffer.from((await shell(args)) ?? '');
  };
  const log = t.mock.method(console, 'warn', () => {});
  const failures = () => log.mock.calls.map(c => c.arguments[0])
    .filter(s => s.startsWith('[vivic-phone] {')).map(s => JSON.parse(s.slice('[vivic-phone] '.length)));
  return { d, calls, failures };
}

test('Pixel Tablet 桌面有时钟、日历和预测栏，可保留后台的桌面与 Vivic 任务', async t => {
  const row = (n, type, root, members, affinity = root) => [
    '  * Recent #' + n + ': Task{1ab #' + n + ' type=' + type + ' A=10127:' + affinity + ' U=0 sz=' + members.length + '}',
    '    mActivityComponent=' + root + '/.Main',
    '    Activities=[' + members.map(pkg => 'ActivityRecord{abc u0 ' + pkg + '/.Main t' + n + '}').join(', ') + ']',
  ].join('\n');
  const tasks = new Map([
    [10, row(10, 'home', nexus, [nexus])], [11, row(11, 'recents', nexus, [nexus])],
    [12, row(12, 'standard', nexus, [nexus])], [13, row(13, 'standard', appPackage, [appPackage])],
    [14, row(14, 'standard', 'other.app', ['other.app'], appPackage)],
    [15, row(15, 'standard', appPackage, [appPackage, 'other.app'])],
    [16, row(16, 'standard', appPackage, [])],
    [17, row(17, 'standard', 'other.app', ['other.app'], 'type=home')],
  ]);
  const { d, calls, failures } = desktopDevice(t, args => {
    if (args.at(-1) === 'activities') return 'topResumedActivity=null';
    if (args.at(-1) === 'displays') return '    mCurrentFocus=Window{24ad u0 ' + nexus + '/.NexusLauncherActivity}';
    if (args.at(-1) === 'recents') {
      assert.deepEqual(args, ['dumpsys','activity','-a','recents']);
      return recentHeader + '  Recent tasks:\n' + [...tasks.values()].join('\n');
    }
    if (args.includes('remove')) tasks.delete(Number(args.at(-1)));
  });
  await d.resetDesktop(() => {}, async () => pixelSnapshot);
  assert.deepEqual(calls.filter(args => args.includes('remove')).map(args => args.at(-1)), ['14', '15', '17']);
  assert.deepEqual(failures(), []);
});

test('第一次核验有残留时保持设备，重新清理一次，成功后才观察节点', async t => {
  let attempts = 0, observations = 0;
  const { d, calls, failures } = desktopDevice(t, args => {
    if (args.includes('KEYCODE_HOME')) attempts++;
    if (args.at(-1) === 'activities') return 'topResumedActivity=ActivityRecord{abc u0 ' + nexus + '/.Launcher}';
    if (args.at(-1) === 'recents') return recentHeader + (attempts === 1 ? ' * Recent #0: Task{abc #40 type=standard A=10100:other.app}' : '');
  });
  await d.resetDesktop(() => {}, async () => { observations++; return pixelSnapshot; });
  assert.equal(attempts, 2);
  assert.equal(observations, 1);
  assert.equal(calls.filter(args => args.includes('-W')).length, 2);
  assert.deepEqual(failures(), [{ event: 'desktop_check_failed', attempt: 1, stage: 'verify_recents',
    foregroundPackage: nexus, remainingTasks: 1, nodePackage: null, code: 'RECENTS_REMAIN' }]);
});

test('专用节点两次看见其他包时，日志和最终诊断给出包名和剩余数，不含界面内容', async t => {
  const { d, failures } = desktopDevice(t, args => {
    if (args.at(-1) === 'activities') return 'topResumedActivity=ActivityRecord{abc u0 ' + nexus + '/.Launcher}';
    if (args.at(-1) === 'recents') return recentHeader;
  });
  await assert.rejects(d.resetDesktop(() => {}, async () => ({ package: 'example.private', windowTitle: 'PRIVATE-TITLE' })),
    /专用节点.*NODE_HOME_MISMATCH.*剩余任务 0.*example.private/);
  assert.deepEqual(failures(), [1,2].map(attempt => ({ event: 'desktop_check_failed', attempt, stage: 'node_observe',
    foregroundPackage: nexus, remainingTasks: 0, nodePackage: 'example.private', code: 'NODE_HOME_MISMATCH' })));
});

test('节点观察报错后也从 HOME 重新开始，日志保留网关错误码', async t => {
  let observations = 0;
  const { d, failures, calls } = desktopDevice(t, args => {
    if (args.at(-1) === 'activities') return 'mResumedActivity: ActivityRecord{abc u0 ' + nexus + '/.Launcher}';
    if (args.at(-1) === 'recents') return recentHeader;
  });
  await d.resetDesktop(() => {}, async () => {
    if (++observations === 1) throw await nodeInvokeError({ command: 'mobile.ui.observe' }, { gatewayCode: 'UNAVAILABLE', message: '节点重连中' });
    return pixelSnapshot;
  });
  assert.equal(calls.filter(args => args.includes('KEYCODE_HOME')).length, 2);
  assert.equal(failures()[0].stage, 'node_observe');
  assert.equal(failures()[0].code, 'UNAVAILABLE');
});

test('Vivic 在前台也不能开放，记录最近任务数并在第二次失败后结束', async t => {
  const { d, failures } = desktopDevice(t, args => {
    if (args.at(-1) === 'activities') return 'topResumedActivity=ActivityRecord{abc u0 ' + appPackage + '/.Main}';
    if (args.at(-1) === 'recents') return recentHeader + ' * Recent #0: Task{abc #40 type=standard}';
  });
  await assert.rejects(d.resetDesktop(() => {}, assert.fail), /FOREGROUND_NOT_HOME.*top\.edsionc\.vivic\.debug.*剩余任务 1/);
  assert.deepEqual(failures().map(f => [f.attempt, f.code, f.nodePackage]), [[1, 'FOREGROUND_NOT_HOME', null], [2, 'FOREGROUND_NOT_HOME', null]]);
});

test('ADB 命令报错时可重试，清单无法解析或无可核验的前台时保持关闭', async t => {
  let attempts = 0;
  const { d, failures } = desktopDevice(t, args => {
    if (args.includes('KEYCODE_HOME') && ++attempts === 1) throw Object.assign(Error('PRIVATE-COMMAND'), { code: 23 });
    if (args.at(-1) === 'recents') return recentHeader + ' * Recent #0: Task{未知}';
  });
  await assert.rejects(d.resetDesktop(() => {}, assert.fail), /RECENT_ID_UNKNOWN/);
  assert.deepEqual(failures().map(f => [f.stage, f.code, f.remainingTasks]), [['home', 23, null], ['list_recents', 'RECENT_ID_UNKNOWN', null]]);
  d.privateAdb = async args => Buffer.from(args.at(-1) === 'recents' ? recentHeader : '');
  await assert.rejects(d.resetDesktop(() => {}, assert.fail), /FOREGROUND_UNKNOWN.*前台 未知.*剩余任务 0/);
});

test('任务叫停后不重试清理', async t => {
  const { d, calls, failures } = desktopDevice(t, () => { d.life.abort(new Error('叫停')); });
  await assert.rejects(d.resetDesktop(() => {}, assert.fail), /叫停/);
  assert.equal(calls.length, 1);
  assert.deepEqual(failures(), []);
});

test('截断的最近任务清单不能当作空清单，重读到安卓空清单后才能就绪', async t => {
  let attempts = 0;
  const { d, failures } = desktopDevice(t, args => {
    if (args.includes('KEYCODE_HOME')) attempts++;
    if (args.at(-1) === 'activities') return 'topResumedActivity=ActivityRecord{abc u0 ' + nexus + '/.Launcher}';
    if (args.at(-1) === 'recents') return recentHeader + (attempts === 1 ? '  Recent tasks:\n' : '');
  });
  await d.resetDesktop(() => {}, async () => pixelSnapshot);
  assert.deepEqual(failures().map(f => [f.attempt, f.stage, f.code]), [[1, 'list_recents', 'RECENTS_UNREADABLE']]);
});

test('仅通过已确认的系统类别设置页关闭更新提醒，读取结果后不重复点击', async () => {
  const { quietUpdateChannels } = await import('../lib/android-profile.js');
  let blocked = false;
  const shell = async args => {
    if (args[0].startsWith('dumpsys notification |')) return [
      '  AppSettings: com.google.android.gms (10001)',
      "    NotificationChannel{mId='ota', mName=系统更新, mImportance=" + (blocked ? 0 : 3) + '}',
      "    NotificationChannel{mId='login', mName=身份验证, mImportance=3}",
    ].join('\n');
    if (args[0] === 'am') { assert.equal(args.at(-1), 'ota'); return 'Status: ok\nActivity: com.android.settings/.Settings$ChannelNotificationSettingsActivity'; }
    assert.deepEqual(args, ['input','keyevent','KEYCODE_BACK']);
  };
  const invoke = async (cmd, p) => {
    if (cmd === 'mobile.ui.observe') return { package: 'com.android.settings', snapshotId: 'visible', nodes: [
      { viewId: 'com.android.settings:id/main_switch_bar', flags: { enabled: true }, actions: ['activate'], ref: 'n3' },
    ] };
    assert.equal(cmd, 'mobile.ui.act');
    assert.deepEqual(p, { snapshotId: 'visible', action: { type: 'activate', ref: 'n3' } });
    assert.equal(blocked, false);
    blocked = true;
    return { code: 'completed' };
  };
  await quietUpdateChannels(shell, invoke);
  await quietUpdateChannels(shell, invoke);
  assert.equal(blocked, true);
});

test('就绪超时诊断分别读取系统无障碍、已启用组件和应用控制开关', async () => {
  const d = new AndroidDevice(import.meta.dirname, 18789);
  for (const [system, services, app, expected] of [
    ['0', '', '', /系统无障碍未开启/],
    ['1', 'other/package', '', /服务未启用/],
    ['1', 'top.edsionc.vivic.debug/ai.openclaw.app.accessibility.OpenClawAccessibilityService', '1', /Control other apps 未开启/],
    ['1', 'top.edsionc.vivic.debug/ai.openclaw.app.accessibility.OpenClawAccessibilityService', '0', /均已开启/],
  ]) {
    d.privateAdb = async (args, guard) => {
      guard();
      if (args.at(-1) === 'accessibility_enabled') return Buffer.from(system);
      if (args.at(-1) === 'enabled_accessibility_services') return Buffer.from(services);
      assert.match(args.at(-1), /grep -Fq .*mobileUi\.accessibilityControl\.enabled/);
      return Buffer.from(app);
    };
    assert.match(await d.accessibilityStatus(() => {}), expected);
  }
});

test('私有 adb 只启动 Unix 服务，模拟器必须继承宿主的出站限制', async t => {
  const { stat } = await import('node:fs/promises');
  const dir = await mkdtemp(join(import.meta.dirname, '.adb-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const device = new AndroidDevice(dir);
  const calls = [];
  device.child = (file, args, env = device.env) => calls.push({ file, args, env });
  await device.startAdbServer();
  const path = device.socketPath;
  const addr = 'localfilesystem:' + path;
  assert.equal((await stat(device.socketDir)).mode & 0o777, 0o700);
  assert.equal(calls[0].file, device.adb);
  assert.deepEqual(calls[0].args, ['-L', addr, 'nodaemon', 'server']);
  assert.equal(calls[0].env.ADB_SERVER_SOCKET, addr);
  assert.equal(calls[0].env.ANDROID_ADB_SERVER_PORT, undefined);
  device.env.https_proxy = 'http://localhost';
  device.startEmulator();
  const launch = calls[1];
  assert.equal(launch.file, '/usr/bin/sandbox-exec');
  assert.equal(launch.args[0], '-f');
  assert.deepEqual(launch.args.slice(2,4), ['-D', 'ADB_DIR=' + device.socketDir]);
  const profile = await readFile(launch.args[1], 'utf8');
  assert.match(profile, /\(deny network-outbound/);
  assert.match(profile, /\(remote ip "localhost:\*"\)/);
  assert.ok(profile.includes('(subpath (param "ADB_DIR"))'));
  const ports = launch.args[launch.args.indexOf('-ports') + 1].split(',');
  const grpc = launch.args[launch.args.indexOf('-grpc') + 1];
  for (const port of [...ports, grpc, '5037']) assert.ok(profile.includes('"*:' + port + '"'));
  assert.equal(launch.args[launch.args.indexOf('-feature') + 1], '-WiFiPacketStream');
  assert.ok(launch.args.includes('-grpc-use-jwt'));
  assert.equal(launch.env.https_proxy, undefined);
  assert.equal(launch.env.ADB_SERVER_SOCKET, undefined);
  await device.shutdown();
  await assert.rejects(stat(path), { code: 'ENOENT' });
  await device.startAdbServer();
  assert.notEqual(device.socketPath, path);
  await device.shutdown();
});

test('从 Android 获取短信处理应用和可见通知窗，无法辨认窗口或处理器时转人工', async () => {
  const device = new AndroidDevice(import.meta.dirname);
  for (const [handlers, windows, expected] of [
    ['example.app/.Sms','MainActivity','sms_handler'], ['com.vendor/.Sms','NotificationShade','notification_window'],
    ['com.vendor/.Sms','HeadsUpWindow','notification_window'], ['No activities found','example.app/.MainActivity',false],
    ['com.vendor/.Sms','com.vendor/.Incoming',{ retryForeground:'com.vendor' }], ['com.vendor/.Sms','other.app/.Floating',{ retryForeground:'other.app' }],
    ['com.vendor/.Sms','example.app/.Activity',false], ['com.vendor/.Sms','MainActivity','unknown_visible_windows'],
    ['unexpected','MainActivity','unknown_sms_handlers'], ['No activities found','','unknown_visible_windows'],
  ]) {
    device.privateAdb = async args => {
      if (args.includes('query-activities')) {
        assert.ok(args.includes('android.intent.action.SENDTO') && args.includes('--brief'));
        return Buffer.from(handlers.includes('/') ? '1 activities found:\n  Activity #0:\n    priority=0\n    ' + handlers : handlers);
      }
      if (args.at(-1) === 'displays') return Buffer.from('');
      assert.deepEqual(args, ['shell','dumpsys','window','-a','visible']);
      return Buffer.from(windows && '  Window #0 Window{0123 u0 ' + windows + '}:');
    };
    assert.deepEqual(await device.screenContext('example.app', () => {}), typeof expected === 'string' ? { privateSource: expected } : expected || { dialogWindow: false });
  }
});

test('从最上层同包窗口识别原生弹窗，底层弹窗和系统栏的属性不影响当前页面', async () => {
  const device = new AndroidDevice(import.meta.dirname);
  const activity = 'Window #2 Window{be12 u0 example.app/.Main}:\n  mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION fl=LAYOUT_IN_SCREEN}';
  const popup = 'Window #1 Window{7b42 u0 Dialog}:\n  mOwnerUid=10163 showForAllUsers=false package=example.app\n' +
    '  mAttrs={(0,0)(wrapxwrap) sim={adjust=pan} ty=APPLICATION\n    fl=DIM_BEHIND LAYOUT_IN_SCREEN}';
  const status = 'Window #0 Window{12ac u0 StatusBar}:\n  mOwnerUid=1000 package=com.android.systemui\n  mAttrs={fl=DIM_BEHIND}';
  for (const [windows, expected] of [[[status, activity, popup], false], [[status, popup, activity], true],
    [[popup.replace('ty=APPLICATION','ty=APPLICATION_ATTACHED_DIALOG').replace('DIM_BEHIND',''), activity], true]]) {
    device.privateAdb = async args => Buffer.from(args.includes('query-activities') ? 'No activities found' : windows.join('\n'));
    assert.deepEqual(await device.screenContext('example.app', () => {}), { dialogWindow:expected });
  }
});

test('恢复沿用首次启用的设置、保留原服务，并用原任务信号重连已配对 App', async () => {
  const device = new AndroidDevice(import.meta.dirname);
  device.life = new AbortController();
  const guard = () => device.life.signal.throwIfAborted();
  const signal = device.life.signal;
  const shell = [];
  device.privateAdb = async (args, current, scope) => {
    assert.equal(current, guard);
    assert.equal(scope, signal);
    current();
    shell.push(args);
    return Buffer.from(args.includes('get') ? 'other/.Service' : '');
  };
  let last;
  device.connectApp = async (token, current, scope) => {
    assert.equal(token, undefined);
    current();
    assert.equal(scope, signal);
    last = shell.at(-1);
  };
  await device.enableControl(guard, signal);
  assert.ok(shell.some(args => args.includes('force-stop')));
  assert.ok(shell.some(args => args.some(v => v.includes('mobileUi.accessibilityControl.enabled'))));
  assert.ok(shell.some(args => args.includes('ACCESS_RESTRICTED_SETTINGS') && args.at(-1) === 'allow'));
  assert.ok(shell.some(args => args.includes('enabled_accessibility_services') &&
    args.at(-1) === 'other/.Service:top.edsionc.vivic.debug/ai.openclaw.app.accessibility.OpenClawAccessibilityService'));
  assert.deepEqual(last.slice(-2), ['accessibility_enabled', '1']);
});

test('无障碍诊断遇到临时 adb 读取失败不会关闭设备', async () => {
  const device = new AndroidDevice(import.meta.dirname);
  device.life = new AbortController();
  device.adb = '/usr/bin/false';
  device.shutdown = assert.fail;
  await assert.rejects(device.accessibilityStatus(() => {}), /专用 adb 操作失败/);
  assert.equal(device.life.signal.aborted, false);
});
