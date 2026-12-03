import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { SurfaceIcon } from "@/components/surface/SurfacePrimitives";
import { ProjectApi, type Project, type ProjectFile, type ProjectStatus } from "./projectApi";
import { useProjectAction, useProjectRequest } from "./useProjectRequest";

export function Drawer({ title, onClose, children }: { title: string; onClose(): void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return <dialog ref={ref} aria-label={title} className="web-project-drawer" onCancel={e => { e.preventDefault(); onClose(); }}
    onClick={e => { if (e.target === ref.current && e.clientX < ref.current!.getBoundingClientRect().left) onClose(); }}>
    <header><h2>{title}</h2><button className="surface-icon-button" aria-label="关闭" onClick={onClose}><SurfaceIcon name="close" /></button></header>
    {children}
  </dialog>;
}

export function ReadStatus({ loading, error, refresh }: { loading: boolean; error: string; refresh(): void }) {
  return error ? <p role="alert">{error} <button onClick={refresh}>重试</button></p> : loading ? <p role="status">正在读取…</p> : null;
}

const palette = [["#2b729e", "天青"], ["#2f8564", "青绿"], ["#b46d3a", "琥珀"], ["#476a8a", "海蓝"], ["#b56576", "珊瑚"]];

export function ProjectEditor({ api, project, saved, removed }: {
  api: ProjectApi; project?: Project; saved(project: Project): void; removed(): void;
}) {
  const [name, setName] = useState(project?.name ?? "");
  const [emoji, setEmoji] = useState(project?.emoji ?? "");
  const [color, setColor] = useState(project?.color ?? "");
  const [instructions, setInstructions] = useState(project?.instructions ?? "");
  const action = useProjectAction();
  return <>
    <form onSubmit={e => {
      e.preventDefault();
      void action.run(async signal => {
        const result = await api.save(project?.id, { name: name.trim(), emoji: emoji.trim(), color, instructions: instructions.trim() }, signal);
        if (!signal.aborted) saved(result);
      });
    }}>
      <label>项目名称<input required maxLength={80} value={name} onChange={e => setName(e.target.value)} /></label>
      <div className="web-project-options"><label>表情<input maxLength={24} value={emoji} placeholder="可选" onChange={e => setEmoji(e.target.value)} /></label>
        <label>颜色<select value={color} onChange={e => setColor(e.target.value)}>
          <option value="">默认</option>{(color && !palette.some(([hex]) => hex === color)) && <option value={color}>{color}</option>}
          {palette.map(([hex, label]) => <option key={hex} value={hex}>{label}</option>)}
        </select></label></div>
      <label>项目说明 / 指令<textarea rows={4} maxLength={4000} value={instructions} onChange={e => setInstructions(e.target.value)} /></label>
      <button className="web-pill" disabled={action.busy || !name.trim()}>{action.busy ? "处理中…" : project ? "保存" : "创建项目"}</button>
    </form>
    {project && <>
      <ProjectFiles api={api} id={project.id} />
      <ProjectReminders api={api} id={project.id} />
      <footer className="web-project-actions">
        <button disabled={action.busy} onClick={() => void action.run(async signal => {
          await api.save(project.id, { archived: true }, signal); if (!signal.aborted) removed();
        })}>归档项目</button>
        <button disabled={action.busy} onClick={() => {
          if (window.confirm("删除「" + project.name + "」？你可以在 30 天内从回收站恢复。")) void action.run(async signal => {
            await api.trash(project.id, signal); if (!signal.aborted) removed();
          });
        }}>删除项目</button>
      </footer>
    </>}
    {action.error && <p role="alert">{action.error}</p>}
  </>;
}

function ProjectReminders({ api, id }: { api: ProjectApi; id: string }) {
  const list = useProjectRequest(useCallback((signal: AbortSignal) => api.reminders(id, signal), [api, id]));
  return <section><h3>项目提醒</h3><ReadStatus {...list} />
    {list.data?.length === 0 && <p>还没有提醒。在项目对话中告诉 Vivic 何时提醒你。</p>}
    {list.data?.map(r => <div className="web-project-row" key={r.id}><SurfaceIcon name="schedule" />
      <span>{r.title}<small>{r.when}{r.enabled ? "" : " · 已暂停"}</small></span></div>)}
  </section>;
}

function ProjectFiles({ api, id }: { api: ProjectApi; id: string }) {
  const list = useProjectRequest(useCallback((signal: AbortSignal) => api.files(id, signal), [api, id]));
  const action = useProjectAction();
  const picker = useRef<HTMLInputElement>(null);
  const [preview, setPreview] = useState<{ name: string; url?: string; text?: string }>();
  useEffect(() => () => { if (preview?.url) URL.revokeObjectURL(preview.url); }, [preview]);
  function openFile(file: ProjectFile, download: boolean) {
    void action.run(async signal => {
      const image = file.mime.startsWith("image/");
      const response = await api.file(id, file.id, signal, !download && !image);
      if (!download && !image) {
        const text = await response.text();
        if (!signal.aborted) setPreview({ name: file.name, text });
        return;
      }
      const blob = await response.blob();
      if (signal.aborted) return;
      const url = URL.createObjectURL(blob);
      if (!download) return setPreview({ name: file.name, url });
      const link = document.createElement("a");
      link.href = url; link.download = file.mime === "image/webp" ? file.name.replace(/\.[^.]+$/, ".webp") : file.name; link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    });
  }
  return <section><div className="web-project-heading"><h3>项目文件</h3><button disabled={action.busy} onClick={() => picker.current?.click()}>上传文件</button></div>
    <input ref={picker} hidden type="file" multiple accept=".pdf,.txt,.md,.csv,.docx,.xlsx,.jpg,.jpeg,.png,.webp" onChange={event => {
      const files = Array.from(event.target.files ?? []);
      event.target.value = "";
      if (files.length) void action.run(async signal => {
        try { for (const file of files) await api.upload(id, file, signal); }
        finally { if (!signal.aborted) await list.refresh(); }
      });
    }} />
    <ReadStatus {...list} />
    {list.data?.length === 0 && <p>还没有项目文件</p>}
    {list.data?.map(file => <div className="web-project-row" key={file.id}><button disabled={action.busy} onClick={() => openFile(file, false)}>
      <SurfaceIcon name="file" />{file.name}</button>
      <button className="surface-icon-button" aria-label={"下载 " + file.name} disabled={action.busy} onClick={() => openFile(file, true)}><SurfaceIcon name="download" /></button>
      <button className="surface-icon-button" aria-label={"删除 " + file.name} disabled={action.busy} onClick={() => {
        if (window.confirm("从项目删除「" + file.name + "」？")) void action.run(async signal => {
          await api.removeFile(id, file.id, signal);
          if (!signal.aborted) { setPreview(undefined); await list.refresh(); }
        });
      }}><SurfaceIcon name="trash" /></button></div>)}
    {action.busy && <p role="status">正在处理文件…</p>}
    {action.error && <p role="alert">{action.error}</p>}
    {preview && <div className="web-project-preview"><div className="web-project-heading"><h4>{preview.name}</h4><button onClick={() => setPreview(undefined)}>关闭预览</button></div>
      {preview.url ? <img src={preview.url} alt={preview.name} /> : <pre>{preview.text || "没有可预览的文字"}</pre>}</div>}
  </section>;
}

export function ProjectRecovery({ api, changed }: { api: ProjectApi; changed(): void }) {
  const [status, setStatus] = useState<ProjectStatus>("archived");
  const list = useProjectRequest(useCallback((signal: AbortSignal) => api.list(status, signal), [api, status]));
  const action = useProjectAction();
  return <><label>项目状态<select value={status} disabled={action.busy} onChange={e => setStatus(e.target.value as ProjectStatus)}>
    <option value="archived">已归档</option><option value="deleted">回收站（保留 30 天）</option></select></label>
    <ReadStatus {...list} />{list.data?.length === 0 && <p>这里没有项目</p>}
    {list.data?.map(p => <div className="web-project-row" key={p.id}><span>{p.emoji} {p.name}</span>
      <button disabled={action.busy} onClick={() => void action.run(async signal => {
        if (status === "archived") await api.save(p.id, { archived: false }, signal); else await api.restore(p.id, signal);
        if (!signal.aborted) { changed(); await list.refresh(); }
      })}>{status === "archived" ? "取消归档" : "恢复"}</button></div>)}
    {action.error && <p role="alert">{action.error}</p>}
  </>;
}
