import { isHome, systemUi } from './screen.js';
import { outsideRect } from './pixels.js';

const knownTypes = new Map([[1, 'BASE_APPLICATION'], [2, 'APPLICATION'], [1003, 'APPLICATION_ATTACHED_DIALOG'],
  [2000, 'STATUS_BAR'], [2011, 'INPUT_METHOD'], [2012, 'INPUT_METHOD_DIALOG'], [2013, 'WALLPAPER'],
  [2019, 'NAVIGATION_BAR'], [2024, 'NAVIGATION_BAR_PANEL'], [2038, 'APPLICATION_OVERLAY'], [2040, 'NOTIFICATION_SHADE']]);
const systemOwner = owner => owner === 'android' || owner === systemUi || isHome(owner);
const stockIme = owner => ['com.google.android.inputmethod.latin', 'com.android.inputmethod.latin'].includes(owner);

function readWindow(block) {
  const [header, ...lines] = block.split('\n');
  // Never interpret the client-selected title as WindowManager metadata.
  const title = /\bu\d+ ([^}]+)\}/.exec(header)?.[1];
  const body = lines.join('\n');
  const verifiedOwner = /^[ \t]*mOwnerUid=\d+[^\n]*?\bpackage=([\w.]+)/m.exec(body)?.[1];
  const component = /^([\w.]+)\/[\w.$]+$/.exec(title)?.[1];
  const attrs = /^[ \t]*mAttrs=\{([^\n]*)/m.exec(body)?.[1] ?? '';
  const ty = /\bty=(\w+)/.exec(attrs)?.[1];
  const type = knownTypes.get(Number(ty)) ?? ty?.replace(/^TYPE_/, '');
  const flagText = /\bfl=([^}]*)/.exec(attrs)?.[1] ?? /^[ \t]*fl=([^\n}]*)/m.exec(body)?.[1] ?? '';
  const flags = new Set(flagText.replaceAll('FLAG_', '').split(/[\s|]+/));
  const bits = Number(/^0x[0-9a-f]+\b/i.exec(flagText)?.[0]);
  for (const [bit, flag] of [[2, 'DIM_BEHIND'], [8, 'NOT_FOCUSABLE'], [16, 'NOT_TOUCHABLE'], [8192, 'SECURE']])
    if (bits & bit) flags.add(flag);
  // 'visible' already restricts the dump. Some persistent windows still have a
  // WindowState while their surface is hidden. Check state before its name or flags.
  const frame = /^[ \t]*(?:Frames:[^\n]*?\bframe|mFrame)=\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/m.exec(body);
  const hidden = frame && (+frame[3] <= +frame[1] || +frame[4] <= +frame[2]) || lines.some(line => {
    const state = line.trimStart();
    if (!/^(?:m(?:ViewVisibility|HasSurface|LastHidden|Obscured|ShownAlpha|Alpha|RelayoutCalled)=|is(?:OnScreen|Visible)=|Surface:)/.test(state)) return false;
    return /\b(?:mViewVisibility=(?:0x0*[48]|GONE|INVISIBLE)|(?:mHasSurface|isOnScreen|isVisible|shown)=false|(?:mLastHidden|mObscured)=true)\b/.test(state) ||
      /\b(?:mShownAlpha|mAlpha)=0(?:\.0+)?(?=\s|$)/.test(state);
  });
  const activity = type === 'BASE_APPLICATION' || component && (!type || type === 'APPLICATION') && !flags.has('DIM_BEHIND');
  const noInput = /^[ \t]*mInputChannel=null\b/m.test(body) ||
    /^[ \t]*(?:mAttrs=\{[^\n]*\b)?(?:if|inputFeatures)=[^\n}]*\b(?:INPUT_FEATURE_)?NO_INPUT_CHANNEL\b/m.test(body);
  return { title, type, flags, token: header.split(/\s/, 1)[0], owner: verifiedOwner ?? component,
    verifiedOwner, activity, noInput, hidden, frame: frame?.slice(1).map(Number),
    display: /^[ \t]*mDisplayId=(\d+)\b/m.exec(body)?.[1] };
}

function decoration(w) {
  if (w.type === 'WALLPAPER') return true;
  if (!systemOwner(w.verifiedOwner)) return false;
  if (w.flags.has('SECURE') && ['STATUS_BAR', 'NAVIGATION_BAR'].includes(w.type)) return false;
  if (['NOTIFICATION_SHADE', 'INPUT_METHOD', 'INPUT_METHOD_DIALOG'].includes(w.type)) return false;
  if (w.title === 'Taskbar Overlay' || /^(?:HeadsUp|NotificationShade|NotificationPanel|StatusBarExpanded|Keyguard|Bouncer)/i.test(w.title)) return false;
  if (['TASKBAR', 'NAVIGATION_BAR', 'STATUS_BAR'].includes(w.type)) return true;
  return /^(?:Taskbar|ScreenDecorOverlay\w*|EdgeBackGestureHandler\d*|GestureNav\w*|NavigationBar\d*|StatusBar|ShellDropTarget)$/.test(w.title) ||
    w.title === 'com.android.systemui.wallpapers.ImageWallpaper';
}

function privateWindow(w) {
  const { owner, type, title } = w;
  if (type === 'NOTIFICATION_SHADE' || (!owner || owner === systemUi || owner === 'android') &&
      /^(?:NotificationShade|NotificationPanel|HeadsUp\w*|StatusBarExpanded)$/i.test(title)) return 'notification_window';
  if (type === 'INPUT_METHOD_DIALOG' || type === 'INPUT_METHOD' && !stockIme(owner) ||
      w.flags.has('SECURE') || owner === systemUi && /keyguard|bouncer/i.test(title)) return 'protected_window';
}

// The node returns rootInActiveWindow. WindowManager knows which activity owns
// input focus even when that accessibility root is still the taskbar.
function focusInfo(dump) {
  return {
    app: /^[ \t]*mFocusedApp=ActivityRecord\{[^}\n]*?\bu0\s+([\w.]+)\//m.exec(dump)?.[1],
    token: /^[ \t]*mCurrentFocus=Window\{(\w+)\b/m.exec(dump)?.[1],
  };
}

function uncoveredTree(frame, coverage, bars) {
  if (!coverage) return false;
  const appArea = bars.reduce((parts, bar) => parts.flatMap(rect => outsideRect(rect, bar.bounds)), [frame ?? coverage.root]);
  if (appArea.some(rect => outsideRect(rect, coverage.root).length)) return true;
  if (!coverage.content) return false;
  // An unmarked sheet can sit inside several window-sized layout wrappers.
  // Only bounded content below them can account for the exposed app pixels.
  let remaining = appArea;
  for (const bounds of coverage.content) {
    if (appArea.every(rect => !outsideRect(rect, bounds).length)) continue;
    remaining = remaining.flatMap(rect => outsideRect(rect, bounds));
    if (!remaining.length) return false;
  }
  return true;
}

export async function windowContext(dump, observed, observedTutorial, shell, coverage) {
  const layers = dump.split(/^[ \t]*Window #\d+ Window\{/m).slice(1).map(readWindow).filter(w => !w.hidden);
  // screencap reads the default display. Only WMS ownership, type and the
  // visible window's actual frame authorize ignoring these pixels.
  const systemBars = layers.filter(w => w.display === '0' && w.verifiedOwner === systemUi && !w.flags.has('SECURE') &&
    w.frame?.every(Number.isSafeInteger) && ((w.type === 'STATUS_BAR' && /^StatusBar\d*$/.test(w.title)) ||
      (w.type === 'NAVIGATION_BAR' && /^NavigationBar\d*$/.test(w.title)))).map(w => ({ type: w.type, bounds: w.frame }))
    .sort((a, b) => a.type.localeCompare(b.type) || a.bounds[1] - b.bounds[1] || a.bounds[0] - b.bounds[0] ||
      a.bounds[3] - b.bounds[3] || a.bounds[2] - b.bounds[2]);
  const bars = systemBars.length ? { systemBars } : {};
  const live = layers.filter(w => !decoration(w));
  const keyboard = live.find(w => w.type === 'INPUT_METHOD' && stockIme(w.verifiedOwner));
  if (keyboard?.flags.has('SECURE')) return { privateSource: 'protected_window' };
  const windows = live.filter(w => w !== keyboard);
  if (!windows.length) return { privateSource: 'unknown_visible_windows' };
  // On the common single-activity path the anchor is unambiguous. Resolve focus
  // independently for split activities, dialogs and windows from other owners.
  const activity = windows.find(w => w.activity);
  const focus = !activity || windows.some(w => w.owner && w.owner !== observed) ?
    focusInfo(await shell(['dumpsys', 'window', 'displays'])) : {};
  const app = focus.app ?? activity?.owner ?? observed;
  const anchor = windows.findIndex(w => w.owner === app);
  const above = anchor < 0 ? windows : windows.slice(0, anchor);
  const exposed = anchor < 0 ? windows : windows.slice(0, anchor + 1);
  for (const w of exposed) {
    const rule = privateWindow(w);
    if (rule) return { privateSource: rule };
  }
  if (exposed.some(w => !w.owner)) return { privateSource: 'unknown_visible_windows' };

  const top = windows[0];
  // A sheet can also be the accessible root inside a single activity window.
  // Only the verified system bars may extend beyond that root.
  const wallpapers = layers.filter(w => w.type === 'WALLPAPER');
  const uncovered = uncoveredTree(top.frame, coverage, systemBars) || !!coverage?.desktop &&
    !(wallpapers.length && wallpapers.every(w => w.verifiedOwner === systemUi && w.title === 'com.android.systemui.wallpapers.ImageWallpaper'));
  let tutorial = false;
  if (isHome(top.verifiedOwner) && top.title === 'Taskbar Overlay')
    tutorial = observed === top.owner && observedTutorial ||
      await shell(['settings', '--user', '0', 'get', 'secure', 'launcher_taskbar_education_showing']) === '1';
  else if (top.verifiedOwner === systemUi)
    tutorial = observed === systemUi && observedTutorial || top.title === 'ImmersiveModeConfirmation';
  if (top.verifiedOwner === systemUi && !tutorial && /^(?:Bubbles|BubbleBar|BubbleExpandedView)$/.test(top.title))
    return { privateSource: 'notification_window' };

  // NOT_FOCUSABLE alone still allows taps. A non-touchable window can receive
  // keys if it actually has focus. Do not treat solely visual occlusion as takeover.
  const foreign = above.filter(w => w.owner !== app && (anchor >= 0 ||
    focus.app && ['APPLICATION_OVERLAY', 'ACCESSIBILITY_OVERLAY', 'SYSTEM_ALERT', 'PHONE', 'PRIORITY_PHONE'].includes(w.type)));
  const interactive = foreign.filter(w => !w.noInput && (!w.flags.has('NOT_TOUCHABLE') ||
    !w.flags.has('NOT_FOCUSABLE') && w.token === focus.token));
  const candidates = interactive.filter(w => !systemOwner(w.verifiedOwner));
  if (candidates.length) {
    if (candidates.some(w => !w.verifiedOwner)) return { privateSource: 'unknown_visible_windows' };
    const packages = (await shell(['pm', 'list', 'packages', '-3', '--user', '0'])).split('\n').map(p => p.trim()).filter(Boolean);
    if (!packages.every(p => /^package:[\w.]+$/.test(p))) return { privateSource: 'unknown_visible_windows' };
    const overlay = candidates.find(w => packages.includes('package:' + w.verifiedOwner));
    if (overlay) return { privateSource: 'other_visible_window', sourceApp: overlay.verifiedOwner };
  }
  if (tutorial) {
    if (keyboard) return { privateSource: 'protected_window' };
    if (observed !== top.owner && observed !== app) return { retryForeground: app };
    return { ...bars, tutorial: top.token, tutorialOwner: top.owner, semanticOnly: windows.length > 1 || anchor < 0 || !!uncovered, dialogWindow: false };
  }
  if (anchor < 0) return app === observed ? { privateSource: 'unknown_visible_windows' } : { retryForeground: app };
  // For an actual system dialog the node can legitimately observe its own tree.
  // A persistent system decoration never supplies references for the app beneath it.
  const active = interactive[0] ?? windows[anchor];
  if (active.owner !== observed) return { retryForeground: active.owner };
  const dialogWindow = active.type === 'APPLICATION_ATTACHED_DIALOG' || active.flags.has('DIM_BEHIND');
  if (keyboard) return { ...bars, dialogWindow, keyboardVisible: true, semanticOnly: true };
  // Match Settings roots to verified WMS activities before probing either pane.
  if (observed === 'com.android.settings' && windows.length <= 2 &&
      windows.every(w => w.verifiedOwner === observed && w.activity && w.display === '0' &&
        !privateWindow(w) && !w.flags.has('DIM_BEHIND') && w.frame?.every(Number.isSafeInteger))) {
    const [left, right] = [...windows].sort((a, b) => a.frame[0] - b.frame[0]);
    if (!right) return { ...bars, dialogWindow, ...(uncovered && { semanticOnly: true }), settingsPanes: [{ bounds: left.frame, token: left.token }] };
    if (left.frame[0] < left.frame[2] && left.frame[2] <= right.frame[0] && right.frame[0] < right.frame[2] &&
        left.frame[1] === right.frame[1] && left.frame[3] === right.frame[3] && left.frame[1] < left.frame[3])
      return { ...bars, dialogWindow, semanticOnly: true,
        settingsPanes: [left, right].map(w => ({ bounds: w.frame, token: w.token })) };
  }
  // rootInActiveWindow describes only one window, even when a translucent
  // dialog and the visible activity beneath it have the same package.
  return windows.length > 1 || dialogWindow || !active.activity || uncovered ?
    { ...bars, dialogWindow, semanticOnly: true } : { ...bars, dialogWindow };
}
