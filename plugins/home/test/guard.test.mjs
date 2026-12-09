import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('收件箱、分类、存储、投递和协议均无模型、会话、广播或外部请求能力', () => {
  const files = ['inbox','classify','store','node-policy','config','protocol'];
  const allowed = new Set(['node:fs','node:path','node:crypto','node:sqlite','node:util','node:zlib',
    '../openclaw.plugin.json', ...files.map(f => './'+f+'.js')]);
  for (const file of files) {
    const source = readFileSync(new URL('../lib/'+file+'.js',import.meta.url),'utf8');
    for (const [,path] of source.matchAll(/(?:from|import)\s+['"]([^'"]+)['"]/g)) assert.ok(allowed.has(path),path);
    assert.doesNotMatch(source,/\b(?:import|require|fetch)\s*\(|gatewayEvents|broadcast|notifications\.changed|chat\.send|sessions?\.|subagent|\bllm\b|\.runtime\b|callModel|invokeModel/i);
  }
});
