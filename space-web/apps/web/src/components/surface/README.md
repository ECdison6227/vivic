# Vivic Surface Components

Shared surface primitives, theme tokens, typography, icons and backdrop layers for Vivic Space.

- `SurfacePrimitives.tsx`: `SurfaceIcon` (mapped to `lucide-react`, ISC), `Surface` (continuous-corner superellipse container), `SurfaceTabs`, `SurfaceTaskCard`, and `SurfaceBackdrop`.
- `CanvasBackdrop.tsx`: React Bits `LiquidEther` fluid backdrop with Vivic phase and feedback layers (`space-light.css`).
- `corner-path.ts`: Original Lamé superellipse path generator for continuous corners.
- `surface.css` & `theme-tokens.css`: Light/dark semantic tokens scoped to `.vh-surface`, with open-source fonts (`@fontsource/inter`, `@fontsource/instrument-serif`, `@fontsource/jetbrains-mono`, all OFL) and system CJK fallbacks.
- `backdrop-assets.css`: Centralized static backdrop image references (`assets/sky-light.webp`, `assets/sky-dark.webp`) so background artwork can be swapped in one place.
- `task-catalog.json`: Vivic task template business content.

Surface layers support `--surface-fill`, `--surface-stroke`, `--surface-blur`, and `--surface-radius`. Only decorative layers are clipped; editing tools and focus rings remain outside, and layout border-box measurements stay accurate under React Flow zoom.

See `SOURCE.json` for temporary backdrop asset status and `LIQUIDETHER-LICENSE.md` for `LiquidEther` license terms.
