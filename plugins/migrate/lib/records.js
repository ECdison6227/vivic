// A receipt pins the first imported source version, even if the user later
// edits or removes the destination. Keep source text out of the receipt.
export function trackRecords(done, group, entries, help, knownVersions = []) {
  const source = new Map(entries);
  const previous = Object.assign(Object.create(null), done.records?.[group]);
  for (const [id, revision] of knownVersions) previous[id] = revision;
  const unknown = Boolean(done[group] && !done.records?.[group]);
  const notes = [];
  for (const [id, revision] of Object.entries(previous)) {
    if (!source.has(id) || revision !== source.get(id)) {
      const change = source.has(id) ? '内容或状态已更改' : '已删除或不再属于可迁范围';
      notes.push(`旧版有变动，未同步：${id}（${change}）。${help}`);
    }
  }
  if (unknown) {
    for (const id of source.keys()) {
      if (!Object.hasOwn(previous, id)) notes.push(`旧编号 ${id}：旧回执无法核实是否新增，仅备份。${help}`);
    }
    notes.push('早期回执缺少可核实的逐条记录，已从旧版删除的编号须手动核对。');
  }
  return {
    fresh: (id) => !unknown && !Object.hasOwn(previous, id),
    notes: notes.length ? '\n' + notes.join('\n') : '',
    remember(ids) {
      for (const id of ids) previous[id] = source.get(id);
      (done.records ??= {})[group] = previous;
    },
  };
}
