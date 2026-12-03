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

const SCHEME_URL_RE = /^(?:https?|ftp):\/\/[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*\.?[^\s<]*/i;
const URL_BACKPEDAL_RE = /(?:[^?!.,:;*_'"~()&]+|\([^)]*\)|&(?![a-zA-Z0-9]+;$)|[?!.,:;*_'"~)]+(?!$))+/;
const PATH_BOUNDARY_BEFORE_RE = /[\s:：,，;；!！?？、()（）[\]【】「」『』《》"'“”‘’<>·=|]/;
const PATH_BOUNDARY_AFTER_RE = /^[\s,，。；！？、:：;；()（）[\]【】「」『』《》"'“”‘’<>·|`]/;
const SCHEME_OR_WWW_START_RE = /^(?:(?:https?|ftp):\/\/|www\.[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*\.?|(?:mailto|xmpp):)/i;
const EXPLICIT_PATH_START_RE = /^(?:[A-Za-z]:[/\\]|\\\\[A-Za-z0-9._-]+\\|~[/\\]|\.\.?[/\\]|\/(?=[A-Za-z0-9._~\u4e00-\u9fff`-]))/;
const FILE_EXT_SUFFIX_RE = /(?:^|[^.\s/\\])\.([A-Za-z0-9]{1,8})$/;
const INTERMEDIATE_VERSION_EXT_RE = /^(?:v\d+|rc\d+|alpha\d*|beta\d*)$/i;
const PROSE_LEAD_VERB_RE = /^(?:run|use|call|exec|execute|open|edit|see|check|view|read|write|copy|move|pass|set|add|load|test|try|with|from|via|in|on|at|to|for|by|of|as|and|or)$/i;
const PROSE_DIR_BREAK_WORD_RE = /^(?:into|onto|from|via|then|see|run|use|call|exec|execute|check|open|edit|view)$/i;
const BARE_FILENAME_CN_LEAD_RE = /^[含见如将把用按由向往从到对给在请先再][^`/\\]*`/;
const BARE_FILENAME_CN_JOIN_RE = /`[与和或及至到为成][A-Za-z0-9._-]+\.[A-Za-z0-9]{1,8}$/;
const UNIT_NUM_SEG_RE = /^\d+(?:\.\d+)?(?:元|块|角|分|万|亿|%|度|吨|千克|克|米|千米|件|次|人|户|笔|份|套|台|个|天|日|周|月|季|年|小时|分钟|秒|[A-Za-z]{1,4})$/;
const CELL_REF_SEG_RE = /^\$?[A-Z]{1,3}\$?[1-9]\d{0,4}$/;
const YEAR_SEG_RE = /^(?:19|20)\d{2}$/;
const NUMERIC_DIVISOR_SEG_RE = /^\d+(?:\.\d+)?%?$/;
const BIN_DIR_PATH_RE = /(?:^|[/\\])s?bin[/\\][^/\\]*$/i;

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

function matchPairedCodeSpan(str: string, index: number, checkEscaped = true): { span: string | null; skip: number } {
  let backslashes = 0;
  if (checkEscaped) {
    while (index - 1 - backslashes >= 0 && str[index - 1 - backslashes] === "\\") {
      backslashes++;
    }
  }
  let openLen = 0;
  while (str[index + openLen] === "`") openLen++;
  if (checkEscaped && backslashes % 2 === 1) return { span: null, skip: openLen };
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

function closingDelimiterFor(openChar: string): string {
  switch (openChar) {
    case "(": return ")";
    case "（": return "）";
    case "[": return "]";
    case "【": return "】";
    case "<": return ">";
    case "「": return "」";
    case "『": return "』";
    case "《": return "》";
    case "“": return "”";
    case "‘": return "’";
    case "\"": return "\"";
    case "'": return "'";
    default: return "";
  }
}

function openingDelimiterFor(closeChar: string): string {
  switch (closeChar) {
    case ")": return "(";
    case "）": return "（";
    case "]": return "[";
    case "】": return "【";
    case ">": return "<";
    case "」": return "「";
    case "』": return "『";
    case "》": return "《";
    case "”": return "“";
    case "’": return "‘";
    default: return "";
  }
}

function findEnclosingCloseDelimiter(trimmed: string, index: number): { openChar: string; closeChar: string } {
  if (index <= 0) return { openChar: "", closeChar: "" };
  const imm = trimmed[index - 1];
  if (imm === "\"" || imm === "'") {
    let count = 0;
    for (let p = 0; p < index; p++) {
      if (trimmed[p] === "`") {
        const hit = matchPairedCodeSpan(trimmed, p);
        if (hit.span) {
          p += hit.span.length - 1;
          continue;
        }
      }
      if (trimmed[p] === imm) count++;
    }
    if (count % 2 === 1) return { openChar: imm, closeChar: imm };
  }

  const stack: { openChar: string; closeChar: string }[] = [];
  for (let p = 0; p < index; p++) {
    const ch = trimmed[p];
    if (ch === "`") {
      const hit = matchPairedCodeSpan(trimmed, p);
      if (hit.span) {
        p += hit.span.length - 1;
        continue;
      }
    }
    const closeForOpen = closingDelimiterFor(ch);
    if (closeForOpen && closeForOpen !== ch) {
      stack.push({ openChar: ch, closeChar: closeForOpen });
      continue;
    }
    const openForClose = openingDelimiterFor(ch);
    if (openForClose) {
      for (let s = stack.length - 1; s >= 0; s--) {
        if (stack[s].closeChar === ch) {
          stack.length = s;
          break;
        }
      }
    }
  }
  return stack.length > 0 ? stack[stack.length - 1] : { openChar: "", closeChar: "" };
}

function isPathRightBoundary(str: string, pos: number): boolean {
  return pos >= str.length || PATH_BOUNDARY_AFTER_RE.test(str[pos]);
}

function endsWithFileExt(seg: string): boolean {
  const match = FILE_EXT_SUFFIX_RE.exec(seg);
  return Boolean(match && /[A-Za-z]/.test(match[1]));
}

function endsWithFinalFileExt(seg: string): boolean {
  const match = FILE_EXT_SUFFIX_RE.exec(seg);
  if (!match || !/[A-Za-z]/.test(match[1])) return false;
  return !INTERMEDIATE_VERSION_EXT_RE.test(match[1]);
}

function looksLikeRelativeDivisionFormula(rawCandidate: string): boolean {
  if (rawCandidate.includes("\\") || !rawCandidate.includes("/")) return false;
  const rawSegs = rawCandidate.split("/");
  if (rawSegs.some(s => !s)) return false;
  const cleanSegs = rawSegs.map(s => s.replace(/`+/g, "").trim());
  if (!cleanSegs.some(s => /[A-Za-z]/.test(s))) return true;
  if (cleanSegs.some(s => /^[A-Za-z]$/.test(s) || UNIT_NUM_SEG_RE.test(s))) return true;

  let cellOrNumCount = 0;
  for (let idx = 0; idx < cleanSegs.length; idx++) {
    const seg = cleanSegs[idx];
    if (CELL_REF_SEG_RE.test(seg)) {
      if (idx === 0) return true;
      const isQuarterOrHalf = /^(?:Q[1-4]|H[1-2])$/.test(seg);
      if (!isQuarterOrHalf) return true;
      cellOrNumCount++;
      continue;
    }
    if (NUMERIC_DIVISOR_SEG_RE.test(seg)) {
      if (YEAR_SEG_RE.test(seg)) continue;
      const prevClean = idx > 0 ? cleanSegs[idx - 1] : "";
      if (YEAR_SEG_RE.test(prevClean)) continue;
      return true;
    }
  }
  return cellOrNumCount >= 2;
}

function computeFallbackUrlLen(trimmed: string, index: number): number {
  const rest = trimmed.slice(index);
  if (!SCHEME_OR_WWW_START_RE.test(rest)) return 0;
  const nonSpaceMatch = /^[^\s]+/.exec(rest);
  if (!nonSpaceMatch) return 0;
  const rawSpan = nonSpaceMatch[0];

  const { openChar, closeChar: closePair } = findEnclosingCloseDelimiter(trimmed, index);
  let capLen = rawSpan.length;
  if (closePair) {
    let depth = 0;
    for (let k = 0; k < rawSpan.length; k++) {
      const ch = rawSpan[k];
      if (ch === "`") {
        const hit = matchPairedCodeSpan(rawSpan, k);
        if (hit.span) {
          k += hit.span.length - 1;
          continue;
        }
      }
      if (openChar === closePair) {
        if (ch === closePair) {
          capLen = k;
          break;
        }
      } else if (ch === openChar) {
        depth++;
      } else if (ch === closePair) {
        if (depth === 0) {
          capLen = k;
          break;
        }
        depth--;
      }
    }
  }

  const span = rawSpan.slice(0, capLen);
  let lastAnySep = -1;
  let lastPreQuerySep = -1;
  let seenQueryOrHash = false;
  for (let k = 0; k < span.length; k++) {
    const ch = span[k];
    if (ch === "?" || ch === "#" || ch === "&" || ch === "/") {
      if (ch === "?" || ch === "#") seenQueryOrHash = true;
      lastAnySep = -1;
      lastPreQuerySep = -1;
      continue;
    }
    if (/[，。；！？、]/.test(ch) || (!seenQueryOrHash && ch === "：")) {
      lastAnySep = k;
      if (!seenQueryOrHash) {
        lastPreQuerySep = k;
      }
      continue;
    }
    if (ch === "`") {
      const codeHit = matchPairedCodeSpan(trimmed, index + k);
      if (codeHit.span) {
        const endInSpan = k + codeHit.span.length;
        const crossesSpan = endInSpan > span.length;
        if (crossesSpan) {
          return Math.max(1, lastAnySep > 0 ? lastAnySep : k);
        }
        const activeSep =
          seenQueryOrHash
            ? lastAnySep > 0 && span.slice(lastAnySep + 1, k).endsWith("：")
              ? lastAnySep
              : -1
            : lastPreQuerySep;
        const between = activeSep > 0 ? span.slice(activeSep + 1, k) : "";
        const atClauseTail = endInSpan === span.length || /^[，。；！？、)）\]】」』》”’"']/.test(span.slice(endInSpan));
        if (activeSep > 0 && between.length > 0 && atClauseTail) {
          return Math.max(1, activeSep);
        }
        k = endInSpan - 1;
        lastAnySep = -1;
        lastPreQuerySep = -1;
      } else {
        k += codeHit.skip - 1;
      }
    }
  }
  return Math.max(1, span.length);
}

function computeFallbackPathLen(trimmed: string, index: number): number {
  const canStartPath = index === 0 || PATH_BOUNDARY_BEFORE_RE.test(trimmed[index - 1]);
  if (!canStartPath) return 0;
  const rest = trimmed.slice(index);
  if (!rest || SCHEME_OR_WWW_START_RE.test(rest)) return 0;

  const isExplicitPath = EXPLICIT_PATH_START_RE.test(rest);
  if (!isExplicitPath && !/^[A-Za-z0-9._~\u4e00-\u9fff`-]/.test(rest)) return 0;

  if (trimmed[index] === "`") {
    const firstHit = matchPairedCodeSpan(trimmed, index, true);
    if (!firstHit.span) return 0;
    const afterIdx = index + firstHit.span.length;
    if (afterIdx >= trimmed.length || isPathRightBoundary(trimmed, afterIdx)) {
      return 0;
    }
  }

  const { openChar, closeChar: closePair } = findEnclosingCloseDelimiter(trimmed, index);
  let closeDepth = 0;
  let innerBracketDepth = 0;
  let hasSeenSep = false;
  let totalBackticks = 0;
  let hasPlainPathPart = false;
  let segStart = index;
  let spacesInSeg = 0;
  let disallowSpaceInSeg = false;
  let sawOpenBracketInSeg = false;
  let wordHasPlain = false;
  let wordHasBacktick = false;
  let segHasPlain = false;
  let segHasAttachedBacktick = false;
  let lastValidEnd = 0;

  const recordCheckpoint = (pos: number) => {
    if (pos <= index || innerBracketDepth > 0 || !isPathRightBoundary(trimmed, pos)) return;
    const seg = trimmed.slice(segStart, pos);
    if (!seg) {
      if (isExplicitPath && hasSeenSep && pos > index + 1) {
        lastValidEnd = pos;
      }
      return;
    }
    const hasExt =
      endsWithFileExt(seg) ||
      (hasSeenSep &&
        trimmed[index] !== "`" &&
        spacesInSeg === 0 &&
        !disallowSpaceInSeg &&
        !sawOpenBracketInSeg &&
        endsWithFileExt(seg.replace(/`+$/, "")));
    if (!isExplicitPath && !hasSeenSep) {
      if (
        hasExt &&
        totalBackticks > 0 &&
        !BARE_FILENAME_CN_LEAD_RE.test(seg) &&
        !BARE_FILENAME_CN_JOIN_RE.test(seg)
      ) {
        lastValidEnd = pos;
      }
      return;
    }
    if (hasExt) {
      lastValidEnd = pos;
      return;
    }
    const canEndWithoutExt =
      spacesInSeg === 0 &&
      !disallowSpaceInSeg &&
      !sawOpenBracketInSeg &&
      (isExplicitPath ||
        ((hasPlainPathPart || segHasPlain) &&
          !looksLikeRelativeDivisionFormula(trimmed.slice(index, pos))));
    if (canEndWithoutExt) {
      lastValidEnd = pos;
    }
  };

  let k = index;
  if (/^[A-Za-z]:[/\\]/.test(rest)) {
    k += 2;
    wordHasPlain = true;
    segHasPlain = true;
  }

  while (k < trimmed.length) {
    const ch = trimmed[k];

    if (closePair) {
      if (openChar === closePair) {
        if (ch === closePair && innerBracketDepth === 0) {
          recordCheckpoint(k);
          break;
        }
      } else if (ch === openChar) {
        closeDepth++;
      } else if (ch === closePair) {
        if (closeDepth === 0) {
          recordCheckpoint(k);
          break;
        }
        closeDepth--;
      }
    }

    if (/[([（【「『《]/.test(ch)) {
      recordCheckpoint(k);
      innerBracketDepth++;
      sawOpenBracketInSeg = true;
      wordHasPlain = true;
      segHasPlain = true;
      k++;
      continue;
    }

    if (/[)\]）】」』》]/.test(ch)) {
      if (innerBracketDepth > 0) {
        innerBracketDepth--;
        wordHasPlain = true;
        segHasPlain = true;
        k++;
        if (isPathRightBoundary(trimmed, k)) {
          recordCheckpoint(k);
        }
        continue;
      }
      if (/[）】」』》]/.test(ch)) {
        recordCheckpoint(k);
        break;
      }
      recordCheckpoint(k);
      sawOpenBracketInSeg = true;
      wordHasPlain = true;
      segHasPlain = true;
      k++;
      if (isPathRightBoundary(trimmed, k)) {
        recordCheckpoint(k);
      }
      continue;
    }

    if (ch === "/" || ch === "\\") {
      if (innerBracketDepth > 0) {
        wordHasPlain = true;
        segHasPlain = true;
        k++;
        continue;
      }
      if (segHasPlain) {
        hasPlainPathPart = true;
      }
      hasSeenSep = true;
      k++;
      segStart = k;
      spacesInSeg = 0;
      disallowSpaceInSeg = false;
      sawOpenBracketInSeg = false;
      wordHasPlain = false;
      wordHasBacktick = false;
      segHasPlain = false;
      segHasAttachedBacktick = false;
      recordCheckpoint(k);
      continue;
    }

    if (ch === "`") {
      recordCheckpoint(k);
      const isAfterSep = k > index && (trimmed[k - 1] === "/" || trimmed[k - 1] === "\\");
      const codeHit = matchPairedCodeSpan(trimmed, k, !isAfterSep);
      if (codeHit.span) {
        totalBackticks++;
        wordHasBacktick = true;
        if (wordHasPlain) segHasAttachedBacktick = true;
        k += codeHit.span.length;
        recordCheckpoint(k);
        continue;
      }
      wordHasPlain = true;
      segHasPlain = true;
      k += codeHit.skip;
      recordCheckpoint(k);
      continue;
    }

    if (ch === "，" || ch === "、") {
      recordCheckpoint(k);
      if (!hasSeenSep || endsWithFileExt(trimmed.slice(segStart, k))) {
        break;
      }
      disallowSpaceInSeg = true;
      wordHasPlain = true;
      segHasPlain = true;
      k++;
      continue;
    }

    if (/[。；！？:：;；=*|"<>]/.test(ch)) {
      recordCheckpoint(k);
      break;
    }

    if (/\s/.test(ch)) {
      if (wordHasPlain && wordHasBacktick) segHasAttachedBacktick = true;
      recordCheckpoint(k);
      const curSeg = trimmed.slice(segStart, k);
      const curPathSoFar = trimmed.slice(index, k);
      if (
        ch === " " &&
        !disallowSpaceInSeg &&
        !endsWithFinalFileExt(curSeg) &&
        !BIN_DIR_PATH_RE.test(curPathSoFar) &&
        k + 1 < trimmed.length &&
        !/[\s，。；！？、:：;；=*|"<>]/.test(trimmed[k + 1])
      ) {
        const nextSlice = trimmed.slice(k + 1);
        let blockedByProse = false;
        if (nextSlice[0] === "`") {
          const nextHit = matchPairedCodeSpan(trimmed, k + 1);
          if (nextHit.span) {
            const inner = nextHit.span.slice(nextHit.skip, -nextHit.skip);
            if (/^-[A-Za-z0-9-]/.test(inner) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(inner)) {
              blockedByProse = true;
            }
          }
        } else {
          if (/^-[A-Za-z0-9-]/.test(nextSlice) && /^-[A-Za-z0-9-]+\s/.test(nextSlice)) {
            blockedByProse = true;
          }
          const wordMatch = /^[^\s/\\`.,，。；！？、:：;；()（）[\]【】]+/.exec(nextSlice);
          if (wordMatch) {
            const nextWord = wordMatch[0];
            const afterWord = nextSlice[nextWord.length] ?? "";
            if (/[\u4e00-\u9fff]/.test(nextWord)) {
              if (afterWord !== "/" && afterWord !== "\\" && afterWord !== "." && afterWord !== "`") {
                blockedByProse = true;
              }
            } else if (PROSE_DIR_BREAK_WORD_RE.test(nextWord) && /\s/.test(afterWord)) {
              blockedByProse = true;
            }
          }
        }
        const canCrossInDir = hasSeenSep && spacesInSeg < 8;
        const canCrossInBareFilename =
          !hasSeenSep &&
          (segHasAttachedBacktick
            ? spacesInSeg < 2 && !PROSE_LEAD_VERB_RE.test(curSeg)
            : spacesInSeg === 0 &&
              wordHasPlain &&
              nextSlice[0] === "`" &&
              !PROSE_LEAD_VERB_RE.test(curSeg));
        if (!blockedByProse && (canCrossInDir || canCrossInBareFilename)) {
          spacesInSeg++;
          wordHasPlain = false;
          wordHasBacktick = false;
          k++;
          continue;
        }
      }
      break;
    }

    wordHasPlain = true;
    segHasPlain = true;
    if (wordHasBacktick) segHasAttachedBacktick = true;
    k++;
    if (isPathRightBoundary(trimmed, k)) {
      recordCheckpoint(k);
    }
  }

  return lastValidEnd > index ? lastValidEnd - index : 0;
}

function escapeListLine(raw: string): string {
  const trimmed = raw.trimStart();
  let result = "";
  let plainStart = 0;
  let i = 0;
  while (i < trimmed.length) {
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
    const fallbackLen = computeFallbackUrlLen(trimmed, i) || computeFallbackPathLen(trimmed, i);
    if (fallbackLen > 0) {
      i += fallbackLen;
      continue;
    }
    if (trimmed[i] === "`") {
      const { span, skip } = matchPairedCodeSpan(trimmed, i);
      if (span) {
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
