import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  accessSync,
  appendFileSync,
  copyFileSync,
  constants as fsConstants,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { createRequire } from 'node:module';
import { delimiter, dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { Writable } from 'node:stream';
import { atomicFile } from './files.mjs';
import { isInstallTrialEndpoint, isLoopbackSocket, OFFICIAL_VOICE_URL, resolveVoiceConnection } from '../../plugins/voice/src/trial-endpoint.js';
import {
  buildPublicUrl,
  checkRelayGatewayCompatibility,
  hasLoopbackTrustedProxy,
  isValidTunnelId,
  loadIdentityIfExists,
  readRelayStatus,
} from '../../plugins/relay/lib/identity.js';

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
  'plugins/relay',
  'plugins/maps',
  'plugins/home',
];
const DEFAULT_USER_TIMEZONE = 'Asia/Shanghai';
const RETIRED_PLUGINS = ['vivic-phone', 'vivic-migrate'];
const DEFAULT_PLUGIN_DENY = [
  'canvas', ...RETIRED_PLUGINS, 'cua-computer', 'github',
  'file-transfer', 'deep-research', 'skill-workshop', 'linux-node', 'geolocation', 'anthropic',
];
export const DEFAULT_CONFIG_ENTRIES = [
  ['gateway.bind', 'lan'],
  ['gateway.tls.enabled', true],
  ['gateway.tls.autoGenerate', true],
  ['plugins.entries.vivic-replies.hooks.allowConversationAccess', true],
  ['plugins.entries.vivic-home.hooks.allowConversationAccess', true],
  ['plugins.entries.canvas.enabled', false],
  ['plugins.deny', DEFAULT_PLUGIN_DENY],
  ['plugins.entries.memory-core.config.dreaming.enabled', false],
  ['agents.defaults.userTimezone', DEFAULT_USER_TIMEZONE],
  ['tools.deny', ['canvas']],
];
const TALK_DEFAULTS = {
  mode: 'realtime',
  provider: 'vivic',
  transport: 'gateway-relay',
  brain: 'agent-consult',
  consultRouting: 'provider-direct',
  providers: { vivic: {} },
};
const VOICE_STREAMING_PATH = 'plugins.entries.voice-call.config.streaming';
const DEVICE_PAIR_PUBLIC_URL_PATH = 'plugins.entries.device-pair.config.publicUrl';
const GATEWAY_TRUSTED_PROXIES_PATH = 'gateway.trustedProxies';
const RELAY_LOOPBACK_PROXIES = ['127.0.0.1', '::1'];
const SNAPSHOT_PATHS = [
  ...DEFAULT_CONFIG_ENTRIES.map(([path]) => path),
  'talk',
  'agents',
  VOICE_STREAMING_PATH,
  'tools.media',
  GATEWAY_TRUSTED_PROXIES_PATH,
];

export async function resolveRelayStateDir(ctx) {
  if (ctx.stateDir) return expandHome(ctx.stateDir, ctx.homeDir);
  try {
    const { resolveStateDir } = await import('openclaw/plugin-sdk/state-paths');
    const env = { ...ctx.env };
    if (!env.OPENCLAW_HOME && ctx.homeDir) env.OPENCLAW_HOME = ctx.homeDir;
    return resolveStateDir(env, () => ctx.homeDir);
  } catch {
    return resolve(ctx.homeDir, '.openclaw');
  }
}

async function resolveActiveRelayPublicUrl(ctx, step) {
  const relayStateDir = await resolveRelayStateDir(ctx);
  const status = readRelayStatus(relayStateDir);
  if (!status || status.connected !== true || !isValidTunnelId(status.tunnelId)) return null;
  if (typeof status.publicUrl !== 'string' || !/^wss:\/\/[^\s]+$/.test(status.publicUrl)) return null;
  const identity = loadIdentityIfExists(relayStateDir);
  if (!identity || identity.tunnelId !== status.tunnelId) return null;

  const tailscale = await readConfigJson(ctx, `${step}（检查 Tailscale）`, 'gateway.tailscale.mode');
  const tsMode = typeof tailscale.value === 'string' ? tailscale.value.toLowerCase() : '';
  if (tsMode === 'serve' || tsMode === 'funnel') return null;

  const customPublic = await readConfigJson(ctx, `${step}（检查自定义公网地址）`, DEVICE_PAIR_PUBLIC_URL_PATH);
  if (typeof customPublic.value === 'string' && customPublic.value.trim()) return null;

  const relayCfgRes = await readConfigJson(ctx, `${step}（检查远程中继配置）`, 'plugins.entries.vivic-relay.config');
  const relayCfg = relayCfgRes.value && typeof relayCfgRes.value === 'object' ? relayCfgRes.value : {};
  if (relayCfg.enabled === false) return null;

  const authModeRes = await readConfigJson(ctx, `${step}（检查认证模式）`, 'gateway.auth.mode');
  const insecureRes = await readConfigJson(ctx, `${step}（检查安全认证设置）`, 'gateway.controlUi.allowInsecureAuth');
  const proxiesRes = await readConfigJson(ctx, `${step}（检查受信任代理）`, GATEWAY_TRUSTED_PROXIES_PATH);
  const compat = checkRelayGatewayCompatibility({
    gateway: {
      auth: { mode: authModeRes.value },
      controlUi: { allowInsecureAuth: insecureRes.value === true },
      trustedProxies: proxiesRes.value,
    },
  });
  if (!compat.ok) return null;

  const explicitBase = typeof relayCfg.publicBaseUrl === 'string' ? relayCfg.publicBaseUrl.trim() : '';
  const resolvedPublicUrl = explicitBase ? buildPublicUrl(explicitBase, identity.tunnelId) : status.publicUrl;
  if (typeof resolvedPublicUrl !== 'string' || !/^wss:\/\/[^\s]+$/.test(resolvedPublicUrl)) return null;

  return resolvedPublicUrl;
}
const WORKSPACE_TEMPLATES = [
  ['IDENTITY.md', '# IDENTITY.md - Who Am I?', '_(pick something you like)_'],
  ['SOUL.md', '# SOUL.md - Who You Are', "_You're not a chatbot."],
  ['AGENTS.md', '# AGENTS.md - Your Workspace', 'Keep workspace conventions here.'],
  ['USER.md', '# USER.md - User Model', 'Store stable user preferences and profile facts'],
];
// 对照 2026.11.7 至 .13 的七个发布包。只有 AGENTS 和 USER 在 .10 改了正文。
const RELEASED_TEMPLATES = new Set([
  'dab3a7f72e9ff8a9188cdbac412b1489d63e7966dcd56f539efd016402113b8a',
  '58ad1695f7b327adeb3a0f4e7b1ee3d5d3eb1aa6e3b89e5006ca94876f30da43',
  'd1b9cea71ba4214fdd266b2b2a28adcada0489b2845858aaaae23eb4aaf4c981',
  'f1ca0312afae15dee389671c566cb25c11290ccc344f4a97d306f7d9af85a438',
  '46e0d8c937df7b104de97a23c58537292672654194879ca9f76b02075e022555',
  '258f2d17167a3d4574d7c540e89ff598a705504fc16b3b081ece1bcc508438a5',
]);
// 历史 Vivic 模板正文（无版本标记的 v1 及更早），按规范化全文 SHA-256 识别，命中即可安全升级。
const LEGACY_VIVIC_TEMPLATES = new Map([
  ['AGENTS.md', new Set([
    '43980b081e4d15ca2f4ff9dc83fccabe618cb9a06b7bc531af92f71acacc5c24',
    '813efba2547e8d06db1fc58f889e8155603bbc5a4b8e0e674749f4bb3ebceff4',
    '6f5944b87d18331487e9bfd4f5ffb89cf0b3e3aca8892324465aebaf91974383',
    '29ff972e32afd0e33ee330fe480e6905694e0db290114246393bc8a2cc61f085',
    'caf60b3f2807d6c19eebd1b4f37f7b55b517d50ebfa618c5ece32c2433987aa7',
  ])],
]);
const TEMPLATE_MARKER_RE = /<!--\s*vivic-template:\s*([\w-]+)\s+v(\d+)\s*-->/;

function vivicTemplateVersion(text) {
  const match = TEMPLATE_MARKER_RE.exec(text);
  return match ? Number(match[2]) : null;
}
export const DEFAULT_OPENAI_MODELS = {
  primary: 'openai/gpt-6.2-astra',
  subagents: 'openai/gpt-6.2-sol',
  utility: 'openai/gpt-6-luna',
};
export const FALLBACK_MODEL_BY_PROVIDER = Object.fromEntries(
  MODEL_SERVICES.map((service) => [service.id, service.fallbackModel])
);
export const PLUGIN_CAPABILITIES = {
  'vivic-space': '卡片与大屏：保存并同步卡片给手机和电视，提供大屏网页接口',
  'vivic-voice': '语音：提供实时语音对话',
  'vivic-replies': '回答卡片：读取对话内容，把回答整理成卡片',
  'vivic-relay': '远程中继：让手机在 4G、5G 或任意 Wi-Fi 下异地扫码配对并连接本机网关',
  'vivic-maps': '地图：查询地点、地址和出行路线',
  'vivic-home': '家庭电视：手机配对和遥控电视，向主人手机推送提醒',
};

export const INSTALL_COMMAND = 'curl -fsSL https://vivic.example.com/install | bash';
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
  constructor({ step, command = '', rawOutput = '', hint = RETRY_SETUP_HINT, exitCode = 1, redactSecrets = [] }) {
    super(redactText(step, redactSecrets));
    this.name = 'SetupStepError';
    this.step = this.message;
    this.command = redactText(command, redactSecrets);
    this.rawOutput = redactText(rawOutput, redactSecrets);
    this.hint = redactText(hint, redactSecrets);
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

// OpenClaw 配置文件是 JSON5；读不懂时返回 null。json5 要等第 1 步装完依赖才有，所以用到时才加载
export async function parseRawConfigText(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  const { default: JSON5 } = await import('json5');
  try {
    return JSON5.parse(text);
  } catch {
    return null;
  }
}

export async function parseRawProxyUrlFromConfigText(text) {
  const parsed = await parseRawConfigText(text);
  return typeof parsed?.proxy?.proxyUrl === 'string' && parsed.proxy.proxyUrl.trim()
    ? parsed.proxy.proxyUrl.trim()
    : null;
}

async function readRawProxyUrlFromFile(configFilePath) {
  try {
    return await parseRawProxyUrlFromConfigText(readFileSync(configFilePath, 'utf8'));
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

export function createSecretReader(input = process.stdin, output = process.stdout) {
  return async prompt => {
    const wasRaw = input.isRaw === true;
    const wasFlowing = input.readableFlowing === true;
    const muted = new Writable({ write(_chunk, _encoding, done) { done(); } });
    const rl = createInterface({ input, output: muted, terminal: Boolean(input.isTTY), historySize: 0 });
    try {
      return await new Promise((resolve, reject) => {
        rl.once('line', resolve);
        rl.once('SIGINT', () => resolve(''));
        rl.once('close', () => resolve(''));
        rl.once('error', reject);
        output.write(prompt);
      });
    } finally {
      rl.close();
      if (input.isTTY && wasRaw && !input.isRaw) input.setRawMode(true);
      if (wasFlowing && !input.destroyed) input.resume();
      muted.end();
      output.write('\n');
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
  const parsed = JSON.parse(jsonText);
  const paired = Array.isArray(parsed) ? parsed : parsed?.paired;
  if (!Array.isArray(paired)) throw new Error('无法读取已配对设备列表');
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
      // config patch errors can quote the input as JSON (e.g. keys containing a backslash).
      const json = JSON.stringify(secret).slice(1, -1);
      if (json !== secret) out = out.split(json).join('<已隐藏>');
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
  // 新版 OpenClaw 删掉的设置项会报 Unknown config path，删掉的项不可能生效，按未设置处理。
  return /\b(enoent|not found|not set|does not exist|no such|missing|undefined|unset)\b|unknown config path|未找到|未设置|不存在/i.test(text);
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
  const stateDir = options.stateDir;
  const configPath = options.configPath;
  const generateToken = options.generateToken ?? (() => randomBytes(32).toString('base64url'));
  const platform = options.platform ?? process.platform;
  const getSystemProxy = options.getSystemProxy ?? (() => detectMacSystemProxy());
  const systemProxyExceptions = Array.isArray(options.systemProxyExceptions) ? options.systemProxyExceptions : [];
  const ctx = {
    env,
    bin,
    npmBin,
    exec,
    fetch: options.fetch !== undefined ? options.fetch : options.exec ? null : globalThis.fetch,
    io,
    rootDir,
    homeDir,
    dryRun,
    yes,
    isStdinTTY,
    isStdoutTTY,
    confirm,
    readSecret: options.readSecret ?? options.confirm ?? createSecretReader(),
    sleep,
    isWritable,
    addToProfilePath,
    renderQr,
    hasNodeModules,
    stateDir,
    configPath,
    generateToken,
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
  let result;
  try { result = await ctx.exec(bin, args, execOpts); }
  catch (error) {
    if (!redactSecrets.length) throw error;
    result = { error, status: 1 };
  }
  const ok = !result?.error && result?.status === 0;
  if (!ok) {
    throw new SetupStepError({
      step,
      command: formatCommand(bin, displayArgs ?? args),
      rawOutput: collectRawOutput(result),
      redactSecrets,
      hint,
      exitCode: typeof result?.status === 'number' && result.status !== 0 ? result.status : 1,
    });
  }
  return result;
}

async function readConfigJson(ctx, step, configPath, redactSecrets = []) {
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
      redactSecrets,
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
      redactSecrets,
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

async function issueAndDisplayQr(ctx, { step, hint }) {
  const activeRelayUrl = await resolveActiveRelayPublicUrl(ctx, step);
  const args = ['qr', '--json', '--no-ascii'];
  if (activeRelayUrl) {
    args.push('--public-url', activeRelayUrl);
  }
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
  if (access !== 'full' || accessDowngraded) {
    throw new SetupStepError({ step, hint: '网关未签发主人权限的配对码。请检查网关已开启加密连接（gateway.tls），再运行 npm run pair。' });
  }
  const qrArt = await ctx.renderQr(setupCode, { type: 'terminal', small: true });
  if (qrArt) {
    ctx.io.log(qrArt.replace(/\n$/, ''));
  }
  ctx.io.log(`配对码：${setupCode}`);
  if (gatewayUrl) {
    ctx.io.log(`网关地址：${gatewayUrl}`);
  }
  ctx.io.log('权限：主人');
  return { setupCode, gatewayUrl, access };
}

export async function stepInstallDeps(options = {}) {
  const ctx = normalizeContext(options);
  const step = '第 1/10 步：安装插件运行所需的依赖';
  ctx.io.log('第 1/10 步：安装插件运行所需的依赖...');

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
  const step = '第 2/10 步：检查 OpenClaw 版本';
  ctx.io.log('第 2/10 步：检查 OpenClaw 是否已安装且版本符合要求...');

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
  const step = '第 3/10 步：安装 Vivic 插件';
  const plugins = options.plugins ?? readPluginManifests(ctx.rootDir);
  ctx.io.log(`第 3/10 步：检查并安装 Vivic 的 ${plugins.length} 个插件...`);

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

function canDefaultToVivic(realtime = {}) {
  const provider = realtime.provider?.trim().toLowerCase();
  if (provider) return provider === 'vivic';
  const providers = Object.keys(realtime.providers ?? {});
  if (providers.length) return providers.every((key) => key.trim().toLowerCase() === 'vivic');
  return !Object.entries(realtime).some(([key, value]) =>
    !['provider', 'providers'].includes(key) && value != null && (typeof value !== 'string' || value.trim()));
}

// Talk 的实时提供方、朗读提供方和转写分别解析。写入 realtime.mode 也会改变原有的转写选择。
async function readTalkDefaults(ctx, step, agents) {
  const { value: talk = {} } = await readConfigJson(ctx, step, 'talk');
  const realtime = talk.realtime ?? {};
  const { resolveActiveTalkProviderConfig } = await import('openclaw/plugin-sdk/talk-config-runtime');
  const others = (section) => [section?.provider, ...Object.keys(section?.providers ?? {})]
    .some((id) => id && id.trim().toLowerCase() !== 'vivic');
  const voices = [agents?.defaults?.voiceModel, findMainAgent(agents).entry?.voiceModel];
  if (talk.agentId) {
    const id = normalizeAgentId(talk.agentId);
    const roster = agents?.list ?? Object.entries(agents?.entries ?? {}).map(([id, entry]) => ({ ...entry, id }));
    voices.push(roster.find((agent) => normalizeAgentId(agent.id) === id)?.voiceModel);
  }
  const speech = resolveActiveTalkProviderConfig(talk)?.provider;
  if (!canDefaultToVivic(realtime) || (speech && speech.toLowerCase() !== 'vivic') ||
      (!speech && others(talk)) || (realtime.model && realtime.provider?.trim().toLowerCase() !== 'vivic') ||
      voices.some((voice) => [modelPrimary(voice), ...voice?.fallbacks ?? []].some((ref) => ref && providerOf(ref) !== 'vivic'))) {
    return { realtime, preserve: true };
  }
  const streaming = (await readConfigJson(ctx, step, VOICE_STREAMING_PATH)).value;
  if (others(streaming)) return { realtime, preserve: true };
  const media = (await readConfigJson(ctx, step, 'tools.media')).value;
  let fileTranscription = false;
  if (media?.audio?.enabled !== false && media?.models?.length) {
    const registry = await mediaProviderMetadata(ctx, step);
    fileTranscription = media.models.some((entry) => mediaEntryCapabilities(entry, registry).includes('audio') ||
      (!entry.capabilities?.length && registry.has(entry.provider) && !registry.get(entry.provider).capabilities));
  }
  return { realtime, preserve: Boolean(fileTranscription) };
}

// 在向导登录新账户之前，按原环境运行与 talk.catalog 相同的就绪选择。只输出提供方编号，
// 不建立语音会话。单独的进程使插件读取到当前安装使用的状态目录、环境变量和认证库。
const READ_ACTIVE_REALTIME_PROVIDER = `
const { captureRuntimeConfigAsyncReader } = await import('openclaw/plugin-sdk/runtime-config-snapshot');
const { resolveConfiguredRealtimeVoiceProviderAsync } = await import('openclaw/plugin-sdk/realtime-voice');
const cfg = await captureRuntimeConfigAsyncReader()();
try {
  const selected = await resolveConfiguredRealtimeVoiceProviderAsync({
    cfg, agentId: process.argv[1], providerConfigs: cfg.talk?.realtime?.providers ?? {}, surface: 'browser-session',
  });
  console.log(JSON.stringify({ provider: selected.provider.id }));
} catch (error) {
  if (!/not configured|no .*provider|not available/i.test(error.message)) throw error;
  console.log(JSON.stringify({ provider: null }));
}
`.trim();

export async function snapshotPreOnboardDefaults(options = {}) {
  const ctx = normalizeContext(options);
  const step = '读取引导前的已有配置';

  if (ctx.dryRun) {
    for (const configPath of SNAPSHOT_PATHS) {
      logDryRun(ctx, ['config', 'get', configPath, '--json'], '在 onboard 前记录已有设置');
    }
    return new Set();
  }

  const existingPaths = new Set();
  for (const [path] of DEFAULT_CONFIG_ENTRIES) {
    if ((await readConfigJson(ctx, step, path)).found) existingPaths.add(path);
  }
  const { value: agents } = await readConfigJson(ctx, step, 'agents');
  const { realtime, preserve } = await readTalkDefaults(ctx, step, agents);
  if (preserve) existingPaths.add('talk.realtime');
  else if (!realtime.provider?.trim() && !Object.keys(realtime.providers ?? {}).length) {
    const result = await ctx.exec(process.execPath, ['--input-type=module', '-e', READ_ACTIVE_REALTIME_PROVIDER, findMainAgent(agents).id], {
      cwd: ctx.rootDir, stdio: 'pipe', env: { ...ctx.env, OPENCLAW_OFFLINE: '1' },
    });
    // 在已有安装上无法确认运行状态时，保留它的 Talk 配置。
    const lastLine = result?.stdout?.trim().split(/\r?\n/).at(-1);
    const selection = parseJsonOutput({ stdout: lastLine });
    if (selection?.provider && selection.provider.toLowerCase() !== 'vivic') {
      existingPaths.add(`talk.realtime.providers.${providerOf(selection.provider)}`);
    }
    if ((selection?.provider && selection.provider.toLowerCase() !== 'vivic') ||
        ((!selection || result.status !== 0) && (agents || existingPaths.size))) existingPaths.add('talk.realtime');
  }
  for (const key of Object.keys(TALK_DEFAULTS)) {
    if (key !== 'providers' && realtime[key]?.trim()) existingPaths.add(`talk.realtime.${key}`);
  }
  if (providerSetting(realtime.providers, 'vivic')) existingPaths.add('talk.realtime.providers.vivic');
  if ((await readConfigJson(ctx, step, GATEWAY_TRUSTED_PROXIES_PATH)).found) {
    existingPaths.add(GATEWAY_TRUSTED_PROXIES_PATH);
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
function findMainAgent(agents) {
  const list = !agents?.entries && Array.isArray(agents?.list) ? agents.list : undefined;
  const entries = agents?.entries ?? Object.fromEntries((list ?? []).map((entry) => [entry.id, entry]));
  const ids = Object.keys(entries);
  const keyFor = (wanted) => ids.find((key) => normalizeAgentId(key) === normalizeAgentId(wanted));
  const systemId = agents?.defaults?.systemAgent?.agentId;
  const id =
    (typeof systemId === 'string' && systemId.trim() ? keyFor(systemId) : undefined) ??
    ids.find((key) => entries[key]?.default === true) ??
    (ids.length === 1 ? ids[0] : undefined) ??
    keyFor('main') ?? 'main';
  const position = list?.findIndex((entry) => entry.id === id);
  const index = position === -1 ? list.length : position;
  const path = list ? `agents.list[${index}]` : `agents.entries.${id}`;
  return { id, entry: Object.hasOwn(entries, id) ? entries[id] : undefined, path, list, index };
}

function modelPrimary(model) {
  return (typeof model === 'string' ? model : model?.primary)?.trim();
}

function patchMainAgent(patch, agent, path, value) {
  patch.agents ??= {};
  let entry;
  if (agent.list) {
    // config patch 替换整个数组，保留其他助手、顺序和当前助手的其余字段。
    patch.agents.list ??= structuredClone(agent.list);
    entry = patch.agents.list[agent.index] ??= { id: agent.id };
  } else {
    patch.agents.entries ??= { [agent.id]: {} };
    entry = patch.agents.entries[agent.id];
  }
  if (agent.list && value === null) {
    // 名单数组整体替换，其中的 null 不具备合并补丁的删除语义。
    const parts = path.split('.');
    const key = parts.pop();
    const parent = parts.reduce((obj, part) => obj?.[part], entry);
    if (parent) delete parent[key];
    return;
  }
  setNestedPath(entry, path, value);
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
  const agent = findMainAgent((await readConfigJson(ctx, step, 'agents')).value);
  const agentModel = agent.entry?.model;
  const agentPrimary = modelPrimary(agentModel);
  const agentStale = agentPrimary && agentPrimary !== target;
  const patch = {};
  if (primary !== target) setNestedPath(patch, 'agents.defaults.model.primary', target);
  if (agentStale) patchMainAgent(patch, agent, typeof agentModel === 'string' ? 'model' : 'model.primary', target);

  if (Object.keys(patch).length) {
    const result = await ctx.exec(ctx.bin, ['config', 'patch', '--stdin'], {
      stdio: 'pipe',
      input: `${JSON.stringify(patch, null, 2)}\n`,
    });
    if (result?.error || result?.status !== 0) throw failedAt(collectRawOutput(result));

    const afterPrimary = await readPrimaryModel(ctx, step);
    const afterAgent = agentStale ? findMainAgent((await readConfigJson(ctx, step, 'agents')).value) : null;
    const afterAgentPrimary = modelPrimary(afterAgent?.entry?.model);
    if (afterPrimary !== target || (afterAgent && afterAgentPrimary !== target)) {
      throw failedAt(
        `保存后读回：默认主模型 ${afterPrimary || '未设置'}${afterAgent ? `，助手 ${afterAgent.id} 的模型 ${afterAgentPrimary ?? '未设置'}` : ''}`
      );
    }
    if (primary !== target) ctx.io.log(`主模型已换成 ${target}（原来是 ${primary || '未设置'}）。`);
    if (agentStale) ctx.io.log(`助手 ${agent.id} 单独设的模型也换成了 ${target}（原来是 ${agentPrimary}）。`);
  }

  await useSubscriptionOnly(ctx, step, service, agent.entry ? agent.id : undefined, failedAt);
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
    const keyFound = await findConfiguredApiKey(ctx, '第 4/10 步：登录备用模型服务', service);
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

// 旧向导将 Ollama 写进默认清单。原版菜单在启动时读取它，必须在打开菜单前修正。
async function updateLegacyPluginDeny(ctx, step) {
  const { value: deny } = await readConfigJson(ctx, step, 'plugins.deny');
  if (!Array.isArray(deny) || !deny.includes('ollama')) return;
  const retired = deny.includes('vivic-phone') ? RETIRED_PLUGINS : [];
  const oldDefault = ['canvas', ...retired, 'cua-computer', 'github', 'ollama',
    'file-transfer', 'deep-research', 'skill-workshop', 'linux-node', 'geolocation'];
  if (deny.includes('anthropic')) oldDefault.push('anthropic');
  if (!isDeepStrictEqual(deny, oldDefault)) return;
  const updated = DEFAULT_PLUGIN_DENY.filter(id => id !== 'anthropic' || deny.includes(id));
  await execOrThrow(ctx, { step, args: ['config', 'patch', '--stdin'], input: JSON.stringify({plugins: {deny: updated}}) });
}

export async function stepRunOnboard(options = {}) {
  const ctx = normalizeContext(options);
  const step = '第 4/10 步：选模型服务并登录';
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

    if (choice === OTHER_CHOICE) await updateLegacyPluginDeny(ctx, step);
    else await rejectConfiguredApiKey(ctx, step, MODEL_SERVICES[Number(choice) - 1]);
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

function openClawTemplateDirs(ctx) {
  const dirs = [resolve(ctx.rootDir, 'node_modules/openclaw/docs/reference/templates')];
  // 全局运行的 OpenClaw 可能比仓库锁定的版本新，比较它实际发布的模板。
  const binPaths = ctx.bin.includes('/') ? [ctx.bin] : withoutLocalBins(ctx.env).PATH
    .split(delimiter).filter(Boolean).map((dir) => resolve(dir, ctx.bin));
  const bin = binPaths.find((path) => statSync(path, { throwIfNoEntry: false })?.isFile());
  if (bin) dirs.push(resolve(dirname(realpathSync(bin)), 'docs/reference/templates'));
  return dirs;
}

function isOriginalWorkspaceTemplate(dirs, filename, title, marker, content) {
  const text = content.replaceAll('\r\n', '\n');
  if (!text.startsWith(title + '\n') || !text.includes(marker)) return false;
  if (RELEASED_TEMPLATES.has(createHash('sha256').update(text).digest('hex'))) return true;
  // 用户可能在原文末尾补了资料。与 OpenClaw 投放时一样去掉发布文件的元数据，再核对全文。
  return dirs.some((dir) => {
    const reference = resolve(dir, filename);
    if (!statSync(reference, { throwIfNoEntry: false })?.isFile()) return false;
    const original = readFileSync(reference, 'utf8').replaceAll('\r\n', '\n').replace(/^---\n[\s\S]*?\n---\n\s*/, '');
    return text === original;
  });
}

function hasWorkspaceName(workspace) {
  const file = resolve(workspace, 'IDENTITY.md');
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isFile()) return true;
  const lines = readFileSync(file, 'utf8').split(/\r?\n/);
  return lines.some((line, index) => {
    const match = /^\s*(?:[-*]\s+)?(?:\*\*|__)?(?:Name|名字|姓名|名称)(?:\*\*|__)?\s*[:：](?:\*\*|__)?\s*(.*)$/i.exec(line);
    if (!match) return false;
    const continuation = /^\s+(\S.*)$/.exec(lines[index + 1] ?? '')?.[1];
    const name = (match[1] || continuation || '').replace(/^[*_\x60(（\s]+|[*_\x60)）\s]+$/g, '').trim();
    return Boolean(name) && !/^(?:pick something you like|not set yet|未设置|未填写|待填写|请填写(?:名字|姓名|名称)?)$/i.test(name);
  });
}

async function installWorkspaceTemplates(ctx, workspace) {
  const dirs = openClawTemplateDirs(ctx);
  for (const [filename, title, marker] of WORKSPACE_TEMPLATES) {
    const target = resolve(workspace, filename);
    const source = resolve(ctx.rootDir, 'templates/workspace', filename);
    const existing = lstatSync(target, { throwIfNoEntry: false });
    if (existing) {
      if (!existing.isFile()) continue;
      const currentText = readFileSync(target, 'utf8');
      const normalized = currentText.replaceAll('\r\n', '\n');
      const currentHash = createHash('sha256').update(normalized).digest('hex');
      const sourceText = readFileSync(source, 'utf8');
      const sourceVersion = vivicTemplateVersion(sourceText);
      const currentVersion = vivicTemplateVersion(currentText);
      const legacyHashes = LEGACY_VIVIC_TEMPLATES.get(filename);
      if (normalized === sourceText.replaceAll('\r\n', '\n')) continue;
      const upgradeable =
        (currentVersion !== null && sourceVersion !== null && currentVersion < sourceVersion) ||
        (currentVersion === null && legacyHashes?.has(currentHash));
      if (upgradeable) {
        // 升级旧版 Vivic 模板前先备份，方便用户找回可能的微调。
        const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').replace('Z', '');
        copyFileSync(target, `${target}.bak-${stamp}`);
        await atomicFile(target, (temp) => copyFileSync(source, temp, fsConstants.COPYFILE_EXCL), true);
        ctx.io.log(`${filename} 已升级到新版 Vivic 模板，旧版备份为 ${filename}.bak-${stamp}。`);
        continue;
      }
      if (isOriginalWorkspaceTemplate(dirs, filename, title, marker, currentText)) {
        await atomicFile(target, (temp) => copyFileSync(source, temp, fsConstants.COPYFILE_EXCL), true);
        continue;
      }
      if (legacyHashes && currentVersion === null) {
        ctx.io.log(`${filename} 有用户自己的修改，保留现有内容，不套用新版 Vivic 模板。`);
      }
      continue;
    }
    await atomicFile(target, (temp) => copyFileSync(source, temp, fsConstants.COPYFILE_EXCL), false);
  }
}

const VOICE_TRIAL_URL = 'https://example.com/duplex/v1/trial/install';
const VOICE_KEY_COMMAND = 'cd ~/Vivic && npm run voice-key';
const VOICE_TRIAL_OFFLINE = `暂时连不上语音服务，先跳过免费试用，不影响文字聊天。网络恢复后重跑安装命令（${INSTALL_COMMAND}）即可补领。`;
const voiceDate = timestamp => new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
}).format(timestamp);

async function voiceInstallId(ctx) {
  const dir = resolve(await resolveOpenClawStateDir(ctx), 'vivic-setup');
  const file = resolve(dir, 'voice-install-id');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const readId = () => {
    const id = readFileSync(file, 'utf8').trim();
    if (!/^[0-9a-f]{32}$/.test(id)) throw new Error('设备编号格式无效');
    return id;
  };
  try { return readId(); } catch (err) { if (err.code !== 'ENOENT') throw err; }
  const id = randomBytes(16).toString('hex');
  try { writeFileSync(file, id, { flag: 'wx', mode: 0o600 }); }
  catch (err) { if (err.code === 'EEXIST') return readId(); throw err; }
  return id;
}

async function saveVoiceKey(ctx, key, defaults = {}, chosenUrl) {
  const vivic = { apiKey: key, ...(chosenUrl && { url: chosenUrl }) };
  const realtime = { ...defaults, providers: { vivic } };
  const input = JSON.stringify({ talk: { realtime } });
  for (const flags of [['--dry-run'], []]) {
    await execOrThrow(ctx, { step: '保存语音密钥', args: ['config', 'patch', '--stdin', ...flags], input, redactSecrets: [key] });
  }
}

async function promptVoiceKey(ctx, replacement) {
  const raw = await ctx.readSecret(replacement
    ? '请粘贴语音密钥并回车（直接回车取消，不改动现有设置）：'
    : '请粘贴语音密钥并回车（直接回车跳过，不影响文字聊天）：');
  const key = raw.trim();
  if (/\s/.test(key)) throw new SetupStepError({ step: '填写语音密钥', hint: '密钥里不能包含空格或换行。', redactSecrets: [key] });
  return key;
}

async function offerVoiceKey(ctx) {
  if (!ctx.isStdinTTY || !ctx.isStdoutTTY || ctx.yes) return;
  const key = await promptVoiceKey(ctx, false);
  if (key && await saveManualVoiceKey(ctx, key)) {
    ctx.io.log('已保存语音密钥。');
  } else ctx.io.log(`已跳过语音设置，文字聊天不受影响。之后可运行 ${VOICE_KEY_COMMAND} 补填。`);
}

async function readVoiceEnvFiles(ctx, gateway, pathNames, manager) {
  const environments = [];
  let uncertain = false;
  try {
    const { resolveStateDir, resolveRequiredHomeDir } = await import('openclaw/plugin-sdk/state-paths');
    // Use the same parser as this installation of OpenClaw, without loading
    // secret values into the installer's process.env.
    const { parse } = createRequire(import.meta.resolve('openclaw/plugin-sdk/state-paths'))('dotenv');
    // The command snapshot resolves systemd EnvironmentFile/drop-ins and
    // launchd wrappers. launchd can silently omit an unreadable wrapper file.
    // Check its actual plist arguments too, without executing the wrapper.
    if (ctx.platform === 'darwin' && gateway.command?.sourcePath) {
      try {
        const plist = await ctx.exec('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '--', gateway.command.sourcePath], { stdio: 'pipe' });
        const definition = plist.status === 0 && JSON.parse(plist.stdout);
        if (!definition) uncertain = true;
        else {
          environments.push(definition.EnvironmentVariables ?? {});
          const args = definition.ProgramArguments;
          const index = args[0] === '/bin/sh' ? 1 : 0;
          if (args[index]?.endsWith('-env-wrapper.sh')) readFile(args[index + 1], true);
        }
      } catch { uncertain = true; }
    }
    const files = new Set([resolve(process.cwd(), '.env'), resolve(ctx.rootDir, '.env')]);
    if (gateway.command?.workingDirectory) files.add(resolve(gateway.command.workingDirectory, '.env'));
    const definitionEnv = Object.assign({}, ...environments, gateway.command?.environment);
    const runtimeEnv = Object.assign({}, ...gateway.environments);
    // An explicitly configured but hidden home/state path can select an
    // entirely different set of dotenv files when the service starts.
    const knownPath = value => typeof value === 'string' && value !== OPENCLAW_REDACTED_MARKER;
    if (pathNames.some(name => gateway.declared.includes(name) &&
      !knownPath(definitionEnv[name]) && !knownPath(runtimeEnv[name]))) uncertain = true;
    const startupEnv = { ...ctx.env, ...manager, ...definitionEnv };
    for (const env of [ctx.env, startupEnv, { ...startupEnv, ...runtimeEnv }]) {
      try {
        const home = resolveRequiredHomeDir(env, () => ctx.homeDir);
        const state = resolveStateDir(env, () => ctx.homeDir);
        files.add(resolve(state, '.env'));
        if (env.OPENCLAW_CONFIG_PATH?.trim()) files.add(resolve(dirname(expandHome(env.OPENCLAW_CONFIG_PATH, home)), '.env'));
        // OpenClaw's global fallback is relative to its effective home, even
        // with XDG set. A separate explicit state dir isolates that instance.
        if (!env.OPENCLAW_STATE_DIR?.trim() || state === resolve(home, '.openclaw')) {
          files.add(resolve(home, '.config/openclaw/gateway.env'));
          if (env.XDG_CONFIG_HOME?.trim()) files.add(resolve(expandHome(env.XDG_CONFIG_HOME, home), 'openclaw/gateway.env'));
        }
      } catch { uncertain = true; }
    }
    files.add(resolve(await resolveOpenClawStateDir(ctx), '.env'));
    if (ctx.configPath) files.add(resolve(dirname(expandHome(ctx.configPath, ctx.homeDir)), '.env'));
    if (gateway.daemonConfigPath) files.add(resolve(dirname(gateway.daemonConfigPath), '.env'));

    function readFile(file, required = false) {
      try {
        const stat = statSync(file, { throwIfNoEntry: false });
        if (!required && !stat && !lstatSync(file, { throwIfNoEntry: false })) return;
        if (!stat?.isFile() || stat.size > 1_048_576) uncertain = true;
        else environments.push(parse(readFileSync(file)));
      } catch { uncertain = true; }
    }
    for (const file of files) readFile(file);
  } catch { uncertain = true; }
  return { environments, uncertain };
}

// A stopped gateway can still inherit environment.d or launchctl settings
// when started. Even without a manager bus on a fresh install, the voice
// provider prefers paid keys, setup leaves the URL alone, and the bridge
// restricts vt_ to the single official endpoint.
async function voiceManagerEnvironment(ctx, wanted, hasGateway) {
  const values = {};
  let uncertain = false;
  async function query(bin, args) {
    try { return await ctx.exec(bin, args, { stdio: 'pipe' }); }
    catch { return null; }
  }
  if (ctx.platform === 'linux') {
    const args = ['--user', 'show-environment'];
    const result = await query('systemctl', args);
    if (result?.status !== 0 || typeof result.stdout !== 'string') return { values, uncertain: hasGateway };
    for (const line of result.stdout.split('\n')) {
      const at = line.indexOf('=');
      const name = line.slice(0, at);
      if (at < 1 || !wanted.includes(name)) continue;
      const word = line.slice(at + 1);
      if (/^'[^']*'$/.test(word)) values[name] = word.slice(1, -1);
      else if (/^"(?:[^"\\]|\\["\\$`])*"$/.test(word)) values[name] = word.slice(1, -1).replace(/\\(["\\$`])/g, '$1');
      else if (/^(?:[^'"\\\s]|\\.)*$/.test(word)) values[name] = word.replace(/\\(.)/g, '$1');
      else {
        // For mixed quotes and ANSI-C escapes, let systemd return the exact
        // bytes as JSON. Older managers without JSON support are ambiguous.
        const report = await query('systemctl', [...args, '--output=json']);
        const env = report?.status === 0 && parseJsonOutput(report);
        if (!env || typeof env[name] !== 'string') uncertain = true;
        else {
          Object.assign(values, Object.fromEntries(wanted.filter(key => typeof env[key] === 'string').map(key => [key, env[key]])));
          break;
        }
      }
    }
  } else if (ctx.platform === 'darwin') {
    for (const name of wanted) {
      const result = await query('launchctl', ['getenv', name]);
      if (result?.status === 0 && typeof result.stdout === 'string') values[name] = result.stdout.replace(/\n$/, '');
      else if (hasGateway && (result?.status !== 1 || result.error || result.stderr?.trim())) uncertain = true;
    }
  }
  return { values, uncertain };
}

function voiceSocketUrl(value) {
  if (typeof value !== 'string' || !/^wss?:\/\//i.test(value.trim())) return undefined;
  const url = URL.parse(value.trim());
  if (url && !url.href.includes('#') && (url.protocol === 'wss:' || isLoopbackSocket(url))) return url.href;
}

async function readVoiceSettings(ctx, realtime, redactSecrets = []) {
  let uncertain = false;
  async function inspectConfig(path) {
    try { return (await readConfigJson(ctx, '检查语音配置', path, redactSecrets)).value; }
    catch { uncertain = true; }
  }
  let config;
  try { ({ config } = await ctx.readServiceEnvSources()); }
  catch { config = null; }
  if (config === null) uncertain = true;
  realtime ??= (await inspectConfig('talk'))?.realtime ?? config?.talk?.realtime;
  if (!uncertain) realtime ??= {};
  const talk = providerSetting(realtime?.providers, 'vivic');
  const plugin = await inspectConfig('plugins.entries.vivic-voice.config');
  const rawTalk = providerSetting(config?.talk?.realtime?.providers, 'vivic');
  const rawPlugin = config?.plugins?.entries?.['vivic-voice']?.config;
  const original = (shown, raw) => {
    if (shown === OPENCLAW_REDACTED_MARKER && hasNonEmptyCredentialValue(raw)) return raw;
    return shown ?? raw;
  };
  const envNames = ['VIVIC_VOICE_KEY', 'VIVIC_VOICE_URL'];
  const pathNames = ['HOME', 'OPENCLAW_HOME', 'OPENCLAW_STATE_DIR', 'OPENCLAW_CONFIG_PATH', 'OPENCLAW_PROFILE', 'XDG_CONFIG_HOME'];
  const wanted = [...envNames, ...pathNames];
  const gateway = await gatewayEnvironment(ctx, wanted);
  const manager = await voiceManagerEnvironment(ctx, wanted, gateway.installed || gateway.running);
  const files = await readVoiceEnvFiles(ctx, gateway, pathNames, manager.values);
  uncertain ||= !gateway.inspected || gateway.uncertainService || manager.uncertain || files.uncertain;
  const envs = [ctx.env, ...gateway.environments, manager.values, ...files.environments];
  // Compare each source. An unresolved service value or SecretRef can select a
  // different endpoint when the background gateway is restarted.
  for (const name of gateway.declared) {
    const value = gateway.command?.environment?.[name];
    if (envNames.includes(name) && (!hasNonEmptyCredentialValue(value) || value === OPENCLAW_REDACTED_MARKER)) uncertain = true;
  }
  const reported = await inspectConfig('env');
  for (const [shown, raw] of [[reported, config?.env], [reported?.vars, config?.env?.vars]]) {
    envs.push(Object.fromEntries(envNames.map(name => [name, original(shown?.[name], raw?.[name])])));
    if (raw) envs.push(raw);
  }
  const talkUrl = original(talk?.url, rawTalk?.url);
  const pluginUrl = original(plugin?.url, rawPlugin?.url);
  const envUrls = envs.map(env => env.VIVIC_VOICE_URL);
  const destinations = [talkUrl, rawTalk?.url, pluginUrl, rawPlugin?.url, ...envUrls];
  const distinctUrls = new Set();
  let hasInvalidUrl = false;
  let hasObjectUrl = false;
  for (const value of destinations) {
    if (value == null || (typeof value === 'string' && !value.trim())) continue;
    if (typeof value !== 'string') { hasObjectUrl = true; continue; }
    const url = voiceSocketUrl(value);
    if (url) distinctUrls.add(url);
    else hasInvalidUrl = true;
  }
  const talkKey = original(talk?.apiKey, rawTalk?.apiKey);
  const pluginKey = original(plugin?.apiKey, rawPlugin?.apiKey);
  const envKeys = envs.map(env => env.VIVIC_VOICE_KEY);
  const keys = [talkKey, pluginKey, ...envKeys, rawTalk?.apiKey, rawPlugin?.apiKey]
    .filter(hasNonEmptyCredentialValue).map(k => typeof k === 'string' ? k.trim() : k);
  // A lower-layer key with no URL can target the official default even when
  // the only explicit URL is a higher-layer custom address. Preserve the dialer's conflict on re-entry.
  const conflictingKeys = new Set();
  if (typeof keys[0] === 'string' && keys[0].startsWith('vt_')) {
    const text = value => typeof value === 'string' ? value.trim() || undefined : undefined;
    const layer = (key, url) => ({ readKey: () => text(key), url: text(url) });
    const urls = [...new Set(envUrls.map(text).filter(Boolean))];
    for (const envKey of new Set(envKeys.map(text))) {
      for (const url of urls.length ? urls : [undefined]) {
        const route = resolveVoiceConnection([layer(talkKey, talkUrl), layer(pluginKey, pluginUrl), layer(envKey, url)]);
        if (route.urlConflict) conflictingKeys.add(route.apiKey);
      }
    }
  }
  // Keys outside talk.realtime survive a voice-key save, and the dialer prefers
  // any paid key there over a vt_ trial key written to talk.realtime.
  const lowerKeys = [pluginKey, rawPlugin?.apiKey, ...envKeys].filter(hasNonEmptyCredentialValue);
  const paidLowerKey = lowerKeys.some(k => typeof k !== 'string' || !k.trim().startsWith('vt_'));
  return { realtime, keys, talkKey, talkUrl, distinctUrls: [...distinctUrls], conflictingKeys, paidLowerKey,
    needsVerification: Boolean(uncertain || hasInvalidUrl || hasObjectUrl) };
}

async function configureVoiceTrial(ctx, realtime) {
  const { keys, distinctUrls, needsVerification, conflictingKeys } = await readVoiceSettings(ctx, realtime);
  const key = keys[0];
  if (key) {
    if (typeof key !== 'string' || !key.startsWith('vt_')) return;
    if (conflictingKeys.size) {
      const conflict = '检测到语音密钥与语音服务地址配置不一致。';
      if (ctx.yes || !ctx.isStdinTTY || !ctx.isStdoutTTY) {
        ctx.io.log(`${conflict}请在电脑终端运行 ${VOICE_KEY_COMMAND}，确认这把密钥对应的服务地址。`);
        return;
      }
      ctx.io.log(conflict + '请粘贴要使用的语音密钥并确认对应服务地址：');
      return offerVoiceKey(ctx);
    }
    if (keys.some(k => typeof k !== 'string' || !k.startsWith('vt_'))) return;
  } else if (needsVerification || distinctUrls.some(url => !isInstallTrialEndpoint(url))) return;
  let res, body;
  try {
    res = key
      ? await ctx.fetch(VOICE_TRIAL_URL + '/status', { method: 'GET', headers: { Authorization: 'Bearer ' + key },
        redirect: 'error', signal: AbortSignal.timeout(5000) })
      : await ctx.fetch(VOICE_TRIAL_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ install_id: await voiceInstallId(ctx) }), redirect: 'error', signal: AbortSignal.timeout(8000) });
    if ([200, 409, 429].includes(res.status)) body = await res.json().catch(() => null);
  } catch {
    ctx.io.log(key ? '暂时连不上语音服务，已保留现有语音试用。' : VOICE_TRIAL_OFFLINE);
    return;
  }
  const date = Number.isFinite(body?.expires_at) && Number.isFinite(new Date(body.expires_at).valueOf()) && voiceDate(body.expires_at);
  if (key) {
    if (res.status === 200 && body?.active === true && date && Number.isFinite(body.remaining_seconds)) {
      const mins = Math.max(1, Math.ceil(body.remaining_seconds / 60));
      ctx.io.log(`免费语音试用还能用（剩约 ${mins} 分钟，有效期至 ${date}），已保留。想换语音密钥可运行：${VOICE_KEY_COMMAND}`);
      return;
    }
    const reasons = { exhausted: '免费语音试用已用完', expired: date ? `免费语音试用已过期（${date}）` : '免费语音试用已过期', disabled: '之前的免费语音试用已失效' };
    const status = res.status === 401 ? 'disabled' : res.status === 200 ? body?.status : undefined;
    if (!Object.hasOwn(reasons, status)) { ctx.io.log('暂时无法查询试用状态，已保留现有语音试用。'); return; }
    ctx.io.log(reasons[status] + '。想继续用语音，可粘贴语音密钥，或访问 https://vivic.example.com 开通。');
    return offerVoiceKey(ctx);
  }
  if (res.status === 200 && typeof body?.api_key === 'string' && /^vt_\S+$/.test(body.api_key) && date && Number.isFinite(body.quota_minutes)) {
    await saveVoiceKey(ctx, body.api_key);
    ctx.io.log(`已开通免费语音试用（共 ${body.quota_minutes} 分钟，有效期至 ${date}），配对手机后就能直接语音通话。`);
  } else if (res.status === 409 && body?.error?.code === 'already_issued') {
    ctx.io.log('这台电脑之前领过免费语音试用，原凭证已不在配置中。想继续用语音，可粘贴语音密钥，或访问 https://vivic.example.com 开通。');
    await offerVoiceKey(ctx);
  } else if (res.status === 429) {
    ctx.io.log(['rate_limited', 'busy'].includes(body?.error?.code)
      ? '现在领免费试用的人较多，先跳过这一步，不影响文字聊天。过几分钟重跑安装命令即可补领。'
      : `今天的免费语音试用名额已领完，不影响文字聊天。明天重跑安装命令可再领，或运行 ${VOICE_KEY_COMMAND} 填语音密钥。`);
  } else ctx.io.log(VOICE_TRIAL_OFFLINE);
}

async function chooseVoiceUrl(ctx, key, { talkKey, talkUrl, distinctUrls, needsVerification, keys, conflictingKeys }) {
  const trial = key.startsWith('vt_');
  const currentTalkKey = typeof talkKey === 'string' ? talkKey.trim() : '';
  const rotatingTalkKey = !trial && currentTalkKey.length > 0 && currentTalkKey !== OPENCLAW_REDACTED_MARKER &&
    !currentTalkKey.startsWith('vt_') && distinctUrls.length === 1 && voiceSocketUrl(talkUrl) === distinctUrls[0];
  if (!needsVerification && !conflictingKeys.size &&
      (distinctUrls.every(isInstallTrialEndpoint) || rotatingTalkKey)) return undefined;

  const candidates = trial ? [OFFICIAL_VOICE_URL] : [...new Set([...distinctUrls, OFFICIAL_VOICE_URL])];
  const lines = [trial
    ? '试用凭证只能用于 Vivic 官方语音服务。要将语音地址一并改为官方入口吗？'
    : '请核对这把密钥对应的语音服务，选定的地址会和密钥一起保存。'];
  for (const [index, url] of candidates.entries()) {
    const label = isInstallTrialEndpoint(url) ? '（Vivic 官方语音服务）' : '';
    lines.push(`${index + 1}. ${redactText(url, [key, ...keys])}${label}`);
  }
  if (!trial) lines.push(`${candidates.length + 1}. 手动输入其他语音服务地址`);
  lines.push('请输入编号（直接回车取消，不改动现有设置）：');
  const answer = (await ctx.confirm(lines.join('\n'))).trim();
  if (!answer) return null;
  if (!trial && answer === String(candidates.length + 1)) {
    const value = (await ctx.confirm('请输入语音服务地址（wss:// 开头，直接回车取消）：')).trim();
    if (!value) return null;
    const url = voiceSocketUrl(value);
    if (url) return url;
    throw new SetupStepError({ step: '选择语音服务地址', hint: '请输入有效的 wss:// 地址，本机服务也可使用 ws://。' });
  }
  const chosen = candidates.find((_, index) => answer === String(index + 1));
  if (chosen) return chosen;
  throw new SetupStepError({ step: '选择语音服务地址', hint: '请输入列表中的编号，或直接回车取消。' });
}

async function saveManualVoiceKey(ctx, key, fillDefaults = false) {
  // Recheck after the user enters the key, including when returning from a trial status request.
  const settings = await readVoiceSettings(ctx, undefined, [key]);
  if (key.startsWith('vt_') && settings.paidLowerKey) {
    ctx.io.log('这台电脑的语音插件设置或环境变量里已有正式语音密钥，通话会优先用它，填入的试用凭证不会生效。' +
      '如要改用试用，请先删掉那里的 VIVIC_VOICE_KEY 或插件里的密钥，再重新运行本命令。');
    return false;
  }
  const chosenUrl = await chooseVoiceUrl(ctx, key, settings);
  if (chosenUrl === null) return false;
  const defaults = {};
  const { realtime } = settings;
  if (fillDefaults && realtime) {
    const selected = realtime.provider?.trim().toLowerCase();
    const otherProvider = selected ? selected !== 'vivic' : Object.keys(realtime.providers ?? {}).some(id => id.toLowerCase() !== 'vivic');
    if (!otherProvider) {
      for (const [field, value] of Object.entries(TALK_DEFAULTS)) {
        if (field !== 'providers' && !realtime[field]) defaults[field] = value;
      }
    }
  }
  await saveVoiceKey(ctx, key, defaults, chosenUrl);
  return true;
}

export async function runVoiceKey(options = {}) {
  const ctx = normalizeContext(options);
  if (ctx.dryRun) {
    logDryRun(ctx, ['config', 'patch', '--stdin'], '更新 talk.realtime.providers.vivic.apiKey，需要选址时一并保存地址，后台网关正在运行时重启网关');
    return { ok: true, dryRun: true };
  }
  if (!ctx.isStdinTTY || !ctx.isStdoutTTY) throw new SetupStepError({ step: '填写语音密钥', hint: `请在终端窗口运行 ${VOICE_KEY_COMMAND}` });
  const key = await promptVoiceKey(ctx, true);
  if (!key || !await saveManualVoiceKey(ctx, key, true)) {
    ctx.io.log('已取消，原来的设置没动。');
    return { ok: true, cancelled: true };
  }
  let status;
  try { status = parseJsonOutput(await ctx.exec(ctx.bin, ['gateway', 'status', '--json'], { stdio: 'pipe' })); }
  catch { /* Treat an unavailable status as offline after the configuration was saved. */ }
  if (isForegroundOnlyGateway(status)) ctx.io.log('语音密钥已保存。重启正在运行的 OpenClaw 网关后生效。');
  else if (isGatewayServiceInstalled(status) && isGatewayRuntimeRunning(status)) {
    await execOrThrow(ctx, { step: '重启语音网关', args: ['gateway', 'restart'], redactSecrets: [key] });
    ctx.io.log('语音密钥已保存并生效，现在可以直接语音通话了。');
  } else ctx.io.log('语音密钥已保存，启动网关后即可直接语音通话。');
  return { ok: true };
}

export async function stepApplyDefaults(options = {}) {
  const ctx = normalizeContext(options);
  const step = '第 5/10 步：写入 Vivic 默认设置';
  ctx.io.log('第 5/10 步：检查并补齐 Vivic 默认设置与网关认证...');

  if (ctx.dryRun) {
    logDryRun(ctx, ['config', 'get', 'agents', '--json'], '定位主助手的工作区，保留用户起过的名字，缺少或仍为原版的人设文件换成中文模板');
    ctx.io.log('[dry-run] 未配置语音密钥时，自动向官方语音服务申请短期免费试用额度。');
    ctx.io.log('[dry-run] 没有既有语音选择或已用 Vivic 时，补齐缺少的 Talk 设置。');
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

  const { value: agents } = await readConfigJson(ctx, step, 'agents');
  const workspaceEnv = {
    ...ctx.env, OPENCLAW_HOME: ctx.env.OPENCLAW_HOME || ctx.homeDir,
    ...(ctx.stateDir && { OPENCLAW_STATE_DIR: expandHome(ctx.stateDir, ctx.homeDir) }),
  };
  const defaultsPatch = {};
  const missingPaths = [];
  for (const [configPath, defaultValue] of DEFAULT_CONFIG_ENTRIES) {
    if (keepBind && configPath === 'gateway.bind') continue;
    if (configPath === 'agents.defaults.userTimezone' && agents?.defaults?.userTimezone?.trim()) continue;
    if (!preOnboardDefaults.has(configPath)) {
      let value = defaultValue;
      if (configPath === 'plugins.deny') {
        if ((await readConfigJson(ctx, step, configPath)).found) continue;
        value = await defaultPluginDeny(ctx, step, defaultValue, agents, workspaceEnv, preOnboardDefaults, options.extraProviders);
      }
      setNestedPath(defaultsPatch, configPath, value);
      missingPaths.push(configPath);
    }
  }

  // 非 Tailscale Serve/Funnel 且网关兼容中继时，仅补充受信任回环代理，不把临时中继地址写死进原版永久配置
  const authModeRes = await readConfigJson(ctx, `${step}（读取认证模式）`, 'gateway.auth.mode');
  const insecureRes = await readConfigJson(ctx, `${step}（读取安全认证设置）`, 'gateway.controlUi.allowInsecureAuth');
  const relayCfgRes = await readConfigJson(ctx, `${step}（读取远程中继设置）`, 'plugins.entries.vivic-relay.config');
  const relayCfg = relayCfgRes.value && typeof relayCfgRes.value === 'object' ? relayCfgRes.value : {};
  const compat = checkRelayGatewayCompatibility(
    {
      gateway: {
        auth: { mode: authModeRes.value },
        controlUi: { allowInsecureAuth: insecureRes.value === true },
      },
    },
    { requireTrustedProxies: false },
  );
  if (!keepBind && relayCfg.enabled !== false && compat.ok) {
    const proxiesRes = await readConfigJson(ctx, `${step}（读取受信任代理列表）`, GATEWAY_TRUSTED_PROXIES_PATH);
    if (
      !hasLoopbackTrustedProxy(proxiesRes.value) &&
      !proxiesRes.found &&
      !preOnboardDefaults.has(GATEWAY_TRUSTED_PROXIES_PATH)
    ) {
      setNestedPath(defaultsPatch, GATEWAY_TRUSTED_PROXIES_PATH, RELAY_LOOPBACK_PROXIES);
      missingPaths.push(GATEWAY_TRUSTED_PROXIES_PATH);
    }
  }

  let trialRealtime;
  if (!preOnboardDefaults.has('talk.realtime')) {
    const { realtime, preserve } = await readTalkDefaults(ctx, step, agents);
    if (!preserve) {
      trialRealtime = realtime;
      for (const [key, value] of Object.entries(TALK_DEFAULTS)) {
        const path = key === 'providers' ? 'talk.realtime.providers.vivic' : `talk.realtime.${key}`;
        const exists = key === 'providers' ? providerSetting(realtime.providers, 'vivic') : realtime[key]?.trim();
        if (exists || preOnboardDefaults.has(path)) continue;
        setNestedPath(defaultsPatch, path, key === 'providers' ? {} : value);
        missingPaths.push(path);
      }
    }
  }
  const main = findMainAgent(agents);
  const { resolveAgentWorkspaceDir } = await import('openclaw/plugin-sdk/agent-runtime');
  let workspace = resolveAgentWorkspaceDir({ agents }, main.id, workspaceEnv);
  const name = main.entry?.identity?.name?.trim();
  if (name !== 'Vivic' && (!name || name.toLowerCase() === main.id.toLowerCase()) && !hasWorkspaceName(workspace)) {
    // 给隐式助手命名会创建名单项，空名单变成唯一助手时原生目录规则也会改变。
    const roster = main.list ? { list: [...main.list, { id: main.id }] } :
      { entries: { ...agents?.entries, [main.id]: {} } };
    const namedWorkspace = main.entry ? workspace :
      resolveAgentWorkspaceDir({ agents: { ...agents, ...roster } }, main.id, workspaceEnv);
    if (workspace === namedWorkspace || !hasWorkspaceName(namedWorkspace)) {
      patchMainAgent(defaultsPatch, main, 'identity.name', 'Vivic');
      missingPaths.push(`${main.path}.identity.name`);
      workspace = namedWorkspace;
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

  if (ctx.fetch && trialRealtime) await configureVoiceTrial(ctx, trialRealtime);
  await installWorkspaceTemplates(ctx, workspace);
  return { ok: true, appliedDefaults, missingPaths, generatedAuth };
}

export async function stepConfigureTimezone(options = {}) {
  const ctx = normalizeContext(options);
  const step = '第 6/10 步：设置默认时区';
  ctx.io.log('第 6/10 步：检查用户时区设置...');

  if (ctx.dryRun) {
    logDryRun(ctx, ['config', 'get', 'agents.defaults.userTimezone']);
    logDryRun(ctx, ['config', 'set', 'agents.defaults.userTimezone', DEFAULT_USER_TIMEZONE], '仅在未设置时');
    return { ok: true, dryRun: true };
  }

  const current = await readConfigScalar(ctx, step, 'agents.defaults.userTimezone');
  if (current.found && typeof current.value === 'string' && current.value.trim()) {
    ctx.io.log(`用户时区已设为 ${current.value}，跳过。`);
    return { ok: true, skipped: true, timezone: current.value };
  }

  await execOrThrow(ctx, {
    step,
    args: ['config', 'set', 'agents.defaults.userTimezone', DEFAULT_USER_TIMEZONE],
    stdio: 'pipe',
  });
  ctx.io.log(`已将默认时区设为 ${DEFAULT_USER_TIMEZONE}。`);
  return { ok: true, skipped: false, timezone: DEFAULT_USER_TIMEZONE };
}

export async function stepConfigureModels(options = {}) {
  const ctx = normalizeContext(options);
  const step = '第 7/10 步：设置默认模型组合';
  ctx.io.log('第 7/10 步：检查是否需要设置默认的 OpenAI 模型组合...');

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

const MEMBERSHIP_ENDPOINTS = {
  openai: ['https://api.openai.com/v1', 'https://chatgpt.com/backend-api/codex'],
  xai: MODEL_SERVICES.find((service) => service.id === 'xai').officialBaseUrls,
  kimi: ['https://api.kimi.com/coding', 'https://api.kimi.com/coding/v1'],
};

function providerOf(ref) {
  return ref?.split('/')[0]?.trim().toLowerCase();
}

function providerSetting(record, provider) {
  const key = Object.keys(record ?? {}).find((key) => key.trim().toLowerCase() === provider);
  return key === undefined ? undefined : record[key];
}

// 所有事实只用于当前主助手。账户清单证明凭据确实存在，status（不探测）补充环境、
// models.json 和运行时实际选择的来源，order get 区分助手专属顺序和全局顺序。
async function subscriptionRoutes(ctx, step, main, agents, refs, knownStatus) {
  const { splitTrailingAuthProfile } = await import('openclaw/plugin-sdk/model-ref-parse');
  const target = ['--agent', main.id];
  const read = async (args) => parseJsonOutput(await execOrThrow(ctx, { step, args: [...args, '--json', ...target] }));
  const inventory = await read(['models', 'auth', 'list']);
  const status = knownStatus ?? await read(['models', 'status']);
  if (!Array.isArray(inventory?.profiles) || !Array.isArray(status?.auth?.providers)) {
    throw new SetupStepError({ step, rawOutput: '无法核对主助手的模型账户和凭据来源。' });
  }
  const credentials = new Map(inventory.profiles.map((profile) => [profile.id, profile]));
  const aliases = new Map(Object.entries(status.aliases ?? {}).map(([alias, model]) => [alias.toLowerCase(), model]));
  const chat = modelPrimary(main.entry?.model) || modelPrimary(agents?.defaults?.model);
  const parseRef = (ref) => {
    const { model, profile } = splitTrailingAuthProfile(ref);
    const target = model.includes('/') ? model :
      aliases.get(model.toLowerCase()) ?? (ref === chat ? status.resolvedDefault : undefined) ?? model;
    const resolved = splitTrailingAuthProfile(target);
    return { model: resolved.model, profile: profile ?? resolved.profile, provider: providerOf(resolved.model) };
  };
  const auth = (await readConfigJson(ctx, step, 'auth')).value ?? {};
  const providers = (await readConfigJson(ctx, step, 'models.providers')).value;
  const routes = new Map();
  const providerIds = new Set([...refs.map((ref) => parseRef(ref).provider), ...inventory.profiles.map((p) => p.provider),
    ...status.auth.providers.map((p) => p.provider)]);
  const openaiExtension = new URL('../extensions/openai/', import.meta.resolve('openclaw/plugin-sdk/model-ref-parse'));
  const openaiPolicy = await import(new URL('provider-policy-api.js', openaiExtension));
  for (const provider of providerIds) {
    if (!Object.hasOwn(MEMBERSHIP_ENDPOINTS, provider)) continue;
    const stored = await read(['models', 'auth', 'order', 'get', '--provider', provider]);
    if (!stored || !(stored.order === null || Array.isArray(stored.order))) {
      throw new SetupStepError({ step, rawOutput: `无法核对 ${provider} 的账户顺序。` });
    }
    const configuredIds = Object.entries(auth.profiles ?? {})
      .filter(([, profile]) => profile.provider?.toLowerCase() === provider).map(([id]) => id);
    const storedIds = inventory.profiles.filter((profile) => profile.provider === provider).map((profile) => profile.id);
    const order = stored.order ?? providerSetting(auth.order, provider);
    const ids = order ?? (configuredIds.length ? configuredIds : storedIds);
    const source = status.auth.providers.find((entry) => entry.provider === provider);
    const toolKey = provider === 'xai' &&
      (await readConfigJson(ctx, step, 'plugins.entries.xai.config.webSearch.apiKey')).value;
    // 看图的账户轮换在已保存的顺序或声明清单全部失效时会重新枚举凭据库。
    const useStoredImageProfiles = ids.length > 0 && (stored.order !== null || configuredIds.length > 0) &&
      ids.every((id) => !credentials.has(id));
    const imageFallbackIds = useStoredImageProfiles ? storedIds : ids;
    routes.set(provider, { ids, imageFallbackIds, order, source, config: providerSetting(providers, provider) ?? {}, toolKey });
  }

  const memberAccount = (provider, id) => {
    const account = credentials.get(id);
    const declared = auth.profiles?.[id];
    const type = provider === 'kimi' ? 'api_key' : 'oauth';
    return account?.provider === provider && account.type === type &&
      (!declared || (declared.provider === provider && declared.mode === type));
  };
  const isMember = (ref, capability) => {
    const { model, profile: pin, provider } = parseRef(ref);
    const route = routes.get(provider);
    if (!route?.source || hasConfiguredKey(route.toolKey)) return false;
    const { source, config, ids } = route;
    const kimi = provider === 'kimi';
    const member = (id) => memberAccount(provider, id);
    // 固定到按量账户的模型不能保留。可轮换的账户还要按该模型的认证合同筛选。
    if (pin !== undefined && !member(pin)) return false;
    const { models, apiKey, ...connection } = config;
    const modelId = model.slice(model.indexOf('/') + 1);
    if (status.auth.modelRouteIssues?.some((issue) => {
      if (issue.provider !== provider || issue.model !== modelId) return false;
      // 固定会员账户的就绪状态不影响计费；仍要核对模型与接口的兼容性。
      if (pin && (issue.kind === 'indeterminate' ||
          (issue.kind === 'missing-auth' && issue.authRequirement !== 'api-key'))) return false;
      return true;
    })) return false;
    const overrides = [
      connection, models?.find((entry) => entry.id === modelId),
      ...[agents?.defaults?.models, main.entry?.models].flatMap((entries) =>
        [entries?.['*'], entries?.[`${provider}/*`], entries?.[model]]),
    ];
    if (overrides.some((entry) => customConnectionPaths(entry, MEMBERSHIP_ENDPOINTS[provider], provider).length)) return false;
    const kind = source.effective?.kind;
    if (!kimi) {
      if (config.auth && !['oauth', 'token'].includes(config.auth)) return false;
      if (capability === 'decision' && provider !== 'openai') return false;
      const policy = provider === 'openai' ? openaiPolicy.resolveModelRoutes({
        provider, modelId, env: ctx.env, configuredProvider: config,
        configuredModel: models?.find((entry) => entry.id === modelId),
        ...(capability === 'decision' && { capability }),
        ...(pin && { routeIntent: { source: 'explicit', authRequirement: 'subscription' } }),
      }) : undefined;
      if (policy?.kind === 'incompatible' ||
          (policy?.kind === 'routes' && !policy.routes.some((r) => r.authRequirement === 'subscription'))) return false;
      const subscriptionOnly = policy?.kind === 'routes' && policy.routes.every((r) => r.authRequirement === 'subscription');
      const memberOrder = ids.length > 0 && ids.every(member);
      const locked = memberOrder && (route.order?.length > 0 || pin !== undefined || config.auth === 'oauth');
      // OpenAI 不把 ambient env 作为有声明账户时的直接备用。显式配置的密钥仍可能参加轮换。
      // 供应商级 status 也可能列出仅供其他模型使用的 key，先按具体模型的合同及账户顺序收窄。
      if (!subscriptionOnly) {
        if (!memberOrder || hasConfiguredKey(apiKey) || source.modelsJson) return false;
        if (!locked && credentials.has(source.effective?.detail) && !member(source.effective.detail)) return false;
        if (!locked && kind !== 'profiles') return false;
        if (!locked && provider === 'xai' && (source.env || ctx.env.XAI_API_KEY)) return false;
      } else if (!member(pin) && !ids.some(member)) return false;
      if (!locked && !subscriptionOnly && status.auth.runtimeAuthRoutes?.some((r) => r.provider === provider &&
          ((r.authProvider && r.authProvider !== provider) || r.effective?.kind !== 'profiles' ||
          (credentials.has(r.effective.detail) && !member(r.effective.detail))))) return false;
      return true;
    }
    if (capability === 'decision') return false;
    if (kimi && kind === 'env' && !/\bKIMI(?:CODE)?_API_KEY\b/.test(source.env?.source ?? '')) return false;
    if (kimi && !['profiles', 'env', 'models.json'].includes(kind)) return false;
    if (kimi && (source.modelsJson || kind === 'models.json')) {
      const endpoint = config.baseUrl?.trim().replace(/\/+$/, '');
      if (!MEMBERSHIP_ENDPOINTS.kimi.includes(endpoint) || !hasConfiguredKey(apiKey)) return false;
    }
    if (ids.length) return ids.every(member);
    // Kimi Code 的官方 coding 端点使用专用会员密钥，与 Moonshot 的计费端点不同。
    return kimi && !pin && (kind === 'env' || (kind === 'models.json' && hasConfiguredKey(apiKey)));
  };
  const media = await attachmentRoutes(ctx, step, { inventory, credentials, providers, routes, status,
    memberAccount, isMember, openaiExtension, openaiPolicy });
  return { ...media, isMember };
}

const MEDIA_CAPABILITIES = ['image', 'audio', 'video'];

// gateway status 的 JSON 隐去服务密钥的值，但保留 environmentValueSources 的变量名
// （含 launchd 包装文件与 systemd EnvironmentFile）。另查运行进程继承的变量。
async function mediaEnvironmentKeys(ctx, step, registry) {
  const configEnv = collectConfigEnv({ env: (await readConfigJson(ctx, step, 'env')).value });
  const keys = new Set();
  for (const env of [configEnv, ctx.env]) {
    for (const [key, value] of Object.entries(env)) if (hasConfiguredKey(value)) keys.add(key);
  }
  if (!registry.size) return { keys, configEnv };
  const wanted = [...new Set([...registry].flatMap(([id, meta]) => [
    `${id.toUpperCase()}_API_KEY`, ...(meta.envVars ?? []),
  ]))];
  if (registry.has('xai')) wanted.push('XAI_API_KEYS', 'OPENCLAW_LIVE_XAI_KEY');
  const gateway = await gatewayEnvironment(ctx, wanted);
  for (const key of gateway.keys) keys.add(key);
  if (!gateway.inspected) for (const key of wanted) keys.add(key);
  return { keys, configEnv };
}

async function gatewayEnvironment(ctx, wanted) {
  let report;
  try { report = await ctx.exec(ctx.bin, ['gateway', 'status', '--no-probe', '--json'], { stdio: 'pipe' }); }
  catch { /* An unavailable gateway report leaves the runtime unverified. */ }
  const gateway = report?.status === 0 ? parseJsonOutput(report) : undefined;
  const service = gateway?.service;
  const declared = Object.keys(service?.command?.environmentValueSources ?? {});
  const keys = new Set(declared);
  const environments = [service?.command?.environment ?? {}];
  for (const [key, value] of Object.entries(environments[0])) if (hasConfiguredKey(value)) keys.add(key);
  // 在检查不到正在用的网关环境时，未绑定的附件路由无法排除平台密钥。固定会员仍可保留。
  let inspected = true;
  const listener = gateway?.port?.listeners?.find((item) => /\bopenclaw-gateway\b|\bopenclaw(?:\.mjs)?\s+gateway\b/i
    .test(item.commandLine || item.command));
  const running = isGatewayRuntimeRunning(gateway) || Boolean(listener);
  const installed = Boolean(service?.command) || isGatewayServiceInstalled(gateway);
  const absent = !installed && !running && (service === null || service === false || service?.loaded === false ||
    service?.installed === false || service?.runtime?.missingUnit || gateway?.serviceInstalled === false || gateway?.installed === false);
  const pid = (service?.runtime?.status === 'running' && service.runtime.pid) || listener?.pid;
  if (Number.isSafeInteger(pid) && pid > 1) {
    try {
      const inherited = {};
      environments.push(inherited);
      if (ctx.platform === 'linux') {
        for (const pair of readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0')) {
          const at = pair.indexOf('=');
          if (at <= 0 || !pair.slice(at + 1).trim()) continue;
          const key = pair.slice(0, at);
          keys.add(key);
          if (wanted.includes(key)) inherited[key] = pair.slice(at + 1);
        }
      } else {
        const { readProcessCommand } = await import('@openclaw/proc-safe/inspect');
        const command = readProcessCommand(pid, { environmentKeys: wanted });
        inspected = Boolean(command);
        for (const [key, value] of Object.entries(command?.environment ?? {})) {
          if (hasConfiguredKey(value)) { keys.add(key); inherited[key] = value; }
        }
      }
    } catch { inspected = false; }
  } else if ((!service && !absent) || running || gateway?.port?.status === 'busy') {
    inspected = false;
  }
  const uncertainService = !absent && (service?.command?.stateIdentityUnverified || service?.runtimeIntent?.status === 'unknown' ||
    (installed && !service?.command) || gateway?.config?.mismatch);
  return { keys, inspected, declared, environments, command: service?.command, uncertainService,
    installed, running, daemonConfigPath: gateway?.config?.daemon?.path };
}

async function mediaOAuthFlows(ctx, inventory) {
  let profiles = inventory.profiles;
  if (inventory.agentDir && profiles.some((p) => p.provider === 'openai' && p.type === 'oauth')) {
    // models auth list 不展示 OAuth 的授权用途。只读本地账户库，不刷新令牌，返回 ID 和用途。
    const { ensureAuthProfileStoreAsync } = await import('openclaw/plugin-sdk/provider-auth');
    const store = await ensureAuthProfileStoreAsync(expandHome(inventory.agentDir, ctx.homeDir), {
      readOnly: true, allowKeychainPrompt: false,
    });
    profiles = Object.entries(store.profiles).map(([id, account]) => ({ id, type: account.type, authFlow: account.authFlow }));
  }
  return new Map(profiles.filter((p) => p.type === 'oauth').map((p) => [p.id, p.authFlow]));
}

async function attachmentRoutes(ctx, step, { inventory, credentials, providers, routes, status,
  memberAccount, isMember, openaiExtension, openaiPolicy }) {
  const activeProviders = new Set([
    ...inventory.profiles.map((profile) => profile.provider),
    ...status.auth.providers.filter((p) => p.effective?.kind && p.effective.kind !== 'missing').map((p) => p.provider),
    ...Object.entries(providers ?? {}).filter(([, p]) => hasConfiguredKey(p.apiKey)).map(([id]) => id.toLowerCase()),
  ]);
  const registry = await mediaProviderMetadata(ctx, step, providers);
  const { keys: envKeys, configEnv } = await mediaEnvironmentKeys(ctx, step, registry);
  const { sanitizeConfiguredModelProviderRequest } = await import('openclaw/plugin-sdk/provider-http');
  const { coerceSecretRef } = await import('openclaw/plugin-sdk/secret-input');
  const { classifyOpenAIBaseUrl } = await import(new URL('base-url.js', openaiExtension));
  const oauthFlows = await mediaOAuthFlows(ctx, inventory);
  let imageProviderKey = routes.get('openai')?.config.apiKey;
  if (imageProviderKey === OPENCLAW_REDACTED_MARKER) {
    const { config } = await ctx.readServiceEnvSources();
    imageProviderKey = providerSetting(config?.models?.providers, 'openai')?.apiKey ?? imageProviderKey;
  }
  function mediaMember(provider, id, model, capability, configuredProfile) {
    if (!memberAccount(provider, id)) return false;
    if (id !== configuredProfile) {
      const account = credentials.get(id);
      if (account.disabledUntil || account.cooldownUntil || (account.blockedUntil &&
          (account.blockedScope !== 'model' || account.blockedModel === model))) return false;
      const health = status.auth.oauth?.profiles?.find((p) => p.profileId === id);
      if (health ? ['expired', 'missing'].includes(health.status) : Date.parse(account.expiresAt) <= Date.now()) return false;
    }
    if (provider !== 'openai') return true;
    if (!oauthFlows.has(id)) return false;
    const policy = openaiPolicy.resolveModelAuthPolicy({ provider, mode: 'oauth', authFlow: oauthFlows.get(id), capability });
    return policy?.compatible && policy.authRequirement === 'subscription';
  }
  function pinnedImageCanUsePlatformKey(route, model, directKey) {
    // 看图的 profile 只改变账户优先级，不能把支持两种计费方式的模型限制在会员接口；只信网关配置里的环境，不信安装终端临时变量。
    const policy = openaiPolicy.resolveModelRoutes({ provider: 'openai', modelId: model, env: configEnv,
      configuredProvider: route.config, configuredModel: route.config.models?.find((entry) => entry.id === model) });
    if (policy.kind === 'routes' && policy.routes.every((r) => r.authRequirement === 'subscription')) return false;
    // 有声明账户时，原生 OpenAI 路由不会追加环境中的密钥。显式的密钥引用仍可成为直接认证来源。
    if (coerceSecretRef(imageProviderKey) || imageProviderKey === OPENCLAW_REDACTED_MARKER ||
        (policy.kind !== 'routes' && directKey)) return true;
    return route.imageFallbackIds.some((id) => {
      const account = credentials.get(id);
      if (account?.provider !== 'openai') return false;
      const auth = openaiPolicy.resolveModelAuthPolicy({ provider: 'openai', mode: account.type, authFlow: oauthFlows.get(id) });
      return auth.compatible && auth.authRequirement === 'api-key';
    });
  }
  // openai/audio-transcription、图片的 prepareModelWithCredentials 和通用音视频执行器分别选凭据。
  function safeAttachment(entry, cap, settings, automatic) {
    const provider = entry.provider?.trim().toLowerCase();
    const route = routes.get(provider);
    if (!route) return false;
    const { config, source, ids } = route;
    const model = entry.model?.trim() || registry.get(provider)?.defaultModels?.[cap] || 'default';
    // 媒体入口传入独立的 profile 字段，不会把 model 里的 @ 后缀作为锁定账户。
    if (model.includes('@')) return false;
    const member = (id) => mediaMember(provider, id, model, cap === 'audio' ? 'audio-transcription' : undefined, entry.profile);
    const providerEnv = registry.get(provider)?.envVars ?? [];
    const directKey = hasConfiguredKey(config.apiKey) || source?.modelsJson || source?.env ||
      ['env', 'models.json'].includes(source?.effective?.kind) || envKeys.has(`${provider.toUpperCase()}_API_KEY`) ||
      providerEnv.some((key) => envKeys.has(key));
    if (cap === 'audio' && provider === 'openai') {
      const endpoint = classifyOpenAIBaseUrl(entry.baseUrl ?? settings?.baseUrl ?? config.baseUrl);
      if (!['unresolved', 'platform', 'chatgpt'].includes(endpoint)) return false;
      try {
        if ([config, settings, entry].some((v) => Object.keys(v?.headers ?? {}).length ||
            sanitizeConfiguredModelProviderRequest(v?.request))) return false;
      } catch { return false; } // 未解析的请求凭据不能用于会员转写。
      // 显式 profile 在检查平台密钥前解析，失败也不会换账户。无绑定时平台转写接口先检查
      // 顺序中允许的 API-key 账户，再查环境和配置，全部缺失后才可能回到 OAuth。
      if (entry.profile) return member(entry.profile);
      return !directKey && ids.some(member) && ids.every((id) => memberAccount(provider, id));
    }
    if (cap === 'image') {
      if (entry.profile && !member(entry.profile)) return false;
      const ref = provider + '/' + model;
      // 原生看图走 prepareModelWithCredentials，按具体模型的接口和账户组装认证计划。
      if (entry.profile && provider === 'openai' && pinnedImageCanUsePlatformKey(route, model, directKey)) return false;
      if (entry.preferredProfile && !entry.profile && !member(entry.preferredProfile)) return false;
      if (provider === 'xai' && directKey) return false;
      if (!entry.profile && !ids.some(member) && provider !== 'kimi') return false;
      if (!entry.profile && ids.some((id) => memberAccount(provider, id) && !member(id))) return false;
      return isMember(entry.profile ? ref + '@' + entry.profile : ref);
    }
    // 通用音视频把直接配置的 key 放在条目 profile 之前，并把环境中的 key 加入重试队列。
    // xAI 的 STT 插件只接收 API key。仅存聊天 OAuth 时，自动发现没有可扣费的密钥。
    if (provider === 'xai' && cap === 'audio' && automatic && !directKey && ids.every((id) => memberAccount(provider, id))) {
      const rotationKey = [...envKeys].some((name) =>
        /^(?:OPENCLAW_LIVE_XAI_KEY|XAI_API_KEYS|XAI_API_KEY_.+)$/.test(name));
      return !rotationKey && ![config, settings].some((v) => customConnectionPaths(v, MEMBERSHIP_ENDPOINTS.xai, provider).length);
    }
    return false;
  }
  for (const [provider, meta] of registry) {
    if (envKeys.has(`${provider.toUpperCase()}_API_KEY`) || meta.envVars?.some((key) => envKeys.has(key))) {
      activeProviders.add(provider);
    }
  }
  return { safeAttachment, registry, activeProviders };
}

async function mediaProviderMetadata(ctx, step, configuredProviders) {
  const report = parseJsonOutput(await execOrThrow(ctx, { step, args: ['plugins', 'list', '--json'] }));
  const plugins = report?.plugins ?? report;
  if (!Array.isArray(plugins)) throw new SetupStepError({ step, rawOutput: '无法核对附件处理插件。' });
  const registry = new Map();
  for (const plugin of plugins) {
    if (!plugin.enabled || plugin.status === 'error') continue;
    const ids = plugin.mediaUnderstandingProviderIds ?? plugin.contracts?.mediaUnderstandingProviders ?? [];
    if (!ids.length) continue;
    const file = plugin.rootDir && resolve(plugin.rootDir, 'openclaw.plugin.json');
    const manifest = file && statSync(file, { throwIfNoEntry: false })?.isFile() ?
      JSON.parse(readFileSync(file, 'utf8')) : {};
    for (const id of ids) {
      const meta = manifest.mediaUnderstandingProviderMetadata?.[id];
      const envVars = manifest.setup?.providers?.find((p) => p.id === id)?.envVars ?? [];
      registry.set(id, { ...meta, envVars });
    }
  }
  // 原生 registry 还会把自定义提供方中声明 image 输入的模型注册为看图服务。
  for (const [name, provider] of Object.entries(configuredProviders ?? {})) {
    const id = name.trim().toLowerCase();
    const image = provider.models?.find((m) => m.id?.trim() && m.input?.includes('image'));
    if (!image) continue;
    const meta = registry.get(id) ?? { capabilities: ['image'] };
    registry.set(id, { ...meta, defaultModels: { ...meta.defaultModels, image: image.id } });
  }
  return registry;
}

function isMediaCli(entry) {
  return (entry.type ?? (entry.command ? 'cli' : 'provider')) === 'cli';
}

function mediaEntryCapabilities(entry, registry) {
  if (!entry) return [];
  if (entry.capabilities?.length) return entry.capabilities.filter((c) => MEDIA_CAPABILITIES.includes(c));
  if (isMediaCli(entry)) return [];
  const meta = registry.get(entry.provider?.trim().toLowerCase());
  return meta?.sharedEntryCapabilities?.filter((c) => meta.capabilities?.includes(c)) ?? meta?.capabilities ?? [];
}

function mediaEntryRef(entry, capability, registry) {
  if (isMediaCli(entry)) return entry.command || 'cli';
  const provider = entry.provider?.trim().toLowerCase() || 'unknown';
  const model = entry.model?.trim() || registry.get(provider)?.defaultModels?.[capability] || 'default';
  const ref = `${provider}/${model}`;
  const pin = entry.profile || entry.preferredProfile;
  return pin ? `${ref}@${pin}` : ref;
}

// tools.media.models 是三个入口共用的数组。preferredModel 仅调整顺序，空列表表示重新自动发现。
function attachmentPlan(media, routes) {
  const registry = routes.registry;
  const models = media?.models ?? [];
  const paid = new Set();
  const patch = {};
  const kept = [];
  const explicit = new Set();
  const lost = new Set();
  const safeEntry = (entry, cap, automatic = false) => {
    if (isMediaCli(entry)) {
      return /^(whisper|whisper-cli|parakeet-mlx|sherpa-onnx-offline)$/.test(entry.command?.split('/').at(-1));
    }
    return routes.safeAttachment(entry, cap, media?.[cap], automatic);
  };
  for (const entry of models) {
    const known = mediaEntryCapabilities(entry, registry);
    const unknownCaps = !known.length && !isMediaCli(entry) && registry.has(entry.provider) &&
      !registry.get(entry.provider).capabilities;
    const caps = unknownCaps ? MEDIA_CAPABILITIES : known;
    // 没有注册能力的条目也要清理其中的按量配置，但保留的条目不能阻止宿主自动发现。
    if (!caps.length && entry?.provider && !safeEntry(entry, 'image')) {
      paid.add(mediaEntryRef(entry, 'image', registry));
      continue;
    }
    const safeCaps = caps.filter((cap) => {
      const ref = mediaEntryRef(entry, cap, registry);
      if (safeEntry(entry, cap)) {
        if (!unknownCaps) explicit.add(cap);
        return true;
      }
      paid.add(ref);
      lost.add(cap);
      return false;
    });
    if (safeCaps.length === caps.length) kept.push(entry);
    else if (safeCaps.length && !unknownCaps) kept.push({ ...entry, capabilities: safeCaps });
  }
  if (!isDeepStrictEqual(kept, models)) patch.models = kept;
  for (const cap of MEDIA_CAPABILITIES) {
    const preference = media?.[cap]?.preferredModel;
    const matches = (entry) => preference && [entry.model, `${entry.provider}/${entry.model}`,
      `provider:${entry.provider}`, `cli:${entry.command}`].includes(preference) && mediaEntryCapabilities(entry, registry).includes(cap);
    if (preference && models.some(matches) && !kept.some(matches)) patch[cap] = { preferredModel: null };
    if (media?.[cap]?.enabled === false || explicit.has(cap)) continue;
    let unsafe = false;
    let memberAuto = false;
    for (const id of routes.activeProviders) {
      const meta = registry.get(id);
      if (!meta || !(meta.capabilities ?? MEDIA_CAPABILITIES).includes(cap)) continue;
      const ref = mediaEntryRef({ provider: id }, cap, registry);
      if (!safeEntry({ provider: id }, cap, true)) {
        paid.add(ref);
        unsafe = true;
      } else if (cap === 'image' || (cap === 'audio' && id === 'openai')) {
        memberAuto = true;
      }
    }
    if (unsafe || (lost.has(cap) && !memberAuto)) patch[cap] = { ...patch[cap], enabled: false };
  }
  return { paid: [...paid], patch };
}

function modelSlots(owner, agent) {
  const fields = [
    ['model', 'chat', owner?.model],
    ['subagents.model', 'auxiliary', owner?.subagents?.model],
    ['utilityModel', 'auxiliary', owner?.utilityModel],
  ];
  for (const [field, role, model] of [
    ['decisionModel', 'decision', owner?.decisionModel], ['compaction.model', 'auxiliary', owner?.compaction?.model],
    ['tts.summaryModel', 'auxiliary', owner?.tts?.summaryModel],
  ]) {
    if (model !== undefined) fields.push([field, role, model]);
  }
  const search = owner?.memory?.search;
  if (search?.enabled !== false && (search?.model || search?.provider || search?.fallback || search?.remote?.apiKey) &&
      (search.provider !== 'local' || (search.fallback && !['none', 'local'].includes(search.fallback)))) {
    fields.push(['memory.search', 'embedding', search]);
  }
  for (const [key, value] of Object.entries(owner ?? {})) {
    if (/^(?:image|pdf|audio|voice|video|music|speech|media|transcription).*Model$/i.test(key)) fields.push([key, 'media', value]);
  }
  for (const [key, value] of Object.entries(owner?.mediaModels ?? {})) {
    fields.push([`mediaModels.${key}`, 'media', value]);
  }
  return fields.map(([field, role, model]) => ({ field, role, model, agent, expected: model }));
}

function slotRefs(slot) {
  if (slot.role === 'embedding') {
    if (slot.model?.enabled === false) return [];
    return [...(slot.model.provider === 'local' ? [] : [`${slot.model.provider ?? 'auto'}/${slot.model.model ?? 'embedding'}`]),
      ...(slot.model.fallback && !['none', 'local'].includes(slot.model.fallback) ? [`${slot.model.fallback}/embedding`] : [])];
  }
  return [modelPrimary(slot.model), ...(slot.model?.fallbacks ?? slot.candidates ?? [])].filter(Boolean);
}

async function defaultPluginDeny(ctx, step, deny, agents, env, preOnboardDefaults, extraProviders = []) {
  const { value: media } = await readConfigJson(ctx, step, 'tools.media');
  const providers = new Set(extraProviders);
  const bareModels = new Set();
  function addModel(ref) {
    if (typeof ref !== 'string' || !ref.trim()) return;
    if (ref.includes('/')) providers.add(providerOf(ref));
    else bareModels.add(ref.trim());
  }
  // Talk can already use a provider before it has an entry in the agent model list.
  for (const path of preOnboardDefaults) {
    if (path.startsWith('talk.realtime.providers.')) providers.add(path.slice('talk.realtime.providers.'.length));
  }
  const { value: talk } = await readConfigJson(ctx, step, 'talk');
  const { value: streaming } = await readConfigJson(ctx, step, VOICE_STREAMING_PATH);
  for (const section of [talk, talk?.realtime, streaming]) {
    for (const id of [section?.provider, ...Object.keys(section?.providers ?? {})]) {
      if (id) providers.add(providerOf(id));
    }
    if (!section?.provider) addModel(section?.model);
  }
  for (const owner of [agents?.defaults, ...(agents?.list ?? []), ...Object.values(agents?.entries ?? {})]) {
    for (const slot of modelSlots(owner)) slotRefs(slot).forEach(addModel);
    Object.keys(owner?.models ?? {}).forEach(addModel);
    (owner?.modelPolicy?.allow ?? []).forEach(addModel);
    // These legacy overrides can still be present before OpenClaw migrates them.
    for (const model of [owner?.heartbeat?.model, owner?.compaction?.memoryFlush?.model]) {
      slotRefs({ model }).forEach(addModel);
    }
  }
  for (const section of [media, ...MEDIA_CAPABILITIES.map(cap => media?.[cap])]) {
    for (const entry of section?.models ?? []) {
      if (typeof entry === 'string') addModel(entry);
      else if (entry && !isMediaCli(entry)) {
        if (entry.provider) providers.add(providerOf(entry.provider));
        else addModel(entry.model);
      }
    }
    const preferred = section?.preferredModel;
    if (preferred?.startsWith('provider:')) providers.add(providerOf(preferred.slice('provider:'.length)));
    else if (!preferred?.startsWith('cli:')) addModel(preferred);
  }
  if (bareModels.size) {
    const { value: configuredProviders } = await readConfigJson(ctx, step, 'models.providers');
    const { splitTrailingAuthProfile } = await import('openclaw/plugin-sdk/model-ref-parse');
    const { buildModelAliasIndex, resolveModelRefFromString, DEFAULT_PROVIDER } = await import('openclaw/plugin-sdk/agent-runtime');
    const selection = { cfg: { agents, models: { providers: configuredProviders } }, defaultProvider: DEFAULT_PROVIDER,
      allowPluginNormalization: false, allowManifestNormalization: false };
    const aliasIndex = buildModelAliasIndex(selection);
    for (const raw of bareModels) {
      const resolved = resolveModelRefFromString({ ...selection, raw, aliasIndex });
      const { model } = splitTrailingAuthProfile(raw);
      const matches = Object.entries(configuredProviders ?? {}).filter(([, config]) =>
        config.models?.some(entry => entry.id === model));
      if (!resolved?.alias && matches.length) {
        for (const [id] of matches) providers.add(providerOf(id));
      } else if (resolved) providers.add(resolved.ref.provider);
    }
  }
  if (!providers.size) return deny;
  // Provider IDs and plugin IDs can differ (e.g. ollama-cloud is supplied by ollama).
  const { resolveOwningPluginIdsForProvider } = await import('openclaw/plugin-sdk/provider-catalog-runtime');
  const usedPlugins = new Set(providers);
  for (const provider of providers) {
    for (const id of resolveOwningPluginIdsForProvider({ provider, env }) ?? []) usedPlugins.add(id);
  }
  return deny.filter(id => !usedPlugins.has(id));
}

function changeSlot(patch, slot, part, value) {
  const field = part ? `${slot.field}.${part}` : slot.field;
  if (slot.agent) patchMainAgent(patch, slot.agent, field, value);
  else setNestedPath(patch, `agents.defaults.${field}`, value);
  if (!part) slot.expected = value ?? undefined;
  else {
    slot.expected = { ...slot.expected };
    if (value === null) delete slot.expected[part];
    else slot.expected[part] = value;
  }
}

// 这些工具在没有显式模型时会从有密钥的提供方中自动选择。仅当本次清理
// 移除了主助手实际能用的最后一个显式模型时，停用对应工具，防止再次走按量账户。
function toolsLosingMediaRoute(slots) {
  const refs = (field, property) => slots.filter((slot) => slot.field === field)
    .map((slot) => slot[property]).reverse()
    .find((model) => modelPrimary(model) || model?.fallbacks?.length);
  const tools = [];
  for (const [tool, fields] of [
    ['image', ['imageModel']], ['pdf', ['pdfModel', 'imageModel']],
    ['image_generate', ['mediaModels.image', 'imageGenerationModel']],
    ['video_generate', ['mediaModels.video', 'videoGenerationModel']],
    ['music_generate', ['mediaModels.music', 'musicGenerationModel']],
  ]) {
    if (fields.some((field) => refs(field, 'model')) && !fields.some((field) => refs(field, 'expected'))) tools.push(tool);
  }
  return tools;
}

async function verifySubscriptionSlots(ctx, step, slots, main, disabledTools, mediaPatch) {
  const agents = (await readConfigJson(ctx, step, 'agents')).value;
  const saved = findMainAgent(agents);
  if (normalizeAgentId(saved.id) !== normalizeAgentId(main.id) || (main.entry && !saved.entry)) {
    throw new SetupStepError({ step, rawOutput: `保存后无法核对主助手 ${main.id}。` });
  }
  if (disabledTools.some((tool) => !saved.entry?.tools?.deny?.includes(tool))) {
    throw new SetupStepError({ step, rawOutput: '保存后主助手仍可自动调用已清空模型的媒体工具。' });
  }
  // CLI 迁移旧结构时可能在另一条路径生成模型。核对原路径，也检查保存后才出现的槽位。
  const keyOf = (slot) => `${slot.agent ? 'agent' : 'defaults'}.${slot.field}`;
  const planned = new Set(slots.map(keyOf));
  const savedSlots = [...modelSlots(agents?.defaults), ...(saved.entry ? modelSlots(saved.entry, saved) : [])];
  const added = savedSlots.filter((slot) => !planned.has(keyOf(slot)) && slotRefs(slot).length);
  const checked = [];
  for (const slot of [...slots, ...added]) {
    const path = `${slot.agent ? saved.path : 'agents.defaults'}.${slot.field}`;
    const { value } = await readConfigJson(ctx, step, path);
    if (slot.role === 'embedding') {
      const local = slot.expected.provider === 'local';
      if (local ? (value?.provider !== 'local' || value?.fallback !== 'none') : value?.enabled !== false) {
        throw new SetupStepError({ step, rawOutput: `${path} 的远程嵌入模型仍已启用。` });
      }
      continue;
    }
    if (modelPrimary(value) !== modelPrimary(slot.expected) || !isDeepStrictEqual(value?.fallbacks, slot.expected?.fallbacks)) {
      throw new SetupStepError({ step, command: formatCommand(ctx.bin, ['config', 'get', path, '--json']),
        rawOutput: `${path} 读回的模型与会员设置不符。` });
    }
    if (slot.role !== 'chat' && modelPrimary(value)) checked.push({ ref: modelPrimary(value), role: slot.role });
    for (const ref of value?.fallbacks ?? []) checked.push({ ref, role: slot.role });
  }
  const chat = await resolveSetupChatModel(ctx, step, saved, agents);
  checked.push({ ref: chat.ref, role: 'chat' });
  const routes = await subscriptionRoutes(ctx, step, saved, agents, checked.map(({ ref }) => ref), chat.status);
  const unsafe = checked.find(({ ref, role }) => !routes.isMember(ref, role));
  if (unsafe) throw new SetupStepError({ step, rawOutput: `保存后无法确认 ${unsafe.ref} 只走会员账户。` });
  const media = (await readConfigJson(ctx, step, 'tools.media')).value;
  for (const [key, change] of Object.entries(mediaPatch)) {
    const matches = key === 'models' ? isDeepStrictEqual(media?.models, change) :
      Object.entries(change).every(([field, value]) => media?.[key]?.[field] === (value ?? undefined));
    if (!matches) throw new SetupStepError({ step, rawOutput: `tools.media.${key} 读回的附件设置与会员选择不符。` });
  }
  const remaining = attachmentPlan(media, routes).paid;
  if (remaining.length) throw new SetupStepError({ step, rawOutput: `附件仍可能使用按量模型 ${remaining.join('、')}。` });
}

async function resolveSetupChatModel(ctx, step, main, agents, allowMissing) {
  const configured = modelPrimary(main.entry?.model) || modelPrimary(agents?.defaults?.model);
  if (configured?.includes('/') && !configured.includes('${')) return { ref: configured, model: configured };
  const args = ['models', 'status', '--json', '--agent', main.id];
  const status = parseJsonOutput(await execOrThrow(ctx, { step, args }));
  if (allowMissing && !configured && !status?.resolvedDefault) return {};
  if (!status?.resolvedDefault?.includes('/') || status.resolvedDefault.includes('${')) {
    throw new SetupStepError({ step, command: formatCommand(ctx.bin, args),
      rawOutput: `无法解析主聊天模型 ${configured ?? main.id} 的账户路由。` });
  }
  let ref = configured;
  if (!ref || ref.includes('${')) {
    const { splitTrailingAuthProfile } = await import('openclaw/plugin-sdk/model-ref-parse');
    const resolved = splitTrailingAuthProfile(status.resolvedDefault);
    const pin = [configured, status.defaultModel].filter(Boolean)
      .map((value) => splitTrailingAuthProfile(value).profile).find(Boolean) ?? resolved.profile;
    ref = pin ? `${resolved.model}@${pin}` : resolved.model;
  }
  return { ref, model: status.resolvedDefault, status };
}

export async function stepConfigureFallbacks(options = {}) {
  const ctx = normalizeContext(options);
  const step = '第 8/10 步：设置默认备用模型';
  ctx.io.log(step);

  const listArgs = ['models', 'list', '--all', '--json'];
  const patchArgs = ['config', 'patch', '--stdin'];
  if (ctx.dryRun) {
    logDryRun(ctx, listArgs);
    logDryRun(ctx, ['config', 'get', 'agents', '--json'], '检查聊天备用、子助手、辅助和决策模型、媒体工具、附件及其实际账户和轮换顺序');
    logDryRun(ctx, patchArgs, '按选择更新模型，选择只用会员时逐项读回模型和账户路由');
    return { ok: true, dryRun: true };
  }

  let providerModels;
  try {
    const list = await execOrThrow(ctx, { step, args: listArgs });
    const entries = JSON.parse(list.stdout).models;
    const available = new Set(entries.filter((entry) => entry?.available === true).map((entry) => entry.key));
    providerModels = Object.values(FALLBACK_MODEL_BY_PROVIDER).filter((key) => available.has(key));
  } catch {
    ctx.io.log('没能读取已登录的模型服务，跳过自动补入，仍检查已有备用。');
  }

  let agents;
  try {
    agents = (await readConfigJson(ctx, step, 'agents')).value;
  } catch {
    ctx.io.log('没能读取现有模型设置，跳过备用模型设置');
    return { ok: true, partialError: true };
  }
  const main = findMainAgent(agents);
  const defaults = agents?.defaults;
  const slots = modelSlots(defaults);
  for (const slot of slots) {
    const primary = slot.model?.primary;
    if (!['model', 'subagents.model', 'utilityModel'].includes(slot.field) || !providerModels || !primary || Array.isArray(slot.model.fallbacks)) continue;
    const candidates = slot.role === 'chat' ? providerModels : [defaults.model?.primary, ...providerModels];
    slot.candidates = [...new Set(candidates.filter((key) => key && key !== primary))];
  }
  if (main.entry) slots.push(...modelSlots(main.entry, main));
  const media = (await readConfigJson(ctx, step, 'tools.media')).value;
  const chat = await resolveSetupChatModel(ctx, step, main, agents, !media && !slots.some((slot) => slotRefs(slot).length));
  if (!chat.ref) return { ok: true, skipped: true };
  const chatPrimary = chat.ref;
  let isMember;
  let membersOnly = false;
  let mediaPlan = { paid: [], patch: {} };
  if (Object.hasOwn(MEMBERSHIP_ENDPOINTS, providerOf(chat.model))) {
    const refs = [{ ref: chatPrimary, role: 'chat' }];
    for (const slot of slots) {
      const values = slot.role === 'chat' ? slot.model?.fallbacks ?? slot.candidates ?? [] : slotRefs(slot);
      for (const ref of values) refs.push({ ref, role: slot.role });
    }
    const routes = await subscriptionRoutes(ctx, step, main, agents, refs.map(({ ref }) => ref), chat.status);
    isMember = routes.isMember;
    mediaPlan = attachmentPlan(media, routes);
    const paid = [...new Set([...refs.filter(({ ref, role }) => role === 'embedding' || !isMember(ref, role)).map(({ ref }) => ref),
      ...mediaPlan.paid])];
    if (paid.length) {
      if (slots.some((slot) => slot.role === 'media' && slotRefs(slot).some((ref) => !isMember(ref)))) {
        ctx.io.log('只用会员会一并清理媒体模型。如果图片、PDF 或生成工具没有会员模型可用，主助手会停用对应工具，防止自动改走按量服务。');
      }
      if (mediaPlan.paid.length) ctx.io.log('附件处理是全局设置。只用会员会移除可能按量的附件模型，并关闭会自动选用按量服务的图片、音频或视频处理。');
      membersOnly = await askUntilValid(ctx,
        `检测到按量计费模型（${paid.join('、')}），要只用会员额度、不把按量计费模型设为备用吗？[Y/n] `, parseYesDefault);
    }
    if (membersOnly && !isMember(chatPrimary)) {
      throw new SetupStepError({ step, rawOutput: `主聊天模型 ${chatPrimary} 没有可确认的纯会员路由。请先选择会员账户。` });
    }
  }

  const patch = membersOnly && Object.keys(mediaPlan.patch).length ? { tools: { media: mediaPlan.patch } } : {};
  let firstFallbacks;
  for (const slot of slots) {
    if (slot.role === 'embedding') {
      if (membersOnly) {
        if (slot.model.provider === 'local') changeSlot(patch, slot, 'fallback', 'none');
        else changeSlot(patch, slot, 'enabled', false);
      }
      continue;
    }
    const existing = slot.model?.fallbacks;
    const candidates = existing ?? slot.candidates;
    let fallbacks = membersOnly ? candidates?.filter((ref) => isMember(ref, slot.role)) : candidates;
    const primary = modelPrimary(slot.model);
    if (membersOnly && primary && slot.role !== 'chat' && !isMember(primary, slot.role)) {
      // 媒体模型只能提升同一用途已有的会员备用；聊天模型不保证能生成图片或处理 PDF。
      const replacement = slot.role === 'media' ? fallbacks?.[0] : slot.role === 'decision' ? '' : chatPrimary;
      changeSlot(patch, slot, typeof slot.model === 'string' ? '' : 'primary', replacement ?? null);
      if (replacement && fallbacks) fallbacks = fallbacks.filter((ref) => ref !== replacement);
    }
    if (candidates?.length && !isDeepStrictEqual(fallbacks, existing)) {
      changeSlot(patch, slot, 'fallbacks', fallbacks);
      firstFallbacks ??= fallbacks;
    }
  }
  const disabledTools = membersOnly ? toolsLosingMediaRoute(slots) : [];
  if (disabledTools.length) {
    const deny = new Set([...(main.entry?.tools?.deny ?? []), ...disabledTools]);
    patchMainAgent(patch, main, 'tools.deny', [...deny]);
  }
  const keptChat = slots[0].model?.fallbacks;
  if (Array.isArray(keptChat) && slots[0].model === slots[0].expected) {
    ctx.io.log(
      `保留你原来设好的备用顺序：${keptChat.length ? keptChat.join('、') : '不用备用'}。刚登录的服务不会自动加进去，要用的话在 OpenClaw 设置里改。`
    );
  }
  if (!Object.keys(patch).length) return { ok: true, skipped: true };

  try {
    await execOrThrow(ctx, { step, args: patchArgs, input: JSON.stringify(patch) });
  } catch (error) {
    if (membersOnly) throw error;
    ctx.io.log('没能设置备用模型，继续安装');
    return { ok: true, partialError: true };
  }
  if (membersOnly) {
    await verifySubscriptionSlots(ctx, step, slots, main, disabledTools, mediaPlan.patch);
    if (disabledTools.length) ctx.io.log(`主助手已停用缺少会员模型的工具：${disabledTools.join('、')}。`);
    ctx.io.log('已核对聊天备用、子助手、辅助和决策模型、媒体工具、附件处理以及会员账户路由。');
  } else {
    ctx.io.log(`已设置备用模型：额度用完时依次换 ${firstFallbacks.join('、')}。`);
  }
  return { ok: true, skipped: false };
}

const GATEWAY_START_ATTEMPTS = 3;

export async function stepRestartGateway(options = {}) {
  const ctx = normalizeContext(options);
  const step = '第 9/10 步：重启 OpenClaw 网关';
  ctx.io.log('第 9/10 步：重启 OpenClaw 网关，让刚才的设置生效...');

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

  if (!installed) {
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
    // 照 OpenClaw：终端里非空的值优先，留空等于没设；变量名在 Mac 和 Linux 上区分大小写
    const saved = configEnv[name];
    const terminal = env[name]?.trim() ? env[name] : undefined;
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
    if (typeof value === 'string' && value.trim()) out[key] = value;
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
async function readServiceEnvSources(configFilePath) {
  let text;
  try {
    text = readFileSync(configFilePath, 'utf8');
  } catch (error) {
    return { config: error?.code === 'ENOENT' ? undefined : null };
  }
  try {
    return { config: await resolveConfigIncludes(await parseRawConfigText(text), dirname(configFilePath), 0) };
  } catch {
    return { config: null };
  }
}

// 照 OpenClaw 的规则展开 $include：路径相对所在文件，多个文件依次深合并（数组拼接），同级的其他键覆盖被引入的内容
const MAX_INCLUDE_DEPTH = 10;
async function resolveConfigIncludes(value, baseDir, depth) {
  if (value === null) throw new Error('unreadable config');
  if (Array.isArray(value)) return Promise.all(value.map((item) => resolveConfigIncludes(item, baseDir, depth)));
  if (!value || typeof value !== 'object') return value;
  const rest = {};
  for (const [key, child] of Object.entries(value)) {
    if (key !== '$include') rest[key] = await resolveConfigIncludes(child, baseDir, depth);
  }
  if (!Object.hasOwn(value, '$include')) return rest;
  if (depth >= MAX_INCLUDE_DEPTH) throw new Error('include too deep');
  const items = Array.isArray(value.$include) ? value.$include : [value.$include];
  let included = {};
  for (const item of items) {
    if (typeof item !== 'string') throw new Error('bad include');
    const filePath = resolve(baseDir, item);
    const child = await resolveConfigIncludes(await parseRawConfigText(readFileSync(filePath, 'utf8')), dirname(filePath), depth + 1);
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
      // 进程起来不等于能用：要本机真连上，第 10 步才读得到设备列表和证书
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
  return showOwnerQr(ctx, '第 10/10 步：生成手机配对码', RETRY_SETUP_HINT);
}

async function showOwnerQr(ctx, step, hint) {
  ctx.io.log(step);
  if (ctx.dryRun) {
    logDryRun(ctx, ['devices', 'list', '--json']);
    logDryRun(ctx, ['qr', '--json', '--no-ascii'], '仅在还没有配对主人手机时执行');
    return { ok: true, dryRun: true };
  }

  const devicesArgs = ['devices', 'list', '--json'];
  const devicesResult = await execOrThrow(ctx, {
    step,
    args: devicesArgs,
    stdio: 'pipe',
    hint,
  });

  let ownerExists = false;
  try {
    ownerExists = hasOwnerDevice(devicesResult.stdout);
  } catch {
    throw new SetupStepError({
      step,
      command: formatCommand(ctx.bin, devicesArgs),
      hint: '无法读取已配对设备列表。' + hint,
    });
  }

  if (ownerExists) {
    ctx.io.log('主人手机已配对，可以直接使用。');
    return { ok: true, ownerExists: true };
  }

  const qr = await issueAndDisplayQr(ctx, { step, hint });
  ctx.io.log('请用主人手机上的 Vivic 扫这个码。');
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
    await stepApplyDefaults({ ...stepOptions, preOnboardDefaults, extraProviders: onboardRes.extra });
    await stepConfigureTimezone(stepOptions);
    await stepConfigureModels({ ...stepOptions, keepModels: Boolean(onboardRes?.kept) });
    await stepConfigureFallbacks(stepOptions);
    await stepRestartGateway(stepOptions);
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
  try {
    return await showOwnerQr(ctx, '生成主人手机配对码', RETRY_PAIR_HINT);
  } catch (err) {
    if (err instanceof SetupStepError && !err.logged) {
      ctx.io.error(err.format());
      err.logged = true;
    }
    throw err;
  }
}
