import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// OpenClaw 拒绝注册未在 contracts.tools 声明的工具（网关日志：plugin must declare contracts.tools）。
test('清单声明了插件注册的全部助手工具', async () => {
    const manifest = JSON.parse(await readFile(new URL('../openclaw.plugin.json', import.meta.url), 'utf8'));
    const source = await readFile(new URL('../index.js', import.meta.url), 'utf8');
    const registered = [...source.matchAll(/registerTool\([\s\S]*?\{\s*name:\s*'([\w-]+)'\s*\}\)/g)].map(m => m[1]);
    assert.ok(registered.length > 0, '没找到 registerTool 注册的工具名');
    for (const name of registered)
        assert.ok(manifest.contracts?.tools?.includes(name), `openclaw.plugin.json 的 contracts.tools 缺少 ${name}，请补上`);
});
