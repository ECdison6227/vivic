import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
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

export function observationIds(o) {
  return { runId: o?.runId ?? null, node: o?.node ?? null, snapshotId: o?.snapshot.snapshotId ?? null,
    nativeSnapshotId: o?.nativeSnapshotId ?? null };
}

// Compare the ordered fields used by the guard. Keep collector redactions as
// received. Neither the action payload (in particular set_text) nor images enter here.
export function debugTreeDiff(observed, page) {
  const differences = [];
  const compare = (ref, field, oldValue, newValue) => {
    if (!isDeepStrictEqual(oldValue, newValue))
      differences.push({ ref, field, oldValue: oldValue ?? null, newValue: newValue ?? null });
  };
  for (const field of ['package', 'windowTitle'])
    compare(null, field, observed.snapshot[field], page.snapshot?.[field]);
  if (page.app) {
    compare(null, 'tutorial', observed.tutorial, page.tutorial);
    for (const field of ['semanticOnly', 'dialogWindow', 'keyboardVisible'])
      compare(null, field, Boolean(observed[field]), Boolean(page[field]));
  }
  const before = observed.snapshot.nodes, after = page.snapshot?.nodes ?? [];
  const compareNode = (old, next, ref) => {
    compare(ref, 'index', old?.[0], next?.[0]);
    for (const field of ['ref','parentRef','role','className','text','contentDescription','viewId','bounds','actions'])
      compare(ref, field, old?.[1]?.[field], next?.[1]?.[field]);
    const oldFlags = old?.[1]?.flags, newFlags = next?.[1]?.flags;
    if (oldFlags && newFlags) {
      for (const key of new Set([...Object.keys(oldFlags), ...Object.keys(newFlags)]))
        compare(ref, 'flags.' + key, oldFlags[key], newFlags[key]);
    } else compare(ref, 'flags', oldFlags, newFlags);
  };
  const remaining = Map.groupBy(after.entries(), ([, node]) => node?.ref);
  for (const entry of before.entries()) {
    const ref = entry[1].ref;
    compareNode(entry, remaining.get(ref)?.shift(), ref);
  }
  for (const [ref, entries] of remaining)
    for (const entry of entries) compareNode(undefined, entry, ref);
  return differences;
}

export function writeDebugSnapshot(dir, record) {
  mkdirSync(dir, { mode: 0o700, recursive: true });
  const info = lstatSync(dir);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077) !== 0)
    throw Error('调试目录须由当前用户独占');
  const timestamp = new Date().toISOString();
  const marker = record.kind === 'act-stale-snapshot' ? '-act-stale-snapshot' : '';
  const path = join(dir, timestamp.replaceAll(':', '-') + marker + '-' + randomUUID() + '.json');
  writeFileSync(path, JSON.stringify({ timestamp, ...record }, null, 2), { flag: 'wx', mode: 0o600 });
  return path;
}
