// 论文清单：行对应资料库论文，旧发现任务单独显示原始快照，AI 自动定列并抽取；
// 列配置不进首屏，证据溯源在右侧栏看原文片段高亮与页码行区间。
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Download,
  Play,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import {
  createExtraction,
  deleteExtraction,
  deriveExtractionColumns,
  extractionExportUrl,
  fetchExtractionFulltextStatus,
  getExtraction,
  getExtractionRecordSource,
  listExtractionRecords,
  listExtractions,
  type ExtractionColumnDef,
  type ExtractionFulltextStatusItem,
  type PaperCacheStats,
  type ExtractionPaperState,
  type ExtractionRecord,
  type ExtractionRun,
  type ExtractionRunDetail,
  type LiteratureHit,
} from "../api";
import {
  abstractRetryPapers,
  chipClasses,
  defaultExtractionRequest,
  groupPaperColumnValues,
  paperStatusChip,
  paperTitleContext,
  parseRunColumns,
  resolveCellDisplay,
  type ValueGroup,
} from "../paperListView";

export interface LibraryListItemMeta {
  fileName: string;
  pageCount: number;
  parseError: string | null;
  downloadUrl: string;
}

interface PaperListPanelProps {
  library?: {
    selected: ReadonlySet<string>;
    statuses: ReadonlyMap<string, string>;
    itemMeta: ReadonlyMap<string, LibraryListItemMeta>;
    totalCount: number;
  };
  ownerKey: string;
  query: string;
  papers: LiteratureHit[];
  scopeLabel?: string | null;
  llmConfigured: boolean;
  defaultOpen?: boolean;
  clusters?: Array<{ id: string; label: string }>;
  activeClusterId?: string | null;
  onSelectCluster?: (clusterId: string | null) => void;
  focusRequest?: { id: string; nonce: number } | null;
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
              className={`flex gap-2 rounded px-1 ${
                highlighted ? "bg-primary-subtle text-primary" : "text-text"
              }`}
            >
              <span className="w-8 shrink-0 select-none text-right tabular-nums text-muted">
                {lineNo}
              </span>
              <span className="min-w-0 flex-1 whitespace-pre-wrap break-words">
                {lines[lineNo - 1] || " "}
              </span>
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
                <span
                  className={chipClasses(
                    record.verifyStatus === "verified" ? "green" : "amber",
                  )}
                >
                  {record.verifyStatus === "verified" ? "已核实" : "未核实"}
                </span>
              )}
              <span className={chipClasses(provenanceTone(record.provenance))}>
                {provenanceLabel(record.provenance)}
              </span>
              <span className="text-muted">
                {record.page > 0 && record.evidenceBasis !== "abstract"
                  ? record.evidenceBasis === "html" ? `网页 · 正文第 ${record.page} 段` : record.evidenceBasis === "xml" ? `Europe PMC · 正文第 ${record.page} 段` : `第 ${record.page} 页 · 第 ${record.lineStart}${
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
          const src = await getExtractionRecordSource(
            ownerKey,
            selection.runId,
            rec.id,
            controller.signal,
          );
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
          <button
            type="button"
            onClick={onClose}
            className="text-muted hover:text-text"
            aria-label="关闭证据原文"
          >
            <X size={16} />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-2">
          {selection.groups.map((g, index) => (
            <EvidenceGroupCard
              key={`${g.value}-${index}`}
              group={g}
              pages={pages}
              loadingPages={loading}
            />
          ))}
        </div>
      </aside>
    </div>
  );
}

function paperMetaLine(paper: LiteratureHit): string {
  const parts: string[] = [];
  if (paper.authors?.[0]) parts.push(paper.authors[0]);
  if (paper.publicationDate) parts.push(paper.publicationDate.slice(0, 4));
  if (paper.venue) parts.push(paper.venue);
  return parts.join(" · ");
}

export function PaperListPanel({
  library,
  ownerKey,
  query,
  papers,
  scopeLabel,
  llmConfigured,
  defaultOpen = false,
  clusters,
  activeClusterId = null,
  onSelectCluster,
  focusRequest,
}: PaperListPanelProps) {
  const [open, setOpen] = useState(defaultOpen);
  const [request, setRequest] = useState(() => defaultExtractionRequest(query));
  const [previewColumns, setPreviewColumns] = useState<ExtractionColumnDef[]>([]);
  const [previewForRequest, setPreviewForRequest] = useState("");
  const [deriving, setDeriving] = useState(false);
  const [previewError, setPreviewError] = useState("");
  const [notice, setNotice] = useState("");

  const [runs, setRuns] = useState<ExtractionRun[]>([]);
  const [selectedRunId, setSelectedRunId] = useState("");
  const runOwner = ownerKey;
  const [selectedDetail, setSelectedDetail] = useState<ExtractionRunDetail | null>(null);
  const [records, setRecords] = useState<ExtractionRecord[]>([]);
  const [supplements, setSupplements] = useState<Record<string, { url?: string; file?: File }>>({});
  const [creating, setCreating] = useState(false);
  const [cache, setCache] = useState<PaperCacheStats | null>(null);
  const [fulltextMap, setFulltextMap] = useState<Record<string, ExtractionFulltextStatusItem>>({});
  const [expandedPapers, setExpandedPapers] = useState<Set<string>>(new Set());
  const [showExtractedColumns, setShowExtractedColumns] = useState(true);
  const [evidenceSelection, setEvidenceSelection] = useState<EvidenceSelection | null>(null);
  const [highlightedRowId, setHighlightedRowId] = useState<string | null>(null);
  const rowRefs = useRef<Map<string, HTMLTableRowElement>>(new Map());

  const targets = library ? papers.filter(p => library.selected.has(p.id)) : papers;
  const targetKey = JSON.stringify(targets.map(p => p.id));
  const papersRef = useRef(targets);
  papersRef.current = targets;

  useEffect(() => {
    setRequest(defaultExtractionRequest(query));
    setPreviewColumns([]);
    setPreviewForRequest("");
  }, [query]);

  // AI 定列预览：展开面板时按当前白话目标自动拆列，防抖且防过期响应。
  useEffect(() => {
    if (!open || library || !llmConfigured || selectedRunId || !request.trim() || !papersRef.current.length) return;
    let active = true;
    const timer = window.setTimeout(() => {
      const reqText = request.trim();
      const ctx = paperTitleContext(papersRef.current);
      setDeriving(true);
      void deriveExtractionColumns(reqText, ctx)
        .then((cols) => {
          if (!active) return;
          setPreviewColumns(cols);
          setPreviewForRequest(reqText);
          setPreviewError("");
        })
        .catch((e: unknown) => {
          if (!active) return;
          setPreviewError(e instanceof Error ? e.message : "AI 定列失败");
        })
        .finally(() => { if (active) setDeriving(false); });
    }, 700);
    return () => { active = false; window.clearTimeout(timer); };
  }, [open, llmConfigured, selectedRunId, request, query, targetKey, library]);

  const refreshRuns = useCallback(async () => {
    try {
      setRuns(await listExtractions(ownerKey));
    } catch {
      // 轮询失败静默等下一轮
    }
  }, [ownerKey]);

  useEffect(() => {
    if (!open) return;
    void refreshRuns();
  }, [open, refreshRuns]);

  // 清单展开时批量查一次全文状态线索（本地缓存 + arXiv/OA + Unpaywall）。
  const firstSixtyIds = papers
    .slice(0, 60)
    .map((p) => p.id)
    .join(",");
  useEffect(() => {
    if (!open || library || papers.length === 0) return;
    const controller = new AbortController();
    void fetchExtractionFulltextStatus(papers.slice(0, 60), controller.signal)
      .then(({items, cache}) => {
        if (controller.signal.aborted) return;
        setCache(cache);
        const map: Record<string, ExtractionFulltextStatusItem> = {};
        for (const it of items) map[it.id] = it;
        setFulltextMap(map);
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [open, firstSixtyIds, selectedDetail?.status]);

  // 选中任务的详情、逐篇状态与记录：运行中每 3 秒刷新一次直到完成。
  useEffect(() => {
    if (!open || !selectedRunId) {
      setSelectedDetail(null);
      setRecords([]);
      return;
    }
    let stopped = false;
    let timer: number | undefined;
    const tick = async () => {
      try {
        const [detail, recs] = await Promise.all([
          getExtraction(runOwner, selectedRunId),
          listExtractionRecords(runOwner, selectedRunId),
        ]);
        if (stopped) return;
        setSelectedDetail(detail);
        setRecords(recs);
        if (detail.status === "done" || detail.status === "failed") {
          if (timer !== undefined) window.clearInterval(timer);
          void refreshRuns();
        }
      } catch {
        // 临时网络错误下轮重试
      }
    };
    void tick();
    timer = window.setInterval(() => {
      void tick();
    }, 3000);
    return () => {
      stopped = true;
      if (timer !== undefined) window.clearInterval(timer);
    };
  }, [open, runOwner, selectedRunId, refreshRuns]);

  const activeRun = useMemo<ExtractionRun | null>(() => {
    if (!selectedRunId) return null;
    return selectedDetail ?? runs.find((r) => r.id === selectedRunId) ?? null;
  }, [selectedRunId, selectedDetail, runs]);

  const activeColumns = useMemo(
    () => (activeRun ? parseRunColumns(selectedDetail ?? activeRun) : previewColumns),
    [activeRun, selectedDetail, previewColumns],
  );

  const paperStatesMap = useMemo(() => {
    const map = new Map<string, ExtractionPaperState>();
    for (const st of selectedDetail?.paperStates ?? []) map.set(st.paperId, st);
    return map;
  }, [selectedDetail]);

  const listPapers = papers;
  const listIds = useMemo(() => new Set(listPapers.map(p => p.id)), [listPapers]);
  const runIds = useMemo(() => new Set(selectedDetail?.papers?.map(p => p.id)), [selectedDetail]);

  const stateSummary = useMemo(() => {
    const states = (selectedDetail?.paperStates ?? []).filter(s => !library || listIds.has(s.paperId));
    if (states.length === 0) return null;
    let full = 0;
    let abs = 0;
    let none = 0;
    let failed = 0;
    let pending = 0;
    for (const s of states) {
      if (s.status === "fulltext") full += 1;
      else if (s.status === "abstract") abs += 1;
      else if (s.status === "no_fulltext") none += 1;
      else if (s.status === "failed") failed += 1;
      else pending += 1;
    }
    return { full, abs, none, failed, pending };
  }, [selectedDetail, library, listIds]);

  const runningAny = runs.some((r) => r.status === "pending" || r.status === "running");

  useEffect(() => {
    if (!open || !runningAny) return;
    const timer = window.setInterval(() => { void refreshRuns(); }, 3000);
    return () => window.clearInterval(timer);
  }, [open, runningAny, refreshRuns]);

  const retryPapers = library ? [] : abstractRetryPapers(selectedDetail?.id === selectedRunId ? selectedDetail : null);

  const handleStart = async (retry = false) => {
    if (retry && !retryPapers.length) return;
    if (creating || runningAny || (!retry && !papersRef.current.length)) return;
    setCreating(true);
    setNotice("");
    setEvidenceSelection(null);
    try {
      const goal = retry && selectedDetail ? selectedDetail.query : request.trim() || defaultExtractionRequest(query);
      const readyColumns =
        previewForRequest === request.trim() && previewColumns.length > 0
          ? previewColumns
          : undefined;
      const htmlByPaper: Record<string, string> = {};
      const selectedPapers = (retry ? retryPapers : papersRef.current).map((paper) => {
        const url = supplements[paper.id]?.url?.trim();
        return url ? { ...paper, oaUrl: url } : paper;
      });
      let size = 0;
      for (const paper of selectedPapers) {
        const file = supplements[paper.id]?.file;
        if (file) {
          size += file.size;
          if (size > 5 * 1024 * 1024) throw new Error("导入的网页总大小不能超过 5 MiB");
          htmlByPaper[paper.id] = await file.text();
        }
      }
      const created = await createExtraction({
        htmlByPaper,
        ownerKey,
        query: goal,
        papers: selectedPapers,
        columns: retry ? activeColumns : readyColumns,
        refreshFulltext: retry,
      });
      setSelectedDetail(created);
      setRecords([]);
      setExpandedPapers(new Set());
      setSelectedRunId(created.id);
      await refreshRuns();
    } catch (e) {
      setNotice(`开始抽取失败：${e instanceof Error ? e.message : "请稍后重试"}`);
    } finally {
      setCreating(false);
    }
  };

  const handleDelete = async (runId: string) => {
    if (!window.confirm("删除这次抽取任务？抽出的记录会一起删掉。")) return;
    try {
      await deleteExtraction(runOwner, runId);
      if (selectedRunId === runId) setSelectedRunId("");
      setNotice("");
      await refreshRuns();
    } catch {
      setNotice("删除失败，请稍后再试");
    }
  };

  const openCellEvidence = (paper: LiteratureHit, col: ExtractionColumnDef, groups: ValueGroup[]) => {
    if (!activeRun) return;
    setEvidenceSelection({
      key: `${activeRun.id}-${paper.id}-${col.key}-${Date.now()}`,
      runId: activeRun.id,
      paperTitle: paper.title,
      columnLabel: col.label.trim(),
      groups,
    });
  };

  const openRecordEvidence = (paper: LiteratureHit, col: ExtractionColumnDef, record: ExtractionRecord) => {
    if (!activeRun) return;
    const value =
      groupPaperColumnValues([record], paper.id, col.key)[0]?.value ||
      record.valueRaw ||
      "观测记录";
    setEvidenceSelection({
      key: `${activeRun.id}-${record.id}-${col.key}`,
      runId: activeRun.id,
      paperTitle: paper.title,
      columnLabel: col.label.trim(),
      groups: [{ value, records: [record] }],
    });
  };

  const renderCell = (paper: LiteratureHit, col: ExtractionColumnDef) => {
    if (selectedDetail && !runIds.has(paper.id)) return <span className="text-muted">未参与</span>;
    const groups = groupPaperColumnValues(records, paper.id, col.key);
    const display = resolveCellDisplay(
      groups,
      paperStatesMap.get(paper.id),
      activeRun?.status,
    );
    if (display.kind === "values") {
      const firstRec = display.groups[0].records[0];
      const basisTag =
        firstRec?.evidenceBasis === "abstract" ? (
          <span className={chipClasses("amber")}>仅摘要</span>
        ) : null;
      if (display.groups.length === 1) {
        return (
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => openCellEvidence(paper, col, display.groups)}
              className="max-w-56 truncate text-left text-text hover:text-primary hover:underline"
              title={`${display.groups[0].value}（点击查看原文依据）`}
            >
              {display.groups[0].value}
            </button>
            {basisTag}
          </div>
        );
      }
      return (
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => openCellEvidence(paper, col, display.groups)}
            className="text-primary hover:underline"
            aria-label={`查看 ${col.label} 的多条依据`}
          >
            {truncate(display.groups[0].value, 14)} 等 {display.groups.length} 条
          </button>
          {basisTag}
        </div>
      );
    }
    switch (display.kind) {
      case "pending":
        return <span className="text-muted">抽取中…</span>;
      case "no_fulltext":
        return (
          <span className="text-muted" title={display.detail || "未获取全文"}>
            未获取全文
          </span>
        );
      case "failed":
        return <span className={chipClasses("red")}>失败</span>;
      case "not_reported":
        return <span className="text-muted">{display.basis === "abstract" ? "摘要未提及" : "候选段落未检出"}</span>;
      default:
        return <span className="text-muted">—</span>;
    }
  };

  const focusNonce = focusRequest?.nonce;
  const focusPaperId = focusRequest?.id;

  useEffect(() => {
    if (focusNonce === undefined || !focusPaperId) return;
    setOpen(true);
    const scrollTimer = window.setTimeout(() => {
      const row = rowRefs.current.get(focusPaperId);
      if (!row) return;
      row.scrollIntoView({ block: "center", behavior: "smooth" });
      setHighlightedRowId(focusPaperId);
    }, 120);
    const clearTimer = window.setTimeout(() => setHighlightedRowId(null), 3400);
    return () => {
      window.clearTimeout(scrollTimer);
      window.clearTimeout(clearTimer);
    };
  }, [focusNonce, focusPaperId]);

  const filterClusters = (clusters ?? []).filter((c) => c.id !== "other");
  const visibleColumns = showExtractedColumns ? activeColumns : [];

  return (
    <section className="mt-4 rounded-xl border border-border-variant bg-surface">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center justify-between px-4 py-3 text-left"
        aria-expanded={open}
      >
        <div className="flex items-center gap-2">
          {open ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
          <span className="text-sm font-semibold text-text">论文清单</span>
          <span className="text-xs text-muted">{listPapers.length} 篇</span>
        </div>
        {activeRun && listPapers.length > 0 && <span className={chipClasses(activeRun.status === "failed" ? "red" : activeRun.status === "running" ? "blue" : "green")}>
          {activeRun.status === "done" ? "抽取完成" : activeRun.status === "failed" ? "任务失败" : "抽取中"}
        </span>}
      </button>

      {open && (
        <div className="space-y-4 border-t border-border-variant px-4 py-4">
          {cache && (
            <details className="text-xs leading-5 text-muted">
              <summary className="cursor-pointer hover:text-text">
                正文缓存 · {cache.documents} 篇 · {(cache.bytes / 1048576).toFixed(2)} / {cache.limitBytes / 1048576} MiB
              </summary>
              <p className="mt-1">
                {cache.limitBytes === 0 ? "缓存已关闭。" : "正文自上次读取起保留 30 天，失败记录保留 24 小时。超限时优先清理最久未读的正文，直到占用降至上限的 80%。"}
                自动获取的新 PDF 在内存中解析。缓存用量不含历史材料、上传文件、数据库开销和随研究记录保存的引用。
              </p>
            </details>
          )}
          {!llmConfigured && (
            <p className="text-xs text-accent-amber">
              还没接入模型，定列和抽取用不了。先去 设置 → 环境变量 填一个模型 API Key。
            </p>
          )}

          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <input
              type="text"
              value={request}
              onChange={(e) => setRequest(e.target.value)}
              aria-label="想让 AI 抽什么"
              placeholder="用一句话说要抽什么（可留空让 AI 按研究主题自动定）"
              maxLength={500}
              className="min-w-0 flex-1 rounded-lg border border-border-variant bg-background px-3 py-2 text-sm text-text"
            />
            <button
              type="button"
              disabled={creating || runningAny || !llmConfigured || targets.length === 0}
              onClick={() => void handleStart()}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-background disabled:opacity-50"
            >
              <Play size={14} />
              {creating ? "创建中…" : runningAny ? "抽取中…" : library ? `抽取已选 ${targets.length} 篇` : "开始抽取"}
            </button>
          </div>

          {onSelectCluster && filterClusters.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 text-xs" data-testid="list-cluster-chips">
              <span className="mr-1 text-muted">按聚类筛清单：</span>
              <button
                type="button"
                aria-pressed={activeClusterId === null}
                onClick={() => onSelectCluster(null)}
                className={
                  activeClusterId === null
                    ? "rounded-full border border-primary bg-primary-subtle px-2.5 py-1 font-medium text-primary"
                    : "rounded-full border border-border-variant bg-background px-2.5 py-1 text-subtext hover:border-primary hover:text-text"
                }
              >
                全部方向
              </button>
              {filterClusters.map((cluster) => {
                const active = activeClusterId === cluster.id;
                return (
                  <button
                    key={cluster.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => onSelectCluster(active ? null : cluster.id)}
                    className={
                      active
                        ? "rounded-full border border-primary bg-primary-subtle px-2.5 py-1 font-medium text-primary"
                        : "rounded-full border border-border-variant bg-background px-2.5 py-1 text-subtext hover:border-primary hover:text-text"
                    }
                  >
                    {cluster.label}
                  </button>
                );
              })}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted">
            <span>
              {activeRun
                ? `当前清单 ${listPapers.length} 篇 · 本次任务 ${runIds.size} 篇，仅在对应行展示结果`
                : library
                  ? `范围：资料库 · ${papers.length !== library.totalCount ? `只看已选 ${listPapers.length} / 共 ${library.totalCount}` : `共 ${papers.length}`} 篇`
                  : `范围：${scopeLabel ? `聚类「${scopeLabel}」` : "当前检索范围"} · ${papers.length} 篇`}
              {!activeRun && deriving ? " · AI 定列中…" : ""}
            </span>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => setShowExtractedColumns((v) => !v)}
                className="rounded-md border border-border-variant bg-background px-2 py-1 text-xs text-text"
              >
                {showExtractedColumns ? "收起抽取列" : "显示抽取列"}
              </button>
              {activeRun?.status === "done" && records.length > 0 && listPapers.length > 0 && (
                <a
                  href={extractionExportUrl(runOwner, activeRun.id)}
                  download
                  className="inline-flex items-center gap-1 rounded-md border border-border-variant bg-background px-2 py-1 text-xs text-text hover:text-primary"
                  aria-label="导出 CSV"
                >
                  <Download size={13} /> 导出 CSV
                </a>
              )}
            </div>
          </div>

          {!library && papers.length > 60 && <p className="text-xs text-muted">全文状态仅预查前 60 篇，其余论文仍可参与抽取。</p>}
          {previewError && !selectedRunId && (
            <p className="rounded-md bg-accent-amber-subtle px-2.5 py-1.5 text-xs text-accent-amber">
              AI 定列暂时没成功（{previewError}）。可以直接点「开始抽取」让后台重试定列。
            </p>
          )}

          {!selectedRunId && activeColumns.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5" data-testid="ai-column-chips">
              <span className="mr-1 inline-flex items-center gap-1 text-xs text-muted">
                <Sparkles size={12} /> AI 按这几列整理：
              </span>
              {activeColumns.map((col) => (
                <span
                  key={col.key}
                  title={col.desc || col.label}
                  className="rounded-md bg-background px-2 py-1 text-xs text-text"
                >
                  {col.label}
                </span>
              ))}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2 text-xs">
            <select
              value={selectedRunId}
              onChange={(e) => {
                setSelectedRunId(e.target.value);
                setSelectedDetail(null);
                setRecords([]);
                setEvidenceSelection(null);
                setExpandedPapers(new Set());
              }}
              aria-label="选择历史抽取任务"
              className="max-w-full rounded-md border border-border-variant bg-background px-2 py-1 text-xs text-text"
            >
              <option value="">当前论文清单（发起新抽取）</option>
              {runs.slice(0, 15).map((r) => (
                <option key={r.id} value={r.id}>
                  {new Date(r.createdAt).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })} · {truncate(r.query, 18)} · {r.status === "done" ? "完成" : r.status === "failed" ? "失败" : "进行中"}
                </option>
              ))}
            </select>
            {activeRun && (
              <button
                type="button"
                onClick={() => void handleDelete(activeRun.id)}
                className="rounded-md p-1.5 text-muted hover:bg-surface hover:text-accent-red"
                aria-label="删除任务"
                title="删除任务"
              >
                <Trash2 size={14} />
              </button>
            )}
            {stateSummary && activeRun && listPapers.length > 0 && (
              <span className="text-muted">
                {library ? "当前显示：" : ""}全文 {stateSummary.full} 篇 · 仅摘要 {stateSummary.abs} 篇 · 未获取全文 {stateSummary.none} 篇
                {stateSummary.failed > 0 ? ` · 失败 ${stateSummary.failed}` : ""}
                {stateSummary.pending > 0 && activeRun?.status !== "done" ? ` · 处理中 ${stateSummary.pending}` : ""}
              </span>
            )}
            {retryPapers.length > 0 && (
              <button
                type="button"
                disabled={creating || runningAny}
                onClick={() => void handleStart(true)}
                title="沿用原任务的问题和列，新建任务重新获取全文，保留原结果"
                className="rounded-md border border-border-variant px-2 py-1 text-primary hover:bg-surface disabled:opacity-50"
              >
                重试仅摘要论文的全文（{retryPapers.length}）
              </button>
            )}
          </div>

          {notice && (
            <p className="rounded-md bg-accent-amber-subtle px-2.5 py-1.5 text-xs text-accent-amber">
              {notice}
              <button type="button" onClick={() => setNotice("")} className="ml-2 underline">
                关闭
              </button>
            </p>
          )}

          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-border-variant text-left text-muted">
                  <th className={`${library ? "min-w-48" : "min-w-64"} sticky left-0 z-10 bg-surface px-2 py-2 font-medium`}>论文</th>
                  <th className="whitespace-nowrap px-2 py-2 font-medium">全文状态</th>
                  <th className={`${library ? "min-w-40" : "min-w-56"} px-2 py-2 font-medium`}>摘要/要点</th>
                  {visibleColumns.map((col) => (
                    <th key={col.key} className="min-w-36 px-2 py-2 font-medium" title={col.desc}>
                      {col.label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {listPapers.length === 0 && (
                  <tr>
                    <td colSpan={3 + visibleColumns.length} className="px-4 py-8 text-center text-xs text-muted">
                      {library ? "当前没有可显示的已选论文。取消「只看已选」，或在左侧文献目录中勾选论文。" : "当前范围没有论文。"}
                    </td>
                  </tr>
                )}
                {listPapers.map((paper) => {
                  const expanded = expandedPapers.has(paper.id);
                  const state = paperStatesMap.get(paper.id);
                  const localStatus = library?.statuses.get(paper.id);
                  const meta = library?.itemMeta.get(paper.id);
                  const statusChip = localStatus && (localStatus === "解析失败" || !state) ? { label: localStatus, tone: "muted" as const } : paperStatusChip(
                    state,
                    activeRun?.status,
                    fulltextMap[paper.id],
                    paper,
                  );
                  const paperRecords = records.filter((r) => r.paperId === paper.id);
                  const summaryText = paper.tldr || paper.abstract || meta?.fileName || "（无摘要）";
                  return [
                    <tr
                      key={paper.id}
                      ref={(el) => {
                        if (el) rowRefs.current.set(paper.id, el);
                        else rowRefs.current.delete(paper.id);
                      }}
                      className={`border-b border-border-variant align-top ${
                        highlightedRowId === paper.id ? "bg-primary-subtle" : ""
                      }`}
                      data-highlighted={highlightedRowId === paper.id ? "true" : undefined}
                    >
                      <td className="sticky left-0 z-10 max-w-80 bg-surface px-2 py-2.5">
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedPapers((prev) => {
                              const next = new Set(prev);
                              if (next.has(paper.id)) next.delete(paper.id);
                              else next.add(paper.id);
                              return next;
                            })
                          }
                          className="flex w-full items-start gap-1.5 text-left font-medium text-text hover:text-primary"
                          aria-expanded={expanded}
                          aria-label={`${expanded ? "收起" : "展开"} ${paper.title}`}
                        >
                          {expanded ? (
                            <ChevronDown size={13} className="mt-0.5 shrink-0" />
                          ) : (
                            <ChevronRight size={13} className="mt-0.5 shrink-0" />
                          )}
                          <span className="min-w-0">
                            <span className="line-clamp-2">{paper.title}</span>
                            <span className="mt-0.5 block text-xs font-normal text-muted">
                              {meta ? `${paper.venue || "PDF"}${meta.pageCount > 0 ? ` · ${meta.pageCount} 页` : ""}` : paperMetaLine(paper) || "—"}
                            </span>
                          </span>
                        </button>
                        {expanded && !library && (
                          <details className="mt-2 text-xs text-muted">
                            <summary className="cursor-pointer">补充全文（可选）</summary>
                            <p className="my-1">下次抽取时优先读取有权使用的网页文件，或尝试公开链接。</p>
                            <input
                              type="url"
                              aria-label={`公开全文链接 ${paper.title}`}
                              placeholder="https://…"
                              className="w-full rounded border border-border bg-background px-2 py-1"
                              value={supplements[paper.id]?.url ?? ""}
                              onChange={(e) => {
                                const url = e.currentTarget.value;
                                setSupplements((prev) => ({ ...prev, [paper.id]: { ...prev[paper.id], url } }));
                              }}
                            />
                            <input
                              type="file"
                              accept=".html,.htm,text/html"
                              className="mt-1 w-full"
                              aria-label={`导入网页正文 ${paper.title}`}
                              onChange={(e) => {
                                const file = e.currentTarget.files?.[0];
                                setSupplements((prev) => ({ ...prev, [paper.id]: { ...prev[paper.id], file } }));
                              }}
                            />
                            {supplements[paper.id]?.file && <button type="button" className="break-all text-primary" onClick={() => setSupplements((prev) => ({ ...prev, [paper.id]: { url: prev[paper.id]?.url } }))}>移除 {supplements[paper.id]?.file?.name}</button>}
                          </details>
                        )}
                      </td>
                      <td className="whitespace-nowrap px-2 py-2.5">
                        <span
                          className={chipClasses(statusChip.tone)}
                          title={paperStatesMap.get(paper.id)?.detail || undefined}
                        >
                          {statusChip.label}
                        </span>
                        {state?.detail ? (
                          <div className="mt-1 max-w-40 whitespace-normal text-xs text-muted">
                            {state.detail}
                          </div>
                        ) : localStatus === "解析失败" && meta?.parseError ? (
                          <div className="mt-1 max-w-40 whitespace-normal text-xs text-muted">{meta.parseError}</div>
                        ) : null}
                      </td>
                      <td className="max-w-72 px-2 py-2.5 text-muted">
                        <span className="line-clamp-2" title={paper.abstract || paper.tldr || meta?.fileName || ""}>
                          {truncate(summaryText, 70)}
                        </span>
                      </td>
                      {visibleColumns.map((col) => (
                        <td key={col.key} className="px-2 py-2.5 align-top">
                          {activeRun || !activeColumns.length ? (
                            renderCell(paper, col)
                          ) : (
                            <span className="text-muted">—</span>
                          )}
                        </td>
                      ))}
                    </tr>,
                    ...(expanded && (activeRun || library)
                      ? [
                          <tr key={`${paper.id}-detail`} className="border-b border-border-variant bg-background">
                            <td colSpan={3 + visibleColumns.length} className="px-4 py-3">
                              {meta && (
                                <div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted">
                                  <span>文件：{meta.fileName}{meta.pageCount > 0 ? ` · ${meta.pageCount} 页` : ""}</span>
                                  <a href={meta.downloadUrl} download className="inline-flex items-center gap-1 text-primary hover:underline">
                                    <Download size={12} /> 下载原件
                                  </a>
                                </div>
                              )}
                              {!activeRun ? null : !runIds.has(paper.id) ? (
                                <p className="text-xs text-muted">这篇论文未参与当前查看的任务（本次任务共 {runIds.size} 篇）。</p>
                              ) : paperRecords.length === 0 ? (
                                <p className="text-xs text-muted">这篇论文在该任务下没有抽出的记录{state?.detail ? `（${state.detail}）` : ""}。</p>
                              ) : (
                                <table className="w-full text-xs">
                                  <thead>
                                    <tr className="text-left text-muted">
                                      {activeColumns.map((col) => (
                                        <th key={col.key} className="px-2 py-1 font-medium">
                                          {col.label}
                                        </th>
                                      ))}
                                      <th className="px-2 py-1 font-medium">位置</th>
                                      <th className="px-2 py-1 font-medium">来源/核实</th>
                                    </tr>
                                  </thead>
                                  <tbody>
                                    {paperRecords.map((rec) => (
                                      <tr
                                        key={rec.id}
                                        className="border-t border-border-variant text-text hover:bg-surface"
                                      >
                                        {activeColumns.map((col) => {
                                          const v =
                                            groupPaperColumnValues([rec], paper.id, col.key)[0]?.value || "—";
                                          return (
                                            <td key={col.key} className="max-w-48 px-2 py-1.5">
                                              <button
                                                type="button"
                                                onClick={() => openRecordEvidence(paper, col, rec)}
                                                className="truncate text-left text-text hover:text-primary hover:underline"
                                                title={`查看「${col.label}」原文依据：${v}`}
                                              >
                                                {v}
                                              </button>
                                            </td>
                                          );
                                        })}
                                        <td className="whitespace-nowrap px-2 py-1.5 text-primary">
                                          {rec.page > 0 && rec.evidenceBasis !== "abstract"
                                            ? (rec.evidenceBasis === "xml" || rec.evidenceBasis === "html") ? `正文第${rec.page}段` : `第${rec.page}页·${rec.lineStart}${rec.lineEnd > rec.lineStart ? `-${rec.lineEnd}` : ""}行`
                                            : "摘要"}
                                        </td>
                                        <td className="whitespace-nowrap px-2 py-1.5">
                                          {rec.evidenceBasis === "abstract" ? (
                                            <span className={chipClasses("amber")}>仅摘要</span>
                                          ) : rec.verifyStatus === "verified" ? (
                                            <span className={chipClasses("green")}>已核实</span>
                                          ) : (
                                            <span className={chipClasses("amber")}>未核实</span>
                                          )}
                                        </td>
                                      </tr>
                                    ))}
                                  </tbody>
                                </table>
                              )}
                            </td>
                          </tr>,
                        ]
                      : []),
                  ];
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {evidenceSelection && (
        <EvidenceSidebar
          key={evidenceSelection.key}
          ownerKey={runOwner}
          selection={evidenceSelection}
          onClose={() => setEvidenceSelection(null)}
        />
      )}
    </section>
  );
}
