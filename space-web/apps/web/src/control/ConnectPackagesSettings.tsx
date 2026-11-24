import { useEffect, useRef, useState, type ChangeEvent } from "react";
import type { ConnectPackStatus } from "@vivic/contracts/connect-pack";

const ENDPOINT = "/api/connect/packs";
const STATUS: Record<ConnectPackStatus["status"], string> = { ok: "已加载", skipped: "已跳过", error: "错误" };
type Catalog = { packs: ConnectPackStatus[]; error?: never } | { packs?: never; error: string };

async function request<T>(url: string, options?: RequestInit): Promise<T> {
  const response = await fetch(url, options);
  const body = await response.json().catch(() => null);
  if (!response.ok) throw new Error(body?.error ?? `卡包请求失败（HTTP ${response.status}）`);
  if (!body) throw new Error("无法读取卡包响应");
  return body as T;
}

export function ConnectPackagesSettings({ active, disabled }: { active: boolean; disabled: boolean }) {
  const [catalog, setCatalog] = useState<Catalog>();
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const pendingRead = useRef<AbortController>(null);
  const mutating = useRef(false);
  const packs = catalog?.packs;

  useEffect(() => {
    if (!active || mutating.current) return;
    const controller = new AbortController();
    pendingRead.current = controller;
    void request<{ packs: ConnectPackStatus[] }>(ENDPOINT, { signal: controller.signal }).then(result => {
      if (!controller.signal.aborted) setCatalog(result);
    }).catch(error => {
      if (controller.signal.aborted) return;
      setCatalog({ error: error.message });
    });
    return () => controller.abort();
  }, [active]);

  const mutate = async (url: string, options: RequestInit, success: string) => {
    if (mutating.current || disabled || !packs) return;
    pendingRead.current?.abort();
    mutating.current = true;
    setBusy(true);
    setFeedback("");
    try {
      await request(url, options);
      setCatalog(await request<{ packs: ConnectPackStatus[] }>(ENDPOINT));
      setFeedback(success);
    } catch (error) {
      setFeedback(error instanceof Error ? error.message : "卡包操作失败");
    } finally {
      mutating.current = false;
      setBusy(false);
    }
  };
  const importPack = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = "";
    if (!file) return;
    if (!/\.json$/i.test(file.name)) { setFeedback("请选择 .json 卡包文件"); return; }
    if (file.size > 64 * 1024) { setFeedback("卡包不能超过 64 KB"); return; }
    void mutate(ENDPOINT, { method: "POST", headers: { "content-type": "application/json" }, body: file }, "卡包已导入");
  };

  return <div className="se-preference-block se-connect-packages">
    <input ref={input} type="file" hidden accept=".json,application/json" onChange={importPack} />
    <button type="button" className="se-button" disabled={disabled || busy || !packs} onClick={() => input.current?.click()}>导入卡包</button>
    {packs?.length === 0 && <p>暂无卡包</p>}
    {packs && packs.length > 0 && <ul className="se-connect-pack-list">
      {packs.map(pack => <li key={`${pack.sourceDir}/${pack.file}`}>
        <div>
          <strong>{pack.name}</strong>{pack.version && <span> · v{pack.version}</span>}
          <p>{STATUS[pack.status]}{pack.reason && ` · ${pack.reason}`}</p>
          {pack.effect && <p>{pack.effect === "read" ? "声明只读（read）" : "写入（write）"}
            {pack.userImported && pack.effect === "read" && " · 只读声明由作者提供"}
            {(pack.effect === "write" || pack.requiresConfirmation) && " · 会在执行前要求确认"}</p>}
          <p>{pack.userImported && "用户卡包 · "}{pack.sourceDir}</p>
        </div>
        {pack.userImported && <button type="button" className="se-button" aria-label={`删除 ${pack.name}`}
          disabled={disabled || busy} onClick={() => { void mutate(`${ENDPOINT}/${encodeURIComponent(pack.id)}`, { method: "DELETE" }, "卡包已删除"); }}>删除</button>}
      </li>)}
    </ul>}
    <p role="status">{!catalog ? "正在读取卡包…" : catalog.error ?? feedback}</p>
  </div>;
}
