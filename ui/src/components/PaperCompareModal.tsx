import { Link } from "@tanstack/react-router";
import {
  Check,
  Copy,
  FolderPlus,
  MessageSquarePlus,
  Sparkles,
  Table2,
  X,
} from "lucide-react";
import { useEffect, useState } from "react";
import {
  comparePapers,
  type ComparePapersResponse,
  type LiteratureHit,
} from "../api";
import { m } from "../paraglide/messages.js";
import { MathText } from "./MathText";

export function PaperCompareModal({
  open,
  query,
  papers,
  hasTargetProject,
  selectedModel = null,
  onClose,
  onSaveMarkdownToProject,
  onContinueInChat,
}: {
  open: boolean;
  query: string;
  papers: LiteratureHit[];
  hasTargetProject: boolean;
  selectedModel?: string | null;
  onClose: () => void;
  onSaveMarkdownToProject: (markdown: string) => Promise<void> | void;
  onContinueInChat: (markdown: string) => void;
}) {
  const [data, setData] = useState<ComparePapersResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open || papers.length === 0) return;
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    setData(null);
    comparePapers(query, papers.slice(0, 6), controller.signal, selectedModel ?? undefined)
      .then((res) => {
        setData(res);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (err instanceof DOMException && err.name === "AbortError") return;
        setError(err instanceof Error ? err.message : m.compare_failed());
        setLoading(false);
      });
    return () => controller.abort();
  }, [open, query, papers, selectedModel]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  const handleCopy = async () => {
    if (!data?.markdown) return;
    await navigator.clipboard.writeText(data.markdown).catch(() => undefined);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  const handleSave = async () => {
    if (!data?.markdown || saving) return;
    setSaving(true);
    try {
      await onSaveMarkdownToProject(data.markdown);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-200 flex items-center justify-center bg-modal-backdrop p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <section
        role="dialog"
        aria-modal="true"
        aria-label={m.compare_dialog_aria()}
        className="relative flex max-h-[calc(100vh-3rem)] w-full max-w-5xl flex-col overflow-hidden rounded-2xl border border-border bg-background shadow-modal"
      >
        <header className="flex flex-wrap items-center justify-between gap-3 border-b border-border-variant px-5 py-3.5">
          <div className="flex flex-wrap items-center gap-2">
            <Table2 size={16} className="text-primary" />
            <h3 className="m-0 text-sm font-semibold text-text">
              {m.compare_heading({ count: Math.min(papers.length, 6) })}
            </h3>
            {data?.configured && data.model && (
              <span className="rounded-full border border-border-variant bg-surface px-2.5 py-0.5 text-xs text-subtext">
                {m.compare_generated_by({ model: data.model })}
              </span>
            )}
          </div>
          <button
            type="button"
            aria-label={m.compare_close_aria()}
            onClick={onClose}
            className="rounded-lg p-1 text-muted hover:bg-surface hover:text-text"
          >
            <X size={16} />
          </button>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto p-5">
          {loading && (
            <div className="flex flex-col items-center justify-center gap-3 py-16 text-sm text-subtext">
              <span className="h-6 w-6 animate-spin rounded-full border-2 border-border border-t-primary" />
              <span>{m.compare_loading()}</span>
            </div>
          )}

          {error && (
            <div className="rounded-xl border border-accent-red bg-accent-red-subtle px-4 py-3 text-xs text-accent-red">
              {error}
            </div>
          )}

          {!loading && data && (
            <div className="space-y-4">
              {!data.configured && data.message && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-accent-amber bg-accent-amber-subtle px-4 py-2.5 text-xs text-accent-amber">
                  <span>{data.message}</span>
                  <Link
                    to="/admin/opencode"
                    className="font-medium text-primary no-underline hover:underline"
                  >
                    {m.compare_configure_llm()}
                  </Link>
                </div>
              )}

              <div className="overflow-x-auto rounded-xl border border-border-variant">
                <table className="w-full border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-border-variant bg-surface text-subtext">
                      <th className="px-3 py-2.5 font-semibold">{m.compare_col_paper()}</th>
                      <th className="px-3 py-2.5 font-semibold">{m.compare_col_problem()}</th>
                      <th className="px-3 py-2.5 font-semibold">{m.compare_col_arch()}</th>
                      <th className="px-3 py-2.5 font-semibold">{m.compare_col_bench()}</th>
                      <th className="px-3 py-2.5 font-semibold">{m.compare_col_gains()}</th>
                      <th className="px-3 py-2.5 font-semibold">{m.compare_col_limits()}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border-variant">
                    {data.rows.map((row) => (
                      <tr key={row.paperIndex} className="align-top hover:bg-surface/40">
                        <td className="min-w-44 px-3 py-2.5 font-medium text-text">
                          <span className="mr-1 rounded bg-primary-subtle px-1.5 py-0.5 text-xs text-primary">
                            [{row.paperIndex + 1}]
                          </span>
                          <MathText text={row.title} />
                        </td>
                        <td className="min-w-40 px-3 py-2.5 text-subtext">{row.coreProblem}</td>
                        <td className="min-w-44 px-3 py-2.5 text-subtext">{row.architecture}</td>
                        <td className="min-w-32 px-3 py-2.5 text-subtext">{row.benchmarks}</td>
                        <td className="min-w-36 px-3 py-2.5 text-text">{row.gains}</td>
                        <td className="min-w-36 px-3 py-2.5 text-muted">{row.limitations}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {data.synthesis && (
                <div className="rounded-xl border border-border-variant bg-primary-subtle p-4 text-xs leading-relaxed text-text">
                  <div className="mb-1 inline-flex items-center gap-1.5 font-semibold text-primary">
                    <Sparkles size={13} />
                    {m.compare_synthesis_title()}
                  </div>
                  <p className="m-0 text-subtext">{data.synthesis}</p>
                </div>
              )}
            </div>
          )}
        </div>

        {data && !loading && (
          <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-border-variant bg-surface px-5 py-3 text-xs">
            <button
              type="button"
              onClick={() => void handleCopy()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-border-variant bg-background px-3 py-1.5 text-subtext hover:border-primary hover:text-primary"
            >
              {copied ? <Check size={13} /> : <Copy size={13} />}
              {copied ? m.compare_copied() : m.compare_copy()}
            </button>
            <div className="flex flex-wrap items-center gap-2">
              {hasTargetProject && (
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void handleSave()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-border-variant bg-background px-3 py-1.5 font-medium text-text hover:border-primary disabled:opacity-50"
                >
                  <FolderPlus size={13} />
                  {saving ? m.compare_saving() : m.compare_save_to_project()}
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  onContinueInChat(data.markdown);
                  onClose();
                }}
                className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 font-medium text-background"
              >
                <MessageSquarePlus size={13} />
                {m.compare_continue_chat()}
              </button>
            </div>
          </footer>
        )}
      </section>
    </div>
  );
}
