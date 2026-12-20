import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { PassThrough } from 'node:stream';
import { join, relative, resolve } from 'node:path';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { atomicFile } from '../scripts/lib/files.mjs';
import { loadOrCreateIdentity, writeRelayStatus } from '../plugins/relay/lib/identity.js';


import {
  REPO_ROOT,
  DEFAULT_CONFIG_ENTRIES,
  FALLBACK_MODEL_BY_PROVIDER,
  SetupStepError,
  buildPluginConfirmPrompt,
  parseVersion,
  compareVersions,
  readPluginManifests,
  extractInstalledPluginIds,
  hasOwnerDevice,
  hasNonEmptyCredentialValue,
  isGatewayServiceInstalled,
  isGatewayRuntimeRunning,
  runSetup,
  runPair,
  resolveRelayStateDir,
  runVoiceKey,
  createSecretReader,
  snapshotPreOnboardDefaults,
  stepInstallDeps,
  stepCheckVersion,
  stepInstallPlugins,
  stepRunOnboard,
  stepApplyDefaults,
  stepConfigureModels,
  stepConfigureFallbacks,
  stepRestartGateway,
  stepShowOwnerQr,
  withoutLocalBins,
  detectMacSystemProxy,
  buildNpmPluginInstallEnv,
  parseRawProxyUrlFromConfigText,
  configureSystemProxy,
} from '../scripts/lib/setup-steps.mjs';

function createIo() {
  const logs = [];
  const errors = [];
  return {
    logs,
    errors,
    io: {
      log: (msg) => logs.push(msg),
      error: (msg) => errors.push(msg),
    },
  };
}

function createFakeExec(handler) {
  const calls = [];
  const exec = (bin, args, options = {}) => {
    const record = { bin, args: [...args], stdio: options.stdio ?? 'pipe' };
    if (options.cwd !== undefined) record.cwd = options.cwd;
    if (options.input !== undefined) record.input = options.input;
    calls.push(record);
    return handler(bin, args, options, calls.length - 1);
  };
  return { calls, exec };
}

const ok = (stdout = '') => ({ status: 0, stdout, stderr: '', error: null });
const notFound = (path) => ({ status: 1, stdout: '', stderr: `Config path not found: ${path}\n`, error: null });

function tempState(t) {
  const dir = mkdtempSync(join(tmpdir(), 'vivic-setup-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function mergeInto(target, patch) {
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete target[k];
    else if (v && typeof v === 'object' && !Array.isArray(v)) {
      if (!target[k] || typeof target[k] !== 'object') target[k] = {};
      mergeInto(target[k], v);
    } else target[k] = v;
  }
  return target;
}

const expectedDeniedPlugins = [
  'canvas', 'vivic-phone', 'vivic-migrate', 'cua-computer', 'github',
  'file-transfer', 'deep-research', 'skill-workshop', 'linux-node', 'geolocation', 'anthropic',
];

const expectedTalk = {
  mode: 'realtime', provider: 'vivic', transport: 'gateway-relay', brain: 'agent-consult',
  consultRouting: 'provider-direct', providers: { vivic: {} },
};

function configGet(config, path) {
  const value = path.replace(/\[(\d+)\]/g, '.$1').split('.').reduce((part, key) => part?.[key], config);
  return value === undefined ? notFound(path) : ok(JSON.stringify(value));
}

test('公共原子写入只允许一次新建，替换失败会保留原件并清理临时文件', async t => {
  const dir = join(tempState(t), 'workspace');
  const target = join(dir, 'template');
  const put = value => atomicFile(target, temp => writeFileSync(temp, value));
  const writes = await Promise.allSettled([put('first'), put('second')]);
  assert.deepEqual(writes.map(r => r.status).sort(), ['fulfilled', 'rejected']);
  assert.equal(writes.find(r => r.status === 'rejected').reason.code, 'EEXIST');
  const original = readFileSync(target, 'utf8');
  assert.ok(['first', 'second'].includes(original));
  await assert.rejects(atomicFile(target, temp => {
    writeFileSync(temp, 'unfinished');
    throw new Error('interrupted');
  }, true), /interrupted/);
  assert.equal(readFileSync(target, 'utf8'), original);
  await atomicFile(target, temp => writeFileSync(temp, 'replacement'), true);
  assert.equal(readFileSync(target, 'utf8'), 'replacement');
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(target).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(dir), ['template']);
});

test('readPluginManifests reads all 6 plugin IDs and absolute paths in order', () => {
  const plugins = readPluginManifests(REPO_ROOT);
  assert.deepEqual(
    plugins.map((p) => p.id),
    ['vivic-space', 'vivic-voice', 'vivic-replies', 'vivic-relay', 'vivic-maps', 'vivic-home']
  );
  assert.deepEqual(
    plugins.map((p) => p.absPath),
    [
      resolve(REPO_ROOT, 'plugins/space'),
      resolve(REPO_ROOT, 'plugins/voice'),
      resolve(REPO_ROOT, 'plugins/replies'),
      resolve(REPO_ROOT, 'plugins/relay'),
      resolve(REPO_ROOT, 'plugins/maps'),
      resolve(REPO_ROOT, 'plugins/home'),
    ]
  );
});

test('DEFAULT_CONFIG_ENTRIES contains the expected default paths and values', () => {
  assert.deepEqual(DEFAULT_CONFIG_ENTRIES, [
    ['gateway.bind', 'lan'],
    ['gateway.tls.enabled', true],
    ['gateway.tls.autoGenerate', true],
    ['plugins.entries.vivic-replies.hooks.allowConversationAccess', true],
    ['plugins.entries.vivic-home.hooks.allowConversationAccess', true],
    ['plugins.entries.canvas.enabled', false],
    ['plugins.deny', expectedDeniedPlugins],
    ['plugins.entries.memory-core.config.dreaming.enabled', false],
    ['agents.defaults.userTimezone', 'Asia/Shanghai'],
    ['tools.deny', ['canvas']],
  ]);
});

test('parseVersion and compareVersions handle OpenClaw version strings accurately', () => {
  assert.equal(parseVersion('openclaw 2026.11.7\n')?.raw, '2026.11.7');
  assert.equal(parseVersion('openclaw/2026.11.10 darwin-arm64 node-v24.1.0')?.raw, '2026.11.10');
  assert.equal(compareVersions('2026.11.7', '2026.11.7'), 0);
  assert.ok(compareVersions('2026.11.8', '2026.11.7') > 0);
  assert.ok(compareVersions('2026.12.0', '2026.11.7') > 0);
  assert.ok(compareVersions('2027.1.0', '2026.11.7') > 0);
  assert.ok(compareVersions('2026.11.6', '2026.11.7') < 0);
  assert.ok(compareVersions('2026.11.7-beta.1', '2026.11.7') < 0);
});

test('hasOwnerDevice requires paired mobile (android/ios, case-insensitive) with operator.admin, ignoring web/desktop', () => {
  assert.equal(
    hasOwnerDevice(
      JSON.stringify({
        pending: [{ deviceId: 'p1', platform: 'ios', scopes: ['operator.admin'] }],
        paired: [
          { deviceId: 'w1', platform: 'web', scopes: ['operator.admin'] },
          { deviceId: 'm1', platform: 'darwin', scopes: ['operator.admin'] },
          { deviceId: 'd1', platform: 'macos', scopes: ['operator.admin'] },
          { deviceId: 'a1', platform: 'android', scopes: ['operator.read', 'operator.write'] },
        ],
      })
    ),
    false
  );
  assert.equal(
    hasOwnerDevice(
      JSON.stringify({
        pending: [],
        paired: [{ deviceId: 'd1', platform: 'Android', scopes: ['operator.admin', 'operator.write'] }],
      })
    ),
    true
  );
  assert.equal(
    hasOwnerDevice(
      JSON.stringify({
        pending: [],
        paired: [{ deviceId: 'd2', platform: 'iOS', scopes: ['operator.admin'] }],
      })
    ),
    true
  );
});

test('extractInstalledPluginIds, hasNonEmptyCredentialValue, and gateway status helpers work accurately', () => {
  assert.deepEqual(
    [...extractInstalledPluginIds('[{"id":"vivic-space"},{"id":"vivic-voice","installed":false}]')],
    ['vivic-space']
  );
  assert.deepEqual(
    [...extractInstalledPluginIds('{"plugins":[{"id":"vivic-replies"},{"id":"other-plugin","status":"not-installed"}]}')],
    ['vivic-replies']
  );

  assert.equal(hasNonEmptyCredentialValue('secret'), true);
  assert.equal(hasNonEmptyCredentialValue({ source: 'env', id: 'MY_TOKEN' }), true);
  assert.equal(hasNonEmptyCredentialValue('   '), false);
  assert.equal(hasNonEmptyCredentialValue({}), false);
  assert.equal(hasNonEmptyCredentialValue(null), false);

  assert.equal(isGatewayServiceInstalled({ service: { installed: true, running: false } }), true);
  assert.equal(isGatewayServiceInstalled({ service: { installed: false } }), false);
  assert.equal(isGatewayRuntimeRunning({ service: { loaded: true }, runtime: { status: 'stopped' } }), false);
  // OpenClaw 2026.11.7 实际结构：服务状态在 service.runtime；前台 gateway run 只体现为 rpc.ok
  assert.equal(isGatewayRuntimeRunning({ service: { loaded: true, runtime: { status: 'running' } } }), true);
  assert.equal(isGatewayRuntimeRunning({ service: { loaded: false, runtime: { status: 'unknown' } }, rpc: { ok: true } }), true);
  assert.equal(isGatewayRuntimeRunning({ service: { loaded: false, runtime: { status: 'unknown' } }, rpc: { ok: false } }), false);
  assert.equal(isGatewayRuntimeRunning({ service: { loaded: false }, runtime: { status: 'running' } }), true);
});

test('runSetup requires interactive stdin and stdout TTY before step 1 (even with --yes), unless --dry-run', async () => {
  for (const [isStdinTTY, isStdoutTTY] of [
    [false, true],
    [true, false],
    [false, false],
  ]) {
    const { errors, io } = createIo();
    const { calls, exec } = createFakeExec(() => {
      throw new Error('must not run any command when not interactive TTY');
    });

    await assert.rejects(
      () =>
        runSetup({
          exec,
          io,
          yes: true,
          isStdinTTY,
          isStdoutTTY,
          hasNodeModules: () => false,
        }),
      (err) => {
        assert.ok(err instanceof SetupStepError);
        assert.equal(err.hint, '安装向导要在终端里一步步回答问题，请直接在终端窗口里运行安装命令：curl -fsSL https://vivic.example.com/install | bash');
        return true;
      }
    );
    assert.equal(calls.length, 0);
    assert.ok(errors.join('\n').includes('安装向导要在终端里一步步回答问题，请直接在终端窗口里运行安装命令：curl -fsSL https://vivic.example.com/install | bash'));
  }
});

test('stepInstallDeps runs npm ci in repo root when node_modules is missing, respects NPM_BIN, and skips when present', async () => {
  const { io } = createIo();

  {
    const { calls, exec } = createFakeExec(() => ok());
    const res = await stepInstallDeps({
      exec,
      io,
      env: { NPM_BIN: '/custom/npm' },
      rootDir: REPO_ROOT,
      hasNodeModules: () => false,
    });
    assert.equal(res.skipped, false);
    assert.deepEqual(calls, [
      {
        bin: '/custom/npm',
        args: ['ci', '--omit=dev', '--no-audit', '--no-fund'],
        stdio: 'inherit',
        cwd: REPO_ROOT,
      },
    ]);
  }

  {
    const { calls, exec } = createFakeExec(() => {
      throw new Error('should not run npm ci when node_modules exists');
    });
    const res = await stepInstallDeps({
      exec,
      io,
      env: {},
      rootDir: REPO_ROOT,
      hasNodeModules: () => true,
    });
    assert.equal(res.skipped, true);
    assert.equal(calls.length, 0);
  }
});

test('runSetup snapshots defaults BEFORE onboard so onboard-written gateway.bind=loopback is overridden with lan, while re-run preserves existing values', async (t) => {
  const stateDir = tempState(t);
  const { logs, errors, io } = createIo();
  const confirmPrompts = [];
  const qrRenderCalls = [];
  let onboardDone = false;
  const config = { agents: { defaults: {} } };
  const configuredModels = config.agents.defaults;


  const { calls, exec } = createFakeExec((bin, args, options) => {
    if (args[0] === '--input-type=module') return ok('{"provider":null}');
    if (bin === 'npm') return ok();
    const key = args.join(' ');
    if (key === '--version') return ok('openclaw 2026.11.12\n');
    if (key === 'plugins list --json') return ok('{"plugins":[]}\n');
    if (args[0] === 'plugins' && args[1] === 'install') return ok();
    if (args[0] === 'onboard') {
      onboardDone = true;
      return ok();
    }
    if (args[0] === 'config' && args[1] === 'get' && args[3] === '--json') {
      // Before onboard: config file does not exist yet (ENOENT)
      if (!onboardDone) {
        return { status: 1, stdout: '', stderr: 'ENOENT: no such file or directory, open ~/.openclaw/openclaw.json\n', error: null };
      }
      // After onboard: onboard wrote gateway.bind=loopback, auth not configured yet
      if (args[2] === 'gateway.bind') return ok('"loopback"\n');
      return configGet(config, args[2]);
    }
    if (args[0] === 'config' && args[1] === 'patch') {
      if (!args.includes('--dry-run')) mergeInto(config, JSON.parse(options.input));
      return ok();
    }
    if (args.includes('--agent') && args[0] === 'models') return modelAuthResult(args);
    if (key === 'models auth list --provider openai --json') {
      return ok(JSON.stringify({ provider: 'openai', profiles: [{ id: 'openai:me@example.com', type: 'oauth' }] }));
    }
    if (key === 'config get agents.defaults.userTimezone') return configGet(config, 'agents.defaults.userTimezone');
    if (key === 'config set agents.defaults.userTimezone Asia/Shanghai') return ok();
    if (key === 'config get agents.defaults.model.primary') {
      if (!onboardDone) return notFound('agents.defaults.model.primary');
      return ok(`${configuredModels.model?.primary ?? 'openai/gpt-5'}\n`);
    }
    if (key === 'config get agents.defaults.subagents.model') return notFound('agents.defaults.subagents.model');
    if (key === 'config get agents.defaults.utilityModel') return notFound('agents.defaults.utilityModel');
    if (key === 'config get models.providers --json') return notFound('models.providers');
    if (key === 'models list --all --json') return ok('{"models":[{"key":"xai/grok-4.7","available":true}]}');
    if (key === 'gateway status --json') return ok('{"service":{"installed":true,"running":true}}\n');
    if (key === 'gateway restart --wait 30s') return ok();
    if (key === 'devices list --json') {
      // Browser console with operator.admin must NOT count as owner phone
      return ok('{"pending":[],"paired":[{"deviceId":"web-1","platform":"web","scopes":["operator.admin"]}]}\n');
    }
    if (key === 'qr --json --no-ascii') {
      return ok(
        JSON.stringify({
          setupCode: 'SETUP-CODE-OWNER-123',
          gatewayUrl: 'wss://192.168.1.10:18789',
          access: 'full',
        })
      );
    }
    throw new Error(`Unexpected command: ${bin} ${key}`);
  });

  const result = await runSetup({
    exec,
    io,
    env: {},
    rootDir: REPO_ROOT,
    stateDir,
    isTTY: true,
    hasNodeModules: () => false,
    confirm: async (prompt) => {
      confirmPrompts.push(prompt);
      if (prompt.includes('继续安装吗')) return 'y';
      return '';
    },
    renderQr: async (code, opts) => {
      qrRenderCalls.push({ code, opts });
      return '[QR-ART]';
    },
    getSystemProxy: () => null,
    readManagedProxy: async () => null,
  });

  assert.equal(result.ok, true);
  assert.deepEqual(errors, []);

  // Pre-onboard snapshot must occur BEFORE onboard
  const onboardIdx = calls.findIndex((c) => c.args[0] === 'onboard');
  assert.deepEqual(calls[onboardIdx].args, ['onboard', '--auth-choice', 'openai-device-code', '--skip-ui', '--skip-channels', '--skip-search', '--skip-skills']);
  assert.equal(calls[onboardIdx].stdio, 'inherit');
  const firstBindReadIdx = calls.findIndex((c) => c.args.join(' ') === 'config get gateway.bind --json');
  assert.ok(firstBindReadIdx >= 0 && firstBindReadIdx < onboardIdx, 'snapshot must happen before onboard');

  // Defaults patch still writes gateway.bind="lan" even though onboard wrote "loopback"
  const patchCalls = calls.filter((c) => c.args[0] === 'config' && c.args[1] === 'patch');
  assert.equal(patchCalls.length, 7); // 1 primary switch + 2 defaults + 2 auth + 1 models + 1 fallbacks
  // Choosing ChatGPT replaces onboard's kept openai/gpt-5 with the ChatGPT recommended model
  assert.deepEqual(JSON.parse(patchCalls[0].input), {
    agents: { defaults: { model: { primary: 'openai/gpt-6.2-astra' } } },
  });
  assert.ok(logs.some((line) => line.includes('openai/gpt-6.2-astra') && line.includes('openai/gpt-5')));
  assert.deepEqual(JSON.parse(patchCalls[2].input), {
    gateway: { bind: 'lan', tls: { enabled: true, autoGenerate: true }, trustedProxies: ['127.0.0.1', '::1'] },
    plugins: {
      deny: expectedDeniedPlugins,
      entries: {
        'memory-core': { config: { dreaming: { enabled: false } } },
        'vivic-replies': { hooks: { allowConversationAccess: true } },
        'vivic-home': { hooks: { allowConversationAccess: true } },
        canvas: { enabled: false },
      },
    },
    tools: { deny: ['canvas'] },
    agents: { defaults: { userTimezone: 'Asia/Shanghai' }, entries: { main: { identity: { name: 'Vivic' } } } },
    talk: { realtime: expectedTalk },
  });

  // Auth patch sent via stdin (token never in args, 32-byte base64url = 43 chars)
  const authPayload = JSON.parse(patchCalls[4].input);
  assert.equal(authPayload.gateway.auth.mode, 'token');
  assert.match(authPayload.gateway.auth.token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(calls.some((c) => c.args.includes(authPayload.gateway.auth.token)), false);

  // Model defaults sent as a single combined patch via stdin
  assert.deepEqual(JSON.parse(patchCalls[5].input), {
    agents: {
      defaults: {
        model: { primary: 'openai/gpt-6.2-astra' },
        subagents: { model: { primary: 'openai/gpt-6.2-sol' } },
        utilityModel: { primary: 'openai/gpt-6-luna' },
      },
    },
  });

  const modelPatchIdx = calls.indexOf(patchCalls[5]);
  const fallbackPatchIdx = calls.indexOf(patchCalls[6]);
  assert.deepEqual(calls.slice(modelPatchIdx + 1, fallbackPatchIdx).map((call) => call.args.join(' ')), [
    'models list --all --json',
    'config get agents --json', 'config get tools.media --json',
    'models auth list --json --agent main', 'models status --json --agent main',
    'config get auth --json', 'config get models.providers --json',
    'models auth order get --provider openai --json --agent main', 'models auth order get --provider xai --json --agent main',
    'config get plugins.entries.xai.config.webSearch.apiKey --json', 'models auth order get --provider kimi --json --agent main',
    'plugins list --json', 'config get env --json',
  ]);
  assert.deepEqual(JSON.parse(patchCalls[6].input).agents.defaults.model.fallbacks, ['xai/grok-4.7']);
  assert.deepEqual(calls[fallbackPatchIdx + 1].args, ['gateway', 'status', '--json']);

  // QR rendered locally via qrcode with exact options and access==="full" displays 权限：主人
  assert.deepEqual(qrRenderCalls, [
    { code: 'SETUP-CODE-OWNER-123', opts: { type: 'terminal', small: true } },
  ]);
  assert.ok(logs.includes('[QR-ART]'));
  assert.ok(logs.includes('配对码：SETUP-CODE-OWNER-123'));
  assert.ok(logs.includes('网关地址：wss://192.168.1.10:18789'));
  assert.ok(logs.includes('权限：主人'));
  assert.ok(logs.includes('请用主人手机上的 Vivic 扫这个码。'));

  // Re-run check: when all defaults already exist BEFORE onboard, defaults patch is skipped completely
  {
    const { io: io2 } = createIo();
    const { calls: calls2, exec: exec2 } = createFakeExec((_bin, args) => {
      const key = args.join(' ');
      if (key === '--version') return ok('2026.11.12');
      if (key === 'plugins list --json') {
        return ok('["vivic-space","vivic-voice","vivic-replies","vivic-relay","vivic-maps","vivic-home"]');
      }
      if (args[0] === 'onboard') return ok();
      if (args[0] === 'config' && args[1] === 'get' && args[3] === '--json') return configGet(config, args[2]);
      if (key === 'config get agents.defaults.userTimezone') return ok('"Asia/Shanghai"\n');
      if (key === 'config get agents.defaults.model.primary') return ok('"anthropic/claude"\n');
      if (key === 'models list --all --json') return { status: 1, stderr: 'list unavailable' };
      if (key === 'gateway status --json') return ok('{"service":{"installed":true}}\n');
      if (key === 'gateway restart --wait 30s') return ok();
      if (key === 'devices list --json') return ok('{"pending":[],"paired":[]}\n');
      if (key === 'qr --json --no-ascii') return ok('{"setupCode":"CODE-2","access":"full"}\n');
      if (args.includes('--agent') && args[0] === 'models') return modelAuthResult(args);
      throw new Error(`Unexpected command on re-run: ${key}`);
    });

    await runSetup({
      exec: exec2,
      io: io2,
      env: {},
      rootDir: REPO_ROOT,
      stateDir,
      isTTY: true,
      hasNodeModules: () => true,
      confirm: async () => '',
      renderQr: async () => '[QR-2]',
      getSystemProxy: () => null,
      readManagedProxy: async () => null,
    });
    assert.equal(calls2.some((c) => c.args[1] === 'patch'), false);
  }
});

test('stepApplyDefaults uses pre-onboard snapshot to preserve user-set values (including false/[]) and override unset ones', async (t) => {
  const stateDir = tempState(t);
  const { io } = createIo();

  // Pre-onboard snapshot had gateway.tls.enabled=false and tools.deny=[] set; gateway.bind was NOT set before onboard
  const { exec: snapExec } = createFakeExec((_bin, args) => {
    const key = args.join(' ');
    if (key === 'config get talk --json') return ok(JSON.stringify({ realtime: { provider: 'custom' } }));
    if (key === 'config get gateway.tls.enabled --json') return ok('false\n');
    if (key === 'config get gateway.tls.autoGenerate --json') return ok('true\n');
    if (key === 'config get plugins.entries.vivic-replies.hooks.allowConversationAccess --json') return ok('false\n');
    if (key === 'config get plugins.entries.canvas.enabled --json') return ok('true\n');
    if (key === 'config get plugins.deny --json' || key === 'config get tools.deny --json') return ok('[]\n');
    if (key === 'config get plugins.entries.memory-core.config.dreaming.enabled --json') return ok('true');
    if (key === 'config get agents.defaults.userTimezone --json') return ok('"America/New_York"');
    return notFound(args[2]);
  });
  const preOnboardDefaults = await snapshotPreOnboardDefaults({ exec: snapExec, io });

  let tokenGenerated = false;
  const { calls, exec } = createFakeExec((_bin, args) => {
    const key = args.join(' ');
    if (key === 'config get agents --json') return ok(JSON.stringify({ entries: { main: { identity: { name: '自定义' } } } }));
    if (key === 'config get gateway.auth.token --json') return ok('{"source":"env","provider":"default","id":"GW_TOK"}\n');
    if (key === 'config get gateway.auth.mode --json') return ok('"token"\n');
    if (key === 'config get gateway.controlUi.allowInsecureAuth --json') return notFound(args[2]);
    if (key === 'config get gateway.tailscale.mode --json') return ok('"off"\n');
    if (key === 'config get gateway.trustedProxies --json') return notFound(args[2]);
    if (key === 'config get plugins.entries.vivic-relay.config --json') return notFound(args[2]);
    if (args[0] === 'config' && args[1] === 'patch') return ok();
    throw new Error(`Unexpected command: ${key}`);
  });

  const res = await stepApplyDefaults({
    exec,
    io,
    env: {},
    preOnboardDefaults,
    stateDir,
    generateToken: () => {
      tokenGenerated = true;
      return 'nope';
    },
  });

  assert.equal(res.appliedDefaults, true);
  assert.equal(res.generatedAuth, false);
  assert.equal(tokenGenerated, false);

  const patches = calls.filter((c) => c.args[1] === 'patch');
  assert.equal(patches.length, 2); // dry-run + real
  assert.deepEqual(JSON.parse(patches[1].input), {
    gateway: { bind: 'lan', trustedProxies: ['127.0.0.1', '::1'] },
    plugins: {
      entries: {
        'vivic-home': { hooks: { allowConversationAccess: true } },
      },
    },
  });

  // 在线且兼容时，runPair 自动附带 --public-url；停用中继或 allowInsecureAuth=true 时自动回退不带 --public-url
  {
    const pairState = tempState(t);
    const id = loadOrCreateIdentity(pairState);
    const liveUrl = `wss://vivic.example.com/r/${id.tunnelId}`;
    writeRelayStatus(pairState, {
      connected: true,
      tunnelId: id.tunnelId,
      publicUrl: liveUrl,
      relayEndpoint: 'wss://vivic.example.com/r/_tunnel',
    });

    const onlineCfg = {
      gateway: { auth: { mode: 'token' }, trustedProxies: ['127.0.0.1', '::1'], tailscale: { mode: 'off' } },
      plugins: { entries: { 'vivic-relay': { config: { enabled: true } } } },
    };
    const { calls: onlineCalls, exec: onlineExec } = createFakeExec((_bin, args) => {
      if (args.join(' ') === 'devices list --json') return ok('{"pending":[],"paired":[]}\n');
      if (args[0] === 'config' && args[1] === 'get' && args[3] === '--json') return configGet(onlineCfg, args[2]);
      if (args[0] === 'qr') return ok(JSON.stringify({ setupCode: 'REMOTE-CODE', gatewayUrl: liveUrl, access: 'full' }));
      throw new Error(`Unexpected command: ${args.join(' ')}`);
    });
    const ownerRes = await runPair({ exec: onlineExec, io, stateDir: pairState, env: {}, renderQr: async () => '[QR]' });
    assert.equal(ownerRes.ok, true);
    const qrCall = onlineCalls.find((c) => c.args[0] === 'qr');
    assert.deepEqual(qrCall.args, ['qr', '--json', '--no-ascii', '--public-url', liveUrl]);

    // 已有主人手机时直接使用已有配对
    const { calls: existingOwnerCalls, exec: existingOwnerExec } = createFakeExec((_bin, args) => {
      if (args.join(' ') === 'devices list --json') {
        return ok('{"pending":[],"paired":[{"deviceId":"owner-1","platform":"android","roles":["operator"],"scopes":["operator.admin"]}]}\n');
      }
      throw new Error(`Unexpected command: ${args.join(' ')}`);
    });
    await runPair({ exec: existingOwnerExec, io, stateDir: pairState, env: {}, renderQr: async () => '[QR]' });
    assert.deepEqual(existingOwnerCalls.map(c => c.args),[['devices','list','--json']]);

    // 自建中继显式配置 publicBaseUrl 时，优先用显式 publicBaseUrl + 当前 tunnelId 拼装配对地址
    const selfHostedBase = 'wss://relay.selfhosted.example/r';
    onlineCfg.plugins.entries['vivic-relay'].config.publicBaseUrl = selfHostedBase;
    const { calls: selfHostCalls, exec: selfHostExec } = createFakeExec((_bin, args) => {
      if (args[0] === 'devices') return ok('{"paired":[]}');
      if (args[0] === 'config' && args[1] === 'get' && args[3] === '--json') return configGet(onlineCfg, args[2]);
      if (args[0] === 'qr') return ok(JSON.stringify({ setupCode: 'SELF-CODE', gatewayUrl: `${selfHostedBase}/${id.tunnelId}`, access: 'full' }));
      throw new Error(`Unexpected command: ${args.join(' ')}`);
    });
    await runPair({ exec: selfHostExec, io, stateDir: pairState, env: {}, renderQr: async () => '[QR]' });
    assert.deepEqual(selfHostCalls.find((c) => c.args[0] === 'qr').args, ['qr', '--json', '--no-ascii', '--public-url', `${selfHostedBase}/${id.tunnelId}`]);
    delete onlineCfg.plugins.entries['vivic-relay'].config.publicBaseUrl;

    // OpenClaw 2026.11.13 起删了 allowInsecureAuth，读它报 Unknown config path：按未设置处理，仍给公网码
    const { calls: removedKeyCalls, exec: removedKeyExec } = createFakeExec((_bin, args) => {
      if (args[2] === 'gateway.controlUi.allowInsecureAuth') {
        return { status: 1, stdout: '{"ok":false,"error":{"type":"cli_error","message":"Unknown config path: gateway.controlUi.allowInsecureAuth. Run openclaw config schema to inspect valid paths."}}\n', stderr: '', error: null };
      }
      if (args[0] === 'devices') return ok('{"paired":[]}');
      if (args[0] === 'config' && args[1] === 'get' && args[3] === '--json') return configGet(onlineCfg, args[2]);
      if (args[0] === 'qr') return ok(JSON.stringify({ setupCode: 'REMOTE-CODE', gatewayUrl: liveUrl, access: 'full' }));
      throw new Error(`Unexpected command: ${args.join(' ')}`);
    });
    await runPair({ exec: removedKeyExec, io, stateDir: pairState, env: {}, renderQr: async () => '[QR]' });
    assert.deepEqual(removedKeyCalls.find((c) => c.args[0] === 'qr').args, ['qr', '--json', '--no-ascii', '--public-url', liveUrl]);

    // 停用中继时回退局域网/Tailscale（不传 --public-url）
    onlineCfg.plugins.entries['vivic-relay'].config.enabled = false;
    const { calls: offCalls, exec: offExec } = createFakeExec((_bin, args) => {
      if (args[0] === 'devices') return ok('{"paired":[]}');
      if (args[0] === 'config' && args[1] === 'get' && args[3] === '--json') return configGet(onlineCfg, args[2]);
      if (args[0] === 'qr') return ok(JSON.stringify({ setupCode: 'LAN-CODE', gatewayUrl: 'wss://192.168.1.10:18789', access: 'full' }));
      throw new Error(`Unexpected command: ${args.join(' ')}`);
    });
    await runPair({ exec: offExec, io, stateDir: pairState, env: {}, renderQr: async () => '[QR]' });
    assert.deepEqual(offCalls.find((c) => c.args[0] === 'qr').args, ['qr', '--json', '--no-ascii']);

    // allowInsecureAuth=true 时同样拒绝使用中继（与插件共用判断）
    onlineCfg.plugins.entries['vivic-relay'].config.enabled = true;
    onlineCfg.gateway.controlUi = { allowInsecureAuth: true };
    const { calls: insecureCalls, exec: insecureExec } = createFakeExec((_bin, args) => {
      if (args[0] === 'devices') return ok('{"paired":[]}');
      if (args[0] === 'config' && args[1] === 'get' && args[3] === '--json') return configGet(onlineCfg, args[2]);
      if (args[0] === 'qr') return ok(JSON.stringify({ setupCode: 'LAN-CODE', gatewayUrl: 'wss://192.168.1.10:18789', access: 'full' }));
      throw new Error(`Unexpected command: ${args.join(' ')}`);
    });
    await runPair({ exec: insecureExec, io, stateDir: pairState, env: {}, renderQr: async () => '[QR]' });
    assert.deepEqual(insecureCalls.find((c) => c.args[0] === 'qr').args, ['qr', '--json', '--no-ascii']);
  }

  // trusted-proxy 与 allowInsecureAuth=true：不写 trustedProxies
  for (const override of [
    { key: 'config get gateway.auth.mode --json', val: '"trusted-proxy"\n' },
    { key: 'config get gateway.controlUi.allowInsecureAuth --json', val: 'true\n' },
  ]) {
    const tpState = tempState(t);
    const { calls: tpCalls, exec: tpExec } = createFakeExec((_bin, args) => {
      const key = args.join(' ');
      if (key === override.key) return ok(override.val);
      if (key === 'config get gateway.auth.token --json') return ok('"tok"\n');
      if (key === 'config get gateway.tailscale.mode --json') return ok('"off"\n');
      if (args[0] === 'config' && args[1] === 'patch') return ok();
      return notFound(args[2]);
    });
    await stepApplyDefaults({ exec: tpExec, io, stateDir: tpState, env: {}, preOnboardDefaults: new Set() });
    const tpPatch = JSON.parse(tpCalls.filter((c) => c.args[1] === 'patch')[1].input);
    assert.equal(tpPatch.gateway.trustedProxies, undefined);
  }

  // 自定义 OPENCLAW_HOME + OPENCLAW_STATE_DIR=~/work：完全委托 OpenClaw resolveStateDir 按 OPENCLAW_HOME 展开
  {
    const customHome = tempState(t);
    const sysHome = tempState(t);
    const resolved = await resolveRelayStateDir({
      homeDir: sysHome,
      env: { OPENCLAW_HOME: customHome, OPENCLAW_STATE_DIR: '~/work' },
    });
    assert.equal(resolved, resolve(customHome, 'work'));
  }

  // 引导里选了 Tailscale Serve：OpenClaw 要求只监听本机，不改 gateway.bind，也不覆盖公网中继地址
  {
    const { calls: tsCalls, exec: tsExec } = createFakeExec((_bin, args) => {
      const key = args.join(' ');
      if (key === 'config get gateway.auth.token --json') return ok('"tok"\n');
      if (key === 'config get gateway.tailscale.mode --json') return ok('"serve"\n');
      if (args[0] === 'config' && args[1] === 'patch') return ok();
      return notFound(args[2]);
    });
    await stepApplyDefaults({ exec: tsExec, io, stateDir, env: {}, preOnboardDefaults: new Set() });
    const tsPatch = JSON.parse(tsCalls.filter((c) => c.args[1] === 'patch')[1].input);
    assert.equal(tsPatch.gateway.bind, undefined);
    assert.equal(tsPatch.gateway.tls.enabled, true);
    assert.equal(tsPatch.plugins.entries['device-pair'], undefined);
  }

  // Auth patch failure redacts generated token in error output
  {
    const rawToken = 'SUPER_SECRET_TOKEN_VALUE_123456789012345678';
    const { exec: errExec } = createFakeExec((_bin, args, options) => {
      if (args[0] === 'config' && args[1] === 'get') return notFound(args[2]);
      if (args[0] === 'config' && args[1] === 'patch') {
        if (!JSON.parse(options.input).gateway?.auth) return ok();
        return { status: 1, stdout: '', stderr: `Failed writing token ${rawToken} to config\n`, error: null };
      }
      throw new Error(`Unexpected command: ${args.join(' ')}`);
    });

    await assert.rejects(
      () =>
        stepApplyDefaults({
          exec: errExec,
          io,
          env: {},
          preOnboardDefaults: new Set(DEFAULT_CONFIG_ENTRIES.map(([k]) => k)),
          stateDir,
          generateToken: () => rawToken,
        }),
      (err) => {
        assert.ok(err instanceof SetupStepError);
        assert.equal(err.rawOutput.includes(rawToken), false);
        assert.match(err.rawOutput, /Failed writing token <已隐藏> to config/);
        return true;
      }
    );
  }
});

const workspaceFiles = ['IDENTITY.md', 'SOUL.md', 'AGENTS.md', 'USER.md'];
const readWorkspace = (dir) => workspaceFiles.map((name) => readFileSync(join(dir, name), 'utf8'));
const chineseTemplates = () => readWorkspace(resolve(REPO_ROOT, 'templates/workspace'));
const defaultsTestEnv = { OPENCLAW_GATEWAY_TOKEN: 'test-token' };

test('第五步预览不落盘，新装写入四份中文模板并给隐式主助手命名', async (t) => {
  const stateDir = tempState(t);
  const config = {};
  const { calls, exec } = createConfigExec(config);
  const { io, logs } = createIo();
  const options = { exec, io, stateDir, env: defaultsTestEnv };
  await stepApplyDefaults({ ...options, dryRun: true });
  assert.deepEqual(readdirSync(stateDir), []);
  assert.equal(calls.length, 0);
  assert.ok(logs.some((line) => line.includes('中文模板')));

  await stepApplyDefaults(options);
  assert.deepEqual(readWorkspace(join(stateDir, 'workspace')), chineseTemplates());
  assert.deepEqual(config.plugins.deny, expectedDeniedPlugins);
  assert.equal(config.agents.entries.main.identity.name, 'Vivic');
  assert.deepEqual(config.talk.realtime, expectedTalk);
  const count = calls.filter((call) => call.args[1] === 'patch').length;
  await stepApplyDefaults(options);
  assert.equal(calls.filter((call) => call.args[1] === 'patch').length, count);
});

for (const [source, config, used] of [
  ['主模型', { agents: { defaults: { model: { primary: 'ollama/local' } } } }, ['ollama']],
  ['备用模型', { agents: { defaults: { model: { primary: 'xai/chat', fallbacks: ['ollama/local'] } } } }, ['ollama']],
  ['非主助手的子助手', { agents: { list: [{ id: 'main' }, { id: 'second', subagents: {
    model: { primary: 'xai/chat', fallbacks: ['anthropic/chat'] },
  } }] } }, ['anthropic']],
  ['另一助手的辅助和媒体模型', { agents: { entries: { main: {}, secondary: {
    utilityModel: 'anthropic/chat', pdfModel: { fallbacks: ['ollama/local'] },
  } } } }, ['anthropic', 'ollama']],
  ['图像模型的备用', { agents: { defaults: { imageModel: { fallbacks: ['ollama/vision'] } } } }, ['ollama']],
  ['允许模型目录', { agents: { defaults: { models: { 'ollama-cloud/chat': { alias: 'work' } } } } }, ['ollama']],
  ['模型别名', { agents: { defaults: { models: { 'ollama/local': { alias: 'work' } }, model: 'work' } } }, ['ollama']],
  ['提供方目录中的裸模型名', { agents: { defaults: { model: 'qwen-local' } },
    models: { providers: { ollama: { models: [{ id: 'qwen-local' }] } } } }, ['ollama']],
  ['附件处理', { tools: { media: { models: [{ provider: 'ollama', model: 'vision' }] } } }, ['ollama']],
  ['附件首选模型', { tools: { media: { image: { preferredModel: 'provider:anthropic' } } } }, ['anthropic']],
  ['已启用的语音服务', { talk: { providers: { anthropic: {} } } }, ['anthropic']],
]) {
  test('第五步从默认禁用清单中剔除正在使用的模型插件：' + source, async t => {
    const { exec } = createConfigExec(config);
    await stepApplyDefaults({ exec, io: createIo().io, stateDir: tempState(t), env: defaultsTestEnv });
    assert.deepEqual(config.plugins.deny, expectedDeniedPlugins.filter(id => !used.includes(id)));
  });
}

test('第五步保留刚在向导登录、将在第八步加入备用的插件', async t => {
  const config = { agents: { defaults: { model: 'xai/chat' } } };
  const { exec } = createConfigExec(config);
  await stepApplyDefaults({ exec, io: createIo().io, stateDir: tempState(t), env: defaultsTestEnv, extraProviders: ['anthropic'] });
  assert.deepEqual(config.plugins.deny, expectedDeniedPlugins.filter(id => id !== 'anthropic'));
});

test('首次选 Kimi 安装后不禁用 ChatGPT 与卡片插件，重跑向导改选 ChatGPT 仍可正常切换', async t => {
  const stateDir = tempState(t);
  const config = { agents: { defaults: { model: { primary: 'kimi/k3.1-pro' } } } };
  const { exec } = createConfigExec(config);
  const options = { exec, io: createIo().io, stateDir, env: defaultsTestEnv };
  await stepApplyDefaults(options);
  assert.ok(!config.plugins.deny.includes('openai'));
  assert.ok(!config.plugins.deny.includes('vivic-space'));
  const preOnboardDefaults = await snapshotPreOnboardDefaults(options);
  const answers = ['1', ''];
  const onboard = await stepRunOnboard({ ...options, confirm: () => answers.shift(),
    exec(bin,args,opts) {
      if (args[0] === 'onboard') {
        assert.equal(args[2], 'openai-device-code');
        assert.ok(!config.plugins.deny.includes('openai'));
        return ok();
      }
      if (args[0] === 'models') {
        assert.equal(args.slice(0,5).join(' '), 'models auth list --provider openai');
        return ok(JSON.stringify({profiles:[{id:'openai:member',type:'oauth'}]}));
      }
      return exec(bin,args,opts);
    },
  });
  assert.equal(onboard.serviceIndex, 0);
  assert.equal(config.agents.defaults.model.primary, 'openai/gpt-6.2-astra');
  await stepApplyDefaults({ ...options, preOnboardDefaults });
  assert.ok(!config.plugins.deny.includes('openai'));
  assert.ok(!config.plugins.deny.includes('vivic-space'));
});

test('首次选 Kimi 后重跑「其他」可启用 Ollama，旧默认禁用清单在原版菜单读取前修正', async t => {
  const legacy = ['canvas','cua-computer','github','ollama','file-transfer','deep-research','skill-workshop',
    'linux-node','geolocation','anthropic'];
  for (const saved of [undefined,legacy,['canvas','vivic-phone','vivic-migrate',...legacy.slice(1,-1)]]) {
    const config = {};
    const {exec} = createConfigExec(config);
    const options = {exec,io:createIo().io,stateDir:tempState(t),env:defaultsTestEnv};
    const choose = (choice, onMenu) => stepRunOnboard({...options,confirm:scriptedConfirm([choice,'']).confirm,
      exec: (bin,args,opts) => args[0] === 'onboard' ? onMenu(args) : exec(bin,args,opts)});
    await choose('2', args => { assert.equal(args[2],'kimi-code-api-key'); return ok(); });
    await stepApplyDefaults(options);
    assert.equal(config.agents.defaults.model.primary,'kimi/kimi-for-coding');
    assert.deepEqual(config.plugins.deny,expectedDeniedPlugins);
    if (saved) config.plugins.deny = [...saved];
    const preOnboardDefaults = await snapshotPreOnboardDefaults(options);
    await choose('5', args => {
      assert.equal(args[1],'--classic');
      for (const provider of ['ollama','openai','kimi','deepseek','xai']) {
        assert.ok(!config.plugins.deny.includes(provider),provider);
      }
      config.agents.defaults.model.primary = 'ollama/local';
      return ok();
    });
    await stepApplyDefaults({...options,preOnboardDefaults});
    assert.equal(config.agents.defaults.model.primary,'ollama/local');
    assert.deepEqual(config.plugins.deny,expectedDeniedPlugins.filter(id => id !== 'anthropic' || !saved || saved.includes(id)));
  }
});

test('第五步保留用户显式设置的禁用清单，包括空清单', async t => {
  for (const deny of [[], ['ollama', 'private-plugin']]) {
    const config = { agents: { defaults: { model: 'ollama/local' } }, plugins: { deny } };
    const { exec } = createConfigExec(config);
    const options = { exec, io: createIo().io, stateDir: tempState(t), env: defaultsTestEnv };
    await stepApplyDefaults(options);
    assert.deepEqual(config.plugins.deny, deny);
    // A deny list first set after the pre-onboard snapshot belongs to the user too.
    await stepApplyDefaults({ ...options, preOnboardDefaults: new Set() });
    assert.deepEqual(config.plugins.deny, deny);
    await stepRunOnboard({...options, confirm:scriptedConfirm(['5','']).confirm,
      exec: (bin,args,opts) => args[0] === 'onboard' ? ok() : exec(bin,args,opts)});
    assert.deepEqual(config.plugins.deny, deny);
  }
});

test('引导快照之后写入的用户时区优先于上海默认值', async t => {
  const config = {};
  const { exec } = createConfigExec(config);
  const options = { exec, io: createIo().io, stateDir: tempState(t), env: defaultsTestEnv };
  const preOnboardDefaults = await snapshotPreOnboardDefaults(options);
  config.agents = { defaults: { userTimezone: 'America/New_York' } };
  await stepApplyDefaults({ ...options, preOnboardDefaults });
  assert.equal(config.agents.defaults.userTimezone, 'America/New_York');
});

test('第五步按主助手自己的工作区替换四份完整的原版模板，保留其他助手', async (t) => {
  const stateDir = tempState(t);
  const dir = join(stateDir, 'personal');
  mkdirSync(dir);
  const originals = readWorkspace(resolve(REPO_ROOT, 'node_modules/openclaw/docs/reference/templates'))
    .map((text) => text.slice(text.indexOf('\n# ') + 1));
  workspaceFiles.forEach((name, i) => writeFileSync(join(dir, name), originals[i]));
  const config = { agents: {
    defaults: { systemAgent: { agentId: 'home' }, workspace: '~/elsewhere' },
    entries: { Home: { workspace: '~/personal', identity: { name: 'HOME', emoji: '星' } }, main: { name: '保留' } },
  } };
  const { exec } = createConfigExec(config);
  const options = { exec, io: createIo().io, stateDir, homeDir: stateDir, env: defaultsTestEnv };
  await stepApplyDefaults(options);
  assert.deepEqual(config.agents.entries.Home.identity, { name: 'Vivic', emoji: '星' });
  assert.deepEqual(config.agents.entries.main, { name: '保留' });
  assert.deepEqual(readWorkspace(dir), chineseTemplates());
  assert.deepEqual(readdirSync(stateDir), ['personal']);

  const edited = [originals[0].replace('**Emoji:**', '**Emoji:** 🌟'), originals[1] + 'Speak softly.\n',
    '# 从旧版搬来的助手约定\n', originals[3] + '- Prefer Chinese.\n'];
  workspaceFiles.forEach((name, i) => writeFileSync(join(dir, name), edited[i]));
  config.agents.entries.Home.identity.name = '小星';
  await stepApplyDefaults(options);
  assert.deepEqual(readWorkspace(dir), edited);
  assert.equal(config.agents.entries.Home.identity.name, '小星');
  writeFileSync(join(dir, 'IDENTITY.md'), originals[0]);
  rmSync(join(dir, 'SOUL.md'));
  await stepApplyDefaults(options);
  assert.deepEqual(readWorkspace(dir), [...chineseTemplates().slice(0, 2), ...edited.slice(2)]);
});

test('第五步兼容助手列表，主助手没有专属工作区时使用默认的相对路径', async (t) => {
  const stateDir = tempState(t);
  const dir = join(stateDir, 'shared');
  const other = { id: 'main', identity: { name: '原名' }, workspace: '~/unused' };
  const config = { agents: {
    defaults: { workspace: relative(process.cwd(), dir) },
    list: [other, { id: 'Home', default: true, identity: { emoji: '星' } }],
  } };
  const { exec } = createConfigExec(config);
  await stepApplyDefaults({ exec, io: createIo().io, homeDir: stateDir, stateDir, env: defaultsTestEnv });
  assert.deepEqual(readWorkspace(dir), chineseTemplates());
  assert.deepEqual(config.agents.list, [other, { id: 'Home', default: true, identity: { emoji: '星', name: 'Vivic' } }]);
  assert.deepEqual(readdirSync(stateDir), ['shared']);
});

test('实时语音按引导前的提供方决定是否写入，合并时保留各家的配置', async (t) => {
  const stateDir = tempState(t);
  const other = { model: 'other-model' };
  const vivic = { apiKey: { source: 'env', provider: 'default', id: 'VIVIC_KEY' }, voice: '温和' };
  for (const providers of [{ other }, { vivic }]) {
    const config = { talk: { realtime: { providers } } };
    const { exec } = createConfigExec(config);
    const options = { exec, stateDir, io: createIo().io, env: defaultsTestEnv };
    const preOnboardDefaults = await snapshotPreOnboardDefaults(options);
    config.talk.realtime.provider = Object.keys(providers)[0];
    await stepApplyDefaults({ ...options, preOnboardDefaults });
    assert.deepEqual(config.talk.realtime, providers.other ? { provider: 'other', providers: { other } } :
      { ...expectedTalk, providers: { vivic } });
  }
  const customized = { provider: 'other', mode: 'transcription', providers: { other } };
  const config = { talk: { realtime: structuredClone(customized) } };
  const { exec } = createConfigExec(config);
  await stepApplyDefaults({ exec, stateDir, io: createIo().io, env: defaultsTestEnv });
  assert.deepEqual(config.talk.realtime, customized);
});

test('显式多助手按 OpenClaw 的实际目录写入，尊重中英文工作区名字', async (t) => {
  const stateDir = tempState(t);
  const shared = join(stateDir, 'shared');
  const workspace = join(shared, 'home');
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(shared, 'USER.md'), '另一个助手的资料');
  const config = { agents: {
    ownership: 'explicit', defaults: { systemAgent: { agentId: 'home' }, workspace: shared },
    entries: { main: {}, Home: { identity: { name: 'HOME' } } },
  } };
  const { exec } = createConfigExec(config);
  const options = { exec, io: createIo().io, env: defaultsTestEnv, stateDir };
  for (const content of ['Name: 小星', '- **Name:** 小星', '名字：小星', '- **名字**：小星', '- **Name:**\n  小星']) {
    writeFileSync(join(workspace, 'IDENTITY.md'), content);
    await stepApplyDefaults(options);
    assert.equal(config.agents.entries.Home.identity.name, 'HOME');
    assert.equal(readFileSync(join(workspace, 'IDENTITY.md'), 'utf8'), content);
  }
  assert.deepEqual(readdirSync(shared).sort(), ['USER.md', 'home']);
  assert.equal(readFileSync(join(shared, 'USER.md'), 'utf8'), '另一个助手的资料');
  assert.deepEqual(readWorkspace(workspace).slice(1), chineseTemplates().slice(1));
  writeFileSync(join(workspace, 'IDENTITY.md'), '- **Name:**\n  _(pick something you like)_');
  await stepApplyDefaults(options);
  assert.equal(config.agents.entries.Home.identity.name, 'Vivic');
});

test('旧发布包中的英文工作约定和用户模板也按全文识别', async (t) => {
  const stateDir = tempState(t);
  const dir = join(stateDir, 'workspace');
  mkdirSync(dir);
  const originals = readWorkspace(resolve(REPO_ROOT, 'node_modules/openclaw/docs/reference/templates'))
    .map((text) => text.slice(text.indexOf('\n# ') + 1));
  // 2026.11.7–.9 到 .10–.13 两组发布正文之间的全部差异。
  originals[2] = originals[2]
    .replace('- Keep only current directives, without date/status metadata; all text counts toward the 4,000-character prompt budget.',
      '- Precede each directive with `<!-- observed: YYYY-MM-DD | status: active -->`.')
    .replace('replace the old directive in place. Preserve useful dated history in daily memory, not `USER.md`. Never leave contradictory directives.',
      'mark the old entry `superseded` and rewrite the active directive in place. Never leave contradictory active directives.');
  originals[3] = originals[3]
    .replace('- Prefer concise progress', '<!-- observed: YYYY-MM-DD | status: active -->\n\n- Prefer concise progress')
    .replace('Keep only current directives; no date or status metadata is required.',
      'Record the observation date and either `active` or `superseded` on the metadata line.')
    .replace('replace the old directive in place. If history matters, record it with its observation date in `memory/YYYY-MM-DD.md`, not here.',
      'mark the old entry `superseded` and rewrite the active directive in place. Never append a contradictory active directive.')
    .replace(' All text counts, including comments and history; the loader does not filter them.', '')
    .replace('before you save this file. Never leave a placeholder directive.',
      'and a real observation date before you save this file. Never leave a placeholder directive `active`.')
    .replace('- Prefer ...', '<!-- observed: YYYY-MM-DD | status: active -->\n\n- Prefer ...');
  workspaceFiles.forEach((name, i) => writeFileSync(join(dir, name), originals[i].replaceAll('\n', '\r\n')));
  const options = { exec: createConfigExec({}).exec, io: createIo().io, env: defaultsTestEnv, stateDir };
  await stepApplyDefaults(options);
  assert.deepEqual(readWorkspace(dir), chineseTemplates());
  writeFileSync(join(dir, 'USER.md'), originals[3] + 'My change.\n');
  await stepApplyDefaults(options);
  assert.equal(readFileSync(join(dir, 'USER.md'), 'utf8'), originals[3] + 'My change.\n');
});

test('第五步升级旧版 Vivic 工作规范：v1 按内容哈希、带标记按版本号，覆盖前备份，用户改过的保留', async (t) => {
  const stateDir = tempState(t);
  const dir = join(stateDir, 'workspace');
  mkdirSync(dir);
  const { io, logs } = createIo();
  const options = { exec: createConfigExec({}).exec, io, env: defaultsTestEnv, stateDir };
  const currentAgents = readFileSync(resolve(REPO_ROOT, 'templates/workspace/AGENTS.md'), 'utf8');
  assert.match(currentAgents, /<!-- vivic-template: workspace-agents v2 -->/);

  // 无标记的历史 v1 正文按内容哈希识别并升级，覆盖前备份
  const legacyV1 = readFileSync(resolve(REPO_ROOT, 'test/fixtures/workspace-agents-v1.md'), 'utf8');
  writeFileSync(join(dir, 'AGENTS.md'), legacyV1);
  await stepApplyDefaults(options);
  assert.equal(readFileSync(join(dir, 'AGENTS.md'), 'utf8'), currentAgents);
  const backups = readdirSync(dir).filter((name) => /^AGENTS\.md\.bak-\d{8}-\d{6}\.\d{3}$/.test(name));
  assert.equal(backups.length, 1);
  assert.equal(readFileSync(join(dir, backups[0]), 'utf8'), legacyV1);
  assert.ok(logs.some((line) => line.includes('已升级到新版 Vivic 模板')));

  // 已是最新版：不重复覆盖、不再备份
  await stepApplyDefaults(options);
  assert.equal(readdirSync(dir).filter((name) => name.startsWith('AGENTS.md.bak-')).length, 1);

  // 带标记但版本更低：升级
  writeFileSync(join(dir, 'AGENTS.md'), currentAgents.replace('workspace-agents v2', 'workspace-agents v1'));
  await stepApplyDefaults(options);
  assert.equal(readFileSync(join(dir, 'AGENTS.md'), 'utf8'), currentAgents);
  assert.equal(readdirSync(dir).filter((name) => name.startsWith('AGENTS.md.bak-')).length, 2);

  // 用户改过的（不匹配任何已知版本且无标记）：保留并提示
  const edited = legacyV1 + '\n- 用户自己加的一条约定。\n';
  writeFileSync(join(dir, 'AGENTS.md'), edited);
  await stepApplyDefaults(options);
  assert.equal(readFileSync(join(dir, 'AGENTS.md'), 'utf8'), edited);
  assert.ok(logs.some((line) => line.includes('保留现有内容')));
  assert.equal(readdirSync(dir).filter((name) => name.startsWith('AGENTS.md.bak-')).length, 2);
});

test('实时语音保留隐式提供方和单独选择的模式，只针对 Vivic 补缺项', async (t) => {
  const stateDir = tempState(t);
  for (const original of [
    { providers: { openai: { model: 'my-model' } } }, { mode: 'transcription' }, { transport: 'webrtc' },
    { brain: 'none' }, { consultRouting: 'force-agent-consult' }, { provider: 'other' },
    { provider: 'vivic', mode: 'stt-tts', transport: 'webrtc', providers: { other: {} } },
    { providers: { vivic: { voice: '保留' } }, brain: 'none' },
  ]) {
    const config = { talk: { realtime: structuredClone(original) } };
    const { exec } = createConfigExec(config);
    await stepApplyDefaults({ exec, io: createIo().io, env: defaultsTestEnv, stateDir });
    const vivic = original.provider === 'vivic' || original.providers?.vivic;
    assert.deepEqual(config.talk.realtime, vivic ? {
      ...expectedTalk, ...original, providers: { vivic: {}, ...original.providers },
    } : original);
  }
});

test('第五步保留 Talk、实时模型、助手语音模型和转写插件在引导前或引导中作出的选择', async (t) => {
  for (const before of [
    { agents: { defaults: { voiceModel: 'openai/gpt-realtime-2.1' } } },
    { agents: { defaults: { systemAgent: { agentId: 'home' } }, entries: { main: {}, home: { voiceModel: { fallbacks: ['xai/voice'] } } } } },
    { talk: { agentId: 'speaker' }, agents: { entries: { main: {}, speaker: { voiceModel: 'google/live' } } } },
    { talk: { provider: 'openai', providers: { openai: { voice: 'alloy' } } } },
    { talk: { providers: { openai: {} } } }, { talk: { realtime: { model: 'gpt-realtime-2.1' } } },
    { plugins: { entries: { 'voice-call': { config: { streaming: { providers: { deepgram: {} } } } } } } },
    { tools: { media: { models: [{ provider: 'deepgram', model: 'nova-3' }] } } },
  ]) {
    const config = structuredClone(before);
    const { calls, exec } = createConfigExec(config);
    const options = { stateDir: tempState(t), exec, io: createIo().io, env: defaultsTestEnv };
    const preOnboardDefaults = await snapshotPreOnboardDefaults(options);
    await stepApplyDefaults({ ...options, preOnboardDefaults });
    assert.deepEqual(config.talk, before.talk);
    delete config.talk;
    delete config.agents;
    delete config.tools;
    delete config.plugins;
    await stepApplyDefaults({ ...options, preOnboardDefaults });
    assert.equal(config.talk, undefined);
    assert.ok(calls.filter((c) => c.args[1] === 'patch').every((c) => !JSON.parse(c.input).talk));

    const later = structuredClone(before);
    await stepApplyDefaults({ ...options, exec: createConfigExec(later).exec, preOnboardDefaults: new Set() });
    assert.deepEqual(later.talk, before.talk);
  }
  const config = { agents: { entries: { main: {}, sibling: { voiceModel: 'openai/voice' } } } };
  await stepApplyDefaults({ stateDir: tempState(t), exec: createConfigExec(config).exec, io: createIo().io, env: defaultsTestEnv });
  assert.deepEqual(config.talk.realtime, expectedTalk);
});

test('引导前 OpenClaw 已自动选中语音提供方时保留其路由，刚装好的空配置仍接 Vivic', async (t) => {
  for (const activeVoice of ['openai', 'vivic', null]) {
    const config = { agents: { entries: { main: {} } } };
    const { exec, calls } = createConfigExec(config, { routing: { activeVoice } });
    const options = { exec, stateDir: tempState(t), env: defaultsTestEnv, io: createIo().io };
    const snapshot = await snapshotPreOnboardDefaults(options);
    await stepApplyDefaults({ ...options, preOnboardDefaults: snapshot });
    assert.equal(config.talk?.realtime?.provider, activeVoice === 'openai' ? undefined : 'vivic');
    assert.ok(!config.plugins.deny.includes('openai'));
    assert.equal(calls.filter((c) => c.args[0] === '--input-type=module').length, 1);
  }
});

test('stepInstallPlugins prompts with capabilities, respects --yes, skips prompt when all installed', async () => {
  const { io } = createIo();

  {
    const { calls, exec } = createFakeExec((_bin, args) => {
      if (args.join(' ') === 'plugins list --json') return ok('{"plugins":[]}');
      throw new Error('should not install when declined');
    });
    await assert.rejects(
      () =>
        stepInstallPlugins({
          exec,
          io,
          rootDir: REPO_ROOT,
          confirm: async (prompt) => {
            assert.equal(prompt, buildPluginConfirmPrompt(readPluginManifests(REPO_ROOT)));
            return 'n';
          },
        }),
      (err) => {
        assert.ok(err instanceof SetupStepError);
        assert.match(err.hint, /vivic\.example\.com\/install \| bash/);
        return true;
      }
    );
    assert.equal(calls.length, 1);
  }

  {
    let prompted = false;
    const { calls, exec } = createFakeExec((_bin, args) => {
      if (args.join(' ') === 'plugins list --json') {
        return ok('{"plugins":[{"id":"vivic-space"}]}');
      }
      if (args[0] === 'plugins' && args[1] === 'install') return ok();
      throw new Error(`Unexpected command: ${args.join(' ')}`);
    });
    const res = await stepInstallPlugins({
      exec,
      io,
      rootDir: REPO_ROOT,
      yes: true,
      confirm: async () => {
        prompted = true;
        return 'n';
      },
    });
    assert.equal(prompted, false);
    assert.deepEqual(res.installed, ['vivic-voice', 'vivic-replies', 'vivic-relay', 'vivic-maps', 'vivic-home']);
    assert.deepEqual(
      calls.slice(1).map((c) => c.args),
      [
        ['plugins', 'install', '-l', resolve(REPO_ROOT, 'plugins/voice'), '--force', '--accept-capabilities'],
        ['plugins', 'install', '-l', resolve(REPO_ROOT, 'plugins/replies'), '--force', '--accept-capabilities'],
        ['plugins', 'install', '-l', resolve(REPO_ROOT, 'plugins/relay'), '--force', '--accept-capabilities'],
        ['plugins', 'install', '-l', resolve(REPO_ROOT, 'plugins/maps'), '--force', '--accept-capabilities'],
        ['plugins', 'install', '-l', resolve(REPO_ROOT, 'plugins/home'), '--force', '--accept-capabilities'],
      ]
    );
  }
});

test('升级已有安装时只补家庭电视，重跑沿用已链接的插件', async () => {
  const installed = readPluginManifests(REPO_ROOT).map(plugin => plugin.id).filter(id => id !== 'vivic-home');
  const actions = [];
  const {io} = createIo();
  const {exec} = createFakeExec((_bin, args) => {
    if (args.join(' ') === 'plugins list --json') return ok(JSON.stringify(installed));
    actions.push(args);
    installed.push('vivic-home');
    return ok();
  });
  const options = {rootDir:REPO_ROOT,io,exec,yes:true};
  assert.deepEqual((await stepInstallPlugins(options)).installed,['vivic-home']);
  assert.deepEqual((await stepInstallPlugins(options)).installed,[]);
  assert.deepEqual(actions,[['plugins','install','-l',resolve(REPO_ROOT,'plugins/home'),'--force','--accept-capabilities']]);
});

test('stepConfigureModels patches all 3 models at once and continues with warning on failure', async () => {
  const { logs, io } = createIo();
  const { calls, exec } = createFakeExec((_bin, args) => {
    const key = args.join(' ');
    if (key === 'config get agents.defaults.model.primary') return ok('openai/gpt-5\n');
    if (key === 'config get agents.defaults.subagents.model') return notFound('subagents');
    if (key === 'config get agents.defaults.utilityModel') return notFound('utility');
    if (key === 'config patch --stdin') {
      return { status: 1, stdout: '', stderr: 'Unknown model: openai/gpt-6.2-astra\n', error: null };
    }
    throw new Error(`Unexpected: ${key}`);
  });

  const res = await stepConfigureModels({ exec, io });
  assert.equal(res.ok, true);
  assert.equal(res.partialError, true);
  assert.equal(calls.filter((c) => c.args[1] === 'patch').length, 1);
  assert.ok(logs.includes('没能设置推荐模型组合，保留你在引导流程里选的模型'));
  assert.ok(logs.some((l) => l.includes('Unknown model: openai/gpt-6.2-astra')));
});

const memberProfiles = [
  { id: 'kimi:member', provider: 'kimi', type: 'api_key' },
  { id: 'openai:member', provider: 'openai', type: 'oauth' },
  { id: 'xai:member', provider: 'xai', type: 'oauth' },
];

function modelAuthResult(args, { profiles = memberProfiles, orders = {}, sources, runtimeAuthRoutes = [], modelRouteIssues = [], oauth, aliases, resolvedDefault } = {}) {
  if (args[1] === 'status') {
    const providers = sources ?? [...new Set(profiles.map((p) => p.provider))]
      .map((provider) => ({ provider, effective: { kind: 'profiles' } }));
    return ok(JSON.stringify({ aliases, resolvedDefault, auth: { providers, runtimeAuthRoutes, modelRouteIssues, oauth } }));
  }
  if (args[2] === 'list') return ok(JSON.stringify({ profiles }));
  if (args[2] === 'order' && args[3] === 'get') {
    return ok(JSON.stringify({ order: orders[args[args.indexOf('--provider') + 1]] ?? null }));
  }
  throw new Error(`Unexpected model command: ${args.join(' ')}`);
}

function createConfigExec(config, { routing, models = ok('{"models":[]}'), patchResult = ok(), ignorePatch } = {}) {
  return createFakeExec((_bin, args, options) => {
    if (_bin === 'systemctl' && args.join(' ') === '--user show-environment') return ok('');
    if (_bin === 'launchctl' && args[0] === 'getenv') return { status: 1, stdout: '', stderr: '' };
    if (args[0] === '--input-type=module') return ok(JSON.stringify({ provider: routing?.activeVoice ?? null }));
    if (args.join(' ') === 'gateway status --no-probe --json') {
      return ok(JSON.stringify(routing?.gateway ?? { service: { loaded: false }, port: { status: 'free' } }));
    }
    if (args.join(' ') === 'plugins list --json') {
      const plugins = ['openai', 'xai', 'deepgram', 'google'].map((id) => ({
        id, enabled: true, mediaUnderstandingProviderIds: [id], rootDir: resolve(REPO_ROOT, 'node_modules/openclaw/dist/extensions', id),
      }));
      return ok(JSON.stringify({ plugins }));
    }
    if (args.join(' ') === 'models list --all --json') return models;
    if (args.includes('--agent') && args[0] === 'models') return modelAuthResult(args, routing);
    if (args[0] === 'config' && args[1] === 'get') return configGet(config, args[2]);
    if (args[0] === 'config' && args[1] === 'patch') {
      if (!args.includes('--dry-run') && patchResult.status === 0 && !ignorePatch) {
        mergeInto(config, JSON.parse(options.input));
      }
      return patchResult;
    }
    throw new Error(`Unexpected: ${args.join(' ')}`);
  });
}

function createFallbackExec(availableKeys, paths, patchResult, routing) {
  const config = {};
  for (const [path, value] of Object.entries(paths)) {
    const nested = path.split('.').reduceRight((v, k) => ({ [k]: v }), value);
    mergeInto(config, nested);
  }
  const catalog = [...Object.values(FALLBACK_MODEL_BY_PROVIDER), 'other/model'];
  return createConfigExec(config, {
    models: ok(JSON.stringify({ models: catalog.map((key) => ({ key, available: availableKeys.includes(key) })) })),
    patchResult, routing,
  });
}

test('stepConfigureFallbacks only uses models OpenClaw marks available and skips a chat patch when only its primary qualifies', async () => {
  const { io } = createIo();
  const { calls, exec } = createFallbackExec(['openai/gpt-6.2-astra'], {
    'agents.defaults.model': { primary: 'openai/gpt-6.2-astra' },
  });
  assert.deepEqual(await stepConfigureFallbacks({ exec, io, env: {} }), { ok: true, skipped: true });
  assert.equal(calls.some((call) => call.args[1] === 'patch'), false);
});

test('stepConfigureFallbacks writes ordered chat, subagent and utility fallbacks in a single merge patch without touching primary', async () => {
  const { io, logs } = createIo();
  const chat = 'openai/gpt-6.2-astra';
  const kimi = 'kimi/kimi-for-coding';
  const grok = 'xai/grok-4.7';
  const deepseek = 'deepseek/deepseek-v4-pro';
  assert.deepEqual(Object.entries(FALLBACK_MODEL_BY_PROVIDER), [
    ['openai', chat],
    ['kimi', kimi],
    ['deepseek', deepseek],
    ['xai', grok],
  ]);
  // 可用性来自 OpenClaw 自己的判定，包括只靠环境变量凭据的服务（没有登录记录也算）。
  const { calls, exec } = createFallbackExec([deepseek, grok, 'other/model', chat, kimi], {
    'agents.defaults.model': { primary: chat },
    'agents.defaults.subagents.model': { primary: 'openai/gpt-6.2-sol' },
    'agents.defaults.utilityModel': { primary: grok },
  });
  assert.equal((await stepConfigureFallbacks({ exec, io, env: {}, confirm: scriptedConfirm(['n']).confirm })).ok, true);
  const patches = calls.filter((call) => call.args[1] === 'patch');
  assert.equal(patches.length, 1);
  assert.deepEqual(JSON.parse(patches[0].input), {
    agents: {
      defaults: {
        model: { fallbacks: [kimi, deepseek, grok] },
        subagents: { model: { fallbacks: [chat, kimi, deepseek, grok] } },
        utilityModel: { fallbacks: [chat, kimi, deepseek] },
      },
    },
  });
  assert.ok(logs.includes(`已设置备用模型：额度用完时依次换 ${kimi}、${deepseek}、${grok}。`));
});

test('stepConfigureFallbacks skips unavailable models and string-form primaries such as environment references', async () => {
  const { io } = createIo();
  const { calls, exec } = createFallbackExec(['deepseek/deepseek-v4-pro'], {
    'agents.defaults.model': '${VIVIC_CHAT_MODEL}',
    'agents.defaults.subagents.model': 'openai/gpt-6.2-sol',
    'agents.defaults.utilityModel': { primary: 'openai/gpt-6-luna' },
  }, undefined, { resolvedDefault: 'custom/chat' });
  assert.equal((await stepConfigureFallbacks({ exec, io, env: {} })).ok, true);
  const patches = calls.filter((call) => call.args[1] === 'patch');
  assert.equal(patches.length, 1);
  assert.deepEqual(JSON.parse(patches[0].input), {
    agents: { defaults: { utilityModel: { fallbacks: ['deepseek/deepseek-v4-pro'] } } },
  });
});

test('stepConfigureFallbacks preserves existing lists, including empty lists, independently for each role', async () => {
  const { io } = createIo();
  const available = ['xai/grok-4.7'];
  const config = {
    'agents.defaults.model': { primary: 'custom/chat', fallbacks: [] },
    'agents.defaults.subagents.model': { primary: 'custom/sub', fallbacks: ['custom/backup'] },
    'agents.defaults.utilityModel': { primary: 'custom/utility', fallbacks: [] },
  };
  const existing = createFallbackExec(available, config);
  assert.deepEqual(await stepConfigureFallbacks({ exec: existing.exec, io, env: {} }), { ok: true, skipped: true });
  assert.equal(existing.calls.some((call) => call.args[1] === 'patch'), false);

  const missing = createFallbackExec(available, { ...config, 'agents.defaults.utilityModel': { primary: 'custom/utility' } });
  await stepConfigureFallbacks({ exec: missing.exec, io, env: {} });
  const patches = missing.calls.filter((call) => call.args[1] === 'patch');
  assert.equal(patches.length, 1);
  assert.deepEqual(JSON.parse(patches[0].input), {
    agents: { defaults: { utilityModel: { fallbacks: ['custom/chat', 'xai/grok-4.7'] } } },
  });
});

test('stepConfigureFallbacks skips an unreadable model list and continues after a failed patch', async () => {
  for (const result of [{ status: 1, stderr: 'list unavailable' }, ok('invalid JSON')]) {
    const { io, logs } = createIo();
    const { calls, exec } = createConfigExec({}, { models: result });
    assert.deepEqual(await stepConfigureFallbacks({ exec, io, env: {} }), { ok: true, skipped: true });
    assert.deepEqual(calls.map((call) => call.args), [['models', 'list', '--all', '--json'], ['config', 'get', 'agents', '--json'], ['config', 'get', 'tools.media', '--json'],
      ['models', 'status', '--json', '--agent', 'main']]);
    assert.ok(logs.some((line) => line.includes('仍检查已有备用')));
  }

  const { io, logs } = createIo();
  const { calls, exec } = createFallbackExec(
    ['deepseek/deepseek-v4-pro'],
    { 'agents.defaults.model': { primary: 'openai/gpt-6.2-astra' } },
    { status: 1, stderr: 'patch failed' }
  );
  assert.deepEqual(await stepConfigureFallbacks({ exec, io, env: {}, confirm: scriptedConfirm(['n']).confirm }), { ok: true, partialError: true });
  assert.equal(calls.filter((call) => call.args[1] === 'patch').length, 1);
  assert.ok(logs.includes('没能设置备用模型，继续安装'));
});

test('第八步按实际主助手的会员主模型询问一次，清理并逐项核对六个备用列表', async () => {
  const { openai, kimi, xai, deepseek } = FALLBACK_MODEL_BY_PROVIDER;
  const extra = 'other/metered';
  const otherAgent = { model: { primary: openai, fallbacks: [deepseek] } };
  for (const shape of ['entries', 'list', 'list-to-entries']) {
    const main = {
      model: { primary: kimi, fallbacks: [deepseek, openai] },
      subagents: { model: { fallbacks: [extra, deepseek] } },
      utilityModel: { fallbacks: [extra, xai] },
    };
    const config = { agents: {
      defaults: {
        systemAgent: { agentId: 'home' },
        model: { primary: deepseek, fallbacks: [extra, kimi] },
        subagents: { model: { primary: openai, fallbacks: [deepseek, xai, kimi] } },
        utilityModel: { primary: xai, fallbacks: [deepseek] },
      },
      ...(shape === 'entries' ? { entries: { main: otherAgent, Home: main } } :
        { list: [{ id: 'main', ...otherAgent }, { id: 'Home', ...main }] }),
    } };
    // 即使目录暂时不可用，原来配置了的按量备用仍然要清理。
    const { calls, exec: configExec } = createConfigExec(config, { models: { status: 1, stderr: 'offline' } });
    const exec = (bin, args, options) => {
      const result = configExec(bin, args, options);
      if (shape === 'list-to-entries' && args[1] === 'patch') {
        config.agents.entries = Object.fromEntries(config.agents.list.map(({ id, ...entry }) => [id, entry]));
        delete config.agents.list;
      }
      return result;
    };
    const asked = scriptedConfirm(['']);
    const options = { exec, io: createIo().io, env: {}, confirm: asked.confirm };
    await stepConfigureFallbacks(options);
    assert.deepEqual(asked.prompts, [`检测到按量计费模型（${extra}、${deepseek}），要只用会员额度、不把按量计费模型设为备用吗？[Y/n] `]);
    const defaults = config.agents.defaults;
    assert.deepEqual(defaults.model, { primary: deepseek, fallbacks: [kimi] });
    assert.deepEqual(defaults.subagents.model, { primary: openai, fallbacks: [xai, kimi] });
    assert.deepEqual(defaults.utilityModel, { primary: xai, fallbacks: [] });
    const owner = config.agents.entries?.Home ?? config.agents.list[1];
    assert.deepEqual(owner.model, { primary: kimi, fallbacks: [openai] });
    assert.deepEqual(owner.subagents.model, { fallbacks: [] });
    assert.deepEqual(owner.utilityModel, { fallbacks: [xai] });
    const sibling = config.agents.entries?.main ?? config.agents.list[0];
    assert.deepEqual(sibling.model.fallbacks, [deepseek]);
    const patches = calls.filter((call) => call.args[1] === 'patch');
    assert.equal(patches.length, 1);
    assert.deepEqual(patches[0].args, ['config', 'patch', '--stdin']);
    const paths = ['agents.defaults', shape === 'list' ? 'agents.list[1]' : 'agents.entries.Home']
      .flatMap((base) => ['model', 'subagents.model', 'utilityModel'].map((role) => `${base}.${role}`));
    paths.unshift('agents');
    const afterPatch = calls.slice(calls.indexOf(patches[0]) + 1);
    assert.deepEqual(afterPatch.slice(0, paths.length).map((c) => c.args), paths.map((path) => ['config', 'get', path, '--json']));
    assert.ok(afterPatch.some((call) => call.args.join(' ') === 'models auth list --json --agent Home'));
    assert.deepEqual(await stepConfigureFallbacks(options), { ok: true, skipped: true });
  }
});

test('第八步只在备用候选或已用的槽位中有按量模型时询问，过滤完显式保存空数组', async () => {
  const { deepseek, xai } = FALLBACK_MODEL_BY_PROVIDER;
  const oldBackup = 'other/old-backup';
  const models = ok(JSON.stringify({ models: [{ key: deepseek, available: true }] }));
  for (const answer of ['y', 'n']) {
    const config = { agents: {
      defaults: { model: { primary: xai }, subagents: { model: { primary: xai } } },
      entries: { main: { model: xai, utilityModel: { fallbacks: [oldBackup] } } },
    } };
    const { exec } = createConfigExec(config, { models });
    const asked = scriptedConfirm([answer]);
    const options = { exec, io: createIo().io, env: {}, confirm: asked.confirm };
    await stepConfigureFallbacks(options);
    assert.deepEqual(asked.prompts, [`检测到按量计费模型（${deepseek}、${oldBackup}），要只用会员额度、不把按量计费模型设为备用吗？[Y/n] `]);
    const expected = answer === 'y' ? [] : [deepseek];
    assert.deepEqual(config.agents.defaults.model.fallbacks, expected);
    assert.deepEqual(config.agents.defaults.subagents.model.fallbacks, expected);
    assert.deepEqual(config.agents.entries.main.utilityModel.fallbacks, answer === 'y' ? [] : [oldBackup]);
    assert.equal(config.agents.entries.main.model, xai);
    if (answer === 'y') assert.deepEqual(await stepConfigureFallbacks(options), { ok: true, skipped: true });
  }
  const config = { agents: { defaults: { model: { primary: xai } }, entries: { main: { model: deepseek } } } };
  const { exec } = createConfigExec(config, { models });
  await stepConfigureFallbacks({ exec, io: createIo().io, env: {}, confirm: scriptedConfirm([]).confirm });
  assert.deepEqual(config.agents.defaults.model.fallbacks, [deepseek]);
});

test('用户选择只用会员后，写入失败、空数组未落盘或主助手读回仍有按量备用都中止', async () => {
  const { openai, deepseek } = FALLBACK_MODEL_BY_PROVIDER;
  for (const failure of ['patch', 'missing', 'override']) {
    const config = { agents: {
      defaults: { model: { primary: openai, ...(failure === 'override' ? { fallbacks: [] } : {}) } },
      entries: { main: { utilityModel: { fallbacks: [deepseek] } } },
    } };
    const { exec } = createConfigExec(config, {
      models: ok(JSON.stringify({ models: [{ key: deepseek, available: true }] })),
      patchResult: failure === 'patch' ? { status: 1, stderr: 'write failed' } : ok(),
      ignorePatch: true,
    });
    await assert.rejects(
      stepConfigureFallbacks({ exec, io: createIo().io, env: {}, confirm: scriptedConfirm(['']).confirm }),
      (err) => {
        assert.ok(err instanceof SetupStepError);
        const command = failure === 'patch' ? 'config patch --stdin' : failure === 'missing' ?
          'config get agents.defaults.model --json' : 'config get agents.entries.main.utilityModel --json';
        assert.ok(err.command.endsWith(command));
        return true;
      }
    );
  }
});

test('按主助手的实际账户和轮换顺序区分同一前缀下的会员与按量模型', async () => {
  const { kimi, xai, openai } = FALLBACK_MODEL_BY_PROVIDER;
  const paidAccount = { id: 'xai:metered', provider: 'xai', type: 'api_key' };
  const paidPin = xai + '@xai:metered';
  const memberPin = xai + '@xai:member';
  for (const scenario of [
    { profiles: [memberProfiles[0], memberProfiles[1], paidAccount], keep: [] },
    { profiles: [...memberProfiles, paidAccount], orders: { xai: ['xai:member', 'xai:metered'] }, keep: [] },
    { profiles: [...memberProfiles, paidAccount], auth: { order: { xai: ['xai:member'] } }, keep: [xai, memberPin] },
    { profiles: [...memberProfiles, paidAccount], orders: { xai: ['xai:metered'] },
      auth: { order: { xai: ['xai:member'] } }, keep: [] },
    { profiles: [...memberProfiles, paidAccount], orders: { xai: ['xai:member'] }, keep: [xai, memberPin] },
    { profiles: [...memberProfiles, paidAccount], orders: { xai: ['xai:member'] }, keep: [xai, memberPin],
      sources: memberProfiles.map(({ provider }) => ({ provider, effective: { kind: 'profiles',
        ...(provider === 'xai' && { detail: paidAccount.id }) } })) },
    { profiles: [...memberProfiles, paidAccount],
      auth: { profiles: { 'xai:member': { provider: 'xai', mode: 'oauth' } } }, keep: [xai, memberPin] },
    { profiles: [...memberProfiles, paidAccount], orders: { xai: ['xai:removed'] }, keep: [] },
    { profiles: memberProfiles, providers: { XAI: { apiKey: 'configured-key' } }, keep: [] },
    { profiles: memberProfiles, providers: { xai: { models: [{ id: 'grok-4.7', request: { auth: { mode: 'header' } } }] } }, keep: [] },
    { profiles: memberProfiles, env: { XAI_API_KEY: 'env-key' }, keep: [memberPin] },
  ]) {
    const config = { auth: scenario.auth, models: { providers: scenario.providers }, agents: {
      defaults: { model: { primary: kimi, fallbacks: [xai, memberPin, paidPin, openai] } }, entries: { home: {} },
    } };
    const { calls, exec } = createConfigExec(config, { routing: scenario });
    const asked = scriptedConfirm(['']);
    await stepConfigureFallbacks({ exec, env: scenario.env ?? {}, io: createIo().io, confirm: asked.confirm });
    assert.deepEqual(config.agents.defaults.model.fallbacks, [...scenario.keep, openai]);
    assert.equal(asked.prompts.length, 1);
    assert.ok(asked.prompts[0].includes(paidPin));
    assert.ok(calls.filter((c) => c.args[0] === 'models' && ['auth', 'status'].includes(c.args[1]))
      .every((c) => c.args.includes('--agent') && c.args.at(-1) === 'home'));
  }
});

test('仅有 OpenAI 按量账户、Kimi 非会员端点或来源不明时不能确认主模型只用会员', async () => {
  const { kimi, openai } = FALLBACK_MODEL_BY_PROVIDER;
  for (const [primary, routing, providers] of [
    [openai, { profiles: [{ id: 'openai:paid', provider: 'openai', type: 'api_key' }] }, {}],
    [kimi, {}, { kimi: { baseUrl: 'https://api.moonshot.ai/v1' } }],
    [kimi, { profiles: [] }, {}],
    [kimi, { sources: [{ provider: 'kimi', effective: { kind: 'models.json' }, modelsJson: { source: 'models.json' } }] }, {}],
  ]) {
    const config = { agents: { defaults: { model: { primary } } }, models: { providers } };
    const { calls, exec } = createConfigExec(config, { routing });
    await assert.rejects(stepConfigureFallbacks({ exec, env: {}, io: createIo().io, confirm: scriptedConfirm(['']).confirm }),
      (err) => err instanceof SetupStepError && err.rawOutput.includes('主聊天模型'));
    assert.ok(!calls.some((call) => call.args[1] === 'patch'));
  }
});

test('只用会员时一并处理字符串与对象形式的辅助和媒体模型，选否时保留', async () => {
  const { kimi, xai, deepseek } = FALLBACK_MODEL_BY_PROVIDER;
  for (const shape of ['entries', 'list']) {
    for (const answer of ['y', 'n']) {
      const other = { id: 'other', utilityModel: deepseek };
      const main = { tools: { deny: ['canvas'] }, subagents: { model: deepseek }, utilityModel: { primary: deepseek },
        pdfModel: deepseek, imageModel: { primary: deepseek, timeoutMs: 8000, fallbacks: [kimi, xai] },
        mediaModels: { video: { primary: deepseek, fallbacks: [deepseek] } } };
      const defaults = { systemAgent: { agentId: 'home' }, model: kimi, subagents: { model: { primary: deepseek } },
        utilityModel: deepseek, imageModel: deepseek, pdfModel: { primary: deepseek, fallbacks: [xai, deepseek] },
        voiceModel: { primary: kimi, fallbacks: [deepseek] }, mediaModels: { image: deepseek, music: kimi } };
      const config = { agents: { defaults, ...(shape === 'list' ? { list: [other, { id: 'home', ...main }] } :
        { entries: { home: main, other: { utilityModel: deepseek } } }) } };
      const before = structuredClone(config);
      const { exec } = createConfigExec(config);
      const asked = scriptedConfirm([answer]);
      await stepConfigureFallbacks({ exec, io: createIo().io, env: {}, confirm: asked.confirm });
      assert.equal(asked.prompts.length, 1);
      if (answer === 'n') {
        assert.deepEqual(config, before);
        continue;
      }
      const owner = config.agents.entries?.home ?? config.agents.list[1];
      assert.equal(owner.subagents.model, kimi);
      assert.deepEqual(owner.utilityModel, { primary: kimi });
      assert.deepEqual(defaults.subagents.model, { primary: kimi });
      assert.equal(defaults.utilityModel, kimi);
      assert.equal(owner.pdfModel, undefined);
      assert.deepEqual(owner.imageModel, { primary: kimi, timeoutMs: 8000, fallbacks: [xai] });
      assert.deepEqual(owner.mediaModels.video, { fallbacks: [] });
      assert.equal(defaults.imageModel, undefined);
      assert.deepEqual(defaults.pdfModel, { primary: xai, fallbacks: [] });
      assert.deepEqual(defaults.voiceModel, { primary: kimi, fallbacks: [] });
      assert.deepEqual(defaults.mediaModels, { music: kimi });
      assert.deepEqual(owner.tools.deny, ['canvas', 'image_generate', 'video_generate']);
      assert.equal((config.agents.entries?.other ?? config.agents.list[0]).utilityModel, deepseek);
      await stepConfigureFallbacks({ exec, io: createIo().io, env: {}, confirm: scriptedConfirm([]).confirm });
    }
  }
});

test('保存后核对辅助主模型、媒体模型和账户路由，任一项不符就停止', async () => {
  const { kimi, xai, deepseek } = FALLBACK_MODEL_BY_PROVIDER;
  for (const failure of ['utilityModel', 'pdfModel', 'auth', 'mediaModels']) {
    const defaults = { model: { primary: kimi, fallbacks: [xai] }, utilityModel: deepseek, pdfModel: deepseek };
    const routing = { profiles: [...memberProfiles] };
    const fake = createConfigExec({ agents: { defaults } }, { routing });
    const exec = (bin, args, options) => {
      const result = fake.exec(bin, args, options);
      if (args[1] === 'patch') {
        if (failure === 'auth') routing.profiles.push({ id: 'xai:paid', provider: 'xai', type: 'api_key' });
        else if (failure === 'mediaModels') defaults.mediaModels = { video: deepseek };
        else defaults[failure] = deepseek;
      }
      return result;
    };
    await assert.rejects(stepConfigureFallbacks({ exec, env: {}, io: createIo().io, confirm: scriptedConfirm(['']).confirm }),
      (err) => err instanceof SetupStepError && (failure === 'auth' ? err.rawOutput.includes(xai) :
        failure === 'mediaModels' ? err.rawOutput.includes(deepseek) : err.command.includes(failure)));
  }
});

test('会员别名和邮箱账户按完整编号匹配，带按量账户的别名也会被清理', async () => {
  const { xai, kimi } = FALLBACK_MODEL_BY_PROVIDER;
  const emailId = 'xai:me@example.com';
  const routing = { profiles: [...memberProfiles, { id: emailId, provider: 'xai', type: 'oauth' },
    { id: 'xai:paid', provider: 'xai', type: 'api_key' }], orders: { xai: [emailId] },
    aliases: { Chat: kimi, Grok: xai, Paid: xai + '@xai:paid' }, resolvedDefault: kimi };
  const model = { primary: 'Chat', fallbacks: ['Grok@' + emailId, 'Paid'] };
  const { exec } = createConfigExec({ agents: { defaults: { model } } }, { routing });
  await stepConfigureFallbacks({ exec, env: {}, io: createIo().io, confirm: scriptedConfirm(['']).confirm });
  assert.deepEqual(model.fallbacks, ['Grok@' + emailId]);
});

test('无法解析别名时停止，已报告账户路由问题的具体模型不能作会员备用', async () => {
  const { kimi, xai } = FALLBACK_MODEL_BY_PROVIDER;
  const unknown = createConfigExec({ agents: { defaults: { model: 'unknown-alias' } } });
  await assert.rejects(stepConfigureFallbacks({ exec: unknown.exec, env: {}, io: createIo().io }),
    (err) => err instanceof SetupStepError && err.rawOutput.includes('unknown-alias'));
  assert.ok(!unknown.calls.some((call) => call.args[1] === 'patch'));

  const other = 'xai/model-with-route-issue';
  const model = { primary: kimi, fallbacks: [xai, other] };
  const routing = { modelRouteIssues: [{ provider: 'xai', model: 'model-with-route-issue', kind: 'missing-auth' }] };
  const { exec } = createConfigExec({ agents: { defaults: { model } } }, { routing });
  await stepConfigureFallbacks({ exec, env: {}, io: createIo().io, confirm: scriptedConfirm(['']).confirm });
  assert.deepEqual(model.fallbacks, [xai]);
});

test('隐式主模型和环境变量主模型按 OpenClaw 实际解析的会员账户处理', async () => {
  const { kimi, deepseek } = FALLBACK_MODEL_BY_PROVIDER;
  for (const model of [undefined, '${VIVIC_CHAT_MODEL}']) {
    const defaults = { model, utilityModel: deepseek };
    const { exec } = createConfigExec({ agents: { defaults } }, { routing: { resolvedDefault: kimi } });
    await stepConfigureFallbacks({ exec, env: {}, io: createIo().io, confirm: scriptedConfirm(['']).confirm });
    assert.equal(defaults.utilityModel, kimi);
    assert.equal(defaults.model, model);
  }
  const { xai } = FALLBACK_MODEL_BY_PROVIDER;
  const defaults = { model: '${VIVIC_CHAT_MODEL}@xai:metered', utilityModel: deepseek };
  const routing = { resolvedDefault: xai, orders: { xai: ['xai:member'] },
    profiles: [...memberProfiles, { id: 'xai:metered', provider: 'xai', type: 'api_key' }] };
  const { exec } = createConfigExec({ agents: { defaults } }, { routing });
  await assert.rejects(stepConfigureFallbacks({ exec, env: {}, io: createIo().io, confirm: scriptedConfirm(['']).confirm }),
    (err) => err instanceof SetupStepError && err.rawOutput.includes('@xai:metered'));
});

test('实效凭据和运行时路由优先于服务名前缀，Kimi Code 官方会员端点支持环境密钥', async () => {
  const { openai, kimi } = FALLBACK_MODEL_BY_PROVIDER;
  for (const effectiveKind of ['env', 'models.json', 'synthetic']) {
    const routing = { profiles: [memberProfiles[1]], sources: [
      { provider: 'openai', effective: { kind: 'profiles' } },
      { provider: 'kimi', effective: { kind: 'env' }, env: { source: 'env: KIMI_API_KEY' } },
    ], runtimeAuthRoutes: [{ provider: 'openai', effective: { kind: effectiveKind } }] };
    const defaults = { model: kimi, utilityModel: openai };
    const { exec } = createConfigExec({ agents: { defaults } }, { routing });
    await stepConfigureFallbacks({ exec, env: {}, io: createIo().io, confirm: scriptedConfirm(['']).confirm });
    assert.equal(defaults.utilityModel, kimi);
  }
});

test('清空最后一个图片模型后阻止图片和 PDF 工具自行选付费提供方，并核对停用生效', async () => {
  const { kimi, deepseek } = FALLBACK_MODEL_BY_PROVIDER;
  for (const ignoreDeny of [false, true]) {
    const config = { agents: { defaults: { model: kimi, imageModel: deepseek }, entries: { main: {}, other: {} } } };
    const { exec: cli } = createConfigExec(config);
    const exec = (bin, args, options) => {
      const result = cli(bin, args, options);
      if (ignoreDeny && args[1] === 'patch') delete config.agents.entries.main.tools;
      return result;
    };
    const run = stepConfigureFallbacks({ exec, env: {}, io: createIo().io, confirm: scriptedConfirm(['']).confirm });
    if (ignoreDeny) await assert.rejects(run, (err) => err instanceof SetupStepError && err.rawOutput.includes('媒体工具'));
    else {
      await run;
      assert.deepEqual(config.agents.entries.main.tools.deny, ['image', 'pdf']);
      assert.deepEqual(config.agents.entries.other, {});
    }
  }
});

test('OpenAI 原生模型路由及主助手账户顺序决定环境密钥是否可用', async () => {
  const meter = { id: 'openai:meter', provider: 'openai', type: 'api_key' };
  const account = memberProfiles.find((p) => p.provider === 'openai');
  const all = [account, meter];
  const env = { OPENAI_API_KEY: 'another-program-only' };
  const mediaOff = Object.fromEntries(['image', 'audio', 'video'].map((key) => [key, { enabled: false }]));
  for (const [primary, profiles, orders, providers] of [
    ['openai/gpt-5.3-codex-spark', all, {}, {}],
    ['openai/gpt-6.2-astra', all, {}, { openai: { api: 'openai-chatgpt-responses', baseUrl: 'https://chatgpt.com/backend-api/codex' } }],
    ['openai/gpt-6.2-astra', all, { openai: [account.id] }, {}],
    ['openai/gpt-6.2-astra', [account], {}, {}],
    ['openai/gpt-6-astra@openai:member', all, {}, {}],
  ]) {
    const defaults = { model: primary, utilityModel: 'deepseek/paid' };
    const config = { agents: { defaults }, tools: { media: mediaOff }, models: { providers } };
    const routing = { profiles, orders, sources: [{ provider: 'openai', effective: { kind: 'profiles' }, env: { source: 'OPENAI_API_KEY' } }] };
    const asked = scriptedConfirm(['']);
    const { exec } = createConfigExec(config, { routing });
    await stepConfigureFallbacks({ exec, env, confirm: asked.confirm, io: createIo().io });
    assert.equal(defaults.utilityModel, primary);
    assert.equal(asked.prompts.length, 1);
    assert.ok(asked.prompts[0].includes('（deepseek/paid）'));
  }
  for (const ref of ['openai/gpt-5.6', 'openai/gpt-6-astra@openai:meter', 'openai/gpt-6-astra']) {
    const config = { agents: { defaults: { model: ref } }, tools: { media: mediaOff } };
    const { exec, calls } = createConfigExec(config, { routing: { profiles: all } });
    await assert.rejects(stepConfigureFallbacks({ exec, env, confirm: scriptedConfirm(['']).confirm, io: createIo().io }),
      (err) => err instanceof SetupStepError && err.rawOutput.includes(ref));
    assert.ok(!calls.some((c) => c.args[1] === 'patch'));
  }
});

test('附件共用列表按能力过滤，按量转写和决策只询问一次，保留本地命令和同用途会员设置', async () => {
  const { kimi, openai } = FALLBACK_MODEL_BY_PROVIDER;
  const local = { type: 'cli', command: '/opt/bin/whisper-cli', capabilities: ['audio'], args: ['-f', '{{MediaPath}}'] };
  const image = { provider: 'openai', model: 'gpt-6-astra', capabilities: ['image'], profile: 'openai:member' };
  for (const answer of ['y', 'n']) {
    const config = { agents: { defaults: { model: kimi, decisionModel: 'google/gemini-decision-1', compaction: { model: 'deepseek/paid' } },
      entries: { main: { decisionModel: 'openai/gpt-6-luna', tts: { summaryModel: 'deepseek/paid' } },
        sibling: { decisionModel: 'google/other' } } }, tools: { media: { concurrency: 3,
        models: [{ provider: 'deepgram', model: 'nova-3' }, image, local, { provider: 'google', model: 'gemini-video', capabilities: ['video'] }],
        audio: { enabled: true, language: 'zh' }, video: { maxChars: 500 }, image: { preferredModel: openai } } } };
    const original = structuredClone(config);
    const { exec } = createConfigExec(config);
    const asked = scriptedConfirm([answer]);
    await stepConfigureFallbacks({ exec, env: {}, confirm: asked.confirm, io: createIo().io });
    assert.equal(asked.prompts.length, 1);
    for (const ref of ['deepgram/nova-3', 'google/gemini-video', 'google/gemini-decision-1', 'openai/gpt-6-luna']) assert.ok(asked.prompts[0].includes(ref));
    if (answer === 'n') { assert.deepEqual(config, original); continue; }
    assert.deepEqual(config.tools.media.models, [image, local]);
    assert.deepEqual(config.tools.media.video, { maxChars: 500, enabled: false });
    assert.deepEqual(config.tools.media.audio, original.tools.media.audio);
    assert.deepEqual(config.tools.media.image, original.tools.media.image);
    assert.equal(config.tools.media.concurrency, 3);
    assert.equal(config.agents.defaults.decisionModel, '');
    assert.equal(config.agents.defaults.compaction.model, kimi);
    assert.deepEqual(config.agents.entries.main, { decisionModel: '', tts: { summaryModel: kimi } });
    assert.deepEqual(config.agents.entries.sibling, original.agents.entries.sibling);
    await stepConfigureFallbacks({ exec, env: {}, confirm: scriptedConfirm([]).confirm, io: createIo().io });
  }
});

test('附件自动发现环境或账户里的按量凭据，清理后读回启用状态、列表和决策模型', async () => {
  const { kimi } = FALLBACK_MODEL_BY_PROVIDER;
  for (const failure of [null, 'enabled', 'models', 'decisionModel', 'credentials']) {
    const config = { agents: { defaults: { model: kimi }, list: [{ id: 'home', decisionModel: 'google/decision' }] },
      tools: { media: { models: [{ provider: 'deepgram', model: 'nova-3' }], audio: { echoTranscript: true } } } };
    const routing = { profiles: [...memberProfiles] };
    const fake = createConfigExec(config, { routing });
    const exec = (bin, args, options) => {
      const result = fake.exec(bin, args, options);
      if (args[1] === 'patch') {
        if (failure === 'enabled') config.tools.media.audio.enabled = true;
        if (failure === 'models') config.tools.media.models.push({ provider: 'deepgram' });
        if (failure === 'decisionModel') config.agents.list[0].decisionModel = 'google/paid';
        if (failure === 'credentials') routing.profiles.push({ provider: 'google', id: 'google:paid', type: 'api_key' });
      }
      return result;
    };
    const run = stepConfigureFallbacks({ exec, env: { DEEPGRAM_API_KEY: 'test' }, confirm: scriptedConfirm(['']).confirm, io: createIo().io });
    if (failure) await assert.rejects(run, (err) => err instanceof SetupStepError);
    else {
      await run;
      assert.deepEqual(config.tools.media, { models: [], audio: { enabled: false, echoTranscript: true } });
      assert.equal(config.agents.list[0].decisionModel, '');
    }
  }
  const implicit = { agents: { defaults: { model: kimi } } };
  const { exec } = createConfigExec(implicit);
  const asked = scriptedConfirm(['']);
  await stepConfigureFallbacks({ exec, env: { DEEPGRAM_API_KEY: 'test' }, confirm: asked.confirm, io: createIo().io });
  assert.match(asked.prompts[0], /deepgram\/nova-3/);
  assert.deepEqual(implicit.tools.media, { audio: { enabled: false } });
});

test('保留本机记忆嵌入，清除它的按量备用，远程嵌入单独停用', async () => {
  const { kimi } = FALLBACK_MODEL_BY_PROVIDER;
  for (const provider of ['local', 'openai']) {
    const search = { provider, model: 'embedding-1', fallback: 'google' };
    const config = { agents: { defaults: { model: kimi }, entries: { home: { memory: { search } } } } };
    const { exec } = createConfigExec(config);
    const asked = scriptedConfirm(['']);
    await stepConfigureFallbacks({ exec, env: {}, confirm: asked.confirm, io: createIo().io });
    assert.match(asked.prompts[0], /google\/embedding/);
    if (provider === 'local') assert.deepEqual(search, { provider, model: 'embedding-1', fallback: 'none' });
    else assert.equal(search.enabled, false);
  }
});

test('未注册能力的会员条目不会挡住宿主自动选择按量转写，失效的首选条目同时移除', async () => {
  const media = { models: [{ provider: 'kimi', model: 'kimi-for-coding' }, { provider: 'deepgram', model: 'nova-3' }],
    audio: { preferredModel: 'deepgram/nova-3', language: 'zh' } };
  const config = { agents: { defaults: { model: FALLBACK_MODEL_BY_PROVIDER.kimi } }, tools: { media } };
  const { exec } = createConfigExec(config);
  await stepConfigureFallbacks({ exec, env: { DEEPGRAM_API_KEY: 'test' }, confirm: scriptedConfirm(['']).confirm, io: createIo().io });
  assert.deepEqual(media.audio, { enabled: false, language: 'zh' });
  assert.deepEqual(media.models, [{ provider: 'kimi', model: 'kimi-for-coding' }]);
});

test('附件按显式 type 选择执行方式，仅启用自动发现且只有本地处理时保留设置', async () => {
  const primary = FALLBACK_MODEL_BY_PROVIDER.kimi;
  const media = { audio: { enabled: true } };
  const config = { agents: { defaults: { model: primary } }, tools: { media } };
  const routing = { profiles: [memberProfiles[0]] };
  const { exec } = createConfigExec(config, { routing });
  await stepConfigureFallbacks({ exec, env: {}, io: createIo().io, confirm: scriptedConfirm([]).confirm });
  assert.deepEqual(media.audio, { enabled: true });
  media.models = [{ type: 'provider', command: 'whisper', provider: 'deepgram', model: 'nova-3', capabilities: ['audio'] }];
  await stepConfigureFallbacks({ exec, env: {}, io: createIo().io, confirm: scriptedConfirm(['']).confirm });
  assert.deepEqual(media.models, []);
  assert.equal(media.audio.enabled, false);
});

test('按模型与显式账户顺序判定会员，供应商汇总里的环境来源用于其他模型时保留聊天', async () => {
  const chat = 'openai/gpt-6.2-astra';
  const defaults = { model: chat, utilityModel: 'other/paid' };
  const routing = { profiles: [...memberProfiles, { id: 'openai:meter', provider: 'openai', type: 'api_key' }],
    orders: { openai: ['openai:member'] },
    sources: [{ provider: 'openai', effective: { kind: 'env', detail: 'OPENAI_API_KEY' }, env: { source: 'OPENAI_API_KEY' } }] };
  const config = { agents: { defaults }, tools: { media: {
    image: { enabled: false }, audio: { enabled: false }, video: { enabled: false },
  } } };
  const { exec } = createConfigExec(config, { routing });
  const asked = scriptedConfirm(['']);
  await stepConfigureFallbacks({ exec, env: { OPENAI_API_KEY: 'test' }, io: createIo().io, confirm: asked.confirm });
  assert.match(asked.prompts[0], /（other\/paid）/);
  assert.equal(defaults.utilityModel, chat);
});

test('附件转写的固定会员账户和可轮换的首选账户按不同规则处理', async () => {
  const safe = { provider: 'openai', model: 'gpt-transcribe', capabilities: ['audio'], profile: 'openai:member' };
  const preferred = { ...safe, profile: undefined, preferredProfile: 'openai:member' };
  const media = { models: [safe, preferred] };
  const routing = { profiles: [...memberProfiles, { id: 'openai:meter', type: 'api_key', provider: 'openai' }] };
  const config = { agents: { defaults: { model: FALLBACK_MODEL_BY_PROVIDER.kimi } }, tools: { media } };
  const { exec } = createConfigExec(config, { routing });
  await stepConfigureFallbacks({ exec, env: {}, confirm: scriptedConfirm(['']).confirm, io: createIo().io });
  assert.deepEqual(media.models, [safe]);
  assert.equal(media.audio?.enabled, undefined);
});

test('本机 OpenClaw 官方转写按音频接口选凭据，聊天顺序和 preferredProfile 均挡不住平台密钥', (t) => {
  const state = tempState(t);
  const dir = join(state, 'agents', 'main', 'agent');
  mkdirSync(dir, { recursive: true });
  const result = spawnSync(process.execPath, ['--input-type=module'], {
    cwd: REPO_ROOT, encoding: 'utf8', timeout: 20_000,
    env: { PATH: process.env.PATH, HOME: state, TMPDIR: state, OPENCLAW_HOME: state, OPENCLAW_STATE_DIR: state,
      OPENCLAW_AGENT_DIR: dir, OPENCLAW_OFFLINE: '1', OPENAI_API_KEY: 'fixture-platform' },
    input: `
      import { replaceRuntimeAuthProfileStoreSnapshotsAsync } from 'openclaw/plugin-sdk/agent-runtime';
      const { isOpenAiAudioConfigured } = await import(new URL('../extensions/openai/audio-transcription.js',
        import.meta.resolve('openclaw/plugin-sdk/model-ref-parse')));
      const agentDir = process.env.OPENCLAW_AGENT_DIR;
      const profile = 'openai:member';
      const credential = { provider: 'openai', type: 'oauth', access: 'fixture-member', expires: Date.now() + 86400000 };
      await replaceRuntimeAuthProfileStoreSnapshotsAsync([{ agentDir, store: { version: 1, profiles: { [profile]: credential } } }]);
      const request = { agentDir, cfg: { auth: { order: { openai: [profile] } } }, model: 'gpt-transcribe' };
      // 原生预检在 OAuth 分支会拒绝自定义请求头，平台密钥分支接受。预检完全不发送音频。
      const headers = { 'X-Test': 'local' };
      const results = [];
      for (const entry of [{ headers }, { headers, preferredProfile: profile }, { headers, profile }, { profile }]) {
        results.push(await isOpenAiAudioConfigured({ ...request, ...entry }));
      }
      console.log(JSON.stringify(results));
    `,
  });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  assert.deepEqual(JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1)), [true, true, false, true]);
});

test('聊天锁定会员时，附件转写单独检查环境、配置和账户，选择只用会员后关闭按量自动转写', async () => {
  const transcribe = { provider: 'openai', model: 'gpt-transcribe', capabilities: ['audio'] };
  const member = memberProfiles[1];
  for (const source of ['shell', 'gateway-config', 'service-file', 'status', 'provider-key', 'implicit', 'decline']) {
    const chat = source === 'provider-key' ? 'openai/gpt-5.3-codex-spark' : 'openai/gpt-6.2-astra';
    const media = { models: [transcribe, { ...transcribe, preferredProfile: member.id }], audio: { language: 'zh' } };
    if (source === 'implicit') delete media.models;
    const config = { agents: { defaults: { model: chat } }, tools: { media } };
    if (source === 'gateway-config') config.env = { vars: { OPENAI_API_KEY: 'test-only' } };
    if (source === 'provider-key') {
      config.models = { providers: { openai: { apiKey: { source: 'env', provider: 'default', id: 'TRANSCRIPTION_KEY' } } } };
    }
    const routing = { profiles: [member], orders: { openai: [member.id] },
      sources: [{ provider: 'openai', effective: { kind: 'profiles' },
        ...(source === 'status' && { env: { source: 'env: OPENAI_API_KEY' } }) }] };
    if (source === 'service-file') {
      routing.gateway = { service: { command: { environmentValueSources: { OPENAI_API_KEY: 'file' } } } };
    }
    const original = structuredClone(config);
    const asked = scriptedConfirm([source === 'decline' ? 'n' : '']);
    const env = ['shell', 'implicit', 'decline'].includes(source) ? { OPENAI_API_KEY: 'test-only' } : {};
    const { exec } = createConfigExec(config, { routing });
    await stepConfigureFallbacks({ exec, env, confirm: asked.confirm, io: createIo().io });
    assert.equal(asked.prompts.length, 1, source);
    assert.match(asked.prompts[0], /openai\/gpt-transcribe/);
    assert.ok(!asked.prompts[0].includes(chat));
    if (source === 'decline') { assert.deepEqual(config, original); continue; }
    assert.deepEqual(media.audio, { language: 'zh', enabled: false });
    assert.deepEqual(media.models, source === 'implicit' ? undefined : []);
    assert.equal(config.agents.defaults.model, chat);
    await stepConfigureFallbacks({ exec, env, confirm: scriptedConfirm([]).confirm, io: createIo().io });
  }
});

test('官方转写保留锁定的会员账户，共用音视频条目按实际接口拆分', async () => {
  const member = memberProfiles[1];
  const audio = { provider: 'openai', model: 'gpt-transcribe', profile: member.id, capabilities: ['audio'] };
  const shared = { ...audio, baseUrl: 'https://api.openai.com/', capabilities: ['audio', 'video'] };
  const paused = { ...audio, profile: 'openai:unavailable' };
  const lockedImage = { provider: 'openai', model: 'gpt-6-astra', profile: member.id, capabilities: ['image'] };
  const local = { type: 'cli', command: 'whisper', capabilities: ['audio'] };
  const invalid = [
    { ...audio, profile: 'openai:unknown' }, { ...audio, profile: 'openai:meter' },
    { ...audio, profile: 'openai:sharing' },
    { ...audio, profile: undefined, model: 'gpt-transcribe@openai:member' },
    { ...audio, request: { proxy: { mode: 'env-proxy' } } },
    { ...audio, baseUrl: 'https://example.org/v1' },
    { provider: 'openai', model: 'gpt-5.6', profile: member.id, capabilities: ['image'] },
    { provider: 'xai', profile: 'xai:member', capabilities: ['audio'] },
  ];
  const media = { models: [shared, lockedImage, local, paused, ...invalid], audio: { enabled: true } };
  const config = { agents: { defaults: { model: 'openai/gpt-5.3-codex-spark' } }, tools: { media } };
  const routing = { profiles: [...memberProfiles, { ...member, id: 'openai:meter', type: 'api_key' },
    { ...member, id: 'openai:unavailable', disabledUntil: '2099-01-01' },
    { ...member, id: 'openai:sharing', authFlow: 'chatgpt-token-sharing' }], orders: { openai: [member.id] } };
  const asked = scriptedConfirm(['']);
  const { exec } = createConfigExec(config, { routing });
  await stepConfigureFallbacks({ exec, env: { OPENAI_API_KEY: 'test-only', XAI_API_KEY: 'test-only' },
    confirm: asked.confirm, io: createIo().io });
  assert.equal(asked.prompts.length, 1);
  assert.deepEqual(media.models, [{ ...shared, capabilities: ['audio'] }, lockedImage, local, paused]);
  assert.equal(media.video.enabled, false);
  assert.deepEqual(media.audio, { enabled: true });
  assert.equal(media.image, undefined);
});

test('保持现有设置再选只用会员，清除 DeepSeek 并完整保留绑定过期会员账户的转写和模型槽位', async () => {
  const member = { ...memberProfiles[1], expiresAt: '2000-01-01T00:00:00Z' };
  const { openai, deepseek } = FALLBACK_MODEL_BY_PROVIDER;
  const imageModel = 'gpt-6-astra';
  const imageRef = `openai/${imageModel}@${member.id}`;
  for (const health of [undefined, 'expired', 'missing']) {
    const config = {
      auth: { profiles: { [member.id]: { provider: 'openai', mode: 'oauth' } } },
      agents: { defaults: { model: { primary: openai, fallbacks: [deepseek] }, imageModel: imageRef } },
      tools: { media: {
        models: [
          { provider: 'openai', model: 'gpt-transcribe', profile: member.id, capabilities: ['audio'],
            baseUrl: 'https://api.openai.com/v1', prompt: '专有词拼写：Vivic、小星。' },
          { provider: 'openai', model: imageModel, profile: member.id, capabilities: ['image'] },
        ],
        audio: { enabled: true, echoTranscript: true, language: 'zh', preferredModel: 'openai/gpt-transcribe' },
      } },
    };
    const expected = structuredClone(config);
    expected.agents.defaults.model.fallbacks = [];
    const { exec } = createConfigExec(config, { routing: {
      profiles: [member],
      oauth: health && { profiles: [{ profileId: member.id, status: health }] },
      modelRouteIssues: [{ provider: 'openai', model: imageModel, ...(health === 'missing'
        ? { kind: 'indeterminate' } : { kind: 'missing-auth', authRequirement: 'subscription' }) }],
    } });
    const asked = scriptedConfirm(['0', '', '']);
    const options = { exec, io: createIo().io, confirm: asked.confirm, env: { OPENAI_API_KEY: 'fixture-platform-key' } };
    const onboard = await stepRunOnboard(options);
    assert.equal(onboard.kept, true);
    await stepConfigureModels({ ...options, keepModels: onboard.kept });
    await stepConfigureFallbacks(options);
    assert.equal(asked.prompts.at(-1), `检测到按量计费模型（${deepseek}），要只用会员额度、不把按量计费模型设为备用吗？[Y/n] `);
    assert.deepEqual(config, expected);
  }
});

test('看图指定会员账户后仍按可轮换的凭据判断计费，官方转写保持锁定', async () => {
  const member = { ...memberProfiles[1], cooldownUntil: '2099-01-01T00:00:00Z', cooldownReason: 'rate_limit' };
  const paid = { id: 'openai:paid', provider: 'openai', type: 'api_key' };
  const sharing = { ...memberProfiles[1], id: 'openai:sharing', authFlow: 'chatgpt-token-sharing' };
  const image = { provider: 'openai', model: 'gpt-6-astra', profile: member.id, capabilities: ['image'] };
  const audio = { provider: 'openai', model: 'gpt-transcribe', profile: member.id, capabilities: ['audio'], prompt: 'Vivic' };
  const imageRef = `openai/${image.model}@${member.id}`;
  for (const { extra, order, providerConfig, authoredKey, env = {}, metered } of [
    { extra: paid, metered: true },
    { extra: paid, order: [member.id, paid.id], metered: true },
    { extra: paid, order: ['openai:removed'], metered: true },
    { extra: sharing, metered: true },
    { providerConfig: { apiKey: { source: 'env', provider: 'default', id: 'VISION_KEY' } },
      env: { VISION_KEY: 'fixture-platform' }, metered: true },
    { metered: false },
    { env: { OPENAI_API_KEY: 'fixture-platform' }, metered: false },
    { providerConfig: { apiKey: 'fixture-inline' }, metered: false },
    { providerConfig: { apiKey: '__OPENCLAW_REDACTED__' }, authoredKey: 'fixture-inline', metered: false },
    { providerConfig: { apiKey: '__OPENCLAW_REDACTED__' }, authoredKey: { source: 'env', provider: 'default', id: 'VISION_KEY' },
      env: { VISION_KEY: 'fixture-platform' }, metered: true },
    { extra: paid, order: [member.id], env: { OPENAI_API_KEY: 'fixture-platform' }, metered: false },
    { extra: paid, providerConfig: { api: 'openai-chatgpt-responses' }, metered: false },
  ]) {
    const media = { models: [image, audio], image: { enabled: true }, audio: { enabled: true, language: 'zh' } };
    const config = { agents: { defaults: { model: { primary: FALLBACK_MODEL_BY_PROVIDER.kimi, fallbacks: ['deepseek/paid'] } } },
      tools: { media }, ...(providerConfig && { models: { providers: { openai: providerConfig } } }) };
    const { exec } = createConfigExec(config, { routing: {
      profiles: [memberProfiles[0], member, ...(extra ? [extra] : [])], orders: { openai: order },
    } });
    const asked = scriptedConfirm(['y']);
    const readServiceEnvSources = () => ({ config: { models: { providers: { openai: { apiKey: authoredKey } } } } });
    await stepConfigureFallbacks({ exec, env, readServiceEnvSources, confirm: asked.confirm, io: createIo().io });
    assert.equal(asked.prompts.length, 1);
    assert.equal(asked.prompts[0].includes(imageRef), metered, asked.prompts[0]);
    assert.ok(!asked.prompts[0].includes(audio.model));
    assert.deepEqual(config.agents.defaults.model.fallbacks, []);
    assert.deepEqual(media.models, metered ? [audio] : [image, audio]);
    assert.deepEqual(media.image, { enabled: !metered });
    assert.deepEqual(media.audio, { enabled: true, language: 'zh' });
  }
});

test('转写账户顺序可排除库里的按量账户，有平台密钥时只有固定会员转写仍可使用', async () => {
  const member = memberProfiles[1];
  const transcribe = { provider: 'openai', model: 'gpt-transcribe', capabilities: ['audio'] };
  const routing = { profiles: [member, { ...member, id: 'openai:paid', type: 'api_key' }], orders: { openai: [member.id] } };
  for (const fixed of [false, true]) {
    const media = { models: [fixed ? { ...transcribe, profile: member.id } : transcribe], image: { enabled: false } };
    const config = { agents: { defaults: { model: 'openai/gpt-5.3-codex-spark' } }, tools: { media } };
    if (fixed) config.models = { providers: { openai: { apiKey: 'fixture-platform' } } };
    const { exec } = createConfigExec(config, { routing });
    const original = structuredClone(config);
    await stepConfigureFallbacks({ exec, env: fixed ? { OPENAI_API_KEY: 'fixture-platform' } : {},
      confirm: scriptedConfirm([]).confirm, io: createIo().io });
    assert.deepEqual(config, original);
  }
  const media = { models: [{ ...transcribe, profile: 'openai:paid' }], audio: { language: 'zh' } };
  const config = { agents: { defaults: { model: 'openai/gpt-6.2-astra' } }, tools: { media } };
  const { exec } = createConfigExec(config, { routing });
  await stepConfigureFallbacks({ exec, env: {}, confirm: scriptedConfirm(['']).confirm, io: createIo().io });
  assert.deepEqual(media, { models: [], audio: { language: 'zh' } });
});

test('运行中的网关单独继承平台密钥时关闭自动转写，日志和补丁均不包含密钥值', async (t) => {
  const key = 'private-gateway-test-value';
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], {
    env: { OPENAI_API_KEY: key }, stdio: 'ignore',
  });
  await once(child, 'spawn');
  t.after(async () => {
    const exited = once(child, 'exit');
    child.kill();
    await exited;
  });
  const member = memberProfiles[1];
  const gateway = { service: { runtime: { status: 'running', pid: child.pid } } };
  const config = { agents: { defaults: { model: 'openai/gpt-6.2-astra' } },
    tools: { media: { image: { enabled: false }, video: { enabled: false } } } };
  const { exec, calls } = createConfigExec(config, { routing: { profiles: [member], orders: { openai: [member.id] }, gateway } });
  const asked = scriptedConfirm(['']);
  const { logs, io } = createIo();
  await stepConfigureFallbacks({ exec, env: {}, confirm: asked.confirm, io });
  assert.equal(asked.prompts.length, 1);
  assert.match(asked.prompts[0], /openai\/gpt-transcribe/);
  assert.deepEqual(config.tools.media.audio, { enabled: false });
  assert.ok(!JSON.stringify([logs, asked.prompts, calls]).includes(key));
});

test('自动看图核对提供方配置的首个视觉模型，网关环境无法读取时保留固定会员和本地条目', async () => {
  const member = memberProfiles[1];
  const image = { provider: 'openai', model: 'gpt-6-astra', capabilities: ['image'], profile: member.id };
  const local = { type: 'cli', command: 'whisper', capabilities: ['audio'] };
  for (const automatic of [false, true]) {
    const media = automatic ? { video: { enabled: false } } : { models: [image, local] };
    const config = { agents: { defaults: { model: 'openai/gpt-5.3-codex-spark' } }, tools: { media },
      models: { providers: { openai: { models: [{ id: 'gpt-5.6', input: ['text', 'image'] }] } } } };
    const gateway = automatic ? { service: { command: { environmentValueSources: { OPENAI_API_KEY: 'inline' } } } } :
      { service: { runtime: { status: 'running' } } };
    const { exec } = createConfigExec(config, { routing: { profiles: [member], orders: { openai: [member.id] }, gateway } });
    const asked = scriptedConfirm(['']);
    await stepConfigureFallbacks({ exec, env: {}, confirm: asked.confirm, io: createIo().io });
    assert.equal(asked.prompts.length, 1);
    if (automatic) {
      assert.match(asked.prompts[0], /openai\/gpt-5\.6/);
      assert.deepEqual(media.image, { enabled: false });
      assert.deepEqual(media.audio, { enabled: false });
    } else {
      assert.deepEqual(media, { models: [image, local], video: { enabled: false } });
    }
  }
});

test('读回重新检查附件凭据，新出现的按量密钥或失效的固定账户使核对失败', async () => {
  for (const change of ['env', 'gateway', 'profile', 'enabled', 'image-order']) {
    const member = { ...memberProfiles[1] };
    const entry = { provider: 'openai', model: 'gpt-transcribe', capabilities: ['audio'] };
    if (change === 'profile') entry.profile = member.id;
    const media = { models: [entry] };
    const config = { agents: { defaults: { model: 'openai/gpt-5.3-codex-spark', utilityModel: 'deepseek/paid' } }, tools: { media } };
    const env = change === 'enabled' ? { OPENAI_API_KEY: 'test-only' } : {};
    const routing = { profiles: [member], orders: { openai: [member.id] } };
    if (change === 'image-order') {
      media.models.push({ provider: 'openai', model: 'gpt-6-astra', profile: member.id, capabilities: ['image'] });
      routing.profiles.push({ provider: 'openai', type: 'api_key', id: 'openai:paid' });
    }
    const fake = createConfigExec(config, { routing });
    const exec = (bin, args, options) => {
      const result = fake.exec(bin, args, options);
      if (args[1] === 'patch' && !args.includes('--dry-run')) {
        if (change === 'env') config.env = { OPENAI_API_KEY: 'new-key' };
        if (change === 'gateway') routing.gateway = { service: { command: { environmentValueSources: { OPENAI_API_KEY: 'inline' } } } };
        if (change === 'profile') member.authFlow = 'chatgpt-identity';
        if (change === 'enabled') media.audio.enabled = true;
        if (change === 'image-order') routing.orders.openai.push('openai:paid');
      }
      return result;
    };
    await assert.rejects(stepConfigureFallbacks({ exec, env, confirm: scriptedConfirm(['']).confirm, io: createIo().io }),
      (err) => err instanceof SetupStepError && err.rawOutput.includes(change === 'image-order' ? 'gpt-6-astra@openai:member' : '附件'), change);
  }
});

test('stepShowOwnerQr handles existing mobile owner and TLS-downgraded owner QR accurately', async (t) => {
  const stateDir = tempState(t);
  // 1. Existing iOS owner phone -> skip QR
  {
    const { logs, io } = createIo();
    const { calls, exec } = createFakeExec((_bin, args) => {
      const key = args.join(' ');
      if (key === 'devices list --json') {
        return ok(
          JSON.stringify({
            pending: [],
            paired: [{ deviceId: 'dev-1', displayName: 'iPhone', platform: 'iOS', scopes: ['operator.admin', 'operator.write'] }],
          })
        );
      }
      throw new Error(`Unexpected: ${key}`);
    });

    const res = await stepShowOwnerQr({
      exec,
      io,
      stateDir,
      renderQr: async () => '[LIMITED-QR]',
    });

    assert.equal(res.ownerExists, true);
    assert.deepEqual(calls.map(c => c.args),[['devices','list','--json']]);
    assert.ok(logs.includes('主人手机已配对，可以直接使用。'));
  }

  // 2. Requested owner QR but gateway returned limited/accessDowngraded -> no QR, explain TLS requirement
  {
    const { logs, io } = createIo();
    const { exec } = createFakeExec((_bin, args) => {
      const key = args.join(' ');
      if (key === 'devices list --json') return ok('{"pending":[],"paired":[]}\n');
      if (key === 'qr --json --no-ascii') {
        return ok(
          JSON.stringify({
            setupCode: 'DOWNGRADED-CODE-789',
            gatewayUrl: 'ws://192.168.1.10:18789',
            access: 'limited',
            accessDowngraded: true,
          })
        );
      }
      throw new Error(`Unexpected: ${key}`);
    });

    await assert.rejects(stepShowOwnerQr({exec,io,stateDir,renderQr:assert.fail}),
      err => err instanceof SetupStepError && err.format().includes('gateway.tls'));
    assert.ok(!logs.join('').includes('DOWNGRADED-CODE-789'));
  }
});

test('stepCheckVersion fails clearly when OpenClaw is missing or below the minimum version', async () => {
  const { io } = createIo();

  await assert.rejects(
    () =>
      stepCheckVersion({
        io,
        exec: () => ({ status: 0, stdout: 'openclaw 2026.11.6\n', stderr: '', error: null }),
        confirm: async () => 'n',
      }),
    (err) => {
      assert.ok(err instanceof SetupStepError);
      assert.match(err.hint, /2026\.11\.6/);
      assert.match(err.hint, /2026\.11\.10/);
      return true;
    }
  );
});

test('stepRestartGateway installs the gateway service itself only on a fresh computer', async () => {
  const { logs, io } = createIo();
  const noSleep = async () => {};
  const FRESH = '{"service":{"loaded":false,"runtime":{"status":"unknown","missingUnit":true}}}\n';
  const STOPPED_UNIT = '{"service":{"loaded":false,"runtime":{"status":"stopped"}}}\n';
  const READY = '{"service":{"loaded":true,"runtime":{"status":"running"}},"rpc":{"ok":true}}\n';
  const PROCESS_ONLY = '{"service":{"loaded":true,"runtime":{"status":"running"}},"rpc":{"ok":false}}\n';
  const sources = (config = {}) => async () => ({ config });
  const readServiceEnvSources = sources();

  // 全新电脑：自动装成后台服务，等本机真连上才继续，不让用户另开窗口
  {
    let statusCalls = 0;
    const { calls, exec } = createFakeExec((_bin, args) => {
      const cmd = args.join(' ');
      if (cmd === 'gateway status --json') {
        statusCalls++;
        return ok(statusCalls === 1 ? FRESH : statusCalls === 2 ? PROCESS_ONLY : READY);
      }
      if (cmd === 'gateway install') return ok('installed\n');
      throw new Error(`Unexpected: ${cmd}`);
    });
    let asked = false;
    const res = await stepRestartGateway({ exec, io, env: {}, bin: 'openclaw', sleep: noSleep, readServiceEnvSources, confirm: async () => { asked = true; return ''; } });
    assert.equal(asked, false);
    assert.equal(res.serviceInstalled, true);
    assert.deepEqual(calls.map((c) => c.args.join(' ')), [
      'gateway status --json',
      'gateway install',
      'gateway status --json',
      'gateway status --json',
    ]);
  }

  // 终端有代理但配置里也写了代理：照样自动装
  {
    let statusCalls = 0;
    const { calls, exec } = createFakeExec((_bin, args) => {
      const cmd = args.join(' ');
      if (cmd === 'gateway status --json') return ok(++statusCalls === 1 ? FRESH : READY);
      if (cmd === 'gateway install') return ok('');
      throw new Error(`Unexpected: ${cmd}`);
    });
    const res = await stepRestartGateway({ exec, io, env: { https_proxy: 'http://127.0.0.1:7897' }, bin: 'openclaw', sleep: noSleep, readServiceEnvSources: sources({ proxy: { proxyUrl: 'http://127.0.0.1:7897' } }), confirm: async () => '' });
    assert.equal(res.serviceInstalled, true);
    assert.ok(calls.some((c) => c.args.join(' ') === 'gateway install'));
  }

  // 引用的变量在配置 env 段里有值、终端没设或设成同样的值：后台和向导拿到同一个值，照样自动装
  for (const env of [{}, { MY_GATEWAY_PASSWORD: 'saved' }, { MY_GATEWAY_PASSWORD: ' ' }]) {
    let statusCalls = 0;
    const { calls, exec } = createFakeExec((_bin, args) => {
      const cmd = args.join(' ');
      if (cmd === 'gateway status --json') return ok(++statusCalls === 1 ? FRESH : READY);
      if (cmd === 'gateway install') return ok('');
      throw new Error(`Unexpected: ${cmd}`);
    });
    const config = { env: { vars: { MY_GATEWAY_PASSWORD: 'saved' } }, gateway: { auth: { password: '${MY_GATEWAY_PASSWORD:-x}' } } };
    const res = await stepRestartGateway({ exec, io, env, bin: 'openclaw', sleep: noSleep, readServiceEnvSources: sources(config), confirm: async () => '' });
    assert.equal(res.serviceInstalled, true);
    assert.ok(calls.some((c) => c.args.join(' ') === 'gateway install'));
  }

  // 分文件配置：照 OpenClaw 规则展开 $include，子文件里引用的变量也列进启动提示；最后报错的提示同样要求先设好变量
  {
    const dir = mkdtempSync(join(tmpdir(), 'vivic-include-'));
    writeFileSync(join(dir, 'openclaw.json'), '{ "gateway": { "$include": "./parts/gateway.json5" } }');
    mkdirSync(join(dir, 'parts'));
    writeFileSync(join(dir, 'parts', 'gateway.json5'), '{ auth: { password: \'${INCLUDED_PW}\' }, // 注释\n}');
    const prompts = [];
    const { calls, exec } = createFakeExec((_bin, args) => {
      const cmd = args.join(' ');
      if (cmd === 'gateway status --json') return ok(FRESH);
      throw new Error(`Unexpected: ${cmd}`);
    });
    await assert.rejects(
      () => stepRestartGateway({ exec, io, env: {}, bin: 'openclaw', sleep: noSleep, configPath: join(dir, 'openclaw.json'), confirm: async (p) => { prompts.push(p); return ''; } }),
      (err) => err instanceof SetupStepError && err.hint.includes('INCLUDED_PW') && /gateway run/.test(err.hint)
    );
    assert.ok(prompts.length > 0 && prompts.every((p) => p.includes('INCLUDED_PW')));
    assert.ok(!calls.some((c) => c.args.join(' ') === 'gateway install'));
    rmSync(dir, { recursive: true, force: true });
  }

  // 不自动装：已有停掉的服务定义、网关密码只在终端里、代理只在终端里——退回请用户在终端启动
  // 网关密码、令牌或代理引用了环境变量（含带默认值的）、分文件配置、配置文件读不懂
  const allPrompts = [];
  for (const [status, env, config] of [
    [STOPPED_UNIT, {}, {}],
    [FRESH, { OPENCLAW_GATEWAY_PASSWORD: 'secret' }, {}],
    [FRESH, { HTTPS_PROXY: 'http://10.0.0.1:3128' }, {}],
    [FRESH, { MY_GATEWAY_PASSWORD: 'secret' }, { gateway: { auth: { mode: 'password', password: '${MY_GATEWAY_PASSWORD}' } } }],
    [FRESH, {}, { gateway: { auth: { token: { source: 'env', provider: 'default', id: 'MY_TOKEN' } } } }],
    [FRESH, {}, { gateway: { auth: { token: '$MY_TOKEN' } } }],
    [FRESH, {}, { proxy: { proxyUrl: 'http://${PROXY_HOST}:3128' } }],
    [FRESH, {}, { env: { vars: { MY_GATEWAY_PASSWORD: '' } }, gateway: { auth: { password: '${FALLBACK_PW:-x}' } } }],
    [FRESH, { MY_GATEWAY_PASSWORD: 'other' }, { env: { vars: { MY_GATEWAY_PASSWORD: 'saved' } }, gateway: { auth: { password: '${MY_GATEWAY_PASSWORD}' } } }],
    [FRESH, { MY_GATEWAY_PASSWORD: 'same' }, { env: { vars: { my_gateway_password: 'same' } }, gateway: { auth: { password: '${MY_GATEWAY_PASSWORD}' } } }],
    [FRESH, {}, null],
  ]) {
    const prompts = [];
    let started = false;
    const { calls, exec } = createFakeExec((_bin, args) => {
      const cmd = args.join(' ');
      if (cmd === 'gateway status --json') return ok(started ? READY : status);
      throw new Error(`Unexpected: ${cmd}`);
    });
    const res = await stepRestartGateway({
      exec,
      io,
      env,
      bin: 'openclaw',
      sleep: noSleep, readServiceEnvSources: sources(config),
      confirm: async (p) => {
        prompts.push(p);
        allPrompts.push(p);
        started = true;
        return '';
      },
    });
    assert.equal(res.restarted, false);
    assert.equal(prompts.length, 1);
    assert.match(prompts[0], /openclaw gateway run/);
    assert.ok(!calls.some((c) => c.args.join(' ') === 'gateway install'));
  }
  assert.ok(logs.some((line) => line.includes('OPENCLAW_GATEWAY_PASSWORD')));
  for (const name of ['MY_GATEWAY_PASSWORD', 'MY_TOKEN', 'PROXY_HOST', 'FALLBACK_PW']) {
    assert.ok(logs.some((line) => line.includes(name) && line.includes('不自动安装')), name);
    // 启动提示要让用户在新终端先设好同样的变量，并且不再建议装后台服务
    assert.ok(allPrompts.some((p) => p.includes(name) && p.includes('先按你平时的方式设好')), name);
  }
  assert.ok(logs.some((line) => line.includes('读不懂 OpenClaw 配置文件')));
  // 读不懂：同样提醒先设好变量，且不建议装后台服务
  assert.equal(allPrompts.filter((p) => p.includes('如果用到环境变量')).length, 1);
  assert.equal(logs.filter((line) => line.includes('如需开机自动运行')).length, 1);

  // 自动安装失败：退回请用户在终端启动
  {
    const prompts = [];
    let started = false;
    const { exec } = createFakeExec((_bin, args) => {
      const cmd = args.join(' ');
      if (cmd === 'gateway status --json') return ok(started ? READY : FRESH);
      if (cmd === 'gateway install') return { status: 1, stdout: '', stderr: 'launchctl failed\n', error: null };
      throw new Error(`Unexpected: ${cmd}`);
    });
    const res = await stepRestartGateway({
      exec,
      io,
      env: {},
      bin: 'openclaw',
      sleep: noSleep, readServiceEnvSources,
      confirm: async (p) => {
        prompts.push(p);
        started = true;
        return '';
      },
    });
    assert.equal(res.restarted, false);
    assert.equal(prompts.length, 1);
    assert.ok(logs.some((line) => line.includes('launchctl failed')));
    assert.ok(logs.some((line) => line.includes('openclaw gateway install')));
  }

  // 终端里运行着的网关：不装服务、不提示，直接继续
  {
    const { calls, exec } = createFakeExec(() => ok('{"service":{"loaded":false,"runtime":{"missingUnit":true}},"rpc":{"ok":true}}\n'));
    let asked = false;
    await stepRestartGateway({ exec, io, env: {}, bin: 'openclaw', sleep: noSleep, readServiceEnvSources, confirm: async () => { asked = true; return ''; } });
    assert.equal(asked, false);
    assert.ok(!calls.some((c) => c.args.join(' ') === 'gateway install'));
  }

  // 装了也一直连不上：报错并告诉用户怎么做，不出配对码
  {
    const { exec } = createFakeExec((_bin, args) => ok(args.join(' ') === 'gateway status --json' ? PROCESS_ONLY.replace('"loaded":true', '"loaded":false').replace('"status":"running"', '"status":"unknown","missingUnit":true') : ''));
    await assert.rejects(
      () => stepRestartGateway({ exec, io, env: {}, bin: 'openclaw', sleep: noSleep, readServiceEnvSources, confirm: async () => '' }),
      (err) => err instanceof SetupStepError && /gateway run/.test(err.hint)
    );
  }
});

test('runSetup --dry-run works even without TTY and prints planned commands without executing anything', async () => {
  const { logs, io } = createIo();
  const { calls, exec } = createFakeExec(() => {
    throw new Error('exec must not be called in dry-run mode');
  });

  const res = await runSetup({
    dryRun: true,
    isTTY: false,
    exec,
    io,
    env: {},
    rootDir: REPO_ROOT,
  });

  assert.equal(res.ok, true);
  assert.equal(res.dryRun, true);
  assert.equal(calls.length, 0);

  const output = logs.join('\n');
  assert.match(output, /\[dry-run\] npm ci --omit=dev --no-audit --no-fund/);
  assert.match(output, /\[dry-run\] openclaw --version/);
  assert.match(output, /\[dry-run\] npm install -g openclaw@latest/);
  assert.match(output, /\[dry-run\] openclaw onboard --auth-choice openai-device-code/);
  assert.match(output, /\[dry-run\] openclaw plugins install npm:@openclaw\/kimi-provider/);
  assert.match(output, /\[dry-run\] openclaw models auth login --provider kimi --method api-key/);
  assert.match(output, /\[dry-run\] openclaw models auth login --provider deepseek --method api-key/);
  assert.match(output, /\[dry-run\] openclaw plugins install -l .*plugins\/maps --force --accept-capabilities/);
  assert.match(output, /\[dry-run\] openclaw config get gateway\.bind --json/);
  assert.match(output, /\[dry-run\] openclaw onboard/);
  assert.match(output, /\[dry-run\] openclaw config patch --stdin --dry-run/);
  assert.deepEqual(
    logs.filter((line) => line.startsWith('第 ')).map((line) => line.split('：')[0]),
    Array.from({ length: 10 }, (_, i) => `第 ${i + 1}/10 步`)
  );
  const fallbackStart = logs.findIndex((line) => line.startsWith('第 8/10 步'));
  const gatewayStart = logs.findIndex((line) => line.startsWith('第 9/10 步'));
  assert.deepEqual(logs.slice(fallbackStart + 1, gatewayStart).map((line) => line.split('  #')[0]), [
    '[dry-run] openclaw models list --all --json',
    '[dry-run] openclaw config get agents --json',
    '[dry-run] openclaw config patch --stdin',
  ]);
  assert.match(output, /\[dry-run\] openclaw gateway restart --wait 30s/);
  assert.match(output, /\[dry-run\] openclaw devices list --json/);
  assert.match(output, /\[dry-run\] openclaw qr --json --no-ascii/);
});

test('runPair displays permission based on actual access field, supports OPENCLAW_BIN and --dry-run', async (t) => {
  const stateDir = tempState(t);
  const customBin = '/opt/custom/openclaw-cli';
  const { logs, errors, io } = createIo();

  // dry-run
  {
    const { calls, exec } = createFakeExec(() => {
      throw new Error('should not execute');
    });
    await runPair({ dryRun: true, exec, io, stateDir, env: { OPENCLAW_BIN: customBin } });
    assert.equal(calls.length, 0);
    assert.ok(logs.some((l) => l.includes(`[dry-run] ${customBin} qr --json --no-ascii`)));
  }

  const { calls, exec } = createFakeExec((_bin,args) => args[0] === 'devices' ? ok('{"paired":[]}') :
    ok(JSON.stringify({ setupCode:'PAIR-FULL-001', gatewayUrl:'wss://10.0.0.2:18789', access:'full' })));
  await runPair({ exec, io, stateDir, env:{OPENCLAW_BIN:customBin}, renderQr:async (code,opts) => {
    assert.equal(code,'PAIR-FULL-001');
    assert.deepEqual(opts,{type:'terminal',small:true});
    return '[PAIR-QR]';
  }});
  assert.ok(calls.every(call => call.bin === customBin));
  assert.ok(logs.includes('[PAIR-QR]'));
  assert.ok(logs.includes('权限：主人'));

  // failure
  {
    await assert.rejects(
      () =>
        runPair({
          exec: () => ({ status: 1, stdout: '', stderr: 'gateway not reachable\n', error: null }),
          io,
          stateDir,
          env: {},
        }),
      (err) => {
        assert.ok(err instanceof SetupStepError);
        assert.match(err.rawOutput, /gateway not reachable/);
        return true;
      }
    );
    assert.match(errors.join('\n'), /gateway not reachable/);
    assert.match(errors.join('\n'), /npm run pair/);
  }
});

function createModelExec({
  primary = '',
  agents,
  installed = [],
  failOnboard = new Set(),
  failInstall = new Set(),
  failLogin = new Set(),
  ignorePatch = false,
  systemAgent,
  openaiProfiles = [{ id: 'openai:me@example.com', type: 'oauth' }],
  ignoreOrder = false,
  providers,
  xaiProfiles = [{ id: 'xai:default', type: 'oauth' }],
  webSearchKey,
} = {}) {
  let order = null;
  return createFakeExec((_bin, args, options) => {
    const key = args.join(' ');
    if (key === 'config get plugins.deny --json') return notFound('plugins.deny');
    if (key === 'config get agents.defaults.model.primary') {
      return primary ? ok(`${primary}\n`) : notFound('agents.defaults.model.primary');
    }
    if (key === 'config get agents --json') {
      if (!agents) return notFound('agents');
      return ok(JSON.stringify({ entries: agents, ...(systemAgent ? { defaults: { systemAgent: { agentId: systemAgent } } } : {}) }));
    }
    if (key === 'config get models.providers --json') {
      return providers ? ok(JSON.stringify(providers)) : notFound('models.providers');
    }
    if (args.slice(0, 6).join(' ') === 'models auth list --provider openai --json') {
      return ok(JSON.stringify({ provider: 'openai', profiles: openaiProfiles }));
    }
    if (key === 'config get plugins.entries.xai.config.webSearch.apiKey --json') {
      return webSearchKey ? ok(JSON.stringify(webSearchKey)) : notFound('plugins.entries.xai.config.webSearch.apiKey');
    }
    if (args.slice(0, 6).join(' ') === 'models auth list --provider xai --json') {
      return ok(JSON.stringify({ provider: 'xai', profiles: xaiProfiles }));
    }
    if (args.slice(0, 6).join(' ') === 'models auth order set --provider xai') {
      order = args.slice(6).filter((arg, i, all) => arg !== '--agent' && all[i - 1] !== '--agent');
      return ok();
    }
    if (args.slice(0, 7).join(' ') === 'models auth order get --provider xai --json') {
      return ok(JSON.stringify({ provider: 'xai', order }));
    }
    if (args.slice(0, 6).join(' ') === 'models auth order set --provider openai') {
      if (!ignoreOrder) order = args.slice(6).filter((arg, i, all) => arg !== '--agent' && all[i - 1] !== '--agent');
      return ok();
    }
    if (args.slice(0, 7).join(' ') === 'models auth order get --provider openai --json') {
      return ok(JSON.stringify({ provider: 'openai', order }));
    }
    if (key === 'config patch --stdin') {
      if (ignorePatch) return ok();
      const patch = JSON.parse(options.input).agents;
      primary = patch.defaults?.model?.primary ?? primary;
      for (const [id, entry] of Object.entries(patch.entries ?? {})) {
        const current = agents[id].model;
        agents[id].model =
          typeof entry.model === 'string' ? entry.model : { ...current, primary: entry.model.primary };
      }
      return ok();
    }
    if (args[0] === 'onboard') {
      const choice = args[2] ?? 'full';
      if (failOnboard.has(choice)) return { status: 1, stdout: '', stderr: 'onboard failed\n', error: null };
      return ok();
    }
    if (key === 'plugins list --json') {
      return ok(JSON.stringify(installed.map((id) => ({ id }))));
    }
    if (args[0] === 'plugins' && args[1] === 'install') {
      if (failInstall.has(args[2])) return { status: 1, stdout: '', stderr: 'install failed\n', error: null };
      return ok();
    }
    if (args[0] === 'models' && args[1] === 'auth' && args[2] === 'login') {
      const provider = args[args.indexOf('--provider') + 1];
      if (failLogin.has(provider)) return { status: 1, stdout: '', stderr: 'login failed\n', error: null };
      return ok();
    }
    throw new Error(`Unexpected command: ${key}`);
  });
}

function scriptedConfirm(answers) {
  const prompts = [];
  let index = 0;
  return {
    prompts,
    confirm: async (prompt) => {
      prompts.push(prompt);
      if (index >= answers.length) throw new Error(`Unexpected prompt:\n${prompt}`);
      return answers[index++];
    },
  };
}

test('stepRunOnboard defaults to ChatGPT, keeps the current model on 0, and opens the full list on 5', async () => {
  const { io, logs } = createIo();

  {
    const { calls, exec } = createModelExec();
    const asked = scriptedConfirm(['9', '0', '', '']);
    const res = await stepRunOnboard({ exec, io, confirm: asked.confirm });
    assert.equal(res.ok, true);
    assert.deepEqual(res.extra, []);
    assert.equal(asked.prompts.length, 4);
    assert.match(asked.prompts[0], /1\. ChatGPT 会员/);
    assert.match(asked.prompts[0], /直接回车选 1/);
    assert.equal(asked.prompts[0].includes('保持现在的设置'), false);
    assert.match(logs.join('\n'), /没看懂/);
    assert.deepEqual(
      calls.filter((call) => call.args[0] === 'onboard').map((call) => [call.args, call.stdio]),
      [[['onboard', '--auth-choice', 'openai-device-code', '--skip-ui', '--skip-channels', '--skip-search', '--skip-skills'], 'inherit']]
    );
    assert.equal(calls.some((call) => call.args[0] === 'models' && call.args[2] === 'login'), false);
  }

  {
    const { calls, exec } = createModelExec({ primary: 'openai/gpt-5' });
    const asked = scriptedConfirm(['', '']);
    await stepRunOnboard({ exec, io, confirm: asked.confirm });
    assert.match(asked.prompts[0], /直接回车保持现在的设置/);
    assert.equal(calls.some((call) => call.args[0] === 'onboard'), false);
  }

  {
    const { calls, exec } = createModelExec({ primary: 'openai/gpt-5' });
    const asked = scriptedConfirm(['0', '']);
    await stepRunOnboard({ exec, io, confirm: asked.confirm });
    assert.match(asked.prompts[0], /0\. 保持现在的设置（主模型 openai\/gpt-5）/);
    assert.match(asked.prompts[0], /直接回车保持现在的设置/);
    assert.equal(calls.some((call) => call.args[0] === 'onboard'), false);
    assert.match(asked.prompts[1], /1\. ChatGPT 会员/);
    assert.match(asked.prompts[1], /2\. Kimi 会员/);
    assert.match(asked.prompts[1], /3\. DeepSeek/);
    assert.match(asked.prompts[1], /4\. Grok 会员/);
    assert.match(asked.prompts[1], /直接回车跳过/);
  }

  {
    const { calls, exec } = createModelExec();
    const asked = scriptedConfirm(['5', '']);
    await stepRunOnboard({ exec, io, confirm: asked.confirm });
    assert.deepEqual(
      calls.filter((call) => call.args[0] === 'onboard').map((call) => [call.args, call.stdio]),
      [[['onboard', '--classic', '--skip-ui', '--skip-channels', '--skip-search', '--skip-skills'], 'inherit']]
    );
    assert.match(asked.prompts[0], /4\. Grok 会员（SuperGrok）/);
    assert.match(asked.prompts[0], /5\. 其他（打开 OpenClaw 完整列表）/);
    assert.match(asked.prompts[1], /1\. ChatGPT 会员/);
  }

  {
    const { calls, exec } = createModelExec();
    const asked = scriptedConfirm(['4', '']);
    await stepRunOnboard({ exec, io, confirm: asked.confirm });
    assert.deepEqual(
      calls.filter((call) => call.args[0] === 'onboard').map((call) => call.args),
      [['onboard', '--auth-choice', 'xai-oauth', '--skip-ui', '--skip-channels', '--skip-search', '--skip-skills']]
    );
    const patch = calls.find((call) => call.args.join(' ') === 'config patch --stdin');
    assert.equal(JSON.parse(patch.input).agents.defaults.model.primary, 'xai/grok-4.7');
  }

  {
    const { exec } = createModelExec();
    const asked = scriptedConfirm(['6', '5', '']);
    await stepRunOnboard({ exec, io, confirm: asked.confirm });
    assert.equal(asked.prompts.length, 3);
  }
});

test('stepRunOnboard makes the chosen service the primary model, keeps it if already that service, and reports kept on 0', async () => {
  const { io, logs } = createIo();

  {
    const { calls, exec } = createModelExec({ primary: 'deepseek/deepseek-v4-pro' });
    const asked = scriptedConfirm(['2', '']);
    const res = await stepRunOnboard({ exec, io, confirm: asked.confirm });
    assert.equal(res.kept, undefined);
    const patch = calls.find((call) => call.args.join(' ') === 'config patch --stdin');
    assert.deepEqual(JSON.parse(patch.input), { agents: { defaults: { model: { primary: 'kimi/kimi-for-coding' } } } });
    assert.ok(logs.some((line) => line.includes('kimi/kimi-for-coding') && line.includes('deepseek/deepseek-v4-pro')));
  }

  {
    const { calls, exec } = createModelExec({ primary: 'kimi/kimi-for-coding' });
    await stepRunOnboard({ exec, io, confirm: scriptedConfirm(['2', '']).confirm });
    assert.equal(calls.some((call) => call.args[1] === 'patch'), false);
  }

  {
    // Same provider but an old model that may only work with a pay-as-you-go key: still switch.
    const { calls, exec } = createModelExec({ primary: 'openai/gpt-5.6' });
    await stepRunOnboard({ exec, io, confirm: scriptedConfirm(['1', '']).confirm });
    const patch = calls.find((call) => call.args.join(' ') === 'config patch --stdin');
    assert.deepEqual(JSON.parse(patch.input), { agents: { defaults: { model: { primary: 'openai/gpt-6.2-astra' } } } });
  }

  {
    // The main agent's own model overrides the default, so it is switched too (string and object forms).
    const agents = {
      main: { model: 'deepseek/deepseek-v4-pro' },
      helper: { default: true, model: { primary: 'deepseek/deepseek-v4-pro', fallbacks: ['xai/grok-4.7'] } },
    };
    const { calls, exec } = createModelExec({ primary: 'kimi/kimi-for-coding', agents });
    await stepRunOnboard({ exec, io, confirm: scriptedConfirm(['2', '']).confirm });
    const patch = calls.find((call) => call.args.join(' ') === 'config patch --stdin');
    assert.deepEqual(JSON.parse(patch.input), {
      agents: { entries: { helper: { model: { primary: 'kimi/kimi-for-coding' } } } },
    });
    assert.deepEqual(agents.helper.model, { primary: 'kimi/kimi-for-coding', fallbacks: ['xai/grok-4.7'] });
    assert.equal(agents.main.model, 'deepseek/deepseek-v4-pro');
    assert.ok(logs.some((line) => line.includes('helper') && line.includes('kimi/kimi-for-coding')));

    const mainOnly = { main: { model: 'deepseek/deepseek-v4-pro' } };
    const second = createModelExec({ primary: 'deepseek/deepseek-v4-pro', agents: mainOnly });
    await stepRunOnboard({ exec: second.exec, io, confirm: scriptedConfirm(['2', '']).confirm });
    const mainPatch = second.calls.find((call) => call.args.join(' ') === 'config patch --stdin');
    assert.deepEqual(JSON.parse(mainPatch.input), {
      agents: {
        defaults: { model: { primary: 'kimi/kimi-for-coding' } },
        entries: { main: { model: 'kimi/kimi-for-coding' } },
      },
    });
    assert.equal(mainOnly.main.model, 'kimi/kimi-for-coding');
  }

  {
    // A sole agent with a custom name is the main agent, as is OpenClaw's designated system agent.
    const agents = { home: { model: 'deepseek/deepseek-v4-pro' } };
    const { exec } = createModelExec({ primary: 'kimi/kimi-for-coding', agents });
    await stepRunOnboard({ exec, io, confirm: scriptedConfirm(['2', '']).confirm });
    assert.equal(agents.home.model, 'kimi/kimi-for-coding');

    const fleet = { main: { model: 'deepseek/deepseek-v4-pro' }, home: { model: 'deepseek/deepseek-v4-pro' } };
    const second = createModelExec({ primary: 'kimi/kimi-for-coding', agents: fleet, systemAgent: 'home' });
    await stepRunOnboard({ exec: second.exec, io, confirm: scriptedConfirm(['2', '']).confirm });
    assert.equal(fleet.home.model, 'kimi/kimi-for-coding');
    assert.equal(fleet.main.model, 'deepseek/deepseek-v4-pro');

    // OpenClaw matches agent ids case-insensitively; write back under the key as it is in the config.
    const mixed = { main: { model: 'deepseek/deepseek-v4-pro' }, Home: { model: 'deepseek/deepseek-v4-pro' } };
    const third = createModelExec({ primary: 'kimi/kimi-for-coding', agents: mixed, systemAgent: 'home' });
    await stepRunOnboard({ exec: third.exec, io, confirm: scriptedConfirm(['2', '']).confirm });
    assert.equal(mixed.Home.model, 'kimi/kimi-for-coding');
    assert.equal(mixed.main.model, 'deepseek/deepseek-v4-pro');
  }

  {
    // ChatGPT next to a saved OpenAI pay-as-you-go key: limit the agent's OpenAI accounts to the membership.
    const { calls, exec } = createModelExec({
      primary: 'openai/gpt-5.6',
      agents: { home: {} },
      openaiProfiles: [
        { id: 'openai:manual', type: 'api_key' },
        { id: 'openai:me@example.com', type: 'oauth' },
      ],
    });
    await stepRunOnboard({ exec, io, confirm: scriptedConfirm(['1', '']).confirm });
    assert.ok(
      calls.some(
        (call) =>
          call.args.join(' ') === 'models auth order set --provider openai --agent home openai:me@example.com'
      )
    );
    assert.ok(logs.some((line) => line.includes('openai:manual') && line.includes('order clear')));
    assert.ok(logs.some((line) => line.includes('/model openai/') && line.includes('@openai:me@example.com -s')));

    // A pay-as-you-go key written straight into the config is not an account: stop before logging in or
    // touching the primary model, and name the key exactly as written (provider ids ignore case).
    for (const name of ['openai', 'OpenAI', 'OpenAI ']) {
      const inline = createModelExec({
        primary: 'deepseek/deepseek-chat',
        providers: { [name]: { apiKey: '__OPENCLAW_REDACTED__' }, deepseek: { apiKey: 'x' } },
      });
      await assert.rejects(
        () => stepRunOnboard({ exec: inline.exec, io, confirm: scriptedConfirm(['1', '']).confirm }),
        (err) => err instanceof SetupStepError && err.hint.includes(name === name.trim() ? `config unset models.providers.${name}.apiKey` : `config unset 'models.providers.${name}.apiKey'`)
      );
      assert.equal(inline.calls.some((call) => ['onboard', 'patch', 'unset'].some((a) => call.args.includes(a))), false);
    }
    // Grok: a key under models.providers.xai or the xAI tools key also blocks before logging in.
    // The hint names only the offending fields, so other model settings are not removed with them.
    for (const [opts, unset] of [
      [{ providers: { xAI: { apiKey: 'k' } } }, 'config unset models.providers.xAI.apiKey 删掉'],
      [{ webSearchKey: 'k' }, 'config unset plugins.entries.xai.config.webSearch.apiKey 删掉'],
      [
        {
          providers: {
            xai: {
              baseUrl: 'https://api.x.ai/v1',
              models: [{ id: 'grok-4', contextWindow: 1 }, { id: 'grok-4.7', baseUrl: 'https://proxy.example' }],
            },
          },
        },
        'config unset models.providers.xai.models[1].baseUrl 删掉',
      ],
    ]) {
      const grok = createModelExec(opts);
      await assert.rejects(
        () => stepRunOnboard({ exec: grok.exec, io, confirm: scriptedConfirm(['4', '']).confirm }),
        (err) => err instanceof SetupStepError && err.rawOutput.includes('xAI') && err.hint.includes(unset)
      );
      assert.equal(grok.calls.some((call) => ['onboard', 'patch', 'login'].some((a) => call.args.includes(a))), false);
    }
    // OpenClaw's own Grok member entry is not a conflict: switching the primary to Grok goes through.
    {
      const own = createModelExec({
        primary: 'openai/gpt-6.2-astra',
        providers: {
          xai: {
            baseUrl: 'https://cli-chat-proxy.grok.com/v1',
            models: [{ id: 'grok-4.7' }],
            request: { auth: { mode: 'provider-default' } },
          },
        },
      });
      await stepRunOnboard({ exec: own.exec, io, confirm: scriptedConfirm(['4', '']).confirm });
      assert.ok(own.calls.some((call) => call.args.includes('xai-oauth')));
    }
    // As a backup, Grok is skipped (logging in would overwrite the key) and the rest goes on.
    {
      const backup = createModelExec({
        primary: 'openai/gpt-6.2-astra',
        providers: { xai: { baseUrl: 'https://proxy.example', headers: { Authorization: 'Bearer k' } } },
      });
      const res = await stepRunOnboard({ exec: backup.exec, io, confirm: scriptedConfirm(['0', '3,4']).confirm });
      assert.deepEqual(res.extra, ['deepseek']);
      assert.equal(backup.calls.some((call) => call.args[2] === 'login' && call.args.includes('xai')), false);
      assert.ok(logs.some((line) => line.includes('config unset models.providers.xai.headers、openclaw config unset models.providers.xai.baseUrl 删掉') && line.includes('先跳过这家')));
    }
    // Grok member plus an xAI pay-as-you-go account: keep only the member login.
    {
      const both = createModelExec({
        xaiProfiles: [
          { id: 'xai:manual', type: 'api_key' },
          { id: 'xai:default', type: 'oauth' },
        ],
      });
      await stepRunOnboard({ exec: both.exec, io, confirm: scriptedConfirm(['4', '']).confirm });
      assert.ok(both.calls.some((call) => call.args.join(' ') === 'models auth order set --provider xai xai:default'));
      assert.ok(logs.some((line) => line.startsWith('xAI 现在只用Grok 会员') && line.includes('xai:manual')));
    }
    // Another provider's key does not block ChatGPT, and Kimi is not checked at all.
    const other = createModelExec({ providers: { deepseek: { apiKey: 'x' }, openai: { baseUrl: 'https://x' } } });
    await stepRunOnboard({ exec: other.exec, io, confirm: scriptedConfirm(['1', '']).confirm });

    const stuck = createModelExec({
      primary: 'openai/gpt-6.2-astra',
      openaiProfiles: [
        { id: 'openai:manual', type: 'api_key' },
        { id: 'openai:me@example.com', type: 'oauth' },
      ],
      ignoreOrder: true,
    });
    await assert.rejects(
      () => stepRunOnboard({ exec: stuck.exec, io, confirm: scriptedConfirm(['1', '']).confirm }),
      (err) => err instanceof SetupStepError && /账户顺序/.test(err.rawOutput)
    );

    const noMember = createModelExec({ primary: 'openai/gpt-6.2-astra', openaiProfiles: [{ id: 'openai:manual', type: 'api_key' }] });
    await assert.rejects(
      () => stepRunOnboard({ exec: noMember.exec, io, confirm: scriptedConfirm(['1', '']).confirm }),
      (err) => err instanceof SetupStepError && /没有找到/.test(err.rawOutput)
    );
  }

  {
    // Saved but reads back unchanged: stop with a clear error instead of claiming success.
    const { exec } = createModelExec({ primary: 'deepseek/deepseek-v4-pro', ignorePatch: true });
    await assert.rejects(
      () => stepRunOnboard({ exec, io, confirm: scriptedConfirm(['2', '']).confirm }),
      (err) => {
        assert.ok(err instanceof SetupStepError);
        assert.match(err.hint, /kimi\/kimi-for-coding/);
        assert.match(err.rawOutput, /deepseek\/deepseek-v4-pro/);
        return true;
      }
    );
  }

  {
    const { calls, exec } = createModelExec({ primary: 'openai/gpt-5.5' });
    const res = await stepRunOnboard({ exec, io, confirm: scriptedConfirm(['0', '']).confirm });
    assert.equal(res.kept, true);
    assert.equal(calls.some((call) => call.args[1] === 'patch'), false);
  }
});

test('stepConfigureModels leaves models alone when step 4 kept the current setup', async () => {
  const { io } = createIo();
  const { calls, exec } = createFakeExec(() => {
    throw new Error('must not read or write config when keeping models');
  });
  const res = await stepConfigureModels({ exec, io, keepModels: true });
  assert.equal(res.skipped, true);
  assert.equal(calls.length, 0);
});

test('stepRunOnboard lets the user switch services after a failed login and stops when they give up', async () => {
  const { io, logs } = createIo();

  {
    const { calls, exec } = createModelExec({ failOnboard: new Set(['openai-device-code']) });
    const asked = scriptedConfirm(['1', 'y', '2', '']);
    const res = await stepRunOnboard({ exec, io, confirm: asked.confirm });
    assert.equal(res.ok, true);
    assert.ok(logs.includes('这家没有登录成功'));
    assert.match(asked.prompts[1], /要换一家再试吗/);
    assert.deepEqual(
      calls.filter((call) => call.args[0] === 'onboard').map((call) => call.args),
      [
        ['onboard', '--auth-choice', 'openai-device-code', '--skip-ui', '--skip-channels', '--skip-search', '--skip-skills'],
        ['onboard', '--auth-choice', 'kimi-code-api-key', '--skip-ui', '--skip-channels', '--skip-search', '--skip-skills'],
      ]
    );
    assert.equal(asked.prompts.at(-1).includes('2. Kimi 会员'), false);
    assert.match(asked.prompts.at(-1), /1\. ChatGPT 会员/);
    assert.match(asked.prompts.at(-1), /3\. DeepSeek/);
  }

  {
    const { exec } = createModelExec({ failOnboard: new Set(['deepseek-api-key']) });
    const asked = scriptedConfirm(['3', 'n']);
    await assert.rejects(
      () => stepRunOnboard({ exec, io, confirm: asked.confirm }),
      (err) => {
        assert.ok(err instanceof SetupStepError);
        assert.match(err.command, /deepseek-api-key/);
        assert.match(err.hint, /vivic\.example\.com\/install \| bash/);
        assert.match(err.rawOutput, /onboard failed/);
        return true;
      }
    );
    assert.equal(asked.prompts.length, 2);
  }
});

test('stepRunOnboard installs a missing provider plugin before a backup login, skips one already installed, and continues after a failure', async () => {
  const { io, logs } = createIo();

  {
    const { calls, exec } = createModelExec();
    const asked = scriptedConfirm(['1', '2, 3']);
    const res = await stepRunOnboard({ exec, io, confirm: asked.confirm });
    assert.deepEqual(res.extra, ['kimi', 'deepseek']);
    assert.deepEqual(
      calls.map((call) => [call.args, call.stdio]),
      [
        [['config', 'get', 'agents.defaults.model.primary'], 'pipe'],
        [['config', 'get', 'models.providers', '--json'], 'pipe'],
        [['onboard', '--auth-choice', 'openai-device-code', '--skip-ui', '--skip-channels', '--skip-search', '--skip-skills'], 'inherit'],
        [['config', 'get', 'agents.defaults.model.primary'], 'pipe'],
        [['config', 'get', 'agents', '--json'], 'pipe'],
        [['config', 'patch', '--stdin'], 'pipe'],
        [['config', 'get', 'agents.defaults.model.primary'], 'pipe'],
        [['models', 'auth', 'list', '--provider', 'openai', '--json'], 'pipe'],
        [['plugins', 'list', '--json'], 'pipe'],
        [['plugins', 'install', 'npm:@openclaw/kimi-provider'], 'inherit'],
        [['models', 'auth', 'login', '--provider', 'kimi', '--method', 'api-key'], 'inherit'],
        [['plugins', 'install', 'npm:@openclaw/deepseek-provider'], 'inherit'],
        [['models', 'auth', 'login', '--provider', 'deepseek', '--method', 'api-key'], 'inherit'],
      ]
    );
  }

  {
    const { calls, exec } = createModelExec({ installed: ['kimi'] });
    const asked = scriptedConfirm(['', '2']);
    await stepRunOnboard({ exec, io, confirm: asked.confirm });
    assert.equal(calls.some((call) => call.args[1] === 'install'), false);
    assert.deepEqual(
      calls.filter((call) => call.args[0] === 'models' && call.args[2] === 'login').map((call) => call.args),
      [['models', 'auth', 'login', '--provider', 'kimi', '--method', 'api-key']]
    );
  }

  {
    const { calls, exec } = createModelExec({
      failInstall: new Set(['npm:@openclaw/kimi-provider']),
      failLogin: new Set(['deepseek']),
    });
    const asked = scriptedConfirm(['5', '2，3']);
    const res = await stepRunOnboard({ exec, io, confirm: asked.confirm });
    assert.equal(res.ok, true);
    assert.deepEqual(res.extra, []);
    assert.ok(logs.some((line) => line.includes('Kimi 会员') && line.includes('先跳过这家')));
    assert.ok(logs.some((line) => line.includes('DeepSeek') && line.includes('没有登录成功')));
    const kimiLogin = calls.find((call) => call.args.includes('--provider') && call.args.includes('kimi'));
    assert.equal(kimiLogin, undefined);
    assert.ok(calls.some((call) => call.args.includes('--provider') && call.args.includes('deepseek')));
  }
});

test('stepCheckVersion installs OpenClaw on yes, keeps the old error on no, and still fails if the new copy is too old', async () => {
  const { io } = createIo();

  {
    let versionCalls = 0;
    const { calls, exec } = createFakeExec((bin, args) => {
      if (bin === '/custom/npm' && args[0] === 'prefix') return ok('/usr/local\n');
      if (bin === '/custom/npm') {
        assert.deepEqual(args, ['install', '-g', 'openclaw@latest']);
        return ok();
      }
      versionCalls += 1;
      if (versionCalls === 1) return { status: 127, stdout: '', stderr: 'not found\n', error: null };
      return ok('openclaw 2026.11.12\n');
    });
    const asked = scriptedConfirm(['']);
    const res = await stepCheckVersion({
      exec,
      io,
      npmBin: '/custom/npm',
      bin: 'openclaw',
      confirm: asked.confirm,
      isWritable: () => true,
    });
    assert.equal(res.version, '2026.11.12');
    assert.equal(res.bin, 'openclaw');
    assert.equal(res.installed, true);
    assert.match(asked.prompts[0], /要现在安装（或升级）OpenClaw 吗/);
    assert.deepEqual(calls.find((call) => call.bin === '/custom/npm' && call.args[0] === 'install'), {
      bin: '/custom/npm',
      args: ['install', '-g', 'openclaw@latest'],
      stdio: 'inherit',
    });
  }

  {
    const { calls, exec } = createFakeExec(() => ({ status: 1, stdout: '', stderr: 'not found\n', error: null }));
    await assert.rejects(
      () =>
        stepCheckVersion({
          exec,
          io,
          confirm: async () => 'n',
        }),
      (err) => {
        assert.ok(err instanceof SetupStepError);
        assert.match(err.hint, /未检测到/);
        assert.match(err.hint, /npm install -g openclaw@latest/);
        return true;
      }
    );
    assert.equal(calls.length, 1);
  }

  {
    const { calls, exec } = createFakeExec((bin, args) => {
      if (args[0] === 'install') return ok();
      if (args[0] === 'prefix') return ok('/usr/local\n');
      return ok('openclaw 2026.11.6\n');
    });
    await assert.rejects(
      () =>
        stepCheckVersion({
          exec,
          io,
          confirm: async () => 'y',
          isWritable: () => true,
        }),
      (err) => {
        assert.ok(err instanceof SetupStepError);
        assert.match(err.hint, /2026\.11\.6/);
        assert.match(err.hint, /2026\.11\.10/);
        assert.match(err.hint, /npm install -g openclaw@latest/);
        return true;
      }
    );
    assert.ok(calls.some((call) => call.args[0] === 'install' && call.stdio === 'inherit'));
    assert.equal(calls.filter((call) => call.args[0] === '--version').length, 2);
  }
});

test('stepCheckVersion installs into ~/.vivic/node when the global npm prefix is not writable, and reports a failed install', async () => {
  const { io } = createIo();

  {
    const profileDirs = [];
    let installed = false;
    const { calls, exec } = createFakeExec((bin, args) => {
      if (args[0] === 'prefix') return ok('/usr/local\n');
      if (args[0] === 'install') {
        installed = true;
        return ok();
      }
      if (!installed) return { status: 127, stdout: '', stderr: 'not found\n', error: null };
      return ok('openclaw 2026.11.12\n');
    });
    const res = await stepCheckVersion({
      exec,
      io,
      homeDir: '/h',
      confirm: async () => '',
      isWritable: (dir) => dir !== '/usr/local',
      addToProfilePath: (dir) => profileDirs.push(dir),
    });
    assert.equal(res.bin, '/h/.vivic/node/bin/openclaw');
    assert.deepEqual(
      calls.find((call) => call.args[0] === 'install').args,
      ['install', '-g', 'openclaw@latest', '--prefix', '/h/.vivic/node']
    );
    assert.equal(calls.at(-1).bin, '/h/.vivic/node/bin/openclaw');
    assert.deepEqual(profileDirs, ['/h/.vivic/node/bin']);
  }

  {
    const { exec } = createFakeExec((bin, args) => {
      if (args[0] === 'prefix') return ok('/usr/local\n');
      if (args[0] === 'install') return { status: 243, stdout: '', stderr: 'EACCES\n', error: null };
      return { status: 127, stdout: '', stderr: 'not found\n', error: null };
    });
    await assert.rejects(
      () => stepCheckVersion({ exec, io, confirm: async () => '', isWritable: () => true }),
      (err) => {
        assert.ok(err instanceof SetupStepError);
        assert.match(err.hint, /自动安装 OpenClaw 没有成功/);
        assert.match(err.rawOutput, /EACCES/);
        return true;
      }
    );
  }
});

test('runSetup rejects Node.js below 24.16.0 before any install step', async () => {
  const { errors, io } = createIo();
  const { calls, exec } = createFakeExec(() => {
    throw new Error('must not run any command when Node.js is too old');
  });
  await assert.rejects(
    () => runSetup({ exec, io, nodeVersion: '24.15.9', dryRun: true, isTTY: false }),
    (err) => {
      assert.ok(err instanceof SetupStepError);
      assert.match(err.hint, /24\.15\.9/);
      assert.match(err.hint, /https:\/\/nodejs\.org/);
      assert.match(err.hint, /Node\.js 24/);
      assert.match(err.hint, /vivic\.example\.com\/install \| bash/);
      return true;
    }
  );
  assert.equal(calls.length, 0);
  assert.match(errors.join('\n'), /nodejs\.org/);
});

test('withoutLocalBins drops node_modules/.bin entries so the wizard drives the installed OpenClaw', () => {
  const env = {
    HOME: '/h',
    PATH: '/repo/node_modules/.bin:/repo/plugins/x/node_modules/.bin/:/h/.vivic/node/bin::/usr/bin',
  };
  const out = withoutLocalBins(env);
  assert.equal(out.PATH, '/h/.vivic/node/bin:/usr/bin');
  assert.equal(out.HOME, '/h');
  assert.equal(env.PATH.includes('node_modules'), true);
});

test('detectMacSystemProxy parses scutil --proxy output and ExceptionsList safely', () => {
  const both = `<dictionary> {
  ExceptionsList : <array> {
    0 : 127.0.0.1
    1 : registry.npmjs.org
    2 : <local>
  }
  HTTPEnable : 1
  HTTPPort : 7897
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 7898
  HTTPSProxy : 127.0.0.1
}`;
  assert.deepEqual(detectMacSystemProxy(() => both), {
    proxyUrl: 'http://127.0.0.1:7898',
    exceptions: ['127.0.0.1', 'registry.npmjs.org'],
  });

  const httpOnly = '<dictionary> {\n  HTTPEnable : 1\n  HTTPPort : 7897\n  HTTPProxy : 127.0.0.1\n  HTTPSEnable : 0\n}';
  assert.deepEqual(detectMacSystemProxy(() => httpOnly), { proxyUrl: 'http://127.0.0.1:7897', exceptions: [] });

  const ipv6 = '<dictionary> {\n  HTTPSEnable : 1\n  HTTPSPort : 7897\n  HTTPSProxy : ::1\n}';
  assert.deepEqual(detectMacSystemProxy(() => ipv6), { proxyUrl: 'http://[::1]:7897', exceptions: [] });

  const none = '<dictionary> {\n  HTTPEnable : 0\n  HTTPSEnable : 0\n}';
  assert.deepEqual(detectMacSystemProxy(() => none), { proxyUrl: null, exceptions: [] });
});

test('buildNpmPluginInstallEnv preserves bypass rules and pre-install npm proxies', () => {
  assert.deepEqual(
    buildNpmPluginInstallEnv({ NO_PROXY: 'localhost', HTTP_PROXY: 'http://127.0.0.1:7897' }, [
      'localhost',
      'registry.npmjs.org',
    ]),
    {
      npm_config_noproxy: 'localhost,registry.npmjs.org',
      npm_config_proxy: 'http://127.0.0.1:7897',
    }
  );
  assert.equal(buildNpmPluginInstallEnv({}, []), undefined);
  assert.equal(buildNpmPluginInstallEnv({ npm_config_noproxy: 'custom.local' }, ['registry.npmjs.org']), undefined);
});

test('configureSystemProxy manages wizard-written proxy.proxyUrl across install, port change, disable, and user override', async () => {
  // 1. First install: writes proxy.proxyUrl and records receipt (even when terminal has https_proxy)
  let savedReceipt = null;
  {
    const { logs, io } = createIo();
    const env = { https_proxy: 'http://127.0.0.1:7897' };
    const { calls, exec } = createFakeExec((_bin, args) => {
      const key = args.join(' ');
      if (key === 'config get proxy --json') return notFound('proxy');
      if (key === 'config set proxy.proxyUrl http://127.0.0.1:7897') return ok();
      throw new Error(`Unexpected: ${key}`);
    });
    const res = await configureSystemProxy({
      platform: 'darwin',
      env,
      exec,
      io,
      getSystemProxy: () => ({ proxyUrl: 'http://127.0.0.1:7897', exceptions: ['registry.npmjs.org'] }),
      readManagedProxy: async () => savedReceipt,
      writeManagedProxy: async (url) => { savedReceipt = url; },
      clearManagedProxy: async () => { savedReceipt = null; },
    });
    assert.equal(res.skipped, false);
    assert.equal(res.proxyUrl, 'http://127.0.0.1:7897');
    assert.deepEqual(res.exceptions, ['registry.npmjs.org']);
    assert.equal(savedReceipt, 'http://127.0.0.1:7897');
    assert.deepEqual(calls.map((c) => c.args.join(' ')), [
      'config get proxy --json',
      'config set proxy.proxyUrl http://127.0.0.1:7897',
    ]);
    assert.deepEqual(env, { https_proxy: 'http://127.0.0.1:7897' });
    assert.ok(logs.some((l) => l.includes('http://127.0.0.1:7897')));
  }

  // 2. Re-run after system proxy port changed (7897 -> 7890) with OpenClaw 2026.11.13 redacted config get output
  {
    const { io } = createIo();
    const { calls, exec } = createFakeExec((_bin, args) => {
      const key = args.join(' ');
      if (key === 'config get proxy --json') return ok('{"proxyUrl":"__OPENCLAW_REDACTED__"}');
      if (key === 'config set proxy.proxyUrl http://127.0.0.1:7890') return ok();
      throw new Error(`Unexpected: ${key}`);
    });
    const res = await configureSystemProxy({
      platform: 'darwin',
      env: {},
      exec,
      io,
      getSystemProxy: () => ({ proxyUrl: 'http://127.0.0.1:7890', exceptions: [] }),
      readManagedProxy: async () => savedReceipt,
      writeManagedProxy: async (url) => { savedReceipt = url; },
      clearManagedProxy: async () => { savedReceipt = null; },
      readRawProxyUrl: async () => 'http://127.0.0.1:7897',
    });
    assert.equal(res.skipped, false);
    assert.equal(res.updated, true);
    assert.equal(savedReceipt, 'http://127.0.0.1:7890');
    assert.deepEqual(calls.map((c) => c.args.join(' ')), [
      'config get proxy --json',
      'config set proxy.proxyUrl http://127.0.0.1:7890',
    ]);
  }

  // 3. Re-run after system proxy turned off (still redacted by OpenClaw): unsets wizard-written proxy.proxyUrl and clears receipt
  {
    const { io } = createIo();
    const { calls, exec } = createFakeExec((_bin, args) => {
      const key = args.join(' ');
      if (key === 'config get proxy --json') return ok('{"proxyUrl":"__OPENCLAW_REDACTED__"}');
      if (key === 'config unset proxy.proxyUrl') return ok();
      throw new Error(`Unexpected: ${key}`);
    });
    const res = await configureSystemProxy({
      platform: 'darwin',
      env: {},
      exec,
      io,
      getSystemProxy: () => ({ proxyUrl: null, exceptions: [] }),
      readManagedProxy: async () => savedReceipt,
      writeManagedProxy: async (url) => { savedReceipt = url; },
      clearManagedProxy: async () => { savedReceipt = null; },
      readRawProxyUrl: async () => 'http://127.0.0.1:7890',
    });
    assert.equal(res.skipped, false);
    assert.equal(res.cleared, true);
    assert.equal(savedReceipt, null);
    assert.deepEqual(calls.map((c) => c.args.join(' ')), [
      'config get proxy --json',
      'config unset proxy.proxyUrl',
    ]);
  }

  // 4. Preserves user-configured proxy.proxyUrl (both plain and redacted) and proxy.enabled=false
  for (const [existingJson, rawProxyUrl, expectCleared] of [
    ['{"proxyUrl":"http://10.0.0.2:8080"}', null, true],
    ['{"proxyUrl":"__OPENCLAW_REDACTED__"}', 'http://10.0.0.2:8080', true],
    ['{"proxyUrl":"__OPENCLAW_REDACTED__"}', null, false],
    ['{"enabled":false}', null, false],
  ]) {
    let receipt = 'http://127.0.0.1:7897';
    const { io } = createIo();
    const { calls, exec } = createFakeExec((_bin, args) => {
      if (args.join(' ') === 'config get proxy --json') return ok(existingJson);
      throw new Error(`Unexpected: ${args.join(' ')}`);
    });
    const res = await configureSystemProxy({
      platform: 'darwin',
      env: {},
      exec,
      io,
      getSystemProxy: () => ({ proxyUrl: 'http://127.0.0.1:7890', exceptions: [] }),
      readManagedProxy: async () => receipt,
      writeManagedProxy: async (url) => { receipt = url; },
      clearManagedProxy: async () => { receipt = null; },
      readRawProxyUrl: async () => rawProxyUrl,
    });
    assert.equal(res.skipped, true);
    assert.equal(calls.length, 1);
    assert.equal(receipt === null, expectCleared);
  }

  // 5. Skips when OPENCLAW_PROXY_URL is set, on non-darwin, or in --dry-run (without calling getSystemProxy)
  for (const opts of [
    { platform: 'darwin', env: { OPENCLAW_PROXY_URL: 'http://10.0.0.2:8080' } },
    { platform: 'linux', env: {} },
    { platform: 'darwin', env: {}, dryRun: true },
  ]) {
    const { io } = createIo();
    const { calls, exec } = createFakeExec(() => {
      throw new Error('exec must not be called');
    });
    await configureSystemProxy({
      ...opts,
      exec,
      io,
      getSystemProxy: () => {
        throw new Error('must not probe system proxy');
      },
      readManagedProxy: async () => {
        throw new Error('must not read managed proxy');
      },
    });
    assert.equal(calls.length, 0);
  }
});

test('parseRawProxyUrlFromConfigText handles standard JSON and JSON5 comments/trailing commas', async () => {
  assert.equal(await parseRawProxyUrlFromConfigText('{"proxy":{"proxyUrl":"http://127.0.0.1:7897"}}'), 'http://127.0.0.1:7897');
  assert.equal(
    await parseRawProxyUrlFromConfigText('{\n  // user comment\n  "proxy": { "proxyUrl": "http://127.0.0.1:7890", },\n}'),
    'http://127.0.0.1:7890'
  );
  assert.equal(await parseRawProxyUrlFromConfigText('{"proxy":{}}'), null);
  assert.equal(await parseRawProxyUrlFromConfigText('not json'), null);
});

// 一键安装的包不带依赖，向导先运行、第 1 步才装依赖：向导脚本顶部只能静态引入 Node 自带模块和本仓库文件，
// 第三方包（qrcode、json5 等）要在用到时用 await import() 加载
test('setup wizard scripts only statically import node builtins and local files', () => {
  const files = ['scripts/setup.mjs', 'scripts/pair.mjs', ...readdirSync(resolve(REPO_ROOT, 'scripts/lib')).filter((f) => f.endsWith('.mjs')).map((f) => `scripts/lib/${f}`)];
  for (const file of files) {
    const text = readFileSync(resolve(REPO_ROOT, file), 'utf8');
    for (const m of text.matchAll(/^\s*import\s[^;]*?from\s+['"]([^'"]+)['"]/gm)) {
      assert.ok(m[1].startsWith('node:') || m[1].startsWith('.'), `${file} 顶部静态引入了 ${m[1]}：改成用到时 await import('${m[1]}')`);
    }
  }
});

const trialEndpoint = 'https://example.com/duplex/v1/trial/install';
const officialVoiceUrl = 'wss://example.com/duplex/v1/realtime';
const selfVoiceUrl = 'wss://self.example/v1/realtime';
const testTrialKey = 'vt_' + 'a'.repeat(48);
const trialExpiry = Date.UTC(2026, 11, 16, 16); // 北京时间 17 日零点
const issuedTrial = { api_key: testTrialKey, quota_minutes: 15, expires_at: trialExpiry };

function voiceSetup(t, config = {}, env = {}) {
  const stateDir = tempState(t);
  const { exec, calls } = createConfigExec(config);
  const { logs, io } = createIo();
  const requests = [];
  const options = { exec(bin, args, opts) {
    if (args.join(' ') === 'gateway status --json') return ok(JSON.stringify({ service: { loaded: false }, port: { status: 'free' } }));
    return exec(bin, args, opts);
  }, io, stateDir, homeDir: stateDir, configPath: join(stateDir, 'openclaw.json'),
    env: { OPENCLAW_GATEWAY_TOKEN: 'existing', ...env }, preOnboardDefaults: new Set(), isTTY: true };
  const apply = (status, data, extra = {}) => stepApplyDefaults({ ...options,
    fetch: async (url, init) => {
      requests.push({ url, ...init });
      if (data instanceof Error) throw data;
      return Response.json(data, { status });
    }, ...extra });
  const patches = () => calls.filter(c => c.args[1] === 'patch' && JSON.parse(c.input).talk?.realtime?.providers?.vivic?.apiKey);
  return { options, config, requests, apply, patches, logs };
}

test('第五步领券，持久化设备编号，凭证仅经标准输入写入，再安装查询余额', async t => {
  const h = voiceSetup(t);
  await h.apply(200, issuedTrial);
  const [req] = h.requests;
  assert.equal(req.url, trialEndpoint);
  assert.equal(req.method, 'POST');
  assert.deepEqual(req.headers, { 'Content-Type': 'application/json' });
  assert.ok(req.signal instanceof AbortSignal);
  const file = join(h.options.stateDir, 'vivic-setup/voice-install-id');
  const id = readFileSync(file, 'utf8');
  assert.match(id, /^[0-9a-f]{32}$/);
  assert.deepEqual(JSON.parse(req.body), { install_id: id });
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(h.patches().map(c => c.args), [['config', 'patch', '--stdin', '--dry-run'], ['config', 'patch', '--stdin']]);
  assert.deepEqual(h.config.talk.realtime.providers.vivic, { apiKey: testTrialKey });
  assert.ok(h.patches().every(call => !Object.hasOwn(JSON.parse(call.input).talk.realtime.providers.vivic, 'url')));
  assert.ok(h.logs.includes('已开通免费语音试用（共 15 分钟，有效期至 2026-12-17），配对手机后就能直接语音通话。'));
  await h.apply(200, { status: 'active', active: true, remaining_seconds: 61, expires_at: trialExpiry });
  assert.equal(h.requests[1].method, 'GET');
  assert.equal(h.requests[1].url, trialEndpoint + '/status');
  assert.deepEqual(h.requests[1].headers, { Authorization: 'Bearer ' + testTrialKey });
  assert.match(h.logs.join('\n'), /剩约 2 分钟，有效期至 2026-12-17/);
  assert.equal(h.patches().length, 2);
  await h.apply(0, new Error('timeout'));
  assert.equal(h.config.talk.realtime.providers.vivic.apiKey, testTrialKey);
  delete h.config.talk.realtime.providers.vivic.apiKey;
  await h.apply(409, { error: { code: 'already_issued' } }, { yes: true, confirm: assert.fail });
  assert.equal(JSON.parse(h.requests.at(-1).body).install_id, id);
  assert.ok(!h.logs.join('\n').includes(testTrialKey));
});

test('已有语音设置、引用密钥、其他提供方及自建地址均不向官方申请', async t => {
  for (const [config, env, extra] of [
    [{}, { VIVIC_VOICE_KEY: 'existing' }], [{}, { VIVIC_VOICE_URL: 'wss://private.example/v1' }],
    [{ talk: { realtime: { provider: 'other' } } }], [{}, {}, { preOnboardDefaults: new Set(['talk.realtime']) }],
    [{ talk: { realtime: { providers: { vivic: { apiKey: 'existing' } } } } }],
    [{ plugins: { entries: { 'vivic-voice': { config: { apiKey: { source: 'env', provider: 'default', id: 'SECRET' } } } } } }],
    [{ talk: { realtime: { providers: { vivic: { url: 'wss://example.com.invalid' } } } } }],
    [{ plugins: { entries: { 'vivic-voice': { config: { url: 'wss://private.example' } } } } }],
    [{}, {}, { dryRun: true }],
  ]) {
    const h = voiceSetup(t, config, env);
    await h.apply(500, {}, extra);
    assert.equal(h.requests.length, 0);
    assert.equal(h.patches().length, 0);
  }
});

test('脱敏配置从分文件恢复，原文缺失或是正式密钥时保留配置', async t => {
  for (const value of [undefined, 'dl_fixture', testTrialKey]) {
    const h = voiceSetup(t, { plugins: { entries: { 'vivic-voice': { config: { apiKey: '__OPENCLAW_REDACTED__' } } } } });
    if (value) {
      writeFileSync(h.options.configPath, "{ plugins: { entries: { 'vivic-voice': { config: { $include:'voice.json5' } } } } }");
      writeFileSync(join(h.options.stateDir, 'voice.json5'), JSON.stringify({ apiKey: value }));
    }
    await h.apply(200, { active: true, remaining_seconds: 1, expires_at: trialExpiry });
    assert.equal(h.requests.length, value === testTrialKey ? 1 : 0);
    if (value === testTrialKey) assert.equal(h.requests[0].headers.Authorization, 'Bearer ' + testTrialKey);
    assert.equal(h.patches().length, 0);
  }
});

test('试用结束或设备已领过时可补填密钥或跳过，批量安装不提问', async t => {
  for (const [status, body, expected] of [
    [200, { status: 'expired', expires_at: trialExpiry }, '免费语音试用已过期（2026-12-17）'],
    [200, { status: 'expired' }, '免费语音试用已过期。想继续用语音'],
    [200, { status: 'exhausted' }, '免费语音试用已用完'],
    [200, { status: 'disabled' }, '之前的免费语音试用已失效'],
    [401, {}, '之前的免费语音试用已失效'],
    [409, { error: { code: 'already_issued' } }, '这台电脑之前领过免费语音试用'],
  ]) {
    for (const answer of ['  dl_new  ', '', null]) {
      const h = voiceSetup(t, status === 409 ? {} : { plugins: { entries: { 'vivic-voice': { config: { apiKey: testTrialKey } } } } });
      await h.apply(status, body, { yes: answer === null, confirm(prompt) {
        assert.equal(prompt, '请粘贴语音密钥并回车（直接回车跳过，不影响文字聊天）：');
        assert.notEqual(answer, null);
        return answer;
      } });
      assert.ok(h.logs.some(m => m.includes(expected)));
      assert.equal(h.config.talk.realtime.providers.vivic.apiKey, answer ? 'dl_new' : undefined);
      if (answer === '') assert.match(h.logs.join('\n'), /已跳过语音设置/);
      assert.ok(!h.logs.join('\n').includes('dl_new'));
    }
  }
});

test('网络和领券限流仅影响语音试用', async t => {
  for (const [status, body, expected] of [
    [0, new Error('timeout'), /暂时连不上语音服务/], [503, {}, /暂时连不上语音服务/],
    ...['busy', 'rate_limited'].map(code => [429, { error: { code } }, /过几分钟重跑安装命令即可补领/]),
    ...['ip_quota_exhausted', 'site_quota_exhausted'].map(code => [429, { error: { code } }, /明天重跑安装命令可再领/]),
  ]) {
    const h = voiceSetup(t);
    assert.equal((await h.apply(status, body)).ok, true);
    assert.match(h.logs.join('\n'), expected);
    assert.equal(h.patches().length, 0);
  }
});

test('单独填密钥按网关运行方式生效，保留其他提供方', async t => {
  for (const [status, suffix, restart, needsChoice] of [
    [{ service: { loaded: true, command: {}, runtime: { status: 'running' } } }, '已保存并生效', true, true],
    [{ service: { loaded: false }, rpc: { ok: true } }, '重启正在运行的 OpenClaw 网关后生效', false, true],
    [{ service: { loaded: true, command: {}, runtime: { status: 'stopped' } } }, '启动网关后即可直接语音通话', false, false],
  ]) {
    const h = voiceSetup(t, restart ? {} : { talk: { realtime: { provider: 'other' } } });
    const commands = [];
    let prompts = 0;
    await runVoiceKey({ ...h.options, readSecret: () => 'dl_new', confirm(prompt) {
      prompts++;
      assert.match(prompt, /Vivic 官方语音服务/);
      return '1';
    }, exec(bin, args, opts) {
      if (args[0] !== 'gateway') return h.options.exec(bin, args, opts);
      commands.push(args.join(' '));
      return ok(JSON.stringify(status));
    } });
    assert.deepEqual(commands, ['gateway status --no-probe --json', 'gateway status --json', ...(restart ? ['gateway restart'] : [])]);
    assert.equal(prompts, Number(needsChoice)); // 缺少运行进程的 PID 时必须确认目标。
    const providers = { vivic: { apiKey: 'dl_new', ...(needsChoice && { url: officialVoiceUrl }) } };
    assert.deepEqual(h.config.talk.realtime, restart ? { ...expectedTalk, providers } : { provider: 'other', providers });
    assert.equal(h.patches().length, 2);
    assert.match(h.logs.join('\n'), new RegExp(suffix));
  }
});

test('单独填密钥的预览、取消和失败不泄露输入', async t => {
  const h = voiceSetup(t);
  assert.deepEqual(await runVoiceKey({ ...h.options, dryRun: true, exec: assert.fail }), { ok: true, dryRun: true });
  assert.deepEqual(await runVoiceKey({ ...h.options, confirm: () => '', exec: assert.fail }), { ok: true, cancelled: true });
  await assert.rejects(runVoiceKey({ ...h.options, isTTY: false }), e => e instanceof SetupStepError && e.format().includes('npm run voice-key'));
  for (const key of ['private value', 'private\nvalue', 'private']) {
    await assert.rejects(runVoiceKey({ ...h.options, confirm: () => key, exec(bin, args, opts) {
      return args[1] === 'patch' ? { status: 1, stderr: key } : h.options.exec(bin, args, opts);
    } }), e => e instanceof SetupStepError && !e.format().includes('private') && /空格或换行|已隐藏/.test(e.format()));
  }
});

test('语音密钥输入只输出提示和换行，回车、中断、文件结束和输入错误均恢复终端', async () => {
  for (const originallyRaw of [false, true]) {
    for (const end of ['enter', 'interrupt', 'eof', 'error']) {
      const input = new PassThrough();
      input.isTTY = true;
      input.isRaw = originallyRaw;
      input.setRawMode = raw => { input.isRaw = raw; return input; };
      input.pause();
      const output = new PassThrough();
      const read = createSecretReader(input, output)('密钥？');
      assert.equal(input.isRaw, true);
      if (end === 'enter') input.write('private-test-key\r');
      if (end === 'interrupt') input.write('private-test-key\x03');
      if (end === 'eof') input.end();
      if (end === 'error') input.destroy(new Error('test input error'));
      if (end === 'error') await assert.rejects(read, /test input error/);
      else assert.equal(await read, end === 'enter' ? 'private-test-key' : '');
      assert.equal(String(output.read()), '密钥？\n');
      assert.equal(input.isRaw, originallyRaw);
      assert.ok(input.isPaused());
      input.destroy();
      output.destroy();
    }
  }
});

test('两处手填密钥均调用专用读取器，修剪首尾空白并保留地址', async t => {
  const h = voiceSetup(t);
  await h.apply(409, { error: { code: 'already_issued' } }, { confirm: assert.fail, readSecret: () => '  dl_new  ' });
  assert.deepEqual(h.config.talk.realtime.providers.vivic, { apiKey: 'dl_new' });
  h.config.talk.realtime.providers.vivic.url = 'wss://private.example/voice';
  await runVoiceKey({ ...h.options, confirm: assert.fail, readSecret: () => '\t dl_replaced  ' });
  assert.deepEqual(h.config.talk.realtime.providers.vivic, { apiKey: 'dl_replaced', url: 'wss://private.example/voice' });
  assert.ok(h.patches().every(c => !Object.hasOwn(JSON.parse(c.input).talk.realtime.providers.vivic, 'url')));
});

async function dialConfiguredVoice(config, attempts) {
  const { vivicProvider } = await import('../plugins/voice/src/provider.js');
  const providerConfig = vivicProvider.resolveConfig({ cfg: config, rawConfig: config.talk.realtime.providers.vivic });
  const bridge = vivicProvider.createBridge({ cfg: config, providerConfig });
  bridge.Socket = class extends EventEmitter {
    constructor(url, options) {
      super();
      attempts.push([url.origin + url.pathname, options.headers.Authorization]);
    }
    send() {}
    terminate() {}
  };
  try {
    const connected = bridge.connect();
    for (const action of ['session_attached', 'session.updated']) {
      bridge.socket?.emit('message', Buffer.from(JSON.stringify({ action })), false);
    }
    await connected;
  } finally { bridge.close(); }
}

test('手机拨号遇到地址冲突，换钥取消后仍拦截，选定自建服务后只向该地址发送密钥', async t => {
  const env = { VIVIC_VOICE_KEY: 'dl_self', VIVIC_VOICE_URL: selfVoiceUrl };
  for (const [name, value] of Object.entries(env)) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
  }
  const h = voiceSetup(t, { talk: { realtime: { providers: { vivic: { apiKey: testTrialKey, url: officialVoiceUrl } } } } });
  const original = structuredClone(h.config);
  const attempts = [];
  const dial = () => dialConfiguredVoice(h.config, attempts);
  const conflict = { message: '语音密钥与语音服务地址配置不一致，请运行 npm run voice-key 或统一语音地址设置。' };
  await assert.rejects(dial(), conflict);
  assert.deepEqual(attempts, []);
  async function replaceKey(answer) {
    let prompts = 0;
    const result = await runVoiceKey({ ...h.options, platform: 'linux', readSecret: () => env.VIVIC_VOICE_KEY, confirm(menu) {
      prompts++;
      assert.ok(menu.includes('1. ' + officialVoiceUrl + '（Vivic 官方语音服务）'));
      assert.ok(menu.includes('2. ' + selfVoiceUrl));
      assert.ok(!menu.includes(env.VIVIC_VOICE_KEY));
      return answer;
    }, exec(bin, args, opts) {
      if (bin === 'systemctl') return ok(Object.entries(env).map(([name, value]) => name + '=' + value).join('\n'));
      return h.options.exec(bin, args, opts);
    } });
    assert.equal(prompts, 1);
    return result;
  }
  assert.deepEqual(await replaceKey(''), { ok: true, cancelled: true });
  assert.deepEqual(h.config, original);
  assert.deepEqual(h.patches(), []);
  assert.ok(h.logs.includes('已取消，原来的设置没动。'));
  await assert.rejects(dial(), conflict);
  assert.deepEqual(attempts, []);

  assert.deepEqual(await replaceKey('2'), { ok: true });
  const expected = { apiKey: 'dl_self', url: selfVoiceUrl };
  assert.deepEqual(h.patches().map(c => c.args), [['config', 'patch', '--stdin', '--dry-run'], ['config', 'patch', '--stdin']]);
  for (const patch of h.patches()) assert.deepEqual(JSON.parse(patch.input).talk.realtime.providers.vivic, expected);
  assert.deepEqual(h.config.talk.realtime.providers.vivic, expected);
  await dial();
  assert.deepEqual(attempts, [[selfVoiceUrl, 'Bearer dl_self']]);
});

test('第五步发现阻止拨号的冲突后直接修复，取消保留旧试用，确认后将密钥和地址一起保存', async t => {
  for (const answer of ['', '2']) {
    const old = { apiKey: testTrialKey, url: officialVoiceUrl };
    const h = voiceSetup(t, { talk: { realtime: { providers: { vivic: { ...old } } } } },
      { VIVIC_VOICE_KEY: 'dl_self', VIVIC_VOICE_URL: selfVoiceUrl });
    let prompts = 0;
    await h.apply(200, { status: 'active', active: true, remaining_seconds: 900, expires_at: trialExpiry }, { readSecret: () => 'dl_self', confirm(menu) {
      assert.ok(menu.includes('2. ' + selfVoiceUrl));
      prompts++;
      return answer;
    } });
    assert.equal(prompts, 1);
    assert.deepEqual(h.requests, []);
    assert.ok(h.logs.some(line => line.includes('语音密钥与语音服务地址配置不一致')));
    assert.ok(!h.logs.some(line => line.includes('免费语音试用还能用')));
    const expected = answer ? { apiKey: 'dl_self', url: selfVoiceUrl } : old;
    assert.deepEqual(h.config.talk.realtime.providers.vivic, expected);
    assert.equal(h.patches().length, answer ? 2 : 0);
    for (const patch of h.patches()) assert.deepEqual(JSON.parse(patch.input).talk.realtime.providers.vivic, expected);
    assert.ok(h.logs.some(line => line.includes(answer ? '已保存语音密钥' : '已跳过语音设置')));
  }
});

test('第五步在批量安装或缺少交互终端时指出冲突和修复命令，保留配置且不查询余额', async t => {
  for (const mode of [{ yes: true }, { isStdinTTY: false }, { isStdoutTTY: false }]) {
    const old = { apiKey: testTrialKey, url: officialVoiceUrl };
    const h = voiceSetup(t, { talk: { realtime: { providers: { vivic: { ...old } } } } },
      { VIVIC_VOICE_KEY: 'dl_self', VIVIC_VOICE_URL: selfVoiceUrl });
    await h.apply(200, { active: true, remaining_seconds: 900, expires_at: trialExpiry },
      { ...mode, readSecret: assert.fail, confirm: assert.fail });
    assert.deepEqual(h.requests, []);
    assert.deepEqual(h.patches(), []);
    assert.deepEqual(h.config.talk.realtime.providers.vivic, old);
    assert.ok(h.logs.some(line => line.includes('配置不一致') && line.includes('cd ~/Vivic && npm run voice-key')));
    assert.ok(!h.logs.some(line => line.includes('免费语音试用还能用')));
  }
});

for (const source of ['网关环境变量', 'Talk']) {
  test(`从试用改填官方密钥时，唯一自建地址来自${source}也必须选址，选择官方后只向官方握手`, async t => {
    const env = source === '网关环境变量' ? { VIVIC_VOICE_URL: selfVoiceUrl } : {};
    const original = source === 'Talk' ? { apiKey: testTrialKey, url: selfVoiceUrl } : { apiKey: testTrialKey };
    const h = voiceSetup(t, { talk: { realtime: { providers: { vivic: { ...original } } } } }, env);
    for (const answer of ['', '2']) {
      let prompts = 0;
      const result = await runVoiceKey({ ...h.options, readSecret: () => 'dl_official', confirm(menu) {
        prompts++;
        assert.ok(menu.includes('1. ' + selfVoiceUrl));
        assert.ok(menu.includes('2. ' + officialVoiceUrl + '（Vivic 官方语音服务）'));
        return answer;
      } });
      assert.equal(prompts, 1);
      if (!answer) {
        assert.deepEqual(result, { ok: true, cancelled: true });
        assert.deepEqual(h.patches(), []);
        assert.deepEqual(h.config.talk.realtime.providers.vivic, original);
      }
    }
    const chosen = { apiKey: 'dl_official', url: officialVoiceUrl };
    assert.equal(h.patches().length, 2);
    for (const patch of h.patches()) assert.deepEqual(JSON.parse(patch.input).talk.realtime.providers.vivic, chosen);
    assert.deepEqual(h.config.talk.realtime.providers.vivic, chosen);
    const previous = process.env.VIVIC_VOICE_URL;
    try {
      if (env.VIVIC_VOICE_URL) process.env.VIVIC_VOICE_URL = env.VIVIC_VOICE_URL;
      else delete process.env.VIVIC_VOICE_URL;
      const attempts = [];
      await dialConfiguredVoice(h.config, attempts);
      assert.deepEqual(attempts, [[officialVoiceUrl, 'Bearer dl_official']]);
    } finally {
      if (previous === undefined) delete process.env.VIVIC_VOICE_URL;
      else process.env.VIVIC_VOICE_URL = previous;
    }
  });
}

test('重填来自低优先级且缺省使用官方入口的同一把密钥时，也要解除与 Talk 自建地址的冲突', async t => {
  const h = voiceSetup(t, { talk: { realtime: { providers: { vivic: { apiKey: testTrialKey, url: selfVoiceUrl } } } } },
    { VIVIC_VOICE_KEY: 'dl_official' });
  await runVoiceKey({ ...h.options, readSecret: () => 'dl_official', confirm(menu) {
    assert.ok(menu.includes('1. ' + selfVoiceUrl));
    assert.ok(menu.includes('2. ' + officialVoiceUrl));
    return '2';
  } });
  assert.deepEqual(h.config.talk.realtime.providers.vivic, { apiKey: 'dl_official', url: officialVoiceUrl });
});

test('唯一自建地址仅在 Talk 可核实原有正式密钥和地址时免问', async t => {
  for (const [talk, env] of [
    [{ apiKey: 'dl_old' }, { VIVIC_VOICE_URL: selfVoiceUrl }],
    [{ url: selfVoiceUrl }, { VIVIC_VOICE_KEY: 'dl_old' }],
    [{ apiKey: '__OPENCLAW_REDACTED__', url: selfVoiceUrl }, {}],
    [{ apiKey: '  ' + testTrialKey + '  ', url: selfVoiceUrl }, {}],
  ]) {
    const h = voiceSetup(t, { talk: { realtime: { providers: { vivic: { ...talk } } } } }, env);
    const result = await runVoiceKey({ ...h.options, readSecret: () => 'dl_new', confirm(menu) {
      assert.ok(menu.includes(selfVoiceUrl) && menu.includes(officialVoiceUrl));
      return '';
    } });
    assert.deepEqual(result, { ok: true, cancelled: true });
    assert.deepEqual(h.patches(), []);
    assert.deepEqual(h.config.talk.realtime.providers.vivic, talk);
  }
});

test('手动填写试用凭证只允许确认官方入口，取消或无效输入均保留原配置', async t => {
  for (const answer of ['1', '', '2']) {
    const h = voiceSetup(t, { talk: { realtime: { providers: { vivic: { url: selfVoiceUrl } } } } });
    const run = () => runVoiceKey({ ...h.options, readSecret: () => testTrialKey, confirm(menu) {
      assert.ok(menu.includes(officialVoiceUrl));
      assert.ok(!menu.includes(selfVoiceUrl) && !menu.includes('手动输入'));
      return answer;
    } });
    if (answer === '2') await assert.rejects(run(), e => e instanceof SetupStepError && !e.format().includes(testTrialKey));
    else assert.deepEqual(await run(), answer ? { ok: true } : { ok: true, cancelled: true });
    assert.deepEqual(h.config.talk.realtime.providers.vivic, answer === '1' ? { apiKey: testTrialKey, url: officialVoiceUrl } : { url: selfVoiceUrl });
    assert.equal(h.patches().length, answer === '1' ? 2 : 0);
  }
  for (const key of [testTrialKey, 'dl_test']) {
    const h = voiceSetup(t, { env: { vars: { VIVIC_VOICE_URL: 'wss://EXAMPLE.COM:443/duplex/v1/realtime' } } },
      { VIVIC_VOICE_URL: officialVoiceUrl });
    await runVoiceKey({ ...h.options, readSecret: () => key, confirm: assert.fail });
    assert.deepEqual(h.config.talk.realtime.providers.vivic, { apiKey: key });
  }
});

test('后台已有优先生效的正式密钥时拒绝写入试用凭证，原配置不动', async t => {
  for (const [config, env] of [
    [{}, { VIVIC_VOICE_KEY: 'dl_env', VIVIC_VOICE_URL: selfVoiceUrl }],
    [{ env: { vars: { VIVIC_VOICE_KEY: 'dl_vars', VIVIC_VOICE_URL: selfVoiceUrl } } }, {}],
    [{ plugins: { entries: { 'vivic-voice': { config: { apiKey: 'dl_plugin', url: selfVoiceUrl } } } } }, {}],
    [{ talk: { realtime: { providers: { vivic: { apiKey: 'dl_talk' } } } } }, { VIVIC_VOICE_KEY: 'dl_env' }],
  ]) {
    const h = voiceSetup(t, structuredClone(config), env);
    const before = structuredClone(h.config);
    const result = await runVoiceKey({ ...h.options, readSecret: () => testTrialKey, confirm: assert.fail });
    assert.deepEqual(result, { ok: true, cancelled: true });
    assert.deepEqual(h.patches(), []);
    assert.deepEqual(h.config, before);
    assert.ok(h.logs.some(line => line.includes('正式语音密钥') && !line.includes(testTrialKey)));
  }
  // A talk-layer paid key is replaced by the save itself, so it does not block a trial key.
  const h = voiceSetup(t, { talk: { realtime: { providers: { vivic: { apiKey: 'dl_talk', url: selfVoiceUrl } } } } });
  await runVoiceKey({ ...h.options, readSecret: () => testTrialKey, confirm: () => '1' });
  assert.deepEqual(h.config.talk.realtime.providers.vivic, { apiKey: testTrialKey, url: officialVoiceUrl });
});

test('配置来源无法核实时保留已知候选，正式密钥须选址，试用凭证须确认官方入口', async t => {
  for (const reason of ['config', 'invalid', 'object', 'file', 'declared', 'stopped', 'process', 'manager']) {
    for (const key of [testTrialKey, 'dl_unknown']) {
      const h = voiceSetup(t, {}, { VIVIC_VOICE_URL: officialVoiceUrl });
      let gateway = { service: { loaded: false }, port: { status: 'free' } };
      if (reason === 'invalid' || reason === 'object') h.config.env = { vars: { VIVIC_VOICE_URL:
        reason === 'invalid' ? 'ws://example.test/path' : { source: 'env', id: 'URL' } } };
      if (reason === 'config') writeFileSync(h.options.configPath, '{ $include: "missing" }');
      if (reason === 'file') {
        mkdirSync(join(h.options.stateDir, '.env'));
        const dir = join(h.options.homeDir, '.config/openclaw');
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'gateway.env'), 'VIVIC_VOICE_URL=' + selfVoiceUrl);
      }
      if (reason === 'declared') gateway = { service: { command: { environmentValueSources: { VIVIC_VOICE_URL: 'file' } } } };
      if (reason === 'stopped') gateway = { service: { installed: true, runtime: { status: 'stopped' } } };
      if (reason === 'process') gateway = { service: { command: {}, runtime: { status: 'running', pid: 2147483647 } } };
      if (reason === 'manager') gateway = { service: { command: {}, loaded: true, runtime: { status: 'stopped' } } };
      let prompts = 0;
      assert.deepEqual(await runVoiceKey({ ...h.options, platform: 'linux', readSecret: () => key, confirm(menu) {
        prompts++;
        assert.ok(menu.includes(officialVoiceUrl));
        assert.equal(menu.includes('手动输入其他语音服务地址'), key === 'dl_unknown');
        if (reason === 'file' && key === 'dl_unknown') assert.ok(menu.includes(selfVoiceUrl));
        return '';
      }, exec(bin, args, opts) {
        if (args[0] === 'gateway') return ok(JSON.stringify(gateway));
        if (bin === 'systemctl' && reason === 'manager') return { status: 1 };
        return h.options.exec(bin, args, opts);
      } }), { ok: true, cancelled: true }, reason);
      assert.equal(prompts, 1);
      assert.deepEqual(h.patches(), []);
    }
  }
});

test('冲突时手输地址接受加密服务或本机地址，错误编号、非法地址及回车都不写配置', async t => {
  const key = 'dl_manual';
  for (const [selection, address, expected] of [
    ['4', 'wss://THIRD.example:443/path', 'wss://third.example/path'],
    ['4', 'ws://[::1]:1888/voice', 'ws://[::1]:1888/voice'], ['4', '', null],
    ['4', 'ws://public.example/' + key], ['4', 'wss://self.example/#fragment'], [key], ['0'], ['01'],
  ]) {
    const h = voiceSetup(t, { env: { vars: { VIVIC_VOICE_URL: selfVoiceUrl } } }, { VIVIC_VOICE_URL: 'wss://another.example/voice' });
    const prompts = [];
    const run = runVoiceKey({ ...h.options, readSecret: () => key, confirm(prompt) {
      prompts.push(prompt);
      if (prompts.length === 1) {
        assert.ok(prompt.includes('3. ' + officialVoiceUrl + '（Vivic 官方语音服务）'));
        assert.ok(prompt.includes('4. 手动输入其他语音服务地址'));
        return selection;
      }
      assert.equal(prompt, '请输入语音服务地址（wss:// 开头，直接回车取消）：');
      return address;
    } });
    if (expected === undefined) await assert.rejects(run, e => e instanceof SetupStepError && !e.format().includes(key));
    else if (expected === null) assert.deepEqual(await run, { ok: true, cancelled: true });
    else {
      assert.deepEqual(await run, { ok: true });
      assert.deepEqual(h.config.talk.realtime.providers.vivic, { apiKey: key, url: expected });
    }
    assert.equal(prompts.length, selection === '4' ? 2 : 1);
    assert.equal(h.patches().length, expected ? 2 : 0);
  }
});

test('补填前重新读取分文件中的真实地址与网关环境，捕获查余额后才出现的冲突', async t => {
  const h = voiceSetup(t, { talk: { realtime: { providers: { vivic: { apiKey: testTrialKey, url: '__OPENCLAW_REDACTED__' } } } } });
  writeFileSync(h.options.configPath, '{ talk: { realtime: { providers: { vivic: { $include: "voice.json" } } } } }');
  writeFileSync(join(h.options.stateDir, 'voice.json'), JSON.stringify({ apiKey: testTrialKey, url: officialVoiceUrl }));
  await h.apply(200, { status: 'expired', expires_at: trialExpiry }, {
    readSecret() {
      writeFileSync(join(h.options.stateDir, '.env'), 'VIVIC_VOICE_URL=' + selfVoiceUrl);
      return 'dl_self';
    },
    confirm(menu) {
      assert.ok(!menu.includes('__OPENCLAW_REDACTED__'));
      assert.ok(menu.includes('1. ' + officialVoiceUrl) && menu.includes('2. ' + selfVoiceUrl));
      return '2';
    },
  });
  assert.deepEqual(h.config.talk.realtime.providers.vivic, { apiKey: 'dl_self', url: selfVoiceUrl });
});

test('换钥预检、写入及重启报错均隐藏输入的密钥，包括子进程回显的 JSON', async t => {
  const key = 'dl_fixture' + String.fromCharCode(92) + '"suffix';
  for (const failure of ['dry-run', 'write', 'restart']) {
    const h = voiceSetup(t);
    await assert.rejects(runVoiceKey({ ...h.options, readSecret: () => key, confirm: assert.fail, exec(bin, args, opts) {
      const command = args.join(' ');
      if (command === 'gateway status --json') return ok(JSON.stringify({ service: { loaded: true, runtime: { status: 'running' } } }));
      if ((failure === 'dry-run' && command === 'config patch --stdin --dry-run') ||
          (failure === 'write' && command === 'config patch --stdin')) {
        return { status: 1, stderr: opts.input + '\n' + key };
      }
      if (failure === 'restart' && command === 'gateway restart') throw new Error('failed ' + key);
      return h.options.exec(bin, args, opts);
    } }), error => error instanceof SetupStepError && error.format().includes('已隐藏') && !error.format().includes('dl_fixture'));
    assert.ok(!h.logs.join('\n').includes('dl_fixture'));
    if (failure !== 'restart') assert.deepEqual(h.config, {});
  }
});

test('向导检查配置、状态目录环境文件、后台环境和无法读取的来源', async t => {
  for (const env of [{ vars: { VIVIC_VOICE_URL: 'wss://private.example' } }, { VIVIC_VOICE_KEY: 'dl_private' },
    { vars: { VIVIC_VOICE_KEY: { source: 'env', id: 'PRIVATE' } } },
    { vars: { VIVIC_VOICE_URL: 'wss://private.example' }, VIVIC_VOICE_URL: 'wss://example.com/duplex/v1/realtime' }]) {
    const h = voiceSetup(t, { env });
    await h.apply(200, issuedTrial);
    assert.equal(h.requests.length, 0);
  }
  for (const name of ['VIVIC_VOICE_URL', 'VIVIC_VOICE_KEY']) {
    for (const source of ['file', 'service', 'hidden']) {
      const h = voiceSetup(t);
      const value = name === 'VIVIC_VOICE_URL' ? 'wss://my.voice.example' : 'dl_private';
      if (source === 'file') writeFileSync(join(h.options.stateDir, '.env'), 'export ' + name + '="' + value + '"\n');
      const command = source === 'service' ? { environment: { [name]: value } }
        : source === 'hidden' ? { environmentValueSources: { [name]: 'file' } } : {};
      await h.apply(200, issuedTrial, { exec(bin, args, opts) {
        if (args[0] === 'gateway') return ok(JSON.stringify({ service: { command } }));
        return h.options.exec(bin, args, opts);
      } });
      assert.equal(h.requests.length, 0, source + name);
    }
  }
  const h = voiceSetup(t);
  writeFileSync(h.options.configPath, '{ $include: "missing-file.json5" }');
  await h.apply(200, issuedTrial);
  assert.equal(h.requests.length, 0);
  const ref = { source: 'env', provider: 'default', id: 'VOICE_URL' };
  for (const config of [{ talk: { realtime: { providers: { vivic: { url: ref } } } } },
    { plugins: { entries: { 'vivic-voice': { config: { url: ref } } } } }]) {
    const h = voiceSetup(t, config);
    await h.apply(200, issuedTrial);
    assert.equal(h.requests.length, 0);
  }
  const existing = voiceSetup(t, { env: { vars: { VIVIC_VOICE_KEY: '__OPENCLAW_REDACTED__' } } });
  writeFileSync(existing.options.configPath, JSON.stringify({ env: { vars: { VIVIC_VOICE_KEY: testTrialKey } } }));
  await existing.apply(200, { active: true, remaining_seconds: 15, expires_at: trialExpiry });
  assert.equal(existing.requests[0].url, trialEndpoint + '/status');
  assert.equal(existing.requests[0].headers.Authorization, 'Bearer ' + testTrialKey);
});

test('Linux 网关未运行时仍保护默认及 XDG 目录下的 gateway.env', async t => {
  for (const customXdg of [false, true]) {
    for (const entry of ['VIVIC_VOICE_KEY="dl_fixture"', 'VIVIC_VOICE_URL=wss://my.voice.example', null]) {
      const h = voiceSetup(t);
      const dir = join(h.options.homeDir, customXdg ? 'xdg' : '.config', 'openclaw');
      mkdirSync(dir, { recursive: true });
      if (customXdg) h.options.env.XDG_CONFIG_HOME = join(h.options.homeDir, 'xdg');
      const file = join(dir, 'gateway.env');
      if (entry) writeFileSync(file, entry + '\n');
      else mkdirSync(file); // Exists but cannot be read as an environment file.
      await h.apply(200, issuedTrial, { platform: 'linux' });
      assert.equal(h.requests.length, 0);
      assert.equal(h.patches().length, 0);
      if (entry) assert.equal(readFileSync(file, 'utf8'), entry + '\n');
    }
  }
});

test('服务专用的状态目录、配置目录和无法核对的 systemd 环境文件均受保护', async t => {
  for (const source of ['OPENCLAW_STATE_DIR', 'OPENCLAW_CONFIG_PATH', 'unreadable']) {
    const h = voiceSetup(t);
    const state = join(h.options.homeDir, 'service');
    mkdirSync(state);
    const cmd = source === 'unreadable' ? { stateIdentityUnverified: true }
      : { environment: { [source]: source === 'OPENCLAW_CONFIG_PATH' ? join(state, 'openclaw.json') : state } };
    if (source !== 'unreadable') writeFileSync(join(state, '.env'), 'VIVIC_VOICE_KEY=dl_service');
    await h.apply(200, issuedTrial, { platform: 'linux', exec(bin, args, opts) {
      if (args[0] === 'gateway') return ok(JSON.stringify({ service: { command: cmd, runtime: { status: 'stopped' } } }));
      return h.options.exec(bin, args, opts);
    } });
    assert.equal(h.requests.length, 0);
    assert.equal(h.patches().length, 0);
  }
});

test('向导保留同域其他端口、路径、查询或片段；标准 443 入口可领取', async t => {
  const endpoint = 'wss://example.com/duplex/v1/realtime';
  for (const url of ['wss://example.com:8443/duplex/v1/realtime', 'wss://example.com/custom/realtime',
    endpoint + '/extra', endpoint + '?route=custom', endpoint + '#', 'ws://localhost/v1/realtime']) {
    const h = voiceSetup(t, { talk: { realtime: { providers: { vivic: { url } } } } });
    await h.apply(200, issuedTrial);
    assert.equal(h.requests.length, 0, url);
    assert.equal(h.patches().length, 0, url);
    assert.deepEqual(h.config.talk.realtime.providers.vivic, { url });
    const env = voiceSetup(t, {}, { VIVIC_VOICE_URL: url });
    await env.apply(200, issuedTrial);
    assert.equal(env.requests.length, 0, url);
  }
  const official = voiceSetup(t, {}, { VIVIC_VOICE_URL: 'wss://EXAMPLE.COM:443/duplex/v1/realtime' });
  await official.apply(200, issuedTrial);
  assert.equal(official.patches().length, 2);
});

test('launchd 未运行时检查 plist 内联环境和包装脚本实际指定的文件', async t => {
  for (const source of ['inline', 'wrapper', 'unreadable', 'empty']) {
    const h = voiceSetup(t);
    const file = join(h.options.homeDir, 'service.env');
    const definition = {
      ProgramArguments: ['/bin/sh', '/test/service-env-wrapper.sh', file, '/test/openclaw', 'gateway'],
      EnvironmentVariables: source === 'inline' ? { VIVIC_VOICE_URL: 'wss://private.example/voice' } : {},
    };
    if (source !== 'unreadable') writeFileSync(file, source === 'wrapper' ? "export VIVIC_VOICE_KEY='dl_service'" : '');
    const plist = join(h.options.homeDir, 'test.plist');
    writeFileSync(plist, JSON.stringify(definition));
    await h.apply(200, issuedTrial, { platform: 'darwin', exec(bin, args, opts) {
      if (bin === '/usr/bin/plutil') {
        assert.deepEqual(args, ['-convert', 'json', '-o', '-', '--', plist]);
        if (process.platform === 'darwin') return spawnSync(bin, args, { encoding: 'utf8' });
        return ok(JSON.stringify(definition));
      }
      if (args[0] === 'gateway') return ok(JSON.stringify({ service: { command: { sourcePath: plist }, loaded: false } }));
      return h.options.exec(bin, args, opts);
    } });
    assert.equal(h.requests.length, source === 'empty' ? 1 : 0, source);
    assert.equal(h.patches().length, source === 'empty' ? 2 : 0, source);
  }
});

test('网关停止时从服务管理器识别语音密钥与地址，保护现有设置', async t => {
  const official = 'wss://example.com/duplex/v1/realtime';
  for (const [platform, name, displayed, claim, decoded] of [
    ['linux', 'VIVIC_VOICE_KEY', 'dl_manager', false],
    ['linux', 'VIVIC_VOICE_KEY', "'dl_manager'", false],
    ['linux', 'VIVIC_VOICE_URL', '"wss://private.example/voice"', false],
    ['linux', 'VIVIC_VOICE_URL', "'wss://example.com:8443/duplex/v1/realtime'", false],
    ['linux', 'VIVIC_VOICE_URL', '"' + official + '"', true],
    ['linux', 'VIVIC_VOICE_URL', 'wss:\\/\\/example.com/duplex/v1/realtime', true],
    ['linux', 'VIVIC_VOICE_KEY', "$'dl_quoted\\tkey'", false, 'dl_quoted\tkey'],
    ['linux', 'VIVIC_VOICE_URL', "$'wss://private.example/\\t'", false], // older systemd, no JSON
    ['darwin', 'VIVIC_VOICE_KEY', 'dl_manager', false],
    ['darwin', 'VIVIC_VOICE_URL', 'ws://localhost/v1/realtime', false],
    ['darwin', 'VIVIC_VOICE_URL', official, true],
  ]) {
    const h = voiceSetup(t);
    const queried = [];
    await h.apply(200, issuedTrial, { platform, exec(bin, args, opts) {
      if (args[0] === 'gateway') return ok(JSON.stringify({ service: { installed: true, command: {}, runtime: { status: 'stopped' } } }));
      if (bin === 'systemctl') {
        queried.push(bin);
        assert.equal(opts.stdio, 'pipe');
        if (args.join(' ') === '--user show-environment --output=json') return decoded ? ok(JSON.stringify({ [name]: decoded })) : { status: 1 };
        assert.deepEqual(args, ['--user', 'show-environment']);
        return ok('UNRELATED_KEY=irrelevant\n' + name + '=' + displayed + '\n');
      }
      if (bin === 'launchctl') {
        assert.equal(args[0], 'getenv');
        assert.equal(opts.stdio, 'pipe');
        queried.push(args[1]);
        return args[1] === name ? ok(displayed + '\n') : { status: 1, stdout: '', stderr: '' };
      }
      return h.options.exec(bin, args, opts);
    } });
    assert.ok(queried.includes(platform === 'linux' ? 'systemctl' : name));
    assert.equal(h.requests.length, claim ? 1 : 0);
    assert.equal(h.patches().length, claim ? 2 : 0);
    assert.ok(!h.logs.join('\n').includes('dl_manager'));
  }
});

test('systemd 总线不可访问时，有后台服务保留配置，新安装只写试用密钥', async t => {
  for (const installed of [false, true]) {
    const h = voiceSetup(t);
    await h.apply(200, issuedTrial, { platform: 'linux', exec(bin, args, opts) {
      if (bin === 'systemctl') return { status: 1, stdout: '', stderr: 'Failed to connect to bus' };
      if (args[0] === 'gateway') return ok(JSON.stringify({ service: { installed, loaded: false, runtime: { status: 'stopped' } } }));
      return h.options.exec(bin, args, opts);
    } });
    assert.equal(h.requests.length, installed ? 0 : 1);
    assert.equal(h.patches().length, installed ? 0 : 2);
    if (!installed) assert.deepEqual(h.config.talk.realtime.providers.vivic, { apiKey: testTrialKey });
  }
});

test('服务管理器的状态目录参与检查，管理器的 HOME 不能解开服务自身隐藏的 HOME', async t => {
  for (const hiddenHome of [false, true]) {
    const h = voiceSetup(t);
    const dir = join(h.options.homeDir, 'manager-state');
    mkdirSync(dir);
    if (!hiddenHome) writeFileSync(join(dir, '.env'), 'VIVIC_VOICE_KEY=dl_service');
    const command = hiddenHome ? { environmentValueSources: { HOME: 'file' } } : {};
    await h.apply(200, issuedTrial, { platform: 'linux', exec(bin, args, opts) {
      if (bin === 'systemctl') return ok('HOME=' + h.options.homeDir + '\nOPENCLAW_STATE_DIR=' + dir);
      if (args[0] === 'gateway') return ok(JSON.stringify({ service: { command, runtime: { status: 'stopped' } } }));
      return h.options.exec(bin, args, opts);
    } });
    assert.equal(h.requests.length, 0);
    assert.equal(h.patches().length, 0);
  }
});
