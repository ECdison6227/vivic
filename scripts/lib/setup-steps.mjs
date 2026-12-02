import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  accessSync,
  appendFileSync,
  constants as fsConstants,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
// 2026.11.10 起 OpenAI 目录才有 gpt-6.2-astra、gpt-6.2-sol，向导写入的推荐模型要靠它。
export const MIN_OPENCLAW_VERSION = '2026.11.10';
export const MIN_NODE_VERSION = '24.16.0';
export const MODEL_SERVICES = [
  {
    id: 'openai',
    label: 'ChatGPT 会员',
    authChoice: 'openai-device-code',
    subscriptionProvider: 'openai',
    vendor: 'OpenAI',
    loginArgs: ['models', 'auth', 'login', '--provider', 'openai', '--method', 'device-code'],
    fallbackModel: 'openai/gpt-6.2-astra',
  },
  {
    id: 'kimi',
    label: 'Kimi 会员（Kimi Code 密钥）',
    authChoice: 'kimi-code-api-key',
    plugin: '@openclaw/kimi-provider',
    pluginId: 'kimi',
    loginArgs: ['models', 'auth', 'login', '--provider', 'kimi', '--method', 'api-key'],
    fallbackModel: 'kimi/kimi-for-coding',
  },
  {
    id: 'deepseek',
    label: 'DeepSeek（API 密钥，按用量付费）',
    authChoice: 'deepseek-api-key',
    plugin: '@openclaw/deepseek-provider',
    pluginId: 'deepseek',
    loginArgs: ['models', 'auth', 'login', '--provider', 'deepseek', '--method', 'api-key'],
    fallbackModel: 'deepseek/deepseek-v4-pro',
  },
  {
    id: 'xai',
    label: 'Grok 会员（SuperGrok）',
    authChoice: 'xai-oauth',
    subscriptionProvider: 'xai',
    vendor: 'xAI',
    // Grok 的搜索和代码执行工具优先用这把按量密钥，会员登录管不住它。
    extraKeyPaths: ['plugins.entries.xai.config.webSearch.apiKey'],
    // 登录 Grok 会员时 OpenClaw 会重写 models.providers.xai：换掉地址、清掉密钥和请求头。
    // 它自己写的标准地址不算冲突；带凭据或自定义地址的算。
    officialBaseUrls: ['https://api.x.ai/v1', 'https://cli-chat-proxy.grok.com/v1'],
    loginArgs: ['models', 'auth', 'login', '--provider', 'xai', '--method', 'oauth'],
    fallbackModel: 'xai/grok-4.7',
  },
];
// 菜单最后一项：打开 OpenClaw 原版的完整列表。
const OTHER_CHOICE = String(MODEL_SERVICES.length + 1);
// 新版 onboard 默认先检测电脑上已有的 AI，检测 Codex 出错时会一直停着；经典版直接给完整列表。
// 第 4 步只借 OpenClaw 原版设置来登录模型，登录完就回到 Vivic 向导：
// --skip-ui 不打开它自己的聊天界面；聊天频道、搜索、技能这几段也跳过（钩子不跳：跳过会连默认的会话记忆一起关掉），
// 否则登录成功后会接着弹频道设置，用户一取消，原版设置整体算失败，向导就误报“没有登录成功”。
const ONBOARD_LOGIN_SKIPS = ['--skip-ui', '--skip-channels', '--skip-search', '--skip-skills'];
const FULL_LIST_ONBOARD_ARGS = ['onboard', '--classic', ...ONBOARD_LOGIN_SKIPS];
function onboardLoginArgs(service) {
  return ['onboard', '--auth-choice', service.authChoice, ...ONBOARD_LOGIN_SKIPS];
}
export const PLUGIN_DIRS = [
  'plugins/space',
  'plugins/voice',
  'plugins/replies',
  'plugins/phone',
  'plugins/migrate',
];
export const DEFAULT_CONFIG_ENTRIES = [
  ['gateway.bind', 'lan'],
  ['gateway.tls.enabled', true],
  ['gateway.tls.autoGenerate', true],
  ['plugins.entries.vivic-replies.hooks.allowConversationAccess', true],
  ['plugins.entries.vivic-phone.hooks.allowConversationAccess', true],
  ['plugins.entries.canvas.enabled', false],
  ['tools.deny', ['canvas']],
];
export const DEFAULT_OPENAI_MODELS = {
  primary: 'openai/gpt-6.2-astra',
  subagents: 'openai/gpt-6.2-sol',
  utility: 'openai/gpt-6-luna',
};
export const FALLBACK_MODEL_BY_PROVIDER = Object.fromEntries(
  MODEL_SERVICES.map((service) => [service.id, service.fallbackModel])
);
export const PLUGIN_CAPABILITIES = {
  'vivic-space': '大屏面板：在电视/大屏浏览器显示卡片，提供卡片和大屏配对工具',
  'vivic-voice': '语音：提供实时语音对话',
  'vivic-replies': '回答卡片：读取对话内容，把回答整理成卡片',
  'vivic-phone': '虚拟平板：读取对话内容，在电脑上专用的虚拟平板里替你操作应用',
  'vivic-migrate': '旧资料迁移：把旧版 Vivic 的资料搬到新系统',
};
export const LEGACY_MIGRATE_CONFIRM_PROMPT = '发现旧版 Vivic 的资料，要现在搬过来吗？[y/N] ';

export const INSTALL_COMMAND = 'curl -fsSL https://vivic.edsionc.top/install | bash';
const RETRY_SETUP_HINT = `解决问题后，请重新运行安装命令（${INSTALL_COMMAND}）继续（已完成的步骤会自动跳过）。`;
const RETRY_PAIR_HINT = '解决问题后，请重新运行 npm run pair 重试。';
const INSTALL_OPENCLAW_PROMPT = '要现在安装（或升级）OpenClaw 吗？[Y/n] ';
const RETRY_ONBOARD_PROMPT = '要换一家再试吗？[Y/n] ';
const EXTRA_LOGIN_QUESTION =
  '还想登录其他家做备用吗？主模型额度用完会自动换过去。输入编号，多个用逗号隔开，直接回车跳过：';

export function buildPluginConfirmPrompt(plugins) {
  const list = Array.isArray(plugins) && plugins.length > 0 ? plugins : Object.keys(PLUGIN_CAPABILITIES).map((id) => ({ id }));
  const lines = list.map((plugin, index) => {
    const desc = PLUGIN_CAPABILITIES[plugin.id] ?? `${plugin.id}：Vivic 插件`;
    const punctuation = index === list.length - 1 ? '。' : '；';
    return `${desc}${punctuation}`;
  });
  lines.push('它们来自你下载的这份 Vivic，会在你的电脑上运行。继续安装吗？[y/N] ');
  return lines.join('\n');
}

export class SetupStepError extends Error {
  constructor({ step, command = '', rawOutput = '', hint = RETRY_SETUP_HINT, exitCode = 1 }) {
    super(step);
    this.name = 'SetupStepError';
    this.step = step;
    this.command = command;
    this.rawOutput = rawOutput;
    this.hint = hint;
    this.exitCode = typeof exitCode === 'number' && exitCode !== 0 ? exitCode : 1;
    this.logged = false;
  }

  format() {
    const lines = [`[失败] ${this.step}`];
    if (this.command) lines.push(`执行命令：${this.command}`);
    if (this.rawOutput) {
      lines.push('报错信息：');
      lines.push(this.rawOutput);
    }
    if (this.hint) lines.push(this.hint);
    return lines.join('\n');
  }
}

export function resolveOpenClawBin(env = process.env) {
  const custom = env?.OPENCLAW_BIN?.trim();
  return custom || 'openclaw';
}

export function resolveNpmBin(env = process.env) {
  const custom = env?.NPM_BIN?.trim();
  return custom || 'npm';
}

function quoteArg(arg) {
  if (arg === '') return "''";
  if (/^[A-Za-z0-9_./:=+@-]+$/.test(arg)) return arg;
  return `'${String(arg).replace(/'/g, "'\\''")}'`;
}

// 代理软件开着时，x.ai 这类网址在本机会解析成代理的假地址，OpenClaw 直连前的安全检查会拦下（Grok 会员登录和后台续期都会失败）。
// 把 macOS 系统代理写进 OpenClaw 原生的 proxy.proxyUrl，并在状态目录记下是向导写入的：
// 重跑或更新时随系统代理变化自动更新或清除，用户自己配的代理保持不动；同时把直连名单传给 npm_config_noproxy，不破坏扩展下载直连。
export function detectMacSystemProxy(
  readScutil = () => spawnSync('scutil', ['--proxy'], { encoding: 'utf8' }).stdout
) {
  const text = readScutil() ?? '';
  const field = (name) => text.match(new RegExp(`^\\s*${name}\\s*:\\s*(\\S+)`, 'm'))?.[1];
  const scheme = field('HTTPSEnable') === '1' ? 'HTTPS' : field('HTTPEnable') === '1' ? 'HTTP' : null;
  const host = scheme && field(`${scheme}Proxy`);
  const port = scheme && field(`${scheme}Port`);
  let proxyUrl = null;
  if (host && port && /^\d+$/.test(port)) {
    const formattedHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
    proxyUrl = `http://${formattedHost}:${port}`;
  }
  const exceptionsBlock = text.match(/ExceptionsList\s*:\s*<array>\s*\{([\s\S]*?)\}/)?.[1] ?? '';
  const exceptions = [];
  for (const match of exceptionsBlock.matchAll(/^\s*\d+\s*:\s*(\S+)/gm)) {
    const entry = match[1].trim();
    if (entry && entry !== '<local>') exceptions.push(entry);
  }
  return { proxyUrl, exceptions };
}

export function buildNpmPluginInstallEnv(env = process.env, systemExceptions = []) {
  const out = {};
  if (!env?.npm_config_noproxy && !env?.NPM_CONFIG_NOPROXY) {
    const fromEnv = String(env?.NO_PROXY ?? env?.no_proxy ?? '')
      .split(/[,\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const merged = [...new Set([...fromEnv, ...(Array.isArray(systemExceptions) ? systemExceptions : [])])];
    if (merged.length > 0) out.npm_config_noproxy = merged.join(',');
  }
  if (!env?.npm_config_proxy && !env?.NPM_CONFIG_PROXY) {
    const httpProxy = env?.HTTP_PROXY || env?.http_proxy;
    if (httpProxy) out.npm_config_proxy = httpProxy;
  }
  if (!env?.npm_config_https_proxy && !env?.NPM_CONFIG_HTTPS_PROXY) {
    const httpsProxy = env?.HTTPS_PROXY || env?.https_proxy;
    if (httpsProxy) out.npm_config_https_proxy = httpsProxy;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function managedProxyFile(stateDir) {
  return resolve(stateDir, 'vivic-setup', 'system-proxy.json');
}

function readManagedProxyFile(stateDir) {
  try {
    const data = JSON.parse(readFileSync(managedProxyFile(stateDir), 'utf8'));
    return typeof data?.proxyUrl === 'string' && data.proxyUrl.trim() ? data.proxyUrl.trim() : null;
  } catch {
    return null;
  }
}

function writeManagedProxyFile(stateDir, proxyUrl) {
  const filePath = managedProxyFile(stateDir);
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify({ proxyUrl }, null, 2)}\n`, 'utf8');
}

function clearManagedProxyFile(stateDir) {
  rmSync(managedProxyFile(stateDir), { force: true });
}

// 本地配置文件允许注释和尾逗号；读不懂时返回 null
export function parseRawConfigText(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch {
    const cleaned = text
      .replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g, (m) =>
        m.startsWith('"') || m.startsWith("'") ? m : ''
      )
      .replace(/,\s*([}\]])/g, '$1');
    try {
      return JSON.parse(cleaned);
    } catch {
      return null;
    }
  }
}

export function parseRawProxyUrlFromConfigText(text) {
  const parsed = parseRawConfigText(text);
  return typeof parsed?.proxy?.proxyUrl === 'string' && parsed.proxy.proxyUrl.trim()
    ? parsed.proxy.proxyUrl.trim()
    : null;
}

function readRawProxyUrlFromFile(configFilePath) {
  try {
    return parseRawProxyUrlFromConfigText(readFileSync(configFilePath, 'utf8'));
  } catch {
    return null;
  }
}

const OPENCLAW_REDACTED_MARKER = '__OPENCLAW_REDACTED__';

export async function configureSystemProxy(options = {}) {
  const ctx = normalizeContext(options);
  const step = '配置系统代理';
  if (ctx.platform !== 'darwin') return { ok: true, skipped: true, exceptions: [] };
  if (ctx.dryRun) {
    logDryRun(
      ctx,
      ['config', 'get', 'proxy', '--json'],
      '若系统开了代理且 OpenClaw 尚未配置，会写入或更新 proxy.proxyUrl；关闭系统代理时清除之前自动写入的配置'
    );
    return { ok: true, dryRun: true, exceptions: [] };
  }
  if (ctx.env?.OPENCLAW_PROXY_URL?.trim()) return { ok: true, skipped: true, exceptions: [] };

  const detected = ctx.getSystemProxy();
  const proxyUrl = typeof detected === 'string' ? detected : detected?.proxyUrl ?? null;
  const exceptions = Array.isArray(detected?.exceptions) ? detected.exceptions : [];

  const managedUrl = await ctx.readManagedProxy();
  if (!proxyUrl && !managedUrl) return { ok: true, skipped: true, exceptions };

  const existing = await readConfigJson(ctx, step, 'proxy');
  const currentObj = existing.found && existing.value && typeof existing.value === 'object' ? existing.value : null;
  if (currentObj?.enabled === false) return { ok: true, skipped: true, exceptions };
  const reportedUrl =
    typeof currentObj?.proxyUrl === 'string' && currentObj.proxyUrl.trim() ? currentObj.proxyUrl.trim() : null;
  // OpenClaw 2026.11.13+ 对 config get 返回的 proxy.proxyUrl 做脱敏（__OPENCLAW_REDACTED__），需要读本地配置原值比对
  const rawUrl = reportedUrl === OPENCLAW_REDACTED_MARKER ? await ctx.readRawProxyUrl() : null;
  const currentUrl = reportedUrl === OPENCLAW_REDACTED_MARKER ? (rawUrl ?? reportedUrl) : reportedUrl;
  const isRedactedUnreadable = reportedUrl === OPENCLAW_REDACTED_MARKER && !rawUrl;
  const isManaged = Boolean(managedUrl && currentUrl && currentUrl === managedUrl);

  if (currentUrl && !isManaged) {
    if (managedUrl && !isRedactedUnreadable) await ctx.clearManagedProxy();
    return { ok: true, skipped: true, exceptions };
  }

  if (!proxyUrl) {
    if (isManaged) {
      await execOrThrow(ctx, {
        step,
        args: ['config', 'unset', 'proxy.proxyUrl'],
        stdio: 'pipe',
      });
      await ctx.clearManagedProxy();
      ctx.io.log(`未检测到系统代理，已清除之前自动写入的 OpenClaw 代理配置（${currentUrl}）。`);
      return { ok: true, skipped: false, cleared: true, exceptions };
    }
    if (managedUrl) await ctx.clearManagedProxy();
    return { ok: true, skipped: true, exceptions };
  }

  if (currentUrl === proxyUrl) {
    return { ok: true, skipped: true, proxyUrl, exceptions };
  }

  await execOrThrow(ctx, {
    step,
    args: ['config', 'set', 'proxy.proxyUrl', proxyUrl],
    stdio: 'pipe',
  });
  await ctx.writeManagedProxy(proxyUrl);
  ctx.io.log(
    isManaged
      ? `系统代理已变更为 ${proxyUrl}，已更新 OpenClaw 代理配置。`
      : `检测到系统代理 ${proxyUrl}，已写入 OpenClaw 配置，登录和后台服务都会通过它连网。`
  );
  return { ok: true, skipped: false, updated: isManaged, proxyUrl, exceptions };
}

export function formatCommand(bin, args = []) {
  return [bin, ...args].map(quoteArg).join(' ');
}

// `npm run` puts the repo's node_modules/.bin first on PATH, and that holds the
// peer-dependency copy of openclaw. The wizard must drive the user's installed
// OpenClaw (the one the gateway service and their terminal use), so drop those entries.
export function withoutLocalBins(env = process.env) {
  const sep = process.platform === 'win32' ? ';' : ':';
  const path = String(env.PATH ?? '')
    .split(sep)
    .filter((dir) => dir && !/[\\/]node_modules[\\/]\.bin[\\/]?$/.test(dir))
    .join(sep);
  return { ...env, PATH: path };
}

export function createSpawnExec(env = process.env) {
  const childEnv = withoutLocalBins(env);
  return (bin, args, options = {}) => {
    const hasInput = options.input !== undefined;
    const stdio =
      options.stdio === 'inherit'
        ? 'inherit'
        : [hasInput ? 'pipe' : 'ignore', 'pipe', 'pipe'];
    const spawnOpts = {
      encoding: 'utf8',
      stdio,
      env: options.env ? { ...childEnv, ...options.env } : childEnv,
    };
    if (hasInput) spawnOpts.input = options.input;
    if (options.cwd) spawnOpts.cwd = options.cwd;
    const result = spawnSync(bin, args, spawnOpts);
    return {
      status: result.status,
      signal: result.signal ?? null,
      stdout: typeof result.stdout === 'string' ? result.stdout : '',
      stderr: typeof result.stderr === 'string' ? result.stderr : '',
      error: result.error ?? null,
    };
  };
}

export function createReadlineConfirm(input = process.stdin, output = process.stdout) {
  return async (prompt) => {
    const rl = createInterface({ input, output });
    try {
      return await rl.question(prompt);
    } catch {
      return '';
    } finally {
      rl.close();
    }
  };
}

export async function renderTerminalQr(setupCode, options = { type: 'terminal', small: true }) {
  const mod = await import('qrcode');
  const toString = mod.default?.toString ?? mod.toString;
  if (typeof toString !== 'function') {
    throw new Error('qrcode 模块缺少 toString 方法');
  }
  return toString(setupCode, options);
}

export function parseVersion(text) {
  if (typeof text !== 'string') return null;
  const match = text.match(/(?:^|[^\d.])v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?=$|[^\d])/);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ?? null,
    raw: `${match[1]}.${match[2]}.${match[3]}${match[4] ? `-${match[4]}` : ''}`,
  };
}

export function compareVersions(a, b) {
  const va = typeof a === 'string' ? parseVersion(a) : a;
  const vb = typeof b === 'string' ? parseVersion(b) : b;
  if (!va || !vb) throw new Error('无法比较无效版本号');
  if (va.major !== vb.major) return va.major - vb.major;
  if (va.minor !== vb.minor) return va.minor - vb.minor;
  if (va.patch !== vb.patch) return va.patch - vb.patch;
  if (!va.prerelease && !vb.prerelease) return 0;
  if (!va.prerelease) return 1;
  if (!vb.prerelease) return -1;
  return va.prerelease.localeCompare(vb.prerelease);
}

export function readPluginManifests(rootDir = REPO_ROOT) {
  return PLUGIN_DIRS.map((relDir) => {
    const absPath = resolve(rootDir, relDir);
    const manifestPath = resolve(absPath, 'openclaw.plugin.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    if (!manifest?.id || typeof manifest.id !== 'string') {
      throw new Error(`插件清单缺少有效的 id：${manifestPath}`);
    }
    return {
      id: manifest.id,
      relDir,
      absPath,
    };
  });
}

export function extractInstalledPluginIds(jsonText) {
  const trimmed = (jsonText ?? '').trim();
  if (!trimmed) return new Set();
  const parsed = JSON.parse(trimmed);
  const ids = new Set();

  const addItem = (item) => {
    if (typeof item === 'string' && item.trim()) {
      ids.add(item.trim());
      return;
    }
    if (!item || typeof item !== 'object') return;
    if (item.installed === false) return;
    const status = typeof item.status === 'string' ? item.status.toLowerCase() : '';
    if (status === 'not-installed' || status === 'not_installed' || status === 'uninstalled') return;
    const id = item.id ?? item.pluginId;
    if (typeof id === 'string' && id.trim()) {
      ids.add(id.trim());
    }
  };

  if (Array.isArray(parsed)) {
    for (const item of parsed) addItem(item);
  } else if (parsed && typeof parsed === 'object') {
    const list = parsed.plugins ?? parsed.items ?? parsed.installed;
    if (Array.isArray(list)) {
      for (const item of list) addItem(item);
    } else if (Array.isArray(parsed.entries)) {
      for (const item of parsed.entries) addItem(item);
    } else if (parsed.entries && typeof parsed.entries === 'object') {
      for (const [key, value] of Object.entries(parsed.entries)) {
        if (value && typeof value === 'object' && value.installed === false) continue;
        ids.add(key);
      }
    }
  }
  return ids;
}

export function hasOwnerDevice(jsonText) {
  const trimmed = (jsonText ?? '').trim();
  if (!trimmed) return false;
  const parsed = JSON.parse(trimmed);
  const paired = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.paired)
      ? parsed.paired
      : [];
  return paired.some((device) => {
    if (!Array.isArray(device?.scopes) || !device.scopes.includes('operator.admin')) {
      return false;
    }
    const platform = typeof device?.platform === 'string' ? device.platform.trim().toLowerCase() : '';
    return platform === 'android' || platform === 'ios';
  });
}

export function isGatewayServiceInstalled(data) {
  if (!data || typeof data !== 'object') return false;
  if (typeof data.serviceInstalled === 'boolean') return data.serviceInstalled;
  if (typeof data.installed === 'boolean') return data.installed;
  if (data.service === null || data.service === false) return false;
  const service = data.service ?? data.daemon;
  if (service && typeof service === 'object') {
    if (typeof service.installed === 'boolean') return service.installed;
    if (typeof service.loaded === 'boolean') return service.loaded;
    if (typeof service.status === 'string') {
      const s = service.status.toLowerCase();
      if (['not-installed', 'not_installed', 'uninstalled', 'missing', 'absent', 'none'].includes(s)) {
        return false;
      }
      if (['running', 'stopped', 'active', 'inactive', 'loaded', 'installed', 'starting'].includes(s)) {
        return true;
      }
    }
  }
  if (typeof data.status === 'string') {
    const s = data.status.toLowerCase();
    if (['not-installed', 'not_installed', 'uninstalled', 'missing', 'absent'].includes(s)) {
      return false;
    }
  }
  return false;
}

export function isGatewayRunning(data) {
  if (!data || typeof data !== 'object') return false;
  if (data.service?.loaded === true) return true;
  if (isGatewayRuntimeRunning(data)) return true;
  if (typeof data.runtime?.status === 'string' && data.runtime.status.toLowerCase() === 'running') {
    return true;
  }
  if (data.service?.running === true || data.running === true) return true;
  return false;
}

export function isForegroundOnlyGateway(data) {
  if (!data || typeof data !== 'object' || data.rpc?.ok !== true) return false;
  if (data.service?.loaded === true) return false;
  const serviceStatus = data.service?.runtime?.status ?? data.runtime?.status;
  return !(typeof serviceStatus === 'string' && serviceStatus.toLowerCase() === 'running');
}

export function isGatewayRuntimeRunning(data) {
  if (!data || typeof data !== 'object') return false;
  // OpenClaw 2026.11.7：服务状态在 service.runtime.status；前台 `gateway run` 只体现为 rpc.ok
  if (data.rpc?.ok === true) return true;
  if (typeof data.service?.runtime?.status === 'string' && data.service.runtime.status.toLowerCase() === 'running') {
    return true;
  }
  if (typeof data.runtime?.status === 'string') {
    return data.runtime.status.toLowerCase() === 'running';
  }
  if (typeof data.service?.running === 'boolean') return data.service.running;
  if (typeof data.running === 'boolean') return data.running;
  return false;
}

export function hasNonEmptyCredentialValue(value) {
  if (typeof value === 'string') return value.trim().length > 0;
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return Object.keys(value).length > 0;
  }
  return false;
}

function setNestedPath(target, dotPath, value) {
  const segments = dotPath.split('.');
  let cursor = target;
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i];
    if (!cursor[seg] || typeof cursor[seg] !== 'object' || Array.isArray(cursor[seg])) {
      cursor[seg] = {};
    }
    cursor = cursor[seg];
  }
  cursor[segments[segments.length - 1]] = value;
}

function expandHome(filePath, homeDir) {
  if (!filePath) return filePath;
  if (filePath === '~') return homeDir;
  if (filePath.startsWith('~/')) return resolve(homeDir, filePath.slice(2));
  return resolve(filePath);
}

function redactText(text, secrets = []) {
  let out = text;
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length > 0) {
      out = out.split(secret).join('<已隐藏>');
    }
  }
  return out;
}

function collectRawOutput(result, redactSecrets = []) {
  const parts = [];
  if (result?.stderr && result.stderr.trim()) parts.push(result.stderr.replace(/\n$/, ''));
  if (result?.stdout && result.stdout.trim()) parts.push(result.stdout.replace(/\n$/, ''));
  if (parts.length === 0 && result?.error) {
    parts.push(result.error instanceof Error ? result.error.message : String(result.error));
  }
  return redactText(parts.join('\n'), redactSecrets);
}

function isMissingConfigError(result) {
  if (result?.error) return false;
  const text = `${result?.stderr ?? ''}\n${result?.stdout ?? ''}`;
  return /\b(enoent|not found|not set|does not exist|no such|missing|undefined|unset)\b|未找到|未设置|不存在/i.test(text);
}

function normalizeContext(options = {}) {
  const env = options.env ?? process.env;
  const bin = options.bin ?? resolveOpenClawBin(env);
  const npmBin = options.npmBin ?? resolveNpmBin(env);
  const exec = options.exec ?? createSpawnExec(env);
  const io = options.io ?? {
    log: (msg) => console.log(msg),
    error: (msg) => console.error(msg),
  };
  const rootDir = options.rootDir ?? REPO_ROOT;
  const homeDir = options.homeDir ?? homedir();
  const dryRun = Boolean(options.dryRun);
  const yes = Boolean(options.yes);
  const isStdinTTY = options.isStdinTTY ?? options.isTTY ?? Boolean(process.stdin.isTTY);
  const isStdoutTTY = options.isStdoutTTY ?? options.isTTY ?? Boolean(process.stdout.isTTY);
  const confirm = options.confirm ?? createReadlineConfirm();
  const sleep = options.sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms)));
  const isWritable = options.isWritable ?? isWritableDir;
  const addToProfilePath = options.addToProfilePath ?? ((binDir) => appendPathToProfile(binDir, homeDir));
  const renderQr = options.renderQr ?? renderTerminalQr;
  const hasNodeModules =
    options.hasNodeModules ??
    (() => Boolean(statSync(resolve(rootDir, 'node_modules'), { throwIfNoEntry: false })?.isDirectory()));
  const legacyDir = options.legacyDir ?? resolve(homeDir, '.vivicloud');
  const hasLegacyData =
    options.hasLegacyData ??
    (() => Boolean(statSync(legacyDir, { throwIfNoEntry: false })?.isDirectory()));
  const hasMigrateReceipts =
    options.hasMigrateReceipts ??
    ((stateDir) => {
      const receiptsDir = resolve(stateDir, 'vivic-migrate', 'receipts');
      if (!statSync(receiptsDir, { throwIfNoEntry: false })?.isDirectory()) return false;
      try {
        return readdirSync(receiptsDir).length > 0;
      } catch {
        return false;
      }
    });
  const stateDir = options.stateDir;
  const configPath = options.configPath;
  const generateToken = options.generateToken ?? (() => randomBytes(32).toString('base64url'));
  const getTimeZone = options.getTimeZone ?? (() => Intl.DateTimeFormat().resolvedOptions().timeZone);
  const platform = options.platform ?? process.platform;
  const getSystemProxy = options.getSystemProxy ?? (() => detectMacSystemProxy());
  const systemProxyExceptions = Array.isArray(options.systemProxyExceptions) ? options.systemProxyExceptions : [];
  const ctx = {
    env,
    bin,
    npmBin,
    exec,
    io,
    rootDir,
    homeDir,
    dryRun,
    yes,
    isStdinTTY,
    isStdoutTTY,
    confirm,
    sleep,
    isWritable,
    addToProfilePath,
    renderQr,
    hasNodeModules,
    legacyDir,
    hasLegacyData,
    hasMigrateReceipts,
    stateDir,
    configPath,
    generateToken,
    getTimeZone,
    platform,
    getSystemProxy,
    systemProxyExceptions,
  };
  ctx.readManagedProxy =
    options.readManagedProxy ?? (async () => readManagedProxyFile(await resolveOpenClawStateDir(ctx)));
  ctx.writeManagedProxy =
    options.writeManagedProxy ?? (async (url) => writeManagedProxyFile(await resolveOpenClawStateDir(ctx), url));
  ctx.clearManagedProxy =
    options.clearManagedProxy ?? (async () => clearManagedProxyFile(await resolveOpenClawStateDir(ctx)));
  ctx.readRawProxyUrl =
    options.readRawProxyUrl ?? (async () => readRawProxyUrlFromFile(await resolveOpenClawConfigFile(ctx)));
  ctx.readServiceEnvSources =
    options.readServiceEnvSources ??
    (async () => readServiceEnvSources(await resolveOpenClawConfigFile(ctx)));
  return ctx;
}

function logDryRun(ctx, args, note = '', bin = ctx.bin) {
  const cmd = formatCommand(bin, args);
  ctx.io.log(note ? `[dry-run] ${cmd}  # ${note}` : `[dry-run] ${cmd}`);
}

async function execOrThrow(
  ctx,
  { bin = ctx.bin, step, args, stdio = 'pipe', input, cwd, hint = RETRY_SETUP_HINT, displayArgs, redactSecrets = [] }
) {
  const execOpts = { stdio };
  if (input !== undefined) execOpts.input = input;
  if (cwd) execOpts.cwd = cwd;
  const result = await ctx.exec(bin, args, execOpts);
  const ok = !result?.error && result?.status === 0;
  if (!ok) {
    throw new SetupStepError({
      step,
      command: redactText(formatCommand(bin, displayArgs ?? args), redactSecrets),
      rawOutput: collectRawOutput(result, redactSecrets),
      hint,
      exitCode: typeof result?.status === 'number' && result.status !== 0 ? result.status : 1,
    });
  }
  return result;
}

async function readConfigJson(ctx, step, configPath) {
  const args = ['config', 'get', configPath, '--json'];
  const result = await ctx.exec(ctx.bin, args, { stdio: 'pipe' });
  if (result?.error || result?.status !== 0) {
    if (isMissingConfigError(result)) {
      return { found: false, value: undefined };
    }
    throw new SetupStepError({
      step,
      command: formatCommand(ctx.bin, args),
      rawOutput: collectRawOutput(result),
      exitCode: result?.status || 1,
    });
  }
  const trimmed = (result.stdout ?? '').trim();
  if (!trimmed || trimmed === 'null' || trimmed === 'undefined') {
    return { found: false, value: undefined };
  }
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed === null || parsed === undefined) {
      return { found: false, value: undefined };
    }
    return { found: true, value: parsed };
  } catch {
    throw new SetupStepError({
      step,
      command: formatCommand(ctx.bin, args),
      rawOutput: trimmed,
    });
  }
}

async function readConfigScalar(ctx, step, configPath) {
  const args = ['config', 'get', configPath];
  const result = await ctx.exec(ctx.bin, args, { stdio: 'pipe' });
  if (result?.error || result?.status !== 0) {
    if (isMissingConfigError(result)) {
      return { found: false, value: undefined };
    }
    throw new SetupStepError({
      step,
      command: formatCommand(ctx.bin, args),
      rawOutput: collectRawOutput(result),
      exitCode: result?.status || 1,
    });
  }
  const trimmed = (result.stdout ?? '').trim();
  if (!trimmed || trimmed === 'null' || trimmed === 'undefined') {
    return { found: false, value: undefined };
  }
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed === null || parsed === undefined || parsed === '') {
        return { found: false, value: undefined };
      }
      return { found: true, value: parsed };
    } catch {
      return { found: true, value: trimmed };
    }
  }
  return { found: true, value: trimmed };
}

async function resolveOpenClawConfigFile(ctx) {
  if (ctx.configPath) return expandHome(ctx.configPath, ctx.homeDir);
  const fromEnv = ctx.env?.OPENCLAW_CONFIG_PATH?.trim();
  if (fromEnv) return expandHome(fromEnv, ctx.homeDir);

  const result = await ctx.exec(ctx.bin, ['config', 'file'], { stdio: 'pipe' });
  if (!result?.error && result?.status === 0) {
    const trimmed = (result.stdout ?? '').trim();
    if (trimmed) {
      let configFilePath = trimmed.split(/\r?\n/)[0].trim();
      if (configFilePath.startsWith('"') && configFilePath.endsWith('"')) {
        try {
          configFilePath = JSON.parse(configFilePath);
        } catch {
          // 保留原字符串
        }
      }
      if (configFilePath) return expandHome(configFilePath, ctx.homeDir);
    }
  }
  return resolve(await resolveOpenClawStateDir(ctx), 'openclaw.json');
}

async function resolveOpenClawStateDir(ctx) {
  if (ctx.stateDir) return expandHome(ctx.stateDir, ctx.homeDir);
  const fromEnv = ctx.env?.OPENCLAW_STATE_DIR?.trim();
  if (fromEnv) return expandHome(fromEnv, ctx.homeDir);

  const result = await ctx.exec(ctx.bin, ['config', 'file'], { stdio: 'pipe' });
  if (!result?.error && result?.status === 0) {
    const trimmed = (result.stdout ?? '').trim();
    if (trimmed) {
      let configFilePath = trimmed.split(/\r?\n/)[0].trim();
      if (configFilePath.startsWith('"') && configFilePath.endsWith('"')) {
        try {
          configFilePath = JSON.parse(configFilePath);
        } catch {
          // 保留原字符串
        }
      }
      if (configFilePath) {
        return dirname(expandHome(configFilePath, ctx.homeDir));
      }
    }
  }
  return resolve(ctx.homeDir, '.openclaw');
}

function parseQrOutput(stdout, bin, args, step, hint) {
  const trimmed = (stdout ?? '').trim();
  if (!trimmed) {
    throw new SetupStepError({
      step,
      command: formatCommand(bin, args),
      rawOutput: 'OpenClaw 未返回配对码 JSON。',
      hint,
    });
  }
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new SetupStepError({
      step,
      command: formatCommand(bin, args),
      rawOutput: trimmed,
      hint,
    });
  }
  const setupCode = typeof parsed?.setupCode === 'string' && parsed.setupCode.trim()
    ? parsed.setupCode.trim()
    : '';
  if (!setupCode) {
    throw new SetupStepError({
      step,
      command: formatCommand(bin, args),
      rawOutput: trimmed,
      hint,
    });
  }
  const gatewayUrl = typeof parsed?.gatewayUrl === 'string' ? parsed.gatewayUrl.trim() : '';
  const access = typeof parsed?.access === 'string' ? parsed.access.trim().toLowerCase() : '';
  const accessDowngraded = Boolean(parsed?.accessDowngraded);
  return { setupCode, gatewayUrl, access, accessDowngraded };
}

async function issueAndDisplayQr(ctx, { step, requestedLimited, hint = RETRY_SETUP_HINT }) {
  const args = requestedLimited
    ? ['qr', '--limited', '--json', '--no-ascii']
    : ['qr', '--json', '--no-ascii'];
  const result = await execOrThrow(ctx, {
    step,
    args,
    stdio: 'pipe',
    hint,
  });
  const { setupCode, gatewayUrl, access, accessDowngraded } = parseQrOutput(
    result.stdout,
    ctx.bin,
    args,
    step,
    hint
  );
  const isFullAccess = access === 'full' && !accessDowngraded;
  const downgraded = !requestedLimited && !isFullAccess;
  const qrArt = await ctx.renderQr(setupCode, { type: 'terminal', small: true });
  if (qrArt) {
    ctx.io.log(qrArt.replace(/\n$/, ''));
  }
  ctx.io.log(`配对码：${setupCode}`);
  if (gatewayUrl) {
    ctx.io.log(`网关地址：${gatewayUrl}`);
  }
  ctx.io.log(`权限：${isFullAccess ? '主人' : '普通'}`);
  if (downgraded) {
    ctx.io.log(
      `因为网关没有开启加密连接，这次只能给普通权限的码。开启加密（gateway.tls）后重新运行安装命令（${INSTALL_COMMAND}）即可拿到主人码`
    );
  }
  return { setupCode, gatewayUrl, access, accessDowngraded, limited: !isFullAccess, downgraded };
}

export async function stepInstallDeps(options = {}) {
  const ctx = normalizeContext(options);
  const step = '第 1/11 步：安装插件运行所需的依赖';
  ctx.io.log('第 1/11 步：安装插件运行所需的依赖...');

  const args = ['ci', '--omit=dev', '--no-audit', '--no-fund'];

  if (ctx.dryRun) {
    logDryRun(ctx, args, `若缺少 node_modules，在 ${ctx.rootDir} 执行`, ctx.npmBin);
    return { ok: true, dryRun: true };
  }

  if (ctx.hasNodeModules()) {
    ctx.io.log('依赖目录 node_modules 已存在，跳过。');
    return { ok: true, skipped: true };
  }

  await execOrThrow(ctx, {
    bin: ctx.npmBin,
    step,
    args,
    stdio: 'inherit',
    cwd: ctx.rootDir,
  });
  ctx.io.log('插件运行依赖安装完成。');
  return { ok: true, skipped: false };
}

function versionTooOld(versionText, minimum) {
  const parsed = parseVersion(String(versionText ?? ''));
  if (!parsed) return { tooOld: true, shown: String(versionText ?? '').trim() };
  if (compareVersions(parsed, minimum) < 0) return { tooOld: true, shown: parsed.raw };
  return { tooOld: false, shown: parsed.raw };
}

function parseYesDefault(text) {
  const normalized = String(text ?? '').trim().toLowerCase();
  if (normalized === '' || normalized === 'y' || normalized === 'yes') return true;
  if (normalized === 'n' || normalized === 'no') return false;
  return null;
}

async function askUntilValid(ctx, prompt, parse) {
  while (true) {
    const answer = await ctx.confirm(prompt);
    const parsed = parse(String(answer ?? ''));
    if (parsed !== null) return parsed;
    ctx.io.log('没看懂，请再回答一次。');
  }
}

async function inspectOpenClawVersion(ctx, step) {
  const args = ['--version'];
  const result = await ctx.exec(ctx.bin, args, { stdio: 'pipe' });
  if (result?.error || result?.status !== 0) {
    return {
      ok: false,
      reason: 'missing',
      error: new SetupStepError({
        step,
        command: formatCommand(ctx.bin, args),
        rawOutput: collectRawOutput(result),
        hint: `未检测到可用的 ${ctx.bin}。请先安装 OpenClaw ${MIN_OPENCLAW_VERSION} 或更高版本（例如运行：npm install -g openclaw@latest），装好后再重新运行安装命令（${INSTALL_COMMAND}）。`,
        exitCode: result?.status || 1,
      }),
    };
  }

  const versionOutput = `${result.stdout ?? ''}\n${result.stderr ?? ''}`.trim();
  const parsed = parseVersion(versionOutput);
  if (!parsed) {
    return {
      ok: false,
      reason: 'unparsed',
      error: new SetupStepError({
        step,
        command: formatCommand(ctx.bin, args),
        rawOutput: versionOutput,
        hint: `无法识别 OpenClaw 版本号。请确认已安装 OpenClaw ${MIN_OPENCLAW_VERSION} 或更高版本（例如运行：npm install -g openclaw@latest），然后重新运行安装命令（${INSTALL_COMMAND}）。`,
      }),
    };
  }

  if (compareVersions(parsed, MIN_OPENCLAW_VERSION) < 0) {
    return {
      ok: false,
      reason: 'old',
      version: parsed.raw,
      error: new SetupStepError({
        step,
        command: formatCommand(ctx.bin, args),
        rawOutput: versionOutput,
        hint: `当前 OpenClaw 版本为 ${parsed.raw}，Vivic 需要 ${MIN_OPENCLAW_VERSION} 或更高版本。请先升级（例如运行：npm install -g openclaw@latest），升级后再重新运行安装命令（${INSTALL_COMMAND}）。`,
      }),
    };
  }

  return { ok: true, version: parsed.raw };
}

export async function stepCheckVersion(options = {}) {
  const ctx = normalizeContext(options);
  const step = '第 2/11 步：检查 OpenClaw 版本';
  ctx.io.log('第 2/11 步：检查 OpenClaw 是否已安装且版本符合要求...');

  if (ctx.dryRun) {
    logDryRun(ctx, ['--version']);
    logDryRun(ctx, ['install', '-g', 'openclaw@latest'], '若未安装或版本过低', ctx.npmBin);
    return { ok: true, dryRun: true };
  }

  const checked = await inspectOpenClawVersion(ctx, step);
  if (checked.ok) {
    ctx.io.log(`已检测到 OpenClaw ${checked.version}，版本符合要求。`);
    return { ok: true, version: checked.version };
  }
  if (checked.reason === 'unparsed') throw checked.error;

  const install = await askUntilValid(ctx, INSTALL_OPENCLAW_PROMPT, parseYesDefault);
  if (!install) throw checked.error;

  // A system-wide Node (official installer, Homebrew under another user) leaves the global
  // npm prefix writable only by an admin; install into the user's own ~/.vivic/node instead.
  const globalPrefix = await readNpmGlobalPrefix(ctx);
  const userPrefix = resolve(ctx.homeDir, '.vivic', 'node');
  const useUserPrefix = !globalPrefix || !ctx.isWritable(globalPrefix);
  const installArgs = ['install', '-g', 'openclaw@latest'];
  if (useUserPrefix) installArgs.push('--prefix', userPrefix);
  const installed = await ctx.exec(ctx.npmBin, installArgs, { stdio: 'inherit' });
  if (installed?.error || installed?.status !== 0) {
    throw new SetupStepError({
      step,
      command: formatCommand(ctx.npmBin, installArgs),
      rawOutput: collectRawOutput(installed),
      hint: `自动安装 OpenClaw 没有成功。请看上面的出错信息，处理后重新运行安装命令（${INSTALL_COMMAND}）继续。`,
    });
  }
  let bin = ctx.bin;
  if (useUserPrefix) {
    bin = resolve(userPrefix, 'bin', 'openclaw');
    ctx.addToProfilePath(resolve(userPrefix, 'bin'));
    ctx.io.log(`OpenClaw 装在 ${userPrefix}，新开的终端会自动找到它。`);
  }
  const again = await inspectOpenClawVersion({ ...ctx, bin }, step);
  if (!again.ok) throw again.error;
  ctx.io.log(`已检测到 OpenClaw ${again.version}，版本符合要求。`);
  return { ok: true, version: again.version, installed: true, bin };
}

async function readNpmGlobalPrefix(ctx) {
  const res = await ctx.exec(ctx.npmBin, ['prefix', '-g'], { stdio: 'pipe' });
  if (res?.error || res?.status !== 0) return '';
  return String(res.stdout ?? '').trim();
}

export function isWritableDir(dir) {
  // npm -g writes into <prefix>/lib/node_modules and <prefix>/bin.
  for (const sub of ['lib/node_modules', 'bin']) {
    const target = resolve(dir, sub);
    const exists = statSync(target, { throwIfNoEntry: false });
    try {
      accessSync(exists ? target : dir, fsConstants.W_OK);
    } catch {
      return false;
    }
  }
  return true;
}

export function appendPathToProfile(binDir, homeDir = homedir(), platform = process.platform) {
  // Linux 上新开的 Bash 窗口一般不是登录终端，只读 .bashrc，所以两份都写。
  const profiles =
    platform === 'darwin' ? ['.zprofile'] : platform === 'linux' ? ['.profile', '.bashrc'] : [];
  const rel = binDir.startsWith(`${homeDir}/`) ? `$HOME/${binDir.slice(homeDir.length + 1)}` : binDir;
  const line = `export PATH="${rel}:$PATH"`;
  for (const name of profiles) {
    const profile = resolve(homeDir, name);
    let current = '';
    try {
      current = readFileSync(profile, 'utf8');
    } catch {}
    if (current.split('\n').includes(line)) continue;
    appendFileSync(profile, `\n${line}\n`);
  }
}

export async function stepInstallPlugins(options = {}) {
  const ctx = normalizeContext(options);
  const step = '第 3/11 步：安装 Vivic 插件';
  ctx.io.log('第 3/11 步：检查并安装 Vivic 的 5 个插件...');

  const plugins = options.plugins ?? readPluginManifests(ctx.rootDir);

  if (ctx.dryRun) {
    logDryRun(ctx, ['plugins', 'list', '--json']);
    for (const plugin of plugins) {
      logDryRun(
        ctx,
        ['plugins', 'install', '-l', plugin.absPath, '--force', '--accept-capabilities'],
        `若 ${plugin.id} 未安装`
      );
    }
    return { ok: true, dryRun: true };
  }

  const listResult = await execOrThrow(ctx, {
    step,
    args: ['plugins', 'list', '--json'],
    stdio: 'pipe',
  });

  let installedIds;
  try {
    installedIds = extractInstalledPluginIds(listResult.stdout);
  } catch {
    throw new SetupStepError({
      step,
      command: formatCommand(ctx.bin, ['plugins', 'list', '--json']),
      rawOutput: (listResult.stdout ?? '').trim(),
    });
  }

  const toInstall = [];
  const skipped = [];
  for (const plugin of plugins) {
    if (installedIds.has(plugin.id)) {
      ctx.io.log(`插件 ${plugin.id} 已安装，跳过。`);
      skipped.push(plugin.id);
    } else {
      toInstall.push(plugin);
    }
  }

  if (toInstall.length === 0) {
    return { ok: true, installed: [], skipped };
  }

  if (!ctx.yes) {
    const answer = await ctx.confirm(buildPluginConfirmPrompt(toInstall));
    const normalized = String(answer ?? '').trim().toLowerCase();
    if (normalized !== 'y' && normalized !== 'yes') {
      throw new SetupStepError({
        step,
        hint: `已取消安装插件。准备好了随时可以重新运行安装命令（${INSTALL_COMMAND}）继续。`,
      });
    }
  }

  const installed = [];
  for (const plugin of toInstall) {
    ctx.io.log(`正在安装插件 ${plugin.id}...`);
    await execOrThrow(ctx, {
      step: `${step}（${plugin.id}）`,
      args: ['plugins', 'install', '-l', plugin.absPath, '--force', '--accept-capabilities'],
      stdio: 'pipe',
    });
    installed.push(plugin.id);
  }

  return { ok: true, installed, skipped };
}

export async function snapshotPreOnboardDefaults(options = {}) {
  const ctx = normalizeContext(options);
  const step = '读取引导前的已有配置';

  if (ctx.dryRun) {
    for (const [configPath] of DEFAULT_CONFIG_ENTRIES) {
      logDryRun(ctx, ['config', 'get', configPath, '--json'], '在 onboard 前记录已有设置');
    }
    return new Set();
  }

  const existingPaths = new Set();
  for (const [configPath] of DEFAULT_CONFIG_ENTRIES) {
    const res = await readConfigJson(ctx, `${step}（读取 ${configPath}）`, configPath);
    if (res.found) {
      existingPaths.add(configPath);
    }
  }
  return existingPaths;
}

function buildModelServicePrompt(primary) {
  const lines = ['请选择主力模型服务：'];
  MODEL_SERVICES.forEach((service, index) => {
    lines.push(`${index + 1}. ${service.label}`);
  });
  lines.push(`${OTHER_CHOICE}. 其他（打开 OpenClaw 完整列表）`);
  if (primary) {
    lines.push(`0. 保持现在的设置（主模型 ${primary}）`);
    lines.push('直接回车保持现在的设置。请输入编号：');
  } else {
    lines.push('直接回车选 1。请输入编号：');
  }
  return lines.join('\n');
}

function parseModelChoice(text, hasPrimary) {
  const trimmed = String(text ?? '').trim();
  if (trimmed === '') return hasPrimary ? '0' : '1';
  const max = MODEL_SERVICES.length + 1;
  if (/^[1-9]\d*$/.test(trimmed) && Number(trimmed) <= max) return trimmed;
  if (trimmed === '0' && hasPrimary) return '0';
  return null;
}

function buildExtraLoginPrompt(selectedIndex) {
  const lines = [];
  MODEL_SERVICES.forEach((service, index) => {
    if (index === selectedIndex) return;
    lines.push(`${index + 1}. ${service.label}`);
  });
  lines.push(EXTRA_LOGIN_QUESTION);
  return lines.join('\n');
}

function parseExtraChoices(text, selectedIndex) {
  const trimmed = String(text ?? '').trim();
  if (trimmed === '') return [];
  const parts = trimmed.split(/[,，]/).map((part) => part.trim()).filter(Boolean);
  if (parts.length === 0) return [];
  const allowed = new Set(
    MODEL_SERVICES.map((_, index) => String(index + 1)).filter((num) => Number(num) - 1 !== selectedIndex)
  );
  if (parts.some((part) => !allowed.has(part))) return null;
  const seen = new Set();
  const indexes = [];
  for (const part of parts) {
    if (seen.has(part)) continue;
    seen.add(part);
    indexes.push(Number(part) - 1);
  }
  return indexes;
}

async function readPrimaryModel(ctx, step) {
  const res = await readConfigScalar(ctx, step, 'agents.defaults.model.primary');
  if (res.found && typeof res.value === 'string' && res.value.trim()) return res.value.trim();
  return '';
}

// 与 OpenClaw 的 normalizeAgentId 一致：助手编号不分大小写，非法字符换成短横线。
function normalizeAgentId(id) {
  const lower = String(id ?? '').trim().toLowerCase();
  if (/^[a-z0-9][a-z0-9_-]{0,63}$/.test(lower)) return lower;
  return lower.replace(/[^a-z0-9_-]+/g, '-').replace(/^-+/, '').replace(/-+$/, '').slice(0, 64) || 'main';
}

// 主聊天助手按 OpenClaw 的规则找：agents.defaults.systemAgent.agentId，其次旧配置里标了
// default: true 的，再次唯一的那个助手，最后 main。编号按 OpenClaw 的规则比对，写回用配置里的原键。
// 它单独设的模型会盖过全局默认值，切换时要一起改。
async function readMainAgent(ctx, step) {
  const { value } = await readConfigJson(ctx, step, 'agents');
  const entries = value?.entries;
  if (!entries || typeof entries !== 'object' || Array.isArray(entries)) return null;
  const ids = Object.keys(entries);
  const keyFor = (wanted) => ids.find((key) => normalizeAgentId(key) === normalizeAgentId(wanted));
  const systemId = value.defaults?.systemAgent?.agentId;
  const id =
    (typeof systemId === 'string' && systemId.trim() ? keyFor(systemId) : undefined) ??
    ids.find((key) => entries[key]?.default === true) ??
    (ids.length === 1 ? ids[0] : undefined) ??
    keyFor('main');
  if (!id) return null;
  const model = entries[id]?.model;
  const primary = typeof model === 'string' ? model : model?.primary;
  const path = `agents.entries.${id}.model`;
  if (typeof primary !== 'string' || !primary.trim()) return { id, path: null, primary: null };
  return { id, path: typeof model === 'string' ? path : `${path}.primary`, primary: primary.trim() };
}

async function runOrFail(ctx, args, failed) {
  const result = await ctx.exec(ctx.bin, args, { stdio: 'pipe' });
  if (result?.error || result?.status !== 0) throw failed(collectRawOutput(result), args);
  return result;
}

function parseJsonOutput(result) {
  try {
    return JSON.parse((result?.stdout ?? '').trim());
  } catch {
    return undefined;
  }
}

// 直接写在配置里的按量密钥不是账户，账户顺序管不住它；登录这家会员时 OpenClaw 还可能把它覆盖掉。
// 是用户的东西，不替他删也不让它被覆盖：主力在登录和改主模型之前就停下，备用跳过这家。
// 提供方名按 OpenClaw 的规则不分大小写。
async function findConfiguredApiKey(ctx, step, service) {
  const provider = service.subscriptionProvider;
  if (!provider) return null;
  const providers = (await readConfigJson(ctx, step, 'models.providers')).value;
  if (providers && typeof providers === 'object') {
    for (const name of Object.keys(providers)) {
      if (name.trim().toLowerCase() !== provider) continue;
      const entry = providers[name];
      const prefix = `models.providers.${name}`;
      if (service.officialBaseUrls) {
        const paths = customConnectionPaths(entry, service.officialBaseUrls, prefix);
        if (paths.length > 0) return { keyPaths: paths, readPath: 'models.providers' };
      } else if (hasConfiguredKey(entry?.apiKey)) {
        return { keyPaths: [`${prefix}.apiKey`], readPath: 'models.providers' };
      }
    }
  }
  for (const keyPath of service.extraKeyPaths ?? []) {
    const res = await readConfigJson(ctx, step, keyPath);
    if (res.found && hasConfiguredKey(res.value)) return { keyPaths: [keyPath], readPath: keyPath };
  }
  return null;
}

function apiKeyRemovalHint(service, keyPaths) {
  const commands = keyPaths.map((p) => `openclaw config unset ${/\s/.test(p) ? `'${p}'` : p}`);
  return `不需要它就运行 ${commands.join('、')} 删掉，再重新运行安装向导`;
}

async function rejectConfiguredApiKey(ctx, step, service) {
  const found = await findConfiguredApiKey(ctx, step, service);
  if (!found) return;
  throw new SetupStepError({
    step,
    command: formatCommand(ctx.bin, ['config', 'get', found.readPath, '--json']),
    rawOutput: `配置里直接填了 ${service.vendor} 按量付费的密钥或连接（${found.keyPaths.join('、')}）`,
    hint:
      `你选了${service.label}，但配置里还直接填着 ${service.vendor} 按量付费的密钥或连接，登录会员会改掉它或继续用它扣费，所以这一步还没登录、原来的设置也没动。` +
      `${apiKeyRemovalHint(service, found.keyPaths)}；想继续按量付费，第 4 步选别的方式。`,
  });
}

// 提供方这一项和它下面每个模型，列出自带凭据或非官方地址的具体字段；认证方式 provider-default 是 OpenClaw 默认，不算。
// 只提示删这些字段，别的模型设置（上下文长度等）不动。
function customConnectionPaths(entry, officialBaseUrls, prefix) {
  if (!entry || typeof entry !== 'object') return [];
  const filled = (value) =>
    value && typeof value === 'object' ? Object.keys(value).length > 0 : hasConfiguredKey(value);
  const customAuth = (auth) => {
    if (!auth || typeof auth !== 'object') return filled(auth);
    const { mode, ...rest } = auth;
    return (mode !== undefined && mode !== 'provider-default') || Object.values(rest).some(filled);
  };
  const fieldsOf = (item, at) => {
    if (!item || typeof item !== 'object') return [];
    const out = [];
    for (const key of ['apiKey', 'authHeader', 'headers']) if (filled(item[key])) out.push(`${at}.${key}`);
    if (filled(item.request?.headers)) out.push(`${at}.request.headers`);
    if (customAuth(item.request?.auth)) out.push(`${at}.request.auth`);
    const baseUrl = typeof item.baseUrl === 'string' ? item.baseUrl.trim().replace(/\/+$/, '') : '';
    if (baseUrl !== '' && !officialBaseUrls.includes(baseUrl)) out.push(`${at}.baseUrl`);
    return out;
  };
  const paths = fieldsOf(entry, prefix);
  if (Array.isArray(entry.models)) entry.models.forEach((m, i) => paths.push(...fieldsOf(m, `${prefix}.models[${i}]`)));
  return paths;
}

function hasConfiguredKey(value) {
  if (typeof value === 'string') return value.trim() !== '';
  return value !== undefined && value !== null && value !== false;
}

// 会员登录和同一家的按量密钥记在同一个提供方名下（ChatGPT 会员与 OpenAI 密钥、Grok 会员与 xAI 密钥），
// OpenClaw 会让已有对话继续用它记住的那把密钥。选了会员就把这个助手在这家的账户限定为会员登录：不在顺序里的账户，对话里记住的也会被放弃。
async function useSubscriptionOnly(ctx, step, service, agentId, failedAt) {
  const provider = service.subscriptionProvider;
  if (!provider) return;
  const agentArgs = agentId ? ['--agent', agentId] : [];
  const listArgs = ['models', 'auth', 'list', '--provider', provider, '--json', ...agentArgs];
  const profiles = parseJsonOutput(await runOrFail(ctx, listArgs, failedAt))?.profiles;
  if (!Array.isArray(profiles)) throw failedAt('读不出账户列表', listArgs);
  const members = profiles.filter((p) => p?.type === 'oauth').map((p) => p.id);
  const others = profiles.filter((p) => p?.type !== 'oauth').map((p) => p.id);
  if (members.length === 0) throw failedAt(`没有找到${service.label}的登录记录`, listArgs);

  if (others.length === 0) return;

  const setArgs = ['models', 'auth', 'order', 'set', '--provider', provider, ...agentArgs, ...members];
  await runOrFail(ctx, setArgs, failedAt);
  const getArgs = ['models', 'auth', 'order', 'get', '--provider', provider, '--json', ...agentArgs];
  const order = parseJsonOutput(await runOrFail(ctx, getArgs, failedAt))?.order;
  if (!Array.isArray(order) || order.join('\n') !== members.join('\n')) {
    throw failedAt(`保存后读回的账户顺序：${Array.isArray(order) ? order.join('、') : '未设置'}`, getArgs);
  }
  ctx.io.log(
    `${service.vendor} 现在只用${service.label}登录，不再自动用按量付费的密钥（${others.join('、')}）。` +
      `想恢复，运行 openclaw models auth order clear --provider ${provider}${agentId ? ` --agent ${agentId}` : ''}。`
  );
  // 对话里用 /model …@账户 手动选定的账户不受账户顺序影响，OpenClaw 也没有命令能从外面清掉，只能在那个对话里改。
  ctx.io.log(
    `如果你以前在某个对话里手动选过按量付费的密钥（/model …@${others[0]}），那个对话还会用它：` +
      `在那个对话里发 /model ${service.fallbackModel}@${members[0]} -s 切回会员。`
  );
}

// 在菜单里选了哪家，就把主模型换成这家推荐的模型：onboard 会保留原来的主模型，
// 而同一家的旧模型可能只能走按量付费的密钥（例如 openai/gpt-5.6），所以前缀相同也要换。
async function usePrimaryFrom(ctx, step, service) {
  const target = service.fallbackModel;
  const failedAt = (rawOutput, args = ['config', 'patch', '--stdin']) =>
    new SetupStepError({
      step,
      command: formatCommand(ctx.bin, args),
      rawOutput,
      hint: `已登录${service.label}，但没能把主模型换成 ${target}。${RETRY_SETUP_HINT}`,
    });
  const primary = await readPrimaryModel(ctx, step);
  const agent = await readMainAgent(ctx, step);
  const agentStale = Boolean(agent?.path) && agent.primary !== target;
  const patch = {};
  if (primary !== target) setNestedPath(patch, 'agents.defaults.model.primary', target);
  if (agentStale) setNestedPath(patch, agent.path, target);

  if (Object.keys(patch).length) {
    const result = await ctx.exec(ctx.bin, ['config', 'patch', '--stdin'], {
      stdio: 'pipe',
      input: `${JSON.stringify(patch, null, 2)}\n`,
    });
    if (result?.error || result?.status !== 0) throw failedAt(collectRawOutput(result));

    const afterPrimary = await readPrimaryModel(ctx, step);
    const afterAgent = agentStale ? await readMainAgent(ctx, step) : null;
    if (afterPrimary !== target || (afterAgent && afterAgent.primary !== target)) {
      throw failedAt(
        `保存后读回：默认主模型 ${afterPrimary || '未设置'}${afterAgent ? `，助手 ${afterAgent.id} 的模型 ${afterAgent.primary ?? '未设置'}` : ''}`
      );
    }
    if (primary !== target) ctx.io.log(`主模型已换成 ${target}（原来是 ${primary || '未设置'}）。`);
    if (agentStale) ctx.io.log(`助手 ${agent.id} 单独设的模型也换成了 ${target}（原来是 ${agent.primary}）。`);
  }

  await useSubscriptionOnly(ctx, step, service, agent?.id, failedAt);
}

async function loginExtraServices(ctx, selectedIndex) {
  const indexes = await askUntilValid(ctx, buildExtraLoginPrompt(selectedIndex), (text) =>
    parseExtraChoices(text, selectedIndex)
  );
  if (indexes.length === 0) return [];

  let installedIds = null;
  const list = await ctx.exec(ctx.bin, ['plugins', 'list', '--json'], { stdio: 'pipe' });
  if (!list?.error && list?.status === 0) {
    try {
      installedIds = extractInstalledPluginIds(list.stdout);
    } catch {
      installedIds = null;
    }
  }

  const loggedIn = [];
  for (const index of indexes) {
    const service = MODEL_SERVICES[index];
    if (service.plugin) {
      const already = installedIds?.has(service.pluginId) === true;
      if (!already) {
        const installArgs = ['plugins', 'install', `npm:${service.plugin}`];
        const npmEnv = buildNpmPluginInstallEnv(ctx.env, ctx.systemProxyExceptions);
        const installResult = await ctx.exec(
          ctx.bin,
          installArgs,
          npmEnv ? { stdio: 'inherit', env: npmEnv } : { stdio: 'inherit' }
        );
        if (installResult?.error || installResult?.status !== 0) {
          ctx.io.log(`${service.label} 没能装上扩展，先跳过这家。`);
          continue;
        }
        installedIds?.add(service.pluginId);
      }
    }
    const keyFound = await findConfiguredApiKey(ctx, '第 4/11 步：登录备用模型服务', service);
    if (keyFound) {
      ctx.io.log(
        `配置里直接填着 ${service.vendor} 按量付费的密钥或连接（${keyFound.keyPaths.join('、')}），登录${service.label}会改掉它，先跳过这家。` +
          apiKeyRemovalHint(service, keyFound.keyPaths) +
          '。'
      );
      continue;
    }
    const loginResult = await ctx.exec(ctx.bin, service.loginArgs, { stdio: 'inherit' });
    if (loginResult?.error || loginResult?.status !== 0) {
      ctx.io.log(`${service.label} 没有登录成功，先跳过这家。`);
      continue;
    }
    loggedIn.push(service.id);
  }
  return loggedIn;
}

export async function stepRunOnboard(options = {}) {
  const ctx = normalizeContext(options);
  const step = '第 4/11 步：选模型服务并登录';
  ctx.io.log(`${step}...`);

  if (ctx.dryRun) {
    logDryRun(ctx, ['config', 'get', 'agents.defaults.model.primary'], '读取当前主模型，决定默认选项');
    for (const service of MODEL_SERVICES) {
      logDryRun(ctx, onboardLoginArgs(service), `若选择 ${service.label}`);
    }
    logDryRun(ctx, FULL_LIST_ONBOARD_ARGS, '若选择其他（打开 OpenClaw 完整列表）');
    for (const service of MODEL_SERVICES) {
      if (service.plugin) {
        logDryRun(
          ctx,
          ['plugins', 'install', `npm:${service.plugin}`],
          `若再登录 ${service.label} 且扩展未安装`
        );
      }
      logDryRun(ctx, service.loginArgs, `若再登录 ${service.label} 做备用`);
    }
    return { ok: true, dryRun: true };
  }

  let selectedIndex = -1;
  while (true) {
    const primary = await readPrimaryModel(ctx, step);
    const choice = await askUntilValid(ctx, buildModelServicePrompt(primary), (text) =>
      parseModelChoice(text, Boolean(primary))
    );
    if (choice === '0') {
      ctx.io.log('保持现在的模型设置。');
      const extra = await loginExtraServices(ctx, -1);
      return { ok: true, serviceIndex: -1, kept: true, extra };
    }

    if (choice !== OTHER_CHOICE) await rejectConfiguredApiKey(ctx, step, MODEL_SERVICES[Number(choice) - 1]);
    const args =
      choice === OTHER_CHOICE
        ? FULL_LIST_ONBOARD_ARGS
        : onboardLoginArgs(MODEL_SERVICES[Number(choice) - 1]);
    const npmEnv = buildNpmPluginInstallEnv(ctx.env, ctx.systemProxyExceptions);
    const result = await ctx.exec(
      ctx.bin,
      args,
      npmEnv ? { stdio: 'inherit', env: npmEnv } : { stdio: 'inherit' }
    );
    if (result?.error || result?.status !== 0) {
      ctx.io.log('这家没有登录成功');
      const again = await askUntilValid(ctx, RETRY_ONBOARD_PROMPT, parseYesDefault);
      if (!again) {
        throw new SetupStepError({
          step,
          command: formatCommand(ctx.bin, args),
          rawOutput: collectRawOutput(result),
          hint: RETRY_SETUP_HINT,
        });
      }
      continue;
    }
    selectedIndex = choice === OTHER_CHOICE ? -1 : Number(choice) - 1;
    if (selectedIndex >= 0) await usePrimaryFrom(ctx, step, MODEL_SERVICES[selectedIndex]);
    break;
  }

  const extra = await loginExtraServices(ctx, selectedIndex);
  return { ok: true, serviceIndex: selectedIndex, extra };
}

export async function stepMigrateLegacy(options = {}) {
  const ctx = normalizeContext(options);
  ctx.io.log('第 5/11 步：检查是否有旧版 Vivic 资料需要搬家...');

  if (ctx.dryRun) {
    logDryRun(ctx, ['config', 'file'], '若发现 ~/.vivicloud，检查状态目录迁移记录');
    logDryRun(ctx, ['gateway', 'status', '--json'], '若用户同意搬家，检查网关是否在运行');
    logDryRun(ctx, ['gateway', 'stop'], '若网关正在运行则先停止');
    logDryRun(ctx, ['migrate', 'vivicloud'], '仅在发现旧版资料且用户同意时执行');
    return { ok: true, dryRun: true };
  }

  if (!ctx.hasLegacyData()) {
    ctx.io.log('未发现旧版 Vivic 资料目录，跳过。');
    return { ok: true, skipped: true, reason: 'no-legacy-data' };
  }

  const stateDir = await resolveOpenClawStateDir(ctx);
  if (ctx.hasMigrateReceipts(stateDir)) {
    ctx.io.log('旧版 Vivic 资料已搬过，跳过。');
    return { ok: true, skipped: true, reason: 'already-migrated' };
  }

  const answer = await ctx.confirm(LEGACY_MIGRATE_CONFIRM_PROMPT);
  const normalized = String(answer ?? '').trim().toLowerCase();
  if (normalized !== 'y' && normalized !== 'yes') {
    ctx.io.log(`已跳过旧版资料搬家。可以以后再运行 ${ctx.bin} migrate vivicloud。`);
    return { ok: true, skipped: true, reason: 'declined' };
  }

  // 若网关正在运行，先停止再迁移
  const statusResult = await ctx.exec(ctx.bin, ['gateway', 'status', '--json'], { stdio: 'pipe' });
  let running = false;
  let statusData = null;
  if (!statusResult?.error && (statusResult.stdout ?? '').trim()) {
    try {
      statusData = JSON.parse(statusResult.stdout.trim());
      running = isGatewayRunning(statusData);
    } catch {
      running = false;
    }
  }

  // 前台运行的网关（终端里的 gateway run）向导停掉后无法替用户重新启动，交给用户停、再重跑向导
  if (running && isForegroundOnlyGateway(statusData)) {
    ctx.io.log(
      `网关正在另一个终端窗口里运行，向导没法替你停下再启动。请先在那个窗口按 Ctrl+C 停掉网关，再重新运行安装命令（${INSTALL_COMMAND}），就会搬入旧版资料。`
    );
    return { ok: true, migrated: false, skipped: true, reason: 'foreground-gateway', stoppedGateway: false };
  }

  let stoppedGateway = false;
  if (running) {
    ctx.io.log('正在暂停 OpenClaw 网关以搬入旧版资料...');
    const stopResult = await ctx.exec(ctx.bin, ['gateway', 'stop'], { stdio: 'inherit' });
    if (stopResult?.error || stopResult?.status !== 0) {
      const rawOutput = collectRawOutput(stopResult);
      ctx.io.log(`网关没能停下，可以以后再运行 ${ctx.bin} migrate vivicloud`);
      if (rawOutput) ctx.io.log(rawOutput);
      return { ok: true, migrated: false, failed: true, stoppedGateway: false, rawOutput };
    }

    const recheckResult = await ctx.exec(ctx.bin, ['gateway', 'status', '--json'], { stdio: 'pipe' });
    let stillRunning = false;
    if (recheckResult?.error) {
      stillRunning = true;
    } else if ((recheckResult?.stdout ?? '').trim()) {
      try {
        stillRunning = isGatewayRuntimeRunning(JSON.parse(recheckResult.stdout.trim()));
      } catch {
        stillRunning = true;
      }
    } else if (recheckResult?.status !== 0) {
      const combined = collectRawOutput(recheckResult);
      stillRunning = !/not running|stopped|inactive|not installed|not_installed|未运行|已停止/i.test(combined);
    }

    if (stillRunning) {
      ctx.io.log(`网关没能停下，可以以后再运行 ${ctx.bin} migrate vivicloud`);
      return { ok: true, migrated: false, failed: true, stoppedGateway: false };
    }
    stoppedGateway = true;
  }

  const migrateResult = await ctx.exec(ctx.bin, ['migrate', 'vivicloud'], { stdio: 'inherit' });
  if (migrateResult?.error || migrateResult?.status !== 0) {
    const rawOutput = collectRawOutput(migrateResult);
    ctx.io.log(`旧版资料搬家未完成，可以以后再运行 ${ctx.bin} migrate vivicloud`);
    if (rawOutput) ctx.io.log(rawOutput);
    return { ok: true, migrated: false, failed: true, stoppedGateway, rawOutput };
  }

  ctx.io.log('旧版 Vivic 资料搬家完成。');
  return { ok: true, migrated: true, stoppedGateway };
}

export async function stepApplyDefaults(options = {}) {
  const ctx = normalizeContext(options);
  const step = '第 6/11 步：写入 Vivic 默认设置';
  ctx.io.log('第 6/11 步：检查并补齐 Vivic 默认设置与网关认证...');

  if (ctx.dryRun) {
    logDryRun(ctx, ['config', 'patch', '--stdin', '--dry-run'], '只补齐 onboard 前尚未设置的默认项');
    logDryRun(ctx, ['config', 'patch', '--stdin'], '只补齐 onboard 前尚未设置的默认项');
    logDryRun(ctx, ['config', 'get', 'gateway.auth.token', '--json']);
    logDryRun(ctx, ['config', 'get', 'gateway.auth.password', '--json']);
    logDryRun(ctx, ['config', 'patch', '--stdin', '--dry-run'], '仅在无有效凭据时写入随机 token');
    logDryRun(ctx, ['config', 'patch', '--stdin'], '仅在无有效凭据时写入随机 token');
    return { ok: true, dryRun: true };
  }

  // 1. 按 onboard 前快照判断哪些路径是用户已设过的；onboard 前未设置的统一写入 Vivic 默认值
  const preOnboardDefaults =
    options.preOnboardDefaults instanceof Set
      ? options.preOnboardDefaults
      : await snapshotPreOnboardDefaults(options);

  // 引导里选了 Tailscale Serve/Funnel 时 OpenClaw 要求网关只监听本机，保留引导结果
  const tailscale = await readConfigJson(ctx, `${step}（读取 gateway.tailscale.mode）`, 'gateway.tailscale.mode');
  const tailscaleMode = typeof tailscale.value === 'string' ? tailscale.value.toLowerCase() : '';
  const keepBind = tailscaleMode === 'serve' || tailscaleMode === 'funnel';

  const defaultsPatch = {};
  const missingPaths = [];
  for (const [configPath, defaultValue] of DEFAULT_CONFIG_ENTRIES) {
    if (keepBind && configPath === 'gateway.bind') continue;
    if (!preOnboardDefaults.has(configPath)) {
      setNestedPath(defaultsPatch, configPath, defaultValue);
      missingPaths.push(configPath);
    }
  }

  let appliedDefaults = false;
  if (missingPaths.length === 0) {
    ctx.io.log('Vivic 默认设置均已存在，跳过。');
  } else {
    const patchJson = `${JSON.stringify(defaultsPatch, null, 2)}\n`;
    await execOrThrow(ctx, {
      step: `${step}（校验默认配置补丁）`,
      args: ['config', 'patch', '--stdin', '--dry-run'],
      input: patchJson,
      stdio: 'pipe',
    });
    await execOrThrow(ctx, {
      step: `${step}（写入默认配置补丁）`,
      args: ['config', 'patch', '--stdin'],
      input: patchJson,
      stdio: 'pipe',
    });
    appliedDefaults = true;
  }

  // 2. 认证：环境变量或配置文件已有有效凭据就跳过，否则通过 stdin 一次写入 mode=token 和随机令牌
  const hasEnvCredential =
    Boolean(ctx.env?.OPENCLAW_GATEWAY_TOKEN?.trim()) ||
    Boolean(ctx.env?.OPENCLAW_GATEWAY_PASSWORD?.trim());

  let hasConfiguredCredential = hasEnvCredential;
  if (!hasConfiguredCredential) {
    const tokenRes = await readConfigJson(ctx, `${step}（读取 gateway.auth.token）`, 'gateway.auth.token');
    if (tokenRes.found && hasNonEmptyCredentialValue(tokenRes.value)) {
      hasConfiguredCredential = true;
    }
  }
  if (!hasConfiguredCredential) {
    const passwordRes = await readConfigJson(ctx, `${step}（读取 gateway.auth.password）`, 'gateway.auth.password');
    if (passwordRes.found && hasNonEmptyCredentialValue(passwordRes.value)) {
      hasConfiguredCredential = true;
    }
  }

  let generatedAuth = false;
  if (hasConfiguredCredential) {
    ctx.io.log('检测到已有网关认证凭据，保留现有设置。');
  } else {
    const token = ctx.generateToken();
    const authPatchJson = `${JSON.stringify({ gateway: { auth: { mode: 'token', token } } }, null, 2)}\n`;
    await execOrThrow(ctx, {
      step: `${step}（校验网关认证补丁）`,
      args: ['config', 'patch', '--stdin', '--dry-run'],
      input: authPatchJson,
      stdio: 'pipe',
      redactSecrets: [token],
    });
    await execOrThrow(ctx, {
      step: `${step}（写入网关访问令牌）`,
      args: ['config', 'patch', '--stdin'],
      input: authPatchJson,
      stdio: 'pipe',
      redactSecrets: [token],
    });
    ctx.io.log('已为网关生成随机访问令牌并启用令牌认证。');
    generatedAuth = true;
  }

  return { ok: true, appliedDefaults, missingPaths, generatedAuth };
}

export async function stepConfigureTimezone(options = {}) {
  const ctx = normalizeContext(options);
  const step = '第 7/11 步：设置默认时区';
  ctx.io.log('第 7/11 步：检查用户时区设置...');

  const resolvedTz = ctx.getTimeZone();

  if (ctx.dryRun) {
    logDryRun(ctx, ['config', 'get', 'agents.defaults.userTimezone']);
    if (resolvedTz) {
      logDryRun(ctx, ['config', 'set', 'agents.defaults.userTimezone', resolvedTz], '仅在未设置时');
    }
    return { ok: true, dryRun: true };
  }

  const current = await readConfigScalar(ctx, step, 'agents.defaults.userTimezone');
  if (current.found && typeof current.value === 'string' && current.value.trim()) {
    ctx.io.log(`用户时区已设为 ${current.value}，跳过。`);
    return { ok: true, skipped: true, timezone: current.value };
  }

  if (!resolvedTz) {
    ctx.io.log('未能获取系统时区，跳过时区设置。');
    return { ok: true, skipped: true };
  }

  await execOrThrow(ctx, {
    step,
    args: ['config', 'set', 'agents.defaults.userTimezone', resolvedTz],
    stdio: 'pipe',
  });
  ctx.io.log(`已将默认时区设为 ${resolvedTz}。`);
  return { ok: true, skipped: false, timezone: resolvedTz };
}

export async function stepConfigureModels(options = {}) {
  const ctx = normalizeContext(options);
  const step = '第 8/11 步：设置默认模型组合';
  ctx.io.log('第 8/11 步：检查是否需要设置默认的 OpenAI 模型组合...');

  if (ctx.dryRun) {
    logDryRun(ctx, ['config', 'get', 'agents.defaults.model.primary']);
    logDryRun(ctx, ['config', 'get', 'agents.defaults.subagents.model']);
    logDryRun(ctx, ['config', 'get', 'agents.defaults.utilityModel']);
    logDryRun(
      ctx,
      ['config', 'patch', '--stdin'],
      '仅在主模型为 openai/ 开头且未设置子代理和辅助模型时，整组写入推荐模型'
    );
    return { ok: true, dryRun: true };
  }

  if (options.keepModels) {
    ctx.io.log('第 4 步选了保持现在的设置，不改模型组合。');
    return { ok: true, skipped: true };
  }

  const primaryRes = await readConfigScalar(ctx, step, 'agents.defaults.model.primary');
  const primary = typeof primaryRes.value === 'string' ? primaryRes.value : '';

  if (!primary.startsWith('openai/')) {
    ctx.io.log(`当前主模型不是 OpenAI（${primary || '未设置'}），保留现有模型设置。`);
    return { ok: true, skipped: true };
  }

  const subagentsRes = await readConfigScalar(ctx, step, 'agents.defaults.subagents.model');
  const utilityRes = await readConfigScalar(ctx, step, 'agents.defaults.utilityModel');

  if (subagentsRes.found || utilityRes.found) {
    ctx.io.log('子代理模型或辅助模型已配置，保留现有模型设置。');
    return { ok: true, skipped: true };
  }

  const modelPatch = {
    agents: {
      defaults: {
        model: {
          primary: DEFAULT_OPENAI_MODELS.primary,
        },
        subagents: {
          model: { primary: DEFAULT_OPENAI_MODELS.subagents },
        },
        utilityModel: { primary: DEFAULT_OPENAI_MODELS.utility },
      },
    },
  };
  const patchJson = `${JSON.stringify(modelPatch, null, 2)}\n`;

  const result = await ctx.exec(ctx.bin, ['config', 'patch', '--stdin'], {
    stdio: 'pipe',
    input: patchJson,
  });
  if (result?.error || result?.status !== 0) {
    const rawOutput = collectRawOutput(result);
    ctx.io.log('没能设置推荐模型组合，保留你在引导流程里选的模型');
    if (rawOutput) {
      ctx.io.log(rawOutput);
    }
    return { ok: true, skipped: false, partialError: true, rawOutput };
  }

  ctx.io.log(
    `已设置默认模型组合（主模型 ${DEFAULT_OPENAI_MODELS.primary}、子代理 ${DEFAULT_OPENAI_MODELS.subagents}、辅助模型 ${DEFAULT_OPENAI_MODELS.utility}）。`
  );
  return { ok: true, skipped: false };
}

export async function stepConfigureFallbacks(options = {}) {
  const ctx = normalizeContext(options);
  const step = '第 9/11 步：设置默认备用模型';
  ctx.io.log(step);

  const listArgs = ['models', 'list', '--all', '--json'];
  const patchArgs = ['config', 'patch', '--stdin'];
  const chatPath = 'agents.defaults.model';
  const modelPaths = [chatPath, 'agents.defaults.subagents.model', 'agents.defaults.utilityModel'];
  if (ctx.dryRun) {
    logDryRun(ctx, listArgs);
    for (const path of modelPaths) logDryRun(ctx, ['config', 'get', path, '--json']);
    logDryRun(ctx, patchArgs, '仅在需要补齐备用模型时');
    return { ok: true, dryRun: true };
  }

  // 以 OpenClaw 自己判定的「可用」为准：涵盖登录记录和环境变量凭据，写入时也不会被模型校验拒绝。
  let available;
  try {
    const list = await execOrThrow(ctx, { step, args: listArgs });
    const entries = JSON.parse(list.stdout).models;
    available = new Set(entries.filter((entry) => entry?.available === true).map((entry) => entry.key));
  } catch {
    ctx.io.log('没能读取已登录的模型服务，跳过备用模型设置');
    return { ok: true, skipped: true };
  }
  const providerModels = Object.values(FALLBACK_MODEL_BY_PROVIDER).filter((model) => available.has(model));

  const models = new Map();
  try {
    for (const path of modelPaths) {
      const { value } = await readConfigJson(ctx, step, path);
      // 字符串写法可能是环境变量引用，改写会把它写死，只给对象写法补备用列表。
      models.set(path, value && typeof value === 'object' && !Array.isArray(value) ? value : undefined);
    }
  } catch {
    ctx.io.log('没能读取现有模型设置，跳过备用模型设置');
    return { ok: true, partialError: true };
  }

  const chatPrimary = models.get(chatPath)?.primary;
  const patch = {};
  let firstFallbacks;
  for (const [path, model] of models) {
    const primary = model?.primary;
    if (Array.isArray(model?.fallbacks) || !primary) continue;
    const candidates = path === chatPath ? providerModels : [chatPrimary, ...providerModels];
    const fallbacks = [...new Set(candidates.filter((key) => key && key !== primary))];
    if (!fallbacks.length) continue;
    setNestedPath(patch, path, { fallbacks });
    firstFallbacks ??= fallbacks;
  }
  const keptChat = models.get(chatPath)?.fallbacks;
  if (Array.isArray(keptChat)) {
    ctx.io.log(
      `保留你原来设好的备用顺序：${keptChat.length ? keptChat.join('、') : '不用备用'}。刚登录的服务不会自动加进去，要用的话在 OpenClaw 设置里改。`
    );
  }
  if (!firstFallbacks) return { ok: true, skipped: true };

  try {
    await execOrThrow(ctx, { step, args: patchArgs, input: JSON.stringify(patch) });
  } catch {
    ctx.io.log('没能设置备用模型，继续安装');
    return { ok: true, partialError: true };
  }
  ctx.io.log(`已设置备用模型：额度用完时依次换 ${firstFallbacks.join('、')}。`);
  return { ok: true, skipped: false };
}

const GATEWAY_START_ATTEMPTS = 3;

export async function stepRestartGateway(options = {}) {
  const ctx = normalizeContext(options);
  const step = '第 10/11 步：重启 OpenClaw 网关';
  ctx.io.log('第 10/11 步：重启 OpenClaw 网关，让刚才的设置生效...');

  if (ctx.dryRun) {
    logDryRun(ctx, ['gateway', 'status', '--json']);
    logDryRun(ctx, ['gateway', 'restart', '--wait', '30s'], '若网关已安装为后台服务');
    logDryRun(ctx, ['gateway', 'install'], '若网关没装成后台服务、也没在终端里运行');
    return { ok: true, dryRun: true };
  }

  const statusArgs = ['gateway', 'status', '--json'];
  const statusResult = await ctx.exec(ctx.bin, statusArgs, { stdio: 'pipe' });
  if (statusResult?.error) {
    throw new SetupStepError({
      step,
      command: formatCommand(ctx.bin, statusArgs),
      rawOutput: collectRawOutput(statusResult),
      exitCode: 1,
    });
  }

  let installed = false;
  let statusData = null;
  const trimmedStdout = (statusResult.stdout ?? '').trim();
  if (trimmedStdout) {
    try {
      const parsed = JSON.parse(trimmedStdout);
      statusData = parsed;
      installed = isGatewayServiceInstalled(parsed);
    } catch {
      if (statusResult.status !== 0) {
        const combined = collectRawOutput(statusResult);
        if (/not installed|not_installed|uninstalled|no service|未安装/i.test(combined)) {
          installed = false;
        } else {
          throw new SetupStepError({
            step,
            command: formatCommand(ctx.bin, statusArgs),
            rawOutput: combined,
            exitCode: statusResult.status || 1,
          });
        }
      } else {
        throw new SetupStepError({
          step,
          command: formatCommand(ctx.bin, statusArgs),
          rawOutput: trimmedStdout,
        });
      }
    }
  } else if (statusResult.status !== 0) {
    const combined = collectRawOutput(statusResult);
    if (/not installed|not_installed|uninstalled|no service|未安装/i.test(combined)) {
      installed = false;
    } else {
      throw new SetupStepError({
        step,
        command: formatCommand(ctx.bin, statusArgs),
        rawOutput: combined,
        exitCode: statusResult.status || 1,
      });
    }
  }

  if (!installed && !options.stoppedGateway) {
    // 在终端里运行的网关会自动按新设置重启，不另装后台服务，免得两个网关抢端口
    let running = isGatewayRuntimeRunning(statusData);
    // 网关要用只在终端里的变量时，提示用户在设好这些变量的终端里启动，不建议装后台服务
    let terminalVars = [];
    let unsure = false;
    if (!running) {
      const check = await canAutoInstallGateway(ctx, statusData);
      terminalVars = check.terminalVars;
      unsure = check.unsure === true;
      if (check.ok && (await installGatewayService(ctx, statusArgs))) {
        ctx.io.log('已把 OpenClaw 网关装成后台服务并启动，以后开机会自动运行。');
        return { ok: true, restarted: true, serviceInstalled: true };
      }
    }
    if (terminalVars.length === 0 && !unsure) {
      ctx.io.log(
        `检测到 OpenClaw 网关尚未安装为系统服务，本次先跳过重启。如需开机自动运行，请执行：${ctx.bin} gateway install`
      );
    }
    const startHint =
      terminalVars.length > 0
        ? `请新开一个终端窗口，先按你平时的方式设好 ${terminalVars.join('、')}，再运行 ${ctx.bin} gateway run`
        : unsure
          ? `请新开一个终端窗口，网关密码、令牌或代理如果用到环境变量，先按你平时的方式设好，再运行 ${ctx.bin} gateway run`
          : `请在另一个终端窗口运行 ${ctx.bin} gateway run`;
    // 自动安装没成功时，请用户先在终端启动，确认能连上再出配对码
    for (let attempt = 0; !running && attempt < GATEWAY_START_ATTEMPTS; attempt++) {
      await ctx.confirm(`网关现在没有运行。${startHint}，看到网关启动后回到这里按回车继续：`);
      const recheck = await ctx.exec(ctx.bin, statusArgs, { stdio: 'pipe' });
      try {
        running = isGatewayRuntimeRunning(JSON.parse((recheck?.stdout ?? '').trim()));
      } catch {
        running = false;
      }
    }
    if (!running) {
      throw new SetupStepError({
        step,
        command: formatCommand(ctx.bin, ['gateway', 'run']),
        rawOutput: '网关一直没有运行，没法生成配对码。',
        hint: `${startHint.replace(/^请/, '')}，网关启动后再重新运行安装命令（${INSTALL_COMMAND}）。`,
      });
    }
    return { ok: true, restarted: false, serviceInstalled: false };
  }

  await execOrThrow(ctx, {
    step,
    args: ['gateway', 'restart', '--wait', '30s'],
    stdio: 'pipe',
  });
  ctx.io.log('OpenClaw 网关已重启就绪。');
  return { ok: true, restarted: true, serviceInstalled: true };
}

// 只有确定是全新电脑才自动装：系统里还没有服务文件（停掉的旧服务保留原来的定义和端口），
// 且网关密码、令牌、代理不是只放在当前终端里——后台服务读不到这些，装上也起不来或连不上模型。
const TERMINAL_ONLY_AUTH_ENV = ['OPENCLAW_GATEWAY_PASSWORD', 'OPENCLAW_GATEWAY_TOKEN'];
const TERMINAL_ONLY_PROXY_ENV = ['OPENCLAW_PROXY_URL', 'HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY'];
async function canAutoInstallGateway(ctx, statusData) {
  if (statusData?.service?.runtime?.missingUnit !== true) return { ok: false, terminalVars: [] };
  const sources = await ctx.readServiceEnvSources();
  if (sources.config === null) {
    ctx.io.log('读不懂 OpenClaw 配置文件（含它引用的分文件），没法确认后台服务能拿到网关密码和代理，所以不自动安装网关服务。');
    return { ok: false, terminalVars: [], unsure: true };
  }
  const config = sources.config ?? {};
  const env = ctx.env ?? {};
  const isSet = (name) => Boolean(env[name]?.trim?.() || env[name.toLowerCase()]?.trim?.());
  const terminalVars = TERMINAL_ONLY_AUTH_ENV.filter(isSet);
  const proxyUrl = config.proxy?.enabled !== false ? config.proxy?.proxyUrl : undefined;
  // 配置里已经写了代理（比如第 3 步按系统代理写入的），后台服务照样能联网
  if (!(typeof proxyUrl === 'string' && proxyUrl.trim())) terminalVars.push(...TERMINAL_ONLY_PROXY_ENV.filter(isSet));
  // 密码、令牌、代理引用的环境变量：只有在配置 env 段里写了值、且当前终端没设成别的值，后台和向导才拿到同一个值
  const configEnv = collectConfigEnv(config);
  for (const name of [config.gateway?.auth?.password, config.gateway?.auth?.token, proxyUrl].flatMap(envRefNames)) {
    const saved = configEnv[name.toUpperCase()];
    const terminal = env[name];
    const same = Boolean(saved) && (terminal === undefined || terminal === saved);
    if (!same && !terminalVars.includes(name)) terminalVars.push(name);
  }
  if (terminalVars.length > 0) {
    ctx.io.log(`网关要用环境变量 ${terminalVars.join('、')}，后台服务未必拿得到同样的值，所以不自动安装网关服务。`);
    return { ok: false, terminalVars };
  }
  return { ok: true, terminalVars: [] };
}

// 配置 env 段（env.vars 和 env 下的字符串项）会被后台服务带上；只认非空值
function collectConfigEnv(config) {
  const envConfig = config?.env;
  if (!envConfig || typeof envConfig !== 'object') return {};
  const out = {};
  const entries = [
    ...Object.entries(envConfig.vars ?? {}),
    ...Object.entries(envConfig).filter(([key]) => key !== 'shellEnv' && key !== 'vars'),
  ];
  for (const [key, value] of entries) {
    if (typeof value === 'string' && value.trim()) out[key.toUpperCase()] = value;
  }
  return out;
}

// 配置值引用的环境变量名：{source:"env",id}、整串 $VAR、串里的 ${VAR} 或 ${VAR:-默认值}
function envRefNames(value) {
  if (value && typeof value === 'object' && value.source === 'env' && typeof value.id === 'string') return [value.id];
  if (typeof value !== 'string') return [];
  const whole = /^\s*\$([A-Z][A-Z0-9_]*)\s*$/.exec(value);
  if (whole) return [whole[1]];
  return [...value.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-[^}]*)?\}/g)].map((m) => m[1]);
}

// 配置文件不存在 → config 为 undefined；存在但读不懂（含 $include 分文件读不到）→ null
function readServiceEnvSources(configFilePath) {
  let text;
  try {
    text = readFileSync(configFilePath, 'utf8');
  } catch (error) {
    return { config: error?.code === 'ENOENT' ? undefined : null };
  }
  try {
    return { config: resolveConfigIncludes(parseRawConfigText(text), dirname(configFilePath), 0) };
  } catch {
    return { config: null };
  }
}

// 照 OpenClaw 的规则展开 $include：路径相对所在文件，多个文件依次深合并（数组拼接），同级的其他键覆盖被引入的内容
const MAX_INCLUDE_DEPTH = 10;
function resolveConfigIncludes(value, baseDir, depth) {
  if (value === null) throw new Error('unreadable config');
  if (Array.isArray(value)) return value.map((item) => resolveConfigIncludes(item, baseDir, depth));
  if (!value || typeof value !== 'object') return value;
  const rest = {};
  for (const [key, child] of Object.entries(value)) {
    if (key !== '$include') rest[key] = resolveConfigIncludes(child, baseDir, depth);
  }
  if (!Object.hasOwn(value, '$include')) return rest;
  if (depth >= MAX_INCLUDE_DEPTH) throw new Error('include too deep');
  const items = Array.isArray(value.$include) ? value.$include : [value.$include];
  let included = {};
  for (const item of items) {
    if (typeof item !== 'string') throw new Error('bad include');
    const filePath = resolve(baseDir, item);
    const child = resolveConfigIncludes(parseRawConfigText(readFileSync(filePath, 'utf8')), dirname(filePath), depth + 1);
    included = items.length > 1 ? deepMergeConfig(included, child) : child;
  }
  return deepMergeConfig(included, rest);
}

function deepMergeConfig(target, source) {
  if (Array.isArray(target) && Array.isArray(source)) return [...target, ...source];
  const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
  if (!isObj(target) || !isObj(source)) return source;
  const out = { ...target };
  for (const [key, value] of Object.entries(source)) out[key] = key in out ? deepMergeConfig(out[key], value) : value;
  return out;
}

// 网关还没装成后台服务又没在运行：直接装上并启动（安装命令自带启动），等本机能连上它。
// 装不上或一直连不上就返回 false，退回让用户手动启动。
const GATEWAY_INSTALL_CHECKS = 15;
async function installGatewayService(ctx, statusArgs) {
  ctx.io.log('网关还没装成后台服务，正在安装并启动...');
  const result = await ctx.exec(ctx.bin, ['gateway', 'install'], { stdio: 'pipe' });
  if (result?.error || result?.status !== 0) {
    ctx.io.log(`自动安装网关服务没成功：${collectRawOutput(result).trim().slice(0, 300)}`);
    return false;
  }
  for (let check = 0; check < GATEWAY_INSTALL_CHECKS; check++) {
    const recheck = await ctx.exec(ctx.bin, statusArgs, { stdio: 'pipe' });
    try {
      // 进程起来不等于能用：要本机真连上，第 11 步才读得到设备列表和证书
      if (JSON.parse((recheck?.stdout ?? '').trim())?.rpc?.ok === true) return true;
    } catch {
      // 还没就绪，接着等
    }
    await ctx.sleep(2000);
  }
  return false;
}

export async function stepShowOwnerQr(options = {}) {
  const ctx = normalizeContext(options);
  const step = '第 11/11 步：生成手机配对码';
  ctx.io.log('第 11/11 步：检查已配对设备并生成手机配对二维码...');

  if (ctx.dryRun) {
    logDryRun(ctx, ['devices', 'list', '--json']);
    logDryRun(ctx, ['qr', '--json', '--no-ascii'], '若已有主人设备则自动改用 --limited');
    return { ok: true, dryRun: true };
  }

  const devicesArgs = ['devices', 'list', '--json'];
  const devicesResult = await execOrThrow(ctx, {
    step,
    args: devicesArgs,
    stdio: 'pipe',
  });

  let ownerExists = false;
  try {
    ownerExists = hasOwnerDevice(devicesResult.stdout);
  } catch {
    throw new SetupStepError({
      step,
      command: formatCommand(ctx.bin, devicesArgs),
      rawOutput: (devicesResult.stdout ?? '').trim(),
    });
  }

  if (ownerExists) {
    ctx.io.log('已经有主人设备了，这次给的是普通权限的码');
    const qr = await issueAndDisplayQr(ctx, { step, requestedLimited: true });
    return { ok: true, ownerExists: true, ...qr };
  }

  const qr = await issueAndDisplayQr(ctx, { step, requestedLimited: false });
  if (!qr.downgraded) {
    ctx.io.log('用 Vivic 手机 App 扫这个码。这台手机是主人设备，之后再加其他手机，新打开一个终端窗口运行 cd ~/Vivic && npm run pair。');
  }
  return { ok: true, ownerExists: false, ...qr };
}

export async function runSetup(options = {}) {
  const ctx = normalizeContext(options);
  const nodeCheck = versionTooOld(options.nodeVersion ?? process.versions.node, MIN_NODE_VERSION);
  if (nodeCheck.tooOld) {
    const err = new SetupStepError({
      step: '检查 Node.js 版本',
      hint: `当前 Node.js 是 ${nodeCheck.shown || '未知版本'}，需要 ${MIN_NODE_VERSION} 或更高。请到 https://nodejs.org 安装 Node.js 24，或重新运行安装命令（${INSTALL_COMMAND}）。`,
    });
    ctx.io.error(err.format());
    err.logged = true;
    throw err;
  }
  if (!ctx.dryRun && (!ctx.isStdinTTY || !ctx.isStdoutTTY)) {
    const err = new SetupStepError({
      step: '检查运行环境',
      hint: `安装向导要在终端里一步步回答问题，请直接在终端窗口里运行安装命令：${INSTALL_COMMAND}`,
    });
    ctx.io.error(err.format());
    err.logged = true;
    throw err;
  }

  const stepOptions = { ...options, ...ctx };
  try {
    await stepInstallDeps(stepOptions);
    const versionRes = await stepCheckVersion(stepOptions);
    if (versionRes?.bin) stepOptions.bin = versionRes.bin;
    await stepInstallPlugins(stepOptions);
    const preOnboardDefaults = await snapshotPreOnboardDefaults(stepOptions);
    const proxyRes = await configureSystemProxy(stepOptions);
    const onboardRes = await stepRunOnboard({
      ...stepOptions,
      systemProxyExceptions: proxyRes?.exceptions ?? [],
    });
    const migrateRes = await stepMigrateLegacy(stepOptions);
    await stepApplyDefaults({ ...stepOptions, preOnboardDefaults });
    await stepConfigureTimezone(stepOptions);
    await stepConfigureModels({ ...stepOptions, keepModels: Boolean(onboardRes?.kept) });
    await stepConfigureFallbacks(stepOptions);
    await stepRestartGateway({ ...stepOptions, stoppedGateway: Boolean(migrateRes?.stoppedGateway) });
    await stepShowOwnerQr(stepOptions);
    if (ctx.dryRun) {
      ctx.io.log('以上为演练模式（--dry-run），未实际执行任何命令。');
    }
    return { ok: true, dryRun: ctx.dryRun };
  } catch (err) {
    if (err instanceof SetupStepError && !err.logged) {
      ctx.io.error(err.format());
      err.logged = true;
    }
    throw err;
  }
}

export async function runPair(options = {}) {
  const ctx = normalizeContext(options);
  const step = '生成其他设备配对码';
  ctx.io.log('正在为其他手机生成受限配对二维码...');

  if (ctx.dryRun) {
    logDryRun(ctx, ['qr', '--limited', '--json', '--no-ascii']);
    ctx.io.log('以上为演练模式（--dry-run），未实际执行任何命令。');
    return { ok: true, dryRun: true };
  }

  try {
    const qr = await issueAndDisplayQr(ctx, {
      step,
      requestedLimited: true,
      hint: RETRY_PAIR_HINT,
    });
    if (qr.limited) {
      ctx.io.log('其他设备扫码，权限比主人设备少：不能改设置');
    }
    return { ok: true, dryRun: false, ...qr };
  } catch (err) {
    if (err instanceof SetupStepError && !err.logged) {
      ctx.io.error(err.format());
      err.logged = true;
    }
    throw err;
  }
}
