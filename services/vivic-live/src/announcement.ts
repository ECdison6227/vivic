/** Only explicit sentence endings are safe restart points. A dot can belong to a name, amount or URL. */
export function announcementSentences(text: string) {
  return text.split(/(?<=[。！？；\r\n\u2028\u2029])|(?<=[!?])(?=\s|$)/u);
}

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
    // An unmarked verbatim result must span whole sentences: its surrounding words can negate it.
    const starts = new Set<number>();
    const ends = new Set<number>();
    let offset = 0;
    for (const sentence of announcementSentences(draft)) {
      if (sentence.trim()) {
        starts.add(offset + sentence.length - sentence.trimStart().length);
        ends.add(offset + sentence.trimEnd().length);
      }
      offset += sentence.length;
    }
    const bodies = results.map(result => result.trim().replace(/[。！？，.!?,]+$/, ''));
    for (const [index, body] of bodies.entries()) {
      if (!body || bodies.indexOf(body) !== bodies.lastIndexOf(body)) continue;
      const start = draft.indexOf(body);
      if (start < 0 || draft.indexOf(body, start + body.length) >= 0) continue;
      const after = start + body.length;
      const end = after + (draft.slice(after).match(/^[，。！？；,.!?;]/u)?.[0].length ?? 0);
      if (!starts.has(start) || !ends.has(end)) continue;
      if (spans.some(s => start < s.end && s.start < end)) continue;
      spans.push({ start, end, index, body: draft.slice(start, end) });
    }
    spans.sort((a, b) => a.start - b.start);
    // With a single unmarked paraphrase, require its entire spoken text to be heard.
    if (!spans.length && results.length === 1) spans.push({ start: 0, end: draft.length, index: 0, body: draft });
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
