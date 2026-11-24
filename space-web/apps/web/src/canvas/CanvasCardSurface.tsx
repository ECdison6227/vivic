import { HarkSurface, type HarkSurfaceProps } from "@/components/hark/HarkPrimitives";
import type { CardRecord } from "@/contracts";

/** The same Hark card material for interactive and read-only canvas nodes. */
export function CanvasCardSurface({ record, className = "", ...props }: HarkSurfaceProps & { record: CardRecord }) {
  return <HarkSurface className={`vivic-card ${className}`} data-card-id={record.id} data-scene-type={record.type} {...props} />;
}
