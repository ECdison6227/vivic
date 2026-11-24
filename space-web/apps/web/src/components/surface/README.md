# Vivic Surface Components

Shared surface primitives, theme tokens, typography, icons and cloud-sea backdrop layers for Vivic Space.

- `SurfacePrimitives.tsx`: `SurfaceIcon` (mapped to `lucide-react`, ISC), `Surface` (continuous-corner superellipse container), `SurfaceTabs`, `SurfaceTaskCard`, and `SurfaceBackdrop`.
- `CloudSeaBackdrop.tsx`, `cloudSeaSchedule.ts` & `cloud-sea.css`: Original Vivic animated cloud-sea backdrop with local time-of-day scene selection (`dawn`/`day`/`dusk`/`night`), 60-second crossfade, GPU-composited cloud drift, horizon glow breathing, night stars, readability scrim, and CSS gradient fallback.
- `CanvasBackdrop.tsx`: Wraps `CloudSeaBackdrop` with Vivic `spaceMotion` phase and operation feedback layers (`space-light.css`).
- `corner-path.ts`: Original Lamé superellipse path generator for continuous corners.
- `surface.css` & `theme-tokens.css`: Light/dark semantic tokens scoped to `.vh-surface`, with open-source fonts (`@fontsource/inter`, `@fontsource/instrument-serif`, `@fontsource/jetbrains-mono`, all OFL) and system CJK fallbacks.
- `backdrop-assets.css`: Static cloud-sea backdrop image references (`assets/sky-day.webp`, `assets/sky-night.webp`) with matching CSS gradient fallbacks.
- `task-catalog.json`: Vivic task template business content.

Surface layers support `--surface-fill`, `--surface-stroke`, `--surface-blur`, and `--surface-radius`. Only decorative layers are clipped; editing tools and focus rings remain outside, and layout border-box measurements stay accurate under React Flow zoom.

All four cloud-sea backdrop images (`assets/sky-{dawn,day,dusk,night}.webp`) are Vivic original (AI-generated, 2026-11-24). See `SOURCE.json` and `NOTICE.txt` for provenance and checksums.
