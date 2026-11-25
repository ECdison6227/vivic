import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { PhoneError } from './errors.js';

export const activationVersion = 3;
export const activationNotice = '虚拟平板供本网关所有者使用。首次启用时优先绑定个人身份，没有个人身份时绑定网关所有者身份。启用后将安装 Vivic 安卓 App，开启无障碍控制，并向本网关配对这台专用平板。在虚拟平板上登录第三方账号可能触发平台风控，导致登录受限，甚至封号。能否与真手机同时在线由第三方平台决定，请自行判断是否启用。';

export const gatewayOwner = 'gateway-owner';
export function ownerKey(profile, channel = 'webchat', account = '') {
  if (typeof profile !== 'string' || !profile.trim()) throw new PhoneError('无法核验所有者账户');
  // Keep existing gateway profile receipts byte-for-byte compatible. Other channels have their own ID namespaces.
  const key = channel === 'webchat' ? profile : '\0' + JSON.stringify([channel, account, profile]);
  return createHash('sha256').update(key).digest('hex');
}
export const gatewayOwnerKey = ownerKey(gatewayOwner);

export function toolIdentity(ctx) {
  return { sessionKey: ctx.sessionKey, sessionId: ctx.sessionId, runId: ctx.runId, senderIsOwner: ctx.senderIsOwner === true,
    messageChannel: ctx.messageChannel ?? null, agentAccountId: ctx.agentAccountId, requesterSenderId: ctx.requesterSenderId };
}

export function resolveOwner(bound, { senderIsOwner, requesterSenderId, messageChannel, agentAccountId }) {
  const personal = typeof requesterSenderId === 'string' && requesterSenderId.trim() && requesterSenderId !== gatewayOwner
    ? ownerKey(requesterSenderId, messageChannel, agentAccountId) : undefined;
  if (senderIsOwner === true) return bound ?? personal ?? gatewayOwnerKey;
  if (personal && personal === bound) return bound;
}

export class TabletActivation {
  constructor(directory) {
    this.directory = directory;
    this.file = join(directory, 'vivic-tablet-agent.activation-v' + activationVersion);
    this.binding = join(directory, 'owner');
    this.confirmed = lstatSync(this.file, { throwIfNoEntry: false })?.isFile() === true;
    try { this.ownerId = readFileSync(this.binding, 'utf8'); }
    catch (e) { if (e.code !== 'ENOENT' || this.confirmed) throw e; }
    if (!this.ownerId && ['android', 'tablet-node.json'].some(name => lstatSync(join(directory, name), { throwIfNoEntry: false })))
      throw new PhoneError('已有平板数据缺少所有者绑定，已停止启用');
    if (this.ownerId !== undefined && !/^[0-9a-f]{64}$/.test(this.ownerId)) throw new PhoneError('虚拟平板所有者记录损坏');
  }
  bind(owner) {
    if (!/^[a-f0-9]{64}$/.test(owner)) throw new PhoneError('缺少虚拟平板所有者身份');
    mkdirSync(this.directory, { mode: 0o700, recursive: true });
    try { writeFileSync(this.binding, owner, { flag: 'wx', mode: 0o600 }); }
    catch (e) { if (e.code !== 'EEXIST') throw e; }
    // Competing confirmations cannot overwrite or take over an existing receipt.
    const saved = readFileSync(this.binding, 'utf8');
    if (saved !== owner) throw new PhoneError('虚拟平板所有者记录与当前账户不匹配');
    this.ownerId = saved;
  }
  confirm() {
    if (this.confirmed) return;
    if (!this.ownerId) throw new PhoneError('缺少虚拟平板所有者身份');
    writeFileSync(this.file, '', { flag: 'wx', mode: 0o600 });
    this.confirmed = true;
  }
}
