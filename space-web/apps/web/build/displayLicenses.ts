import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import license from "rollup-plugin-license";
import type { Plugin } from "vite";

function packageDirectory(id: string) {
  return id.replaceAll("\\", "/").match(/^(.*\/node_modules\/(?:@[^/]+\/)?[^/]+)(?:\/|$)/)?.[1];
}

export function displayLicenses(
  root: string,
  options: { entryHtml?: string; legacyEntry?: boolean } = {},
): Plugin[] {
  const { entryHtml = "display.html", legacyEntry = true } = options;
  const require = createRequire(join(root, "package.json"));
  const legacy = createRequire(require.resolve("@vitejs/plugin-legacy"));
  const vite = createRequire(require.resolve("vite"));
  const babel = createRequire(legacy.resolve("@babel/core"));
  const notices = new Map<string, string>();
  const chunks = new Map<string, string[]>();
  const packageIds = new Map<string, string>();

  const collect = license({
    cwd: root,
    thirdParty: {
      multipleVersions: true,
      output(dependencies) {
        for (const dep of dependencies) {
          if (!dep.licenseText?.trim()) throw new Error(`Missing LICENSE for ${dep.name}@${dep.version}`);
          notices.set(`${dep.name}@${dep.version}`, [dep.licenseText, dep.noticeText].filter(Boolean).join("\n\n").trim());
        }
      },
    },
  });

  function identify(directory: string) {
    const cached = packageIds.get(directory);
    if (cached) return cached;
    const { name, version } = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
    const id = `${name}@${version}`;
    if (!notices.has(id)) {
      // Prebuilt polyfills and generated runtime helpers bypass renderChunk in rollup-plugin-license.
      const files = readdirSync(directory).filter(name => /^(?:(?:third-party-)?licen[cs]e|notice)(?:\..*)?$/i.test(name)).sort();
      if (!files.some(name => /^licen[cs]e\b/i.test(name))) throw new Error(`Missing LICENSE for ${id}`);
      notices.set(id, files.map(file => readFileSync(join(directory, file), "utf8").trim()).join("\n\n"));
    }
    packageIds.set(directory, id);
    return id;
  }

  const inventory: Plugin = {
    name: "vivic-display-licenses",
    apply: "build",
    generateBundle: {
      order: "post",
      handler(_options, bundle) {
        for (const chunk of Object.values(bundle)) {
          if (chunk.type !== "chunk") continue;
          const packages = new Set<string>();
          const add = (id: string) => {
            const dir = packageDirectory(id);
            if (dir) packages.add(identify(dir));
          };
          const modules = Object.entries(chunk.modules);
          if (!modules.length && chunk.name !== "polyfills") {
            throw new Error(`Cannot identify the inputs of prebuilt chunk ${chunk.fileName}`);
          }
          for (const [id, mod] of modules) {
            if (!mod.renderedLength) continue;
            if (id === "\0rolldown/runtime.js") add(vite.resolve("rolldown"));
            else if (id.startsWith("\0vite/")) add(require.resolve("vite"));
            else if (id.startsWith("\0")) throw new Error(`Unknown virtual module in ${chunk.fileName}: ${id}`);
            else add(id);
          }
          if (legacyEntry && chunk.isEntry) add(legacy.resolve("@vitejs/plugin-legacy"));
          if (chunk.name === "polyfills") {
            if (!chunk.map?.sources.length) throw new Error(`Missing polyfill source map for ${chunk.fileName}`);
            // plugin-legacy builds in its own package, using Vite's default inner outDir ("dist").
            const innerOutput = resolve(dirname(legacy.resolve("@vitejs/plugin-legacy")), "dist", dirname(chunk.fileName));
            for (const source of chunk.map.sources) add(resolve(innerOutput, source));
          } else if (chunk.fileName.includes("-legacy-")) {
            add(babel.resolve("@babel/helpers"));
          }
          chunks.set(chunk.fileName, [...packages].sort());
        }
        for (const item of Object.values(bundle)) {
          if (item.type === "asset" && item.fileName.endsWith(".js") && !chunks.has(item.fileName)) {
            chunks.set(item.fileName, []);
          }
        }
        // The maps are build inputs to the inventory. Only the notices ship with the display.
        for (const name of Object.keys(bundle)) if (name.endsWith(".map")) delete bundle[name];
        // Only the modern output contains the entry HTML, after the legacy pass has finished.
        if (!bundle[entryHtml]) return;
        const assets = readFileSync(join(root, "public/LICENSES.txt"), "utf8").trimEnd();
        const index = [...chunks.keys()].sort().map(file => `${file}\t${chunks.get(file)!.join(", ")}`);
        const texts = [...notices.keys()].sort().map(id => `Package: ${id}\n\n${notices.get(id)}`);
        this.emitFile({ type: "asset", fileName: "LICENSES.txt", source:
          [assets, "Bundled JavaScript\n\n" + index.join("\n"), ...texts].join("\n\n") + "\n" });
      },
    },
  };
  // This Rollup plugin uses renderChunk and generateBundle, both supported by Rolldown.
  return [{ ...(collect as Plugin), apply: "build" }, inventory];
}
