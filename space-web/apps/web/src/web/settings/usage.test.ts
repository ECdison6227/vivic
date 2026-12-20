import { describe, expect, it, vi } from "vitest";
import { CoreApi } from "../coreApi";
import { readUsage, usageProgress, type Usage } from "./usage";

describe("Core usage periods", () => {
  it("requests the exact elapsed calendar days for per-model month totals", async () => {
    const api = new CoreApi("https://core.invalid", "test", () => {});
    const sample = (to: string) => ({ to, timezone: "Asia/Shanghai" }) as Usage;
    const get = vi.spyOn(api, "get").mockResolvedValueOnce(sample("2026-11-30"))
      .mockResolvedValueOnce(sample("2026-12-01")).mockResolvedValueOnce(sample("2026-12-01"));
    const signal = new AbortController().signal;
    const { today, month } = await readUsage(api, signal);
    expect(get.mock.calls).toEqual([["/api/usage?days=1", signal], ["/api/usage?days=30", signal], ["/api/usage?days=1", signal]]);
    expect(today).toBe(month);
    expect(usageProgress(today, "day", new Date("2026-12-01T04:00:00Z"))).toBe(.5);
    expect(usageProgress(today, "month", new Date("2026-12-01T04:00:00Z"))).toBe(.5 / 31);
  });
});
