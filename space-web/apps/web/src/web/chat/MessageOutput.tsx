import { Fragment, useEffect, useRef, type ReactNode } from "react";
import { SurfaceIcon } from "@/components/surface/SurfacePrimitives";

const sourceLine = /^\s*(?:\*\*)?(?:来源|Sources?)(?:\*\*)?\s*[:：]\s*(?:\*\*)?/i;

const isFence = (line: string) => /^\s*```/.test(line);

export function messageOutput(content: string) {
  const sources = new Map<string, string>();
  const keptLines: string[] = [];
  let inFence = false;
  for (const line of content.replace(/\r\n?/g, "\n").split("\n")) {
    if (isFence(line)) {
      inFence = !inFence;
      keptLines.push(line);
      continue;
    }
    if (inFence || !sourceLine.test(line)) {
      keptLines.push(line);
      continue;
    }
    let found = false;
    for (const match of line.matchAll(/\[([^\]]+)\]\(<?(https?:\/\/[^)\s>]+)>?\)|(https?:\/\/[^\s<>，。；、]+)/g)) {
      try {
        const url = new URL(match[2] ?? match[3]);
        if (url.username || url.password) continue;
        found = true;
        sources.set(url.href, match[1] || url.hostname);
      } catch { /* Preserve malformed source lines as message text. */ }
    }
    if (!found) keptLines.push(line);
  }
  const chunks: string[] = [];
  let current: string[] = [];
  inFence = false;
  for (const line of keptLines) {
    if (isFence(line)) {
      inFence = !inFence;
      current.push(line);
    } else if (!inFence && /^---\s*$/.test(line)) {
      const part = current.join("\n").trim();
      if (part) chunks.push(part);
      current = [];
    } else {
      current.push(line);
    }
  }
  const tail = current.join("\n").trim();
  if (tail) chunks.push(tail);
  return { chunks, sources: [...sources].map(([url, title]) => ({ url, title })) };
}

function safeHref(raw: string): string | null {
  const trimmed = raw.trim().replace(/^<(.+)>$/, "$1");
  try {
    const url = new URL(trimmed);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) return null;
    return url.href;
  } catch {
    return null;
  }
}

const inlinePattern = /`([^`\n]+)`|\[([^\]]+)\]\((<[^>\n]+>|[^)\s]+)\)|\*\*([^*\n]+(?:\*(?!\*)[^*\n]*)*)\*\*|__([^_\n]+(?:_(?!_)[^_\n]*)*)__|~~([^~\n]+)~~|\*([^*\n]+)\*|(?<=^|\s)_([^_\n]+)_(?=\s|$|[.,!?;:，。！？；：])/g;

function renderInline(text: string, keyPrefix: string, depth = 0): ReactNode[] {
  if (depth > 4 || !text) return [text];
  const nodes: ReactNode[] = [];
  let cursor = 0;
  let index = 0;
  inlinePattern.lastIndex = 0;
  for (const match of text.matchAll(inlinePattern)) {
    const start = match.index ?? 0;
    if (start > cursor) nodes.push(text.slice(cursor, start));
    const key = `${keyPrefix}-${index++}`;
    if (match[1] !== undefined) {
      nodes.push(<code key={key}>{match[1]}</code>);
    } else if (match[2] !== undefined && match[3] !== undefined) {
      const href = safeHref(match[3]);
      if (href) {
        nodes.push(<a key={key} href={href} target="_blank" rel="noopener noreferrer">{renderInline(match[2], key, depth + 1)}</a>);
      } else {
        nodes.push(match[2]);
      }
    } else if (match[4] !== undefined || match[5] !== undefined) {
      nodes.push(<strong key={key}>{renderInline(match[4] ?? match[5], key, depth + 1)}</strong>);
    } else if (match[6] !== undefined) {
      nodes.push(<del key={key}>{renderInline(match[6], key, depth + 1)}</del>);
    } else if (match[7] !== undefined || match[8] !== undefined) {
      nodes.push(<em key={key}>{renderInline(match[7] ?? match[8], key, depth + 1)}</em>);
    }
    cursor = start + match[0].length;
  }
  if (cursor < text.length) nodes.push(text.slice(cursor));
  return nodes;
}

type MarkdownBlock =
  | { type: "code"; content: string }
  | { type: "heading"; level: 1 | 2 | 3 | 4 | 5 | 6; text: string }
  | { type: "blockquote"; lines: string[] }
  | { type: "ul"; items: string[] }
  | { type: "ol"; items: string[] }
  | { type: "paragraph"; lines: string[] };

const headingMatch = (line: string) => /^(#{1,6})\s+(.+?)\s*#*$/.exec(line);
const isQuote = (line: string) => /^\s*>/.test(line);
const ulMatch = (line: string) => /^\s*[-*+]\s+(.+)$/.exec(line);
const olMatch = (line: string) => /^\s*\d+\.\s+(.+)$/.exec(line);

function parseBlocks(source: string): MarkdownBlock[] {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const blocks: MarkdownBlock[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    if (isFence(line)) {
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !isFence(lines[i])) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length && isFence(lines[i])) i++;
      blocks.push({ type: "code", content: codeLines.join("\n") });
      continue;
    }
    const heading = headingMatch(line);
    if (heading) {
      blocks.push({ type: "heading", level: heading[1].length as 1 | 2 | 3 | 4 | 5 | 6, text: heading[2] });
      i++;
      continue;
    }
    if (isQuote(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && isQuote(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ""));
        i++;
      }
      blocks.push({ type: "blockquote", lines: quoteLines });
      continue;
    }
    if (ulMatch(line)) {
      const items: string[] = [];
      while (i < lines.length) {
        const matched = ulMatch(lines[i]);
        if (!matched) break;
        items.push(matched[1]);
        i++;
      }
      blocks.push({ type: "ul", items });
      continue;
    }
    if (olMatch(line)) {
      const items: string[] = [];
      while (i < lines.length) {
        const matched = olMatch(lines[i]);
        if (!matched) break;
        items.push(matched[1]);
        i++;
      }
      blocks.push({ type: "ol", items });
      continue;
    }
    const paraLines: string[] = [];
    while (i < lines.length && lines[i].trim() && !isFence(lines[i]) && !headingMatch(lines[i]) && !isQuote(lines[i]) && !ulMatch(lines[i]) && !olMatch(lines[i])) {
      paraLines.push(lines[i]);
      i++;
    }
    if (paraLines.length) blocks.push({ type: "paragraph", lines: paraLines });
  }
  return blocks;
}

function renderBlocks(blocks: MarkdownBlock[], keyPrefix: string): ReactNode[] {
  return blocks.map((block, index) => {
    const key = `${keyPrefix}-${index}`;
    switch (block.type) {
      case "code":
        return <pre key={key}><code>{block.content}</code></pre>;
      case "heading": {
        const children = renderInline(block.text, key);
        if (block.level === 1) return <h1 key={key}>{children}</h1>;
        if (block.level === 2) return <h2 key={key}>{children}</h2>;
        if (block.level === 3) return <h3 key={key}>{children}</h3>;
        if (block.level === 4) return <h4 key={key}>{children}</h4>;
        if (block.level === 5) return <h5 key={key}>{children}</h5>;
        return <h6 key={key}>{children}</h6>;
      }
      case "blockquote":
        return <blockquote key={key}>{renderBlocks(parseBlocks(block.lines.join("\n")), key)}</blockquote>;
      case "ul":
        return <ul key={key}>{block.items.map((item, idx) => <li key={`${key}-u-${idx}`}>{renderInline(item, `${key}-u-${idx}`)}</li>)}</ul>;
      case "ol":
        return <ol key={key}>{block.items.map((item, idx) => <li key={`${key}-o-${idx}`}>{renderInline(item, `${key}-o-${idx}`)}</li>)}</ol>;
      case "paragraph":
        return <p key={key}>{block.lines.map((line, idx) => <Fragment key={`${key}-l-${idx}`}>
          {idx > 0 && <br />}{renderInline(line, `${key}-l-${idx}`)}
        </Fragment>)}</p>;
    }
  });
}

export function MessageText({ text }: { text: string }) {
  return <>{renderBlocks(parseBlocks(text), "md")}</>;
}

export function MessageMenu({ close, copy, reply }: { close(restore?: boolean): void; copy(): void; reply(): void }) {
  const ref = useRef<HTMLDivElement>(null);
  const copyButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    copyButton.current?.focus({ preventScroll: true });
    function outside(event: PointerEvent) {
      if (event.target instanceof Element && !ref.current?.contains(event.target) && !event.target.closest("[data-message-menu-trigger]")) close(false);
    }
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [close]);
  return <div ref={ref} className="web-pop-menu web-message-menu" onKeyDown={event => {
    if (event.key === "Escape") { event.stopPropagation(); close(); }
  }}>
    <button ref={copyButton} type="button" onClick={copy}><SurfaceIcon name="copy" />复制</button>
    <button type="button" onClick={reply}><SurfaceIcon name="reply" />回复</button>
  </div>;
}
