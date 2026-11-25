import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { tabletCommands } from './node-policy.js';
import { PhoneError } from './control.js';

const mobile = ['mobile.ui.observe', 'mobile.ui.act'];
export const validId = id => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id);
export const eligible = n => validId(n?.nodeId) && n.connected === true && /^android/i.test(n.platform) &&
  n.caps?.includes('mobileUI') && mobile.every(c => n.commands?.includes(c));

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
  async enroll(device, rpc, check) {
    const signal = AbortSignal.any([device.life.signal, AbortSignal.timeout(100000)]);
    const call = async (method, params) => {
      check(); signal.throwIfAborted();
      const r = await rpc(method, params);
      if (!r.ok) throw new PhoneError('网关未完成 ' + method + '，请使用有配对权限的原用户连接重试');
      check(); signal.throwIfAborted();
      return r.payload;
    };
    const wait = () => pause(500, undefined, { signal });
    if (!this.record.nodeId) {
      const url = (device.tls ? 'wss' : 'ws') + '://127.0.0.1:' + device.gatewayPort;
      if (this.record.setupId) {
        const r = await call('device.pair.setupStatus', { setupId: this.record.setupId });
        if (r.completion?.setupId === this.record.setupId && validId(r.completion.deviceId)) this.save({ nodeId: r.completion.deviceId });
      }
      if (!this.record.nodeId) {
        const setup = await call('device.pair.setupCode', { publicUrl: url, includeQr: false, bootstrapProfile: 'limited' });
        const ticket = JSON.parse(Buffer.from(setup.setupCode, 'base64url').toString());
        if (!setup.setupId || !(setup.expiresAtMs > Date.now()) || ticket.url !== url ||
            typeof ticket.bootstrapToken !== 'string' || !/^[\w.-]+$/.test(ticket.bootstrapToken)) throw new PhoneError('网关返回的设置码无效');
        this.save({ setupId: setup.setupId, expiresAtMs: setup.expiresAtMs });
        await device.connectApp(ticket.bootstrapToken);
      }
      while (!this.record.nodeId) {
        const { completion } = await call('device.pair.setupStatus', { setupId: this.record.setupId });
        if (completion?.setupId === this.record.setupId && validId(completion.deviceId)) {
          this.save({ nodeId: completion.deviceId }); break;
        }
        if (Date.now() >= this.record.expiresAtMs) throw new PhoneError('设置码已过期，请重试启用');
        await wait();
      }
    }
    const id = this.record.nodeId;
    check(); signal.throwIfAborted();
    device.nodeId = id;
    await device.enableControl();
    for (;;) {
      const pairing = await call('node.pair.list', {});
      const pending = pairing.pending?.find(n => n.nodeId === id);
      const baseline = pairing.paired?.find(n => n.nodeId === id);
      if ([...(baseline?.commands ?? []), ...(pending?.commands ?? [])].some(c => !tabletCommands.includes(c)))
        throw new PhoneError('配对请求包含首次启用以外的能力');
      if (pending) {
        if (!baseline || !pending.requestId || !mobile.every(c => pending.commands?.includes(c)) ||
            !pending.commands.every(c => mobile.includes(c) || baseline.commands?.includes(c)) ||
            !pending.caps?.every(c => c === 'mobileUI' || baseline.caps?.includes(c)) ||
            Object.entries(pending.permissions || {}).some(([key, value]) => value && !baseline.permissions?.[key]))
          throw new PhoneError('配对请求包含首次启用以外的能力');
        await call('node.pair.approve', { requestId: pending.requestId });
      } else if (mobile.every(c => baseline?.commands?.includes(c))) {
        const list = await call('node.list', {});
        if (list.nodes?.some(n => n.nodeId === id && eligible(n))) {
          await device.quietUpdates(call, check);
          return;
        }
      }
      await wait();
    }
  }
}
