import type { CoreApi } from "../coreApi";

type Totals = {
  requests: number;
  input: number | null;
  output: number | null;
  estimated_cost: { USD: number | null; CNY: number | null };
  unpriced_requests: number;
};
type Model = Totals & { provider: string; model: string; billing_type: string };
export type Usage = { from: string; to: string; timezone: string; summary: Totals; by_model: Model[] };

export async function readUsage(api: CoreApi, signal: AbortSignal) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const today = await api.get<Usage>("/api/usage?days=1", signal);
    const monthDays = Number(today.to.slice(-2));
    if (monthDays === 1) return { today, month: today };
    const month = await api.get<Usage>("/api/usage?days=" + monthDays, signal);
    // The two reads can straddle midnight in Core's timezone.
    if (month.to === today.to) return { today, month };
  }
  throw new Error("用量周期已变化，请重试");
}

export function usageProgress(usage: Usage, period: "day" | "month", now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: usage.timezone, year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", hourCycle: "h23",
  }).formatToParts(now);
  const get = (key: Intl.DateTimeFormatPartTypes) => Number(parts.find(part => part.type === key)?.value);
  const day = (get("hour") * 60 + get("minute")) / 1440;
  const days = new Date(Date.UTC(get("year"), get("month"), 0)).getUTCDate();
  return period === "day" ? day : (get("day") - 1 + day) / days;
}

export function usageTokens(usage: Totals) {
  if (usage.input === null && usage.output === null) return usage.requests ? "Token 数未报告" : "0 Token";
  return new Intl.NumberFormat("zh-CN").format((usage.input ?? 0) + (usage.output ?? 0)) + " Token";
}

export function usageCost(usage: Totals) {
  const format = (sign: string, cost: number | null) => cost === null ? "" : cost > 0 && cost < .01 ? `<${sign}0.01` : sign + cost.toFixed(2);
  const amount = [format("¥", usage.estimated_cost.CNY), format("$", usage.estimated_cost.USD)].filter(Boolean).join(" + ");
  return amount ? `估算 ${amount}${usage.unpriced_requests ? " · 部分调用未定价" : ""}`
    : usage.unpriced_requests ? "缺少计价数据" : "暂无费用估算";
}
