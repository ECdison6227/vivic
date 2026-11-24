import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type HTMLAttributes,
  type ReactNode,
  type Ref,
} from "react";
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowRightLeft,
  ArrowUp,
  ArrowUpRight,
  AudioLines,
  Bot,
  Calendar,
  CalendarDays,
  Camera,
  CameraOff,
  ChartLine,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Circle,
  CircleAlert,
  CircleCheck,
  CircleDot,
  CircleHelp,
  CircleUser,
  Clock,
  Copy,
  CornerDownLeft,
  CornerDownRight,
  Cpu,
  Database,
  Download,
  Droplet,
  Ellipsis,
  ExternalLink,
  Eye,
  FileText,
  Folder,
  Globe,
  Heart,
  History,
  House,
  Image,
  Images,
  Info,
  Keyboard,
  KeyRound,
  Layers,
  LayoutGrid,
  Link2,
  List,
  ListChecks,
  LoaderCircle,
  Lock,
  LogIn,
  LogOut,
  Mail,
  Map,
  MapPin,
  Maximize2,
  Menu,
  MessageCircle,
  MessageSquare,
  Mic,
  MicOff,
  Minimize2,
  Monitor,
  Palette,
  PanelLeft,
  PanelTop,
  Paperclip,
  Pause,
  Pencil,
  Pin,
  Play,
  Plus,
  QrCode,
  RefreshCw,
  Reply,
  RotateCcw,
  ScanLine,
  Search,
  Settings,
  Share2,
  Shield,
  ShieldCheck,
  ShoppingBag,
  Smartphone,
  Sparkles,
  Square,
  SquarePen,
  TextCursorInput,
  ThumbsDown,
  ThumbsUp,
  Trash2,
  Unlink,
  User,
  Volume2,
  VolumeX,
  Wifi,
  WifiOff,
  X,
  type LucideIcon,
  type LucideProps,
} from "lucide-react";
import { continuousPath } from "./corner-path";
import "./surface.css";

// Semantic icon mapping to lucide-react (ISC license).
const ICONS: Record<string, LucideIcon> = {
  // Primary semantic set
  account: CircleUser,
  add: Plus,
  alert: CircleAlert,
  apps: LayoutGrid,
  attachment: Paperclip,
  back: ArrowLeft,
  calendar: Calendar,
  card: PanelTop,
  "card-1": Layers,
  chat: MessageCircle,
  check: Check,
  chevron: ChevronRight,
  close: X,
  computer: Monitor,
  copy: Copy,
  dot: Circle,
  down: ChevronDown,
  download: Download,
  drop: Droplet,
  edit: Pencil,
  enter: CornerDownLeft,
  "enter-1": LogIn,
  enterright: CornerDownRight,
  expand: Maximize2,
  eye: Eye,
  file: FileText,
  fingerprint: KeyRound,
  folder: Folder,
  gear: Settings,
  heart: Heart,
  home: House,
  info: Info,
  key: KeyRound,
  keyboard: Keyboard,
  link: Link2,
  "link-out": ArrowUpRight,
  list: List,
  location: MapPin,
  lock: Lock,
  mail: Mail,
  map: Map,
  memory: Cpu,
  mic: Mic,
  minimize: Minimize2,
  more: Ellipsis,
  new: SquarePen,
  next: ArrowRight,
  pause: Pause,
  person: User,
  photo: Image,
  photos: Images,
  pin: Pin,
  play: Play,
  point: CircleDot,
  prev: ChevronLeft,
  refresh: RefreshCw,
  reply: Reply,
  research: Sparkles,
  robot: Bot,
  schedule: Clock,
  search: Search,
  security: Shield,
  share: Share2,
  sidebar: PanelLeft,
  "sign-out": LogOut,
  stop: Square,
  "text-select": TextCursorInput,
  "thumbs-down": ThumbsDown,
  "thumbs-up": ThumbsUp,
  trash: Trash2,
  up: ArrowUp,
  voice: AudioLines,
  volume: Volume2,
  web: Globe,

  // Common semantic aliases used across Vivic
  grid: LayoutGrid,
  settings: Settings,
  "settings-2": Settings,
  "arrow-up-right": ArrowUpRight,
  "arrow-down-to-line": Download,
  "arrow-left": ArrowLeft,
  "arrow-right": ArrowRight,
  "arrow-up": ArrowUp,
  "arrow-down": ArrowDown,
  arrowup: ArrowUp,
  send: ArrowUp,
  "chevron-down": ChevronDown,
  "chevron-up": ChevronUp,
  "chevron-right": ChevronRight,
  "chevron-left": ChevronLeft,
  "circle-alert": CircleAlert,
  "circle-check": CircleCheck,
  "check-check": CircleCheck,
  "check-circle-2": CircleCheck,
  "check-circle": CircleCheck,
  cpu: Cpu,
  monitor: Monitor,
  smartphone: Smartphone,
  database: Database,
  palette: Palette,
  cable: Link2,
  blocks: LayoutGrid,
  sparkles: Sparkles,
  "file-text": FileText,
  "layout-dashboard": LayoutGrid,
  workflow: Sparkles,
  "refresh-cw": RefreshCw,
  square: Square,
  "list-checks": ListChecks,
  "calendar-days": CalendarDays,
  "shopping-bag": ShoppingBag,
  "chart-no-axes-combined": ChartLine,
  document: FileText,
  bag: ShoppingBag,
  chart: ChartLine,
  spark: Sparkles,
  "loader-circle": LoaderCircle,
  loader: LoaderCircle,
  plus: Plus,
  x: X,
  pencil: Pencil,
  undo: RotateCcw,
  "undo-2": RotateCcw,
  "rotate-ccw": RotateCcw,
  "rotate-cw": RefreshCw,
  user: User,
  "user-round": User,
  help: CircleHelp,
  "help-circle": CircleHelp,
  "circle-help": CircleHelp,
  "qr-code": QrCode,
  "scan-line": ScanLine,
  scan: ScanLine,
  camera: Camera,
  "camera-off": CameraOff,
  history: History,
  clock: Clock,
  "clock-3": Clock,
  "message-circle": MessageCircle,
  "message-square": MessageSquare,
  "arrow-right-left": ArrowRightLeft,
  "move-up-right": ArrowUpRight,
  "external-link": ExternalLink,
  "log-out": LogOut,
  "shield-check": ShieldCheck,
  shield: Shield,
  wifi: Wifi,
  "wifi-off": WifiOff,
  "link-2": Link2,
  unlink: Unlink,
  "volume-2": Volume2,
  "volume-x": VolumeX,
  "mic-off": MicOff,
  "trash-2": Trash2,
  save: Download,
  circle: Circle,
  "circle-dot": CircleDot,
  menu: Menu,
  "search-x": Search,
  "panel-left": PanelLeft,
  "panel-left-close": PanelLeft,
  "panel-left-open": PanelLeft,
};

export type SurfaceIconProps = Omit<LucideProps, "name"> & {
  name: string;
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

export function SurfaceTabs<T extends string>({
  label,
  value,
  tabs,
  onChange,
}: {
  label: string;
  value: T;
  tabs: readonly { id: T; label: string }[];
  onChange(value: T): void;
}) {
  const nav = useRef<HTMLElement>(null);
  const [thumb, setThumb] = useState({ x: 0, y: 0, w: 0, h: 0 });
  const [ready, setReady] = useState(false);
  const measure = useCallback(() => {
    const root = nav.current;
    const current = root?.querySelector<HTMLButtonElement>("[aria-current=page]");
    if (!root || !current) return;
    setThumb({ x: current.offsetLeft, y: current.offsetTop, w: current.offsetWidth, h: current.offsetHeight });
  }, []);
  useLayoutEffect(() => {
    measure();
    const root = nav.current;
    if (!root || typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(() => measure());
    observer.observe(root);
    for (const button of root.querySelectorAll("button")) observer.observe(button);
    return () => observer.disconnect();
  }, [measure, value, tabs]);
  useEffect(() => {
    const frame = requestAnimationFrame(() => setReady(true));
    return () => cancelAnimationFrame(frame);
  }, []);
  return (
    <nav ref={nav} className="surface-tabs" data-ready={ready ? "" : undefined} aria-label={label}>
      <span
        className="surface-tabs-thumb"
        aria-hidden="true"
        style={{ transform: `translate(${thumb.x}px, ${thumb.y}px)`, width: thumb.w, height: thumb.h }}
      />
      {tabs.map(tab => (
        <button key={tab.id} type="button" aria-current={value === tab.id ? "page" : undefined} onClick={() => onChange(tab.id)}>
          {tab.label}
        </button>
      ))}
    </nav>
  );
}

export function SurfaceTaskCard({
  template,
  onSelect,
  actionLabel,
  disabled = false,
}: {
  template: readonly string[];
  onSelect(): void;
  actionLabel?: string;
  disabled?: boolean;
}) {
  const [title, description, icon] = template;
  return (
    <Surface className="surface-task-card" data-surface-task={title}>
      <span className="surface-task-mark">
        <SurfaceIcon name={icon ?? "file"} size={20} />
      </span>
      <div className="surface-task-copy">
        <h3>{title}</h3>
        <p>{description}</p>
      </div>
      <button
        className="surface-icon-button"
        type="button"
        disabled={disabled}
        aria-label={actionLabel ?? `使用模板：${title}`}
        onClick={onSelect}
      >
        <SurfaceIcon name="add" />
      </button>
    </Surface>
  );
}

/** Static backdrop image layer (no GPU, geolocation or network work at runtime). */
export function SurfaceBackdrop({ className = "", theme }: { className?: string; theme?: "light" | "dark" }) {
  return <div className={`surface-backdrop ${className}`} data-surface-sky="static-backdrop" data-theme={theme} aria-hidden="true" />;
}
