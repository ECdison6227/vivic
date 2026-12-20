import { useEffect, useState } from "react";
import { coreUrl } from "../../display/core/coreUrl";
import type { Attachment } from "./coreChat";

async function blobUrl(base: string, token: string, path: string, signal?: AbortSignal) {
  const response = await fetch(coreUrl(base, path), { headers: { Authorization: `Bearer ${token}` }, credentials: "omit", cache: "force-cache", redirect: "error", signal });
  if (!response.ok) throw new Error(String(response.status));
  return URL.createObjectURL(await response.blob());
}

/** Images live behind Core's device auth, so they are fetched with the token and shown from a blob URL. */
export function ChatImage({ base, token, attachment }: { base: string; token: string; attachment: Attachment }) {
  const [src, setSrc] = useState<string>();
  const [failed, setFailed] = useState(false);
  const path = `/api/attachments/${encodeURIComponent(attachment.id)}`;
  useEffect(() => {
    const controller = new AbortController();
    let url: string | undefined;
    blobUrl(base, token, path + "?thumb=1", controller.signal)
      .then(made => { url = made; setSrc(made); })
      .catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => { controller.abort(); if (url) URL.revokeObjectURL(url); };
  }, [base, token, path]);
  const open = async () => {
    const tab = window.open("", "_blank");
    try {
      const full = await blobUrl(base, token, path);
      if (tab) tab.location.href = full; else window.location.assign(full);
    } catch { tab?.close(); }
  };
  if (failed) return <div className="web-chat-file">{attachment.name}</div>;
  return <button type="button" className="web-chat-image" onClick={() => void open()} aria-label={`查看图片 ${attachment.name}`} data-loading={!src || undefined}>
    {src && <img src={src} alt={attachment.name} />}
  </button>;
}
