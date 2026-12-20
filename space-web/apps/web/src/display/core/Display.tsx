import { useCallback, useEffect, useState } from "react";
import { ScreenBoard } from "../screen/ScreenBoard";
import { pairingEntry, redeemInvite, TV_PAGE, readDisplayToken, storeDisplayToken, readRelayDisplaySession, storeRelayDisplaySession } from "./pairing";
import { PairStage, PairScreen } from "./PairScreen";
import { BreathingDots } from "@/components/vivic/VivicCloud";

export function Display({ glasses }: { glasses: boolean }) {
  const [entry] = useState(() => pairingEntry(location.href));
  const rdvBase = entry.kind === "rdv" ? entry.base : "rdvBase" in entry ? entry.rdvBase : undefined;
  const [session, setSession] = useState(() => {
    if (entry.kind === "rdv") return readRelayDisplaySession(location.href);
    const token = entry.kind === "core" ? readDisplayToken() : null;
    return token ? { base: "", token } : null;
  });
  const [redeeming, setRedeeming] = useState(entry.kind === "invite");
  const [expired, setExpired] = useState(false);

  useEffect(() => {
    if (entry.kind !== "invite") return;
    const base = "coreBase" in entry ? entry.coreBase : "";
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const clean = (persisted: boolean) => {
      const url = new URL(location.href);
      url.searchParams.delete("invite");
      if (base) url.searchParams.delete("core");
      history.replaceState(history.state, "", url.pathname + url.search + (persisted ? "#vivic-paired" : ""));
    };
    void redeemInvite(entry.invite, { base }).then(token => {
      if (!active) return;
      const next = { base, token };
      clean(base ? storeRelayDisplaySession(next) : storeDisplayToken(token));
      setSession(next);
      setRedeeming(false);
    }).catch(() => {
      if (!active) return;
      clean(false);
      setExpired(true);
      timer = setTimeout(() => location.replace(base ? location.pathname + location.search : TV_PAGE), 3000);
    });
    return () => { active = false; clearTimeout(timer); };
  }, [entry]);
  const onPaired = useCallback((token: string) => setSession({ base: "", token }), []);
  const onUnauthorized = useCallback(() => {
    if (session?.base) storeRelayDisplaySession(null);
    else storeDisplayToken(null);
    setSession(null);
  }, [session]);
  if (redeeming) return <PairStage busy={!expired}>
    {expired ? <p role="status">邀请已过期，请在手机上重新扫码</p> : <BreathingDots label="正在连接" className="vivic-pair-loading" />}
  </PairStage>;
  return session ? <ScreenBoard {...session} glasses={glasses} onUnauthorized={onUnauthorized} /> : <PairScreen onPaired={onPaired} rdvBase={rdvBase} />;
}
