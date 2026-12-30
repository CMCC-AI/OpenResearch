import { useEffect, useState } from "react";
import { Link } from "@tanstack/react-router";
import {
  ArrowUpRight,
  BookOpen,
  Code2,
  FileText,
  MessageSquare,
  Send,
  Sparkles,
  X,
} from "lucide-react";
import { m } from "../../paraglide/messages.js";
import { buildDeepReadHookPrompt } from "./trackingApi";
import type { TrackingDeliveryItem } from "./trackingTypes";

interface DeepReadDrawerProps {
  item: TrackingDeliveryItem | null;
  deepLitWebUrl: string | null;
  deepLitSsoLogin: boolean;
  onClose: () => void;
  onLaunchSession: (prompt: string) => void;
}

export function DeepReadDrawer({
  item,
  deepLitWebUrl,
  deepLitSsoLogin: _deepLitSsoLogin,
  onClose,
  onLaunchSession,
}: DeepReadDrawerProps) {
  const [customQuestion, setCustomQuestion] = useState("");

  useEffect(() => {
    if (!item) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [item, onClose]);

  if (!item) return null;

  const deepXivPaperId =
    deepLitWebUrl && item.arxivBaseId
      ? item.arxivBaseId.replace(/v\d+$/i, "").trim()
      : null;

  const launch = (question?: string) => {
    const prompt = buildDeepReadHookPrompt(item, question);
    onLaunchSession(prompt);
    setCustomQuestion("");
    onClose();
  };

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="deep-read-drawer-title"
      onClick={onClose}
    >
      <div
        className="flex h-full w-full max-w-lg flex-col border-s border-border bg-background shadow-modal"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="flex shrink-0 items-start justify-between gap-3 border-b border-border-variant px-6 py-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted">
              <span className="inline-flex items-center gap-1 rounded-md bg-primary-subtle px-2 py-0.5 font-medium text-primary">
                <BookOpen size={12} aria-hidden="true" />
                {m.tracking_deepread_drawer_badge()}
              </span>
              <span className="font-mono tabular-nums">
                arXiv:{item.arxivBaseId}
              </span>
              <span className="tabular-nums text-subtext">
                {m.tracking_deepread_drawer_score({
                  score: item.l3QualityScore.toFixed(1),
                })}
              </span>
            </div>
            <h2
              id="deep-read-drawer-title"
              className="mt-2 mb-0 text-base font-semibold leading-snug text-text"
            >
              {item.paper.title}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={m.tracking_deepread_drawer_close_aria()}
            className="flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-lg text-muted transition-colors hover:bg-surface hover:text-text"
          >
            <X size={16} />
          </button>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5 space-y-5">
          <section className="rounded-xl border border-border-variant bg-surface p-4">
            <div className="text-xs font-medium text-subtext">
              {m.tracking_deepread_drawer_rationale()}
            </div>
            <p className="mt-1.5 mb-0 text-sm leading-relaxed text-text">
              {item.personalizedRationale}
            </p>
            {item.tldr && (
              <>
                <div className="mt-3 text-xs font-medium text-subtext">
                  {m.tracking_core_contribution()}
                </div>
                <p className="mt-1 mb-0 text-sm leading-relaxed text-subtext">
                  {item.tldr}
                </p>
              </>
            )}
          </section>

          <section>
            <div className="flex items-center gap-1.5 text-sm font-semibold text-text">
              <Sparkles size={14} className="text-primary" aria-hidden="true" />
              <span>{m.tracking_deepread_drawer_hooks_title()}</span>
            </div>
            <p className="mt-1 mb-3 text-xs text-subtext">
              {m.tracking_deepread_drawer_hooks_hint()}
            </p>
            <div className="space-y-2.5">
              {(item.deepReadHooks.length > 0
                ? item.deepReadHooks
                : [
                    m.tracking_default_hook_1(),
                    m.tracking_default_hook_2(),
                  ]
              ).map((hook, idx) => (
                <button
                  key={idx}
                  type="button"
                  onClick={() => launch(hook)}
                  className="group flex w-full cursor-pointer items-start gap-3 rounded-xl border border-border bg-background px-4 py-3 text-start transition-colors hover:border-primary hover:bg-primary-subtle/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                >
                  <span className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-md bg-surface text-xs font-medium tabular-nums text-subtext group-hover:bg-primary group-hover:text-white">
                    {idx + 1}
                  </span>
                  <span className="min-w-0 flex-1 text-sm leading-relaxed text-text">
                    {hook}
                  </span>
                  <MessageSquare
                    size={15}
                    className="mt-1 shrink-0 text-muted transition-colors group-hover:text-primary"
                    aria-hidden="true"
                  />
                </button>
              ))}
            </div>
          </section>

          <section>
            <label
              htmlFor="custom-deep-read-q"
              className="block text-sm font-semibold text-text"
            >
              {m.tracking_deepread_drawer_custom_label()}
            </label>
            <div className="mt-2 flex flex-col gap-2">
              <textarea
                id="custom-deep-read-q"
                rows={3}
                value={customQuestion}
                onChange={(e) => setCustomQuestion(e.target.value)}
                placeholder={m.tracking_deepread_drawer_custom_placeholder()}
                className="w-full resize-none rounded-xl border border-border bg-background px-3.5 py-2.5 text-sm text-text placeholder:text-muted focus-visible:border-primary focus-visible:outline-none"
              />
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => launch(customQuestion)}
                  className="inline-flex flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-xl bg-primary px-4 py-2.5 text-sm font-medium text-white transition-colors hover:bg-primary-hover"
                >
                  <Send size={14} aria-hidden="true" />
                  <span>
                    {customQuestion.trim()
                      ? m.tracking_deepread_drawer_submit_question()
                      : m.tracking_deepread_drawer_submit_full()}
                  </span>
                </button>
              </div>
            </div>
          </section>

          <section className="flex flex-wrap items-center gap-2 border-t border-border-variant pt-4">
            <a
              href={item.paper.pdfUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-background px-3 py-1.5 text-xs font-medium text-text no-underline transition-colors hover:bg-surface"
            >
              <FileText size={13} aria-hidden="true" />
              <span>{m.tracking_open_arxiv_pdf()}</span>
            </a>
            {item.paper.codeUrls[0] && (
              <a
                href={item.paper.codeUrls[0]}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-background px-3 py-1.5 text-xs font-medium text-text no-underline transition-colors hover:bg-surface"
              >
                <Code2 size={13} aria-hidden="true" />
                <span>{m.tracking_open_source_code()}</span>
                <ArrowUpRight size={12} className="text-muted" aria-hidden="true" />
              </a>
            )}
            {deepXivPaperId && (
              <Link
                to="/literature/$paperId"
                params={{ paperId: deepXivPaperId }}
                className="ms-auto inline-flex items-center gap-1.5 rounded-lg border border-primary/30 bg-primary-subtle px-3 py-1.5 text-xs font-medium text-primary no-underline transition-colors hover:bg-highlight"
              >
                <span>{m.tracking_paper_deep_read()}</span>
                <ArrowUpRight size={13} aria-hidden="true" />
              </Link>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
