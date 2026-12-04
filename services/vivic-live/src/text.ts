/**
 * Splits streaming LLM text into speakable segments. The first segment is cut
 * early (at the first comma once it has a few characters) so TTS can start
 * while the model is still writing; later segments wait for sentence ends.
 */
const HARD = /[。！？!?；;\n]/;
const SOFT = /[，,、：:]/;

export class SentenceChunker {
  private buffer = '';
  private emitted = 0;
  private readonly firstMin: number;
  private readonly softMax: number;
  constructor(firstMin = 4, softMax = 40) { this.firstMin = firstMin; this.softMax = softMax; }

  push(delta: string): string[] {
    this.buffer += delta;
    const out: string[] = [];
    for (;;) {
      const cut = this.findCut();
      if (cut < 0) break;
      const piece = clean(this.buffer.slice(0, cut + 1));
      this.buffer = this.buffer.slice(cut + 1);
      if (piece) { out.push(piece); this.emitted++; }
    }
    return out;
  }

  flush(): string[] {
    const piece = clean(this.buffer);
    this.buffer = '';
    return piece ? [piece] : [];
  }

  private findCut() {
    const b = this.buffer;
    for (let i = 0; i < b.length; i++) {
      const ch = b[i];
      if (HARD.test(ch)) {
        if (/[.]/.test(ch)) continue;
        return i;
      }
      if (SOFT.test(ch)) {
        if (i > 0 && /\d/.test(b[i - 1])) {
          const after = b.slice(i + 1);
          if (ch === ',' && (after.length === 0 || /\d/.test(after[0]))) continue;
          if (ch === '，') {
            if (/^\d{0,3}$/.test(after) || /^\d{3}(?!\d)/.test(after)) continue;
            if (/^\d{1,2}(?!\d)/.test(after) && /\d\.\d{3}$/.test(b.slice(0, i))) continue;
          }
          if ((ch === ':' || ch === '：') && (/^\d{0,2}$/.test(after) || /^\d{2}(?!\d)/.test(after))) continue;
        }
        const len = clean(b.slice(0, i)).length;
        if ((this.emitted === 0 && len >= this.firstMin) || len >= this.softMax) return i;
      }
    }
    return -1;
  }
}

/** Remove markdown and symbols TTS would read aloud. */
export function clean(text: string) {
  return text
    .replace(/```[\s\S]*?```/g, '')
    .replace(/[*#>`_~|]/g, '')
    .replace(/\[(.*?)\]\((.*?)\)/g, '$1')
    .replace(/^\s*(?:-\s+|•\s*)/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
}
