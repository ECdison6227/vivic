import { createServer, request } from 'node:http';
import { connect } from 'node:net';
import { mkdir, lstat, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { PhoneError, requirePhone } from './control.js';

export async function readJson(stream, limit = 16384) {
  const parts = [];
  let size = 0;
  for await (const part of stream) {
    size += part.length;
    requirePhone(size <= limit, '请求过大');
    parts.push(part);
  }
  try { return JSON.parse(Buffer.concat(parts).toString()); }
  catch { throw new PhoneError('请求格式无效'); }
}
export const safeError = error => error instanceof PhoneError ? error.message : '虚拟平板暂不可用';
export function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(JSON.stringify(data));
}

// Both the Gateway computer helper and agent tool loader talk to this single owner.
// The socket only exists in a user-private directory. No device address is configurable on the wire.
export async function listen(socketPath, handle) {
  const dir = dirname(socketPath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const info = await lstat(dir);
  requirePhone(info.isDirectory() && info.uid === process.getuid() && (info.mode & 0o077) === 0, '虚拟平板运行目录需要当前用户独占');
  const old = await lstat(socketPath).catch(e => { if (e.code !== 'ENOENT') throw e; });
  if (old) {
    requirePhone(old.isSocket(), '虚拟平板服务地址被占用');
    await new Promise((resolve, reject) => {
      const s = connect(socketPath);
      s.once('connect', () => { s.destroy(); reject(Error('虚拟平板服务已启动')); });
      s.once('error', e => e.code === 'ECONNREFUSED' ? resolve() : reject(e));
    });
    await unlink(socketPath);
  }
  const server = createServer(async (req, res) => {
    try {
      requirePhone(req.method === 'POST' && req.url === '/');
      const body = await readJson(req, 32768);
      const check = () => requirePhone(!res.destroyed, '调用已中断');
      const result = await handle(body, check);
      check();
      sendJson(res, 200, result);
    } catch (e) { if (!res.destroyed) sendJson(res, 409, { error: safeError(e) }); }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socketPath, resolve); });
  return () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
}

export function localCall(socketPath, body, signal) {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path: '/', method: 'POST', signal, agent: false,
      headers: { 'Content-Type': 'application/json' } }, async res => {
      try {
        const value = await readJson(res, 12 * 1024 * 1024);
        if (res.statusCode !== 200) throw new PhoneError(value.error || '虚拟平板请求失败');
        resolve(value);
      } catch (e) { reject(e); }
    });
    req.on('error', () => reject(new PhoneError('虚拟平板服务未连接或请求已中断')));
    req.end(JSON.stringify(body));
  });
}

export function handleLocal(phone, b, check) {
  const { ctx, taskId, executionId, params, binding } = b;
  check();
  switch (b.method) {
    case 'task':
      requirePhone(ctx?.sessionKey && ctx.sessionId, '缺少原对话身份');
      return phone.taskAction(ctx, params, check);
    case 'grant': return phone.grantWindow(ctx, taskId);
    case 'bind': return phone.bindWindow(params.windowRef, ctx?.sessionKey);
    case 'snapshot':
      phone.checkBinding(binding);
      return phone.snapshot(binding.ctx, binding.taskId, executionId, params, check);
    case 'act':
      phone.checkBinding(binding);
      return phone.act(binding.ctx, binding.taskId, executionId, params, check);
    case 'close': phone.closeExec(executionId); return {};
    default: throw new PhoneError('虚拟平板请求无效');
  }
}
