import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import QRCode from "qrcode";
import { useScreenLayout } from "../screen/useScreenLayout";
import { CloudSeaBackdrop } from "@/components/surface/CloudSeaBackdrop";
import { SurfaceIcon } from "@/components/surface/SurfacePrimitives";
import { BreathingDots, VivicCloud } from "@/components/vivic/VivicCloud";
import "./pair.css";
import { lastWebCore, startDisplayPairing, type PairCode, type PairKind } from "./pairing";

/** The shared Vivic welcome stage: sunny cloud-sea sky, the cloud, and frameless frosted glass. Laid out in 1920×1080 design pixels. */
export function PairStage({ children, kind = "display", aside, busy = false }: {
  children: ReactNode; kind?: PairKind; aside?: ReactNode; busy?: boolean;
}) {
  const { ratio, simple } = useScreenLayout();
  // Portrait screens (a phone browser) use a 1080×1920 canvas instead.
  const scale = window.innerWidth < window.innerHeight ? Math.min(window.innerWidth / 1080, window.innerHeight / 1920) : ratio;
  return <main className="vivic-pair" data-pair-device={kind} data-busy={busy || undefined} style={{ "--screen-scale": scale } as CSSProperties}>
    <div className="vivic-pair-stage" data-aside={aside ? "" : undefined}>
      <section className="vivic-pair-copy">
        <VivicCloud size={aside ? 150 : 190} state={busy ? "thinking" : "idle"} halo interactive={!simple} still={simple} />
        {children}
      </section>
      {aside && <section className="vivic-pair-aside">{aside}</section>}
    </div>
    <CloudSeaBackdrop theme="light" staticBackdrop={simple} className="vivic-pair-sky" />
  </main>;
}

function PairingQr({ code, kind, qrSecret, browserChallenge }: { code: string; kind: PairKind; qrSecret?: string; browserChallenge?: string }) {
  const [image, setImage] = useState<string>();
  useEffect(() => {
    let active = true;
    void QRCode.toString(`vivicloud://tv?code=${code}${kind === "web" ? "&kind=web" : ""}${qrSecret ? "&qrSecret=" + qrSecret : ""}${browserChallenge ? "&browserChallenge=" + browserChallenge : ""}`, { type: "svg", margin: 4 }).then(svg => {
      if (active) setImage(`data:image/svg+xml,${encodeURIComponent(svg)}`);
    }).catch(() => { /* The numeric code remains usable. */ });
    return () => { active = false; };
  }, [code, kind, qrSecret, browserChallenge]);
  return image ? <img className="core-display-pair-qr" src={image} alt={kind === "web" ? "网页登录二维码" : "大屏配对二维码"} /> : null;
}

export function PairScreen({ onPaired, rdvBase, kind = "display", notice }: {
  kind?: PairKind; rdvBase?: string; onPaired: (token: string) => void; notice?: string;
}) {
  const [previousCore] = useState(() => {
    const core = kind === "web" && rdvBase ? lastWebCore() : undefined;
    return core && core === new URL(core).origin ? core : undefined;
  });
  const [offer, setOffer] = useState<PairCode | null>(null);
  const [mode, setMode] = useState<"qr" | "manual">("qr");
  const cancelButton = useRef<HTMLButtonElement>(null);
  const [destination, setDestination] = useState<{ host: string; cancel: () => void; confirm: () => void } | null>(null);
  const [disconnected, setDisconnected] = useState(false);
  const [now, setNow] = useState(Date.now);

  useEffect(() => startDisplayPairing({
    onOffer(next) {
      setNow(Date.now());
      setOffer(next);
      setDestination(null);
    },
    rdvBase, kind, mode,
    onDestination: (host, cancel, confirm) => setDestination({ host, cancel, confirm }),
    onConnectionError: setDisconnected,
    onPaired,
  }), [onPaired, rdvBase, kind, mode]);
  useEffect(() => {
    if (!offer) return;
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [offer]);

  useEffect(() => {
    if (!destination) return;
    cancelButton.current?.focus();
    const back = (event: KeyboardEvent) => {
      if (["Back", "Backspace", "BrowserBack", "GoBack", "Escape"].includes(event.key) || event.keyCode === 461) {
        event.preventDefault();
        destination.cancel();
      }
    };
    window.addEventListener("keydown", back);
    return () => window.removeEventListener("keydown", back);
  }, [destination]);

  if (destination) return <PairStage kind={kind}>
    <h1 role="status">连接到 {destination.host}？</h1>
    <p>和手机上显示的电脑地址核对一下</p>
    <div className="vivic-pair-actions">
      <button type="button" className="vivic-pair-primary" onClick={destination.confirm}>确认连接</button>
      <button id="vivic-cancel-connect" type="button" ref={cancelButton} onClick={destination.cancel}>取消</button>
    </div>
  </PairStage>;
  const seconds = offer ? Math.max(0, Math.ceil((offer.expiresAt - now) / 1_000)) : 0;
  const manual = Boolean(rdvBase) && mode === "manual";
  const showQr = Boolean(offer) && (!rdvBase || Boolean(offer?.qrSecret)) && !manual;
  const digits = offer ? `${offer.code.slice(0, offer.code.length / 2)} ${offer.code.slice(offer.code.length / 2)}` : "";
  const aside = <div className="vivic-pair-code" data-ready={offer ? "" : undefined}>
    <div className="vivic-pair-tile">
      {!offer ? <BreathingDots label="正在获取配对码" /> : showQr
        ? <PairingQr key={offer.code} code={offer.code} kind={kind} qrSecret={offer.qrSecret} browserChallenge={offer.browserChallenge} />
        : <p className="core-display-code">{digits}</p>}
    </div>
    {offer && <p className="core-display-countdown"><SurfaceIcon name="schedule" size={18} />{Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}</p>}
    {offer && !rdvBase && <p className="vivic-pair-digits">{digits}</p>}
    {rdvBase && <button type="button" className="vivic-pair-switch" onClick={() => setMode(mode === "qr" ? "manual" : "qr")}>
      {mode === "qr" ? "改用数字码" : "改用二维码"}
    </button>}
  </div>;
  return (
    <PairStage kind={kind} aside={aside}>
      <h1>{kind === "web" ? "在电脑上用 Vivic" : "Vivic Space"}</h1>
      <ol className="vivic-pair-steps">
        <li><span><VivicCloud size={34} still /></span>打开手机 Vivic</li>
        <li><span><SurfaceIcon name="expand" size={18} /></span>{manual ? "设置 · 电视和网页 · 输入数字码" : "手机点右上角头像 · 扫一扫"}</li>
        <li><span><SurfaceIcon name="check" size={18} /></span>{kind === "web" ? "在这里继续对话" : "卡片会出现在这块屏幕上"}</li>
      </ol>
      {notice && <p className="vivic-pair-notice" role="status">{notice}</p>}
      {disconnected && <p className="vivic-pair-notice" role="status">连接中断，正在重试</p>}
      {previousCore && <a className="screen-pair-resume" href={previousCore}>继续使用上次的电脑</a>}
    </PairStage>
  );
}
