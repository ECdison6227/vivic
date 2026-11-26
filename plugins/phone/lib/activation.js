import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { PhoneError } from './errors.js';

export const activationVersion = 3;
export const activationNotice = '虚拟平板供本网关所有者使用。首次启用时优先绑定个人身份，没有个人身份时绑定网关所有者身份。启用后将安装 Vivic 安卓 App，开启无障碍控制，并向本网关配对这台专用平板。在虚拟平板上登录第三方账号可能触发平台风控，导致登录受限，甚至封号。能否与真手机同时在线由第三方平台决定，请自行判断是否启用。';

export const gatewayOwner = 'gateway-owner';
export function isHumanOperator(client) {
  const internal = client?.internal;
  return Boolean(client?.connId && client.connect?.role === 'operator' && internal?.authenticatedOperator === true &&
    !client.invalidated && !client.connectionSignal?.aborted && !internal.syntheticClient && !internal.agentRuntimeIdentity &&
    !internal.agentToolCaller && !internal.operatorRunAuthority);
}

export function ownerKey(profile, channel = 'webchat', account = '') {
  if (typeof profile !== 'string' || !profile.trim()) throw new PhoneError('无法核验所有者账户');
  // Keep existing gateway profile receipts byte-for-byte compatible. Other channels have their own ID namespaces.
  const key = channel === 'webchat' ? profile : '\0' + JSON.stringify([channel, account, profile]);
  return createHash('sha256').update(key).digest('hex');
}
export const gatewayOwnerKey = ownerKey(gatewayOwner);

// For webchat, chat.send may supply the connect client ID as SenderId. These
// protocol IDs identify software shared by many people, including paired phones.
const gatewayClientIds = new Set([
  'webchat-ui', 'openclaw-control-ui', 'openclaw-browser-copilot', 'openclaw-tui', 'webchat', 'cli', 'gateway-client',
  'openclaw-macos', 'openclaw-linux', 'openclaw-ios', 'openclaw-watchos', 'openclaw-android', 'node-host',
  'openclaw-worker', 'test', 'fingerprint', 'openclaw-probe',
]);

export const isGatewayClientSender = (channel, id) => (!channel || channel === 'webchat') && gatewayClientIds.has(id);
export function toolIdentity(ctx) {
  const transportSender = isGatewayClientSender(ctx.messageChannel, ctx.requesterSenderId);
  return { sessionKey: ctx.sessionKey, sessionId: ctx.sessionId, runId: ctx.runId, chatType: ctx.chatType, senderIsOwner: ctx.senderIsOwner === true,
    messageChannel: ctx.messageChannel ?? null, agentAccountId: ctx.agentAccountId, requesterSenderId: transportSender ? undefined : ctx.requesterSenderId };
}

export function resolveOwner(bound, { senderIsOwner, requesterSenderId, messageChannel, agentAccountId }) {
  const personal = typeof requesterSenderId === 'string' && requesterSenderId.trim() && requesterSenderId !== gatewayOwner
    ? ownerKey(requesterSenderId, messageChannel, agentAccountId) : undefined;
  if (senderIsOwner === true) return bound ?? personal ?? gatewayOwnerKey;
  if (personal && personal === bound) return bound;
}

const validOwner = value => typeof value === 'string' && value.length === 64 && /^[a-f0-9]+$/.test(value);
const stat = file => fs.lstatSync(file, { throwIfNoEntry: false });

function readRecord(file) {
  const entry = stat(file);
  if (!entry) return;
  if (!entry.isFile()) throw new PhoneError('虚拟平板启用记录不是普通文件');
  return fs.readFileSync(file, 'utf8');
}

// Darwin open(2), <sys/fcntl.h>. Node accepts numeric flags but does not export O_EXLOCK.
// Lock the directory inode itself: concurrent repair and rename are serialized, and the
// kernel releases the lock on crash. The dedicated emulator already requires macOS.
function withRecordLock(directory, work) {
  if (process.platform !== 'darwin') throw new PhoneError('虚拟平板所有者记录需要 macOS 文件锁');
  const O_EXLOCK = 0x20;
  const fd = fs.openSync(directory, fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW | O_EXLOCK);
  try { return work(fd); }
  finally { fs.closeSync(fd); }
}

function commitRecord(file, value, directoryFd) {
  // Only the process holding the directory lock can use or recover this staging name.
  const tmp = file + '.tmp';
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, value);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    if (readRecord(tmp) !== value) throw new PhoneError('虚拟平板启用记录写入校验失败');
    fs.renameSync(tmp, file);
    fs.fsyncSync(directoryFd);
  } finally {
    if (stat(tmp)) fs.unlinkSync(tmp);
  }
}

export class TabletActivation {
  constructor(directory) {
    this.directory = directory;
    this.file = join(directory, 'vivic-tablet-agent.activation-v' + activationVersion);
    this.binding = join(directory, 'owner');
    this.confirmed = false;
    if (stat(directory)) withRecordLock(directory, fd => this.readRecords(fd));
  }
  readRecords(fd) {
    const owner = readRecord(this.binding), marker = readRecord(this.file);
    const bound = validOwner(owner);
    const obsolete = [];
    if (!bound || (marker !== undefined && marker !== '')) {
      if (['android', 'tablet-node.json'].some(name => stat(join(this.directory, name))))
        throw new PhoneError('已有平板数据的所有者或启用记录缺失或损坏，已停止启用');
      if (!bound && owner !== undefined) obsolete.push(this.binding);
      if (marker !== undefined) obsolete.push(this.file);
    }
    for (const file of [this.binding + '.tmp', this.file + '.tmp']) {
      const entry = stat(file);
      if (entry && !entry.isFile()) throw new PhoneError('虚拟平板临时记录不是普通文件');
      if (entry) obsolete.push(file);
    }
    for (const file of obsolete) fs.unlinkSync(file);
    if (obsolete.length) fs.fsyncSync(fd);
    this.ownerId = bound ? owner : undefined;
    this.confirmed = bound && marker === '';
  }
  bind(owner) {
    if (!validOwner(owner)) throw new PhoneError('缺少虚拟平板所有者身份');
    fs.mkdirSync(this.directory, { mode: 0o700, recursive: true });
    withRecordLock(this.directory, fd => {
      this.readRecords(fd);
      if (this.ownerId && this.ownerId !== owner) throw new PhoneError('虚拟平板所有者记录与当前账户不匹配');
      if (!this.ownerId) commitRecord(this.binding, owner, fd);
      else fs.fsyncSync(fd);
      this.ownerId = owner;
    });
  }
  confirm() {
    const owner = this.ownerId;
    if (!owner) throw new PhoneError('缺少虚拟平板所有者身份');
    withRecordLock(this.directory, fd => {
      this.readRecords(fd);
      if (this.ownerId !== owner) throw new PhoneError('虚拟平板所有者记录与当前账户不匹配');
      if (!this.confirmed) commitRecord(this.file, '', fd);
      else fs.fsyncSync(fd);
      this.confirmed = true;
    });
  }
}
