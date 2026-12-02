import { paraglideVitePlugin } from "@inlang/paraglide-js";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { cpSync, createReadStream, readFileSync, statSync } from "node:fs";
import { basename, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";
import { tanstackRouter } from "@tanstack/router-plugin/vite";

// Backend the dev server proxies to. Defaults to the standard `orx up` port;
// override with ORX_BACKEND when running against a backend on another port.
const backend = process.env.ORX_BACKEND ?? "http://127.0.0.1:4791";
const platformProxy = process.env.ORX_PLATFORM_PROXY === "1";
const backendOrigin = new URL(backend).origin;

function platformRuntimeRewrite(): Plugin {
  return {
    name: "platform-runtime-rewrite",
    configureServer(server) {
      if (!platformProxy) return;
      server.middlewares.use("/_orx/runtime", async (req, res, next) => {
        if (req.method !== "GET") return next();
        try {
          const upstream = await fetch(`${backendOrigin}/_orx/runtime`, {
            headers: {
              ...(req.headers.cookie ? { cookie: req.headers.cookie } : {}),
              host: new URL(backendOrigin).host,
            },
          });
          const body = await upstream.text();
          res.statusCode = upstream.status;
          res.setHeader("Content-Type", upstream.headers.get("content-type") ?? "application/json");
          try {
            const parsed = JSON.parse(body) as { accountUrl?: string };
            if (parsed.accountUrl === backendOrigin && req.headers.host) {
              parsed.accountUrl = `http://${req.headers.host}`;
            }
            res.end(JSON.stringify(parsed));
          } catch {
            res.end(body);
          }
        } catch (err) {
          next(err);
        }
      });
    },
  };
}

function proxyOptions(ws = false) {
  if (!platformProxy) {
    return ws ? { target: backend, ws: true } : { target: backend };
  }
  return {
    target: backend,
    ws,
    changeOrigin: true,
    configure(proxy: import("vite").HttpProxy.Server) {
      const rewriteOrigin = (proxyReq: { getHeader(name: string): unknown; setHeader(name: string, val: string): void }) => {
        if (proxyReq.getHeader("origin")) {
          proxyReq.setHeader("origin", backendOrigin);
        }
      };
      proxy.on("proxyReq", rewriteOrigin);
      proxy.on("proxyReqWs", rewriteOrigin);
    },
  };
}

const outDir = fileURLToPath(new URL("./dist/", import.meta.url));
const pdfjsDir = fileURLToPath(new URL("./node_modules/pdfjs-dist/", import.meta.url));
const pdfjsVersion: string = JSON.parse(readFileSync(join(pdfjsDir, "package.json"), "utf8")).version;
const PDFJS_DIRS = ["cmaps", "iccs", "standard_fonts", "wasm"];

// Every webview we ship in runs wasm, and PdfPreview never enables PDF scripting.
function wantedPdfjsFile(path: string): boolean {
  return !/^quickjs-eval\.|_nowasm_fallback\.js$/.test(basename(path));
}

/** PDF.js's character maps, fonts, and decoders, at /pdfjs/<version>/ for PdfPreview.tsx. */
function pdfjsAssets(): Plugin {
  return {
    name: "pdfjs-assets",
    configureServer(server) {
      server.middlewares.use(`/pdfjs/${pdfjsVersion}`, (req, res, next) => {
        const file = normalize(join(pdfjsDir, decodeURIComponent((req.url ?? "").split("?")[0])));
        const inside = PDFJS_DIRS.some((dir) => file.startsWith(join(pdfjsDir, dir) + sep));
        if (!inside || !wantedPdfjsFile(file) || !statSync(file, { throwIfNoEntry: false })?.isFile()) {
          next();
          return;
        }
        createReadStream(file).pipe(res);
      });
    },
    writeBundle() {
      for (const name of PDFJS_DIRS) {
        cpSync(join(pdfjsDir, name), join(outDir, "pdfjs", pdfjsVersion, name), {
          recursive: true,
          filter: wantedPdfjsFile,
        });
      }
    },
  };
}

export default defineConfig({
  base: "./",
  plugins: [
    platformRuntimeRewrite(),
    pdfjsAssets(),
    tanstackRouter({ target: "react", autoCodeSplitting: true }),
    paraglideVitePlugin({
      project: "./project.inlang",
      outdir: "./src/paraglide",
      outputStructure: "message-modules",
      emitTsDeclarations: true,
      localStorageKey: "orx:locale",
      strategy: ["localStorage", "preferredLanguage", "baseLocale"],
    }),
    react(),
    tailwindcss(),
  ],
  build: { outDir },
  // PDF.js's worker is an ES module.
  worker: { format: "es" },
  server: {
    proxy: {
      "/api": proxyOptions(true),
      "/_orx": proxyOptions(true),
      "/opencode": proxyOptions(),
      ...(platformProxy ? {
        "/_account": proxyOptions(true),
        "/platform.js": proxyOptions(),
        "/platform.css": proxyOptions(),
        "/brand.svg": proxyOptions(),
        "/workspace-enter.html": proxyOptions(),
        "/workspace-enter.js": proxyOptions(),
      } : {}),
    },
  },
});
