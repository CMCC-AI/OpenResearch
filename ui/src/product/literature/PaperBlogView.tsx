import {
  Check,
  ChevronRight,
  Clipboard,
  FileQuestion,
  FlaskConical,
  Gauge,
  Languages,
  Lightbulb,
  ListTree,
  Sparkles,
  Target,
  TrendingUp,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ComponentType } from "react";
import { m } from "../../paraglide/messages.js";
import { useLocale } from "../../locale";
import type { LiteraturePaper } from "./types";

interface PaperBlogViewProps {
  paper: LiteraturePaper;
  onTextSelection?: (selection: { text: string; sectionTitle: string }) => void;
  onSectionVisible?: (sectionId: string | null) => void;
}

type SummaryTab = "summary" | "problem" | "method" | "results" | "takeaways" | "abstract";

const SUMMARY_TABS: Array<{
  id: SummaryTab;
  label: string;
  icon: ComponentType<{ size?: number }>;
}> = [
  { id: "summary", get label() { return m.blog_tab_summary(); }, icon: Sparkles },
  { id: "problem", get label() { return m.blog_tab_problem(); }, icon: FileQuestion },
  { id: "method", get label() { return m.blog_tab_method(); }, icon: FlaskConical },
  { id: "results", get label() { return m.blog_tab_results(); }, icon: TrendingUp },
  { id: "takeaways", get label() { return m.blog_tab_takeaways(); }, icon: Lightbulb },
  { id: "abstract", get label() { return m.blog_tab_abstract(); }, icon: Clipboard },
];

export default function PaperBlogView({
  paper,
  onTextSelection,
  onSectionVisible,
}: PaperBlogViewProps) {
  const locale = useLocale();
  const [activeTab, setActiveTab] = useState<SummaryTab>("summary");
  const [copied, setCopied] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const onSectionVisibleRef = useRef(onSectionVisible);
  onSectionVisibleRef.current = onSectionVisible;
  const lastSectionRef = useRef<string | null>(null);
  const blog = paper.blog;

  useEffect(() => {
    const root = rootRef.current;
    if (!root || !blog?.sections.length) return;
    const els = Array.from(root.querySelectorAll<HTMLElement>("[data-blog-section-id]"));
    if (els.length === 0) return;

    const ratios = new Map<string, number>();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const sid = entry.target.getAttribute("data-blog-section-id");
          if (!sid) continue;
          ratios.set(sid, entry.isIntersecting ? entry.intersectionRatio : 0);
        }
        let bestId: string | null = null;
        let bestRatio = 0;
        for (const [id, r] of ratios) {
          if (r > bestRatio) {
            bestId = id;
            bestRatio = r;
          }
        }
        if (bestRatio === 0) bestId = null;
        if (bestId !== lastSectionRef.current) {
          lastSectionRef.current = bestId;
          onSectionVisibleRef.current?.(bestId);
        }
      },
      { root: root.parentElement, rootMargin: "-12% 0px -55% 0px", threshold: [0.05, 0.25, 0.5] },
    );
    els.forEach((el) => observer.observe(el));
    return () => observer.disconnect();
  }, [blog?.sections, paper.id]);

  const formattedDate = paper.date
    ? new Date(paper.date).toLocaleDateString(locale, {
        year: "numeric",
        month: "long",
        day: "numeric",
      })
    : "";

  const summaryContent = useMemo<Record<SummaryTab, string>>(
    () => ({
      summary: blog?.summary || "",
      problem: blog?.problem || "",
      method: blog?.method || "",
      results: blog?.results || "",
      takeaways: blog?.takeaways || "",
      abstract: paper.abstract,
    }),
    [blog, paper.abstract],
  );

  const markdown = useMemo(() => {
    if (!blog) return "";
    const authors = paper.authors.map((a) => a.name).join(", ");
    const body = blog.sections
      .map((sec) => {
        const bullets = sec.bullets?.map((b) => `- ${b}`).join("\n") || "";
        return `## ${sec.title}\n\n${sec.paragraphs.join("\n\n")}${bullets ? `\n\n${bullets}` : ""}`;
      })
      .join("\n\n");
    return `# ${paper.title}\n\n${authors} · ${formattedDate}\n\n> ${blog.dek}\n\n## ${m.blog_tab_summary()}\n\n${blog.summary}\n\n${body}`;
  }, [blog, formattedDate, paper.authors, paper.title]);

  if (!blog) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-12 text-center text-subtext">
        <Sparkles size={28} className="text-muted" />
        <h2 className="m-0 text-base font-semibold text-text">{m.blog_empty_title()}</h2>
        <p className="m-0 max-w-md text-xs text-subtext">
          {m.blog_empty_desc()}
        </p>
      </div>
    );
  }

  const copyMarkdown = async () => {
    try {
      await navigator.clipboard.writeText(markdown);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      setCopied(false);
    }
  };

  const captureSelection = () => {
    if (!onTextSelection) return;
    const sel = window.getSelection();
    const root = rootRef.current;
    if (!sel || sel.isCollapsed || !sel.anchorNode || !sel.focusNode || !root) return;
    if (!root.contains(sel.anchorNode) || !root.contains(sel.focusNode)) return;
    const text = sel.toString().replace(/\s+/g, " ").trim();
    if (text.length < 2) return;
    const node = sel.getRangeAt(0).commonAncestorContainer;
    const el = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
    const sec = el?.closest<HTMLElement>("[data-blog-section-title]");
    onTextSelection({
      text: text.length > 1600 ? `${text.slice(0, 1600)}…` : text,
      sectionTitle: sec?.dataset.blogSectionTitle || m.blog_section_default(),
    });
  };

  return (
    <div
      ref={rootRef}
      onMouseUp={captureSelection}
      className="mx-auto w-full max-w-5xl px-6 py-8 max-sm:px-4"
    >
      {/* Hero */}
      <header className="mb-6 border-b border-border-variant pb-6" data-blog-section-title={m.blog_header_meta()}>
        <div className="mb-3 flex flex-wrap items-center gap-2 text-xs text-subtext">
          <span className="rounded-md bg-surface px-2 py-0.5 font-medium text-text">
            {paper.categories.join(" · ")}
          </span>
          {formattedDate && <span>{formattedDate}</span>}
          <span className="inline-flex items-center gap-1 rounded-md bg-primary-subtle px-2 py-0.5 font-medium text-primary">
            <Languages size={13} />
            {locale === "en" ? (paper.blogLanguage === "zh-CN" ? m.blog_badge_zh_fallback() : m.blog_badge_en()) : m.blog_badge_zh()}
          </span>
        </div>

        <h1 className="m-0 text-2xl font-bold leading-snug text-text">{paper.title}</h1>
        <p className="mt-2.5 mb-0 text-base leading-relaxed text-subtext">{blog.dek}</p>

        <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
          <p className="m-0 text-xs text-subtext">
            {paper.authors.map((a) => a.name).join("、")}
          </p>
          <button
            type="button"
            onClick={() => void copyMarkdown()}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-border bg-background px-3 py-1.5 text-xs font-medium text-text transition-colors hover:bg-surface"
          >
            {copied ? <Check size={14} className="text-accent-green" /> : <Clipboard size={14} />}
            {copied ? m.blog_copied_md() : m.blog_copy_md()}
          </button>
        </div>
      </header>

      {/* Structured summary tabs */}
      <section
        aria-label={m.blog_summary_aria()}
        className="mb-6 overflow-hidden rounded-2xl border border-border-variant bg-background shadow-xs"
      >
        <div role="tablist" className="flex flex-wrap gap-1 border-b border-border-variant bg-surface/70 p-1.5">
          {SUMMARY_TABS.map((tab) => {
            const Icon = tab.icon;
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setActiveTab(tab.id)}
                className={`inline-flex cursor-pointer items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
                  active
                    ? "bg-background text-primary shadow-xs"
                    : "text-subtext hover:text-text"
                }`}
              >
                <Icon size={14} />
                {tab.label}
              </button>
            );
          })}
        </div>
        <div role="tabpanel" className="flex gap-3 p-5 text-sm leading-relaxed text-text">
          <Sparkles size={17} className="mt-0.5 shrink-0 text-primary" />
          <p className="m-0 whitespace-pre-line">{summaryContent[activeTab]}</p>
        </div>
      </section>

      {/* Key metrics */}
      {blog.metrics.length > 0 && (
        <section aria-label={m.blog_metrics_aria()} className="mb-6 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {blog.metrics.map((metric) => (
            <div
              key={`${metric.label}-${metric.value}`}
              className="flex flex-col gap-1 rounded-xl border border-border-variant bg-background p-4 shadow-xs"
            >
              <strong className="text-lg font-bold tabular-nums text-primary">{metric.value}</strong>
              <span className="text-xs font-semibold text-text">{metric.label}</span>
              <span className="text-xs leading-snug text-subtext">{metric.detail}</span>
            </div>
          ))}
        </section>
      )}

      {/* Main article + sticky TOC */}
      <div className="flex items-start gap-8">
        <article className="min-w-0 flex-1 space-y-8">
          {blog.pipeline.length > 0 && (
            <section className="rounded-2xl border border-border-variant bg-surface/50 p-5">
              <div className="mb-2 inline-flex items-center gap-1.5 text-xs font-semibold text-primary">
                <ListTree size={14} />
                {m.blog_pipeline_title()}
              </div>
              <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {blog.pipeline.map((step, index) => (
                  <div
                    key={`${step.title}-${index}`}
                    className="relative flex flex-col gap-1 rounded-xl border border-border-variant bg-background p-3.5"
                  >
                    <div className="flex items-center justify-between">
                      <span className="font-mono text-xs font-semibold text-primary">
                        {String(index + 1).padStart(2, "0")}
                      </span>
                      {index < blog.pipeline.length - 1 && (
                        <ChevronRight size={14} className="text-muted" />
                      )}
                    </div>
                    <strong className="text-sm font-semibold text-text">{step.title}</strong>
                    <span className="text-xs leading-relaxed text-subtext">{step.detail}</span>
                  </div>
                ))}
              </div>
            </section>
          )}

          {blog.sections.map((section) => (
            <section
              key={section.id}
              id={`blog-${paper.id}-${section.id}`}
              data-blog-section-id={section.id}
              data-blog-section-title={section.title}
              className="space-y-3 scroll-mt-6"
            >
              <div className="text-xs font-semibold tracking-wide text-primary uppercase">
                {section.eyebrow}
              </div>
              <h2 className="m-0 text-lg font-bold text-text">{section.title}</h2>
              {section.paragraphs.map((p, i) => (
                <p key={`${section.id}-${i}`} className="m-0 text-sm leading-7 text-text">
                  {p}
                </p>
              ))}
              {section.bullets && section.bullets.length > 0 && (
                <div className="rounded-xl border border-border-variant bg-surface/60 p-4">
                  <div className="mb-2 flex items-center gap-1.5 text-xs font-semibold text-text">
                    <Target size={15} className="text-primary" />
                    {m.blog_takeaways_title()}
                  </div>
                  <ul className="m-0 list-disc space-y-1.5 ps-5 text-sm leading-relaxed text-subtext">
                    {section.bullets.map((b, i) => (
                      <li key={`${section.id}-b-${i}`}>{b}</li>
                    ))}
                  </ul>
                </div>
              )}
            </section>
          ))}

          <section
            data-blog-section-title={m.blog_conclusion_title()}
            className="flex gap-3.5 rounded-2xl border border-accent-blue-border bg-accent-blue-subtle p-5"
          >
            <Gauge size={22} className="mt-0.5 shrink-0 text-primary" />
            <div>
              <div className="text-xs font-semibold text-primary">{m.blog_conclusion_title()}</div>
              <p className="mt-1 mb-0 text-sm leading-relaxed text-text">{blog.takeaways}</p>
            </div>
          </section>
        </article>

        {blog.sections.length > 0 && (
          <aside className="sticky top-6 hidden w-52 shrink-0 rounded-xl border border-border-variant bg-background p-3.5 lg:block">
            <div className="mb-2.5 flex items-center gap-1.5 text-xs font-semibold text-subtext">
              <ListTree size={14} />
              {m.blog_toc_title()}
            </div>
            <div className="flex flex-col gap-1">
              {blog.sections.map((section, idx) => (
                <button
                  key={section.id}
                  type="button"
                  onClick={() =>
                    document
                      .getElementById(`blog-${paper.id}-${section.id}`)
                      ?.scrollIntoView({ behavior: "smooth", block: "start" })
                  }
                  className="flex cursor-pointer items-start gap-2 rounded-lg px-2 py-1.5 text-start text-xs text-subtext transition-colors hover:bg-surface hover:text-text"
                >
                  <span className="font-mono text-muted">{String(idx + 1).padStart(2, "0")}</span>
                  <span className="line-clamp-2">{section.title}</span>
                </button>
              ))}
            </div>
          </aside>
        )}
      </div>
    </div>
  );
}
