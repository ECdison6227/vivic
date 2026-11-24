import { useEffect, useState } from "react";

const scale = () => Math.min(window.innerWidth / 1920, window.innerHeight / 1080);
export function useScreenLayout() {
  const [ratio, setRatio] = useState(scale);
  const [simple, setSimple] = useState(() => navigator.hardwareConcurrency <= 4
    || typeof ResizeObserver !== "function" || typeof window.matchMedia !== "function");
  useEffect(() => {
    const resize = () => setRatio(scale());
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, []);
  useEffect(() => {
    if (simple || typeof requestAnimationFrame !== "function") return;
    let frames = 0, started = 0, frame = 0;
    const sample = (at: number) => {
      if (document.hidden) { frames = 0; started = 0; }
      else if (!started) started = at;
      else if (++frames >= 45 || at - started >= 2500) {
        if (frames * 1000 / (at - started) < 24) { setSimple(true); return; }
        frames = 0; started = at;
      }
      frame = requestAnimationFrame(sample);
    };
    frame = requestAnimationFrame(sample);
    return () => cancelAnimationFrame(frame);
  }, [simple]);
  return { ratio, simple };
}
