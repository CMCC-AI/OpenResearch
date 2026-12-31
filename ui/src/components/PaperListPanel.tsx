import { useEffect, useMemo, useRef, useState } from "react";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  BookOpen,
  Check,
  ChevronDown,
  Cpu,
  Download,
  FlaskConical,
  GripVertical,
  History,
  ListChecks,
  Loader2,
  Pencil,
  Plus,
  Quote,
  Search,
  SlidersHorizontal,
  Sparkles,
  Telescope,
  Trash2,
  X,
} from "lucide-react";
import {
  createExtraction,
  deleteExtraction,
  deriveExtractionColumns,
  getExtraction,
  getExtractionRecordSource,
  listExtractionRecords,
  listExtractions,
  type ExtractionRecord,
  type ExtractionRun,
  type LiteratureHit,
} from "../api";
import {
  chipClasses,
  groupPaperColumnValues,
  paperTitleContext,
  parseRunColumns,
  resolveCellDisplay,
  type ValueGroup,
} from "../paperListView";
import {
  comparisonCsv,
  comparisonGroups,
  templates,
  validateColumns,
  type ComparisonColumn,
} from "../paperComparison";

export interface LibraryListItemMeta {
  fileName: string;
  pageCount: number;
  parseError: string | null;
  downloadUrl: string;
}

interface PaperListPanelProps {
  library: {
    allPapers: LiteratureHit[];
    selected: ReadonlySet<string>;
    statuses: ReadonlyMap<string, string>;
    itemMeta: ReadonlyMap<string, LibraryListItemMeta>;
    totalCount: number;
  };
  ownerKey: string;
  query: string;
  papers: LiteratureHit[];
  visible: boolean;
  llmConfigured: boolean;
  onToggle: (id: string) => void;
}

interface EvidenceSelection {
  key: string;
  runId: string;
  paperTitle: string;
  columnLabel: string;
  groups: ValueGroup[];
}

function truncate(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length > max ? `${chars.slice(0, max).join("")}…` : text;
}

function provenanceLabel(provenance?: string): string {
  if (provenance === "own") return "本文自己的";
  if (provenance === "cited") return "引述他人";
  return "未判定";
}

function provenanceTone(provenance?: string) {
  if (provenance === "own") return "green" as const;
  if (provenance === "cited") return "amber" as const;
  return "muted" as const;
}

/** 在原文里把目标值包成 <mark>（大小写不敏感、支持空白略差异由后端行区间兜底高亮）。 */
function highlightValueText(text: string, value: string) {
  const needle = value.trim();
  if (!needle || !text) return <>{text}</>;
  const lower = text.toLowerCase();
  const lowNeedle = needle.toLowerCase();
  const parts: Array<{ text: string; mark: boolean }> = [];
  let cursor = 0;
  while (cursor < text.length) {
    const at = lower.indexOf(lowNeedle, cursor);
    if (at < 0) break;
    if (at > cursor) parts.push({ text: text.slice(cursor, at), mark: false });
    parts.push({ text: text.slice(at, at + needle.length), mark: true });
    cursor = at + needle.length;
  }
  if (cursor < text.length) parts.push({ text: text.slice(cursor), mark: false });
  if (parts.length === 0) return <>{text}</>;
  return (
    <>
      {parts.map((p, i) =>
        p.mark ? (
          <mark key={i} className="rounded bg-primary-subtle px-0.5 text-primary">
            {p.text}
          </mark>
        ) : (
          <span key={i}>{p.text}</span>
        ),
      )}
    </>
  );
}

function SourcePassage({
  record,
  value,
  lines,
  loading,
}: {
  record: ExtractionRecord;
  value: string;
  lines?: string[];
  loading: boolean;
}) {
  const [fullPage, setFullPage] = useState(false);
  const firstHighlightRef = useRef<HTMLDivElement | null>(null);
  const isAbstract = record.evidenceBasis === "abstract" || record.page <= 0;

  useEffect(() => {
    if (!fullPage && firstHighlightRef.current) {
      firstHighlightRef.current.scrollIntoView({ block: "nearest" });
    }
  }, [lines, fullPage]);

  if (isAbstract) {
    return (
      <div className="rounded-lg bg-surface p-2.5 text-xs leading-5 text-text">
        <p className="mb-1 text-muted">来源：论文摘要（非全文 PDF）</p>
        <p className="whitespace-pre-wrap break-words">
          {highlightValueText(record.excerpt || "（无摘要文本）", value)}
        </p>
      </div>
    );
  }

  if (loading || !lines) {
    return <p className="text-xs text-muted">正在读取原文…</p>;
  }
  if (lines.length === 0) {
    return <p className="text-xs text-muted">这一页原文没有留存，重新跑一次抽取即可。</p>;
  }

  const ls = Math.max(1, record.lineStart);
  const le = Math.max(ls, record.lineEnd);
  const start = fullPage ? 1 : Math.max(1, ls - 4);
  const end = fullPage ? lines.length : Math.min(lines.length, le + 4);

  return (
    <div>
      <div className="rounded-lg bg-surface p-2 text-xs leading-5">
        {Array.from({ length: end - start + 1 }, (_, offset) => {
          const lineNo = start + offset;
          const highlighted = lineNo >= ls && lineNo <= le;
          return (
            <div
              key={lineNo}
              ref={highlighted && lineNo === ls ? firstHighlightRef : undefined}
              className={`flex gap-2 rounded px-1 ${highlighted ? "bg-primary-subtle text-primary" : "text-text"}`}
            >
              <span className="w-8 shrink-0 select-none text-right tabular-nums text-muted">{lineNo}</span>
              <span className="min-w-0 flex-1 whitespace-pre-wrap break-words">{lines[lineNo - 1] || " "}</span>
            </div>
          );
        })}
      </div>
      {lines.length > end - start && (
        <button
          type="button"
          onClick={() => setFullPage((v) => !v)}
          className="mt-1.5 text-xs text-primary hover:underline"
        >
          {fullPage ? "收起为前后上下文" : `展开整页（共 ${lines.length} 行）`}
        </button>
      )}
    </div>
  );
}

function EvidenceGroupCard({
  group,
  pages,
  loadingPages,
}: {
  group: ValueGroup;
  pages: Record<number, string[]>;
  loadingPages: boolean;
}) {
  const [showAll, setShowAll] = useState(false);
  const visibleRecords = showAll ? group.records : group.records.slice(0, 3);
  const basis = group.records[0]?.evidenceBasis;

  return (
    <div className="border-b border-border-variant py-3 last:border-b-0">
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <span className="text-sm font-medium text-text">{group.value}</span>
        <span className="text-xs text-muted">依据 {group.records.length} 处原文</span>
        {basis === "abstract" && <span className={chipClasses("amber")}>仅摘要</span>}
      </div>
      <div className="space-y-3">
        {visibleRecords.map((record) => (
          <div key={record.id}>
            <div className="mb-1.5 flex flex-wrap items-center gap-1.5 text-xs">
              {record.evidenceBasis !== "abstract" && (
                <span className={chipClasses(record.verifyStatus === "verified" ? "green" : "amber")}>
                  {record.verifyStatus === "verified" ? "已核实" : "未核实"}
                </span>
              )}
              <span className={chipClasses(provenanceTone(record.provenance))}>
                {provenanceLabel(record.provenance)}
              </span>
              <span className="text-muted">
                {record.page > 0 && record.evidenceBasis !== "abstract"
                  ? record.evidenceBasis === "html"
                    ? `网页 · 正文第 ${record.page} 段`
                    : record.evidenceBasis === "xml"
                      ? `Europe PMC · 正文第 ${record.page} 段`
                      : `第 ${record.page} 页 · 第 ${record.lineStart}${
                          record.lineEnd > record.lineStart ? `–${record.lineEnd}` : ""
                        } 行`
                  : "摘要片段"}
              </span>
            </div>
            <SourcePassage
              record={record}
              value={group.value}
              lines={pages[record.page]}
              loading={loadingPages && !pages[record.page]}
            />
          </div>
        ))}
      </div>
      {group.records.length > 3 && (
        <button
          type="button"
          onClick={() => setShowAll((v) => !v)}
          className="mt-2 text-xs text-primary hover:underline"
        >
          {showAll ? "收起多余原文" : `查看全部 ${group.records.length} 处原文`}
        </button>
      )}
    </div>
  );
}

function EvidenceSidebar({
  ownerKey,
  selection,
  onClose,
}: {
  ownerKey: string;
  selection: EvidenceSelection;
  onClose: () => void;
}) {
  const [pages, setPages] = useState<Record<number, string[]>>({});
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const controller = new AbortController();
    const byPage = new Map<number, ExtractionRecord>();
    for (const g of selection.groups) {
      for (const r of g.records) {
        if (r.page > 0 && r.evidenceBasis !== "abstract" && !byPage.has(r.page)) {
          byPage.set(r.page, r);
        }
      }
    }
    const entries = Array.from(byPage.entries());
    if (entries.length === 0) {
      setLoading(false);
      return;
    }
    setLoading(true);
    void Promise.all(
      entries.map(async ([page, rec]) => {
        try {
          const src = await getExtractionRecordSource(ownerKey, selection.runId, rec.id, controller.signal);
          return [page, src.lines] as const;
        } catch {
          return [page, [] as string[]] as const;
        }
      }),
    ).then((results) => {
      if (controller.signal.aborted) return;
      const next: Record<number, string[]> = {};
      for (const [p, lines] of results) next[p] = lines;
      setPages(next);
      setLoading(false);
    });
    return () => controller.abort();
  }, [ownerKey, selection]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className="pointer-events-none fixed inset-y-0 right-0 z-40 flex w-full max-w-xl justify-end">
      <aside
        aria-label="证据原文"
        className="pointer-events-auto flex h-full w-full flex-col border-l border-border bg-background shadow-elevated"
      >
        <div className="flex items-start justify-between gap-3 border-b border-border-variant px-5 py-4">
          <div className="min-w-0">
            <p className="text-sm font-semibold text-text">证据原文</p>
            <p className="mt-1 line-clamp-2 text-xs text-text">{selection.paperTitle}</p>
            <p className="mt-0.5 text-xs text-muted">字段：{selection.columnLabel}</p>
          </div>
          <button type="button" onClick={onClose} className="text-muted hover:text-text" aria-label="关闭证据原文">
            <X size={16} />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-2">
          {selection.groups.map((g, index) => (
            <EvidenceGroupCard key={`${g.value}-${index}`} group={g} pages={pages} loadingPages={loading} />
          ))}
        </div>
      </aside>
    </div>
  );
}

const actions =
  "inline-flex shrink-0 items-center justify-center gap-1.5 rounded-lg px-2.5 py-2 text-xs font-medium transition-colors hover:bg-surface disabled:cursor-not-allowed disabled:opacity-50";
const primary = actions + " bg-primary text-background hover:bg-primary-hover";
const inputStyle =
  "w-full rounded-lg border border-border bg-background px-3 py-2 text-sm text-text focus:border-primary focus:outline-none";
const icons = [BookOpen, Cpu, FlaskConical, Telescope, ListChecks, SlidersHorizontal];
const busy = (run: ExtractionRun) => run.status === "running" || run.status === "pending";

function ColumnEditor({
  initial,
  columns,
  index,
  count,
  onSave,
  onRemove,
  onClose,
}: {
  initial: ComparisonColumn;
  columns: ComparisonColumn[];
  index: number;
  count?: number;
  onSave: (column: ComparisonColumn) => void;
  onRemove: () => void;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [label, setLabel] = useState(initial.label);
  const [desc, setDesc] = useState(initial.desc ?? "");
  const next = { ...initial, label: label.trim(), desc: desc.trim() };
  const error = validateColumns([...columns.filter((_, i) => i !== index), next]);
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  return (
    <dialog
      ref={dialog}
      aria-label="设置对比列"
      className="m-auto w-full max-w-md rounded-2xl bg-background p-5 text-text shadow-elevated backdrop:bg-black/25"
      onCancel={onClose}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (!error) onSave(next);
        }}
      >
        <div className="flex items-center justify-between">
          <h3 className="text-base font-semibold">{index < 0 ? "添加列" : "编辑列"}</h3>
          <button className={actions} type="button" onClick={onClose} aria-label="关闭">
            <X size={16} />
          </button>
        </div>
        <label className="block space-y-1.5 text-sm">
          <span>列名</span>
          <input
            autoFocus
            className={inputStyle}
            placeholder="例如，是否开源"
            value={label}
            maxLength={64}
            onChange={(e) => setLabel(e.target.value)}
          />
        </label>
        {index < 0 && !label && (
          <div className="flex flex-wrap gap-1">
            {["是否开源", "样本量", "数据来源", "推理成本"]
              .filter((name) => !columns.some((col) => col.label === name))
              .map((name) => (
                <button
                  key={name}
                  type="button"
                  onClick={() => setLabel(name)}
                  className="rounded-md bg-surface px-2 py-1 text-xs text-subtext hover:bg-primary-subtle hover:text-primary"
                >
                  {name}
                </button>
              ))}
          </div>
        )}
        <label className="block space-y-1.5 text-sm">
          <span>提取要求（可选）</span>
          <textarea
            rows={3}
            className={inputStyle}
            value={desc}
            maxLength={500}
            onChange={(e) => setDesc(e.target.value)}
            placeholder="例如，摘录代码仓库地址或开源声明。没有明确证据时留空。"
          />
        </label>
        {error && label && (
          <p role="alert" className="text-xs text-accent-red">
            {error}
          </p>
        )}
        {count != null && (
          <p className="text-xs text-subtext">仅为本次对比的 {count} 篇文献提取新列，保留已有结果。</p>
        )}
        <div className="flex items-center gap-2">
          {index >= 0 && (
            <button type="button" className={actions + " text-accent-red"} onClick={onRemove}>
              移除列
            </button>
          )}
          <button type="button" className={actions + " ml-auto"} onClick={onClose}>
            取消
          </button>
          <button type="submit" className={primary} disabled={!!error}>
            {count != null ? "添加并提取" : index < 0 ? "添加到表格" : "保存"}
          </button>
        </div>
      </form>
    </dialog>
  );
}

export function PaperListPanel({
  library,
  ownerKey,
  query,
  papers,
  llmConfigured,
  visible,
  onToggle,
}: PaperListPanelProps) {
  const [templateIndex, setTemplateIndex] = useState(0);
  const [drafts, setDrafts] = useState<Record<number, ComparisonColumn[]>>({});
  const draft = drafts[templateIndex] ?? templates[templateIndex].columns;
  const setDraft = (fields: ComparisonColumn[]) => setDrafts((prev) => ({ ...prev, [templateIndex]: fields }));
  const [question, setQuestion] = useState(query.slice(0, 500));
  const [menu, setMenu] = useState(false);
  const [retryColumn, setRetryColumn] = useState<ComparisonColumn | null>(null);
  const [editor, setEditor] = useState<number | null>(null);
  const dragged = useRef<number | null>(null);
  const [dropIndex, setDropIndex] = useState<number | null>(null);
  function moveColumn(from: number, to: number) {
    if (from === to || to < 0 || to >= draft.length) return;
    const fields = [...draft];
    const [column] = fields.splice(from, 1);
    fields.splice(to, 0, column);
    setDraft(fields);
  }
  const [expanded, setExpanded] = useState(new Set<string>());
  const [selectedId, setSelectedId] = useState("");
  const [notice, setNotice] = useState("");
  const [working, setWorking] = useState(false);
  const [evidence, setEvidence] = useState<EvidenceSelection | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const client = useQueryClient();
  const key = ["paper-comparisons", ownerKey];
  const history = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => listExtractions(ownerKey, signal),
    enabled: visible,
    refetchInterval: (q) => (q.state.data?.some(busy) ? 3000 : false),
  });
  const groups = useMemo(() => comparisonGroups(history.data ?? []), [history.data]);
  const current = groups.find((runs) => runs[0].id === selectedId) ?? [];
  const root = current[0];
  const details = useQueries({
    queries: current.map((run) => ({
      queryKey: [...key, run.id, run.status],
      queryFn: async ({ signal }: { signal: AbortSignal }) => {
        const [detail, records] = await Promise.all([
          getExtraction(ownerKey, run.id, signal),
          listExtractionRecords(ownerKey, run.id, signal),
        ]);
        return { detail, records };
      },
      enabled: visible,
      staleTime: busy(run) ? 0 : Infinity,
      refetchInterval: busy(run) ? 3000 : (false as const),
    })),
  });
  const targets = library.allPapers.filter((p) => library.selected.has(p.id));
  const original = details[0]?.data?.detail.papers ?? [];
  const scope = root ? original : targets;
  const columns = root
    ? current.flatMap((run, i) => parseRunColumns(run).map((column) => ({ column, run, data: details[i]?.data })))
    : draft.map((column) => ({ column, run: undefined, data: undefined }));
  const loading = details.some((detail) => detail.isPending);
  const running = current.some(busy);
  const error = details.some((detail) => detail.isError);
  const finished = !running && !working && !loading;
  const template = templates[templateIndex];
  const Icon = icons[templateIndex];
  const latest = details.at(-1)?.data?.detail;
  const completed = latest?.paperStates?.filter((state) => state.status !== "pending").length ?? 0;
  const canAppend =
    !!root &&
    finished &&
    !error &&
    llmConfigured &&
    !!original.length &&
    original.every((p) => library.itemMeta.has(p.id));
  const [scrollToColumn, setScrollToColumn] = useState(false);
  useEffect(() => {
    if (!scrollToColumn || !visible) return;
    const el = scroller.current;
    if (el) el.scrollLeft = el.scrollWidth;
    setScrollToColumn(false);
  }, [scrollToColumn, visible, columns.length]);
  useEffect(() => {
    if (!menu) return;
    const outside = (e: PointerEvent) => {
      if (!menuRef.current?.contains(e.target as Node)) setMenu(false);
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenu(false);
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [menu]);

  function choose(id: string) {
    setRetryColumn(null);
    setSelectedId(id);
    setNotice("");
    setEvidence(null);
    setMenu(false);
    scroller.current?.scrollTo(0, 0);
  }
  async function start(extra?: ComparisonColumn) {
    if (working || !scope.length || !llmConfigured || (root && !extra) || (extra && !canAppend)) return;
    const fields = extra ? [{ ...extra, comparisonRoot: root.id }] : draft;
    const invalid = validateColumns(fields);
    if (invalid) {
      setNotice(invalid);
      return;
    }
    setWorking(true);
    setNotice("");
    try {
      const goal = extra
        ? [root.query, extra.label].join(" · ").slice(0, 1024)
        : [template.name, question.trim()].filter(Boolean).join(" · ");
      const run = await createExtraction({
        ownerKey,
        query: goal,
        papers: scope,
        columns: fields,
      });
      await client.cancelQueries({ queryKey: key, exact: true });
      client.setQueryData<ExtractionRun[]>(key, (prev = []) => [run, ...prev.filter((r) => r.id !== run.id)]);
      if (extra) setScrollToColumn(true);
      else choose(run.id);
    } catch (e) {
      setNotice(e instanceof Error ? e.message : "提交失败，请重试");
      if (extra) setRetryColumn(extra);
    } finally {
      setWorking(false);
    }
  }
  async function suggest() {
    if (draft.length && !confirm("重新生成会替换草稿中的列，已完成的对比不受影响。继续吗？")) return;
    setWorking(true);
    setNotice("");
    try {
      const fields = await deriveExtractionColumns(question.trim(), paperTitleContext(targets));
      const invalid = validateColumns(fields);
      if (invalid) setNotice(invalid);
      else setDraft(fields);
    } catch (e) {
      setNotice(e instanceof Error ? e.message : "生成列失败，可手动添加");
    } finally {
      setWorking(false);
    }
  }
  async function remove() {
    if (!confirm("删除这次对比和所有追加列？资料库中的原文会保留。")) return;
    setWorking(true);
    try {
      for (const run of [...current].reverse()) await deleteExtraction(ownerKey, run.id);
      choose("");
    } catch {
      setNotice("部分结果未能删除，请刷新后重试。");
    } finally {
      await history.refetch();
      setWorking(false);
    }
  }
  function saveColumn(field: ComparisonColumn) {
    setEditor(null);
    if (root) {
      setRetryColumn(null);
      void start(field);
    } else if (editor === -1) {
      setDraft([...draft, field]);
      setScrollToColumn(true);
    } else setDraft(draft.map((c, i) => (i === editor ? field : c)));
  }
  function exportTable() {
    const csv = comparisonCsv([
      ["论文", "来源状态", ...columns.map((c) => c.column.label)],
      ...original.map((p) => [
        p.title,
        library.statuses.get(p.id) ?? "",
        ...columns.map(({ column, data }) =>
          groupPaperColumnValues(data?.records ?? [], p.id, column.key)
            .map((g) => g.value)
            .join(" | "),
        ),
      ]),
    ]);
    const el = document.createElement("a");
    el.href = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    el.download = "文献对比.csv";
    el.click();
    setTimeout(() => URL.revokeObjectURL(el.href), 1000);
  }
  function cell(paper: LiteratureHit, { column, data, run }: (typeof columns)[number]) {
    if (!run)
      return library.selected.has(paper.id) ? (
        <span className="text-muted" aria-label="待提取">
          —
        </span>
      ) : null;
    if (!data) return <span className="text-muted">{error ? "读取失败" : "读取中…"}</span>;
    const state = data.detail.paperStates?.find((s) => s.paperId === paper.id);
    if (!state && !data.detail.papers?.some((p) => p.id === paper.id))
      return <span className="text-muted">未参与</span>;
    const values = groupPaperColumnValues(data.records, paper.id, column.key);
    const display = resolveCellDisplay(values, state, data.detail.status);
    if (display.kind === "values")
      return (
        <button
          type="button"
          title="查看原文依据"
          onClick={() =>
            setEvidence({
              key: run.id + paper.id + column.key,
              runId: run.id,
              paperTitle: paper.title,
              columnLabel: column.label,
              groups: values,
            })
          }
          className="group/cell w-full text-left leading-5 text-text transition-colors hover:text-primary"
        >
          <span className="line-clamp-4 wrap-anywhere">{values[0].value}</span>
          <span className="mt-1 inline-flex items-center gap-1 text-xs text-subtext group-hover/cell:text-primary">
            <Quote size={12} />
            {values.length > 1
              ? `共 ${values.length} 条`
              : values[0].records[0].evidenceBasis === "abstract"
                ? "摘要依据"
                : "查看依据"}
          </span>
        </button>
      );
    if (display.kind === "pending")
      return (
        <span className="inline-flex items-center gap-1 text-primary">
          <Loader2 size={13} className="animate-spin" />
          提取中
        </span>
      );
    if (display.kind === "failed")
      return (
        <span className="text-accent-red" title={state?.detail || run.error}>
          提取失败
        </span>
      );
    if (display.kind === "no_fulltext")
      return (
        <span className="text-muted" title={display.detail}>
          无可用正文
        </span>
      );
    return <span className="text-muted">{state?.status === "abstract" ? "摘要未提及" : "未检出"}</span>;
  }
  return (
    <section aria-label="文献对比" className="flex min-h-0 flex-1 flex-col gap-3 pb-3 pt-3">
      <div className="flex flex-wrap items-center gap-1">
        <div ref={menuRef} className="relative">
          <button
            className={actions + " border border-border-variant text-text"}
            type="button"
            aria-expanded={menu}
            disabled={working}
            onClick={() => setMenu(!menu)}
          >
            {root ? <Plus size={15} /> : <Icon size={15} className="text-primary" />}
            {root ? "新建对比" : template.name}
            <ChevronDown size={14} />
          </button>
          {menu && (
            <div className="absolute left-0 top-full z-30 mt-1 max-h-[min(28rem,60dvh)] w-80 max-w-[70vw] overflow-y-auto rounded-xl border border-border-variant bg-background p-1.5 shadow-elevated">
              {templates.map((t, i) => {
                const Symbol = icons[i];
                return (
                  <button
                    type="button"
                    key={t.name}
                    aria-label={t.name}
                    className="flex w-full items-start gap-2.5 rounded-lg px-3 py-2.5 text-left transition-colors hover:bg-surface"
                    onClick={() => {
                      choose("");
                      setTemplateIndex(i);
                    }}
                  >
                    <Symbol size={16} className="mt-0.5 shrink-0 text-primary" />
                    <span className="min-w-0 flex-1 text-sm font-medium text-text">
                      <span>{t.name}</span>
                      <span className="mt-1 block text-xs font-normal leading-5 text-subtext">
                        {t.columns.map((c) => c.label).join(" · ") || "描述你想比较的内容，或自行添加列"}
                      </span>
                    </span>
                    {!root && i === templateIndex && <Check size={15} className="text-primary" />}
                  </button>
                );
              })}
            </div>
          )}
        </div>
        <button
          type="button"
          className={actions + " text-primary"}
          onClick={() => setEditor(-1)}
          disabled={working || columns.length >= 16 || (!!root && !canAppend)}
        >
          <Plus size={15} />
          添加列
        </button>
        <div className="ml-auto flex flex-wrap items-center justify-end gap-1">
          {groups.length > 0 && (
            <label className="flex items-center gap-1 text-xs text-subtext">
              <History size={14} />
              <select
                className="max-w-32 truncate border-0 bg-background px-1 py-1.5 text-xs sm:max-w-40"
                aria-label="对比历史"
                value={selectedId}
                disabled={working}
                onChange={(e) => choose(e.target.value)}
              >
                <option value="">对比历史</option>
                {groups.map(([r]) => (
                  <option key={r.id} value={r.id}>
                    {new Date(r.createdAt).toLocaleString("zh-CN", {
                      month: "numeric",
                      day: "numeric",
                      hour: "2-digit",
                      minute: "2-digit",
                    })}{" "}
                    · {truncate(r.query, 22)} · {r.paperCount} 篇
                  </option>
                ))}
              </select>
            </label>
          )}
          {root ? (
            <>
              <button
                className={actions}
                disabled={!finished || error}
                onClick={exportTable}
                title="导出所有对比列"
                aria-label="导出 CSV"
              >
                <Download size={15} />
                CSV
              </button>
              <button
                className={actions + " hover:text-accent-red"}
                onClick={remove}
                disabled={!finished}
                aria-label="删除对比"
                title="删除对比"
              >
                <Trash2 size={15} />
              </button>
            </>
          ) : (
            <button
              className={primary}
              disabled={!draft.length || !targets.length || working || !llmConfigured}
              onClick={() => void start()}
            >
              {working ? <Loader2 size={14} className="animate-spin" /> : <Sparkles size={14} />}开始对比 ·{" "}
              {targets.length} 篇
            </button>
          )}
        </div>
      </div>
      {!root && (
        <div className="flex items-center gap-2 rounded-xl border border-border-variant bg-surface px-3 py-1.5 focus-within:border-primary">
          <Search size={15} className="shrink-0 text-muted" />
          <input
            className="min-w-0 flex-1 border-0 bg-transparent px-0 py-1.5 text-sm text-text outline-none"
            aria-label="对比要求"
            disabled={working}
            value={question}
            maxLength={500}
            onChange={(e) => setQuestion(e.target.value)}
            placeholder={
              template.columns.length
                ? "补充对比要求（可选），例如只关注长期记忆"
                : "例如，对比数据集、记忆机制和推理成本"
            }
          />
          {!template.columns.length && (
            <button
              className={actions + " text-primary"}
              disabled={!question.trim() || !llmConfigured || working || !targets.length}
              onClick={() => void suggest()}
            >
              <Sparkles size={14} />
              生成列
            </button>
          )}
        </div>
      )}
      <div className="flex flex-wrap items-center justify-between gap-1.5 text-xs text-subtext" role="status">
        <span>
          {root ? (
            <>
              {truncate(root.query, 50)} · {original.length || root.paperCount} 篇 · {columns.length} 列
              {running ? ` · 已处理 ${completed} 篇` : loading ? " · 正在读取…" : " · 点击结果查看依据"}
            </>
          ) : (
            <>
              已选 {targets.length} / {library.totalCount} 篇 · {draft.length} 列 ·{" "}
              {draft.length ? "点击列名编辑，拖动表头调序" : "添加列后开始对比"}
            </>
          )}
        </span>
        {root && (
          <button className="text-primary hover:underline" onClick={() => choose("")} disabled={working}>
            返回草稿
          </button>
        )}
      </div>
      {!llmConfigured && <p className="text-xs text-accent-amber">在设置中接入模型后，即可提取文献内容。</p>}
      {root && !loading && original.some((p) => !library.itemMeta.has(p.id)) && (
        <p className="text-xs text-accent-amber">原对比中的部分论文已移出资料库，请新建对比。</p>
      )}
      {columns.length >= 16 && <p className="text-xs text-subtext">已达到 16 列上限，可新建对比。</p>}
      {(notice || error || history.isError || current.some((r) => r.status === "failed")) && (
        <p role="alert" className="text-xs text-accent-red">
          {notice ||
            (error || history.isError
              ? "未能读取对比结果。"
              : current.find((r) => r.status === "failed")?.error || "部分列提取失败。")}
          {(error || history.isError) && (
            <button className="ml-2 underline" onClick={() => void client.invalidateQueries({ queryKey: key })}>
              重新加载
            </button>
          )}
          {notice && retryColumn && root && (
            <button className="ml-2 underline" onClick={() => setEditor(-1)}>
              重新编辑
            </button>
          )}
        </p>
      )}
      <div ref={scroller} className="min-h-0 flex-1 overflow-auto rounded-xl border border-border-variant">
        <table className="w-full border-separate border-spacing-0 text-left text-sm">
          <thead className="sticky top-0 z-20">
            <tr>
              <th className="sticky left-0 z-10 w-64 min-w-36 border-b border-r border-border-variant bg-surface px-3 py-3 sm:min-w-52 font-medium text-text">
                文献 <span className="ml-1 text-xs text-muted">{papers.length}</span>
              </th>
              {columns.map(({ column }, i) => (
                <th
                  key={column.key}
                  draggable={!root && !working}
                  onDragStart={(e) => {
                    dragged.current = i;
                    e.dataTransfer.effectAllowed = "move";
                    e.dataTransfer.setData("text/plain", column.label);
                  }}
                  onDragOver={(e) => {
                    if (dragged.current === null) return;
                    e.preventDefault();
                    setDropIndex(i);
                  }}
                  onDrop={(e) => {
                    if (dragged.current === null) return;
                    e.preventDefault();
                    moveColumn(dragged.current, i);
                    setDropIndex(null);
                    dragged.current = null;
                  }}
                  onDragEnd={() => {
                    dragged.current = null;
                    setDropIndex(null);
                  }}
                  className={`min-w-40 border-b border-r border-border-variant px-3 py-2 font-medium text-text transition-colors sm:min-w-44 ${dropIndex === i ? "bg-primary-subtle" : "bg-surface"} ${root ? "" : "cursor-grab active:cursor-grabbing"}`}
                >
                  <button
                    className="group flex w-full items-center justify-between gap-2 text-left enabled:hover:text-primary"
                    disabled={!!root || working}
                    onClick={() => setEditor(i)}
                    title={root ? column.desc : "点击编辑，拖动或按 Alt + 左右方向键调序"}
                    aria-keyshortcuts="Alt+ArrowLeft Alt+ArrowRight"
                    onKeyDown={(e) => {
                      if (!e.altKey || !["ArrowLeft", "ArrowRight"].includes(e.key)) return;
                      e.preventDefault();
                      const el = e.currentTarget;
                      moveColumn(i, i + (e.key === "ArrowLeft" ? -1 : 1));
                      requestAnimationFrame(() => {
                        el.focus();
                        el.scrollIntoView({ block: "nearest", inline: "center" });
                      });
                    }}
                  >
                    {!root && <GripVertical className="shrink-0 text-muted" size={13} />}
                    <span className="min-w-0 flex-1 wrap-anywhere">{column.label}</span>
                    {!root && <Pencil size={13} className="shrink-0 text-muted group-hover:text-primary" />}
                  </button>
                  {!root && column.desc && column.desc !== column.label && (
                    <span
                      className="mt-1 line-clamp-2 text-xs font-normal leading-4 text-subtext"
                      title={column.desc}
                    >
                      {column.desc}
                    </span>
                  )}
                </th>
              ))}
              <th className="min-w-28 border-b border-border-variant bg-surface px-2">
                <button
                  className={actions + " text-primary"}
                  disabled={working || columns.length >= 16 || (!!root && !canAppend)}
                  aria-label="在表尾添加列"
                  onClick={() => setEditor(-1)}
                >
                  <Plus size={14} />
                  添加列
                </button>
              </th>
            </tr>
          </thead>
          <tbody>
            {!papers.length && (
              <tr>
                <td className="p-4 text-xs text-subtext">请在左侧勾选文献，或取消「只看已选」。</td>
              </tr>
            )}
            {papers.map((p) => {
              const meta = library.itemMeta.get(p.id);
              const open = expanded.has(p.id);
              const status = library.statuses.get(p.id);
              return (
                <tr key={p.id} className="group align-top hover:bg-surface">
                  <td className="sticky left-0 z-10 max-w-36 sm:max-w-64 border-b border-r border-border-variant bg-background px-3 py-4 group-hover:bg-surface">
                    <div className="flex items-start gap-2">
                      <input
                        type="checkbox"
                        aria-label={`选择 ${p.title}`}
                        className="mt-1 shrink-0 accent-primary"
                        disabled={status === "解析失败"}
                        checked={library.selected.has(p.id)}
                        onChange={() => onToggle(p.id)}
                      />
                      <div className="min-w-0 flex-1">
                        <button
                          type="button"
                          aria-expanded={open}
                          className="w-full text-left font-medium leading-5 text-text hover:text-primary"
                          onClick={() => {
                            const next = new Set(expanded);
                            if (open) next.delete(p.id);
                            else next.add(p.id);
                            setExpanded(next);
                          }}
                        >
                          <span className={open ? "wrap-anywhere" : "line-clamp-3 wrap-anywhere"}>{p.title}</span>
                          <span className="mt-1.5 flex items-center gap-1 text-xs font-normal text-subtext">
                            <ChevronDown size={12} className={open ? "rotate-180" : ""} />
                            {status}
                            {meta && meta.pageCount > 0 ? ` · ${meta.pageCount} 页` : ""}
                          </span>
                        </button>
                        {open && (
                          <div className="mt-2 space-y-2 text-xs leading-5 text-subtext">
                            <p className="wrap-anywhere">
                              {meta?.parseError || p.tldr || p.abstract || meta?.fileName || "暂无摘要"}
                            </p>
                            {meta && (
                              <a
                                className="inline-flex items-center gap-1 text-primary"
                                download
                                href={meta.downloadUrl}
                              >
                                <Download size={12} />
                                下载原件
                              </a>
                            )}
                          </div>
                        )}
                      </div>
                    </div>
                  </td>
                  {columns.map((c) => (
                    <td
                      key={c.column.key}
                      className="max-w-72 border-b border-r border-border-variant px-3 py-4 text-xs leading-5"
                    >
                      {cell(p, c)}
                    </td>
                  ))}
                  <td className="border-b border-border-variant" />
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {visible && editor !== null && (
        <ColumnEditor
          index={editor}
          columns={columns.map((c) => c.column)}
          count={root ? original.length : undefined}
          initial={
            columns[editor]?.column ??
            (root ? retryColumn : null) ?? { key: "custom_" + Date.now().toString(36), label: "" }
          }
          onClose={() => setEditor(null)}
          onSave={saveColumn}
          onRemove={() => {
            setDraft(draft.filter((_, i) => i !== editor));
            setEditor(null);
          }}
        />
      )}
      {visible && evidence && (
        <EvidenceSidebar
          key={evidence.key}
          ownerKey={ownerKey}
          selection={evidence}
          onClose={() => setEvidence(null)}
        />
      )}
    </section>
  );
}
