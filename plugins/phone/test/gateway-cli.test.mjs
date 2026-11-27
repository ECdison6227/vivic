import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../openclaw.mjs', import.meta.resolve('openclaw')));
const fixture = fileURLToPath(new URL('../test-support/cli-gateway.mjs', import.meta.url));

test('原版 openclaw agent 经网关使用会话编号、指定会话键和默认主会话时均提供两个平板工具', async t => {
  for (const [name, flags] of [
    ['--session-id', ['--agent', 'main', '--session-id', randomUUID()]],
    ['--session-key', ['--agent', 'main', '--session-key', 'agent:main:phone-test']],
    ['默认主会话', []],
  ]) await t.test(name, async t => {
    const dir = await mkdtemp(join(import.meta.dirname, '.cli-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const configPath = join(dir, 'openclaw.json');
    const config = {
      gateway: { mode: 'local', auth: { mode: 'token', token: 'offline-phone-test-token' }, controlUi: { enabled: false } },
      agents: { list: [{ id: 'main', default: true }], defaults: { workspace: join(dir, 'workspace'), model: { primary: 'fixture/test' } } },
      models: { providers: { fixture: { api: 'openai-completions', baseUrl: 'http://127.0.0.1:15499/v1', apiKey: 'fixture',
        models: [{ id: 'test', name: 'test', input: ['text'], reasoning: false, contextWindow: 262144, maxTokens: 1024,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }] } } },
      plugins: { allow: ['vivic-phone'], load: { paths: [resolve(import.meta.dirname, '..')] }, slots: { memory: 'none' },
        entries: { 'vivic-phone': { enabled: true } } },
      tools: { codeMode: { enabled: false }, toolSearch: { enabled: false } },
    };
    await writeFile(configPath, JSON.stringify(config));
    const { stdout } = await exec(process.execPath, ['--import', fixture, cli, 'agent', ...flags, '--message', '列出平板工具', '--json', '--timeout', '40'], {
      timeout: 90000, maxBuffer: 2 * 1024 * 1024, cwd: dir,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, OPENCLAW_HOME: dir, OPENCLAW_STATE_DIR: join(dir, 'state'),
        OPENCLAW_CONFIG_PATH: configPath, OPENCLAW_NO_RESPAWN: '1', OPENCLAW_DISABLE_BONJOUR: '1', NODE_DISABLE_COMPILE_CACHE: '1' },
    });
    const response = JSON.parse(stdout);
    assert.equal(response.status, 'ok', response.summary);
    const { tools, result } = JSON.parse(response.result.payloads[0].text);
    assert.deepEqual(tools, ['vivic_phone_task', 'vivic_tablet']);
    assert.equal(JSON.parse(result).phase, 'idle');
  });
});
