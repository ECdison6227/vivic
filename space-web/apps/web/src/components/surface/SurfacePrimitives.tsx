import {
  useLayoutEffect,
  useRef,
  type CSSProperties,
  type HTMLAttributes,
  type ReactNode,
  type Ref,
} from "react";
import { Check, Clock, Maximize2, type LucideProps } from "lucide-react";
import { continuousPath } from "./corner-path";
import "./surface.css";

const ICONS = { check: Check, expand: Maximize2, schedule: Clock };

export type SurfaceIconProps = Omit<LucideProps, "name"> & {
  name: keyof typeof ICONS;
  size?: number;
  strokeWidth?: number;
};

export function SurfaceIcon({
  name,
  size = 16,
  strokeWidth = 1.75,
  ...props
}: SurfaceIconProps) {
  const Icon = ICONS[name];
  return (
    <Icon
      size={size}
      strokeWidth={strokeWidth}
      aria-hidden="true"
      focusable="false"
      data-glyph={name}
      data-surface-icon={name}
      {...props}
    />
  );
}

type SurfaceStyle = CSSProperties & { [key: `--${string}`]: string | number | undefined };
export interface SurfaceProps extends HTMLAttributes<HTMLElement> {
  children?: ReactNode;
  as?: "article" | "section" | "div";
  style?: SurfaceStyle;
  ref?: Ref<HTMLElement>;
}

/**
 * Continuous-corner surface with separate fill and stroke layers.
 * Only decorative layers are clipped, so card tools and focus rings remain visible.
 */
export function Surface({ children, as: Tag = "article", className = "", ref: forwardedRef, ...props }: SurfaceProps) {
  const host = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const el = host.current;
    if (!el) return;
    const fill = el.querySelector<HTMLElement>(":scope > .ui-surface-fill");
    const stroke = el.querySelector<HTMLElement>(":scope > .ui-surface-stroke");
    if (!fill || !stroke) return;
    const update = (entry?: ResizeObserverEntry) => {
      // Layout border box, independent of React Flow's ancestor zoom transform.
      const box = entry?.borderBoxSize?.[0];
      const width = box?.inlineSize ?? el.offsetWidth;
      const height = box?.blockSize ?? el.offsetHeight;
      const radius = parseFloat(getComputedStyle(el).getPropertyValue("--surface-radius")) || 24;
      const outer = continuousPath(width, height, radius);
      if (!outer) return;
      const inner = continuousPath(width - 2, height - 2, Math.max(0, radius - 1), 1);
      fill.style.clipPath = `path("${outer}")`;
      stroke.style.clipPath = `path(evenodd,"${outer} ${inner}")`;
      el.dataset.surfaceCorner = "continuous";
    };
    const onScroll = () => {
      fill.style.translate = stroke.style.translate = `${el.scrollLeft}px ${el.scrollTop}px`;
    };
    update();
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(entries => update(entries[0])) : null;
    observer?.observe(el);
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      observer?.disconnect();
      el.removeEventListener("scroll", onScroll);
    };
  }, []);
  return (
    <Tag
      ref={node => {
        host.current = node;
        if (typeof forwardedRef === "function") forwardedRef(node);
        else if (forwardedRef) forwardedRef.current = node;
      }}
      className={`ui-surface ${className}`}
      {...props}
    >
      <span className="ui-surface-fill" aria-hidden="true" />
      <span className="ui-surface-stroke" aria-hidden="true" />
      {children}
    </Tag>
  );
}
