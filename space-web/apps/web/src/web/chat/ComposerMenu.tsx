import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Surface, SurfaceIcon } from "@/components/surface/SurfacePrimitives";

/** Attachment-menu popover using native React state; keeps children mounted while closed. */
export function ComposerMenu({ children, keepMounted = true }: { children(close: () => void): ReactNode; keepMounted?: boolean }) {
  const [open, setOpen] = useState(false);
  const host = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const close = useCallback(() => {
    setOpen(false);
    trigger.current?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    if (!open) return;
    function onPointerDown(event: PointerEvent) {
      const target = event.target instanceof Element ? event.target : null;
      if (!target || host.current?.contains(target)) return;
      if (target.closest('[role="dialog"],dialog')) return;
      setOpen(false);
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape" && !event.isComposing) {
        event.preventDefault();
        close();
      }
    }
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open, close]);

  return <div ref={host} className="vivic-composer-menu-anchor">
    <button ref={trigger} type="button" className="vivic-composer-icon" aria-label="添加内容" title="添加内容"
      aria-expanded={open} aria-haspopup="menu" data-vivic-add onClick={() => setOpen(current => !current)}>
      <SurfaceIcon name="add" size={18} />
    </button>
    {(keepMounted || open) && <Surface as="div" className="vivic-composer-menu" aria-label="添加内容"
      data-state={open ? "open" : "closed"} aria-hidden={open ? undefined : true} inert={open ? undefined : true}>
      {children(close)}
    </Surface>}
  </div>;
}
