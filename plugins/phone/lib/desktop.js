import { PhoneError } from './control.js';
const homes = new Set(['com.android.launcher3', 'com.google.android.apps.nexuslauncher']);
export const isHome = name => homes.has(name);
const agent = 'top.edsionc.vivic.debug';
const pkg = '[a-zA-Z][a-zA-Z0-9_.]*';
const resumed = new RegExp('(?:topResumedActivity|mResumedActivity|mCurrentFocus)[^\\n]*?\\bu0 (' + pkg + ')/');
export async function resetDesktop(shell, guard) {
  const run = async args => { guard(); const value = await shell(args); guard(); return value; };
  const top = async () => resumed.exec(await run(['dumpsys', 'activity', 'activities']))?.[1];
  const previous = await top();
  await run(['input', 'keyevent', 'KEYCODE_HOME']);
  const recent = async () => {
    const dump = await run(['dumpsys', 'activity', 'recents']);
    if (!/ACTIVITY MANAGER RECENT TASKS/i.test(dump)) throw new PhoneError('无法核验最近任务');
    const tasks = [];
    for (const row of dump.split('\n').filter(s => /^\s*\* Recent #\d+:/.test(s))) {
      if (/\btype=(?:home|recents)\b/.test(row)) continue;
      const id = /Task\{[^}]*?#(\d+)\b/.exec(row)?.[1];
      if (!id) throw new PhoneError('无法识别最近任务');
      const owner = /\bA=(?:\d+:)?([a-zA-Z]\w*(?:\.\w+)+)(?=[ }\s])/.exec(row)?.[1];
      tasks.push({ id, owner });
    }
    return tasks;
  };
  const tasks = await recent();
  // Reconnecting the Vivic node on cold boot may already have covered the old foreground app.
  for (const name of new Set([previous, ...tasks.map(t => t.owner)])) {
    if (name && !homes.has(name) && name !== agent && name !== 'com.android.systemui')
      await run(['am', 'force-stop', '--user', '0', name]);
  }
  for (const { id } of await recent()) await run(['am', 'stack', 'remove', id]);
  // Never expose an old screen if the platform rejected removal or HOME did not settle.
  await run(['am', 'start', '-W', '-a', 'android.intent.action.MAIN', '-c', 'android.intent.category.HOME']);
  if (!homes.has(await top()) || (await recent()).length) throw new PhoneError('未能核验空白桌面和最近任务，虚拟平板保持关闭');
}
