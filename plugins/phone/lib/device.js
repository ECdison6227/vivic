import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { mkdir, readFile, realpath, copyFile, writeFile } from 'node:fs/promises';
import { constants, createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { setTimeout as pause } from 'node:timers/promises';
import { PhoneError } from './control.js';
import { isHome, resetDesktop } from './desktop.js';
import { startNodeLink } from './node-link.js';
import { tabletName } from './node-policy.js';
import { digest, projectFrame } from './screen.js';
import { timeZone, hasSimplifiedChineseLocale, prepareGuest, quietUpdateChannels } from './android-profile.js';

const exec = promisify(execFile);
const name = 'vivic-tablet-agent';
const serial = '127.0.0.1:5661';
export const appPackage = 'top.edsionc.vivic.debug';
const service = appPackage + '/ai.openclaw.app.accessibility.OpenClawAccessibilityService';

const keys = { back: 4, home: 3, enter: 66, recent: 187 };

// execFile errors can include the command and its arguments. Only expose our own
// diagnostics, standard error categories and numeric exit codes to the client.
function describeDeviceError(error, signal) {
  const cause = signal?.reason ?? error.cause ?? error;
  if (cause instanceof PhoneError) return cause.message;
  if (cause.name === 'TimeoutError' || error.killed) return '等待超时';
  if (error.code === 'ENOENT') return '所需文件或可执行程序不存在';
  if (['EACCES', 'EPERM'].includes(error.code)) return '操作系统拒绝访问';
  if (error.name === 'AbortError') return '操作已中断';
  if (Number.isInteger(error.code)) return '本机命令退出，退出码 ' + error.code;
  return '本机设备操作失败';
}

async function requireFree(port) {
  await new Promise((resolve, reject) => {
    const socket = createServer();
    socket.once('error', e => reject(new PhoneError('专用设备端口 ' + port + (e.code === 'EADDRINUSE' ? ' 已被占用' : ' 无法监听'))));
    socket.listen(port, '127.0.0.1', () => socket.close(resolve));
  });
}

export class AndroidDevice {
  constructor(directory, gatewayPort, tls = false, certPath) {
    this.gatewayPort = gatewayPort;
    this.tls = tls;
    this.certPath = certPath;
    this.apk = join(homedir(), 'PROJECTS/vivic/lab/openclaw-src/apps/android/app/build/outputs/apk/thirdParty/debug/vivic-2026.11.7-debug-thirdParty-debug.apk');
    const sdk = process.env.ANDROID_HOME || join(homedir(), 'android/sdk');
    const android = join(directory, 'android');
    this.avds = join(android, 'avd');
    this.env = { ...process.env, ANDROID_HOME: sdk, ANDROID_SDK_ROOT: sdk, ANDROID_USER_HOME: android,
      ANDROID_EMULATOR_HOME: android, ANDROID_AVD_HOME: this.avds, ANDROID_ADB_SERVER_PORT: '5041',
      ANDROID_ADB_SERVER_ADDRESS: '127.0.0.1', ADB_SERVER_SOCKET: 'tcp:5041',
      ADB_LOCAL_TRANSPORT_MAX_PORT: '1', ADB_MDNS_AUTO_CONNECT: '0' };
    this.sdk = sdk;
    this.adb = join(sdk, 'platform-tools/adb');
    this.children = new Set();
  }

  get state() {
    if (this.stopping) return 'stopping';
    if (this.starting) return 'starting';
    if (this.session && !this.life.signal.aborted) return 'ready';
    return 'off';
  }

  async provision() {
    const directory = join(this.avds, name + '.avd');
    const config = join(directory, 'config.ini');
    await mkdir(this.avds, { recursive: true, mode: 0o700 });
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const expected = join(await realpath(this.avds), name + '.avd');
    if (await realpath(directory) !== expected) throw new PhoneError('专用虚拟平板路径不匹配');
    // Published Android SDK Pixel Tablet hardware profile, with no host-specific paths.
    try { await copyFile(new URL('./pixel-tablet.ini', import.meta.url), config, constants.COPYFILE_EXCL); }
    catch (e) { if (e.code !== 'EEXIST') throw e; }
    try { await writeFile(join(this.avds, name + '.ini'), 'avd.ini.encoding=UTF-8\npath=' + expected +
      '\npath.rel=avd/' + name + '.avd\ntarget=android-35\n', { flag: 'wx', mode: 0o600 }); }
    catch (e) { if (e.code !== 'EEXIST') throw e; }
    const pointer = await readFile(join(this.avds, name + '.ini'), 'utf8');
    const target = /^path\s*=\s*(.+)$/m.exec(pointer)?.[1].trim();
    const ini = await readFile(config, 'utf8');
    if (!target || await realpath(target) !== expected || await realpath(directory) !== expected ||
        !/^hw\.device\.name\s*=\s*pixel_tablet\s*$/m.test(ini) ||
        !/^image\.sysdir\.1\s*=\s*system-images\/android-35\/google_apis_playstore_tablet\/arm64-v8a\/?\s*$/m.test(ini))
      throw new PhoneError('专用虚拟平板配置不匹配');
  }

  child(file, args) {
    const guardian = fileURLToPath(new URL('./child.js', import.meta.url));
    const p = spawn(process.execPath, [guardian, file, ...args], { env: this.env, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    const exited = new Promise(resolve => { p.once('exit', resolve); p.once('error', resolve); });
    const child = { p, exited };
    this.children.add(child);
    const life = this.life;
    exited.then(code => {
      this.children.delete(child);
      const component = file === this.adb ? '专用 adb 服务' : '安卓模拟器';
      life?.abort(new PhoneError(component + '已退出' + (Number.isInteger(code) ? '（退出码 ' + code + '）' : '')));
      // A failed component retires its sibling.
      for (const other of this.children) if (other.p.connected) other.p.disconnect();
    });
    return p;
  }

  async boot() {
    const life = this.life = new AbortController();
    this.bootStage = '检查专用 AVD 和端口';
    await this.provision();
    // Refuse occupied endpoints instead of attaching to another emulator or server.
    for (const port of [5041, 5660, 5661, 8556]) await requireFree(port);
    life.signal.throwIfAborted();
    const bootSignal = AbortSignal.any([life.signal, AbortSignal.timeout(180000)]);
    this.bootStage = '启动专用 adb 服务';
    this.child(this.adb, ['-L', 'tcp:5041', 'nodaemon', 'server']);
    const adbRead = async (args, timeout = 4000) => (await exec(this.adb, ['-P', '5041', ...args],
      { env: this.env, timeout, signal: bootSignal, maxBuffer: 1024 * 1024 })).stdout.trim();
    // Wait for the owned daemon without invoking a client that might auto-start another daemon.
    const { connect } = await import('node:net');
    const portReady = port => new Promise(resolve => {
      const s = connect(port, '127.0.0.1');
      s.once('connect', () => { s.destroy(); resolve(true); });
      s.once('error', () => resolve(false));
    });
    while (!(await portReady(5041))) await pause(200, undefined, { signal: bootSignal });
    this.bootStage = '等待模拟器开机和 adb 就绪';
    this.child(join(this.sdk, 'emulator/emulator'), ['-avd', name, '-ports', '5660,5661', '-no-window',
      '-no-audio', '-no-boot-anim', '-no-snapshot', '-timezone', timeZone, '-change-locale', 'zh-CN', '-grpc', '8556', '-grpc-use-jwt']);
    // With an explicit port pair outside normal discovery, attach only our own daemon and transport.
    while (!/^(?:already )?connected to 127\.0\.0\.1:5661$/.test(await adbRead(['connect', serial]).catch(() => '')))
      await pause(500, undefined, { signal: bootSignal });
    for (;;) {
      bootSignal.throwIfAborted();
      if (await adbRead(['-s', serial, 'shell', 'getprop', 'sys.boot_completed']).catch(() => '') === '1') break;
      await pause(500, undefined, { signal: bootSignal });
    }
    if (await adbRead(['-s', serial, 'shell', 'getprop', 'ro.boot.qemu.avd_name']) !== name || !(await portReady(8556)))
      throw new PhoneError('专用虚拟平板身份或控制端口未就绪');
    const shell = args => adbRead(['-s', serial, 'shell', ...args], 20000);
    const smallestWidth = /\bsw(\d+)dp\b/.exec(await shell(['am', 'get-config']));
    if (!smallestWidth || Number(smallestWidth[1]) < 600) throw new PhoneError('安卓未报告平板尺寸');
    this.bootStage = '初始化安卓系统设置';
    await prepareGuest(shell);
    this.bootStage = '校验并安装 Vivic APK';
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(this.apk)) hash.update(chunk);
    const expectedHash = hash.digest('hex');
    const installedHash = async () => {
      const packages = await shell(['pm', 'list', 'packages', '--user', '0', appPackage]);
      if (!packages.split('\n').includes('package:' + appPackage)) return undefined;
      const path = /^package:(\/data\/app\/[\w/.=+~-]+\/base\.apk)$/m.exec(await shell(['pm', 'path', appPackage]))?.[1];
      return path && (await shell(['sha256sum', path])).split(/\s/)[0];
    };
    if (await installedHash() !== expectedHash) {
      await exec(this.adb, ['-P', '5041', '-s', serial, 'install', '-r', '-t', this.apk],
        { env: this.env, timeout: 90000, signal: bootSignal });
      if (await installedHash() !== expectedHash) throw new PhoneError('Vivic APK 校验失败');
    }
    this.bootStage = '建立专用节点与网关的连接';
    if (!this.enrolled) {
      // The name is needed before binding. Force-stopping a paired app during
      // reconnect also interrupts the accessibility service that is coming up.
      await shell(['am', 'force-stop', '--user', '0', appPackage]);
      await this.writePreference('node.displayName', 'string', tabletName);
    }
    this.link = await startNodeLink(this, request => this.admitDelivery(request));
    bootSignal.throwIfAborted();
    await adbRead(['-s', serial, 'reverse', 'tcp:' + this.gatewayPort, 'tcp:' + this.link.port]);
    if (this.enrolled) await this.connectApp();
    this.session = true;
  }

  async connectApp(token) {
    const adb = args => this.privateAdb(['shell', ...args], () => {});
    await adb(['run-as', appPackage, 'rm', '-f', 'cache/voice_e2e_result.json']);
    await adb(['am', 'start', '-W', '-n', appPackage + '/ai.openclaw.app.MainActivity']);
    // Same-UID, signature-protected connect mode of the supplied debug APK.
    // The one-time bearer enters the guest on stdin, never a host argv or tool result.
    const cmd = 'read -r bootstrap; run-as ' + appPackage + ' am broadcast --user 0 -a ' + appPackage +
      '.RUN_VOICE_E2E -n ' + appPackage + '/ai.openclaw.app.VoiceE2eReceiver --es mode connect ' +
      '--es host 127.0.0.1 --ei port ' + this.gatewayPort + ' --ez tls false' +
      (token ? ' --es bootstrapToken "$bootstrap"' : '');
    await new Promise((resolve, reject) => {
      const child = spawn(this.adb, ['-P', '5041', '-s', serial, 'shell', '-T', cmd],
        { env: this.env, signal: this.life.signal, timeout: 15000, stdio: ['pipe', 'ignore', 'ignore'] });
      child.stdin.on('error', () => {});
      child.stdin.end((token || '') + '\n');
      child.once('error', reject);
      child.once('exit', code => code === 0 ? resolve() : reject(new PhoneError('Vivic 安卓 App 未接受节点连接请求')));
    });
  }

  // Only write the two known settings while the Android app is stopped.
  async writePreference(key, type, value) {
    if (!(key === 'node.displayName' && type === 'string' && value === tabletName ||
        key === 'mobileUi.accessibilityControl.enabled' && type === 'boolean' && value === 'true'))
      throw new PhoneError('无效的应用设置');
    const name = key.replaceAll('.', '[.]');
    const element = type === 'boolean' ? '<boolean name="' + key + '" value="true" />' : '<string name="' + key + '">' + value + '</string>';
    const old = type === 'boolean' ? ' value="[^"]*"[[:space:]]*/>' : '>[^<]*</string>';
    const edit = 'set -e; umask 077; mkdir -p shared_prefs; f=shared_prefs/openclaw.node.xml; ' +
      'if [ ! -f "$f" ]; then echo "<map></map>" > "$f"; fi; ' +
      "sed 's@<map[[:space:]]*/>@<map></map>@; s@<" + type + ' name="' + name + '"' + old + '@@; s@</map>@' +
      element + "</map>@' \"$f\" > \"$f.new\"; grep -Fq '" + element + "' \"$f.new\" && mv \"$f.new\" \"$f\"";
    const quoted = "'" + edit.replaceAll("'", "'\\''") + "'";
    await this.privateAdb(['shell', 'run-as ' + appPackage + ' sh -c ' + quoted], () => {});
  }

  async accessibilityStatus(guard) {
    const setting = async key => (await this.privateAdb(['shell', 'settings', '--user', '0', 'get', 'secure', key], guard)).toString().trim();
    if (await setting('accessibility_enabled') !== '1') return '安卓系统无障碍未开启';
    if (!(await setting('enabled_accessibility_services')).split(':').includes(service)) return 'Vivic 无障碍服务未启用';
    // Read one boolean on the guest. Other preferences may contain pairing credentials.
    const testPref = 'run-as ' + appPackage + ' grep -Fq \'<boolean name="mobileUi.accessibilityControl.enabled" value="true"\' shared_prefs/openclaw.node.xml';
    const enabled = (await this.privateAdb(['shell', testPref + '; echo $?'], guard)).toString().trim();
    if (enabled === '1') return 'Vivic 应用内的 Control other apps 未开启';
    if (enabled !== '0') return '系统无障碍已开启，无法读取应用内的 Control other apps 开关';
    return '系统无障碍和应用控制开关均已开启';
  }

  async enableControl() {
    const shell = async args => (await this.privateAdb(['shell', ...args], () => {})).toString().trim();
    await shell(['am', 'force-stop', '--user', '0', appPackage]);
    // Change only the same boolean used by Settings > Control other apps, while the app is stopped.
    await this.writePreference('mobileUi.accessibilityControl.enabled', 'boolean', 'true');
    await shell(['cmd', 'appops', 'set', appPackage, 'ACCESS_RESTRICTED_SETTINGS', 'allow']);
    // Launch the app so it enables its own AccessibilityService component (Android 15 blocks shell pm enable).
    await shell(['am', 'start', '-W', '-n', appPackage + '/ai.openclaw.app.MainActivity']);
    await pause(1200, undefined, { signal: this.life.signal });
    const current = await shell(['settings', '--user', '0', 'get', 'secure', 'enabled_accessibility_services']);
    const components = current === 'null' || !current ? [] : current.split(':');
    if (!components.every(s => /^[a-zA-Z0-9_.$/]+$/.test(s))) throw new PhoneError('无障碍服务清单格式无效');
    if (!components.includes(service)) await shell(['settings', '--user', '0', 'put', 'secure',
      'enabled_accessibility_services', [...components, service].join(':')]);
    await shell(['settings', '--user', '0', 'put', 'secure', 'accessibility_enabled', '0']);
    await shell(['settings', '--user', '0', 'put', 'secure', 'accessibility_enabled', '1']);
    await pause(1500, undefined, { signal: this.life.signal });
    await this.connectApp();
  }

  async start() {
    if (this.stopping) await this.stopping;
    if (this.starting) return this.starting;
    if (this.session && !this.life.signal.aborted) return;
    if (!this.starting) {
      this.starting = (async () => {
        await this.shutdown();
        if (this.stopping) throw new PhoneError('虚拟平板启动已中断');
        try { await this.boot(); }
        catch (e) {
          const reason = (this.bootStage || '启动虚拟平板') + '失败：' + describeDeviceError(e, this.life?.signal);
          console.warn('[vivic-phone] 启动失败原因：' + reason);
          await this.shutdown();
          throw new PhoneError(reason);
        }
      })().finally(() => { this.starting = undefined; });
    }
    await this.starting;
  }

  async quietUpdates(call, guard) {
    const shell = async args => (await this.privateAdb(['shell', ...args], guard)).toString().trim();
    await quietUpdateChannels(shell, async (command, params) => {
      const response = await call('node.invoke', { nodeId: this.nodeId, command, params });
      return response.payload ?? JSON.parse(response.payloadJSON || 'null');
    });
  }

  async shutdown() {
    this.life?.abort();
    this.link?.close();
    this.link = undefined;
    this.session = undefined;
    const children = [...this.children];
    for (const { p } of children) if (p.connected) p.disconnect();
    await Promise.all(children.map(child => child.exited));
  }

  async stop() {
    if (!this.stopping) {
      const starting = this.starting;
      this.stopping = (async () => {
        await this.shutdown();
        await starting?.catch(() => {});
        await this.shutdown();
      })().finally(() => { this.stopping = undefined; });
    }
    await this.stopping;
  }

  async privateAdb(args, guard) {
    guard();
    try {
      const result = await exec(this.adb, ['-P', '5041', '-s', serial, ...args], {
        env: this.env, encoding: 'buffer', maxBuffer: 16 * 1024 * 1024, timeout: 12000, signal: this.life.signal,
      });
      return result.stdout;
    } catch (error) {
      const reason = new PhoneError('专用 adb 操作失败：' + describeDeviceError(error, this.life?.signal));
      this.life?.abort(reason);
      void this.shutdown();
      throw reason;
    }
  }
  async resetDesktop(guard, observe) {
    await resetDesktop(async args => (await this.privateAdb(['shell', ...args], guard)).toString(), guard);
    const snapshot = await observe();
    guard();
    if (!isHome(snapshot?.package)) throw new PhoneError('专用节点未观察到已清理的桌面');
  }
  async privateScreenshot(guard) {
    return projectFrame(await this.privateAdb(['exec-out', 'screencap', '-p'], guard));
  }
  async frameSignature(guard) {
    return digest(await this.privateAdb(['exec-out', 'screencap', '-p'], guard));
  }
  async privatePerform(a, guard) {
    let args;
    if (a.kind === 'tap') args = ['tap', a.x, a.y];
    else if (a.kind === 'swipe') args = ['swipe', a.x, a.y, a.toX, a.toY, a.duration];
    else if (a.kind === 'key') args = ['keyevent', keys[a.key]];
    else throw new PhoneError('独占会话仅接受触控与系统按键');
    await this.privateAdb(['shell', 'input', ...args.map(String)], guard);
  }
}
