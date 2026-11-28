import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { Readable } from 'node:stream';
import '../../voice/scripts/local-sdk.mjs';

test('网关改写 http.request 时，Unix 请求明确指定独立 Agent', async t => {
  const { localCall } = await import('../lib/transport.js');
  const seen = [];
  let status = 200, body = { ok: true };
  const proxy = t.mock.method(http, 'request', (opts, callback) => {
    assert.ok(opts.agent instanceof http.Agent && opts.agent !== http.globalAgent);
    seen.push([opts.socketPath,opts.agent]);
    const req = new EventEmitter();
    req.end = () => { const res = Readable.from([Buffer.from(JSON.stringify(body))]); res.statusCode = status; callback(res); };
    return req;
  });
  syncBuiltinESMExports();
  try {
    for (let i = 0; i < 2; i++) assert.deepEqual(await localCall('/private/test.sock', {}), { ok: true });
    assert.equal(seen[0][0], '/private/test.sock');
    assert.equal(seen[0][1], seen[1][1]);
    status = 409;
    body = { code: 'TASK_BUSY', message: '虚拟平板正在完成上一步', error: '虚拟平板正在完成上一步' };
    await assert.rejects(localCall('/private/test.sock', {}), { code: body.code, message: body.message });
  } finally { proxy.mock.restore(); syncBuiltinESMExports(); }
});

test('后台 SDK 连接固定本网关及 TLS，分别限制启用、单步确认和会话通知的权限', async () => {
  const { backgroundRpc } = await import('../lib/background.js');
  const signal = new AbortController().signal;
  for (const tls of [false,true]) {
    const calls = [];
    const rpc = backgroundRpc(19876, tls, async (method, opts, params, extra) => {
      calls.push([method, extra.scopes]);
      assert.deepEqual(opts, { port: '19876', expectUrl: (tls ? 'wss:' : 'ws:') + '//127.0.0.1:19876', json: true });
      assert.equal(extra.signal, signal);
      assert.equal(extra.sharedStateMode, 'read-only');
      return { accepted: true };
    });
    await assert.rejects(rpc('node.pair.approve', {}, signal, false), /未获准/);
    for (const method of ['device.pair.list', 'device.token.revoke']) {
      await assert.rejects(rpc(method, {}, signal, false), /未获准/);
      await rpc(method, {}, signal, true);
      assert.deepEqual(calls.pop(), [method, ['operator.admin','operator.pairing']]);
    }
    await assert.rejects(rpc('node.invoke', { command: 'system.run' }, signal, true), /未获准/);
    await assert.rejects(rpc('config.set', {}, signal, true), /未获准/);
    for (const [method,params,first] of [['chat.send',{},false],['node.invoke',{ command: 'mobile.ui.act' },false],['device.pair.setupCode',{},true]]) {
      assert.deepEqual(await rpc(method,params,signal,first), { ok: true, payload: { accepted: true } });
    }
    assert.deepEqual(calls, [['chat.send',['operator.write']],['node.invoke',['operator.write']],['device.pair.setupCode',['operator.admin']]]);
  }
  const rpc = backgroundRpc(19876, false, async () => {
    throw Object.assign(Error('secret connection details'), { kind: 'timeout' });
  });
  await assert.rejects(rpc('device.pair.setupStatus', {}, signal, true), {
    message: '本机网关未完成 device.pair.setupStatus：等待网关响应超时',
  });
});

test('设备开机错误保留失败阶段和可见原因，不把子进程命令、凭据或原始输出放入诊断', async t => {
  const { AndroidDevice } = await import('../lib/device.js');
  const logs = t.mock.method(console, 'warn', () => {});
  const d = new AndroidDevice(import.meta.dirname,19876);
  d.boot = async () => {
    d.bootStage = '校验并安装 Vivic APK';
    throw Object.assign(Error('sensitive command'), { code: 'ENOENT' });
  };
  await assert.rejects(d.start(), /校验并安装 Vivic APK失败：所需文件或可执行程序不存在/);
  assert.doesNotMatch(JSON.stringify(logs.mock.calls.map(c => c.arguments)), /sensitive command/);
});

test('原版 SDK 抛错和网关处理器返回拒绝时，都保留网关错误码、原文且只记录一次', async t => {
  const { backgroundRpc } = await import('../lib/background.js');
  const { NodePermits } = await import('../lib/node-policy.js');
  const log = t.mock.method(console, 'warn', () => {});
  const message = 'node command not allowed: the node (platform: android) does not support "mobile.ui.observe"';
  const error = { code: 'INVALID_REQUEST', message, details: { screenshot: '不可记录的内容' } };
  const permits = new NodePermits(), controller = new AbortController();
  const sdk = backgroundRpc(18789, false, async () => { throw Object.assign(Error(message), { gatewayCode: error.code, details: error.details }); });
  for (const call of [async () => ({ ok: false, error }), (m, p) => sdk(m, p, controller.signal)]) {
    await assert.rejects(permits.dispatch(call, { nodeId: 'local', command: 'mobile.ui.observe', params: {} }, () => {}), err => {
      assert.equal(err.message, 'node.invoke mobile.ui.observe [INVALID_REQUEST]：' + message);
      assert.equal(log.mock.calls.at(-1).arguments[0], '[vivic-phone] ' + err.message);
      return true;
    });
  }
  assert.equal(log.mock.calls.length, 2);
  assert.doesNotMatch(JSON.stringify(log.mock.calls.map(c => c.arguments)), /不可记录的内容/);
  await assert.rejects(permits.dispatch(async () => ({ ok: false, error: { code: 'FORBIDDEN', message: 'Your PIN is 8123. A4B5, 5678. Input: 私人内容' } }),
    { nodeId: 'local', command: 'mobile.ui.act', params: { action: { type: 'set_text', text: '私人内容' } } }, () => {}), err => {
    assert.match(err.message, /FORBIDDEN/);
    assert.doesNotMatch(err.message, /8123|A4B5|5678|私人内容/);
    return true;
  });
  assert.doesNotMatch(log.mock.calls.at(-1).arguments[0], /8123|A4B5|5678|私人内容/);
});
