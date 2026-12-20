import { coreUrl } from "../display/core/coreUrl";

export class CoreApiError extends Error {
  readonly status: number;
  readonly code?: string;
  constructor(message: string, status: number, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export class CoreApi {
  private base: string;
  private token: string;
  private unauthorized: () => void;
  constructor(base: string, token: string, unauthorized: () => void) {
    this.base = base;
    this.token = token;
    this.unauthorized = unauthorized;
  }
  async request(path: string, signal: AbortSignal, init: RequestInit = {}) {
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${this.token}`);
    const response = await fetch(coreUrl(this.base, path), { ...init, headers, signal, redirect: "error", credentials: "omit", cache: "no-store" })
      .catch(reason => { if (signal.aborted) throw reason; throw new Error("无法连接 Core，请重试", { cause: reason }); });
    if (!response.ok) {
      if (response.status === 401 && !signal.aborted) this.unauthorized();
      const detail = await response.json().catch(() => null);
      throw new CoreApiError(typeof detail?.error === "string" ? detail.error : `请求失败（${response.status}）`,
        response.status, typeof detail?.code === "string" ? detail.code : undefined);
    }
    return response;
  }
  async get<T>(path: string, signal: AbortSignal): Promise<T> {
    return (await this.request(path, signal)).json();
  }
  async json<T>(path: string, method: "POST" | "PUT" | "PATCH", body: unknown, signal: AbortSignal): Promise<T> {
    return (await this.request(path, signal, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })).json();
  }
  async logout(signal: AbortSignal) {
    const response = await fetch(coreUrl(this.base, "/api/display/web-session/logout"), {
      method: "POST", credentials: "same-origin", redirect: "error", cache: "no-store", signal,
      headers: { Authorization: `Bearer ${this.token}`, "X-Vivic-Web": "1" },
    });
    if (!response.ok) {
      const detail = await response.json().catch(() => null);
      throw new Error(detail?.error ?? "退出登录失败，请重试");
    }
    this.unauthorized();
  }
}
