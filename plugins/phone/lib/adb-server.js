// adb clients can start a detached fork-server if the foreground daemon exits.
// Retire the private listener through adb itself, never by signaling a PID.
import { execFile } from 'node:child_process';
import { lstat, readdir, realpath, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { basename, join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const prefix = '.vivic-phone-adb-';
const currentLease = prefix + process.pid;
export const markAdbOwner = dir => writeFile(join(dir, currentLease), '', { flag: 'wx', mode: 0o600 });

function ownerAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== 'ESRCH'; }
}

const quotePattern = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
async function orphanedServer(adb, path, run) {
  // For live listeners, including older directories without a lease, require our UID,
  // init as parent, and adb's exact server argv with the absolute private listener.
  const argv = '^(' + quotePattern(adb) + '|adb) -L ' + quotePattern('localfilesystem:' + path) +
    ' (nodaemon server|fork-server server( --reply-fd [0-9]+)?)$';
  try {
    await run('/usr/bin/pgrep', ['-u', String(process.getuid()), '-P', '1', '-f', argv], { timeout: 2000 });
    return true;
  } catch { return false; }
}

function listening(path) {
  return new Promise((resolve, reject) => {
    const socket = connect({ path });
    socket.setTimeout(1000, () => socket.destroy(Error('adb 套接字未响应')));
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', e => ['ENOENT','ECONNREFUSED'].includes(e.code) ? resolve(false) : reject(e));
  });
}

async function stopListener(adb, path, env, run) {
  const address = 'localfilesystem:' + path;
  await run(adb, ['-L', address, 'kill-server'], { env: { ...env, ADB_SERVER_SOCKET: address }, timeout: 3000 });
}

// Shutdown supplies its own directory. Startup scans only the reserved layout
// under the exclusively held plugin state directory. Unexpected entries survive.
export async function reapAdbServers(root, adb, env, closingDir, {
  stat = lstat, isListening = listening, run = exec,
} = {}) {
  const uid = process.getuid();
  let names;
  try {
    const base = await stat(root);
    if (!base.isDirectory() || base.uid !== uid || (base.mode & 0o077)) return;
    root = await realpath(root);
    if (closingDir && closingDir !== join(root, basename(closingDir))) return;
    names = closingDir ? [basename(closingDir)] : await readdir(root);
  } catch (e) {
    if (e.code !== 'ENOENT') console.warn('[vivic-phone] 无法核验专用 adb 运行目录，已跳过回收');
    return;
  }
  for (const name of names) {
    if (!/^adb-[A-Za-z0-9]{6}$/.test(name)) continue;
    const dir = join(root, name), path = join(dir, 's');
    try {
      const info = await stat(dir);
      if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o777) !== 0o700) continue;
      const entries = await readdir(dir);
      let marker = entries.find(n => /^\.vivic-phone-adb-(?:0|[1-9]\d{0,9})$/.test(n));
      if (entries.some(n => n !== marker && n !== 's')) continue;
      if (marker) {
        const receipt = await stat(join(dir, marker));
        if (!receipt.isFile() || receipt.uid !== uid || receipt.nlink !== 1 || receipt.size || (receipt.mode & 0o077)) continue;
        if (closingDir && marker === currentLease) {
          await rename(join(dir, marker), join(dir, prefix + '0'));
          marker = prefix + '0';
        }
        const pid = Number(marker.slice(prefix.length));
        if (pid && ownerAlive(pid)) continue;
      }
      const socket = entries.includes('s') && await stat(path);
      if (socket && (!socket.isSocket() || socket.uid !== uid || socket.nlink !== 1)) continue;
      const live = socket && await isListening(path);
      if (!marker && !closingDir && !live) continue;
      if (live) {
        if (!await orphanedServer(adb, path, run)) continue;
        const listener = await stat(path);
        if (!listener.isSocket() || listener.dev !== socket.dev || listener.ino !== socket.ino) continue;
        await stopListener(adb, path, env, run);
        const deadline = Date.now() + 2000;
        while (await isListening(path)) {
          if (Date.now() >= deadline) throw Error('adb 仍在监听');
          await pause(50);
        }
      }
      if (socket) {
        const same = await stat(path).catch(e => { if (e.code !== 'ENOENT') throw e; });
        if (same) {
          if (same.dev !== socket.dev || same.ino !== socket.ino || !same.isSocket()) continue;
          await unlink(path);
        }
      }
      if (marker) await unlink(join(dir, marker));
      await rmdir(dir);
    } catch (e) {
      if (e.code !== 'ENOENT') console.warn('[vivic-phone] 未能安全回收专用 adb 目录 ' + name + '，已保留以便下次检查');
    }
  }
}
