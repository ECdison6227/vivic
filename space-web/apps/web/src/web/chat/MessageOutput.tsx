import { useEffect, useRef } from "react";
import ReactMarkdown from "react-markdown";
import { SurfaceIcon } from "@/components/surface/SurfacePrimitives";

const sourceLine = /^\s*(?:\*\*)?(?:来源|Sources?)(?:\*\*)?\s*[:：]\s*(?:\*\*)?/i;

export function messageOutput(content: string) {
  const sources = new Map<string, string>();
  const text = content.split("\n").filter(line => {
    if (!sourceLine.test(line)) return true;
    let found = false;
    for (const match of line.matchAll(/\[([^\]]+)\]\(<?(https?:\/\/[^)\s>]+)>?\)|(https?:\/\/[^\s<>，。；、]+)/g)) {
      try {
        const url = new URL(match[2] ?? match[3]);
        if (url.username || url.password) continue;
        found = true;
        sources.set(url.href, match[1] || url.hostname);
      } catch { /* Preserve malformed source lines as message text. */ }
    }
    return !found;
  }).join("\n").trim();
  return { chunks: text.split(/\n---\s*\n/).filter(part => part.trim()), sources: [...sources].map(([url, title]) => ({ url, title })) };
}

export function MessageText({ text }: { text: string }) {
  return <ReactMarkdown components={{ a: props => <a {...props} target="_blank" rel="noopener noreferrer" /> }}>{text}</ReactMarkdown>;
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
