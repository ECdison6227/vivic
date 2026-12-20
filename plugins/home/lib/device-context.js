import { randomUUID } from 'node:crypto';
import { mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fields, invalid } from './protocol.js';

const strings = { city: 60, district: 60, street: 120, localTime: 64, timeZone: 64 };
const numbers = { lat: [-90, 90], lon: [-180, 180], accuracyM: [0, 50000] };
const lists = ['todaySchedule', 'topTodos'];

function clean(value, max) {
  if (typeof value !== 'string' || value.length > max) invalid();
  return value.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').trim();
}

export function updateDeviceContext(p, updatedAtMs, root = process.env.OPENCLAW_STATE_DIR || join(homedir(), '.openclaw')) {
  fields(p, ['precision', ...Object.keys(strings), ...Object.keys(numbers), ...lists]);
  const { precision } = p;
  if (!['precise', 'city', 'off'].includes(precision)) invalid();
  // Replace the whole snapshot, including on a downgrade of location permission.
  const data = { precision, updatedAtMs };
  for (const [name, max] of Object.entries(strings)) {
    if (!Object.hasOwn(p, name)) continue;
    const value = clean(p[name], max);
    if (name === 'street' && precision !== 'precise') continue;
    if (precision === 'off' && ['city', 'district'].includes(name)) continue;
    if (value) data[name] = value;
  }
  for (const [name, [min, max]] of Object.entries(numbers)) {
    if (!Object.hasOwn(p, name)) continue;
    if (!Number.isFinite(p[name]) || p[name] < min || p[name] > max) invalid();
    if (precision === 'precise') data[name] = p[name];
  }
  for (const name of lists) {
    if (!Object.hasOwn(p, name)) continue;
    if (!Array.isArray(p[name]) || p[name].length > 5) invalid();
    data[name] = p[name].map(item => clean(item, 80)).filter(Boolean);
  }

  mkdirSync(root, { recursive: true, mode: 0o700 });
  const file = join(root, 'vivic-device-context.json');
  const tmp = file + '.' + randomUUID();
  try {
    writeFileSync(tmp, JSON.stringify(data), { flag: 'wx', mode: 0o600 });
    renameSync(tmp, file);
  } catch (err) {
    if (err.code !== 'EEXIST') {
      try { unlinkSync(tmp); } catch { /* No temporary file was created. */ }
    }
    throw err;
  }
  return { ok: true, updatedAtMs };
}
