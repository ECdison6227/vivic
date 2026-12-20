import manifest from '../openclaw.plugin.json' with { type: 'json' };

export function readConfig(raw = {}) {
  const legacyId = raw.users?.find(user => user?.owner === true)?.pairedDeviceId;
  const pairedDeviceId = raw.pairedDeviceId ?? (typeof legacyId === 'string' ? legacyId : undefined);
  const tvs = new Set(raw.tvDeviceIds ?? []);
  if (tvs.has(pairedDeviceId)) throw Error('主人手机的 pairedDeviceId 不能同时登记为电视');
  const browserHandoffTvIds = new Set((raw.browserHandoffTvIds ?? []).map(id => String(id).toLowerCase()));
  if (pairedDeviceId && browserHandoffTvIds.has(pairedDeviceId.toLowerCase())) {
    throw Error('主人手机的 pairedDeviceId 不能同时填入 browserHandoffTvIds');
  }
  const serviceAccountPath = raw.push?.fcm?.serviceAccountPath ??
    manifest.configSchema.properties.push.properties.fcm.properties.serviceAccountPath.default;
  return { pairedDeviceId, tvs, serviceAccountPath,
    ...(raw.browserCdpPort !== undefined && { browserCdpPort: raw.browserCdpPort }),
    ...(browserHandoffTvIds.size > 0 && { browserHandoffTvIds }),
    ...(raw.browserHandoffAllowRelay === true && { browserHandoffAllowRelay: true }) };
}
