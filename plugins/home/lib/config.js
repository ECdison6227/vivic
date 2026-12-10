import manifest from '../openclaw.plugin.json' with { type: 'json' };

export function readConfig(raw = {}) {
  // 旧版配置原样保留，升级和换回旧版都不用改配置文件。
  const owner = raw.users?.find(user => user.owner);
  const pairedDeviceId = raw.pairedDeviceId ?? owner?.pairedDeviceId;
  const notificationGroups = raw.notificationGroups ?? owner?.familyGroups ?? [];
  const notificationContacts = raw.notificationContacts ?? owner?.familyContacts ?? [];
  const tvs = new Set(raw.tvDeviceIds ?? []);
  if (tvs.has(pairedDeviceId)) throw Error('主人手机的 pairedDeviceId 不能同时登记为电视');
  const defaults = manifest.configSchema.properties.packages.properties;
  const packages = Object.fromEntries(Object.entries(defaults).map(([kind, schema]) =>
    [kind, new Set(raw.packages?.[kind] ?? schema.default)]));
  const serviceAccountPath = raw.push?.fcm?.serviceAccountPath ??
    manifest.configSchema.properties.push.properties.fcm.properties.serviceAccountPath.default;
  return { pairedDeviceId, notificationGroups, notificationContacts, tvs, packages, serviceAccountPath };
}
