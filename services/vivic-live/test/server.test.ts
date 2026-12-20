import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('startup allows a keyless loopback LLM and requires the key for other URLs', t => {
  const dir = mkdtempSync(join(tmpdir(), 'vivic-startup-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // Exercise startup validation up to listen() without opening a socket.
  const startup = `
    import { Server } from 'node:http';
    Server.prototype.listen = function () { console.log('ready to listen'); return this; };
    await import('./src/server.ts');
  `;
  for (const [url, local] of [
    ['http://[::1]:11434/v1', true], ['http://127.0.0.1:11434/v1', true], ['https://LOCALHOST/v1', true],
    ['http://localhost.example/v1', false], ['http://127.0.0.1@llm.example/v1', false], ['invalid URL', false],
  ] as const) {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', startup], {
      cwd: new URL('..', import.meta.url), encoding: 'utf8', timeout: 5000,
      env: { LIVE_ASR_PROVIDER: 'local', LIVE_TTS_PROVIDER: 'local', LIVE_DATA_DIR: dir, LIVE_LLM_BASE_URL: url },
    });
    assert.equal(result.status, local ? 0 : 1, url + ': ' + result.stderr);
    if (local) assert.match(result.stdout, /ready to listen/);
    else assert.match(result.stderr, /missing LLM key/);
  }
});
