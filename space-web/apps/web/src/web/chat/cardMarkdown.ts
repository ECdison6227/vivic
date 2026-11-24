import type { CoreCard } from "@vivic/contracts";

export function cardMarkdown({ title, blocks }: CoreCard["displayProps"]) {
  const cell = (value: string) => value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
  const line = (...parts: (string | undefined)[]) => parts.filter(Boolean).join(" · ");
  const body = blocks.map(block => {
    const heading = "title" in block && block.title ? "## " + block.title + "\n\n" : "";
    switch (block.type) {
      case "text": return block.text;
      case "table": return heading + [block.columns.map(cell), block.columns.map(() => "---"), ...block.rows.map(row => row.cells.map(cell))]
        .map(row => "| " + row.join(" | ") + " |").join("\n");
      case "stats": return block.items.map(item => "- " + line(item.label, item.value + (item.unit ?? ""), item.note)).join("\n");
      case "list": return heading + block.items.map((item, index) =>
        (block.ordered ? `${index + 1}. ` : "- ") + line(item.title, item.tag, item.note, item.date)).join("\n");
      case "stages": return heading + block.items.map(item => "- " + line(item.label, item.note, item.date)).join("\n");
      case "progress": return heading + block.items.map(item => "- " + line(item.label, `${item.value}%`, item.note)).join("\n");
      case "countdown": return heading + block.items.map(item => "- " + line(item.label, item.date, item.note)).join("\n");
      case "links": return heading + block.items.map(item => "- " + line(`[${item.title}](<${item.url}>)`, item.note)).join("\n");
    }
  });
  return ["# " + title, ...body].join("\n\n") + "\n";
}
