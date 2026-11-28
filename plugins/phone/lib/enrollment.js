import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { digest } from './screen.js';
import { disabledControl } from './android-profile.js';
import { tabletCommands } from './node-policy.js';
import { PhoneError } from './errors.js';

const mobile = ['mobile.ui.observe', 'mobile.ui.act'];
async function appConnectionDetail(device, check, lifetime) {
  const signal = AbortSignal.any([lifetime, AbortSignal.timeout(3000)]);
  let error;
  // Missing, incomplete or unreadable guest diagnostics must preserve the original timeout.
  try { error = await device.connectionError?.(check, signal); } catch {}
  check();
  lifetime.throwIfAborted();
  return error ? '；安卓 App 连接错误：' + error : '';
}
export const validId = id => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id);
export const eligible = n => validId(n?.nodeId) && n.connected === true && /^android/i.test(n.platform) &&
  n.caps?.includes('mobileUI') && mobile.every(c => n.commands?.includes(c));

function missingCapability(node) {
  if (!node) return '网关目录未见绑定节点，尚未连接或未批准';
  if (node.approvalState === 'pending-reapproval') return '节点能力更新尚未批准';
  if (node.approvalState !== 'approved' || node.paired === false) return '节点尚未批准';
  if (!node.connected) return '节点已批准，目前未连接';
  if (!/^android/i.test(node.platform)) return '绑定节点未宣告安卓平台';
  const missing = mobile.filter(command => !node.commands?.includes(command));
  if (!node.caps?.includes('mobileUI')) missing.unshift('mobileUI');
  if (missing.length) return '已连接，网关命令清单尚未宣告 ' + missing.join('、');
}

// The live catalog projects the commands this connection can invoke. An Android
// connect receipt or commands saved for an offline pairing cannot establish readiness.
export async function waitForMobileCommands(device, rpc, check, {
  signal = device.life.signal, reconcile, timeoutMs = 90000, intervalMs = 1000,
} = {}) {
  const lifetime = AbortSignal.any([signal, device.life.signal]);
  const timeout = AbortSignal.timeout(timeoutMs);
  const poll = AbortSignal.any([lifetime, timeout]);
  const current = () => { check(); poll.throwIfAborted(); };
  const lookup = async (method, params) => {
    current();
    const r = await rpc(method, params, poll);
    current();
    if (!r.ok) throw new PhoneError('无法读取 ' + method, { cause: r.error });
    return r.payload;
  };
  const readControl = async (guard, signal) => {
    try { return await device.accessibilityStatus(guard, signal); }
    catch { guard(); return '无法读取安卓无障碍开关'; }
  };
  const id = device.nodeId;
  if (!validId(id)) throw new PhoneError('缺少专用节点的完整配对 ID');
  let reason = '尚未取得网关命令清单', previous, lastLog = 0;
  let repaired = false, nextControlCheck = 0;
  const start = Date.now();
  try {
    for (;;) {
      try {
        reason = await reconcile?.(lookup);
        if (!reason) {
          const list = await lookup('node.list', {});
          reason = missingCapability(list.nodes?.find(n => n.nodeId === id));
        }
        if (!reason) {
          console.info('[vivic-phone] 专用节点 ' + id + ' 已批准并宣告 mobile.ui.observe/act，等待 ' + (Date.now() - start) + ' ms');
          return;
        }
      } catch (error) {
        check(); poll.throwIfAborted();
        const cause = error?.cause ?? error;
        if (!cause.retryable && !['timeout', 'closed'].includes(cause.kind) &&
            (cause.gatewayCode ?? cause.code) !== 'UNAVAILABLE') throw error;
        reason = '网关暂时无法提供节点清单';
      }
      if (device.enrolled === true && !repaired && Date.now() >= nextControlCheck) {
        const guardRepair = () => {
          current();
          if (device.enrolled !== true || device.nodeId !== id) throw new PhoneError('专用平板的启用授权或节点已改变');
        };
        guardRepair();
        const status = await readControl(guardRepair, poll);
        guardRepair();
        nextControlCheck = Date.now() + 5000;
        if (Object.values(disabledControl).includes(status)) {
          // enableControl relaunches the app. Repeating it while the service is
          // binding would keep the node from ever publishing its commands.
          repaired = true;
          console.info('[vivic-phone] ' + status + '，正在按已确认授权恢复专用平板无障碍并重连');
          await device.enableControl(guardRepair, poll);
          guardRepair();
        }
      }
      if (reason !== previous || Date.now() - lastLog >= 15000) {
        console.info('[vivic-phone] 等待专用节点 ' + id + '：' + reason);
        previous = reason;
        lastLog = Date.now();
      }
      await pause(intervalMs, undefined, { signal: poll });
    }
  } catch (error) {
    check(); lifetime.throwIfAborted();
    if (!timeout.aborted) throw error;
    const accessibility = await readControl(check, lifetime);
    const connection = await appConnectionDetail(device, check, lifetime);
    const message = '等待专用节点移动命令超时（' + timeoutMs / 1000 + ' 秒）：' +
      (reason ?? previous ?? '尚未取得网关命令清单') + '；' + (repaired ? '已尝试恢复无障碍；' : '') + accessibility + connection +
      (device.tls && device.enrolled && reason === '节点已批准，目前未连接'
        ? '。若原平板使用明文配对，请核对网关证书和端口后重试；仍无法连接时，停止网关，移走并备份状态目录中的 vivic-phone/owner-bound，重启后由主人重新确认启用一台空白平板'
        : '');
    console.warn('[vivic-phone] ' + message);
    throw new PhoneError(message);
  }
}

export class Enrollment {
  constructor(directory) {
    this.file = join(directory, 'tablet-node.json');
    try { this.record = JSON.parse(readFileSync(this.file, 'utf8')); }
    catch (e) { if (e.code !== 'ENOENT') throw e; this.record = {}; }
    if (this.record.nodeId && !validId(this.record.nodeId)) throw new PhoneError('专用节点绑定无效');
  }
  save(record) {
    const tmp = this.file + '.' + randomUUID();
    writeFileSync(tmp, JSON.stringify(record), { flag: 'wx', mode: 0o600 });
    renameSync(tmp, this.file);
    this.record = record;
  }
  async ensureNodeOnly(rpc, check, signal) {
    if (this.record.nodeOnly === true) return;
    const id = this.record.nodeId;
    const current = () => { check(); signal.throwIfAborted(); };
    current();
    if (!validId(id)) throw new PhoneError('缺少专用节点的完整配对 ID');
    const list = await rpc('device.pair.list', {}, signal);
    current();
    const tokens = list.ok && list.payload?.paired?.find(d => d.deviceId === id)?.tokens;
    if (!Array.isArray(tokens) || !tokens.some(t => t?.role === 'node' && !t.revokedAtMs))
      throw new PhoneError('网关未能核实专用平板的节点令牌');
    if (tokens.some(t => t.role === 'operator' && !t.revokedAtMs)) {
      const result = await rpc('device.token.revoke', { deviceId: id, role: 'operator' }, signal);
      current();
      if (!result.ok || result.payload?.deviceId !== id || result.payload.role !== 'operator' || !(result.payload.revokedAtMs > 0))
        throw new PhoneError('网关未确认撤销专用平板的操作者令牌');
    }
    this.save({ nodeId: id, nodeOnly: true });
  }
  async bindIdentity(device, rpc, check, taskSignal) {
    const timeout = AbortSignal.timeout(100000);
    const signal = AbortSignal.any([taskSignal, device.life.signal, timeout]);
    const call = async (method, params) => {
      check(); signal.throwIfAborted();
      const r = await rpc(method, params, signal);
      if (!r.ok) throw new PhoneError('网关未完成 ' + method + '，请使用有配对权限的原用户连接重试');
      check(); signal.throwIfAborted();
      return r.payload;
    };
    const wait = () => pause(500, undefined, { signal });
    try {
      const { url, tlsFingerprint } = device.link.connection;
      if (this.record.setupId) {
        const r = await call('device.pair.setupStatus', { setupId: this.record.setupId });
        if (r.completion?.setupId === this.record.setupId && validId(r.completion.deviceId)) this.save({ nodeId: r.completion.deviceId });
      }
      if (!this.record.nodeId) {
        // Stock OpenClaw accepts the node-only bootstrap handoff from node-host,
        // not openclaw-android. The relay withholds the live operator bearer.
        const setup = await call('device.pair.setupCode', { publicUrl: url, includeQr: false, bootstrapProfile: 'limited' });
        const ticket = JSON.parse(Buffer.from(setup.setupCode, 'base64url').toString());
        if (!setup.setupId || !(setup.expiresAtMs > Date.now()) || ticket.url !== url ||
            typeof ticket.bootstrapToken !== 'string' || !/^[\w.-]+$/.test(ticket.bootstrapToken)) throw new PhoneError('网关返回的设置码无效');
        // With an explicit publicUrl OpenClaw omits the local pin. The verified
        // relay connection supplies it to the guest for both enrollment and reconnect.
        if ((device.tls && !validId(tlsFingerprint)) || (ticket.tlsFingerprint !== undefined &&
            (typeof ticket.tlsFingerprint !== 'string' || ticket.tlsFingerprint.replaceAll(':', '').toLowerCase() !== tlsFingerprint)))
          throw new PhoneError('配对证书指纹与专用平板连接不匹配，请核对运行中的网关证书后重试');
        this.save({ setupId: setup.setupId, expiresAtMs: setup.expiresAtMs });
        device.linkTicket = { hash: digest(ticket.bootstrapToken), expiresAtMs: setup.expiresAtMs };
        await device.connectApp(ticket.bootstrapToken, check, signal);
      }
      while (!this.record.nodeId) {
        const { completion } = await call('device.pair.setupStatus', { setupId: this.record.setupId });
        if (completion?.setupId === this.record.setupId && validId(completion.deviceId)) {
          this.save({ nodeId: completion.deviceId }); break;
        }
        if (Date.now() >= this.record.expiresAtMs) throw new PhoneError('设置码已过期，请重试启用');
        await wait();
      }
    } catch (error) {
      check(); taskSignal.throwIfAborted(); device.life.signal.throwIfAborted();
      if (!timeout.aborted) throw error;
      const connection = await appConnectionDetail(device, check, AbortSignal.any([taskSignal, device.life.signal]));
      const message = '等待专用节点配对超时：网关尚未返回已批准的设备身份' + connection;
      console.warn('[vivic-phone] ' + message);
      throw new PhoneError(message);
    } finally { delete device.linkTicket; }
  }
  async enroll(device, rpc, check, taskSignal = device.life.signal) {
    if (!this.record.nodeId) await this.bindIdentity(device, rpc, check, taskSignal);
    await this.ensureNodeOnly(rpc, check, AbortSignal.any([taskSignal, device.life.signal]));
    const id = this.record.nodeId;
    check(); taskSignal.throwIfAborted(); device.life.signal.throwIfAborted();
    device.nodeId = id;
    await device.enableControl(check, AbortSignal.any([taskSignal, device.life.signal]));
    const reconcile = async lookup => {
      const pairing = await lookup('node.pair.list', {});
      const pending = pairing.pending?.find(n => n.nodeId === id);
      const baseline = pairing.paired?.find(n => n.nodeId === id);
      if ([...(baseline?.commands ?? []), ...(pending?.commands ?? [])].some(c => !tabletCommands.includes(c)))
        throw new PhoneError('配对请求包含首次启用以外的能力');
      // A setup receipt can precede the node-role approval record. No approval
      // is allowed until its existing capability and permission baseline is visible.
      if (!baseline) return '节点尚未批准';
      if (pending) {
        if (!pending.requestId ||
            !pending.commands?.every(c => mobile.includes(c) || baseline.commands?.includes(c)) ||
            !pending.caps?.every(c => c === 'mobileUI' || baseline.caps?.includes(c)) ||
            Object.entries(pending.permissions || {}).some(([key, value]) => value && !baseline.permissions?.[key]))
          throw new PhoneError('配对请求包含首次启用以外的能力');
        if (!mobile.every(c => pending.commands.includes(c))) return '待批准节点尚未宣告完整的 mobile.ui.observe/act';
        await lookup('node.pair.approve', { requestId: pending.requestId });
        return '等待节点能力更新批准生效';
      }
      const missing = mobile.filter(c => !baseline.commands?.includes(c));
      if (missing.length) return '已批准清单仍缺少 ' + missing.join('、');
    };
    await waitForMobileCommands(device, rpc, check, { signal: taskSignal, reconcile });
    check(); taskSignal.throwIfAborted();
    await device.quietUpdates(async (method, params) => {
      const r = await rpc(method, params, taskSignal);
      check();
      return r.payload;
    }, check);
  }
}
