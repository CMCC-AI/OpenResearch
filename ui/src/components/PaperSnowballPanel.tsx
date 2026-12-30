import { BookOpen, Calendar, ExternalLink, Quote } from "lucide-react";
import { useEffect, useState } from "react";
import { fetchPaperSnowball, type LiteratureHit, type SnowballResponse } from "../api";
import { m } from "../paraglide/messages.js";
import { paperUrl } from "./LitSourceLogo";
import { MathText } from "./MathText";

type SnowballTab = "citations" | "references" | "related";

export function PaperSnowballPanel({ paper }: { paper: LiteratureHit }) {
  const [data, setData] = useState<SnowballResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<SnowballTab>("citations");

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    fetchPaperSnowball(
      {
        id: paper.openalexId ?? paper.id,
        doi: paper.doi,
        arxivId: paper.arxivId,
        title: paper.title,
        limit: 8,
      },
      controller.signal,
    )
      .then((res) => {
        setData(res);
        setLoading(false);
        if (res.citations.length === 0 && res.references.length > 0) {
          setTab("references");
        } else if (res.citations.length === 0 && res.references.length === 0 && res.related.length > 0) {
          setTab("related");
        }
      })
      .catch((err: unknown) => {
        if (err instanceof DOMException && err.name === "AbortError") return;
        setLoading(false);
        setError(err instanceof Error ? err.message : m.snowball_load_failed());
      });
    return () => controller.abort();
  }, [paper.id, paper.openalexId, paper.doi, paper.arxivId, paper.title]);

  if (loading) {
    return (
      <div className="mt-3 rounded-lg border border-border-variant bg-surface px-3.5 py-3 text-xs text-subtext">
        <span className="mr-2 inline-block h-3 w-3 animate-spin rounded-full border-2 border-border border-t-primary align-middle" />
        {m.snowball_loading()}
      </div>
    );
  }

  if (error) {
    return (
      <div className="mt-3 rounded-lg border border-accent-red bg-accent-red-subtle px-3.5 py-2.5 text-xs text-accent-red">
        {error}
      </div>
    );
  }

  if (!data) return null;

  const tabs: { id: SnowballTab; label: string; items: LiteratureHit[] }[] = [
    { id: "citations", label: m.snowball_tab_citations(), items: data.citations },
    { id: "references", label: m.snowball_tab_references(), items: data.references },
    { id: "related", label: m.snowball_tab_related(), items: data.related },
  ];
  const activeItems = tabs.find((t) => t.id === tab)?.items ?? [];

  return (
    <div className="mt-3 rounded-lg border border-border-variant bg-surface p-3.5">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2 border-b border-border-variant pb-2">
        <div className="flex flex-wrap gap-1.5">
          {tabs.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => setTab(item.id)}
              className={`rounded-md border px-2.5 py-1 text-xs ${
                tab === item.id
                  ? "border-primary bg-primary-subtle font-medium text-primary"
                  : "border-border-variant bg-background text-subtext"
              }`}
            >
              {item.label} ({item.items.length})
            </button>
          ))}
        </div>
        {data.workId && (
          <a
            href={`https://openalex.org/${data.workId}`}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 text-xs text-muted no-underline hover:text-primary"
          >
            OpenAlex {data.workId}
            <ExternalLink size={11} />
          </a>
        )}
      </div>

      {activeItems.length === 0 ? (
        <p className="m-0 py-3 text-center text-xs text-muted">
          {m.snowball_empty()}
        </p>
      ) : (
        <div className="grid gap-2">
          {activeItems.map((item) => (
            <div
              key={`${item.source}-${item.id}`}
              className="flex flex-wrap items-start justify-between gap-2 rounded-lg border border-border-variant bg-background px-3 py-2 text-xs"
            >
              <div className="min-w-0 flex-1">
                <a
                  href={paperUrl(item.source, item.id)}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="font-medium text-text no-underline hover:text-primary hover:underline"
                >
                  <MathText text={item.title} disableLinks />
                </a>
                <div className="mt-1 flex flex-wrap items-center gap-3 text-muted">
                  {item.publicationDate && (
                    <span className="inline-flex items-center gap-1">
                      <Calendar size={11} />
                      {item.publicationDate}
                    </span>
                  )}
                  {item.citations !== undefined && (
                    <span className="inline-flex items-center gap-1">
                      <Quote size={11} />
                      {m.snowball_citations_count({ count: item.citations })}
                    </span>
                  )}
                  {item.venue && <span>{item.venue}</span>}
                </div>
              </div>
              {item.oaUrl && (
                <a
                  href={item.oaUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex shrink-0 items-center gap-1 text-primary no-underline hover:underline"
                >
                  <BookOpen size={11} />
                  {m.snowball_full_text()}
                </a>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
