import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ReactFlow, type Node, type NodeProps } from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { CoreCardView } from "@/cards/CoreCardView";
import { CanvasCardSurface } from "./CanvasCardSurface";
import { CANVAS_HEIGHT, READING_HEIGHT, type ScreenNode } from "@/display/screen/layout";

type RenderCard = (record: ScreenNode["record"]) => ReactNode;
type TileData = { node: ScreenNode; focused: boolean; tabbable: boolean; expanded: boolean; responsive?: boolean; renderCard?: RenderCard; actions?: ReactNode; open: (id: string) => void };
function Tile({ node, focused, tabbable, expanded, responsive, renderCard, actions, open }: TileData) {
  const { record, width, height } = node;
  const id = record.sourceData.coreId;
  const element = useRef<HTMLElement>(null);
  const [overflowing, setOverflowing] = useState(false);
  useEffect(() => {
    if (focused) element.current?.focus({ preventScroll: true });
  }, [focused, expanded]);
  useLayoutEffect(() => {
    if (expanded || responsive) {
      setOverflowing(false);
      return;
    }
    const tile = element.current;
    const card = tile?.querySelector<HTMLElement>(".vivic-core-card");
    if (!tile || !card) {
      setOverflowing(false);
      return;
    }
    let active = true;
    const measure = () => {
      if (!active) return;
      setOverflowing(card.scrollHeight - card.clientHeight > 1);
    };
    measure();
    void document.fonts?.ready?.then(measure);
    if (typeof ResizeObserver !== "function") return () => { active = false; };
    const observer = new ResizeObserver(measure);
    observer.observe(tile);
    observer.observe(card);
    return () => { active = false; observer.disconnect(); };
  }, [record, width, height, expanded, responsive]);
  return <div className="screen-cell" style={responsive ? undefined : { width, height }}>
    <CanvasCardSurface ref={element} record={record} style={responsive ? undefined : { width, maxHeight: height, height: expanded ? height : undefined }}
      className="screen-tile" data-focused={focused || undefined} data-screen-id={id}
      data-overflow={overflowing ? "true" : undefined}
      data-screen-expanded={expanded || undefined} role={expanded ? "article" : "button"} tabIndex={tabbable ? 0 : -1}
      aria-label={record.displayProps.title} onKeyDown={event => {
        if (responsive && !expanded && event.target === event.currentTarget && ["Enter", " "].includes(event.key)) {
          event.preventDefault(); open(id);
        }
      }} onClick={event => { if (!expanded && (!responsive || !(event.target as Element).closest("a"))) open(id); }}>
      {renderCard ? renderCard(record) : <CoreCardView card={record} />}
    </CanvasCardSurface>
    {actions}
  </div>;
}
const nodeTypes = { screen: ({ data }: NodeProps<Node<TileData>>) => <Tile {...data} /> };
const viewport = { x: 0, y: 0, zoom: 1 };
export function ScreenCanvas({ layer, nodes, focusedId, defaultTab, open, simple, left, width, responsive, renderCard, renderActions }: {
  layer: "persistent" | "stage" | "reading"; nodes: ScreenNode[]; focusedId?: string; defaultTab?: boolean;
  open: (id: string) => void; renderCard?: RenderCard; renderActions?: (id: string) => ReactNode;
} & ({ responsive: true; simple?: never; left?: never; width?: never }
  | { responsive?: false; simple: boolean; left: number; width: number })) {
  const expanded = layer === "reading";
  if (responsive) return <section aria-label={{ persistent: "常驻卡片", stage: "回复卡片", reading: "卡片全文" }[layer]}
    className="web-card-grid" data-screen-layer={layer}>
    {nodes.map(node => <Tile key={node.record.id} node={node} open={open} expanded={expanded} responsive
      focused={false} tabbable renderCard={renderCard} actions={renderActions?.(node.record.sourceData.coreId)} />)}
  </section>;
  const flowNodes = nodes.map((node, index) => ({ id: node.record.id, type: "screen",
    position: { x: node.x, y: node.y }, width: node.width,
    data: { node, tabbable: focusedId ? focusedId === node.record.sourceData.coreId : index === 0 && Boolean(defaultTab),
      focused: focusedId === node.record.sourceData.coreId, expanded, renderCard, open } }));
  return <section aria-label={{ persistent: "常驻卡片", stage: "回复卡片", reading: "卡片全文" }[layer]}
    className="screen-layer" data-screen-layer={layer} style={{ left, width, height: expanded ? READING_HEIGHT : CANVAS_HEIGHT }}>
    {simple || layer === "persistent" ? flowNodes.map(({ id, position, data }) => <div key={id} className="screen-static-node"
      style={{ left: position.x, top: position.y }}><Tile {...data} /></div>) :
      <ReactFlow nodes={flowNodes} nodeTypes={nodeTypes} viewport={viewport} panOnDrag={false} panOnScroll={false}
        zoomOnScroll={false} zoomOnPinch={false} zoomOnDoubleClick={false} nodesDraggable={false}
        nodesConnectable={false} elementsSelectable={false} nodesFocusable={false} edgesFocusable={false}
        preventScrolling={false} proOptions={{ hideAttribution: true }} />}
  </section>;
}
