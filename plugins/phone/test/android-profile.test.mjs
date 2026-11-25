import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { AndroidDevice } from '../lib/device.js';
import { prepareGuest, verifyInputAndTime, quietUpdateChannels, updateChannels } from '../lib/android-profile.js';

const helper = 'io.appium.settings/.UnicodeIME';
const keyboard = 'com.example.keyboard/.Keyboard';
const owner = 'com.google.android.gms';
const panel = 'Status: ok\nActivity: com.android.settings/.Settings$ChannelNotificationSettingsActivity';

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

test('每次开机校准动画、电源、锁屏与首次引导，仅退出当前用户已安装的系统引导', async () => {
  const values = new Map();
  const calls = [];
  const shell = async args => {
    calls.push(args.join(' '));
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
    'global/animator_duration_scale': '0', 'global/auto_time_zone': '0',
    'global/stay_on_while_plugged_in': '15', 'system/screen_off_timeout': '2147483647',
    'global/device_provisioned': '1', 'secure/user_setup_complete': '1', 'secure/skip_first_use_hints': '1',
  });
  assert.deepEqual(calls.filter(cmd => !cmd.startsWith('settings ')), [
    'locksettings set-disabled --user 0 true', 'locksettings get-disabled --user 0',
    'input keyevent KEYCODE_WAKEUP', 'wm dismiss-keyguard', 'pm list packages -s --user 0 setupwizard',
    'am force-stop --user 0 com.google.android.setupwizard',
  ]);
  values.set('global/window_animation_scale', '1');
  await prepareGuest(shell);
  assert.equal(values.get('global/window_animation_scale'), '0');
  await assert.rejects(prepareGuest(async args =>
    args[3] === 'get' && args[5] === 'transition_animation_scale' ? '1' : shell(args)), /transition_animation_scale/);
  await assert.rejects(prepareGuest(async args => args[1] === 'get-disabled' ? 'false' : shell(args)), /锁屏/);
});

function inputShell({ initial = keyboard, installed = true, zone = 'Asia/Shanghai' } = {}) {
  let selected = initial;
  const calls = [];
  const shell = async args => {
    calls.push(args.join(' '));
    switch (args.join(' ')) {
      case 'getprop persist.sys.timezone': return zone;
      case 'settings --user 0 get secure default_input_method': return selected;
      case 'ime disable --user 0 ' + helper: selected = keyboard; return '';
      case 'ime enable --user 0 ' + helper: return '';
      case 'ime list --user 0 -s': return installed ? [keyboard, helper].join('\n') : keyboard;
      default: throw Error('意外的设备命令');
    }
  };
  return { shell, calls };
}

test('会话使用简体中文和北京时间，只在设备配置及可用输入法校验完成后就绪', async t => {
  const device = new AndroidDevice(import.meta.dirname);
  let caps;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(new URL(url).pathname, '/session');
    caps = JSON.parse(options.body).capabilities.alwaysMatch;
    return Response.json({ value: { sessionId: 'local' } });
  });
  const input = inputShell();
  await device.startSession(async args => {
    assert.equal(device.session, undefined);
    if (args[0].startsWith('dumpsys notification |')) return '  AppSettings: android (1000)';
    return input.shell(args);
  }, new AbortController().signal);
  assert.equal(device.session, 'local');
  assert.equal(caps['appium:deviceName'], 'vivic-tablet-agent');
  assert.deepEqual([caps['appium:language'], caps['appium:localeScript'], caps['appium:locale'], caps['appium:timeZone']],
    ['zh', 'Hans', 'CN', 'Asia/Shanghai']);
  assert.equal(input.calls.includes('ime enable --user 0 ' + helper), true);
  const failed = new AndroidDevice(import.meta.dirname);
  await assert.rejects(failed.startSession(inputShell({ installed: false }).shell, new AbortController().signal), /输入法/);
  assert.equal(failed.session, undefined);
});

test('恢复中断的 Unicode 输入并保留人工键盘，时区不符或键盘不可用时拒绝就绪', async () => {
  const resumed = inputShell({ initial: helper });
  await verifyInputAndTime(resumed.shell);
  assert.deepEqual(resumed.calls.filter(s => s.startsWith('ime ') && !s.startsWith('ime list')), [
    'ime disable --user 0 ' + helper, 'ime enable --user 0 ' + helper,
  ]);
  await assert.rejects(verifyInputAndTime(inputShell({ zone: 'UTC' }).shell), /北京时间/);
  await assert.rejects(verifyInputAndTime(inputShell({ initial: 'null' }).shell), /输入法/);
});

const channel = (id, name, importance, deleted = false) =>
  `    NotificationChannel{mId='${id}', mName=${name}, mImportance=${importance}, mDeleted=${deleted}}`;
const inventory = importance => [
  `  AppSettings: ${owner} (10012)`,
  channel('ota', '系统更新', importance), channel('authentication', '身份验证', 4),
  channel('system_update', 'System updates', 0), channel('legacy', '系统更新', 3, true),
  '  PackagePreferences: com.google.android.gms (110012)', channel('secondary', '系统更新', 3),
  '  AppSettings: example.app (10450)', channel('third.party', '系统更新', 3),
  '  AppSettings: android (1000)', channel('ALERTS', 'System alerts', 3),
].join('\n');

test('系统更新按已注册的具体通知类别静音，重复初始化保留其他用户、应用和验证码通知', async () => {
  assert.deepEqual(updateChannels(inventory(3)), [
    { pkg: owner, id: 'ota', blocked: false }, { pkg: owner, id: 'system_update', blocked: true },
  ]);
  let clicked = false;
  const operations = [];
  const shell = async args => {
    if (args[0].startsWith('dumpsys notification |')) return inventory(clicked ? 0 : 3);
    operations.push(args);
    return panel;
  };
  const webdriver = async (path, method, body) => {
    assert.equal(method, 'POST');
    if (path === '/elements') {
      assert.equal(body.using, 'xpath');
      assert.match(body.value, /com\.android\.settings/);
      assert.match(body.value, /@checked='true'/);
      return [{ 'element-6066-11e4-a52e-4f735466cecf': 'ota-switch' }];
    }
    assert.equal(path, '/element/ota-switch/click');
    assert.equal(clicked, false);
    clicked = true;
  };
  await quietUpdateChannels(shell, webdriver);
  await quietUpdateChannels(shell, webdriver);
  assert.equal(clicked, true);
  assert.deepEqual(operations, [
    ['am', 'start', '-W', '--user', '0', '-a', 'android.settings.CHANNEL_NOTIFICATION_SETTINGS',
      '-p', 'com.android.settings', '--es', 'android.provider.extra.APP_PACKAGE', owner,
      '--es', 'android.provider.extra.CHANNEL_ID', 'ota'],
    ['input', 'keyevent', 'KEYCODE_BACK'],
  ]);
});

test('系统更新设置页和单个可用开关须同时匹配，拒绝误关整个应用', async () => {
  assert.throws(() => updateChannels('Permission Denial'), /通知类别/);
  let clicked = false;
  const webdriver = async path => {
    if (path !== '/elements') clicked = true;
    return [{}, {}];
  };
  const shell = result => async args => args[0].startsWith('dumpsys notification |') ? inventory(3) : result;
  await assert.rejects(quietUpdateChannels(shell('Status: ok\nActivity: com.android.settings/.Settings'), webdriver), /未打开/);
  await assert.rejects(quietUpdateChannels(shell(panel), webdriver), /通知开关/);
  assert.equal(clicked, false);
});
