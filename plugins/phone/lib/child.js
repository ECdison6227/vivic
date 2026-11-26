// Each native process group has an IPC parent. A Gateway crash closes that pipe.
import { spawn } from 'node:child_process';

const [file, ...args] = process.argv.slice(2);
const child = spawn(file, args, { detached: true, stdio: 'ignore' });
let deadline;
function signalGroup(signal) {
  if (!child.pid) return;
  try { process.kill(-child.pid, signal); }
  catch (e) { if (e.code !== 'ESRCH') throw e; }
}
function stop() {
  if (deadline) return;
  signalGroup('SIGTERM');
  deadline = setTimeout(() => signalGroup('SIGKILL'), 3000);
}
process.on('disconnect', stop);
process.on('SIGTERM', stop);
child.on('error', () => process.exit(1));
child.on('exit', code => {
  clearTimeout(deadline);
  signalGroup('SIGKILL'); // Reap any helpers left behind by the group leader.
  process.exit(code ?? 1);
});
if (!process.connected) stop();
