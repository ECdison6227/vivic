import path from "node:path";
import legacy from "@vitejs/plugin-legacy";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { displayLicenses } from "./build/displayLicenses.ts";

export default defineConfig({
  root: import.meta.dirname,
  base: process.env.DISPLAY_BASE || "/space/",
  plugins: [
    react(),
    ...displayLicenses(import.meta.dirname),
    // TV boxes ship old WebViews (Chrome 5x–9x). Legacy chunks + polyfills keep the board from staying black.
    legacy({ targets: ["chrome >= 52", "android >= 7"], modernPolyfills: true }),
    {
      name: "vivic-display-index",
      apply: "build",
      generateBundle: {
        order: "post",
        handler(_options, bundle) {
          const html = bundle["display.html"];
          // The legacy pass emits only chunks; the HTML comes with the modern pass.
          if (html?.type !== "asset") return;
          this.emitFile({ type: "asset", fileName: "index.html", source: html.source });
          delete bundle["display.html"];
        },
      },
    },
  ],
  server: {
    proxy: {
      "/api/": {
        target: process.env.SPACE_PLUGIN_ORIGIN || "http://127.0.0.1:18789",
        changeOrigin: true,
        rewrite: path => "/space" + path,
      },
    },
  },
  resolve: { alias: { "@": path.resolve(import.meta.dirname, "src") } },
  build: {
    outDir: "dist-display",
    // The nested legacy polyfill build exposes its input modules only in its map.
    sourcemap: "hidden",
    cssTarget: "chrome61",
    rolldownOptions: {
      input: path.resolve(import.meta.dirname, "display.html"),
      // Keep the legacy transform and the TV's initial JS parse in smaller units.
      output: { codeSplitting: { groups: [
        { name: "react", test: /node_modules[\\/](?:react|react-dom|scheduler)[\\/]/ },
        { name: "flow", test: /node_modules[\\/](?:@xyflow|d3-[^\\/]+)[\\/]/ },
        { name: "motion", test: /node_modules[\\/](?:framer-motion|motion(?:-dom|-utils)?)[\\/]/ },
        { name: "schemas", test: /node_modules[\\/]zod[\\/]/ },
      ] } },
    },
  },
});
