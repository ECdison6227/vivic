/* global AudioWorkletProcessor, sampleRate, registerProcessor */
// Realtime voice capture: 20 ms frames of PCM16 mono at the context sample rate (16 kHz).
// Converts to Int16 inside the audio thread and transfers the buffer, so the main
// thread only forwards bytes to the WebSocket.
class VivicRealtimeCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.frame = new Int16Array(Math.round(sampleRate / 50));
    this.used = 0;
    this.stopped = false;
    this.port.onmessage = (event) => { if (event.data === "stop") this.stopped = true; };
  }
  process(inputs) {
    if (this.stopped) return false;
    const input = inputs[0]?.[0];
    if (input) for (let i = 0; i < input.length; i++) {
      const s = Math.max(-1, Math.min(1, input[i]));
      this.frame[this.used++] = s < 0 ? s * 0x8000 : s * 0x7fff;
      if (this.used === this.frame.length) {
        const out = this.frame.buffer;
        this.port.postMessage(out, [out]);
        this.frame = new Int16Array(Math.round(sampleRate / 50));
        this.used = 0;
      }
    }
    return true;
  }
}
registerProcessor("vivic-realtime-capture", VivicRealtimeCapture);
