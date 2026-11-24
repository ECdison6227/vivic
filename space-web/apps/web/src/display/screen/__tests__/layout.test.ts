import { describe, expect, it } from "vitest";
import { toDisplayCard } from "../../core/board";
import { CANVAS_HEIGHT, CANVAS_WIDTH, READING_HEIGHT, nearest, projectPage } from "../layout";

const cards = Array.from({ length: 6 }, (_, i) => toDisplayCard({
  id: "tile-" + i, status: "active", pinned: true, title: "标题", blocks: [{ type: "text", text: "内容" }],
})!);

describe("read-only Space screen projection", () => {
  it("keeps every card within the design area and preserves the Core identity", () => {
    for (let count = 1; count <= cards.length; count++) {
      const nodes = projectPage(cards.slice(0, count), false);
      expect(nodes.map(n => n.record.sourceData.coreId)).toEqual(cards.slice(0, count).map(c => c.id));
      for (const node of nodes) {
        expect(node.x + node.width).toBeLessThanOrEqual(CANVAS_WIDTH);
        const left = (1920 - CANVAS_WIDTH) / 2 + node.x - .025 * node.width;
        expect(left).toBeGreaterThanOrEqual(96);
        expect(left + 1.05 * node.width).toBeLessThanOrEqual(1920 - 96);
        expect(node.y + node.height).toBeLessThanOrEqual(CANVAS_HEIGHT);
      }
    }
    expect(projectPage([cards[5]], true)[0]).toMatchObject({ x: 0, y: 0, width: CANVAS_WIDTH, height: READING_HEIGHT });
  });
  it("moves to the nearest card in the requested direction without wrapping across rows", () => {
    const nodes = projectPage(cards, false);
    expect(nearest(nodes, "tile-0", "down")).toBe("tile-3");
    expect(nearest(nodes, "tile-1", "right")).toBe("tile-2");
    expect(nearest(nodes, "tile-4", "up")).toBe("tile-1");
    expect(nearest(nodes, "tile-3", "left")).toBeUndefined();
  });
});
