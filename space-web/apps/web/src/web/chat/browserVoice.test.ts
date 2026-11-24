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
