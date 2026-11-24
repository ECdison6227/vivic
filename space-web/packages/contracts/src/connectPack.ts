/**
 * Vivic Connect 包格式 v0（`vivic.connect/v0`）
 *
 * 一个包 = 一个 JSON 文件：给语音模型的一个工具 + 怎么执行 + 结果怎么画成卡片。
 * - `builtin`：引用代码里的连接器（飞书日程、电脑办事），行为由代码保证；
 * - `cli`：声明式调用本机命令行。参数只能是枚举、带格式限制的字符串或有界整数，
 *   按数组传给进程（不经过 shell），模型永远拿不到可执行的命令行；
 *   输出按路径映射成 L0 组件，直接成卡，不经过大模型转述。
 */
import { z } from "zod";
import { CoreBlocksSchema, type CoreBlock } from "#core-block-schema";

const Name = z.string().regex(/^[a-z][a-z0-9_]{2,40}$/);
const Path = z.string().regex(/^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)*$/).max(120);
const Text = (max: number) => z.string().trim().min(1).max(max);

const blockedBins = new Set("sh bash zsh fish dash ksh csh tcsh env xargs python python3 node deno bun perl ruby php osascript lua awk sed find open sudo doas".split(" "));
const CliName = z.string().regex(/^[a-z0-9-]{1,40}$/).refine(name => !blockedBins.has(name), "此命令不能用于 Connect 包");

const ParamSchema = z.union([
  z.strictObject({ type: z.literal("string"), description: Text(120), enum: z.array(z.string().regex(/^(?!-)[A-Za-z0-9_+:.-]{1,40}$/)).min(1).max(20),
    /** How each value reads in a card title, e.g. { "today": "今天" }. */
    labels: z.record(z.string(), z.string().max(20)).optional() }),
  z.strictObject({ type: z.literal("string"), description: Text(120), pattern: z.string().max(80), maxLength: z.int().min(1).max(300) }),
  z.strictObject({ type: z.literal("integer"), description: Text(120), minimum: z.int(), maximum: z.int() }),
]);
export type ConnectParam = z.infer<typeof ParamSchema>;

/** `{{name}}` placeholders refer to tool parameters; nothing else is substituted. */
const Template = z.string().max(200);

const ListMap = z.strictObject({ type: z.literal("list"), items: Path, title: Path, note: Path.optional(), tag: Path.optional(), done: Path.optional(), date: Path.optional(), max: z.int().min(1).max(12).default(8) });
const TableMap = z.strictObject({ type: z.literal("table"), rows: Path, columns: z.array(z.strictObject({ label: Text(80), path: Path })).min(1).max(4), max: z.int().min(1).max(12).default(12) });
const TextMap = z.strictObject({ type: z.literal("text"), path: Path });
const StatsMap = z.strictObject({
  type: z.literal("stats"),
  items: z.array(z.strictObject({ label: Text(12), path: Path, unit: Text(6).optional() })).min(1).max(3),
});
export const ConnectPackIdSchema = z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*(\.[a-z0-9]+(-[a-z0-9]+)*)*$/).max(80);

export const ConnectPackSchema = z.strictObject({
  schema: z.literal("vivic.connect/v0"),
  id: ConnectPackIdSchema,
  name: Text(40),
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  description: Text(200),
  effect: z.enum(["read", "write"]).default("write"),
  author: z.string().max(60).optional(),
  /** What must exist on this machine; a pack whose requirements are missing is skipped, not an error. */
  requires: z.strictObject({ cli: z.array(CliName).max(4).optional(), env: z.array(z.string().regex(/^[A-Z][A-Z0-9_]{1,60}$/)).max(6).optional() }).optional(),
  tool: z.strictObject({
    name: Name,
    /** Spinner chip while it runs, e.g. "查飞书任务". */
    label: Text(20),
    /** For the voice model: when to call it. */
    description: Text(300),
    params: z.record(z.string().regex(/^[a-z][a-z0-9_]{0,30}$/), ParamSchema).default({}),
    required: z.array(z.string()).default([]),
  }),
  run: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("builtin"), builtin: z.enum(["feishu_agenda", "computer_task"]) }),
    z.strictObject({
      kind: z.literal("cli"),
      /** Must also be listed in requires.cli; resolved on PATH. */
      bin: CliName,
      args: z.array(Template).min(1).max(24),
      timeoutMs: z.int().min(1000).max(60_000).default(15_000),
      /** Dot path that must be truthy in the JSON output, e.g. "ok". */
      okPath: Path.optional(),
      errorPath: Path.optional(),
    }),
  ]),
  /** cli only: how the JSON output becomes one card. */
  card: z.strictObject({ title: Template, blocks: z.array(z.discriminatedUnion("type", [ListMap, TableMap, TextMap, StatsMap])).min(1).max(4), empty: Text(60) }).optional(),
}).superRefine((pack, ctx) => {
  for (const [index, name] of pack.tool.required.entries()) {
    if (!Object.hasOwn(pack.tool.params, name)) ctx.addIssue({ code: "custom", path: ["tool", "required", index], message: `没有定义参数 ${name}` });
  }
  for (const field of ["run", "card"] as const) {
    const used = JSON.stringify(pack[field] ?? {}).match(/\{\{([a-z0-9_]+)\}\}/g) ?? [];
    for (const m of used) if (!Object.hasOwn(pack.tool.params, m.slice(2, -2))) ctx.addIssue({ code: "custom", path: [field], message: `模板 ${m} 没有对应参数` });
  }
  if (pack.run.kind === "cli") {
    if (!pack.card) ctx.addIssue({ code: "custom", path: ["card"], message: "命令行包需要 card 映射" });
    if (!pack.requires?.cli?.includes(pack.run.bin)) ctx.addIssue({ code: "custom", path: ["requires", "cli"], message: "run.bin 必须写进 requires.cli" });
  }
  for (const [name, p] of Object.entries(pack.tool.params)) if ("pattern" in p) {
    try { new RegExp(p.pattern, "u"); } catch { ctx.addIssue({ code: "custom", path: ["tool", "params", name, "pattern"], message: "参数格式不是合法正则" }); }
  }
});
export type ConnectPack = z.infer<typeof ConnectPackSchema>;

export interface ConnectPackStatus {
  id: string;
  name: string;
  version: string | null;
  effect: ConnectPack["effect"] | null;
  requiresConfirmation?: boolean;
  sourceDir: string;
  file: string;
  userImported: boolean;
  status: "ok" | "skipped" | "error";
  reason?: string;
}

/** The function tool the voice model sees. */
export const connectTool = (pack: ConnectPack) => ({
  type: "function" as const, name: pack.tool.name, read_only: pack.effect === "read",
  execution_mode: pack.effect === "read" ? "async_query" : "async_effect",
  description: pack.tool.description,
  parameters: { type: "object", required: pack.tool.required, properties: Object.fromEntries(Object.entries(pack.tool.params).map(([k, p]) => [k,
    p.type === "integer" ? { type: "integer", description: p.description, minimum: p.minimum, maximum: p.maximum }
      : "enum" in p ? { type: "string", description: p.description, enum: p.enum }
        : { type: "string", description: p.description, pattern: `^(?:${p.pattern})$`, maxLength: p.maxLength }])) },
});

/** Validate model-supplied arguments strictly; undefined optional params stay out. */
export const connectArgs = (pack: ConnectPack, raw: unknown): { ok: true; args: Record<string, string> } | { ok: false; error: string } => {
  const input = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
  const args: Record<string, string> = {};
  for (const [name, p] of Object.entries(pack.tool.params)) {
    const v = input[name];
    if (v === undefined || v === null || v === "") {
      if (pack.tool.required.includes(name)) return { ok: false, error: `缺少参数 ${name}` };
      continue;
    }
    if (typeof v === "string" && v.startsWith("-")) return { ok: false, error: `参数 ${name} 不能以 - 开头` };
    if (p.type === "integer") {
      const n = typeof v === "number" ? v : Number(v);
      if (!Number.isInteger(n) || n < 0 || n < p.minimum || n > p.maximum) return { ok: false, error: `参数 ${name} 超出范围` };
      args[name] = String(n);
    } else if ("enum" in p) {
      if (typeof v !== "string" || !p.enum.includes(v)) return { ok: false, error: `参数 ${name} 不在可选值里` };
      args[name] = v;
    } else {
      if (typeof v !== "string" || v.length > p.maxLength || !new RegExp(`^(?:${p.pattern})$`, "u").test(v))
        return { ok: false, error: `参数 ${name} 格式不对` };
      args[name] = v;
    }
  }
  return { ok: true, args };
};

/** Fill `{{name}}`; an argument whose placeholder has no value is dropped together with its flag ("--x {{x}}" pairs). */
export const fillArgs = (templates: string[], args: Record<string, string>): string[] => {
  const out: string[] = [];
  for (let i = 0; i < templates.length; i++) {
    const t = templates[i]!;
    const missing = (t.match(/\{\{([a-z0-9_]+)\}\}/g) ?? []).some(m => args[m.slice(2, -2)] === undefined);
    if (missing) {
      if (/^\{\{[a-z0-9_]+\}\}$/.test(t) && /^--[\w-]+$/.test(templates[i - 1] ?? "")) out.pop();
      continue;
    }
    out.push(t.replace(/\{\{([a-z0-9_]+)\}\}/g, (_, k: string) => args[k]!));
  }
  return out;
};

export const pick = (value: unknown, path: string): unknown =>
  path.split(".").reduce<unknown>((v, key) => (v && typeof v === "object" ? (v as Record<string, unknown>)[key] : undefined), value);

const str = (v: unknown, max: number) => {
  if (v === undefined || v === null) return "";
  if (typeof v === "object") return "";
  return String(v).replace(/\s+/g, " ").trim().slice(0, max);
};
/** "YYYY-MM-DD HH:mm" when the value looks like a date or a millisecond/second timestamp. */
const asDate = (v: unknown): string | undefined => {
  const n = typeof v === "number" || /^\d{10,13}$/.test(String(v ?? "")) ? Number(v) : NaN;
  const d = Number.isFinite(n) ? new Date(n < 1e12 ? n * 1000 : n) : typeof v === "string" ? new Date(v) : null;
  if (!d || Number.isNaN(d.getTime())) return undefined;
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).formatToParts(d);
  const get = (t: string) => parts.find(p => p.type === t)?.value ?? "00";
  return `${get("year")}-${get("month")}-${get("day")} ${get("hour") === "24" ? "00" : get("hour")}:${get("minute")}`;
};

/** Map CLI JSON output to validated L0 blocks; empty result → null. */
export const connectBlocks = (pack: ConnectPack, output: unknown): CoreBlock[] | null => {
  if (!pack.card) return null;
  const blocks: CoreBlock[] = [];
  for (const m of pack.card.blocks) {
    if (m.type === "text") { const text = str(pick(output, m.path), 300); if (text) blocks.push({ type: "text", text }); continue; }
    if (m.type === "stats") {
      const items = m.items.flatMap(({ label, path, unit }) => {
        const value = str(pick(output, path), 10);
        return value ? [{ label, value, ...(unit ? { unit } : {}) }] : [];
      });
      if (items.length) blocks.push({ type: "stats", items });
      continue;
    }
    const listRaw = pick(output, m.type === "list" ? m.items : m.rows);
    const rows = Array.isArray(listRaw) ? listRaw.slice(0, m.max) : [];
    if (!rows.length) continue;
    if (m.type === "list") {
      const items = rows.map(r => {
        const title = str(pick(r, m.title), 40);
        const note = m.note ? str(pick(r, m.note), 80) : "";
        const tag = m.tag ? str(pick(r, m.tag), 8) : "";
        const date = m.date ? asDate(pick(r, m.date)) : undefined;
        return { title: title || "（无标题）", ...(note ? { note } : {}), ...(tag ? { tag } : {}), ...(m.done && pick(r, m.done) ? { done: true as const } : {}), ...(date ? { date } : {}) };
      });
      blocks.push({ type: "list", items });
    } else {
      blocks.push({ type: "table", columns: m.columns.map(c => str(c.label, 10)), rows: rows.map(r => ({ cells: m.columns.map(c => str(pick(r, c.path), 24)) })) });
    }
  }
  if (!blocks.length) return null;
  const parsed = CoreBlocksSchema.safeParse(blocks);
  if (!parsed.success) throw new Error(`卡片映射无效：${parsed.error.issues[0]?.path.join(".")}`);
  return parsed.data;
};

/** Card title / text: enum values read through their labels ("today" → "今天"). */
export const fillText = (pack: ConnectPack, template: string, args: Record<string, string>) =>
  template.replace(/\{\{([a-z0-9_]+)\}\}/g, (_, k: string) => {
    const p = pack.tool.params[k], v = args[k] ?? "";
    return (p && "labels" in p ? p.labels?.[v] : undefined) ?? v;
  }).trim();
