import { z } from "zod";
import { CommonShape } from "./cardCommon";
import { CoreBlocksSchema } from "./coreBlockSchema";

/**
 * A card that lives in Vivic Core and only carries L0 blocks (made on the phone,
 * a browser-task result, a home panel). Space draws the blocks as they are.
 */
export const CoreCardSchema = z.strictObject({
  ...CommonShape,
  type: z.literal("CoreCard"),
  displayProps: z.strictObject({
    title: z.string().trim().min(1).max(80),
    kind: z.enum(["reply", "task", "pinned", "doc"]),
    blocks: CoreBlocksSchema,
    /** Why the data may be old (refresh failed…); absent when fresh. */
    stale: z.string().max(120).optional(),
  }),
  sourceData: z.looseObject({ coreId: z.string().min(1).max(128) }),
});
export type CoreCard = z.infer<typeof CoreCardSchema>;
