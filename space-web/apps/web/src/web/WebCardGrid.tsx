import type { ReactNode } from "react";
import type { CoreCard } from "@vivic/contracts";
import { CanvasCardSurface } from "@/canvas/CanvasCardSurface";
import { CoreCardView } from "@/cards/CoreCardView";
import type { ScreenNode } from "@/display/screen/layout";

export function WebCardGrid({ layer, nodes, open, renderCard, renderActions }: {
  layer: "persistent" | "stage" | "reading";
  nodes: ScreenNode[];
  open: (id: string) => void;
  renderCard?: (record: CoreCard) => ReactNode;
  renderActions?: (id: string) => ReactNode;
}) {
  const expanded = layer === "reading";
  return <section aria-label={{ persistent: "常驻卡片", stage: "回复卡片", reading: "卡片全文" }[layer]}
    className="web-card-grid" data-screen-layer={layer}>
    {nodes.map(node => {
      const id = node.record.sourceData.coreId;
      return <div key={node.record.id} className="screen-cell">
        <CanvasCardSurface record={node.record} className="screen-tile" data-screen-id={id}
          data-screen-expanded={expanded || undefined} role={expanded ? "article" : "button"} tabIndex={0}
          aria-label={node.record.displayProps.title}
          onKeyDown={event => {
            if (!expanded && event.target === event.currentTarget && ["Enter", " "].includes(event.key)) {
              event.preventDefault();
              open(id);
            }
          }}
          onClick={event => {
            if (!expanded && !(event.target as Element).closest("a")) open(id);
          }}>
          {renderCard ? renderCard(node.record) : <CoreCardView card={node.record} />}
        </CanvasCardSurface>
        {renderActions?.(id)}
      </div>;
    })}
  </section>;
}
