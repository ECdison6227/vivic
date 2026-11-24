import { useCallback, useEffect } from "react";
import { SurfaceIcon } from "@/components/surface/SurfacePrimitives";
import type { CoreApi } from "../coreApi";
import { WebOverlay } from "../WebOverlay";
import { ReadStatus } from "../projects/ProjectDrawer";
import { useProjectRequest } from "../projects/useProjectRequest";

export type Anchor = { kind: "task" | "schedule"; id: string };
type Task = { title: string; status: string; plan: { title: string; status: string }[]; result?: string };
type Schedule = { title: string; when: string; enabled: number; next_run_at: number | null };

export function ChatAnchor({ api, anchor, close }: { api: CoreApi; anchor: Anchor; close(): void }) {
  const load = useCallback((signal: AbortSignal) => api.get<{ task?: Task; schedule?: Schedule }>(
    `/api/${anchor.kind === "task" ? "tasks" : "schedules"}/${encodeURIComponent(anchor.id)}`, signal), [api, anchor]);
  const read = useProjectRequest(load);
  const { task, schedule } = read.data ?? {};
  const running = task && ["starting", "running", "waiting"].includes(task.status);
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(read.refresh, 3000);
    return () => clearInterval(timer);
  }, [running, read.refresh]);
  return <WebOverlay title={anchor.kind === "task" ? "任务进度" : "提醒详情"} className="web-lift-overlay web-centered-overlay" close={close}>
    <div className="web-panel-dialog">
      <ReadStatus {...read} />
      {task && <><h2>{task.title}</h2>
        <ol className="web-task-plan">{task.plan.map((step, index) => <li key={index} data-status={step.status}>
          <SurfaceIcon name={step.status === "done" ? "check" : "point"} size={15} />{step.title}
        </li>)}</ol>
        <p>{task.result ?? ({ starting: "正在准备", running: "工作中", waiting: "等待处理", done: "已完成", failed: "未完成", cancelled: "已取消" } as Record<string, string>)[task.status]}</p></>}
      {schedule && <><h2>{schedule.title}</h2><dl><dt>状态</dt><dd>{schedule.enabled && schedule.next_run_at ? "待执行" : "已完成"}</dd>
        <dt>日程</dt><dd>{schedule.when}</dd></dl></>}
      <footer><button type="button" className="web-pill" onClick={close} autoFocus>完成</button></footer>
    </div>
  </WebOverlay>;
}
