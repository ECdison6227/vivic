import { CoreCardView } from "@/cards/CoreCardView";
import { toDisplayCard, type DisplayCard } from "@/display/core/board";
import { CoreApiError, type CoreApi } from "./coreApi";
import { useProjectAction } from "./projects/useProjectRequest";

export function WebCardBody({ card, api, onUpdate, listPageSize }: {
  card: DisplayCard; api: CoreApi; onUpdate(card: DisplayCard): void; listPageSize?: number;
}) {
  const action = useProjectAction();
  function check(block: number, item: string | number, done: boolean) {
    void action.run(async signal => {
      const id = encodeURIComponent(card.id).replace(/%3A/g, ":");
      const body = { block, ...(typeof item === "string" ? { itemId: item } : { item }), done, expectedVersion: card.checklistVersion };
      let raw: Record<string, unknown> | undefined;
      let conflict = false;
      try {
        raw = (await api.json<{ card: Record<string, unknown> }>(`/api/cards/${id}/check`, "POST", body, signal)).card;
      } catch (error) {
        if (!(error instanceof CoreApiError) || error.status !== 409) throw error;
        conflict = true;
        try {
          [raw] = (await api.get<{ cards: Record<string, unknown>[] }>(`/api/cards?ids=${encodeURIComponent(card.id)}`, signal)).cards;
        } catch {
          throw new Error("清单已变化，刷新失败。请刷新后再勾选。");
        }
      }
      if (signal.aborted) return;
      const next = raw && toDisplayCard(raw);
      if (!next) throw new Error(conflict ? "这份清单已无法读取，请刷新。" : "无法读取更新后的卡片");
      onUpdate(next);
      if (conflict) throw new Error("已刷新清单，请确认条目后重新勾选。");
    });
  }
  return <>
    <CoreCardView card={card.record} listPageSize={listPageSize} busy={action.busy} onCheck={card.readonlyChecklist ? undefined : check} />
    {action.error && <p role="alert">{action.error}</p>}
  </>;
}
