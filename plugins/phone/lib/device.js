import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { mkdir, access, readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { setTimeout as pause } from 'node:timers/promises';
import { inspectScreen, projectFrame } from './screen.js';
import { automationLocale, timeZone, prepareGuest, verifyInputAndTime, quietUpdateChannels } from './android-profile.js';

const exec = promisify(execFile);
const name = 'vivic-tablet-agent';
const serial = 'emulator-5580';
const image = 'system-images;android-35;google_apis_playstore_tablet;arm64-v8a';
const origin = 'http://127.0.0.1:4731';
const elementKey = 'element-6066-11e4-a52e-4f735466cecf';
const keys = { back: 4, home: 3, enter: 66, recent: 187 };

async function requireFree(port) {
  await new Promise((resolve, reject) => {
    const socket = createServer();
    socket.once('error', () => reject(Error('专用设备端口不可用')));
    socket.listen(port, '127.0.0.1', () => socket.close(resolve));
  });
}

async function request(path, method, data, signal) {
  const r = await fetch(origin + path, { method, redirect: 'error', signal,
    headers: { 'Content-Type': 'application/json' }, body: data === undefined ? undefined : JSON.stringify(data) });
  const json = await r.json();
  if (!r.ok || json.value?.error) throw Error('虚拟平板驱动未完成操作');
  return json.value;
}

export class AndroidDevice {
  constructor(directory) {
    const sdk = process.env.ANDROID_HOME || join(homedir(), 'android/sdk');
    const android = join(directory, 'android');
    this.avds = join(android, 'avd');
    this.env = { ...process.env, ANDROID_HOME: sdk, ANDROID_SDK_ROOT: sdk, ANDROID_USER_HOME: android,
      ANDROID_EMULATOR_HOME: android, ANDROID_AVD_HOME: this.avds, ANDROID_ADB_SERVER_PORT: '5041',
      ANDROID_ADB_SERVER_ADDRESS: '127.0.0.1', ADB_SERVER_SOCKET: 'tcp:127.0.0.1:5041',
      JAVA_HOME: process.env.JAVA_HOME || join(homedir(), '.local/jdk/jdk-21.0.13.1+2/Contents/Home'),
      APPIUM_HOME: process.env.APPIUM_HOME || join(homedir(), '.appium') };
    this.sdk = sdk;
    this.adb = join(sdk, 'platform-tools/adb');
    this.children = new Set();
  }

  get state() {
    if (this.stopping) return 'stopping';
    if (this.session && !this.life.signal.aborted) return 'ready';
    return this.starting ? 'starting' : 'off';
  }

  async provision() {
    const directory = join(this.avds, name + '.avd');
    const config = join(directory, 'config.ini');
    await mkdir(this.avds, { recursive: true, mode: 0o700 });
    try { await access(config); }
    catch {
      const manager = join(this.sdk, 'cmdline-tools/latest/bin/avdmanager');
      // No --force: an existing or partially provisioned device is never overwritten.
      await new Promise((resolve, reject) => {
        const p = spawn(manager, ['create', 'avd', '-n', name, '-k', image, '-d', 'pixel_tablet'],
          { env: this.env, stdio: ['pipe', 'ignore', 'ignore'], timeout: 30000 });
        p.stdin.on('error', () => {});
        p.stdin.end('no\n');
        p.once('error', reject);
        p.once('exit', code => code === 0 ? resolve() : reject(Error('专用虚拟平板创建失败')));
      });
    }
    const pointer = await readFile(join(this.avds, name + '.ini'), 'utf8');
    const target = /^path\s*=\s*(.+)$/m.exec(pointer)?.[1].trim();
    const ini = await readFile(config, 'utf8');
    const expected = join(await realpath(this.avds), name + '.avd');
    if (!target || await realpath(target) !== expected || await realpath(directory) !== expected ||
        !/^hw\.device\.name\s*=\s*pixel_tablet\s*$/m.test(ini) ||
        !/^image\.sysdir\.1\s*=\s*system-images\/android-35\/google_apis_playstore_tablet\/arm64-v8a\/?\s*$/m.test(ini))
      throw Error('专用虚拟平板配置不匹配');
  }

  child(file, args) {
    const guardian = fileURLToPath(new URL('./child.js', import.meta.url));
    const p = spawn(process.execPath, [guardian, file, ...args], { env: this.env, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    const exited = new Promise(resolve => { p.once('exit', resolve); p.once('error', resolve); });
    const child = { p, exited };
    this.children.add(child);
    exited.then(() => {
      this.children.delete(child);
      this.life?.abort();
      // One failed component retires the other two as well.
      for (const other of this.children) if (other.p.connected) other.p.disconnect();
    });
    return p;
  }

  async boot() {
    const life = this.life = new AbortController();
    await this.provision();
    // Refuse occupied endpoints instead of attaching to another emulator or server.
    for (const port of [5041, 5580, 5581, 8556, 4731, 8217]) await requireFree(port);
    life.signal.throwIfAborted();
    const bootSignal = AbortSignal.any([life.signal, AbortSignal.timeout(180000)]);
    this.child(this.adb, ['-P', '5041', 'nodaemon', 'server']);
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
    this.child(join(this.sdk, 'emulator/emulator'), ['-avd', name, '-port', '5580', '-no-window',
      '-no-audio', '-no-boot-anim', '-no-snapshot', '-timezone', timeZone, '-grpc', '8556', '-grpc-use-jwt']);
    for (;;) {
      bootSignal.throwIfAborted();
      if (await adbRead(['-s', serial, 'shell', 'getprop', 'sys.boot_completed']).catch(() => '') === '1') break;
      await pause(500, undefined, { signal: bootSignal });
    }
    if (await adbRead(['-s', serial, 'shell', 'getprop', 'ro.boot.qemu.avd_name']) !== name || !(await portReady(8556)))
      throw Error('专用虚拟平板身份或控制端口未就绪');
    const shell = args => adbRead(['-s', serial, 'shell', ...args], 20000);
    const smallestWidth = /\bsw(\d+)dp\b/.exec(await shell(['am', 'get-config']));
    if (!smallestWidth || Number(smallestWidth[1]) < 600) throw Error('安卓未报告平板尺寸');
    await prepareGuest(shell);
    this.child('appium', ['server', '--address', '127.0.0.1', '--port', '4731', '--log-level', 'error']);
    while (!(await request('/status', 'GET', undefined, bootSignal).catch(() => null))?.ready)
      await pause(250, undefined, { signal: bootSignal });
    bootSignal.throwIfAborted();
    await this.startSession(shell, bootSignal);
  }

  async startSession(shell, bootSignal) {
    const session = await request('/session', 'POST', { capabilities: { alwaysMatch: {
      platformName: 'Android', 'appium:automationName': 'UiAutomator2', 'appium:udid': serial,
      'appium:deviceName': name, 'appium:adbPort': 5041, 'appium:suppressKillServer': true,
      'appium:systemPort': 8217, 'appium:noReset': true,
      'appium:autoLaunch': false, 'appium:skipLogcatCapture': true, 'appium:newCommandTimeout': 0,
      'appium:printPageSourceOnFindFailure': false,
      ...automationLocale, 'appium:timeZone': timeZone,
    }, firstMatch: [{}] } }, bootSignal);
    if (!session?.sessionId) throw Error('虚拟平板会话未启动');
    await verifyInputAndTime(shell);
    const webdriver = (path, method, data) => request('/session/' + encodeURIComponent(session.sessionId) + path,
      method, data, bootSignal);
    await quietUpdateChannels(shell, webdriver);
    this.session = session.sessionId;
  }

  async start() {
    if (this.stopping) await this.stopping;
    if (this.session && !this.life.signal.aborted) return;
    if (!this.starting) {
      this.starting = (async () => {
        await this.shutdown();
        if (this.stopping) throw Error('虚拟平板启动已中断');
        try { await this.boot(); }
        catch { await this.shutdown(); throw Error('虚拟平板启动失败，请检查本地设备、权限和专用端口'); }
      })().finally(() => { this.starting = undefined; });
    }
    await this.starting;
  }

  async shutdown() {
    this.life?.abort();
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

  async command(path, method = 'GET', data) {
    if (!this.session || this.life.signal.aborted) throw Error('虚拟平板会话失效');
    try {
      return await request('/session/' + encodeURIComponent(this.session) + path, method, data,
        AbortSignal.any([this.life.signal, AbortSignal.timeout(15000)]));
    } catch {
      // A transport timeout has unknown effects. Retire the driver and guest before handing over.
      await this.stop();
      throw Error('虚拟平板操作未完成，设备已停止');
    }
  }

  async inspect() { return inspectScreen(await this.command('/source')); }
  async screenshot(options) { return projectFrame(await this.command('/screenshot'), options); }
  async privateAdb(args, guard) {
    guard();
    try {
      const result = await exec(this.adb, ['-P', '5041', '-s', serial, ...args], {
        env: this.env, encoding: 'buffer', maxBuffer: 16 * 1024 * 1024, timeout: 12000, signal: this.life.signal,
      });
      return result.stdout;
    } catch {
      await this.stop();
      throw Error('虚拟平板独占操作已中断');
    }
  }
  async privateScreenshot(guard) {
    return projectFrame(await this.privateAdb(['exec-out', 'screencap', '-p'], guard));
  }
  async privatePerform(a, guard) {
    let args;
    if (a.kind === 'tap') args = ['tap', a.x, a.y];
    else if (a.kind === 'swipe') args = ['swipe', a.x, a.y, a.toX, a.toY, a.duration];
    else if (a.kind === 'key') args = ['keyevent', keys[a.key]];
    else throw Error('独占会话仅接受触控与系统按键');
    await this.privateAdb(['shell', 'input', ...args.map(String)], guard);
  }
  async perform(a, guard) {
    const mobile = (name, args) => this.command('/execute/sync', 'POST', { script: 'mobile: ' + name, args: [args] });
    guard();
    switch (a.kind) {
      case 'tap': return mobile('clickGesture', { x: a.x, y: a.y });
      case 'open': return mobile('activateApp', { appId: a.app });
      case 'key': return mobile('pressKey', { keycode: keys[a.key] });
      case 'type': {
        const el = await this.command('/element/active');
        if (!el?.[elementKey]) throw Error('请先点选输入框');
        guard();
        // Android's input text command interprets literal "%s" as a space. Preserve it via WebDriver.
        if (a.text.includes('%s'))
          return this.command('/element/' + encodeURIComponent(el[elementKey]) + '/value', 'POST', { text: a.text });
        if (await mobile('type', { text: a.text }) !== true) throw Error('虚拟平板输入法未接收文字');
        return;
      }
      case 'swipe': return this.command('/actions', 'POST', { actions: [
        { type: 'pointer', id: 'finger', parameters: { pointerType: 'touch' }, actions: [
          { type: 'pointerMove', duration: 0, x: a.x, y: a.y }, { type: 'pointerDown', button: 0 },
          { type: 'pointerMove', duration: a.duration, x: a.toX, y: a.toY }, { type: 'pointerUp', button: 0 },
        ] },
      ] });
      default: throw Error('虚拟平板动作无效');
    }
  }
}
