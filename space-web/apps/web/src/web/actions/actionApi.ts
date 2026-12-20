import { CoreApi } from "../coreApi";

export type Rsvp = "accept" | "decline" | "tentative";
type CalendarEvent = { title: string; start: number; end: number; location?: string; notes?: string };
type ClientSuggestion = { kind: "open_url"; params: { url: string } } | { kind: "add_calendar"; params: CalendarEvent };
type Suggestion = ClientSuggestion
  | { kind: "create_reminder" }
  | { kind: "reply_email"; params: { to: string; from: string; subject: string; body: string } }
  | { kind: "rsvp"; params: { response: Rsvp } };
export type Action = {
  id: string; title: string; projectId?: string | null; revision: string; expiresAt: number; running: boolean;
  status: "new" | "done" | "dismissed" | "expired";
  source: { kind: "email" | "calendar" | "chat" | "reminder"; name?: string; provider?: "feishu"; summary: string };
  suggestion: Suggestion;
};

export const actionPath = (id: string) => "/api/actions/" + encodeURIComponent(id);
export const requiresConfirmation = (action: Action) => ["reply_email", "rsvp"].includes(action.suggestion.kind);

export class ActionApi extends CoreApi {
  async list(signal: AbortSignal) {
    const { actions } = await this.get<{ actions: Action[] }>("/api/actions", signal);
    return actions;
  }
  async detail(id: string, signal: AbortSignal) {
    return (await this.get<{ action: Action }>(actionPath(id), signal)).action;
  }
  execute(action: Action, requestId: string, response: Rsvp | undefined, signal: AbortSignal) {
    return this.json<{ state: "done" } | { state: "client"; suggestion: ClientSuggestion }>(actionPath(action.id) + "/execute", "POST", {
      requestId, revision: action.revision, ...(requiresConfirmation(action) && { confirm: true }),
      ...(response && { response }),
    }, signal);
  }
  dismiss(id: string, signal: AbortSignal) {
    return this.json<{ revision: string }>(actionPath(id) + "/dismiss", "POST", {}, signal);
  }
  restore(id: string, revision: string, signal: AbortSignal) {
    return this.json(actionPath(id) + "/restore", "POST", { revision }, signal);
  }
  complete(id: string, requestId: string, ok: boolean, signal: AbortSignal) {
    return this.json(actionPath(id) + "/complete", "POST", { requestId, ok }, signal);
  }
}

const escapeText = (value: string) => value.replace(/[\\;,]/g, "\\$&").replace(/\r\n|\r|\n/g, "\\n")
  // iCalendar TEXT does not allow C0 control characters other than tab.
  .split("").filter(char => char === "\t" || char.charCodeAt(0) >= 32).join("");
const utc = (ms: number) => {
  const date = new Date(ms).toISOString();
  if (date.length !== 24) throw new Error("日历时间超出可下载范围");
  return date.replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
};

function fold(line: string) {
  const encoder = new TextEncoder();
  let result = "", bytes = 0;
  for (const char of line) {
    const size = encoder.encode(char).length;
    if (bytes + size > 75) { result += "\r\n "; bytes = 1; }
    result += char;
    bytes += size;
  }
  return result;
}

export function calendarFile(id: string, event: CalendarEvent, now = Date.now()) {
  return ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Vivic//Home Actions//ZH", "BEGIN:VEVENT",
    "UID:" + escapeText(id) + "@vivic", "DTSTAMP:" + utc(now), "DTSTART:" + utc(event.start), "DTEND:" + utc(event.end),
    "SUMMARY:" + escapeText(event.title), ...(event.location ? ["LOCATION:" + escapeText(event.location)] : []),
    ...(event.notes ? ["DESCRIPTION:" + escapeText(event.notes)] : []), "END:VEVENT", "END:VCALENDAR", ""].map(fold).join("\r\n");
}

export function applyInBrowser(id: string, suggestion: ClientSuggestion, popup: Window | null) {
  if (suggestion.kind === "open_url") {
    if (!popup || popup.closed) throw new Error("请允许浏览器打开链接后重试");
    const url = new URL(suggestion.params.url);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error("链接地址无效");
    popup.location.replace(url.href);
    return;
  }
  const url = URL.createObjectURL(new Blob([calendarFile(id, suggestion.params)], { type: "text/calendar;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "Vivic.ics";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
