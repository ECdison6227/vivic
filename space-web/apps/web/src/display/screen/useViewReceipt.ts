import { useEffect, useRef } from "react";
import { coreUrl } from "../core/coreUrl";

/** Serialize receipts so a slow earlier navigation can never overwrite the visible page. */
export function useViewReceipt(base: string, token: string, connected: boolean, body: string) {
  const pending = useRef(Promise.resolve());
  useEffect(() => {
    let active = true;
    if (connected) pending.current = pending.current.then(async () => {
      if (active) await fetch(coreUrl(base, "/api/display/view"), { method: "POST", redirect: "error",
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" }, body });
    }).catch(() => {});
    return () => { active = false; };
  }, [base, token, connected, body]);
}
