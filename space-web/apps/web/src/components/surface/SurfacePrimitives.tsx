import {
  useLayoutEffect,
  useRef,
  type CSSProperties,
  type HTMLAttributes,
  type ReactNode,
  type Ref,
} from "react";
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  ArrowUpRight,
  BarChart3,
  Calendar,
  Camera,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Circle,
  Clock,
  Copy,
  CornerUpLeft,
  Cpu,
  CreditCard,
  Download,
  Eye,
  FileText,
  Folder,
  Globe,
  Home,
  Info,
  KeyRound,
  LayoutGrid,
  Link2,
  ListChecks,
  LogOut,
  Mail,
  Maximize2,
  MessageCircle,
  Mic,
  Monitor,
  MoreHorizontal,
  PanelLeft,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Settings,
  Share2,
  ShieldCheck,
  Sparkles,
  Square,
  Trash2,
  Undo2,
  User,
  Volume2,
  X,
  type LucideIcon,
  type LucideProps,
} from "lucide-react";
import { continuousPath } from "./corner-path";
import "./surface.css";

const ICONS: Record<string, LucideIcon> = {
  add: Plus,
  alert: AlertCircle,
  apps: LayoutGrid,
  back: ArrowLeft,
  calendar: Calendar,
  camera: Camera,
  card: CreditCard,
  chart: BarChart3,
  chat: MessageCircle,
  check: Check,
  chevron: ChevronRight,
  clock: Clock,
  close: X,
  computer: Monitor,
  copy: Copy,
  dot: Circle,
  down: ChevronDown,
  download: Download,
  edit: Pencil,
  expand: Maximize2,
  eye: Eye,
  file: FileText,
  folder: Folder,
  gear: Settings,
  history: Clock,
  home: Home,
  info: Info,
  key: KeyRound,
  link: Link2,
  "link-out": ArrowUpRight,
  list: ListChecks,
  mail: Mail,
  memory: Cpu,
  mic: Mic,
  more: MoreHorizontal,
  next: ArrowRight,
  person: User,
  photo: Camera,
  plus: Plus,
  point: Circle,
  refresh: RefreshCw,
  reply: CornerUpLeft,
  research: Sparkles,
  schedule: Clock,
  search: Search,
  security: ShieldCheck,
  send: ArrowUp,
  settings: Settings,
  share: Share2,
  sidebar: PanelLeft,
  "sign-out": LogOut,
  stop: Square,
  trash: Trash2,
  undo: Undo2,
  up: ChevronUp,
  volume: Volume2,
  web: Globe,
};

export type SurfaceIconName =
  | "add" | "alert" | "apps" | "back" | "calendar" | "camera" | "card" | "chart" | "chat"
  | "check" | "chevron" | "clock" | "close" | "computer" | "copy" | "dot" | "down" | "download"
  | "edit" | "expand" | "eye" | "file" | "folder" | "gear" | "history" | "home" | "info" | "key"
  | "link" | "link-out" | "list" | "mail" | "memory" | "mic" | "more" | "next" | "person" | "photo"
  | "plus" | "point" | "refresh" | "reply" | "research" | "schedule" | "search" | "security"
  | "send" | "settings" | "share" | "sidebar" | "sign-out" | "stop" | "trash" | "undo" | "up"
  | "volume" | "web";

export type SurfaceIconProps = Omit<LucideProps, "name"> & {
  name: SurfaceIconName | (string & {});
  size?: number;
  strokeWidth?: number;
};

export function SurfaceIcon({
  name,
  size = 16,
  strokeWidth = 1.75,
  ...props
}: SurfaceIconProps) {
  const Icon = ICONS[name] ?? LayoutGrid;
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
