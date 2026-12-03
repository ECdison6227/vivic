import { isKnownCoreBlock, type CoreCard, type MindNode } from "@vivic/contracts";

const STAGE_STATE_LABEL = {
  done: "已完成",
  current: "进行中",
  todo: "待开始",
  blocked: "受阻",
} as const;

function formatDeadline(date?: string | { at: number; allDay: boolean }) {
  if (!date) return undefined;
  if (typeof date === "string") return date;
  const dt = new Date(date.at);
  return date.allDay ? dt.toLocaleDateString("zh-CN") : dt.toLocaleString("zh-CN");
}

function mindLines(node: MindNode, depth = 0): string[] {
  const indent = "  ".repeat(depth);
  return [`${indent}- ${node.label}`, ...(node.children?.flatMap(child => mindLines(child, depth + 1)) ?? [])];
}

const SCHEME_URL_RE = /^(?:https?|ftp):\/\/(?:[a-zA-Z0-9-]+\.?)+[^\s<]*/i;
const URL_BACKPEDAL_RE = /(?:[^?!.,:;*_'"~()&]+|\([^)]*\)|&(?![a-zA-Z0-9]+;$)|[?!.,:;*_'"~)]+(?!$))+/;
const PATH_BOUNDARY_BEFORE_RE = /[\s:：,，;；!！?？、()（）[\]【】「」『』《》"'<>·=|]/;
const SCHEME_OR_WWW_START_RE = /^(?:(?:https?|ftp):\/\/|www\.(?:[a-zA-Z0-9-]+\.?)+|(?:mailto|xmpp):)/i;
const FILE_PATH_START_RE = /^(?:[A-Za-z]:[/\\]|\\\\[A-Za-z0-9._-]+\\|~[/\\]|\.\.?[/\\]|\/(?=[A-Za-z0-9._~\u4e00-\u9fff-])|(?!`)(?:[^\s`*|<>:：，。；！？、()（）[\]【】]|`[^`\s]+`)+[/\\][^\s:：，。；！？、()（）[\]【】]|(?!`)(?:[^\s/\\`*|<>:：，。；！？、()（）[\]【】]|`[^`\s]+`)+`[^`\s]+`[^\s:：，。；！？、()（）[\]【】]*\.[A-Za-z0-9]{1,8}(?=$|[\s,，。；！？、)）\]】·]))/;
const LEADING_BACKTICK_PATH_TAIL_RE = /^(?:[/\\][^\s`:：，。；！？、()（）[\]【】][^\s]*|[^\s/`\\:：，。；！？、()（）[\]【】]*\.[A-Za-z0-9]{1,8}(?=$|[\s,，。；！？、)）\]】·]))/;

function escapePlainSegment(segment: string, atLineStart: boolean): string {
  let text = segment
    .replace(/\\/g, "\\\\")
    .replace(/\[/g, "\\[")
    .replace(/`/g, "\\`")
    .replace(/[*_~|@<]/g, "\\$&")
    .replace(/&(?=#?[A-Za-z0-9]+;)/g, "\\&")
    .replace(/((?:https?|ftp|mailto|xmpp)):/gi, "$1\\:")
    .replace(/(www)\./gi, "$1\\.");
  if (atLineStart) {
    text = text.replace(/^([-+#>=])/, "\\$1");
    text = text.replace(/^(\d+)([.)])/, "$1\\$2");
  }
  return text;
}

function matchPairedCodeSpan(str: string, index: number): { span: string | null; skip: number } {
  let backslashes = 0;
  while (index - 1 - backslashes >= 0 && str[index - 1 - backslashes] === "\\") {
    backslashes++;
  }
  let openLen = 0;
  while (str[index + openLen] === "`") openLen++;
  if (backslashes % 2 === 1) return { span: null, skip: openLen };
  let pos = index + openLen;
  while (pos < str.length) {
    if (str[pos] === "`") {
      let closeLen = 0;
      while (str[pos + closeLen] === "`") closeLen++;
      if (closeLen === openLen) {
        const inner = str.slice(index + openLen, pos);
        if (inner.length > 0 && !(inner.startsWith(" ") && inner.endsWith(" ") && inner.trim().length > 0)) {
          return { span: str.slice(index, pos + closeLen), skip: openLen };
        }
        return { span: null, skip: openLen };
      }
      pos += closeLen;
    } else {
      pos++;
    }
  }
  return { span: null, skip: openLen };
}

function matchAutolinkSpan(str: string, index: number): { out: string; rawLen: number } | null {
  const match = SCHEME_URL_RE.exec(str.slice(index));
  if (!match) return null;
  const raw = match[0];
  const nextChar = str[index + raw.length] ?? "";
  let url = raw;
  let prev: string;
  do {
    prev = url;
    url = URL_BACKPEDAL_RE.exec(url)?.[0] ?? "";
  } while (prev !== url);
  if (!url) return null;
  const stripped = raw.slice(url.length);
  const unsafeAsBareAutolink =
    nextChar === "<" ||
    /&#?[A-Za-z0-9]+;/.test(raw) ||
    /[`|\\]/.test(raw) ||
    /[*_~[|@]/.test(stripped) ||
    /\]\(/.test(raw);
  if (unsafeAsBareAutolink) return null;
  return { out: raw, rawLen: raw.length };
}

function computeFallbackUrlOrPathLen(trimmed: string, index: number): number {
  const rest = trimmed.slice(index);
  const isUrlLike = SCHEME_OR_WWW_START_RE.test(rest);
  const canStartPath = index === 0 || PATH_BOUNDARY_BEFORE_RE.test(trimmed[index - 1]);
  if (!isUrlLike && !(canStartPath && FILE_PATH_START_RE.test(rest))) {
    return 0;
  }
  const nonSpaceMatch = /^[^\s]+/.exec(rest);
  if (!nonSpaceMatch) return 0;
  const rawSpan = nonSpaceMatch[0];

  const prevChar = index > 0 ? trimmed[index - 1] : "";
  const closePair =
    prevChar === "(" ? ")" :
    prevChar === "（" ? "）" :
    prevChar === "[" ? "]" :
    prevChar === "【" ? "】" :
    prevChar === "<" ? ">" : "";
  let capLen = rawSpan.length;
  if (closePair) {
    let depth = 0;
    for (let k = 0; k < rawSpan.length; k++) {
      if (rawSpan[k] === prevChar) depth++;
      else if (rawSpan[k] === closePair) {
        if (depth === 0) {
          capLen = k;
          break;
        }
        depth--;
      }
    }
  }

  const span = rawSpan.slice(0, capLen);
  let lastClauseSep = -1;
  for (let k = 0; k < span.length; k++) {
    const ch = span[k];
    if (ch === "：" && span.slice(k + 1).includes("`")) {
      return Math.max(1, k);
    }
    if (/[，。；！？、]/.test(ch)) {
      lastClauseSep = k;
      continue;
    }
    if (ch === "`") {
      const codeHit = matchPairedCodeSpan(trimmed, index + k);
      if (codeHit.span) {
        const endInSpan = k + codeHit.span.length;
        const inner = codeHit.span.slice(codeHit.skip, -codeHit.skip);
        const crossesSpan = endInSpan > span.length;
        const multiWrapBacktick = codeHit.skip >= 2 && inner.includes("`");
        const proseClauseCode =
          lastClauseSep > 0 &&
          isUrlLike &&
          !/[?#]/.test(span.slice(0, lastClauseSep)) &&
          (endInSpan === span.length || /^[，。；！？、)）\]】]/.test(span.slice(endInSpan)));
        if (crossesSpan || multiWrapBacktick || proseClauseCode) {
          return Math.max(1, lastClauseSep > 0 ? lastClauseSep : k);
        }
        k = endInSpan - 1;
        lastClauseSep = -1;
      } else {
        k += codeHit.skip - 1;
      }
    }
  }
  return Math.max(1, span.length);
}

function computeLeadingPathTailLen(trimmed: string, tailIndex: number, rawTail: string): number {
  let lastClauseSep = -1;
  for (let k = 0; k < rawTail.length; k++) {
    const ch = rawTail[k];
    if (ch === "：" && rawTail.slice(k + 1).includes("`")) return k;
    if (/[，。；！？、]/.test(ch)) {
      lastClauseSep = k;
      continue;
    }
    if (ch === "`") {
      const codeHit = matchPairedCodeSpan(trimmed, tailIndex + k);
      if (codeHit.span) {
        const endInTail = k + codeHit.span.length;
        const inner = codeHit.span.slice(codeHit.skip, -codeHit.skip);
        if (endInTail > rawTail.length || (codeHit.skip >= 2 && inner.includes("`"))) {
          return lastClauseSep > 0 ? lastClauseSep : k;
        }
        k = endInTail - 1;
        lastClauseSep = -1;
      } else {
        k += codeHit.skip - 1;
      }
    }
  }
  return rawTail.length;
}

function escapeListLine(raw: string): string {
  const trimmed = raw.trimStart();
  let result = "";
  let plainStart = 0;
  let i = 0;
  while (i < trimmed.length) {
    if (trimmed[i] === "`") {
      const { span, skip } = matchPairedCodeSpan(trimmed, i);
      if (span) {
        const canStartPath = i === 0 || PATH_BOUNDARY_BEFORE_RE.test(trimmed[i - 1]);
        const tailAfterSpan = trimmed.slice(i + span.length);
        const tailMatch =
          canStartPath && skip === 1 && !/\s/.test(span)
            ? LEADING_BACKTICK_PATH_TAIL_RE.exec(tailAfterSpan)
            : null;
        if (tailMatch) {
          i += span.length + computeLeadingPathTailLen(trimmed, i + span.length, tailMatch[0]);
          continue;
        }
        if (i > plainStart) {
          result += escapePlainSegment(trimmed.slice(plainStart, i), plainStart === 0);
        }
        result += span;
        i += span.length;
        plainStart = i;
      } else {
        i += skip;
      }
      continue;
    }
    const rest = trimmed.slice(i);
    if (/^(?:https?|ftp):\/\//i.test(rest)) {
      const urlHit = matchAutolinkSpan(trimmed, i);
      if (urlHit) {
        if (i > plainStart) {
          result += escapePlainSegment(trimmed.slice(plainStart, i), plainStart === 0);
        }
        result += urlHit.out;
        i += urlHit.rawLen;
        plainStart = i;
        continue;
      }
    }
    const fallbackLen = computeFallbackUrlOrPathLen(trimmed, i);
    if (fallbackLen > 0) {
      i += fallbackLen;
      continue;
    }
    i++;
  }
  if (plainStart < trimmed.length) {
    result += escapePlainSegment(trimmed.slice(plainStart), plainStart === 0);
  }
  return result;
}

function escapeLinkLabel(raw: string): string {
  return raw
    .replace(/\r?\n/g, " ")
    .replace(/\\/g, "\\\\")
    .replace(/[[\]|`*_~<]/g, "\\$&")
    .replace(/&(?=#?[A-Za-z0-9]+;)/g, "\\&");
}

function escapeAngleUrl(url: string): string {
  return url.replace(/[\r\n<>\\]/g, ch => encodeURIComponent(ch));
}

function formatIndentedLines(text: string, firstPrefix: string, contIndent: string): string {
  const cleaned = text
    .replace(/\r\n?/g, "\n")
    .replace(/^(?:[ \t]*\n)+|(?:\n[ \t]*)+$/g, "")
    .replace(/\n(?:[ \t]*\n)+/g, "\n\n");
  if (!cleaned) return "";
  return cleaned.split("\n").map((part, idx) => {
    if (!part.trim() && idx > 0) return "";
    return (idx === 0 ? firstPrefix : contIndent) + escapeListLine(part);
  }).join("\n");
}

export function cardMarkdown({ title, blocks }: CoreCard["displayProps"]) {
  const cell = (value: string) => value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
  const line = (...parts: (string | undefined)[]) => parts.filter(Boolean).join(" · ");
  const body = blocks.flatMap(block => {
    if (!isKnownCoreBlock(block)) return [];
    const heading = "title" in block && block.title ? "## " + block.title + "\n\n" : "";
    switch (block.type) {
      case "sentence":
        return [block.runs.map(run => run.text).join("") + (block.aside ? `\n\n${block.aside}` : "")];
      case "text":
        return [block.text];
      case "table":
        return [heading + [block.columns.map(cell), block.columns.map(() => "---"), ...block.rows.map(row => row.cells.map(cell))]
          .map(row => "| " + row.join(" | ") + " |").join("\n")];
      case "stats":
        return [block.items.map(item =>
          "- " + line(item.label, item.value + (item.unit ?? "") + (item.suffix ? ` ${item.suffix}` : ""), item.note)).join("\n")];
      case "list": {
        if (!block.items.length) {
          return block.empty ? [heading + block.empty] : heading ? [heading.trimEnd()] : [];
        }
        return [heading + block.items.map((item, index) => {
          const prefix = block.ordered ? `${index + 1}. ` : "- ";
          const check = typeof item.done === "boolean" ? (item.done ? "[x] " : "[ ] ") : "";
          const subIndent = " ".repeat(prefix.length);
          let main: string;
          if (item.url) {
            const linkHead = `[${escapeLinkLabel(item.title)}](<${escapeAngleUrl(item.url)}>)`;
            const rest = line(item.value, item.day, item.tag, item.note, formatDeadline(item.date));
            const formattedRest = rest ? formatIndentedLines(rest, "", subIndent) : "";
            main = formattedRest
              ? `${prefix}${check}${linkHead} · ${formattedRest}`
              : `${prefix}${check}${linkHead}`;
          } else {
            const mainBody = line(item.title, item.value, item.day, item.tag, item.note, formatDeadline(item.date));
            main = formatIndentedLines(mainBody, prefix + check, subIndent);
          }
          if (!item.lines?.length) return main;
          return [
            main,
            ...item.lines.map(sub => formatIndentedLines(sub, `${subIndent}- `, subIndent + "  ")).filter(Boolean),
          ].join("\n");
        }).join("\n")];
      }
      case "stages":
        return [heading + block.items.map(item =>
          "- " + line(item.label, STAGE_STATE_LABEL[item.state], item.note, item.date)).join("\n")];
      case "progress":
        return [heading + block.items.map(item => "- " + line(item.label, `${item.value}%`, item.note)).join("\n")];
      case "countdown":
        return [heading + block.items.map(item => "- " + line(item.label, formatDeadline(item.date), item.note)).join("\n")];
      case "mindmap":
        return [heading + mindLines(block.root).join("\n")];
      case "links":
        return [heading + block.items.map(item => "- " + line(`[${escapeLinkLabel(item.title)}](<${escapeAngleUrl(item.url)}>)`, item.note)).join("\n")];
    }
  });
  return ["# " + title, ...body].join("\n\n") + "\n";
}
