import { setTimeout as pause } from 'node:timers/promises';

// All commands run against the already verified, dedicated API 35 guest, user 0.
export const automationLocale = {
  'appium:language': 'zh', 'appium:locale': 'CN', 'appium:localeScript': 'Hans',
};
export const timeZone = 'Asia/Shanghai';
const unicodeIme = 'io.appium.settings/.UnicodeIME';
const settings = [
  ['global', 'window_animation_scale', '0'],
  ['global', 'transition_animation_scale', '0'],
  ['global', 'animator_duration_scale', '0'],
  ['global', 'auto_time_zone', '0'],
  ['global', 'stay_on_while_plugged_in', '15'],
  ['system', 'screen_off_timeout', '2147483647'],
  ['global', 'device_provisioned', '1'],
  ['secure', 'user_setup_complete', '1'],
  ['secure', 'skip_first_use_hints', '1'],
];

export async function prepareGuest(shell) {
  for (const [namespace, key, value] of settings) {
    const args = ['settings', '--user', '0'];
    await shell([...args, 'put', namespace, key, value]);
    const actual = await shell([...args, 'get', namespace, key]);
    if (!actual || !Number.isFinite(Number(actual)) || Number(actual) !== Number(value))
      throw Error('专用虚拟平板系统设置未生效：' + key);
  }

  // Existing PINs are never cleared. A protected guest cannot silently become ready.
  await shell(['locksettings', 'set-disabled', '--user', '0', 'true']);
  if (await shell(['locksettings', 'get-disabled', '--user', '0']) !== 'true') throw Error('虚拟平板锁屏仍启用');
  await shell(['input', 'keyevent', 'KEYCODE_WAKEUP']);
  await shell(['wm', 'dismiss-keyguard']);

  // Mark setup complete first. Exit a wizard that was already launched during first boot.
  const setupPackages = (await shell(['pm', 'list', 'packages', '-s', '--user', '0', 'setupwizard'])).split('\n');
  for (const pkg of ['com.google.android.setupwizard', 'com.android.setupwizard']) {
    if (setupPackages.includes('package:' + pkg)) await shell(['am', 'force-stop', '--user', '0', pkg]);
  }
}

export async function verifyInputAndTime(shell) {
  if (await shell(['getprop', 'persist.sys.timezone']) !== timeZone) throw Error('虚拟平板尚未切换到北京时间');
  // Starting UiAutomator2 installs its bundled Settings APK. Enable its real IME without
  // selecting it permanently: mobile: type temporarily selects it, then restores the user's IME.
  const defaultIme = () => shell(['settings', '--user', '0', 'get', 'secure', 'default_input_method']);
  if (await defaultIme() === unicodeIme) await shell(['ime', 'disable', '--user', '0', unicodeIme]);
  await shell(['ime', 'enable', '--user', '0', unicodeIme]);
  const enabled = (await shell(['ime', 'list', '--user', '0', '-s'])).split('\n');
  const keyboard = await defaultIme();
  if (!enabled.includes(unicodeIme) || keyboard === unicodeIme || !enabled.includes(keyboard))
    throw Error('虚拟平板输入法未就绪');
}

const notificationOwners = new Set(['android', 'com.android.settings', 'com.android.systemui',
  'com.google.android.gms', 'com.android.vending', 'com.google.android.configupdater']);
const updateLabel = /^(?:(?:android|google play)\s*)?(?:system updates?|系统更新)(?:通知|提醒| notifications?)?$/i;
const updateId = /^(?:(?:com\.google\.android\.gms\.)?system[._-]?updates?|com\.google\.android\.gms\.update)$/i;
// The guest filters the dump to package headings and channel metadata. No notification records,
// extras, titles or bodies cross adb. Never request --noredact.
const channelInventory = "dumpsys notification | sed -n -E '/^[[:space:]]*(AppSettings|PackagePreferences): /p; /^[[:space:]]*NotificationChannel\\{/p'";

export function updateChannels(inventory) {
  const channels = [];
  let pkg;
  let recognizedRegistry = false;
  for (const line of inventory.split('\n')) {
    const owner = /^\s*(?:AppSettings|PackagePreferences): (\S+) \((\d+)\)/.exec(line);
    if (/^\s*(?:AppSettings|PackagePreferences):/.test(line)) {
      pkg = owner && Number(owner[2]) < 100000 && notificationOwners.has(owner[1]) ? owner[1] : undefined;
      if (pkg) recognizedRegistry = true;
      continue;
    }
    if (!pkg || !/^\s*NotificationChannel\{/.test(line) || /\bmDeleted=true\b/.test(line)) continue;
    const id = /\bmId='([A-Za-z0-9._:-]+)'/.exec(line)?.[1];
    const name = /\bmName=([^,}]*)/.exec(line)?.[1]?.trim().replace(/^'(.*)'$/, '$1');
    const importance = /\bmImportance=(-?\d+)/.exec(line);
    if (id && importance && (updateLabel.test(name) || updateId.test(id))) {
      channels.push({ pkg, id, blocked: Number(importance[1]) === 0 });
    }
  }
  if (!recognizedRegistry) throw Error('无法读取系统通知类别');
  return channels;
}

// Android's per-channel settings persist across reboots. The shell has no public per-channel
// importance setter on API 35. Open the system-owned channel panel only for an enabled OTA
// category and click its main switch, never a package-wide or neighbouring preference.
export async function quietUpdateChannels(shell, webdriver) {
  const inventory = async () => updateChannels(await shell([channelInventory]));
  const switchBar = "//*[@package='com.android.settings' and (@resource-id='com.android.settings:id/main_switch_bar' or @resource-id='com.android.settings:id/settingslib_main_switch_bar' or @resource-id='com.android.settings:id/switch_bar')]/descendant-or-self::*[@checkable='true' and @checked='true' and @enabled='true']";
  for (const { pkg, id, blocked } of await inventory()) {
    if (blocked) continue;
    const opened = await shell(['am', 'start', '-W', '--user', '0', '-a', 'android.settings.CHANNEL_NOTIFICATION_SETTINGS',
      '-p', 'com.android.settings', '--es', 'android.provider.extra.APP_PACKAGE', pkg, '--es', 'android.provider.extra.CHANNEL_ID', id]);
    if (!/Status: ok\b/.test(opened) || !/Activity: com\.android\.settings\/\S*ChannelNotificationSettingsActivity\b/.test(opened) || /Error:/.test(opened))
      throw Error('系统更新通知设置未打开');
    try {
      const elements = await webdriver('/elements', 'POST', { using: 'xpath', value: switchBar });
      const elementId = elements?.length === 1 && elements[0]['element-6066-11e4-a52e-4f735466cecf'];
      if (!elementId) throw Error('无法定位系统更新通知开关');
      await webdriver('/element/' + encodeURIComponent(elementId) + '/click', 'POST', {});
      // The Settings process and NotificationManager do not commit the change atomically.
      // Poll the readback, never click a switch a second time on an uncertain outcome.
      for (let attempt = 0; ; attempt++) {
        if ((await inventory()).some(ch => ch.pkg === pkg && ch.id === id && ch.blocked)) break;
        if (attempt === 4) throw Error('系统更新通知未关闭');
        await pause(150);
      }
    } finally {
      await shell(['input', 'keyevent', 'KEYCODE_BACK']);
    }
  }
}
