import { CoreApi } from "../coreApi";
import type { ChatMessage } from "../chat/coreChat";

export interface Project {
  id: string;
  name: string;
  emoji: string | null;
  color: string | null;
  instructions: string;
  archived: boolean;
  deletedAt: number | null;
  updatedAt: number;
  lastMessage: string;
  lastMessageAt: number | null;
}
export type ProjectInput = Pick<Project, "name" | "emoji" | "color" | "instructions">;
export type ProjectStatus = "active" | "archived" | "deleted";
export interface ProjectFile { id: string; name: string; mime: string; size: number }
export interface Reminder { id: string; title: string; when: string; enabled: number | boolean }
export type SearchHit = ChatMessage & { thread_id: string };

export class ProjectApi extends CoreApi {
  private path(id: string) { return "/api/projects/" + encodeURIComponent(id); }
  private async write(path: string, method: string, body: unknown, signal: AbortSignal) {
    return this.request(path, signal, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  }
  async list(status: ProjectStatus, signal: AbortSignal): Promise<Project[]> {
    return (await (await this.request("/api/projects?status=" + status, signal)).json()).projects;
  }
  async save(id: string | undefined, input: Partial<ProjectInput> & { archived?: boolean }, signal: AbortSignal): Promise<Project> {
    return (await (await this.write(id ? this.path(id) : "/api/projects", id ? "PATCH" : "POST", input, signal)).json()).project;
  }
  async trash(id: string, signal: AbortSignal) {
    await this.request(this.path(id), signal, { method: "DELETE" });
  }
  async restore(id: string, signal: AbortSignal): Promise<Project> {
    return (await (await this.request(this.path(id) + "/restore", signal, { method: "POST" })).json()).project;
  }
  async files(id: string, signal: AbortSignal): Promise<ProjectFile[]> {
    return (await (await this.request(this.path(id) + "/files", signal)).json()).files;
  }
  async upload(id: string, file: File, signal: AbortSignal) {
    const form = new FormData();
    form.append("file", file);
    await this.request(this.path(id) + "/files", signal, { method: "POST", body: form });
  }
  async file(id: string, fileId: string, signal: AbortSignal, text = false) {
    return this.request(this.path(id) + "/files/" + encodeURIComponent(fileId) + (text ? "?text=1" : ""), signal);
  }
  async removeFile(id: string, fileId: string, signal: AbortSignal) {
    await this.request(this.path(id) + "/files/" + encodeURIComponent(fileId), signal, { method: "DELETE" });
  }
  async reminders(id: string, signal: AbortSignal): Promise<Reminder[]> {
    return (await (await this.request("/api/schedules?projectId=" + encodeURIComponent(id), signal)).json()).schedules;
  }
  async search(q: string, threadId: string | undefined, signal: AbortSignal): Promise<SearchHit[]> {
    const query = new URLSearchParams(threadId ? { q, threadId } : { q, scope: "all" });
    return (await (await this.request("/api/search?" + query, signal)).json()).messages;
  }
  async context(id: string, signal: AbortSignal): Promise<ChatMessage[]> {
    return (await (await this.request("/api/messages/" + encodeURIComponent(id) + "/context?around=6", signal)).json()).messages;
  }
}
