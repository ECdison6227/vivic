import { useLayoutEffect, useState, type RefObject } from "react";

export type ScrollEdgeFade = "top" | "bottom" | "both" | undefined;

const OVERFLOW_EPSILON = 1;

/** Computes which vertical edges of a scrollable container are currently clipped. */
export function computeScrollEdgeFade(
  el: Pick<HTMLElement, "scrollTop" | "clientHeight" | "scrollHeight">,
): ScrollEdgeFade {
  if (el.clientHeight <= 0 || el.scrollHeight - el.clientHeight <= OVERFLOW_EPSILON) {
    return undefined;
  }
  const top = el.scrollTop > OVERFLOW_EPSILON;
  const bottom = el.scrollTop + el.clientHeight < el.scrollHeight - OVERFLOW_EPSILON;
  if (top && bottom) return "both";
  if (top) return "top";
  if (bottom) return "bottom";
  return undefined;
}

/** Tracks overflow and scroll position via ResizeObserver + scroll listener for edge fade masks. */
export function useScrollEdgeFade(
  ref: RefObject<HTMLElement | null>,
  key?: unknown,
): ScrollEdgeFade {
  const [fade, setFade] = useState<ScrollEdgeFade>(undefined);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) {
      setFade(undefined);
      return;
    }
    let active = true;
    const measure = () => {
      if (!active) return;
      setFade(computeScrollEdgeFade(el));
    };
    measure();
    void document.fonts?.ready?.then(measure);
    el.addEventListener("scroll", measure, { passive: true });
    if (typeof ResizeObserver === "function") {
      const observer = new ResizeObserver(measure);
      observer.observe(el);
      if (el.parentElement) observer.observe(el.parentElement);
      for (const child of Array.from(el.children)) observer.observe(child);
      return () => {
        active = false;
        el.removeEventListener("scroll", measure);
        observer.disconnect();
      };
    }
    window.addEventListener("resize", measure, { passive: true });
    return () => {
      active = false;
      el.removeEventListener("scroll", measure);
      window.removeEventListener("resize", measure);
    };
  }, [ref, key]);

  return fade;
}
