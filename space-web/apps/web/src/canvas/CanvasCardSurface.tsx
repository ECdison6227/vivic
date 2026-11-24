import { Surface, type SurfaceProps } from "@/components/surface/SurfacePrimitives";
import type { CardRecord } from "@/contracts";

/** Shared card surface material for interactive and read-only canvas nodes. */
export function CanvasCardSurface({ record, className = "", ...props }: SurfaceProps & { record: CardRecord }) {
  return <Surface className={`vivic-card ${className}`} data-card-id={record.id} data-scene-type={record.type} {...props} />;
}
