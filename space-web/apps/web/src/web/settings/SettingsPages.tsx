import { useCallback, useEffect, useState, type ReactNode } from "react";
import { SurfaceIcon, Surface } from "@/components/surface/SurfacePrimitives";
import type { CoreApi } from "../coreApi";
import { ReadStatus } from "../projects/ProjectDrawer";
import { useProjectAction, useProjectRequest } from "../projects/useProjectRequest";
import { readUsage, usageCost, usageProgress, usageTokens, type Usage } from "./usage";
import { themes, type WebTheme } from "./useWebTheme";

export type Persona = { assistantName: string; userName: string; style: string };
type Schedule = { id: string; title: string; kind: string; when: string; enabled: boolean | number; next_run_at: number | null };
type Connector = { id: string; kind: string; name: string; enabled: boolean };
type Memory = { id: string; content: string };
type Device = { id: string; name: string; platform: string };
type Counts = { messages: number; memories: number; files: number; cards: number; bytes: number };

export function SettingsCard({ children }: { children: ReactNode }) {
  return <Surface as="div" className="web-settings-group">{children}</Surface>;
}

export function SettingsRow({ icon, label, detail, right, onClick }: {
  icon?: string; label: string; detail?: string; right?: ReactNode; onClick?: () => void;
}) {
  const body = <>{icon && <SurfaceIcon name={icon} size={17} />}<span className="web-settings-row-label"><span>{label}</span>
    {detail && <small>{detail}</small>}</span>{right}{onClick && <SurfaceIcon className="web-settings-chevron" name="chevron" size={13} />}</>;
  return onClick ? <button type="button" className="web-settings-row" onClick={onClick}>{body}</button> : <div className="web-settings-row">{body}</div>;
}

function useSettingsRead<T>(api: CoreApi, path: string) {
  return useProjectRequest(useCallback((signal: AbortSignal) => api.get<T>(path, signal), [api, path]));
}

function SettingsRead<T>({ api, path, children }: { api: CoreApi; path: string; children(data: T): ReactNode }) {
  const state = useSettingsRead<T>(api, path);
  return <><ReadStatus {...state} />{state.data && children(state.data)}</>;
}

export function UsagePage({ api }: { api: CoreApi }) {
  const state = useProjectRequest(useCallback((signal: AbortSignal) => readUsage(api, signal), [api]));
  return <><ReadStatus {...state} />{state.data && <>
    <SettingsCard>
      <div className="web-settings-periods">
        <UsagePeriod title="今日" label="每日 00:00 重置" usage={state.data.today} period="day" />
        <UsagePeriod title="本月" label="每月 1 日 00:00 重置" usage={state.data.month} period="month" />
      </div>
    </SettingsCard>
    <p className="web-settings-muted">进度显示周期已过时间 · Core 时区 {state.data.today.timezone}</p>
    <Models title="今日 · 按模型" usage={state.data.today} />
    <Models title="本月 · 按模型" usage={state.data.month} />
  </>}</>;
}

// Settings home: the wordmark card carries both periods inline and opens the full usage page.
export function UsageSummary({ api, onOpen }: { api: CoreApi; onOpen(): void }) {
  const state = useProjectRequest(useCallback((signal: AbortSignal) => readUsage(api, signal), [api]));
  const period = (title: string, reset: string, usage: Usage | undefined, kind: "day" | "month") => <div>
    <small>{title}</small><strong>{usage && (usage.summary.input !== null || usage.summary.output !== null) ? usageTokens(usage.summary) : "—"}</strong>
    <progress aria-label={title + "周期已过时间"} value={usage ? usageProgress(usage, kind) : 0} max={1} />
    <small>{reset}</small></div>;
  return <button type="button" className="web-settings-usage" aria-label="用量" onClick={onOpen}>
    <span className="web-settings-wordmark">Vivic</span>
    <span className="web-settings-periods">
      {period("今日", "每日重置", state.data?.today, "day")}
      {period("本月", "每月重置", state.data?.month, "month")}
    </span>
  </button>;
}

function UsagePeriod({ title, label, usage, period }: { title: string; label: string; usage: Usage; period: "day" | "month" }) {
  return <div><h3>{title}</h3><strong>{usageTokens(usage.summary)}</strong>
    <progress aria-label={title + "周期已过时间"} value={usageProgress(usage, period)} max={1} />
    <small>{usageCost(usage.summary)}<br />{label}</small></div>;
}

function Models({ title, usage }: { title: string; usage: Usage }) {
  const billing = { api: "API", subscription: "订阅", unknown: "计费方式未知" };
  return <section><h3>{title}</h3>{usage.by_model.length ? <SettingsCard>
    {usage.by_model.map(model => <SettingsRow key={JSON.stringify([model.provider, model.model, model.billing_type])} label={model.model}
      detail={[model.provider, billing[model.billing_type as keyof typeof billing], usageCost(model)].filter(Boolean).join(" · ")}
      right={<small>{usageTokens(model)}</small>} />)}
  </SettingsCard> : <p className="web-settings-muted">这个周期暂无用量记录。</p>}</section>;
}

export function ProfilePage({ api, onSaved }: { api: CoreApi; onSaved(persona: Persona): void }) {
  return <SettingsRead<{ persona: Persona }> api={api} path="/api/persona">
    {data => <ProfileForm api={api} initial={data.persona} onSaved={onSaved} />}
  </SettingsRead>;
}

function ProfileForm({ api, initial, onSaved }: { api: CoreApi; initial: Persona; onSaved(persona: Persona): void }) {
  const [value, setValue] = useState(initial);
  const [saved, setSaved] = useState(false);
  const action = useProjectAction();
  const edit = (field: keyof Persona, text: string) => { setSaved(false); setValue({ ...value, [field]: text }); };
  return <form className="web-settings-form" onSubmit={event => {
    event.preventDefault();
    void action.run(async signal => {
      const { persona } = await api.json<{ persona: Persona }>("/api/persona", "PUT", value, signal);
      if (!signal.aborted) { setValue(persona); onSaved(persona); setSaved(true); }
    });
  }}>
    <SettingsCard><div className="web-settings-fields">
      <label>你希望 Vivic 怎么称呼你<input value={value.userName} maxLength={20} disabled={action.busy} onChange={e => edit("userName", e.target.value)} /></label>
      <label>助理名称<input value={value.assistantName} maxLength={20} disabled={action.busy} onChange={e => edit("assistantName", e.target.value)} /></label>
      <label>对话风格<textarea value={value.style} rows={4} maxLength={300} disabled={action.busy} onChange={e => edit("style", e.target.value)} /></label>
    </div></SettingsCard>
    <div className="web-settings-buttons"><button className="web-pill" disabled={action.busy}>{action.busy ? "正在保存…" : "保存"}</button>
      {saved && <span role="status">已保存</span>}</div>
    {action.error && <p role="alert">{action.error}</p>}
  </form>;
}

export function SchedulesPage({ api, version }: { api: CoreApi; version: number }) {
  const state = useSettingsRead<{ schedules: Schedule[] }>(api, "/api/schedules");
  const action = useProjectAction();
  const [selected, setSelected] = useState<string>();
  const [notice, setNotice] = useState("");
  const { refresh } = state;
  useEffect(() => {
    if (version) void refresh();
    const timer = window.setInterval(() => { if (!document.hidden) void refresh(); }, 15_000);
    return () => window.clearInterval(timer);
  }, [refresh, version]);
  const entries = state.data?.schedules.filter(s => s.enabled && s.next_run_at != null);
  return <><ReadStatus {...state} />
    {entries?.length === 0 && <p>暂无定时任务。</p>}
    {!!entries?.length && <SettingsCard>{entries.map(s => <div className="web-settings-item" key={s.id}>
      <SettingsRow icon="schedule" label={s.title} detail={s.when} right={s.kind === "remind" &&
        <button type="button" className="web-pill" disabled={action.busy || !!selected} onClick={() => { setSelected(s.id); setNotice(""); }}
          aria-label={"删除提醒 " + s.title}>删除</button>} />
      {selected === s.id && <div className="web-settings-confirm"><p>删除这条提醒？</p>
        <button className="web-pill" type="button" disabled={action.busy} onClick={() => setSelected(undefined)}>保留</button>
        <button className="web-pill" type="button" disabled={action.busy} onClick={() => void action.run(async signal => {
          const result = await api.request("/api/schedules/" + encodeURIComponent(s.id), signal, { method: "DELETE" });
          const { removed } = await result.json();
          if (signal.aborted) return;
          if (!removed) { setSelected(undefined); await state.refresh(); throw new Error("这条提醒已变更"); }
          state.setData(data => data && { schedules: data.schedules.filter(item => item.id !== s.id) });
          setSelected(undefined);
          setNotice("已删除提醒");
        })}>{action.busy ? "正在删除…" : "确认删除"}</button></div>}
    </div>)}</SettingsCard>}
    {notice && <p role="status">{notice}</p>}
    {action.error && <p role="alert">{action.error}</p>}
  </>;
}

export function AccountsPage({ api }: { api: CoreApi }) {
  const types: Record<string, string> = { email: "邮箱", feishu: "飞书", mcp: "MCP" };
  return <><p>在手机上连接或断开账户。</p>
    <SettingsRead<{ connectors: Connector[] }> api={api} path="/api/connectors">{({ connectors }) => {
      const entries = connectors.filter(c => c.kind in types);
      return entries.length ? <SettingsCard>{entries.map(c => <SettingsRow key={c.id} icon={c.kind === "email" ? "mail" : "link"}
        label={c.name} detail={types[c.kind]} right={<small>{c.enabled ? "已连接" : "已停用"}</small>} />)}</SettingsCard> : <p>暂无已连接账户。</p>;
    }}</SettingsRead>
  </>;
}

export function DisplaysPage({ api }: { api: CoreApi }) {
  return <SettingsRead<{ devices: Device[]; current: string }> api={api} path="/api/devices">{({ devices, current }) => <>
    <SettingsCard>{devices.filter(d => d.platform === "web" || d.platform === "display").map(d =>
      <SettingsRow key={d.id} icon="computer" label={d.name} right={<small>{d.id === current ? "当前" : d.platform === "web" ? "网页" : "电视"}</small>} />)}</SettingsCard>
    <p className="web-settings-muted">在手机上配对或移除屏幕。</p>
  </>}</SettingsRead>;
}

export function PreferencesPage({ theme, setTheme }: { theme: WebTheme; setTheme(value: WebTheme): void }) {
  return <>
    <h3 id="web-theme-label">主题</h3><SettingsCard><div role="radiogroup" aria-labelledby="web-theme-label">
      {themes.map(([value, label]) => <label className="web-settings-row" key={value}>
        <span className="web-settings-row-label">{label}</span><input type="radio" name="web-theme" value={value} checked={theme === value} onChange={() => setTheme(value)} />
      </label>)}
    </div></SettingsCard>
    <SettingsCard><SettingsRow icon="web" label="应用语言" right={<small>简体中文</small>} /></SettingsCard>
  </>;
}

export function MemoryPage({ api }: { api: CoreApi }) {
  const state = useSettingsRead<{ paused: boolean }>(api, "/api/memory/settings");
  const action = useProjectAction();
  return <>
    <ReadStatus {...state} />
    {state.data && <SettingsCard><label className="web-settings-row"><SurfaceIcon name="memory" />
      <span className="web-settings-row-label">记住我说的话</span>
      <input type="checkbox" role="switch" checked={!state.data.paused} disabled={action.busy} onChange={event => {
        const paused = !event.currentTarget.checked;
        void action.run(async signal => {
          const result = await api.json<{ paused: boolean }>("/api/memory/settings", "PUT", { paused }, signal);
          if (!signal.aborted) state.setData(result);
        });
      }} />
    </label></SettingsCard>}
    {action.error && <p role="alert">{action.error}</p>}
    <h3>已保存的记忆</h3>
    <SettingsRead<{ memories: Memory[] }> api={api} path="/api/memories">{({ memories }) => <>
      {memories.length ? <SettingsCard>{memories.map(m => <SettingsRow key={m.id} label={m.content} />)}</SettingsCard> : <p>暂无记忆。</p>}
      <p className="web-settings-muted">可在手机上删除记忆。</p>
    </>}</SettingsRead>
  </>;
}

export function SecurityPage({ api, onLogout }: { api: CoreApi; onLogout(): void }) {
  const labels: Record<string, string> = { ios: "iOS", android: "Android", web: "浏览器", display: "展示设备", client: "外部应用" };
  return <SettingsRead<{ devices: Device[]; current: string }> api={api} path="/api/devices">{({ devices, current }) => {
    const here = devices.find(device => device.id === current);
    const others = devices.filter(device => device.id !== current);
    return <>
      <h3>会话</h3><SettingsCard>
        <SettingsRow icon="computer" label="本浏览器会话" detail={here?.name} right={<small>当前</small>} />
        <SettingsRow icon="sign-out" label="退出登录" onClick={onLogout} />
      </SettingsCard>
      <h3>其它设备</h3>
      {others.length ? <SettingsCard>{others.map(d => <SettingsRow key={d.id} icon="computer" label={d.name} right={<small>{labels[d.platform] ?? d.platform}</small>} />)}</SettingsCard> : <p>暂无其它设备。</p>}
      <p className="web-settings-muted">在手机上管理其它设备。</p>
    </>;
  }}</SettingsRead>;
}

export function DataPage({ api }: { api: CoreApi }) {
  const format = new Intl.NumberFormat("zh-CN");
  return <>
    <SettingsRead<Counts> api={api} path="/api/data">{count => <SettingsCard>
      <SettingsRow label="空间占用" right={<strong>{count.bytes >= 1048576 ? format.format(count.bytes / 1048576) + " MB" : format.format(count.bytes / 1024) + " KB"}</strong>} />
      {([["messages", "消息"], ["memories", "记忆"], ["files", "文件"], ["cards", "卡片"]] as const).map(([key, label]) =>
        <SettingsRow key={key} label={label} right={<small>{format.format(count[key])}</small>} />)}
    </SettingsCard>}</SettingsRead>
    <SettingsCard><SettingsRow icon="download" label="导出你的数据" detail="请在手机上操作" />
      <SettingsRow icon="trash" label="清空数据" detail="请在手机上操作" /></SettingsCard>
  </>;
}

export function FeedbackPage({ api }: { api: CoreApi }) {
  const [text, setText] = useState("");
  const [sent, setSent] = useState(false);
  const action = useProjectAction();
  return <form className="web-settings-form" onSubmit={event => {
    event.preventDefault();
    void action.run(async signal => {
      await api.json("/api/feedback", "POST", { text: text.trim() }, signal);
      if (!signal.aborted) { setText(""); setSent(true); }
    });
  }}>
    <SettingsCard><div className="web-settings-fields"><label>反馈内容<textarea required rows={5} maxLength={4000}
      value={text} disabled={action.busy} onChange={e => { setText(e.target.value); setSent(false); }} /></label></div></SettingsCard>
    <div className="web-settings-buttons"><button className="web-pill" disabled={action.busy || !text.trim()}>{action.busy ? "正在提交…" : "提交反馈"}</button>
      {sent && <span role="status">反馈已记录在 Core。</span>}</div>
    {action.error && <p role="alert">{action.error}</p>}
  </form>;
}

export function AboutPage({ api }: { api: CoreApi }) {
  return <><SettingsRead<{ server: { version: string } }> api={api} path="/api/me">
    {({ server }) => <SettingsCard><SettingsRow label="Core 版本" right={<small>{server.version}</small>} /></SettingsCard>}
  </SettingsRead>
    <p className="web-settings-muted">在手机上检查 App 更新。</p>
    <a className="web-pill" href="https://github.com/Bruce-Yii/vivic-team" target="_blank" rel="noreferrer">开源仓库<SurfaceIcon name="link-out" /></a>
  </>;
}

export function DiagnosticsPage({ api }: { api: CoreApi }) {
  return <SettingsRead<{ name: string; timezone: string }> api={api} path="/api/settings">
    {({ name, timezone }) => <SettingsCard>
      <SettingsRow icon="computer" label={name} right={<small>已连接</small>} />
      <SettingsRow icon="schedule" label="Core 时区" right={<small>{timezone}</small>} />
    </SettingsCard>}
  </SettingsRead>;
}

export function LogoutPage({ api, onBack }: { api: CoreApi; onBack(): void }) {
  const action = useProjectAction();
  return <><p>退出当前浏览器会话？下次打开网页时需要重新配对。</p>
    <div className="web-settings-buttons"><button className="web-pill" type="button" disabled={action.busy} onClick={onBack}>取消</button>
      <button className="web-pill" type="button" disabled={action.busy} onClick={() => void action.run(signal => api.logout(signal))}>
        {action.busy ? "正在退出…" : "确认退出登录"}</button></div>
    {action.error && <p role="alert">{action.error}</p>}
  </>;
}
