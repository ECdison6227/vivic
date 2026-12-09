import manifest from '../openclaw.plugin.json' with { type: 'json' };

export function readConfig(raw = {}) {
  const byUser = new Map(), byPhone = new Map();
  const tvs = new Set(raw.tvDeviceIds ?? []);
  const sessionIds = new Set();
  let ownerId;
  for (const user of raw.users ?? []) {
    if (byUser.has(user.id) || byPhone.has(user.pairedDeviceId) || tvs.has(user.pairedDeviceId))
      throw Error('家庭成员和电视的设备登记有重复');
    const normalized = user.id.toLowerCase();
    if (user.id !== user.id.trim() || /[:\p{Cc}]/u.test(user.id) || sessionIds.has(normalized))
      throw Error('家庭用户编号在电视会话中必须唯一且不含冒号或控制字符');
    sessionIds.add(normalized);
    if (user.owner) {
      if (ownerId || user.role !== 'adult' || !user.pairedDeviceId) throw Error('主人须是唯一一位已登记手机的成年人');
      ownerId = user.pairedDeviceId;
    }
    byUser.set(user.id, user);
    if (user.pairedDeviceId) byPhone.set(user.pairedDeviceId, user);
  }
  const defaults = manifest.configSchema.properties.packages.properties;
  const packages = Object.fromEntries(Object.entries(defaults).map(([kind, schema]) =>
    [kind, new Set(raw.packages?.[kind] ?? schema.default)]));
  const serviceAccountPath = raw.push?.fcm?.serviceAccountPath ??
    manifest.configSchema.properties.push.properties.fcm.properties.serviceAccountPath.default;
  return { byUser, byPhone, ownerId, tvs, packages, serviceAccountPath };
}
