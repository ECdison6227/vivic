import { afterEach, expect, it, vi } from "vitest";
import { browserVoice } from "./browserVoice";

afterEach(() => vi.unstubAllGlobals());

it("opens voice at the relay WebSocket path using the existing bearer subprotocol", () => {
  const opened = vi.fn();
  class Audio {
    sampleRate = 16_000;
    audioWorklet = {};
    async resume() {}
    async close() {}
  }
  class Socket {
    static OPEN = 1;
    readyState = 0;
    constructor(url: URL, protocols: string[]) { opened(url.href, protocols); }
    close() {}
  }
  const getUserMedia = vi.fn();
  vi.stubGlobal("location", { href: "https://edsionc.top/vivic/web/" });
  vi.stubGlobal("window", { AudioContext: Audio, AudioWorkletNode: vi.fn() });
  vi.stubGlobal("AudioContext", Audio);
  vi.stubGlobal("WebSocket", Socket);
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
  const call = browserVoice("https://edsionc.top/vivic/core", "session", "main", {
    phase: vi.fn(), caption: vi.fn(), ended: vi.fn(),
  });
  try {
    expect(opened).toHaveBeenCalledExactlyOnceWith("wss://edsionc.top/vivic/core/api/voice", ["vivic.voice.v1", "bearer.session"]);
    expect(getUserMedia).not.toHaveBeenCalled();
  } finally { call.stop(); }
});

it("keeps assistant playback running across input.speech.started backchannels until explicit stop", () => {
  const sent: unknown[] = [];
  let currentSocket: {
    readyState: number;
    onmessage?: (ev: { data: unknown }) => void;
    onopen?: () => void;
  } | undefined;

  class BufferSource {
    buffer: unknown = null;
    onended: (() => void) | null = null;
    connect() {}
    start() {}
    stop() { this.onended?.(); }
  }
  class Audio {
    sampleRate = 16_000;
    currentTime = 0;
    destination = {};
    audioWorklet = { addModule: async () => {} };
    async resume() {}
    async close() {}
    createBuffer(_ch: number, frames: number, rate: number) {
      return { duration: frames / rate, getChannelData: () => new Float32Array(frames) };
    }
    createBufferSource() { return new BufferSource(); }
    createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
    createGain() { return { gain: { value: 1 }, connect: () => ({ connect() {} }) }; }
  }
  class Worklet {
    port = { onmessage: null, postMessage() {}, close() {} };
    connect() { return { connect() {} }; }
    disconnect() {}
  }
  class Socket {
    static OPEN = 1;
    readyState = 1;
    binaryType = "blob";
    onmessage?: (ev: { data: unknown }) => void;
    onopen?: () => void;
    onerror?: () => void;
    onclose?: () => void;
    constructor() { currentSocket = this; }
    send(payload: unknown) { sent.push(typeof payload === "string" ? JSON.parse(payload) : payload); }
    close() { this.readyState = 3; }
  }

  vi.stubGlobal("location", { href: "https://edsionc.top/vivic/web/" });
  vi.stubGlobal("window", { AudioContext: Audio, AudioWorkletNode: Worklet });
  vi.stubGlobal("AudioContext", Audio);
  vi.stubGlobal("AudioWorkletNode", Worklet);
  vi.stubGlobal("WebSocket", Socket);
  vi.stubGlobal("navigator", {
    mediaDevices: { getUserMedia: async () => ({ getTracks: () => [], getAudioTracks: () => [] }) },
  });

  const call = browserVoice("https://edsionc.top/vivic/core", "session", "main", {
    phase: vi.fn(), caption: vi.fn(), ended: vi.fn(),
  });
  try {
    currentSocket!.onmessage?.({ data: JSON.stringify({ action: "vivic.ready" }) });
    currentSocket!.onmessage?.({ data: JSON.stringify({ action: "response.audio.started", data: { run_id: "r1", turn_id: "t1" } }) });
    currentSocket!.onmessage?.({ data: JSON.stringify({ action: "response.audio.context", data: { run_id: "r1", turn_id: "t1", chunk_id: "c1" } }) });
    currentSocket!.onmessage?.({ data: new ArrayBuffer(640) });

    // Backchannel speech_started should NOT emit playback.stopped prematurely.
    currentSocket!.onmessage?.({ data: JSON.stringify({ action: "input.speech.started", data: {} }) });
    expect(sent.some(item => (item as { action?: string }).action === "playback.stopped")).toBe(false);

    // Explicit response.audio.stop from voice service stops playback and reports progress.
    currentSocket!.onmessage?.({ data: JSON.stringify({ action: "response.audio.stop", data: { run_id: "r1" } }) });
    expect(sent.some(item => (item as { action?: string }).action === "playback.stopped")).toBe(true);
  } finally {
    call.stop();
  }
});
