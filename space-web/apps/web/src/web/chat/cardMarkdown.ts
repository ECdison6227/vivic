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

const URL_HEAD_RE = /^https?:\/\/(?:[a-zA-Z0-9-]+\.)+[a-zA-Z0-9-]+[^\s<]*/i;
const URL_BACKPEDAL_RE = /(?:[^?!.,:;*_'"~()&]+|\([^)]*\)|&(?![a-zA-Z0-9]+;$)|[?!.,:;*_'"~)]+(?!$))+/;

function escapePlainSegment(segment: string, atLineStart: boolean): string {
  let text = segment
    .replace(/\\/g, "\\\\")
    .replace(/\[/g, "\\[")
    .replace(/`/g, "\\`")
    .replace(/[*_~|]/g, "\\$&")
    .replace(/</g, "\\<")
    .replace(/&(?=#?[A-Za-z0-9]+;)/g, "\\&");
  if (atLineStart) {
    text = text.replace(/^([-+#>=])/, "\\$1");
    text = text.replace(/^(\d+)([.)])/, "$1\\$2");
  }
  return text;
}

function matchPairedCodeSpan(str: string, index: number): string | null {
  let backslashes = 0;
  while (index - 1 - backslashes >= 0 && str[index - 1 - backslashes] === "\\") {
    backslashes++;
  }
  if (backslashes % 2 === 1) return null;
  let openLen = 0;
  while (str[index + openLen] === "`") openLen++;
  let pos = index + openLen;
  while (pos < str.length) {
    if (str[pos] === "`") {
      let closeLen = 0;
      while (str[pos + closeLen] === "`") closeLen++;
      if (closeLen === openLen) {
        const inner = str.slice(index + openLen, pos);
        if (inner.length > 0 && !(inner.startsWith(" ") && inner.endsWith(" ") && inner.trim().length > 0)) {
          return str.slice(index, pos + closeLen);
        }
      }
      pos += closeLen;
    } else {
      pos++;
    }
  }
  return null;
}

function matchAutolinkSpan(str: string, index: number): string | null {
  const match = URL_HEAD_RE.exec(str.slice(index));
  if (!match) return null;
  const fullNonSpace = match[0];
  let url = fullNonSpace;
  let prev: string;
  do {
    prev = url;
    url = URL_BACKPEDAL_RE.exec(url)?.[0] ?? "";
  } while (prev !== url);
  return url ? fullNonSpace : null;
}

function escapeListLine(raw: string): string {
  const trimmed = raw.trimStart();
  let result = "";
  let plainStart = 0;
  let i = 0;
  while (i < trimmed.length) {
    if (trimmed[i] === "`") {
      const span = matchPairedCodeSpan(trimmed, i);
      if (span) {
        if (i > plainStart) {
          result += escapePlainSegment(trimmed.slice(plainStart, i), plainStart === 0);
        }
        result += span;
        i += span.length;
        plainStart = i;
        continue;
      }
    }
    if ((trimmed[i] === "h" || trimmed[i] === "H") && /^https?:\/\//i.test(trimmed.slice(i))) {
      const span = matchAutolinkSpan(trimmed, i);
      if (span) {
        if (i > plainStart) {
          result += escapePlainSegment(trimmed.slice(plainStart, i), plainStart === 0);
        }
        result += span;
        i += span.length;
        plainStart = i;
        continue;
      }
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
    .replace(/[[\]|`]/g, "\\$&")
    .replace(/<(?=[!/?A-Za-z])/g, "\\<");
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
            const linkHead = `[${escapeLinkLabel(item.title)}](<${item.url}>)`;
            const rest = line(item.value, item.day, item.tag, item.note, formatDeadline(item.date));
            main = rest
              ? `${prefix}${check}${linkHead} · ${formatIndentedLines(rest, "", subIndent)}`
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
        return [heading + block.items.map(item => "- " + line(`[${item.title}](<${item.url}>)`, item.note)).join("\n")];
    }
  });
  return ["# " + title, ...body].join("\n\n") + "\n";
}
