import type { ReactNode } from "react";
import { motion, useIsPresent } from "motion/react";

/** A departing reply fades behind its replacement and can no longer capture the remote. */
export function StageTransition({ children }: { children: ReactNode }) {
  const present = useIsPresent();
  return <motion.div className="screen-reply-transition" aria-hidden={!present || undefined} inert={!present || undefined}
    initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -6 }}
    transition={{ duration: .24, ease: [.2, .8, .2, 1] }}>{children}</motion.div>;
}
