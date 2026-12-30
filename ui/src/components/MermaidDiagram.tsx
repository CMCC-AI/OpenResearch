import { Check, Code2, Copy, Eye } from "lucide-react";
import { m } from "../paraglide/messages.js";
import { useEffect, useId, useState } from "react";
import { buildMermaidInitConfig } from "./mermaidHelpers";

function readIsDarkTheme(): boolean {
  if (typeof document === "undefined") return false;
  return document.documentElement.getAttribute("data-theme") === "dark";
}

let mermaidModulePromise: Promise<typeof import("mermaid")> | null = null;
let lastInitializedTheme: "dark" | "default" | null = null;

function loadMermaid() {
  if (!mermaidModulePromise) {
    mermaidModulePromise = import("mermaid");
  }
  return mermaidModulePromise;
}

/**
 * Lazy-loaded Mermaid diagram renderer for Markdown fenced code blocks.
 * - Dynamic `import("mermaid")` keeps 0 bytes in `index-*.js` and `App-*.js`.
 * - Defers syntax parsing while `streaming === true` to avoid partial-frame flashes.
 * - Uses `securityLevel: "strict"` and falls back gracefully to raw source on error.
 */
export function MermaidDiagram({
  code,
  streaming = false,
}: {
  code: string;
  streaming?: boolean;
}) {
  const reactId = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const [isDark, setIsDark] = useState(readIsDarkTheme);
  const [showSource, setShowSource] = useState(false);
  const [copied, setCopied] = useState(false);
  const [svg, setSvg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (typeof document === "undefined" || typeof MutationObserver === "undefined") return;
    const observer = new MutationObserver(() => {
      setIsDark(readIsDarkTheme());
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "class"],
    });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const trimmed = code.trim();
    if (streaming || showSource || !trimmed) {
      return;
    }
    let cancelled = false;
    setError(null);
    const config = buildMermaidInitConfig(isDark);
    const renderId = `msci-mermaid-${reactId}-${isDark ? "d" : "l"}`;

    void loadMermaid()
      .then(async (mod) => {
        if (cancelled) return;
        const mermaid = mod.default;
        if (lastInitializedTheme !== config.theme) {
          mermaid.initialize(config);
          lastInitializedTheme = config.theme;
        }
        const rendered = await mermaid.render(renderId, trimmed);
        if (!cancelled) {
          setSvg(rendered.svg);
          setError(null);
        }
      })
      .catch((cause) => {
        if (!cancelled) {
          setSvg(null);
          setError(cause instanceof Error ? cause.message : m.mermaid_syntax_error());
        }
      });

    return () => {
      cancelled = true;
    };
  }, [code, isDark, reactId, showSource, streaming]);

  const copySource = () => {
    if (typeof navigator === "undefined" || !navigator.clipboard) return;
    void navigator.clipboard.writeText(code).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    }).catch(() => {});
  };

  return (
    <div className="my-2.5 overflow-hidden rounded-md border border-border-muted bg-surface">
      <div className="flex items-center justify-between gap-2 border-b border-b-border-variant bg-panel px-2.5 py-1 text-xs text-subtext">
        <span className="font-mono font-medium">Mermaid</span>
        <div className="flex items-center gap-1">
          {!streaming && (
            <button
              type="button"
              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs text-subtext hover:bg-surface hover:text-text focus-visible:outline-2 focus-visible:outline-primary"
              onClick={() => setShowSource((prev) => !prev)}
            >
              {showSource ? <Eye size={12} aria-hidden="true" /> : <Code2 size={12} aria-hidden="true" />}
              <span>{showSource ? m.mermaid_view_diagram() : m.mermaid_view_source()}</span>
            </button>
          )}
          <button
            type="button"
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs text-subtext hover:bg-surface hover:text-text focus-visible:outline-2 focus-visible:outline-primary"
            onClick={copySource}
          >
            {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
            <span>{copied ? m.mermaid_copied() : m.mermaid_copy()}</span>
          </button>
        </div>
      </div>

      {streaming ? (
        <div className="p-3">
          <div className="mb-1.5 text-xs text-muted">{m.mermaid_generating()}</div>
          <pre className="m-0 overflow-x-auto border-0 bg-transparent p-0 font-mono text-xs text-subtext">
            <code>{code}</code>
          </pre>
        </div>
      ) : showSource ? (
        <pre className="m-0 overflow-x-auto border-0 bg-transparent p-3 font-mono text-sm text-text">
          <code>{code}</code>
        </pre>
      ) : error ? (
        <div className="p-3">
          <div role="alert" className="mb-2 inline-flex rounded border border-accent-red/40 bg-accent-red/10 px-2 py-0.5 text-xs text-accent-red">
            {m.mermaid_render_failed({ error })}
          </div>
          <pre className="m-0 overflow-x-auto border-0 bg-transparent p-0 font-mono text-sm text-text">
            <code>{code}</code>
          </pre>
        </div>
      ) : svg ? (
        <div
          className="flex justify-center overflow-x-auto p-3 [&_svg]:max-w-full [&_svg]:h-auto"
          // Mermaid runs with `securityLevel: "strict"` so output SVG is sanitized.
          dangerouslySetInnerHTML={{ __html: svg }}
        />
      ) : (
        <div className="p-3 text-xs text-muted">{m.mermaid_rendering()}</div>
      )}
    </div>
  );
}
