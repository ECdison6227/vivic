import { useCallback, useEffect, useRef, useState } from "react";

/** Only the newest read for the open project may update its panel. */
export function useProjectRequest<T>(read: (signal: AbortSignal) => Promise<T>) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const current = useRef<AbortController | undefined>(undefined);
  const refresh = useCallback(async () => {
    current.current?.abort();
    const request = new AbortController();
    current.current = request;
    setLoading(true);
    setError("");
    try {
      const result = await read(request.signal);
      if (!request.signal.aborted) setData(result);
    } catch (e) {
      if (!request.signal.aborted) setError(e instanceof Error ? e.message : "读取失败");
    } finally {
      if (!request.signal.aborted) setLoading(false);
    }
  }, [read]);
  useEffect(() => {
    setData(undefined);
    void refresh();
    return () => current.current?.abort();
  }, [refresh]);
  return { data, setData, loading, error, refresh };
}

export function useProjectAction() {
  const request = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => () => request.current?.abort(), []);
  async function run(action: (signal: AbortSignal) => Promise<void>) {
    if (request.current && !request.current.signal.aborted) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError("");
    try { await action(controller.signal); }
    catch (e) { if (!controller.signal.aborted) setError(e instanceof Error ? e.message : "操作失败"); }
    finally { if (!controller.signal.aborted) { request.current = null; setBusy(false); } }
  }
  return { run, busy, error };
}
