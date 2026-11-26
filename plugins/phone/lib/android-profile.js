import { PhoneError } from './errors.js';
import { setTimeout as pause } from 'node:timers/promises';
export const timeZone = 'Asia/Shanghai';
export const hasSimplifiedChineseLocale = config => /\b(?:zh(?:-rCN|-CN|-Hans-CN|_CN)|b\+zh\+(?:Hans\+)?CN)\b/i.test(config);
export const disabledControl = Object.freeze({
  system: '安卓系统无障碍未开启',
  service: 'Vivic 无障碍服务未启用',
  app: 'Vivic 应用内的 Control other apps 未开启',
});
const settings = [
  ['global', 'window_animation_scale', '0'],
  ['global', 'transition_animation_scale', '0'],
  ['global', 'animator_duration_scale', '0'],
  ['global', 'auto_time_zone', '0'],
  ['global', 'heads_up_notifications_enabled', '0'],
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
      throw new PhoneError('专用虚拟平板系统设置未生效：' + key);
  }

  // Android 15 ImmersiveModeConfirmation.loadSetting reads this exact string.
  // This optional hint must not make a restricted image fail to boot.
  const immersive = ['secure', 'immersive_mode_confirmations'];
  try {
    if (await shell(['settings', '--user', '0', 'get', ...immersive]) !== 'confirmed') {
      await shell(['settings', '--user', '0', 'put', ...immersive, 'confirmed']);
      if (await shell(['settings', '--user', '0', 'get', ...immersive]) !== 'confirmed')
        throw new PhoneError('设置未生效');
    }
  } catch { console.warn('[vivic-phone] 此镜像未能预先关闭沉浸模式教学，继续启动'); }

  // Existing PINs are never cleared. A protected guest cannot silently become ready.
  await shell(['locksettings', 'set-disabled', '--user', '0', 'true']);
  if (await shell(['locksettings', 'get-disabled', '--user', '0']) !== 'true') throw new PhoneError('虚拟平板锁屏仍启用');
  await shell(['input', 'keyevent', 'KEYCODE_WAKEUP']);
  await shell(['wm', 'dismiss-keyguard']);

  // Mark setup complete first. Exit a wizard that was already launched during first boot.
  const setupPackages = (await shell(['pm', 'list', 'packages', '-s', '--user', '0', 'setupwizard'])).split('\n');
  for (const pkg of ['com.google.android.setupwizard', 'com.android.setupwizard']) {
    if (setupPackages.includes('package:' + pkg)) await shell(['am', 'force-stop', '--user', '0', pkg]);
  }
  await shell(['cmd', 'notification', 'set_dnd', 'none']);
  for (let attempt = 0; await shell(['settings', 'get', 'global', 'zen_mode']) !== '2'; attempt++) {
    if (attempt === 19) throw new PhoneError('勿扰模式未生效');
    await pause(100);
  }
  if (await shell(['getprop', 'persist.sys.timezone']) !== timeZone) throw new PhoneError('北京时间未生效');
  if (!hasSimplifiedChineseLocale(await shell(['am', 'get-config']))) {
    await shell(['settings', '--user', '0', 'put', 'system', 'system_locales', 'zh-CN']).catch(() => {});
  }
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
  if (!recognizedRegistry) throw new PhoneError('无法读取系统通知类别');
  return channels;
}

// API 35 exposes per-channel importance through Settings. Limit initialization to the
// confirmed system-owned channel panel and its main switch, using native mobile.ui refs.
export async function quietUpdateChannels(shell, invoke) {
  const inventory = async () => updateChannels(await shell([channelInventory]));
  for (const { pkg, id, blocked } of await inventory()) {
    if (blocked) continue;
    const opened = await shell(['am','start','-W','--user','0','-a','android.settings.CHANNEL_NOTIFICATION_SETTINGS',
      '-p','com.android.settings','--es','android.provider.extra.APP_PACKAGE',pkg,'--es','android.provider.extra.CHANNEL_ID',id]);
    if (!/Status: ok\b/.test(opened) || !/Activity: com\.android\.settings\/\S*ChannelNotificationSettingsActivity\b/.test(opened))
      throw new PhoneError('系统更新通知设置未打开');
    try {
      const snap = await invoke('mobile.ui.observe', {});
      if (snap?.package !== 'com.android.settings' || !snap.snapshotId || !Array.isArray(snap.nodes))
        throw new PhoneError('系统设置界面已改变');
      const targets = snap.nodes.filter(n => /^com\.android\.settings:id\/(?:main_switch_bar|settingslib_main_switch_bar|switch_bar)$/.test(n.viewId) &&
        n.flags?.enabled && n.actions?.includes('activate'));
      if (targets.length !== 1) continue; // Fixed-importance channels still respect device-wide DND.
      if (!(await inventory()).some(c => c.pkg === pkg && c.id === id && !c.blocked)) continue;
      const outcome = await invoke('mobile.ui.act', { snapshotId: snap.snapshotId, action: { type: 'activate', ref: targets[0].ref } });
      if (!['completed','accepted_but_unverified'].includes(outcome?.code)) throw new PhoneError('系统更新通知开关已失效');
      for (let i = 0; !(await inventory()).some(c => c.pkg === pkg && c.id === id && c.blocked); i++) {
        if (i === 9) throw new PhoneError('系统更新通知开关未生效');
        await pause(150);
      }
    } finally {
      await shell(['input','keyevent','KEYCODE_BACK']);
    }
  }
}
