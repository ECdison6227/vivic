import { CoreApi } from "../coreApi";
import { sseParser } from "@/sync/coreMirror";

export interface ChatMessage {
  id: string;
  role: "assistant" | "user";
  status: "done" | "streaming" | "error" | "cancelled";
  content: string;
  created_at: number;
  meta: string;
  error?: string | null;
}
export interface Attachment { id: string; name: string; mime?: string }
export type ReplyTo = { messageId: string; cardId?: string } | { actionId: string } | { cardId: string };
export interface ChatInput { text: string; attachments?: string[]; replyTo?: ReplyTo; panel?: string; retryOf?: string }
export type ComposerQuote = { title: string; kind: "message" | "card" | "action" | "panel"; input: Pick<ChatInput, "replyTo" | "panel"> };
function cardIds(value: unknown): string[] | undefined {
  return Array.isArray(value) ? [...new Set<string>(value.filter((id: unknown) => typeof id === "string" && id))] : undefined;
}

export type VoiceHistory = {
  kind: "voice_call"; durationMs?: number; ended: boolean;
  transcript: { role: "user" | "assistant"; text: string; at: number; partial: boolean }[];
  results: { text: string; at: number }[];
  activities: string[];
};

interface ChatMeta { cards?: string[]; stageCards?: string[]; stageAt?: number; stageVersion?: string; cardsAt?: number; voice?: VoiceHistory; attachments?: Attachment[]; replyTo?: { kind: string; id?: string; excerpt?: string; title?: string; messageId?: string }; task?: string; schedule?: { id: string; title: string } }
export function messageMeta(message: ChatMessage): ChatMeta {
  try {
    const meta = JSON.parse(message.meta);
    return {
      cards: cardIds(meta?.cards),
      stageCards: cardIds(meta?.stageCards),
      stageVersion: typeof meta?.stageVersion === "string" ? meta.stageVersion : undefined,
      stageAt: Number.isFinite(meta?.stageAt) ? meta.stageAt : undefined,
      cardsAt: Number.isFinite(meta?.cardsAt) ? meta.cardsAt : message.created_at,
      attachments: Array.isArray(meta?.attachments) ? meta.attachments.filter((a: Attachment) => typeof a?.id === "string" && typeof a.name === "string") : [],
      replyTo: typeof meta?.replyTo?.excerpt === "string" || typeof meta?.replyTo?.title === "string" ? meta.replyTo : undefined,
      task: typeof meta?.task === "string" ? meta.task : undefined,
      schedule: typeof meta?.schedule?.id === "string" && typeof meta.schedule.title === "string" ? meta.schedule : undefined,
      voice: meta?.voice?.kind === "voice_call" && Array.isArray(meta.voice.transcript) &&
        Array.isArray(meta.voice.results) && Array.isArray(meta.voice.activities) ? meta.voice : undefined,
    };
  } catch { return {}; }
}

type Frame = { event: string; data: string };
export class ChatApi extends CoreApi {
  readonly threadId: string;
  constructor(base: string, token: string, unauthorized: () => void, threadId = "main") {
    super(base, token, unauthorized);
    this.threadId = threadId;
  }
  async page(signal: AbortSignal, before?: number): Promise<{ messages: ChatMessage[]; hasMore: boolean }> {
    const path = "/api/messages?limit=40" + (this.threadId === "main" ? "" : "&threadId=" + encodeURIComponent(this.threadId)) + (before === undefined ? "" : `&before=${before}`);
    return (await this.request(path, signal)).json();
  }
  async byId(id: string, signal: AbortSignal): Promise<ChatMessage | undefined> {
    const { messages } = await (await this.request(`/api/messages/${encodeURIComponent(id)}/context?around=0`, signal)).json();
    return (messages as ChatMessage[]).find(row => row.id === id);
  }
  async upload(file: File, signal: AbortSignal): Promise<Attachment> {
    const form = new FormData();
    form.append("file", file);
    const result = await (await this.request("/api/attachments", signal, { method: "POST", body: form })).json();
    if (typeof result.attachment?.id !== "string") throw new Error("没有收到附件编号");
    return result.attachment;
  }
  messagePath(id: string, action: "cancel" | "stream") {
    const path = `/api/messages/${encodeURIComponent(id)}/${action}`;
    return this.threadId === "main" ? path : path + "?threadId=" + encodeURIComponent(this.threadId);
  }
  async cancel(id: string, signal: AbortSignal) {
    await this.request(this.messagePath(id, "cancel"), signal, { method: "POST" });
  }
  async stream(path: string, signal: AbortSignal, frame: (frame: Frame) => void, input?: ChatInput) {
    const response = await this.request(path, signal, input ? {
      method: "POST", headers: { Accept: "text/event-stream", "Content-Type": "application/json" }, body: JSON.stringify(this.threadId === "main" ? input : { ...input, threadId: this.threadId }),
    } : { headers: { Accept: "text/event-stream" } });
    if (!response.body) throw new Error("连接中断");
    const reader = response.body.getReader(), decoder = new TextDecoder(), parse = sseParser();
    const cancel = () => { void reader.cancel().catch(() => {}); };
    signal.addEventListener("abort", cancel, { once: true });
    try {
      while (!signal.aborted) {
        const { value, done } = await reader.read();
        if (done || signal.aborted) break;
        for (const event of parse(decoder.decode(value, { stream: true }))) frame(event);
      }
    } finally {
      signal.removeEventListener("abort", cancel);
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
}
