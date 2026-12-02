import test from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';


import {
  REPO_ROOT,
  DEFAULT_CONFIG_ENTRIES,
  FALLBACK_MODEL_BY_PROVIDER,
  LEGACY_MIGRATE_CONFIRM_PROMPT,
  SetupStepError,
  buildPluginConfirmPrompt,
  parseVersion,
  compareVersions,
  readPluginManifests,
  extractInstalledPluginIds,
  hasOwnerDevice,
  hasNonEmptyCredentialValue,
  isGatewayServiceInstalled,
  isGatewayRunning,
  isGatewayRuntimeRunning,
  runSetup,
  runPair,
  snapshotPreOnboardDefaults,
  stepInstallDeps,
  stepCheckVersion,
  stepInstallPlugins,
  stepRunOnboard,
  stepMigrateLegacy,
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

test('readPluginManifests reads all 5 plugin IDs and absolute paths in order', () => {
  const plugins = readPluginManifests(REPO_ROOT);
  assert.deepEqual(
    plugins.map((p) => p.id),
    ['vivic-space', 'vivic-voice', 'vivic-replies', 'vivic-phone', 'vivic-migrate']
  );
  assert.deepEqual(
    plugins.map((p) => p.absPath),
    [
      resolve(REPO_ROOT, 'plugins/space'),
      resolve(REPO_ROOT, 'plugins/voice'),
      resolve(REPO_ROOT, 'plugins/replies'),
      resolve(REPO_ROOT, 'plugins/phone'),
      resolve(REPO_ROOT, 'plugins/migrate'),
    ]
  );
});

test('DEFAULT_CONFIG_ENTRIES contains all 7 expected default paths and values', () => {
  assert.deepEqual(DEFAULT_CONFIG_ENTRIES, [
    ['gateway.bind', 'lan'],
    ['gateway.tls.enabled', true],
    ['gateway.tls.autoGenerate', true],
    ['plugins.entries.vivic-replies.hooks.allowConversationAccess', true],
    ['plugins.entries.vivic-phone.hooks.allowConversationAccess', true],
    ['plugins.entries.canvas.enabled', false],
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
    [...extractInstalledPluginIds('{"plugins":[{"id":"vivic-replies"},{"id":"vivic-phone","status":"not-installed"}]}')],
    ['vivic-replies']
  );

  assert.equal(hasNonEmptyCredentialValue('secret'), true);
  assert.equal(hasNonEmptyCredentialValue({ source: 'env', id: 'MY_TOKEN' }), true);
  assert.equal(hasNonEmptyCredentialValue('   '), false);
  assert.equal(hasNonEmptyCredentialValue({}), false);
  assert.equal(hasNonEmptyCredentialValue(null), false);

  assert.equal(isGatewayServiceInstalled({ service: { installed: true, running: false } }), true);
  assert.equal(isGatewayServiceInstalled({ service: { installed: false } }), false);
  assert.equal(isGatewayRunning({ service: { loaded: true } }), true);
  assert.equal(isGatewayRunning({ runtime: { status: 'running' } }), true);
  assert.equal(isGatewayRunning({ service: { loaded: false }, runtime: { status: 'stopped' } }), false);
  assert.equal(isGatewayRuntimeRunning({ service: { loaded: true }, runtime: { status: 'stopped' } }), false);
  // OpenClaw 2026.11.7 实际结构：服务状态在 service.runtime；前台 gateway run 只体现为 rpc.ok
  assert.equal(isGatewayRuntimeRunning({ service: { loaded: true, runtime: { status: 'running' } } }), true);
  assert.equal(isGatewayRuntimeRunning({ service: { loaded: false, runtime: { status: 'unknown' } }, rpc: { ok: true } }), true);
  assert.equal(isGatewayRuntimeRunning({ service: { loaded: false, runtime: { status: 'unknown' } }, rpc: { ok: false } }), false);
  assert.equal(isGatewayRunning({ service: { loaded: false, runtime: { status: 'unknown' } }, rpc: { ok: true } }), true);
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
        assert.equal(err.hint, '安装向导要在终端里一步步回答问题，请直接在终端窗口里运行安装命令：curl -fsSL https://vivic.edsionc.top/install | bash');
        return true;
      }
    );
    assert.equal(calls.length, 0);
    assert.ok(errors.join('\n').includes('安装向导要在终端里一步步回答问题，请直接在终端窗口里运行安装命令：curl -fsSL https://vivic.edsionc.top/install | bash'));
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

test('runSetup snapshots defaults BEFORE onboard so onboard-written gateway.bind=loopback is overridden with lan, while re-run preserves existing values', async () => {
  const { logs, errors, io } = createIo();
  const confirmPrompts = [];
  const qrRenderCalls = [];
  let onboardDone = false;
  let configuredModels = {};
  const mergeInto = (target, patch) => {
    for (const [k, v] of Object.entries(patch)) {
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        if (!target[k] || typeof target[k] !== 'object') target[k] = {};
        mergeInto(target[k], v);
      } else target[k] = v;
    }
    return target;
  };

  const { calls, exec } = createFakeExec((bin, args, options) => {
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
      if (args[2] === 'agents.defaults.model') return ok(JSON.stringify(configuredModels.model));
      if (args[2] === 'agents.defaults.subagents.model') return ok(JSON.stringify(configuredModels.subagents.model));
      if (args[2] === 'agents.defaults.utilityModel') return ok(JSON.stringify(configuredModels.utilityModel));
      return notFound(args[2]);
    }
    if (args[0] === 'config' && args[1] === 'patch') {
      const defaults = JSON.parse(options.input).agents?.defaults;
      if (defaults) mergeInto(configuredModels, defaults);
      return ok();
    }
    if (key === 'models auth list --provider openai --json') {
      return ok(JSON.stringify({ provider: 'openai', profiles: [{ id: 'openai:me@example.com', type: 'oauth' }] }));
    }
    if (key === 'config get agents.defaults.userTimezone') return ok('null\n');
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
    isTTY: true,
    hasNodeModules: () => false,
    hasLegacyData: () => false,
    confirm: async (prompt) => {
      confirmPrompts.push(prompt);
      if (prompt.includes('继续安装吗')) return 'y';
      return '';
    },
    renderQr: async (code, opts) => {
      qrRenderCalls.push({ code, opts });
      return '[QR-ART]';
    },
    getTimeZone: () => 'Asia/Shanghai',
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
    gateway: { bind: 'lan', tls: { enabled: true, autoGenerate: true } },
    plugins: {
      entries: {
        'vivic-replies': { hooks: { allowConversationAccess: true } },
        'vivic-phone': { hooks: { allowConversationAccess: true } },
        canvas: { enabled: false },
      },
    },
    tools: { deny: ['canvas'] },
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
    'config get agents.defaults.model --json',
    'config get agents.defaults.subagents.model --json',
    'config get agents.defaults.utilityModel --json',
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
  assert.ok(logs.includes('用 Vivic 手机 App 扫这个码。这台手机是主人设备，之后再加其他手机，新打开一个终端窗口运行 cd ~/Vivic && npm run pair。'));

  // Re-run check: when all 7 defaults already exist BEFORE onboard, defaults patch is skipped completely
  {
    const { io: io2 } = createIo();
    const { calls: calls2, exec: exec2 } = createFakeExec((_bin, args) => {
      const key = args.join(' ');
      if (key === '--version') return ok('2026.11.12');
      if (key === 'plugins list --json') {
        return ok('["vivic-space","vivic-voice","vivic-replies","vivic-phone","vivic-migrate"]');
      }
      if (args[0] === 'onboard') return ok();
      if (args[0] === 'config' && args[1] === 'get' && args[3] === '--json') return ok('"lan"\n');
      if (key === 'config get agents.defaults.userTimezone') return ok('"Asia/Shanghai"\n');
      if (key === 'config get agents.defaults.model.primary') return ok('"anthropic/claude"\n');
      if (key === 'models list --all --json') return { status: 1, stderr: 'list unavailable' };
      if (key === 'gateway status --json') return ok('{"service":{"installed":true}}\n');
      if (key === 'gateway restart --wait 30s') return ok();
      if (key === 'devices list --json') return ok('{"pending":[],"paired":[]}\n');
      if (key === 'qr --json --no-ascii') return ok('{"setupCode":"CODE-2","access":"full"}\n');
      throw new Error(`Unexpected command on re-run: ${key}`);
    });

    await runSetup({
      exec: exec2,
      io: io2,
      env: {},
      rootDir: REPO_ROOT,
      isTTY: true,
      hasNodeModules: () => true,
      hasLegacyData: () => false,
      confirm: async () => '',
      renderQr: async () => '[QR-2]',
      getSystemProxy: () => null,
      readManagedProxy: async () => null,
    });
    assert.equal(calls2.some((c) => c.args[1] === 'patch'), false);
  }
});

test('stepApplyDefaults uses pre-onboard snapshot to preserve user-set values (including false/[]) and override unset ones', async () => {
  const { io } = createIo();

  // Pre-onboard snapshot had gateway.tls.enabled=false and tools.deny=[] set; gateway.bind was NOT set before onboard
  const { exec: snapExec } = createFakeExec((_bin, args) => {
    const key = args.join(' ');
    if (key === 'config get gateway.tls.enabled --json') return ok('false\n');
    if (key === 'config get gateway.tls.autoGenerate --json') return ok('true\n');
    if (key === 'config get plugins.entries.vivic-replies.hooks.allowConversationAccess --json') return ok('false\n');
    if (key === 'config get plugins.entries.canvas.enabled --json') return ok('true\n');
    if (key === 'config get tools.deny --json') return ok('[]\n');
    return notFound(args[2]);
  });
  const preOnboardDefaults = await snapshotPreOnboardDefaults({ exec: snapExec, io });

  let tokenGenerated = false;
  const { calls, exec } = createFakeExec((_bin, args) => {
    const key = args.join(' ');
    if (key === 'config get gateway.auth.token --json') return ok('{"source":"env","provider":"default","id":"GW_TOK"}\n');
    if (key === 'config get gateway.tailscale.mode --json') return ok('"off"\n');
    if (args[0] === 'config' && args[1] === 'patch') return ok();
    throw new Error(`Unexpected command: ${key}`);
  });

  const res = await stepApplyDefaults({
    exec,
    io,
    env: {},
    preOnboardDefaults,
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
    gateway: { bind: 'lan' },
    plugins: {
      entries: {
        'vivic-phone': { hooks: { allowConversationAccess: true } },
      },
    },
  });

  // 引导里选了 Tailscale Serve：OpenClaw 要求只监听本机，不改 gateway.bind
  {
    const { calls: tsCalls, exec: tsExec } = createFakeExec((_bin, args) => {
      const key = args.join(' ');
      if (key === 'config get gateway.auth.token --json') return ok('"tok"\n');
      if (key === 'config get gateway.tailscale.mode --json') return ok('"serve"\n');
      if (args[0] === 'config' && args[1] === 'patch') return ok();
      return notFound(args[2]);
    });
    await stepApplyDefaults({ exec: tsExec, io, env: {}, preOnboardDefaults: new Set() });
    const tsPatch = JSON.parse(tsCalls.filter((c) => c.args[1] === 'patch')[1].input);
    assert.equal(tsPatch.gateway.bind, undefined);
    assert.equal(tsPatch.gateway.tls.enabled, true);
  }

  // Auth patch failure redacts generated token in error output
  {
    const rawToken = 'SUPER_SECRET_TOKEN_VALUE_123456789012345678';
    const { exec: errExec } = createFakeExec((_bin, args) => {
      if (args[0] === 'config' && args[1] === 'get') return notFound(args[2]);
      if (args[0] === 'config' && args[1] === 'patch') {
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
        assert.match(err.hint, /vivic\.edsionc\.top\/install \| bash/);
        return true;
      }
    );
    assert.equal(calls.length, 1);
  }

  {
    let prompted = false;
    const { calls, exec } = createFakeExec((_bin, args) => {
      if (args.join(' ') === 'plugins list --json') {
        return ok('{"plugins":[{"id":"vivic-space"},{"id":"vivic-migrate"}]}');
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
    assert.deepEqual(res.installed, ['vivic-voice', 'vivic-replies', 'vivic-phone']);
    assert.deepEqual(
      calls.slice(1).map((c) => c.args),
      [
        ['plugins', 'install', '-l', resolve(REPO_ROOT, 'plugins/voice'), '--force', '--accept-capabilities'],
        ['plugins', 'install', '-l', resolve(REPO_ROOT, 'plugins/replies'), '--force', '--accept-capabilities'],
        ['plugins', 'install', '-l', resolve(REPO_ROOT, 'plugins/phone'), '--force', '--accept-capabilities'],
      ]
    );
  }
});

test('stepMigrateLegacy stops running gateway with inherit stdio, re-checks status, and aborts migrate cleanly if still running', async () => {
  // 1. User says yes + gateway running -> stop (inherit) -> status recheck (stopped) -> migrate (inherit)
  {
    const { io } = createIo();
    const prompts = [];
    let statusCalls = 0;
    const { calls, exec } = createFakeExec((_bin, args) => {
      const key = args.join(' ');
      if (key === 'gateway status --json') {
        statusCalls++;
        if (statusCalls === 1) return ok('{"service":{"loaded":true},"runtime":{"status":"running"}}\n');
        return ok('{"service":{"loaded":false},"runtime":{"status":"stopped"}}\n');
      }
      if (key === 'gateway stop') return ok();
      if (key === 'migrate vivicloud') return ok();
      throw new Error(`Unexpected: ${key}`);
    });
    const res = await stepMigrateLegacy({
      exec,
      io,
      env: { OPENCLAW_STATE_DIR: '/tmp/oc-state' },
      hasLegacyData: () => true,
      hasMigrateReceipts: () => false,
      confirm: async (prompt) => {
        prompts.push(prompt);
        return 'yes';
      },
    });
    assert.equal(res.migrated, true);
    assert.equal(res.stoppedGateway, true);
    assert.deepEqual(prompts, [LEGACY_MIGRATE_CONFIRM_PROMPT]);
    assert.deepEqual(
      calls.map((c) => [c.args, c.stdio]),
      [
        [['gateway', 'status', '--json'], 'pipe'],
        [['gateway', 'stop'], 'inherit'],
        [['gateway', 'status', '--json'], 'pipe'],
        [['migrate', 'vivicloud'], 'inherit'],
      ]
    );
  }

  // 1b. 只有前台 gateway run（服务未加载，rpc 可连）-> 不停、不搬，提示用户 Ctrl+C 后重跑
  {
    const { logs, io } = createIo();
    const { calls, exec } = createFakeExec((_bin, args) => {
      const key = args.join(' ');
      if (key === 'gateway status --json') {
        return ok('{"service":{"loaded":false,"runtime":{"status":"unknown","missingUnit":true}},"rpc":{"ok":true}}\n');
      }
      throw new Error(`Unexpected: ${key}`);
    });
    const res = await stepMigrateLegacy({
      exec,
      io,
      env: { OPENCLAW_STATE_DIR: '/tmp/oc-state' },
      hasLegacyData: () => true,
      hasMigrateReceipts: () => false,
      confirm: async () => 'yes',
    });
    assert.equal(res.migrated, false);
    assert.equal(res.stoppedGateway, false);
    assert.equal(res.reason, 'foreground-gateway');
    assert.deepEqual(calls.map((c) => c.args), [['gateway', 'status', '--json']]);
    assert.ok(logs.some((l) => /Ctrl\+C/.test(l) && /vivic\.edsionc\.top\/install \| bash/.test(l)));
  }

  // 2. Gateway still reports runtime.status="running" after stop -> warns, does NOT run migrate, does NOT throw
  {
    const { logs, io } = createIo();
    const { calls, exec } = createFakeExec((_bin, args) => {
      const key = args.join(' ');
      if (key === 'gateway status --json') return ok('{"service":{"loaded":true},"runtime":{"status":"running"}}\n');
      if (key === 'gateway stop') return ok();
      throw new Error(`Should not run migrate when gateway is still running: ${key}`);
    });
    const res = await stepMigrateLegacy({
      exec,
      io,
      stateDir: '/tmp/oc-state',
      hasLegacyData: () => true,
      hasMigrateReceipts: () => false,
      confirm: async () => 'y',
    });
    assert.equal(res.ok, true);
    assert.equal(res.migrated, false);
    assert.equal(res.failed, true);
    assert.equal(res.stoppedGateway, false);
    assert.equal(calls.some((c) => c.args[0] === 'migrate'), false);
    assert.ok(logs.includes('网关没能停下，可以以后再运行 openclaw migrate vivicloud'));
  }

  // 3. Migrate fails -> reminds user and continues without throwing
  {
    const { logs, io } = createIo();
    const { exec } = createFakeExec((_bin, args) => {
      const key = args.join(' ');
      if (key === 'gateway status --json') return ok('{"service":{"loaded":false},"runtime":{"status":"stopped"}}\n');
      if (key === 'migrate vivicloud') return { status: 1, stdout: '', stderr: 'SQLITE_BUSY\n', error: null };
      throw new Error(`Unexpected: ${key}`);
    });
    const res = await stepMigrateLegacy({
      exec,
      io,
      stateDir: '/tmp/oc-state',
      hasLegacyData: () => true,
      hasMigrateReceipts: () => false,
      confirm: async () => 'y',
    });
    assert.equal(res.ok, true);
    assert.equal(res.failed, true);
    assert.ok(logs.some((l) => l.includes('可以以后再运行 openclaw migrate vivicloud')));
    assert.ok(logs.some((l) => l.includes('SQLITE_BUSY')));
  }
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

function createFallbackExec(availableKeys, config, patchResult = ok()) {
  return createFakeExec((_bin, args) => {
    if (args.join(' ') === 'models list --all --json') {
      const keys = [
        'openai/gpt-6.2-astra',
        'kimi/kimi-for-coding',
        'deepseek/deepseek-v4-pro',
        'xai/grok-4.7',
        'other/model',
      ];
      return ok(JSON.stringify({ models: keys.map((key) => ({ key, available: availableKeys.includes(key) })) }));
    }
    if (args[0] === 'config' && args[1] === 'get' && args[3] === '--json') {
      return Object.hasOwn(config, args[2]) ? ok(JSON.stringify(config[args[2]])) : notFound(args[2]);
    }
    if (args.join(' ') === 'config patch --stdin') return patchResult;
    throw new Error(`Unexpected: ${args.join(' ')}`);
  });
}

test('stepConfigureFallbacks only uses models OpenClaw marks available and skips a chat patch when only its primary qualifies', async () => {
  const { io } = createIo();
  const { calls, exec } = createFallbackExec(['openai/gpt-6.2-astra'], {
    'agents.defaults.model': { primary: 'openai/gpt-6.2-astra' },
  });
  assert.deepEqual(await stepConfigureFallbacks({ exec, io }), { ok: true, skipped: true });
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
  assert.equal((await stepConfigureFallbacks({ exec, io })).ok, true);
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
  });
  assert.equal((await stepConfigureFallbacks({ exec, io })).ok, true);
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
  assert.deepEqual(await stepConfigureFallbacks({ exec: existing.exec, io }), { ok: true, skipped: true });
  assert.equal(existing.calls.some((call) => call.args[1] === 'patch'), false);

  const missing = createFallbackExec(available, { ...config, 'agents.defaults.utilityModel': { primary: 'custom/utility' } });
  await stepConfigureFallbacks({ exec: missing.exec, io });
  const patches = missing.calls.filter((call) => call.args[1] === 'patch');
  assert.equal(patches.length, 1);
  assert.deepEqual(JSON.parse(patches[0].input), {
    agents: { defaults: { utilityModel: { fallbacks: ['custom/chat', 'xai/grok-4.7'] } } },
  });
});

test('stepConfigureFallbacks skips an unreadable model list and continues after a failed patch', async () => {
  for (const result of [{ status: 1, stderr: 'list unavailable' }, ok('invalid JSON')]) {
    const { io, logs } = createIo();
    const { calls, exec } = createFakeExec(() => result);
    assert.deepEqual(await stepConfigureFallbacks({ exec, io }), { ok: true, skipped: true });
    assert.deepEqual(calls.map((call) => call.args), [['models', 'list', '--all', '--json']]);
    assert.ok(logs.includes('没能读取已登录的模型服务，跳过备用模型设置'));
  }

  const { io, logs } = createIo();
  const { calls, exec } = createFallbackExec(
    ['deepseek/deepseek-v4-pro'],
    { 'agents.defaults.model': { primary: 'openai/gpt-6.2-astra' } },
    { status: 1, stderr: 'patch failed' }
  );
  assert.deepEqual(await stepConfigureFallbacks({ exec, io }), { ok: true, partialError: true });
  assert.equal(calls.filter((call) => call.args[1] === 'patch').length, 1);
  assert.ok(logs.includes('没能设置备用模型，继续安装'));
});

test('stepShowOwnerQr handles existing mobile owner and TLS-downgraded owner QR accurately', async () => {
  // 1. Existing iOS owner phone -> requests --limited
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
      if (key === 'qr --limited --json --no-ascii') {
        return ok(
          JSON.stringify({
            setupCode: 'LIMITED-CODE-456',
            gatewayUrl: 'wss://192.168.1.10:18789',
            access: 'limited',
          })
        );
      }
      throw new Error(`Unexpected: ${key}`);
    });

    const res = await stepShowOwnerQr({
      exec,
      io,
      renderQr: async () => '[LIMITED-QR]',
    });

    assert.equal(res.ownerExists, true);
    assert.equal(res.limited, true);
    assert.deepEqual(
      calls.map((c) => c.args),
      [
        ['devices', 'list', '--json'],
        ['qr', '--limited', '--json', '--no-ascii'],
      ]
    );
    assert.ok(logs.includes('已经有主人设备了，这次给的是普通权限的码'));
    assert.ok(logs.includes('权限：普通'));
  }

  // 2. Requested owner QR but gateway returned limited/accessDowngraded -> prints 权限：普通 and TLS hint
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

    const res = await stepShowOwnerQr({
      exec,
      io,
      renderQr: async () => '[DOWNGRADED-QR]',
    });

    assert.equal(res.ownerExists, false);
    assert.equal(res.limited, true);
    assert.equal(res.downgraded, true);
    assert.ok(logs.includes('权限：普通'));
    assert.equal(logs.includes('权限：主人'), false);
    assert.ok(
      logs.includes(
        '因为网关没有开启加密连接，这次只能给普通权限的码。开启加密（gateway.tls）后重新运行安装命令（curl -fsSL https://vivic.edsionc.top/install | bash）即可拿到主人码'
      )
    );
    assert.equal(
      logs.some((l) => l.includes('这台手机是主人设备')),
      false
    );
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
    getTimeZone: () => 'Asia/Shanghai',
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
  assert.match(output, /\[dry-run\] openclaw plugins install -l .*plugins\/space --force --accept-capabilities/);
  assert.match(output, /\[dry-run\] openclaw config get gateway\.bind --json/);
  assert.match(output, /\[dry-run\] openclaw onboard/);
  assert.match(output, /\[dry-run\] openclaw migrate vivicloud/);
  assert.match(output, /\[dry-run\] openclaw config patch --stdin --dry-run/);
  assert.deepEqual(
    logs.filter((line) => line.startsWith('第 ')).map((line) => line.split('：')[0]),
    Array.from({ length: 11 }, (_, i) => `第 ${i + 1}/11 步`)
  );
  const fallbackStart = logs.findIndex((line) => line.startsWith('第 9/11 步'));
  const gatewayStart = logs.findIndex((line) => line.startsWith('第 10/11 步'));
  assert.deepEqual(logs.slice(fallbackStart + 1, gatewayStart).map((line) => line.split('  #')[0]), [
    '[dry-run] openclaw models list --all --json',
    '[dry-run] openclaw config get agents.defaults.model --json',
    '[dry-run] openclaw config get agents.defaults.subagents.model --json',
    '[dry-run] openclaw config get agents.defaults.utilityModel --json',
    '[dry-run] openclaw config patch --stdin',
  ]);
  assert.match(output, /\[dry-run\] openclaw gateway restart --wait 30s/);
  assert.match(output, /\[dry-run\] openclaw devices list --json/);
  assert.match(output, /\[dry-run\] openclaw qr --json --no-ascii/);
});

test('runPair displays permission based on actual access field, supports OPENCLAW_BIN and --dry-run', async () => {
  const customBin = '/opt/custom/openclaw-cli';
  const { logs, errors, io } = createIo();

  // dry-run
  {
    const { calls, exec } = createFakeExec(() => {
      throw new Error('should not execute');
    });
    await runPair({ dryRun: true, exec, io, env: { OPENCLAW_BIN: customBin } });
    assert.equal(calls.length, 0);
    assert.ok(logs.some((l) => l.includes(`[dry-run] ${customBin} qr --limited --json --no-ascii`)));
  }

  // normal pair (limited)
  {
    const { calls, exec } = createFakeExec(() =>
      ok(JSON.stringify({ setupCode: 'PAIR-LIMITED-999', gatewayUrl: 'wss://10.0.0.2:18789', access: 'limited' }))
    );
    await runPair({
      exec,
      io,
      env: { OPENCLAW_BIN: customBin },
      renderQr: async (code, opts) => {
        assert.equal(code, 'PAIR-LIMITED-999');
        assert.deepEqual(opts, { type: 'terminal', small: true });
        return '[PAIR-QR]';
      },
    });
    assert.deepEqual(calls, [{ bin: customBin, args: ['qr', '--limited', '--json', '--no-ascii'], stdio: 'pipe' }]);
    assert.ok(logs.includes('[PAIR-QR]'));
    assert.ok(logs.includes('配对码：PAIR-LIMITED-999'));
    assert.ok(logs.includes('网关地址：wss://10.0.0.2:18789'));
    assert.ok(logs.includes('权限：普通'));
    assert.ok(logs.includes('其他设备扫码，权限比主人设备少：不能改设置'));
  }

  // pair displays actual access="full" if returned
  {
    const { logs: fullLogs, io: fullIo } = createIo();
    const { exec } = createFakeExec(() =>
      ok(JSON.stringify({ setupCode: 'PAIR-FULL-001', gatewayUrl: 'wss://10.0.0.2:18789', access: 'full' }))
    );
    await runPair({
      exec,
      io: fullIo,
      env: {},
      renderQr: async () => '[FULL-QR]',
    });
    assert.ok(fullLogs.includes('权限：主人'));
    assert.equal(fullLogs.includes('其他设备扫码，权限比主人设备少：不能改设置'), false);
  }

  // failure
  {
    await assert.rejects(
      () =>
        runPair({
          exec: () => ({ status: 1, stdout: '', stderr: 'gateway not reachable\n', error: null }),
          io,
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
        assert.match(err.hint, /vivic\.edsionc\.top\/install \| bash/);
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
      assert.match(err.hint, /vivic\.edsionc\.top\/install \| bash/);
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
