import type { FormEventHandler, ReactNode } from "react";
import { Surface } from "@/components/surface/SurfacePrimitives";

/** Shared shell for the web chat composer. */
export function ComposerBar({ children, onSubmit }: { children: ReactNode; onSubmit: FormEventHandler<HTMLFormElement> }) {
  return <Surface className="vivic-composer-shell">
    <form className="vivic-composer-bar" onSubmit={onSubmit}>{children}</form>
  </Surface>;
}
