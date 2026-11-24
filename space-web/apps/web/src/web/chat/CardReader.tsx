import { useRef, useState } from "react";
import { motion } from "motion/react";
import { SurfaceIcon } from "@/components/surface/SurfacePrimitives";
import { ScreenCanvas } from "@/canvas/ScreenCanvas";
import { projectPage } from "@/display/screen/layout";
import type { DisplayCard } from "@/display/core/board";
import { useSystemReducedMotion } from "@/motion/useMotionVisibility";
import { WebCardBody } from "../WebCardBody";
import type { CoreApi } from "../coreApi";
import { WebOverlay } from "../WebOverlay";
import { cardMarkdown } from "./cardMarkdown";

export function CardReader({ card, api, onUpdate, close, reply }: {
  card: DisplayCard; api: CoreApi; onUpdate(card: DisplayCard): void; close(): void; reply?: () => void;
}) {
  const [menu, setMenu] = useState(false);
  const [notice, setNotice] = useState("");
  const more = useRef<HTMLButtonElement>(null);
  const reduced = useSystemReducedMotion();
  const title = card.record.displayProps.title;
  const markdown = () => cardMarkdown(card.record.displayProps);
  function download() {
    const url = URL.createObjectURL(new Blob([markdown()], { type: "text/markdown;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = title.replace(/[\\/:*?"<>|]/g, "_") + ".md";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    setMenu(false);
    more.current?.focus();
  }
  return <WebOverlay title={title} className="web-reader" close={close}>
    <header className="web-reader-bar">
      <button type="button" className="web-round" aria-label="关闭" autoFocus onClick={close}><SurfaceIcon name="close" /></button>
      <span>{title}</span>
      <button ref={more} type="button" className="web-round" aria-label="摘要操作" aria-expanded={menu}
        onClick={() => setMenu(!menu)}><SurfaceIcon name="more" /></button>
      {menu && <div className="web-pop-menu web-reader-menu">
        {reply && <button type="button" onClick={reply}><SurfaceIcon name="reply" />回复</button>}
        <button type="button" onClick={async () => {
          try { await navigator.clipboard.writeText(markdown()); setNotice("已复制"); }
          catch { setNotice("复制失败"); }
          setMenu(false);
          more.current?.focus();
        }}><SurfaceIcon name="copy" />复制</button>
        <button type="button" onClick={download}><SurfaceIcon name="download" />下载为 Markdown</button>
      </div>}
      {notice && <small role="status" className="web-reader-notice">{notice}</small>}
    </header>
    <motion.div className="web-reader-sheet" initial={reduced ? false : { opacity: 0, filter: "blur(4px)" }}
      animate={{ opacity: 1, filter: "blur(0px)", transitionEnd: { filter: "none" } }} transition={{ duration: reduced ? 0 : .2, ease: "easeOut" }}>
      <ScreenCanvas responsive layer="reading" nodes={projectPage([card], true)} open={() => {}}
        renderCard={record => <WebCardBody card={{ ...card, record }} api={api} onUpdate={onUpdate} />} />
    </motion.div>
  </WebOverlay>;
}
