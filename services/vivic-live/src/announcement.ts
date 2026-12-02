/** Bind the model's spoken conclusions (which may paraphrase the tool output) to individual results. */
export function announcementParts(draft: string, results: string[], partialDraft: boolean) {
  const spans: { start: number; end: number; index: number; body: string }[] = [];
  const seen = new Set<number>();
  for (const m of draft.matchAll(/\[\[(\d+)\]\]([\s\S]*?)\[\[\/\]\]/g)) {
    const index = Number(m[1]) - 1;
    if (index < 0 || index >= results.length || seen.has(index) || !m[2].trim() || m[2].includes('[[')) continue;
    seen.add(index);
    spans.push({ start: m.index, end: m.index + m[0].length, index, body: m[2] });
  }
  if (!partialDraft && !spans.length && !draft.includes('[[')) {
    if (results.length === 1) return [{ index: 0, text: draft }];
    // An unmarked batch is attributable only if the full results account for all speech.
    // Never discard surrounding words: they may qualify or negate the apparent result.
    for (const [index, result] of results.entries()) {
      const body = result.trim();
      const start = draft.indexOf(body);
      if (!body || start < 0 || draft.indexOf(body, start + body.length) >= 0) return [];
      spans.push({ start, end: start + body.length, index, body });
    }
    spans.sort((a, b) => a.start - b.start);
    let end = 0;
    for (const span of spans) {
      if (span.start < end || draft.slice(end, span.start).trim()) return [];
      end = span.end;
    }
    if (draft.slice(end).trim()) return [];
  }
  const parts: { text: string; index?: number }[] = [];
  const transition = (text: string) => {
    if (text && spans.length === results.length && !text.includes('[[')) parts.push({ text });
  };
  let pos = 0;
  for (const s of spans) {
    // Unattributed prose is safe as a transition only if all conclusions are accounted for.
    transition(draft.slice(pos, s.start));
    parts.push({ text: s.body, index: s.index });
    pos = s.end;
  }
  if (!partialDraft) transition(draft.slice(pos));
  return parts;
}
