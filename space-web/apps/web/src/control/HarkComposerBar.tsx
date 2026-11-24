import type { FormEventHandler, ReactNode } from "react";
import { HarkSurface } from "@/components/hark/HarkPrimitives";

/** Shared shell for Space's composer. Each client owns its input and transport. */
export function HarkComposerBar({ children, onSubmit }: { children: ReactNode; onSubmit: FormEventHandler<HTMLFormElement> }) {
  return <HarkSurface className="vivic-composer-shell">
    <form className="vivic-composer-bar" onSubmit={onSubmit}>{children}</form>
  </HarkSurface>;
}
