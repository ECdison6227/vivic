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

function escapeInlineText(raw: string): string {
  return raw.trim().split(/\r\n?|\n/).map(part => part.trim()).join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[\\`*_~|@<]|&(?=#?[A-Za-z0-9]+;)/g, "\\$&")
    .replace(/(https?|ftp|mailto|xmpp):/gi, "$1\\:")
    .replace(/(www)\./gi, "$1\\.");
}

function escapeListText(raw: string): string {
  return escapeInlineText(raw)
    .replace(/\[/g, "\\[")
    .replace(/^[-+#>=:]/gm, "\\$&")
    .replace(/^(\d+)([.)])/gm, "$1\\$2");
}

function escapeLinkLabel(raw: string): string {
  // Marked removes backslashes before brackets and parses the label a second time.
  // Character references also keep blank lines inside the same clickable label.
  return escapeInlineText(raw).replace(/\[/g, "&#91;").replace(/\]/g, "&#93;").replace(/\n/g, "&#10;");
}

function escapeAngleUrl(url: string): string {
  // References survive both the angle destination and Marked's encodeURI (including IPv6 brackets).
  return url.replace(/&(?=#?[A-Za-z0-9]+;)|[\t\r\n "[\]<>\\^`{|}]/g, ch => `&#${ch.charCodeAt(0)};`);
}

function indentLines(text: string, firstPrefix: string, contIndent: string): string {
  return text.split("\n").map((part, idx) => part ? (idx === 0 ? firstPrefix : contIndent) + part : "").join("\n");
}

export function cardMarkdown({ title, blocks }: CoreCard["displayProps"]) {
  const cell = (value: string) => value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
  const line = (...parts: (string | undefined)[]) => parts.filter(Boolean).join(" · ");
  const body = blocks.flatMap(block => {
    if (!isKnownCoreBlock(block)) return [];
    let heading = "";
    if ("title" in block && block.title) {
      const label = block.type === "list" || block.type === "links"
        ? escapeLinkLabel(block.title).replace(/(^|[ \t])(#+)$/, "$1\\$2")
        : block.title;
      heading = "## " + label + "\n\n";
    }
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
          return block.empty ? [heading + escapeListText(block.empty)] : heading ? [heading.trimEnd()] : [];
        }
        return [heading + block.items.map((item, index) => {
          const prefix = block.ordered ? `${index + 1}. ` : "- ";
          const check = typeof item.done === "boolean" ? (item.done ? "[x] " : "[ ] ") : "";
          const subIndent = " ".repeat(prefix.length);
          const title = item.url
            ? `[${escapeLinkLabel(item.title)}](<${escapeAngleUrl(item.url)}>)`
            : escapeListText(item.title);
          const fields = [item.value, item.day, item.tag, item.note, formatDeadline(item.date)];
          const main = line(title, ...fields.map(field => field && escapeListText(field)));
          return [
            // A blank title still needs a task marker when its details supply the text.
            indentLines(main || "&#32;", prefix + check, subIndent),
            ...(item.lines ?? []).map(sub => indentLines(escapeListText(sub), subIndent + "- ", subIndent + "  ")),
          ].filter(Boolean).join("\n");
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
