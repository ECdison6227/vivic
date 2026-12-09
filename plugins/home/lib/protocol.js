import { crc32 } from 'node:zlib';

export class HomeError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
export function invalid() { throw new HomeError('INVALID_REQUEST', '家庭消息参数无效'); }
export function forbidden() { throw new HomeError('FORBIDDEN', '当前设备无权执行此操作'); }
export function unavailable() { throw new HomeError('UNAVAILABLE', '暂时无法完成家庭消息操作'); }

export function fields(p, allowed, reject = invalid) {
  if (!p || typeof p !== 'object' || Array.isArray(p) || Object.keys(p).some(k => !allowed.includes(k))) reject();
}
function string(s, max, empty = false) {
  return typeof s === 'string' && s.length <= max && (empty || s.trim().length > 0);
}
export function notification(p, now) {
  fields(p, ['change','key','packageName','appName','postedAt','title','text','masked','isGroup','isMessagingStyle','conversationTitle','category','iconPng']);
  if (typeof p.key !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(p.key))
    throw new HomeError('INVALID', '通知键必须是手机分配的随机 UUID v4');
  if (!['posted','removed'].includes(p.change) ||
      !string(p.packageName, 255) || !/^[A-Za-z]\w*(?:\.[A-Za-z]\w*)*$/.test(p.packageName)) invalid();
  if (p.change === 'removed') return;
  if (!string(p.appName, 256) || !Number.isSafeInteger(p.postedAt) || p.postedAt < 0 || p.postedAt > now + 300_000) invalid();
  if (p.masked !== undefined && typeof p.masked !== 'boolean' || p.isGroup !== undefined && typeof p.isGroup !== 'boolean' ||
      p.isMessagingStyle !== undefined && typeof p.isMessagingStyle !== 'boolean') invalid();
  if (p.masked === true) return;
  if (!string(p.title, 65536, true) || !string(p.text, 65536, true) ||
      p.conversationTitle !== undefined && !string(p.conversationTitle, 4096, true) ||
      p.category !== undefined && !string(p.category, 256, true)) invalid();
}

export function iconBytes(value) {
  if (value === undefined) return;
  if (!string(value, 4 * Math.ceil(65536 / 3)) || value.length % 4 || /[^A-Za-z0-9+/=]/.test(value)) invalid();
  const png = Buffer.from(value, 'base64');
  if (png.length > 65536 || png.toString('base64') !== value || png.length < 45 ||
      !png.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) ||
      png.readUInt32BE(8) !== 13 || png.toString('ascii', 12, 16) !== 'IHDR' ||
      !png.readUInt32BE(16) || !png.readUInt32BE(20)) invalid();
  let hasData = false;
  for (let start = 8; start + 12 <= png.length;) {
    const size = png.readUInt32BE(start);
    if (start + size + 12 > png.length ||
        crc32(png.subarray(start + 4, start + 8 + size)) !== png.readUInt32BE(start + 8 + size)) invalid();
    const type = png.toString('ascii', start + 4, start + 8);
    start += size + 12;
    if (type === 'IDAT' && size > 0) hasData = true;
    if (type === 'IEND' && size === 0 && hasData && start === png.length) return png;
  }
  invalid();
}

export function phoneItem(item) {
  const { id, userId, packageName, appName, postedAt, kind } = item;
  const common = { id, userId, packageName, appName, postedAt, kind };
  if (item.masked) return { ...common, masked: true };
  return { ...common, title: item.title, text: item.body };
}
export function visible(item, user, packages) {
  if (!item || !user || user.role !== 'adult' || user.id !== item.userId ||
      packages.private.has(item.packageName)) return false;
  if (item.kind === 'household') return !packages.chat.has(item.packageName) && packages[item.rule]?.has(item.packageName);
  return item.kind === 'needsConfirm' && item.phoneDeviceId === user.pairedDeviceId && packages.chat.has(item.packageName) &&
    ['familyGroups','familyContacts'].includes(item.rule) && user[item.rule]?.includes(item.match);
}
export function tvItem(item, inbox) {
  const { id, kind, packageName: appPackage, appName, postedAt, title, body } = item;
  return { id, kind, appPackage, appName, appIconRef: inbox.hasIcon(appPackage) ? 'app:' + appPackage : null,
    postedAt, title, body, ...(kind === 'needsConfirm' && { confirm: { id, summary: body } }) };
}

export function caller(client) {
  const internal = client?.internal;
  if (!client?.connId || client.connect?.role !== 'operator' || !internal?.authenticatedOperator ||
      internal.syntheticClient || internal.agentToolCaller || internal.agentRuntimeIdentity || internal.operatorRunAuthority ||
      client.invalidated || client.connectionSignal?.aborted || !client.connect.device?.id) forbidden();
  return client.connect.device.id;
}
