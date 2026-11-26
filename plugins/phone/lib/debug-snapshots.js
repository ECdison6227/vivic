import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { targetOf } from './screen.js';

// Describe the selected element, never copy set_text input or private control tokens.
export function debugTarget(action, snapshot, raw) {
  if (!action) return null;
  const resolved = snapshot && targetOf(action, snapshot);
  const nodes = raw?.snapshotId === snapshot?.snapshotId && Array.isArray(raw?.nodes) ? raw.nodes : snapshot?.nodes;
  const requested = action.ref ? nodes?.filter(n => n.ref === action.ref) : undefined;
  return {
    type: action.type, ref: action.ref, x: action.x, y: action.y, name: action.name,
    snapshotId: snapshot?.snapshotId ?? null, requestedNode: requested?.length === 1 ? requested[0] : null,
    resolvedNode: resolved ? nodes.find(n => n.ref === resolved.ref) : null,
  };
}

export function writeDebugSnapshot(dir, record) {
  mkdirSync(dir, { mode: 0o700, recursive: true });
  const info = lstatSync(dir);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077) !== 0)
    throw Error('调试目录须由当前用户独占');
  const timestamp = new Date().toISOString();
  const path = join(dir, timestamp.replaceAll(':', '-') + '-' + randomUUID() + '.json');
  writeFileSync(path, JSON.stringify({ timestamp, ...record }, null, 2), { flag: 'wx', mode: 0o600 });
  return path;
}
