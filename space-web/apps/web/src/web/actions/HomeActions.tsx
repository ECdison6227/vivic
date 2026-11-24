import { useCallback, useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { WebOverlay } from "../WebOverlay";
import { SurfaceIcon } from "@/components/surface/SurfacePrimitives";
import { CoreApiError } from "../coreApi";
import { Drawer, ReadStatus } from "../projects/ProjectDrawer";
import { useProjectRequest } from "../projects/useProjectRequest";
import { ActionApi, applyInBrowser, requiresConfirmation, type Action, type Rsvp } from "./actionApi";
import "./actions.css";

const labels = {
  reply_email: ["回复", "已发送回复"], rsvp: ["回复", "已回复邀请"], add_calendar: ["预约", "已下载日历文件"],
  create_reminder: ["提醒", "已创建提醒"], open_url: ["打开", "已打开链接"],
};
const sources = {
  email: ["mail", "邮件"], calendar: ["calendar", "日历"], chat: ["chat", "Vivic 对话"], reminder: ["schedule", "提醒"],
};
const responses: [Rsvp, string][] = [["accept", "接受"], ["tentative", "待定"], ["decline", "拒绝"]];

type Attempt = { revision: string; requestId: string; response?: Rsvp; local?: { error?: string } };

export function HomeActions({ api, visible, reply }: { api: ActionApi; visible: boolean; reply(action: Action): void }) {
  const list = useProjectRequest(useCallback((signal: AbortSignal) => visible ? api.list(signal) : Promise.resolve([]), [api, visible]));
  const { refresh, setData } = list;
  const [expanded, setExpanded] = useState(false);
  const [detail, setDetail] = useState<{ action: Action; top: number; left: number; width: number }>();
  const [preview, setPreview] = useState<Action>();
  const [response, setResponse] = useState<Rsvp>();
  const [working, setWorking] = useState<string>();
  const [undo, setUndo] = useState<{ id: string; revision: string }>();
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const attempts = useRef(new Map<string, Attempt>());
  const pending = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => pending.current?.abort(), []);
  useEffect(() => {
    if (!undo) return;
    const timer = window.setTimeout(() => setUndo(undefined), 5000);
    return () => clearTimeout(timer);
  }, [undo]);
  useEffect(() => {
    if (!visible) return;
    const update = () => { if (!document.hidden && !pending.current) void refresh(); };
    const timer = window.setInterval(update, 30_000);
    window.addEventListener("focus", update);
    document.addEventListener("visibilitychange", update);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", update);
      document.removeEventListener("visibilitychange", update);
    };
  }, [visible, refresh]);

  function perform(id: string, mutate: (signal: AbortSignal) => Promise<void>) {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setWorking(id);
    setNotice("");
    setError("");
    void mutate(controller.signal).catch(reason => {
      if (!controller.signal.aborted) {
        setError(reason instanceof Error ? reason.message : "行动未能完成");
        void refresh();
      }
    }).finally(() => {
      if (!controller.signal.aborted) { pending.current = undefined; setWorking(undefined); }
    });
  }

  function execute(action: Action, confirmedResponse?: Rsvp) {
    if (pending.current) return;
    let attempt = attempts.current.get(action.id);
    if (!attempt || attempt.revision !== action.revision) {
      attempt = { revision: action.revision, requestId: crypto.randomUUID(), response: confirmedResponse };
      attempts.current.set(action.id, attempt);
    }
    const claim = attempt;
    const finish = () => {
      attempts.current.delete(action.id);
      setData(all => all?.filter(item => item.id !== action.id));
      setPreview(undefined);
      setNotice(labels[action.suggestion.kind][1]);
      void refresh();
    };
    let popup: Window | null = null;
    if (action.suggestion.kind === "open_url" && !claim.local) {
      popup = window.open("about:blank", "_blank");
      if (!popup) {
        attempts.current.delete(action.id);
        setError("请允许浏览器打开链接后重试");
        return;
      }
      popup.opener = null;
    }
    perform(action.id, async signal => {
      try {
        if (!claim.local) {
          const result = await api.execute(action, claim.requestId, claim.response, signal);
          if (signal.aborted) return;
          if (result.state === "client") {
            try {
              applyInBrowser(action.id, result.suggestion, popup);
              claim.local = {};
              popup = null;
            } catch (reason) {
              claim.local = { error: reason instanceof Error ? reason.message : "浏览器操作失败" };
            }
          }
        }
        if (claim.local) {
          await api.complete(action.id, claim.requestId, !claim.local.error, signal);
          if (claim.local.error) {
            attempts.current.delete(action.id);
            throw new Error(claim.local.error);
          }
        }
        if (!signal.aborted) finish();
      } catch (reason) {
        if (signal.aborted) return;
        if (reason instanceof CoreApiError && [400, 401, 403, 404, 422].includes(reason.status)) attempts.current.delete(action.id);
        if (attempts.current.get(action.id) === claim) {
          const latest = await api.detail(action.id, signal).catch(() => null);
          if (signal.aborted) return;
          if (latest?.status === "done") return finish();
          if (latest && (latest.status !== "new" || latest.revision !== claim.revision || !latest.running)) {
            attempts.current.delete(action.id);
            setPreview(undefined);
          }
        }
        throw reason;
      } finally { popup?.close(); }
    });
  }

  function select(action: Action) {
    if (!requiresConfirmation(action)) { setDetail(undefined); return execute(action); }
    perform(action.id, async signal => {
      const latest = await api.detail(action.id, signal);
      if (latest.status !== "new") throw new Error("这条行动已变更，请刷新后再试");
      if (signal.aborted) return;
      const attempt = attempts.current.get(latest.id);
      setResponse(attempt?.response ?? (latest.suggestion.kind === "rsvp" ? latest.suggestion.params.response : undefined));
      setDetail(undefined);
      setPreview(latest);
    });
  }

  function dismiss(action: Action) {
    if (pending.current) return;
    setDetail(undefined);
    setData(all => all?.filter(item => item.id !== action.id));
    perform(action.id, async signal => {
      try {
        const { revision } = await api.dismiss(action.id, signal);
        if (signal.aborted) return;
        setUndo({ id: action.id, revision });
        void refresh();
      } catch (error) {
        if (!signal.aborted) setData(all => all?.some(item => item.id === action.id) ? all : rows);
        throw error;
      }
    });
  }

  function restore() {
    if (!undo) return;
    perform(undo.id, async signal => {
      await api.restore(undo.id, undo.revision, signal);
      if (signal.aborted) return;
      setUndo(undefined);
      void refresh();
    });
  }

  const rows = list.data ?? [];
  function open(action: Action, trigger: HTMLElement) {
    const rect = trigger.getBoundingClientRect();
    setError("");
    trigger.focus({ preventScroll: true });
    setDetail({ action, top: rect.top, left: rect.left, width: rect.width });
  }
  const meta = (action: Action) => {
    const [icon, source] = sources[action.source.kind];
    const verb = action.suggestion.kind === "open_url" ? /^(报名|预约|查看|填写|登记|确认)/.exec(action.title)?.[0] ?? "打开" : labels[action.suggestion.kind][0];
    return <span className="web-action-meta"><span className="web-action-verb">{verb}</span>
      <span className="web-action-source"><SurfaceIcon name={icon} size={13} /><span>{action.source.name || (action.source.provider === "feishu" ? "飞书" : source)}</span></span></span>;
  };
  return <section className="web-home-actions" aria-label="行动卡片">
    {(!rows.length || list.error) && <ReadStatus {...list} />}
    {expanded && rows.length > 3 && <div className="web-action-heading"><h2>现在</h2>
      <button className="web-action-expand" type="button" aria-expanded onClick={() => setExpanded(false)}>折叠卡片<SurfaceIcon name="up" size={12} /></button>
    </div>}
    <AnimatePresence initial={false}>{(expanded ? rows : rows.slice(0, 3)).map(action =>
      <motion.article className="web-action-card" key={action.id} data-stack={!expanded && rows.length > 3 && rows[2]?.id === action.id || undefined}
        layout="position" exit={{ opacity: 0, scale: .96 }} transition={{ duration: .2, ease: "easeOut" }}>
        <button className="web-action-main" type="button" onClick={event => open(action, event.currentTarget)}
          onContextMenu={event => { event.preventDefault(); open(action, event.currentTarget); }}>
          {meta(action)}<span className="web-action-title">{action.title}</span>
        </button>
      </motion.article>)}</AnimatePresence>
    {!expanded && rows.length > 3 && <button className="web-action-expand" type="button" aria-expanded={false} onClick={() => setExpanded(true)}>
      显示全部 {rows.length} 张卡片<SurfaceIcon name="down" size={12} />
    </button>}
    {undo && <div>
      <button className="web-pill" type="button" disabled={!!working} onClick={restore}><SurfaceIcon name="undo" size={15} />撤销</button>
    </div>}
    {notice && <p className="web-action-message" role="status">{notice}</p>}
    {error && !preview && !detail && <p className="web-action-message" role="alert">{error}</p>}
    {detail && <WebOverlay title={detail.action.title} className="web-lift-overlay" close={() => setDetail(undefined)}>
      <div className="web-lift-content" style={{ left: detail.left, top: Math.max(12, Math.min(detail.top, innerHeight - 325)), width: detail.width }}>
        <div className="web-action-card web-action-detail">
          <button type="button" className="surface-icon-button web-detail-close" aria-label="关闭" autoFocus onClick={() => setDetail(undefined)}><SurfaceIcon name="close" /></button>
          {meta(detail.action)}
          <h3>{detail.action.title}</h3><p>{detail.action.source.summary}</p>
          {detail.action.suggestion.kind === "open_url" && /^(报名|预约|登记)/.test(detail.action.title) &&
            <a className="web-pill" href={detail.action.suggestion.params.url} target="_blank" rel="noopener noreferrer"><SurfaceIcon name="link-out" size={14} />看官网</a>}
          <button className="web-pill" type="button" disabled={!!working || (detail.action.running && !attempts.current.has(detail.action.id))}
            onClick={() => select(detail.action)}>{detail.action.suggestion.kind === "open_url"
              ? /^(报名|预约|登记)/.exec(detail.action.title)?.[0] ?? "看官网" : detail.action.suggestion.kind === "reply_email" ? "回复邮件"
                : detail.action.suggestion.kind === "rsvp" ? "回复邀请" : labels[detail.action.suggestion.kind][0]}</button>
          {error && <p role="alert">{error}</p>}
        </div>
        <div className="web-pop-menu">
          <button type="button" onClick={() => { setDetail(undefined); reply(detail.action); }}><SurfaceIcon name="reply" />回复</button>
          <button type="button" disabled={!!working || detail.action.running} onClick={() => dismiss(detail.action)}><SurfaceIcon name="trash" />忽略</button>
        </div>
      </div>
    </WebOverlay>}
    {preview && <Drawer title={preview.suggestion.kind === "reply_email" ? "确认邮件回复" : "确认日历回复"} onClose={() => {
      if (!working) { setPreview(undefined); setError(""); }
    }}>
      <div className="web-action-preview">
        <h3>{preview.title}</h3>
        {preview.suggestion.kind === "reply_email" ? <>
          <dl><dt>发件人</dt><dd>{preview.suggestion.params.from}</dd><dt>收件人</dt><dd>{preview.suggestion.params.to}</dd>
            <dt>主题</dt><dd>{preview.suggestion.params.subject}</dd></dl>
          <p>{preview.suggestion.params.body}</p>
        </> : <>
          <p>{preview.source.summary}</p>
          <fieldset disabled={!!working || attempts.current.has(preview.id)}><legend>回复邀请</legend>
            {responses.map(([value, label]) => <label key={value}><input type="radio" name="rsvp" checked={response === value}
              onChange={() => setResponse(value)} />{label}</label>)}
          </fieldset>
        </>}
        {error && <p role="alert">{error}</p>}
        <button type="button" className="web-pill" disabled={!!working} onClick={() => execute(preview, response)}>
          {working ? "正在执行…" : preview.suggestion.kind === "reply_email" ? "发送回复" : "确认回复"}
        </button>
      </div>
    </Drawer>}
  </section>;
}
