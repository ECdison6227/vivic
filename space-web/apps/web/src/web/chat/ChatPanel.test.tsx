// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as media from "./browserVoice";
import { ChatPanel } from "./ChatPanel";
import type { PlaceCards } from "./thread";
import type { ChatInput, ChatMessage } from "./coreChat";

const row = (id: string, role: ChatMessage["role"], content: string, time: number, cards: string[] = []): ChatMessage =>
  ({ id, role, content, created_at: time, status: "done", meta: JSON.stringify({ cards, stageCards: cards, cardsAt: time }) });
function stream() {
  let source!: ReadableStreamDefaultController<Uint8Array>;
  const response = new Response(new ReadableStream({ start(c) { source = c; } }), { headers: { "Content-Type": "text/event-stream" } });
  const encoder = new TextEncoder();
  return { response, emit: (event: string, data: unknown) => source.enqueue(encoder.encode(`event: ${event}\r\ndata: ${JSON.stringify(data)}\r\n\r\n`)), close: () => source.close() };
}
let host: HTMLDivElement, root: Root;
const mount = (stage: PlaceCards, suggestion?: { text: string; key: number }, threadId?: string) =>
  act(async () => root.render(<ChatPanel threadId={threadId} base="" token="fixture-web" suggestion={suggestion} cardTitles={new Map([["a", "历史卡片"], ["b", "进度卡"]])}
    onStage={stage} onUnauthorized={() => { throw new Error("unexpected 401"); }} />));
const button = (name: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)!;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
it("uploads attachments and streams a quoted reply, cancels and retries through the Core endpoints", async () => {
  const ask = { ...row("q", "user", "明天几点出发？", 1), meta: JSON.stringify({ replyTo: { kind: "message", id: "prior", excerpt: "先前的行程" } }) };
  const reply = row("a", "assistant", "九点。", 2);
  const job = stream(), events = stream();
  const sent: ChatInput[] = [], paths: string[] = [];
  let upload: FormData | null = null;
  vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (url, init) => {
    if (String(url) === "/api/me") return Response.json({ device: { id: "paired-web" } });
    const path = String(url);
    paths.push(path);
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer fixture-web");
    if (path.startsWith("/api/messages?")) return Response.json({ messages: [ask, reply], hasMore: false });
    if (path === "/api/events") return events.response;
    if (path === "/api/attachments") {
      upload = init!.body as FormData;
      return Response.json({ attachment: { id: "f", name: "行程.md" } });
    }
    if (path === "/api/messages/a2/cancel") return Response.json({ cancelled: true });
    if (path === "/api/chat") {
      sent.push(JSON.parse(String(init?.body)));
      return sent.length === 1 ? job.response : stream().response;
    }
    throw new Error(path);
  }));
  await mount(vi.fn(), { text: "详细说说", key: 1 });
  await act(async () => host.querySelector<HTMLElement>('[data-message-id="q"] .web-chat-bubble')!
    .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
  await act(async () => [...host.querySelectorAll("button")].find(el => el.textContent === "回复")!.click());
  expect(host.querySelector("textarea")?.placeholder).toBe("回复消息");
  const picker = host.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(picker, "files", { value: [new File(["正文"], "行程.md", { type: "text/markdown" })] });
  await act(async () => picker.dispatchEvent(new Event("change", { bubbles: true })));
  const area = host.querySelector("textarea")!;
  await act(async () => area.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true })));
  expect(sent).toHaveLength(0);
  await act(async () => area.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  expect((upload! as FormData).get("file")).toHaveProperty("name", "行程.md");
  expect(sent[0]).toEqual({ text: "详细说说", attachments: ["f"], replyTo: { messageId: "q" } });
  const second = { ...row("a2", "assistant", "", 4), status: "streaming" };
  await act(async () => {
    job.emit("start", { userMessage: row("q2", "user", "详细说说", 3), assistantMessage: second });
    job.emit("progress", { status: "正在搜索网页" });
    job.emit("text", { text: "准备好了" });
  });
  expect(host.textContent).toContain("准备好了");
  expect(host.textContent).toContain("工作中正在搜索网页");
  expect(area.value).toBe("");
  await act(async () => button("停止回复").click());
  expect(paths).toContain("/api/messages/a2/cancel");
  await act(async () => {
    job.emit("error", { error: "已停止", message: { ...second, content: "准备好了", status: "cancelled", error: "已停止" } });
    job.close();
  });
  expect(host.textContent).toContain("已停止");
  await act(async () => button("重新回答").click());
  expect(sent[1]).toEqual({ text: ask.content, retryOf: ask.id, replyTo: { messageId: "prior" } });
});
it("follows a phone-started reply, replaces only on card-bearing replies, and keeps older inline cards selectable", async () => {
  const a = row("previous", "assistant", "第一份", 1, ["a"]);
  a.meta = JSON.stringify({ cards: ["a"], cardsAt: 1 }); // Legacy TV target with no browser-stage metadata.
  let history: ChatMessage[] = [a];
  const job = stream(), events = stream(), stage = vi.fn();
  const fetcher = vi.fn<typeof fetch>(async (url) => {
    if (String(url) === "/api/me") return Response.json({ device: { id: "paired-web" } });
    const path = String(url);
    if (path.startsWith("/api/messages?")) return Response.json({ messages: history, hasMore: false });
    if (path === "/api/events") return events.response;
    if (path === "/api/messages/phone/stream") return job.response;
    throw new Error(path);
  });
  vi.stubGlobal("fetch", fetcher);
  vi.useFakeTimers();
  await mount(stage);
  expect(stage).not.toHaveBeenCalled();
  const user = row("question", "user", "从手机发来", 2);
  const answer = { ...row("phone", "assistant", "", 3), status: "streaming" as const };
  history = [...history, user, answer];
  await act(async () => {
    events.emit("live", { type: "message", id: "phone", status: "streaming" });
    await vi.advanceTimersByTimeAsync(10);
  });
  expect(host.textContent).toContain("从手机发来");
  await act(async () => {
    job.emit("start", { userMessage: user, assistantMessage: answer });
    job.emit("text", { text: "这里是" });
  });
  expect(host.textContent).toContain("这里是");
  const final = row("phone", "assistant", "这里是进度。", 3, ["b"]);
  history = [a, user, final];
  await act(async () => {
    job.emit("done", { message: final }); job.close();
    events.emit("live", { type: "message", id: "phone", status: "done" });
    await vi.advanceTimersByTimeAsync(10);
  });
  expect(stage).toHaveBeenCalledTimes(1);
  expect(stage).toHaveBeenLastCalledWith(["b"], "phone", "reply", 3);
  expect(host.textContent).toContain("进度卡");
  const targeted = row("targeted", "assistant", "已放到电视", 4, ["a"]);
  targeted.meta = JSON.stringify({ cards: ["a"], stageCards: [], cardsAt: 4 });
  history.push(targeted, row("text-only", "assistant", "纯文本", 5));
  await act(async () => {
    events.emit("live", { type: "message", id: "text-only", status: "done" });
    await vi.advanceTimersByTimeAsync(10);
  });
  expect(host.textContent).toContain("纯文本");
  expect(host.textContent).toContain("已放到电视");
  expect(host.querySelectorAll("button.web-chat-card")).toHaveLength(3);
  expect(stage).toHaveBeenCalledTimes(1);
  await act(async () => host.querySelector<HTMLButtonElement>("button.web-chat-card")!.click());
  expect(stage).toHaveBeenLastCalledWith(["a"], "previous", "click", 1);
});
it("refreshes one old loaded call by ID and leaves versioned stages to the display connection", async () => {
  const events = stream(), stage = vi.fn();
  const call = row("call", "assistant", "已确认行程。", 1);
  const voice = {
    kind: "voice_call", ended: true, durationMs: 70_000, activities: ["已建提醒"],
    transcript: [{ role: "user", text: "提醒我出发", at: 1, partial: false }], results: [],
  };
  call.meta = JSON.stringify({ voice });
  let updated = call;
  const latest = row("newer", "assistant", "更新的消息", 100);
  vi.stubGlobal("fetch", vi.fn<typeof fetch>(async url => {
    const path = String(url);
    if (path === "/api/me") return Response.json({ device: { id: "paired-web" } });
    if (path === "/api/messages?limit=40&before=100") return Response.json({ messages: [call], hasMore: false });
    if (path.startsWith("/api/messages?")) return Response.json({ messages: [latest], hasMore: true });
    if (path === "/api/messages/call/context?around=0") return Response.json({ messages: [updated] });
    if (path === "/api/events") return events.response;
    throw new Error(path);
  }));
  vi.useFakeTimers();
  try {
    await mount(stage);
    const older = [...host.querySelectorAll("button")].find(button => button.textContent === "查看更早的消息")!;
    await act(async () => older.click());
    const details = host.querySelector("details")!;
    expect(details.open).toBe(false);
    expect(host.textContent).toContain("01:10");
    expect(host.textContent).toContain("已建提醒");
    details.open = true;
    for (const [at, card] of [[2, "a"], [3, "b"]] as const) {
      updated = { ...call, meta: JSON.stringify({ voice: { ...voice, results: [{ text: "晚到的结果 " + at, at }] },
        cards: [card], stageCards: [card], stageAt: at, stageVersion: String(at) }) };
      await act(async () => {
        events.emit("live", { type: "message", id: call.id, status: "done" });
        await vi.advanceTimersByTimeAsync(10);
      });
      expect(host.textContent).toContain("晚到的结果 " + at);
      expect(host.querySelectorAll(".web-voice-history")).toHaveLength(1);
      expect(details.open).toBe(true);
    }
    expect(host.textContent).toContain("晚到的结果");
    expect(stage).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});
it("reloads missed history on reconnect and reattaches without doubling the stored reply prefix", async () => {
  const user = row("q", "user", "手机的问题", 1);
  const running = { ...row("r", "assistant", "已写", 2), status: "streaming" as const };
  const finished = row("r", "assistant", "已写完", 2, ["b"]);
  const connections = [stream(), stream()];
  const job = stream(), stage = vi.fn();
  let connects = 0, page = [user, running] as ChatMessage[];
  vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (url) => {
    if (String(url) === "/api/me") return Response.json({ device: { id: "paired-web" } });
    const path = String(url);
    if (path.startsWith("/api/messages?")) return Response.json({ messages: page, hasMore: false });
    if (path === "/api/events") return connections[connects++].response;
    if (path === "/api/messages/r/cancel?threadId=project%3Aone") return Response.json({ cancelled: true });
    if (path === "/api/messages/r/stream?threadId=project%3Aone") return job.response;
    throw new Error(path);
  }));
  vi.useFakeTimers();
  try {
    await mount(stage, undefined, "project:one");
    await act(async () => button("停止回复").click());
    expect(vi.mocked(fetch).mock.calls.some(([path]) => String(path).endsWith("r/cancel?threadId=project%3Aone"))).toBe(true);
    await act(async () => {
      job.emit("start", { userMessage: user, assistantMessage: { ...running, content: "" } });
      job.emit("text", { text: "已写" });
      connections[0].close();
    });
    expect(host.textContent).toContain("已写");
    expect(host.textContent).not.toContain("已写已写");
    page = [user, finished];
    await act(async () => { await vi.advanceTimersByTimeAsync(1050); });
    expect(connects).toBe(2);
    await act(async () => {
      connections[1].emit("ready", {});
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(host.textContent).toContain("已写完");
    expect(stage).toHaveBeenCalledWith(["b"], "r", "reply", 2);
    await act(async () => { job.emit("done", { message: finished }); job.close(); });
    expect(stage).toHaveBeenCalledTimes(1);
  } finally { vi.useRealTimers(); }
});
it("isolates project history, pending replies and drafts when switching between conversations", async () => {
  const posted: unknown[] = [];
  const stage = vi.fn();
  let resolveOld!: (response: Response) => void;
  const latePage = new Promise<Response>(resolve => { resolveOld = resolve; });
  const area = () => host.querySelector("textarea")!;
  const type = (text: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area(), text);
    area().dispatchEvent(new Event("input", { bubbles: true }));
  });
  const oldSignals: AbortSignal[] = [];
  vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (url, init) => {
    const path = new URL(String(url), "https://core.invalid");
    if (path.pathname === "/api/me") return Response.json({ device: { id: "paired-web" } });
    if (path.pathname === "/api/events") return stream().response;
    if (path.pathname === "/api/messages") {
      const thread = path.searchParams.get("threadId") ?? "main";
      if (thread === "project:slow") {
        oldSignals.push(init!.signal!);
        return latePage.then(response => response.clone());
      }
      return Response.json({ messages: [row(thread, "user", "history " + thread, 10)], hasMore: false });
    }
    if (path.pathname === "/api/chat") { posted.push(JSON.parse(String(init?.body))); return stream().response; }
    throw new Error(path.pathname);
  }));
  await mount(stage);
  await type("主对话草稿");
  await mount(stage, undefined, "project:slow");
  expect(area().value).toBe("");
  expect(host.textContent).not.toContain("history main");
  await type("另一份草稿");
  await mount(stage, undefined, "project:one");
  expect(oldSignals[0].aborted).toBe(true);
  expect(area().value).toBe("");
  await act(async () => resolveOld(Response.json({ messages: [row("late", "assistant", "late disconnected history", 99, ["a"])], hasMore: false })));
  expect(stage).not.toHaveBeenCalled();
  expect(host.textContent).not.toContain("late disconnected history");
  expect(host.textContent).toContain("history project:one");
  await type("项目草稿");
  await mount(stage);
  expect(area().value).toBe("主对话草稿");
  expect(host.textContent).not.toContain("history project:one");
  await mount(stage, undefined, "project:one");
  expect(area().value).toBe("项目草稿");
  await act(async () => area().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  expect(posted).toEqual([{ text: "项目草稿", threadId: "project:one" }]);
  await mount(stage, undefined, "project:slow");
  expect(area().value).toBe("另一份草稿");
  act(() => root.unmount());
  root = createRoot(host);
  await mount(stage);
  expect(area().value).toBe("主对话草稿");
  await mount(stage, undefined, "project:one");
  expect(area().value).toBe("项目草稿");
});

it("keeps a single MOSS call button beside a draft, with no recorder on long press", async () => {
  const startMic = vi.fn(), sent: ChatInput[] = [];
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia: startMic } });
  vi.stubGlobal("MediaRecorder", vi.fn());
  vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (url, init) => {
    const path = String(url);
    if (path === "/api/me") return Response.json({ device: { id: "paired-web" } });
    if (path.startsWith("/api/messages?")) return Response.json({ messages: [], hasMore: false });
    if (path === "/api/events") return stream().response;
    if (path === "/api/chat") { sent.push(JSON.parse(String(init?.body))); return stream().response; }
    throw new Error(path);
  }));
  const call = vi.spyOn(media, "browserVoice").mockImplementation((_base, _token, _thread, handlers) => ({
    stop: () => handlers.ended(), mute: vi.fn(),
  }));
  vi.useFakeTimers();
  try {
    await mount(vi.fn(), { key: 1, text: "已有草稿" });
    const voice = button("语音");
    expect(voice).toBeTruthy();
    expect([...host.querySelectorAll("textarea ~ button")]).toEqual([voice]);
    await act(async () => {
      voice.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 }));
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(startMic).not.toHaveBeenCalled();
    expect(call).not.toHaveBeenCalled();
    await act(async () => { voice.dispatchEvent(new MouseEvent("pointerup", { bubbles: true })); voice.click(); });
    expect(call).toHaveBeenCalledOnce();
    expect(host.querySelector("textarea")!.value).toBe("已有草稿");
    expect(sent).toEqual([]);
    await act(async () => button("结束语音通话").click());
    vi.useRealTimers();
    await act(async () => button("添加内容").click());
    await act(async () => button("发送").click());
    expect(sent).toEqual([{ text: "已有草稿" }]);
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes("/api/transcribe"))).toBe(false);
  } finally {
    call.mockRestore();
    Reflect.deleteProperty(navigator, "mediaDevices");
  }
});

it("sends a card reference with the parent message and renders linked sources separately", async () => {
  const prior = row("prior", "assistant", "天气晴。\n\n来源：[天气数据](https://open-meteo.com/)", 1, ["a"]);
  const events = stream(), job = stream();
  const sent: ChatInput[] = [];
  vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (url, init) => {
    const path = String(url);
    if (path === "/api/me") return Response.json({ device: { id: "paired-web" } });
    if (path.startsWith("/api/messages?")) return Response.json({ messages: [prior], hasMore: false });
    if (path === "/api/events") return events.response;
    if (path === "/api/chat") { sent.push(JSON.parse(String(init?.body))); return job.response; }
    throw new Error(path);
  }));
  await act(async () => root.render(<ChatPanel base="" token="fixture-web" onStage={vi.fn()} onUnauthorized={vi.fn()}
    compose={{ quote: { kind: "card", title: "天气", input: { replyTo: { messageId: "prior", cardId: "a" } } } }}
    suggestion={{ key: 2, text: "再说说这张卡" }} />));
  expect(host.querySelector(".web-chat-bubble")?.textContent).toBe("天气晴。");
  expect(host.querySelector<HTMLAnchorElement>(".web-chat-source")?.href).toBe("https://open-meteo.com/");
  const textarea = host.querySelector("textarea")!;
  expect(document.activeElement).toBe(textarea);
  expect(textarea.placeholder).toBe("回复消息");
  await act(async () => textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  expect(sent).toEqual([{ text: "再说说这张卡", replyTo: { messageId: "prior", cardId: "a" } }]);
  const reply = { ...row("quoted", "user", "再说说这张卡", 2), meta: JSON.stringify({ replyTo: { kind: "card", id: "a", messageId: "prior", title: "天气" } }) };
  const answer = row("done", "assistant", "已经补充。", 3);
  await act(async () => {
    job.emit("start", { userMessage: reply, assistantMessage: { ...answer, content: "", status: "streaming" } });
    job.emit("done", { message: answer });
    job.close();
  });
  await act(async () => host.querySelector<HTMLButtonElement>(".web-quote-link")!.click());
  expect(host.querySelector('[data-message-id="prior"]')?.getAttribute("data-highlighted")).toBe("true");
});

it.each(["quote", "panel", "quote only"] as const)("a late chat acknowledgement preserves a newer %s", async mode => {
  const job = stream(), events = stream();
  const sent: ChatInput[] = [];
  vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (url, init) => {
    const path = String(url);
    if (path === "/api/me") return Response.json({ device: { id: "paired-race" } });
    if (path.startsWith("/api/messages?")) return Response.json({ messages: [], hasMore: false });
    if (path === "/api/events") return events.response;
    if (path === "/api/chat") { sent.push(JSON.parse(String(init?.body))); return job.response; }
    throw new Error(path);
  }));
  const onComposeEnd = vi.fn();
  const first = { quote: { kind: "action", title: "旧引用", input: { replyTo: { actionId: "first" } } } } as const;
  const second = mode !== "panel"
    ? { quote: { kind: "action", title: "稍后选择的引用", input: { replyTo: { actionId: "second" } } } } as const
    : { createPanel: true } as const;
  const render = (compose: typeof first | typeof second, text: string, key: number) =>
    act(async () => root.render(<ChatPanel base="" token="fixture-web" compose={compose} suggestion={{ text, key }}
      onStage={() => {}} onUnauthorized={() => { throw new Error("unexpected 401"); }} onComposeEnd={onComposeEnd} />));
  await render(first, "已发送文本", 1);
  const area = host.querySelector("textarea")!;
  await act(async () => area.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  expect(sent).toEqual([{ text: "已发送文本", replyTo: { actionId: "first" } }]);
  const edited = mode !== "quote only";
  await render(second, edited ? "下一条草稿" : "已发送文本", edited ? 2 : 1);
  const answer = row("a", "assistant", "收到", 2);
  await act(async () => {
    job.emit("start", { userMessage: row("q", "user", sent[0].text, 1), assistantMessage: { ...answer, status: "streaming" } });
    job.emit("done", { message: answer });
    job.close();
  });
  expect(area.value).toBe(edited ? "下一条草稿" : "");
  expect(host.querySelector(".web-quote-draft")?.textContent).toContain(mode === "panel" ? "创建一个新面板" : "稍后选择的引用");
  expect(onComposeEnd).not.toHaveBeenCalled();
});
