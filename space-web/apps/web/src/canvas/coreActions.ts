/**
 * Vivic Core 卡片开关（固定到手机首页 / 保存 / 收起），给画布卡片悬停操作条用。
 * 只在本地服务开了 VIVIC_CORE_CARDS=on 时出现；状态以 Core 为准，这里只缓存一份。
 */
import { useEffect, useSyncExternalStore } from "react";
import type { CardRecord } from "@/contracts";
import { CORE_CARD_EVENT, collapsesLocally, hideCoreCardLocally } from "@/sync/coreMirror";

type Flags = { pinned: boolean; saved: boolean };
type Json = Record<string, any>;

let enabled: boolean | null = null;
let loading: Promise<void> | null = null;
const byKey = new Map<string, Flags>();
const listeners = new Set<() => void>();
let revision = 0;
const emit = () => { revision++; listeners.forEach(l => l()); };

const targetFor = (canvasId: string, card: CardRecord) => {
  if (card.type === "CoreCard" && !card.sourceData.coreId.startsWith("local:")) {
    return { key: `core:${card.sourceData.coreId}`, path: `/api/core/cards/${encodeURIComponent(card.sourceData.coreId)}` };
  }
  return { key: `ref:space:${canvasId}:${card.id}`, path: `/api/core/space-cards/${encodeURIComponent(canvasId)}/${encodeURIComponent(card.id)}` };
};
const remember = (card: Json) => {
  const flags = { pinned: card?.pinned === true, saved: card?.saved === true };
  if (typeof card?.id === "string") byKey.set(`core:${card.id}`, flags);
  if (typeof card?.origin?.ref === "string") byKey.set(`ref:${card.origin.ref}`, flags);
};

const load = () => loading ??= (async () => {
  try {
    const status = await fetch("/api/core/status").then(r => r.ok ? r.json() : null) as { cards?: boolean } | null;
    enabled = Boolean(status?.cards);
    if (enabled) {
      const snap = await fetch("/api/core/cards").then(r => r.ok ? r.json() : null) as { cards?: Json[] } | null;
      snap?.cards?.forEach(remember);
    }
  } catch { enabled = false; }
  emit();
})();

// Changes made elsewhere (phone pin, delete then restore) arrive on the card stream: keep the buttons in step.
if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener(CORE_CARD_EVENT, (e) => { const card = (e as CustomEvent).detail as Json; if (card?.status === "active") { remember(card); emit(); } });
}

const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };

export const useCoreFlags = (canvasId: string, card: CardRecord) => {
  useEffect(() => { void load(); }, []);
  useSyncExternalStore(subscribe, () => revision);
  const { key, path } = targetFor(canvasId, card);
  const flags = byKey.get(key) ?? { pinned: card.type === "CoreCard" && card.displayProps.kind === "pinned", saved: false };
  const patch = async (body: Partial<Flags> & { status?: "archived" }): Promise<boolean> => {
    const previous = byKey.get(key);
    if (!body.status) { byKey.set(key, { ...flags, ...body }); emit(); } // optimistic
    try {
      const res = await fetch(path, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const json = await res.json().catch(() => ({})) as Json;
      if (!res.ok) throw new Error(json.error ?? "failed");
      if (json.card) { remember(json.card); byKey.set(key, { pinned: json.card.pinned === true, saved: json.card.saved === true }); emit(); }
      return true;
    } catch {
      if (previous) byKey.set(key, previous); else byKey.delete(key);
      emit();
      return false;
    }
  };
  return {
    enabled: enabled === true && Boolean(canvasId),
    ...flags,
    togglePinned: () => patch({ pinned: !flags.pinned }),
    toggleSaved: () => patch({ saved: !flags.saved }),
    /** Core-native cards only: archive in Core; the card stream then takes it off the canvas. */
    archive: async () => {
      // Home panels belong to the phone home screen: collapsing one here only hides it from this canvas.
      if (card.type === "CoreCard" && collapsesLocally(card.sourceData.coreId)) { hideCoreCardLocally(card.sourceData.coreId); return true; }
      return patch({ status: "archived" });
    },
  };
};
