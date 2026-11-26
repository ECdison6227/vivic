import { setTimeout as pause } from 'node:timers/promises';
import { PhoneError } from './errors.js';
import { isHome } from './screen.js';
export { isHome };

const packageName = /^(?:android|[A-Za-z]\w*(?:\.[A-Za-z]\w*)+)$/;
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

function residentTask(header, block, nodeApp) {
  if (/\s#\d+\s+type=(?:home|recents)(?=[\s}])/.test(header)) return true;
  // A= is an app-selected affinity. Require component identities from the full task dump.
  const root = /^\s*(?:realActivity|mActivityComponent)=(?:ComponentInfo\{)?([\w.]+)\//m.exec(block)?.[1];
  if (!root || !(isHome(root) || root === nodeApp)) return false;
  const stack = /^\s*(?:Activities|mActivities)=\[([^\]\n]*)\]/m.exec(block)?.[1];
  const size = /\bsz=(\d+)\b/.exec(header)?.[1];
  if (stack === undefined) return size === '0'; // A live stack without its members is unverifiable.
  const members = stack.split(',').filter(item => item.trim());
  return (size === undefined || Number(size) === members.length) &&
    members.every(item => item.trimStart().startsWith('ActivityRecord{') && userComponent.exec(item)?.[1] === root);
}

function recentTasks(dump, nodeApp) {
  // RecentTaskInfo is a second projection of the same tasks. Do not borrow its
  // component fields as proof of ownership for the last task in the full list.
  const [list] = dump.split(/^\s*Visible recent tasks\b/im, 1);
  const blocks = list.split(/^[ \t]*\*?[ \t]*Recent[ \t]+#/im).slice(1);
  if (!/^ACTIVITY MANAGER RECENT TASKS\b/im.test(list) || /(?:DUMP TIMEOUT|Permission Denial|Exception occurred)/i.test(dump))
    throw failure('RECENTS_UNREADABLE', '无法读取安卓最近任务清单');
  // Android returns immediately after the recents metadata when mTasks is empty.
  if (!blocks.length && (!/^\s*(?:mRecentsComponent=.+|\(nothing\))\s*$/m.test(list) ||
      /^\s*(?:Recent tasks:|\* RecentTaskInfo #)/im.test(dump)))
    throw failure('RECENTS_UNREADABLE', '无法核验安卓最近任务清单为空');
  const tasks = [];
  for (const block of blocks) {
    const header = block.split('\n', 1)[0];
    const id = /^\d+:\s*Task\{[^}]*?#(\d+)\b/.exec(header)?.[1];
    if (!id) throw failure('RECENT_ID_UNKNOWN', '无法识别最近任务编号');
    if (!residentTask(header, block, nodeApp)) tasks.push(id);
  }
  return tasks;
}

export async function resetDesktop(shell, guard, observe, nodeApp, signal) {
  const current = () => { guard(); signal?.throwIfAborted(); };
  for (let attempt = 1; attempt <= 2; attempt++) {
    const info = { attempt, stage: 'home', foregroundPackage: null, remainingTasks: null, nodePackage: null };
    const run = async (stage, args) => {
      current();
      info.stage = stage;
      const value = await shell(args);
      current();
      if (/^(?:Error:|Exception occurred|Status:\s*(?!ok\b)\S)/im.test(value))
        throw failure('ANDROID_COMMAND_FAILED', '安卓命令未成功');
      return value;
    };
    const recent = async stage => recentTasks(await run(stage, ['dumpsys', 'activity', '-a', 'recents']), nodeApp);
    try {
      await run('home', ['input', 'keyevent', 'KEYCODE_HOME']);
      for (const id of await recent('list_recents')) await run('remove_task', ['am', 'stack', 'remove', id]);
      await run('wait_home', ['am', 'start', '-W', '-a', 'android.intent.action.MAIN', '-c', 'android.intent.category.HOME']);
      info.foregroundPackage = foreground(await run('read_foreground', ['dumpsys', 'activity', 'activities']));
      if (!info.foregroundPackage)
        info.foregroundPackage = foreground(await run('read_window_focus', ['dumpsys', 'window', 'displays']));
      info.remainingTasks = (await recent('verify_recents')).length;
      if (!isHome(info.foregroundPackage)) {
        info.stage = 'verify_foreground';
        throw failure(info.foregroundPackage ? 'FOREGROUND_NOT_HOME' : 'FOREGROUND_UNKNOWN', '安卓前台未能核验为桌面');
      }
      if (info.remainingTasks) throw failure('RECENTS_REMAIN', '仍有其他应用的最近任务');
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
          '，剩余任务 ' + (info.remainingTasks ?? '未知') + '，节点观察 ' + (info.nodePackage ?? '未知') + '）');
      }
      await pause(400, undefined, { signal });
    }
  }
}
