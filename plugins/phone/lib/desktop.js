import { setTimeout as pause } from 'node:timers/promises';
import { PhoneError } from './errors.js';
import { isHome } from './screen.js';
export { isHome };

export const packageName = /^(?:android|[A-Za-z]\w*(?:\.[A-Za-z]\w*)+)$/;
const userComponent = /\bu0\s+([\w.]+)\//;
function foreground(dump) {
  // Prefer the top-resumed activity to older per-stack resumed records.
  const records = dump.split('\n');
  for (const marker of [/^\s*topResumedActivity\s*[:=]/m, /^\s*m?ResumedActivity\s*[:=]/m, /^\s*mCurrentFocus\s*[:=]/m]) {
    const lines = records.filter(line => marker.test(line));
    if (!lines.length) continue;
    const packages = new Set(lines.map(line => userComponent.exec(line)?.[1]));
    if (packages.size === 1) {
      const [app] = packages;
      if (app && packageName.test(app)) return app;
    }
    break;
  }
  return null;
}

function failure(code, message) {
  return Object.assign(new PhoneError(message), { code });
}

export async function resetDesktop(shell, guard, observe, _nodeApp, signal) {
  const current = () => { guard(); signal?.throwIfAborted(); };
  for (let attempt = 1; attempt <= 2; attempt++) {
    const info = { attempt, stage: 'home', foregroundPackage: null, nodePackage: null };
    const run = async (stage, args) => {
      current();
      info.stage = stage;
      const value = await shell(args);
      current();
      if (/^(?:Error:|Exception occurred|Status:\s*(?!ok\b)\S)/im.test(value))
        throw failure('ANDROID_COMMAND_FAILED', '安卓命令未成功');
      return value;
    };
    try {
      await run('home', ['input', 'keyevent', 'KEYCODE_HOME']);
      info.foregroundPackage = foreground(await run('read_foreground', ['dumpsys', 'activity', 'activities']));
      if (!info.foregroundPackage)
        info.foregroundPackage = foreground(await run('read_window_focus', ['dumpsys', 'window', 'displays']));
      if (!isHome(info.foregroundPackage)) {
        info.stage = 'verify_foreground';
        throw failure(info.foregroundPackage ? 'FOREGROUND_NOT_HOME' : 'FOREGROUND_UNKNOWN', '安卓前台未能核验为桌面');
      }
      info.stage = 'node_observe';
      current();
      const snapshot = await observe();
      current();
      if (typeof snapshot?.package === 'string' && packageName.test(snapshot.package)) info.nodePackage = snapshot.package;
      if (info.nodePackage !== info.foregroundPackage)
        throw failure('NODE_HOME_MISMATCH', '专用节点未观察到安卓前台的同一桌面');
      return;
    } catch (error) {
      current(); // Cancellation/revocation is terminal even if a concurrent adb/observe also failed.
      const code = Number.isInteger(error?.code) || (typeof error?.code === 'string' && /^[A-Za-z][\w.-]{0,63}$/.test(error.code))
        ? error.code : info.stage === 'node_observe' ? 'NODE_OBSERVE_FAILED' : 'ADB_FAILED';
      console.warn('[vivic-phone] ' + JSON.stringify({ event: 'desktop_check_failed', ...info, code }));
      if (attempt === 2) {
        const reason = error instanceof PhoneError ? error.message : '桌面核验失败';
        throw new PhoneError(reason + '（' + info.stage + '，错误码 ' + code + '，前台 ' + (info.foregroundPackage ?? '未知') +
          '，节点观察 ' + (info.nodePackage ?? '未知') + '）');
      }
      await pause(400, undefined, { signal });
    }
  }
}
