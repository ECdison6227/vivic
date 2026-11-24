import { z } from "zod";

/** Vivic Core L0 blocks (mirrors vivicloud cli/src/panels.ts limits). No other imports: cardRecord depends on it. */
export const ToneSchema = z.enum(["neutral", "accent", "green", "orange", "red", "blue"]);
const s = (max: number) => z.string().max(max);
const LocalDate = z.string().regex(/^\d{4}-\d{2}-\d{2}( \d{2}:\d{2})?$/);
export const CoreListItemIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

/** Mind map: three levels at most (root → branches → leaves), mirroring Core's limits. */
const mindLabel = s(24).min(1);
const MindLeafSchema = z.strictObject({ label: mindLabel });
const MindBranchSchema = z.strictObject({ label: mindLabel, children: z.array(MindLeafSchema).max(6).optional() });
export const MindRootSchema = z.strictObject({ label: mindLabel, children: z.array(MindBranchSchema).max(6).optional() })
  .refine(root => 1 + (root.children ?? []).reduce((n, b) => n + 1 + (b.children?.length ?? 0), 0) <= 40, "思维导图最多 40 个节点");
export type MindNode = { label: string; children?: MindNode[] };

export const CoreBlockSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("stats"), items: z.array(z.strictObject({ label: s(12).min(1), value: s(10).min(1), unit: s(6).optional(), note: s(20).optional(), tone: ToneSchema.optional() })).min(1).max(3) }),
  z.strictObject({ type: z.literal("countdown"), title: s(24).optional(), items: z.array(z.strictObject({ label: s(20).min(1), date: LocalDate, note: s(30).optional() })).min(1).max(4) }),
  z.strictObject({ type: z.literal("progress"), title: s(24).optional(), items: z.array(z.strictObject({ label: s(20).min(1), value: z.number().int().min(0).max(100), note: s(24).optional(), tone: ToneSchema.optional() })).min(1).max(6) }),
  z.strictObject({ type: z.literal("stages"), title: s(24).optional(), items: z.array(z.strictObject({ label: s(10).min(1), state: z.enum(["done", "current", "todo", "blocked"]), date: LocalDate.optional(), note: s(30).optional() })).min(1).max(6) }),
  z.strictObject({ type: z.literal("list"), title: s(24).optional(), ordered: z.literal(true).optional(), items: z.array(z.strictObject({ id: CoreListItemIdSchema.optional(), title: s(40).min(1), note: s(80).optional(), tag: s(8).optional(), tone: ToneSchema.optional(), date: LocalDate.optional(), done: z.boolean().optional() })).min(1).max(12) }),
  z.strictObject({ type: z.literal("table"), title: s(24).optional(), columns: z.array(s(10).min(1)).min(1).max(4), rows: z.array(z.strictObject({ cells: z.array(s(24)), tone: ToneSchema.optional() })).min(1).max(12) }),
  z.strictObject({ type: z.literal("text"), text: s(300).min(1) }),
  z.strictObject({ type: z.literal("mindmap"), title: s(24).optional(), root: MindRootSchema }),
  z.strictObject({ type: z.literal("links"), title: s(24).optional(), items: z.array(z.strictObject({ title: s(30).min(1), url: z.string().max(500).regex(/^https?:\/\//i), note: s(30).optional() })).min(1).max(6) }),
]);
export type CoreBlock = z.infer<typeof CoreBlockSchema>;
export const CoreBlocksSchema = z.array(CoreBlockSchema).min(1).max(6);

export type Tone = z.infer<typeof ToneSchema>;
