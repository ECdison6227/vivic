// Android's active accessibility root can describe only one pane of Settings.
// The window probe exports geometry, input flags and classified uptime labels.
// It never supplies an actionable ref, screenshot, or arbitrary text.
const same = (a, b) => a?.length === 4 && a.every((value, i) => value === b[i]);
const contains = (a, b) => a[0] <= b[0] && a[1] <= b[1] && a[2] >= b[2] && a[3] >= b[3];
const overlaps = (a, b) => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];
const positive = b => Array.isArray(b) && b.length === 4 && b.every(Number.isSafeInteger) && b[0] < b[2] && b[1] < b[3];
export const isUptimeTitle = n => n.viewId === 'android:id/title' && ['正常运行时间', 'Up time'].includes(n.text);

export function elapsedSeconds(value) {
  if (typeof value === 'string' && /^(?:\d{1,6}:)?[0-5]\d:[0-5]\d$/u.test(value))
    return value.split(':').reduce((seconds, part) => seconds * 60 + Number(part), 0);
}

export function verifySettingsUptime(read, pane, snapshot) {
  if (!Number.isSafeInteger(read?.windowId) || read.windowId < 0 || !Number.isSafeInteger(read.elapsed) ||
      !Array.isArray(read.nodes) || !read.nodes.length || read.nodes.length > 512 || !same(read.nodes[0].bounds, pane)) return;
  const nodes = read.nodes;
  if (!nodes.every((n, i) => Number.isInteger(n.parent) && (i ? n.parent >= 0 && n.parent < i : n.parent === -1) &&
      Array.isArray(n.bounds) && n.bounds.length === 4 && n.bounds.every(Number.isSafeInteger) &&
      typeof n.visible === 'boolean' && typeof n.input === 'boolean' && typeof n.scroll === 'boolean')) return;
  const titles = nodes.filter(n => n.visible && n.kind === 'title');
  if (titles.length !== 1 || titles[0].parent < 0 || titles[0].input || titles[0].scroll) return;
  const values = nodes.filter(n => n.visible && n.parent === titles[0].parent && n.kind === 'duration');
  if (values.length !== 1) return;
  const value = values[0], bounds = value.bounds;
  if (value.input || value.scroll || !positive(bounds) || !contains(pane, bounds) ||
      !Number.isSafeInteger(value.seconds) || value.seconds < 0 || Math.abs(value.seconds - read.elapsed) > 2) return;
  const ancestors = new Set();
  for (let i = value.parent; i >= 0; i = nodes[i].parent) {
    const n = nodes[i];
    if (n.input || !n.visible || !contains(n.bounds, bounds)) return;
    ancestors.add(i);
  }
  // A scroll-only ancestor belongs to the separate pane. A clickable row,
  // overlapping switch, coincident sibling or a second drawing owner does not.
  if (nodes.some((n, i) => n !== value && !ancestors.has(i) && n.visible && positive(n.bounds) && overlaps(n.bounds, bounds))) return;
  const proof = { windowId: read.windowId, bounds, pane };
  if (!snapshot) return read.active ? undefined : proof;
  if (read.active !== true || snapshot.package !== 'com.android.settings' || snapshot.windowTitle !== read.title) return;
  // Bind the independently verified active window value to exactly one ref
  // in the paired node's tree. The adjacent pane never grants a ref.
  const at = box => snapshot.nodes.filter(n => same(n.bounds, box));
  const [summary, another] = at(bounds);
  if (!summary || another || !summary.parentRef || summary.role !== 'text' || summary.viewId !== 'android:id/summary' ||
      snapshot.nodes.filter(n => n.ref === summary.ref).length !== 1 ||
      (summary.contentDescription && summary.contentDescription !== summary.text)) return;
  const seconds = elapsedSeconds(summary.text);
  if (seconds === undefined || Math.abs(seconds - read.elapsed) > 2 || Math.abs(seconds - value.seconds) > 2) return;
  const title = at(titles[0].bounds).filter(n => n.parentRef === summary.parentRef && isUptimeTitle(n));
  if (title.length === 1) return { ...proof, ref: summary.ref };
}
