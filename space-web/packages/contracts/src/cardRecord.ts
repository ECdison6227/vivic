import { z } from "zod";
import { CommonShape } from "./cardCommon";
import { CoreBlocksSchema, HttpUrlSchema } from "./coreBlockSchema";

const nonEmpty = z.string().refine(v => v.trim().length > 0, "内容不能为空");
const isValidTimeZone = (zone: string) => {
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
};
const isSafeMemoryRef = (ref: string) => {
  const path = ref.trim().replaceAll("\\", "/");
  const parts = path.split("/").filter(part => part && part !== ".");
  return !path.startsWith("/") && !path.endsWith("/") && !path.includes("\0") && !parts.includes("..")
    && parts[0] === "memory" && parts.length >= 2;
};

export const PanelSourceSchema = z.strictObject({
  brand: nonEmpty,
  label: z.string().max(60).optional(),
});
export const PanelSourcesSchema = z.array(PanelSourceSchema);
export type PanelSource = z.infer<typeof PanelSourceSchema>;

export const PanelButtonSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("prompt"), label: z.string().min(1).max(40), prompt: nonEmpty,
    compose: z.boolean(), targetSessionKey: nonEmpty.optional(), agentId: nonEmpty.optional() }),
  z.strictObject({ kind: z.literal("url"), label: z.string().min(1).max(40), url: HttpUrlSchema }),
]);
export const PanelButtonsSchema = z.array(PanelButtonSchema).max(2);
export type PanelButton = z.infer<typeof PanelButtonSchema>;

export const PanelRefreshSchema = z.strictObject({
  rhythm: z.enum(["none", "hourly", "daily"]),
  at: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/).optional(),
  timezone: nonEmpty.refine(isValidTimeZone, "需要有效的时区"),
  source: z.discriminatedUnion("type", [
    z.strictObject({ type: z.literal("memory_file"), ref: z.string().refine(isSafeMemoryRef, "文件路径必须在助手工作区的 memory/ 下") }),
    z.strictObject({ type: z.literal("url"), ref: HttpUrlSchema.refine(value => {
      try {
        const { username, password } = new URL(value);
        return !username && !password;
      } catch { return false; }
    }, "来源网址不能内嵌用户名或密码") }),
  ]),
  use: nonEmpty,
});
export type PanelRefresh = z.infer<typeof PanelRefreshSchema>;

export const RefreshStatusSchema = z.string().trim().min(1).max(64);
export type RefreshStatus = z.infer<typeof RefreshStatusSchema>;

export const RefreshedAtSchema = z.union([
  z.number().finite(),
  z.iso.datetime({ offset: true, local: true }),
]);
export type RefreshedAt = z.infer<typeof RefreshedAtSchema>;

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
    sources: PanelSourcesSchema.optional(),
    buttons: PanelButtonsSchema.optional(),
    refreshStatus: RefreshStatusSchema.optional(),
    refreshError: z.string().max(120).optional(),
    refreshedAt: RefreshedAtSchema.optional(),
    refreshCheckedAt: RefreshedAtSchema.optional(),
    readonlyChecklist: z.boolean().optional(),
  }),
  sourceData: z.looseObject({ coreId: z.string().min(1).max(128) }),
});
export type CoreCard = z.infer<typeof CoreCardSchema>;
