import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerMethods } from '../lib/gateway.js';

test('仅三个手机配置写入口要求管理员权限，禁止普通写权限广播会议字幕', () => {
  const admins = [];
  registerMethods({ registerGatewayMethod(name, _handler, { scope }) {
    if (scope === 'operator.admin') admins.push(name);
  } }, assert.fail);
  assert.deepEqual(admins.sort(), ['vivic.mcp.add', 'vivic.mcp.remove', 'vivic.voice.prefs.set']);
  const source = readFileSync(new URL('../lib/gateway.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /\.emit\(\s*['"](?:plugin\.vivic-home\.)?meeting\.caption['"]/);
});

test('存储、投递和协议均无模型、会话、广播或外部请求能力', () => {
  const files = ['store','meeting-text','node-policy','config','protocol'];
  const allowed = new Set(['node:fs','node:path','node:crypto','node:sqlite','node:util','node:zlib',
    '../openclaw.plugin.json', ...files.map(f => './'+f+'.js')]);
  for (const file of files) {
    const source = readFileSync(new URL('../lib/'+file+'.js',import.meta.url),'utf8');
    for (const [,path] of source.matchAll(/(?:from|import)\s+['"]([^'"]+)['"]/g)) assert.ok(allowed.has(path),path);
    assert.doesNotMatch(source,/\b(?:import|require|fetch)\s*\(|gatewayEvents|broadcast|notifications\.changed|chat\.send|sessions?\.|subagent|\bllm\b|\.runtime\b|callModel|invokeModel/i);
  }
});

test('移动端新模块的直连能力仅限百炼推流与富链接解析，配置模块不能自行发请求', () => {
  const imports = {
    'live-bailian-asr': ['node:crypto', 'node:events', 'openclaw/plugin-sdk/websocket-runtime', './protocol.js'],
    'link-unfurl': ['node:dns/promises', 'node:module', 'node:net', 'openclaw/plugin-sdk/ssrf-runtime', './protocol.js'],
    'voice-prefs': ['node:fs', 'node:path', 'node:url', './protocol.js'],
    'mcp-mobile': ['./link-unfurl.js', './protocol.js'],
  };
  for (const [file, paths] of Object.entries(imports)) {
    const source = readFileSync(new URL('../lib/' + file + '.js', import.meta.url), 'utf8');
    assert.deepEqual([...source.matchAll(/(?:from|import)\s+['"]([^'"]+)['"]/g)].map(match => match[1]), paths);
    assert.doesNotMatch(source, /\b(?:import|require|eval)\s*\(|node:child_process/);
    if (file !== 'link-unfurl') assert.doesNotMatch(source, /\b(?:createRequire|fetch|dnsLookup)\b/);
    if (file !== 'live-bailian-asr' && file !== 'voice-prefs') assert.doesNotMatch(source, /\bWebSocket\b|wss?:\/\//);
    if (file === 'live-bailian-asr') assert.deepEqual(source.match(/wss?:\/\/[^'"]+/g), ['wss://dashscope.aliyuncs.com/api-ws/v1/inference']);
  }
});

test('文件转换只允许无 shell 的 Docker 子进程，禁止宿主执行转换或自行请求外部资源', () => {
  const source = readFileSync(new URL('../lib/file-convert.js', import.meta.url), 'utf8');
  assert.deepEqual([...source.matchAll(/^import .* from '([^']+)'/gm)].map(match => match[1]), [
    'node:buffer', 'node:child_process', 'node:crypto', 'node:fs', 'node:os', 'node:path', './protocol.js',
  ]);
  assert.match(source, /import \{ spawn \} from 'node:child_process'/);
  assert.deepEqual(source.match(/\bspawn\s*\([^,]+,/g), ['spawn(dockerBinary(),']);
  assert.match(source, /import \{ accessSync, constants, statSync \} from 'node:fs'/);
  assert.match(source, /process\.env\.VIVIC_DOCKER_BIN/);
  assert.match(source, /'\/opt\/homebrew\/bin', '\/usr\/local\/bin'/);
  assert.doesNotMatch(source, /tmpdir|mkdtemp|writeFile|\bget[ug]id\b|['"](?:-v|--volume|--mount|--user)\b|\/work\/|console\.|logger\./);
  assert.match(source, /child\.stdin\.end\(input\)/);
  assert.match(source, /child\.stdout\.on\('data', onData\)/);
  assert.match(source, /shell: false, signal, killSignal: 'SIGKILL'/);
  assert.doesNotMatch(source, /\b(?:execFile|execSync|spawnSync|eval|require|import|fetch)\s*\(|shell\s*[:=]\s*(?:true|True)|\bWebSocket\b/);
});
