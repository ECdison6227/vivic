import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { PairScreen, PairStage } from "../display/core/PairScreen";
import { BreathingDots } from "@/components/vivic/VivicCloud";
import { forgetWebCore, hostedWebCore, pairingEntry, redeemInvite, rememberWebCore } from "../display/core/pairing";
import { coreUrl } from "../display/core/coreUrl";

interface WebSession {
  base: string;
  token: string;
  onUnauthorized: () => void;
}

const httpsHint = "请使用电脑的 HTTPS 地址登录 Vivic";

async function restoreSession(base: string) {
  const response = await fetch(coreUrl(base, "/api/display/web-session"), {
    credentials: "same-origin", redirect: "error", cache: "no-store", headers: { "X-Vivic-Web": "1" },
    signal: AbortSignal.timeout(10_000),
  });
  if (response.status === 401) {
    const replaced = (await response.json().catch(() => null))?.code === "web_session_replaced";
    return { token: null, replaced };
  }
  if (response.status === 403 && (await response.json().catch(() => null))?.error === "网页登录需要 HTTPS") throw new Error(httpsHint);
  if (!response.ok) throw new Error("连接 Core 失败，请重试");
  const data = await response.json();
  if (data.kind !== "web" || typeof data.token !== "string" || !data.token) throw new Error("网页登录状态无效");
  return { token: data.token as string, replaced: false };
}

export function WebPairGate({ children }: { children: (session: WebSession) => ReactNode }) {
  const [entry] = useState(() => pairingEntry(location.href, import.meta.env.DEV, "web"));
  const [relayBase, setRelayBase] = useState(() => "coreBase" in entry ? entry.coreBase : entry.kind === "rdv" ? hostedWebCore(location.href) : undefined);
  const sessionBase = relayBase ?? "";
  const rdvBase = entry.kind === "rdv" ? entry.base : "rdvBase" in entry ? entry.rdvBase : undefined;
  const [token, setToken] = useState<string | null>(null);
  const [replaced, setReplaced] = useState(false);
  const [loading, setLoading] = useState(entry.kind !== "rdv" || !!relayBase);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [switchFrom, setSwitchFrom] = useState<string | null>(null);
  const pendingInvite = useRef<Promise<string> | undefined>(undefined);
  const activeToken = useRef<string | null>(null);
  const revision = useRef(0);
  const activate = useCallback((next: string | null) => {
    activeToken.current = next;
    ++revision.current;
    setReplaced(false);
    setToken(next);
  }, []);
  const onUnauthorized = useCallback(() => {
    if (!token || activeToken.current !== token) return;
    const expired = token;
    activate(null);
    const currentRevision = revision.current;
    void restoreSession(sessionBase).then(session => {
      if (revision.current !== currentRevision) return;
      // Two tabs in the same browser share the cookie, which may already hold the new login.
      if (session.token && session.token !== expired) activate(session.token);
      else setReplaced(session.replaced);
    }).catch(() => {});
  }, [activate, sessionBase, token]);

  useEffect(() => {
    if (entry.kind === "rdv" && !relayBase) return;
    let active = true;
    if (entry.kind === "invite") {
      const clean = new URL(location.href);
      clean.searchParams.delete("invite");
      if (relayBase) {
        rememberWebCore(relayBase);
        clean.searchParams.delete("core");
      }
      if (entry.verifier) clean.hash = "";
      history.replaceState(history.state, "", clean.pathname + clean.search + clean.hash);
    }
    void (async () => {
      const { token: current, replaced: sessionReplaced } = await restoreSession(sessionBase);
      if (!active) return;
      if (entry.kind !== "invite" || (attempt > 0 && pendingInvite.current)) {
        activate(current);
        setReplaced(sessionReplaced);
      } else if (current) setSwitchFrom(current);
      else {
        pendingInvite.current ??= redeemInvite(entry.invite, { base: sessionBase, kind: "web", browserVerifier: entry.verifier });
        const next = await pendingInvite.current;
        if (active) activate(next);
      }
    })().catch(reason => {
      if (active) setError(reason instanceof Error && reason.message === httpsHint ? httpsHint : "登录状态未能确认，请重新连接");
    }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [activate, attempt, entry, relayBase, sessionBase]);

  async function confirmSwitch() {
    if (!switchFrom || entry.kind !== "invite" || pendingInvite.current) return;
    setLoading(true);
    pendingInvite.current = redeemInvite(entry.invite, { base: sessionBase, kind: "web", currentSession: switchFrom, browserVerifier: entry.verifier });
    try { activate(await pendingInvite.current); }
    catch { setError("登录邀请未能兑换，请重新连接"); }
    finally { setSwitchFrom(null); setLoading(false); }
  }

  if (loading) return <PairStage kind="web" busy><BreathingDots label="正在连接 Vivic" className="vivic-pair-loading" /></PairStage>;
  if (error) return <PairStage kind="web"><p role="status">{error}</p>
    <div className="vivic-pair-actions">
      <button type="button" className="vivic-pair-primary" onClick={() => { setLoading(true); setError(""); setAttempt(n => n + 1); }}>重新连接</button>
      {entry.kind === "rdv" && relayBase && <button type="button" onClick={() => {
        forgetWebCore();
        activate(null);
        setRelayBase(undefined);
        setError("");
      }}>连接另一台电脑</button>}
    </div>
  </PairStage>;
  if (switchFrom) return <PairStage kind="web">
    <h1>切换到另一台电脑？</h1>
    <div className="vivic-pair-actions">
      <button type="button" className="vivic-pair-primary" onClick={() => void confirmSwitch()}>切换</button>
      <button type="button" onClick={() => { activate(switchFrom); setSwitchFrom(null); }}>保留当前</button>
    </div>
  </PairStage>;
  if (token) return children({ base: relayBase ?? location.origin, token, onUnauthorized });
  return <PairScreen kind="web" rdvBase={rdvBase} onPaired={activate}
    notice={replaced ? "已在其他浏览器登录" : undefined} />;
}
