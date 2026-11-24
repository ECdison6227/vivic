import { Surface, type SurfaceProps } from "@/components/surface/SurfacePrimitives";
import type { CoreCard } from "@vivic/contracts";

/** Shared card surface material for interactive and read-only canvas nodes. */
export function CanvasCardSurface({ record, className = "", ...props }: SurfaceProps & { record: CoreCard }) {
  return <Surface className={`vivic-card ${className}`} data-card-id={record.id} data-scene-type={record.type} {...props} />;
}
