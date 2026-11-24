import type { CoreCard } from "@/contracts";
import { relayout, type CardState } from "@/state/canvasStore";
import type { DisplayCard } from "../core/board";

// A full-width tile still leaves the 5% safe area when its focus scale reaches 1.05.
export const CANVAS_WIDTH = 1640;
export const CANVAS_HEIGHT = 760;
export const RAIL_WIDTH = 372;
export const STAGE_OFFSET = RAIL_WIDTH + 72;

export const READING_HEIGHT = 920;
export const SINGLE_WIDTH = 1040;

export type ScreenNode = { record: CoreCard; x: number; y: number; width: number; height: number };
export type Direction = "left" | "right" | "up" | "down";

/** Project this page into the Space grid, using TV-sized cells in a 1080p design viewport. */
export function projectPage(cards: DisplayCard[], expanded: boolean, areaWidth = CANVAS_WIDTH): ScreenNode[] {
  if (!cards.length) return [];
  const columns = expanded ? 1 : areaWidth < CANVAS_WIDTH ? Math.min(cards.length, 2) : cards.length === 4 ? 2 : Math.min(cards.length, 3);
  const rows = Math.ceil(cards.length / columns);
  const width = (areaWidth - (columns - 1) * 48) / columns;
  const height = ((expanded ? READING_HEIGHT : CANVAS_HEIGHT) - (rows - 1) * 40) / rows;
  const entries = cards.map(({ record }) => ({ record: { ...record, layout: { ...record.layout, width, height } } }));
  const placed = relayout(entries, undefined, undefined, columns);
  const nodes = placed.map(({record}) => ({ record: record as CoreCard, ...record.layout, height }));
  // A single reply card reads like a page, not a banner: cap its measure and centre it.
  if (nodes.length === 1 && !expanded && nodes[0].width > SINGLE_WIDTH) {
    const x = nodes[0].x + (nodes[0].width - SINGLE_WIDTH) / 2;
    const record = { ...nodes[0].record, layout: { ...nodes[0].record.layout, x, width: SINGLE_WIDTH } };
    return [{ ...nodes[0], record, x, width: SINGLE_WIDTH }];
  }
  return nodes;
}

export function projectRail(cards: DisplayCard[]): ScreenNode[] {
  return cards.map(({ record }, index) => {
    const layout = { ...record.layout, x: 0, y: index * 154, width: RAIL_WIDTH, height: 136 };
    return { record: { ...record, layout }, ...layout };
  });
}

/** Idle Space: the pinned cards stand in a readable column on the right, the clock owns the left. */
export const AMBIENT_LIMIT = 3;
export const AMBIENT_WIDTH = 780;
export function projectAmbient(cards: DisplayCard[], selectedId?: string): ScreenNode[] {
  // Keep the remote's selection on screen: slide the three-card window to include it.
  const selected = Math.max(0, cards.findIndex(card => card.id === selectedId));
  const start = Math.max(0, Math.min(selected - AMBIENT_LIMIT + 1, cards.length - AMBIENT_LIMIT));
  const shown = cards.slice(start, start + AMBIENT_LIMIT);
  const gap = 28;
  const height = Math.min(360, (CANVAS_HEIGHT + 120 - (shown.length - 1) * gap) / Math.max(1, shown.length));
  const top = (CANVAS_HEIGHT - (height * shown.length + gap * (shown.length - 1))) / 2;
  return shown.map(({ record }, index) => {
    const layout = { ...record.layout, x: CANVAS_WIDTH - AMBIENT_WIDTH, y: top + index * (height + gap), width: AMBIENT_WIDTH, height };
    return { record: { ...record, layout }, ...layout };
  });
}

export function pageEntries(nodes: ScreenNode[]): CardState[] {
  return nodes.map(({ record }) => ({ record }));
}

/** Nearest centre in the requested half-plane; prefer the same row/column over diagonals. */
export function nearest(nodes: ScreenNode[], currentId: string, direction: Direction): string | undefined {
  const current = nodes.find(node => node.record.sourceData.coreId === currentId);
  if (!current) return nodes[0]?.record.sourceData.coreId;
  const horizontal = direction === "left" || direction === "right";
  const sign = direction === "left" || direction === "up" ? -1 : 1;
  let best: ScreenNode | undefined;
  let distance = Infinity;
  for (const node of nodes) {
    if (node === current) continue;
    const dx = (node.x + node.width / 2) - (current.x + current.width / 2);
    const dy = (node.y + node.height / 2) - (current.y + current.height / 2);
    const forward = sign * (horizontal ? dx : dy);
    const lateral = Math.abs(horizontal ? dy : dx);
    if (forward <= 0 || lateral > forward) continue;
    const score = dx * dx + dy * dy;
    if (score < distance) { best = node; distance = score; }
  }
  return best?.record.sourceData.coreId;
}
