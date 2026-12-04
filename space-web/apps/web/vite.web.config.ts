import path from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig, normalizePath } from "vite";
import { displayLicenses } from "./build/displayLicenses.ts";

const contracts = normalizePath(path.resolve(import.meta.dirname, "../../packages/contracts/src")) + "/";
export default defineConfig({
  root: import.meta.dirname,
  publicDir: false,
  base: process.env.WEB_BASE || "/web/",
  plugins: [react(), ...displayLicenses(import.meta.dirname, { entryHtml: "web.html", legacyEntry: false }), {
    name: "vivic-web-index",
    apply: "build",
    generateBundle: { order: "post", handler(_options, bundle) {
      const entry = bundle["web.html"];
      if (entry?.type !== "asset") this.error("Missing Web entry");
      this.emitFile({ type: "asset", fileName: "index.html", source: entry.source });
      delete bundle["web.html"];
    } },
  }],
  resolve: { alias: { "@": path.resolve(import.meta.dirname, "src") } },
  build: {
    outDir: "dist-web",
    rolldownOptions: {
      input: path.resolve(import.meta.dirname, "web.html"),
      treeshake: { moduleSideEffects: id => id.startsWith(contracts) ? false : undefined },
      output: { codeSplitting: { groups: [
        { name: "react", test: /node_modules[\\/](?:react|react-dom|scheduler)[\\/]/ },
        { name: "motion", test: /node_modules[\\/](?:framer-motion|motion(?:-dom|-utils)?)[\\/]/ },
      ] } },
    },
  },
});
