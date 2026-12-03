import { useLayoutEffect, useRef, type ReactNode } from "react";

export function WebOverlay({ title, className, close, children }: {
  title: string; className: string; close(): void; children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return <dialog ref={ref} className={className} aria-label={title}
    onCancel={event => { event.preventDefault(); close(); }}
    onClick={event => { if (event.target === event.currentTarget) close(); }}>
    {children}
  </dialog>;
}
