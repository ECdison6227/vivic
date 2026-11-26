import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ReactFlow, type Node, type NodeProps } from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { CoreCardView } from "@/cards/CoreCardView";
import { CanvasCardSurface } from "./CanvasCardSurface";
import { CANVAS_HEIGHT, READING_HEIGHT, type ScreenNode } from "@/display/screen/layout";

type TileData = { node: ScreenNode; focused: boolean; tabbable: boolean; expanded: boolean; open: (id: string) => void };
function Tile({ node, focused, tabbable, expanded, open }: TileData) {
  const { record, width, height } = node;
  const id = record.sourceData.coreId;
  const element = useRef<HTMLElement>(null);
  const [overflowing, setOverflowing] = useState(false);
  useEffect(() => {
    if (focused) element.current?.focus({ preventScroll: true });
  }, [focused, expanded]);
  useLayoutEffect(() => {
    if (expanded) {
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
  }, [record, width, height, expanded]);
  return <div className="screen-cell" style={{ width, height }}>
    <CanvasCardSurface ref={element} record={record} style={{ width, maxHeight: height, height: expanded ? height : undefined }}
      className="screen-tile" data-focused={focused || undefined} data-screen-id={id}
      data-overflow={overflowing ? "true" : undefined}
      data-screen-expanded={expanded || undefined} role={expanded ? "article" : "button"} tabIndex={tabbable ? 0 : -1}
      aria-label={record.displayProps.title} onClick={event => {
        if (expanded || (event.target instanceof Element && event.target.closest("a[href], [data-readonly-checklist] .vivic-core-list li"))) return;
        open(id);
      }}>
      <CoreCardView card={record} />
    </CanvasCardSurface>
  </div>;
}
const nodeTypes = { screen: ({ data }: NodeProps<Node<TileData>>) => <Tile {...data} /> };
const viewport = { x: 0, y: 0, zoom: 1 };
export function ScreenCanvas({ layer, nodes, focusedId, defaultTab, open, simple, left, width }: {
  layer: "persistent" | "stage" | "reading"; nodes: ScreenNode[]; focusedId?: string; defaultTab?: boolean;
  open: (id: string) => void;
  simple: boolean; left: number; width: number;
}) {
  const expanded = layer === "reading";
  const flowNodes = nodes.map((node, index) => ({ id: node.record.id, type: "screen",
    position: { x: node.x, y: node.y }, width: node.width,
    data: { node, tabbable: focusedId ? focusedId === node.record.sourceData.coreId : index === 0 && Boolean(defaultTab),
      focused: focusedId === node.record.sourceData.coreId, expanded, open } }));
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
