import manifest from '../openclaw.plugin.json' with { type: 'json' };

const DEVICE_ID_RE = /^[0-9a-f]{64}$/;

function normalizeDeviceId(raw) {
  return typeof raw === 'string' ? raw.trim().toLowerCase() : undefined;
}

export function readConfig(raw = {}) {
  const legacyId = raw.users?.find(user => user?.owner === true)?.pairedDeviceId;
  const rawPaired = raw.pairedDeviceId ?? (typeof legacyId === 'string' ? legacyId : undefined);
  const pairedDeviceId = normalizeDeviceId(rawPaired) || undefined;
  const tvs = new Set((raw.tvDeviceIds ?? []).map(id => normalizeDeviceId(id)).filter(Boolean));
  if (pairedDeviceId && tvs.has(pairedDeviceId)) throw Error('主人手机的 pairedDeviceId 不能同时登记为电视');
  const browserHandoffTvIds = new Set((raw.browserHandoffTvIds ?? []).map(id => normalizeDeviceId(id)).filter(Boolean));
  if (pairedDeviceId && browserHandoffTvIds.has(pairedDeviceId)) {
    throw Error('主人手机的 pairedDeviceId 不能同时填入 browserHandoffTvIds');
  }
  const rawCompanions = raw.meetingCompanionDeviceIds ?? [];
  if (!Array.isArray(rawCompanions)) throw Error('meetingCompanionDeviceIds 必须是数组');
  if (rawCompanions.length > 1) throw Error('meetingCompanionDeviceIds 最多只能登记 1 台伴侣手机');
  const meetingCompanions = new Set();
  for (const item of rawCompanions) {
    const id = normalizeDeviceId(item);
    if (!id || !DEVICE_ID_RE.test(id)) throw Error('meetingCompanionDeviceIds 必须为 64 位小写十六进制设备 ID');
    if (!pairedDeviceId) throw Error('配置 meetingCompanionDeviceIds 前必须先配置主人手机 pairedDeviceId');
    if (id === pairedDeviceId) throw Error('meetingCompanionDeviceIds 不能与主人手机 pairedDeviceId 重复');
    if (tvs.has(id)) throw Error('meetingCompanionDeviceIds 不能同时登记为电视');
    if (browserHandoffTvIds.has(id)) throw Error('meetingCompanionDeviceIds 不能同时填入 browserHandoffTvIds');
    meetingCompanions.add(id);
  }
  const serviceAccountPath = raw.push?.fcm?.serviceAccountPath ??
    manifest.configSchema.properties.push.properties.fcm.properties.serviceAccountPath.default;
  return { pairedDeviceId, tvs, serviceAccountPath,
    ...(meetingCompanions.size > 0 && { meetingCompanions }),
    ...(raw.browserCdpPort !== undefined && { browserCdpPort: raw.browserCdpPort }),
    ...(browserHandoffTvIds.size > 0 && { browserHandoffTvIds }),
    ...(raw.browserHandoffAllowRelay === true && { browserHandoffAllowRelay: true }) };
}
