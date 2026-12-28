// 证据表：用大白话说要这批论文里的什么数据，逐篇读完填表，每条都能对回原文。
// 呈现原则：观测级一行一条是后端的运作/导出形态；界面上按论文一行呈现，
// 一格是该论文在一个问题上的答案（多条观测折叠成「等 N 条」弹层），展开行才见明细。
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Download,
  Play,
  Plus,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import {
  createExtraction,
  deleteExtraction,
  deriveExtractionColumns,
  extractionExportUrl,
  getExtractionRecordSource,
  listExtractionRecords,
  listExtractions,
  type ExtractionColumnDef,
  type ExtractionRecord,
  type ExtractionRecordSource,
  type ExtractionRun,
} from "../api";

interface ExtractionPanelProps {
  ownerKey: string;
  query: string;
  paperCount: number;
  snapshotId: string;
  llmConfigured: boolean;
  /** 抽取范围：限定论文子集（如图谱选中的聚类）；缺省 = 快照全部。 */
  paperIds?: string[];
  /** 范围的人类可读标签（如聚类名），仅用于展示。 */
  scopeLabel?: string | null;
  /** 发起抽取前确保当前检索快照已落库，返回快照 id。 */
  ensureSnapshotSaved: () => Promise<string>;
}

const STATUS_LABEL: Record<ExtractionRun["status"], string> = {
  pending: "等待中",
  running: "抽取中",
  done: "完成",
  failed: "失败",
};

const VERIFY_ALL = "all";
const PROV_ALL = "all";
type VerifyFilter = typeof VERIFY_ALL | "verified" | "unverified";
type ProvFilter = typeof PROV_ALL | "own" | "cited" | "unknown";
type SortMode = "location" | "verified-first";

interface CellEntry {
  value: string;
  record: ExtractionRecord;
}

interface CellView {
  paperTitle: string;
  columnLabel: string;
  entries: CellEntry[];
}

function statusChip(status: ExtractionRun["status"]) {
  const palette: Record<ExtractionRun["status"], string> = {
    pending: "bg-surface text-subtext",
    running: "bg-primary-subtle text-primary",
    done: "bg-primary-subtle text-primary",
    failed: "bg-accent-red-subtle text-accent-red",
  };
  return `inline-flex items-center whitespace-nowrap rounded px-1.5 py-0.5 text-xs ${palette[status]}`;
}

function verifyChip(status: ExtractionRecord["verifyStatus"]) {
  return status === "verified"
    ? "inline-flex items-center whitespace-nowrap rounded px-1.5 py-0.5 text-xs bg-primary-subtle text-primary"
    : "inline-flex items-center whitespace-nowrap rounded px-1.5 py-0.5 text-xs bg-accent-red-subtle text-accent-red";
}

function provenanceChip(provenance: string | undefined) {
  if (provenance === "own") {
    return "inline-flex items-center whitespace-nowrap rounded px-1.5 py-0.5 text-xs bg-primary-subtle text-primary";
  }
  if (provenance === "cited") {
    return "inline-flex items-center whitespace-nowrap rounded px-1.5 py-0.5 text-xs bg-accent-amber-subtle text-accent-amber";
  }
  return "inline-flex items-center whitespace-nowrap rounded px-1.5 py-0.5 text-xs bg-surface text-subtext";
}

function provenanceLabel(provenance: string | undefined) {
  if (provenance === "own") return "本文自己的";
  if (provenance === "cited") return "引述他人";
  return "未判定";
}

/** 老数据没有 values_json 时，按固定 key 回落到旧字段。 */
function recordValue(record: ExtractionRecord, key: string): string {
  const fromJson = record.values?.[key];
  if (fromJson !== undefined && fromJson !== "") return fromJson;
  switch (key) {
    case "sample":
      return record.sample;
    case "value":
      return record.valueRaw;
    case "unit":
      return record.unitRaw;
    case "medium":
      return record.medium;
    case "method":
      return record.method;
    case "technique":
      return record.technique;
    default:
      return "";
  }
}

/** 格内展示文本：数值列自动带上单位。 */
function displayValue(record: ExtractionRecord, key: string): string {
  const value = recordValue(record, key);
  if (!value) return "";
  if (key === "value" && record.unitRaw) return `${value} ${record.unitRaw}`;
  return value;
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

interface PaperGroup {
  title: string;
  records: ExtractionRecord[];
}

/** 观测级明细子表（展开论文行可见；也是后端/导出的形态）。 */
function ObservationTable({
  records,
  columns,
  onOpenSource,
}: {
  records: ExtractionRecord[];
  columns: ExtractionColumnDef[];
  onOpenSource: (record: ExtractionRecord) => void;
}) {
  return (
    <div className="overflow-x-auto rounded-lg border border-border-variant">
      <table className="w-full text-xs">
        <thead>
          <tr className="border-b border-border-variant text-left text-muted">
            {columns.map((column) => (
              <th
                key={column.key || column.label}
                className="whitespace-nowrap px-3 py-2 font-medium"
              >
                {column.label.trim()}
              </th>
            ))}
            <th className="whitespace-nowrap px-3 py-2 font-medium">位置</th>
            <th className="whitespace-nowrap px-3 py-2 font-medium">核实</th>
            <th className="whitespace-nowrap px-3 py-2 font-medium">归属</th>
          </tr>
        </thead>
        <tbody>
          {records.map((record) => (
            <tr
              key={record.id}
              onClick={() => onOpenSource(record)}
              className={`border-b border-border-variant last:border-0 ${
                record.page > 0 ? "cursor-pointer hover:bg-surface" : ""
              }`}
            >
              {columns.map((column) => (
                <td
                  key={column.key || column.label}
                  className="max-w-52 truncate px-3 py-2 text-text"
                >
                  {displayValue(record, column.key) || "—"}
                </td>
              ))}
              <td className="whitespace-nowrap px-3 py-2">
                {record.page > 0 ? (
                  <button
                    type="button"
                    onClick={(event) => {
                      event.stopPropagation();
                      onOpenSource(record);
                    }}
                    className="text-primary hover:underline"
                  >
                    第{record.page}页 · 第{record.lineStart}行
                  </button>
                ) : (
                  <span className="text-muted">—</span>
                )}
              </td>
              <td className="whitespace-nowrap px-3 py-2">
                <span className={verifyChip(record.verifyStatus)}>
                  {record.verifyStatus === "verified" ? "已核实" : "未核实"}
                </span>
              </td>
              <td className="whitespace-nowrap px-3 py-2">
                <span className={provenanceChip(record.provenance)}>
                  {provenanceLabel(record.provenance)}
                </span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function ExtractionPanel({
  ownerKey,
  query,
  paperCount,
  snapshotId,
  llmConfigured,
  paperIds,
  scopeLabel,
  ensureSnapshotSaved,
}: ExtractionPanelProps) {
  const [open, setOpen] = useState(false);
  const [request, setRequest] = useState("");
  const [columns, setColumns] = useState<ExtractionColumnDef[]>([]);
  const [deriving, setDeriving] = useState(false);
  const [creating, setCreating] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [runs, setRuns] = useState<ExtractionRun[]>([]);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [records, setRecords] = useState<ExtractionRecord[]>([]);
  const [verifyFilter, setVerifyFilter] = useState<VerifyFilter>(VERIFY_ALL);
  const [provFilter, setProvFilter] = useState<ProvFilter>(PROV_ALL);
  const [paperFilter, setPaperFilter] = useState("all");
  const [sortMode, setSortMode] = useState<SortMode>("location");
  const [sourceView, setSourceView] = useState<{
    record: ExtractionRecord;
    source: ExtractionRecordSource | null;
    loading: boolean;
  } | null>(null);
  const [cellView, setCellView] = useState<CellView | null>(null);
  const [expandedPapers, setExpandedPapers] = useState<Set<string>>(new Set());
  const pollTimer = useRef<number | null>(null);

  const snapshotRuns = useMemo(
    () =>
      runs
        .filter((run) => run.discoverHistoryId === snapshotId)
        .sort((a, b) => b.updatedAt - a.updatedAt),
    [runs, snapshotId],
  );

  const selectedRun = snapshotRuns.find((run) => run.id === selectedRunId) ?? null;
  const usableColumns = useMemo(
    () => columns.filter((col) => col.label.trim()),
    [columns],
  );

  const refreshRuns = useCallback(
    async (signal?: AbortSignal) => {
      try {
        setRuns(await listExtractions(ownerKey, signal));
      } catch {
        // 轮询失败静默，下一轮再试。
      }
    },
    [ownerKey],
  );

  useEffect(() => {
    if (!open) return;
    void refreshRuns();
    return () => {
      if (pollTimer.current !== null) {
        window.clearInterval(pollTimer.current);
        pollTimer.current = null;
      }
    };
  }, [open, refreshRuns]);

  useEffect(() => {
    if (!open) return;
    const busy = snapshotRuns.some(
      (run) => run.status === "pending" || run.status === "running",
    );
    if (pollTimer.current !== null) {
      window.clearInterval(pollTimer.current);
      pollTimer.current = null;
    }
    if (busy) {
      pollTimer.current = window.setInterval(() => void refreshRuns(), 3000);
    }
    return () => {
      if (pollTimer.current !== null) {
        window.clearInterval(pollTimer.current);
        pollTimer.current = null;
      }
    };
  }, [open, snapshotRuns, refreshRuns]);

  useEffect(() => {
    if (!open || !selectedRun || selectedRun.status !== "done") {
      setRecords([]);
      return;
    }
    const controller = new AbortController();
    listExtractionRecords(ownerKey, selectedRun.id, controller.signal)
      .then(setRecords)
      .catch(() => setRecords([]));
    return () => controller.abort();
  }, [open, selectedRun, ownerKey]);

  // 任务从运行中翻成完成时，主动拉一次记录。
  useEffect(() => {
    if (!open || !selectedRun || selectedRun.status !== "done") return;
    const controller = new AbortController();
    listExtractionRecords(ownerKey, selectedRun.id, controller.signal)
      .then(setRecords)
      .catch(() => undefined);
    return () => controller.abort();
  }, [open, selectedRun?.status, selectedRun?.id, ownerKey]);

  // 选中历史任务时，把该任务的列定义回填到编辑器（用户已编辑过则不覆盖）。
  useEffect(() => {
    if (!selectedRun) return;
    setColumns((prev) => {
      if (prev.some((col) => col.label.trim())) return prev;
      try {
        const parsed = JSON.parse(selectedRun.columnsJson) as ExtractionColumnDef[];
        if (Array.isArray(parsed) && parsed.length > 0) {
          return parsed.map((col) => ({
            key: col.key ?? "",
            label: col.label ?? "",
            desc: col.desc ?? "",
          }));
        }
      } catch {
        // 列定义解析失败就保持现状
      }
      return prev;
    });
  }, [selectedRun?.id]);

  const handleDerive = async () => {
    const text = request.trim();
    if (!text || deriving) return;
    setNotice(null);
    setDeriving(true);
    try {
      const derived = await deriveExtractionColumns(text);
      if (derived.length === 0) {
        setNotice("没拆出字段，换一句更具体的说法试试");
        return;
      }
      setColumns(derived);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "生成字段失败");
    } finally {
      setDeriving(false);
    }
  };

  const handleCreate = async () => {
    if (creating) return;
    if (usableColumns.length === 0) {
      setNotice("先用上面那句话生成字段，或手动加一列");
      return;
    }
    setNotice(null);
    setCreating(true);
    try {
      // key 只给系统用：空 key 按位置补齐，保证唯一。
      const payload = usableColumns.map((col, index) => ({
        ...col,
        key: col.key.trim() || `c${index + 1}`,
        label: col.label.trim(),
        desc: col.desc?.trim() ?? "",
      }));
      const historyId = await ensureSnapshotSaved();
      const run = await createExtraction(
        ownerKey,
        historyId,
        query.trim(),
        payload,
        paperIds,
      );
      setSelectedRunId(run.id);
      await refreshRuns();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "创建抽取任务失败");
    } finally {
      setCreating(false);
    }
  };

  const handleDelete = async (runId: string) => {
    if (!window.confirm("删除这次抽取任务？抽出的记录会一起删掉。")) return;
    try {
      await deleteExtraction(ownerKey, runId);
      if (selectedRunId === runId) setSelectedRunId(null);
      await refreshRuns();
    } catch {
      setNotice("删除失败，请稍后再试");
    }
  };

  const openSource = async (record: ExtractionRecord) => {
    if (record.page <= 0) return;
    const controller = new AbortController();
    setSourceView({ record, source: null, loading: true });
    try {
      const source = await getExtractionRecordSource(
        ownerKey,
        selectedRun?.id ?? "",
        record.id,
        controller.signal,
      );
      setSourceView({ record, source, loading: false });
    } catch {
      setSourceView({ record, source: null, loading: false });
    }
  };

  // Esc 关闭弹层。
  useEffect(() => {
    if (!sourceView && !cellView) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setSourceView(null);
        setCellView(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [sourceView, cellView]);

  const papers = useMemo(
    () => [...new Set(records.map((record) => record.paperTitle))],
    [records],
  );

  const visibleRecords = useMemo(() => {
    let list = records;
    if (paperFilter !== "all") {
      list = list.filter((record) => record.paperTitle === paperFilter);
    }
    if (verifyFilter !== VERIFY_ALL) {
      list = list.filter((record) => record.verifyStatus === verifyFilter);
    }
    if (provFilter !== PROV_ALL) {
      list = list.filter((record) => (record.provenance ?? "unknown") === provFilter);
    }
    if (sortMode === "verified-first") {
      list = [...list].sort((a, b) =>
        a.verifyStatus === b.verifyStatus ? 0 : a.verifyStatus === "verified" ? -1 : 1,
      );
    }
    return list;
  }, [records, paperFilter, verifyFilter, provFilter, sortMode]);

  // 一篇一行：按论文分组，保留首次出现顺序（服务端已按论文/页/行排序）。
  const groups = useMemo<PaperGroup[]>(() => {
    const order: string[] = [];
    const byPaper = new Map<string, ExtractionRecord[]>();
    for (const record of visibleRecords) {
      const existing = byPaper.get(record.paperTitle);
      if (existing) {
        existing.push(record);
      } else {
        byPaper.set(record.paperTitle, [record]);
        order.push(record.paperTitle);
      }
    }
    return order.map((title) => ({ title, records: byPaper.get(title) ?? [] }));
  }, [visibleRecords]);

  const cellEntries = (groupRecords: ExtractionRecord[], key: string): CellEntry[] => {
    const entries: CellEntry[] = [];
    for (const record of groupRecords) {
      const value = displayValue(record, key);
      if (value) entries.push({ value, record });
    }
    return entries;
  };

  const togglePaper = (title: string) => {
    setExpandedPapers((prev) => {
      const next = new Set(prev);
      if (next.has(title)) {
        next.delete(title);
      } else {
        next.add(title);
      }
      return next;
    });
  };

  const columnCount = usableColumns.length;
  const busy = snapshotRuns.some(
    (run) => run.status === "pending" || run.status === "running",
  );

  return (
    <section className="mt-4 rounded-xl border border-border-variant bg-surface">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        className="flex w-full items-center justify-between px-4 py-3 text-left"
      >
        <div className="flex items-center gap-2">
          {open ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
          <span className="text-sm font-semibold text-text">证据表</span>
          <span className="text-xs text-muted">
            用大白话说要这批论文里的什么数据，逐篇读完填表，每条都能对回原文
          </span>
        </div>
        {snapshotRuns.length > 0 && (
          <span className={statusChip(snapshotRuns[0].status)}>
            {STATUS_LABEL[snapshotRuns[0].status]}
          </span>
        )}
      </button>

      {open && (
        <div className="space-y-4 border-t border-border-variant px-4 py-4">
          {!llmConfigured && (
            <p className="inline-flex items-center gap-1.5 rounded-full bg-accent-amber-subtle px-2.5 py-0.5 text-xs text-accent-amber">
              还没接入模型，抽不了。先去 设置 → 环境变量 填一个 DEEPSEEK_API_KEY。
            </p>
          )}

          <div>
            <p className="mb-1.5 text-xs text-muted">
              用一句话说要什么，例如：
              <span className="text-subtext">
                「把每篇论文里地表水微塑料的浓度观测列出来：采样点、数值、单位、采样方法、检测技术」
              </span>
            </p>
            <div className="flex flex-col gap-2 sm:flex-row">
              <textarea
                value={request}
                onChange={(event) => setRequest(event.target.value)}
                rows={2}
                placeholder="把每篇论文里……的数据整理成表"
                className="min-w-0 flex-1 resize-y rounded-lg border border-border-variant bg-background px-3 py-2 text-sm text-text"
              />
              <button
                type="button"
                disabled={deriving || !request.trim() || !llmConfigured}
                onClick={() => void handleDerive()}
                className="inline-flex items-center justify-center gap-1.5 self-start rounded-lg border border-border-variant px-3 py-2 text-xs font-medium text-text hover:bg-background disabled:opacity-50 sm:self-auto"
              >
                <Sparkles size={13} />
                {deriving ? "生成中…" : "生成字段"}
              </button>
            </div>
          </div>

          {columns.length > 0 && (
            <div>
              <p className="mb-1.5 text-xs text-muted">要抽的列（名字和说明都能改）</p>
              <div className="space-y-1.5">
                {columns.map((column, index) => (
                  <div key={index} className="flex items-center gap-2">
                    <input
                      value={column.label}
                      onChange={(event) =>
                        setColumns((cols) =>
                          cols.map((col, i) =>
                            i === index ? { ...col, label: event.target.value } : col,
                          ),
                        )
                      }
                      placeholder="列名，如：浓度数值"
                      className="w-40 rounded-md border border-border-variant bg-background px-2 py-1.5 text-xs text-text"
                    />
                    <input
                      value={column.desc ?? ""}
                      onChange={(event) =>
                        setColumns((cols) =>
                          cols.map((col, i) =>
                            i === index ? { ...col, desc: event.target.value } : col,
                          ),
                        )
                      }
                      placeholder="给模型的说明（可选），如：原文数值连同单位照抄"
                      className="min-w-0 flex-1 rounded-md border border-border-variant bg-background px-2 py-1.5 text-xs text-text"
                    />
                    <button
                      type="button"
                      onClick={() =>
                        setColumns((cols) => cols.filter((_, i) => i !== index))
                      }
                      className="text-muted hover:text-accent-red"
                      aria-label="删除列"
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                ))}
                <button
                  type="button"
                  onClick={() =>
                    setColumns((cols) => [
                      ...cols,
                      { key: `u${Date.now().toString(36)}`, label: "", desc: "" },
                    ])
                  }
                  className="inline-flex items-center gap-1 text-xs text-primary"
                >
                  <Plus size={14} /> 加一列
                </button>
              </div>
              <div className="mt-3 flex flex-wrap items-center gap-3">
                <button
                  type="button"
                  disabled={creating || busy || !llmConfigured || paperCount === 0 || columnCount === 0}
                  onClick={() => void handleCreate()}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-background disabled:opacity-50"
                >
                  <Play size={14} />
                  {creating ? "创建中…" : busy ? "抽取中…" : `开始抽取（${paperCount} 篇）`}
                </button>
                <span className="text-xs text-muted">
                  范围：{scopeLabel ? `聚类「${scopeLabel}」` : "全部核心论文"} · {paperCount} 篇
                </span>
              </div>
            </div>
          )}

          {notice && (
            <p className="rounded-lg bg-accent-red-subtle px-3 py-2 text-xs text-accent-red">
              {notice}
            </p>
          )}

          {snapshotRuns.length > 0 && (
            <div>
              <p className="mb-1.5 text-xs text-muted">这次检索跑过的任务</p>
              <div className="space-y-1.5">
                {snapshotRuns.map((run) => (
                  <div
                    key={run.id}
                    className={`flex items-center gap-3 rounded-lg border px-3 py-2 text-xs ${
                      selectedRunId === run.id
                        ? "border-primary bg-primary-subtle"
                        : "border-border-variant bg-background"
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => setSelectedRunId(run.id)}
                      className="min-w-0 flex-1 text-left"
                    >
                      <div className="flex items-center gap-2">
                        <span className="truncate font-medium text-text">
                          {run.query || "（未命名诉求）"}
                        </span>
                        <span className={statusChip(run.status)}>
                          {STATUS_LABEL[run.status]}
                        </span>
                        <span className="text-muted">
                          {run.paperCount} 篇 · {new Date(run.updatedAt).toLocaleString()}
                        </span>
                      </div>
                      {run.error && (
                        <p className="mt-1 truncate text-accent-red">{run.error}</p>
                      )}
                    </button>
                    {run.status === "done" && (
                      <a
                        href={extractionExportUrl(ownerKey, run.id)}
                        download
                        className="text-muted hover:text-primary"
                        aria-label="导出 CSV"
                      >
                        <Download size={14} />
                      </a>
                    )}
                    <button
                      type="button"
                      onClick={() => void handleDelete(run.id)}
                      className="text-muted hover:text-accent-red"
                      aria-label="删除任务"
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}

          {selectedRun && (
            <div>
              <div className="mb-2 flex flex-wrap items-center gap-2 text-xs">
                <span className="text-muted">
                  {selectedRun.status === "done"
                    ? `共 ${records.length} 条观测 · ${groups.length} 篇，显示 ${visibleRecords.length} 条 · ${groups.length} 篇`
                    : selectedRun.status === "failed"
                      ? "任务失败，没有记录"
                      : "任务进行中，完成后自动显示…"}
                </span>
                {selectedRun.status === "done" && records.length > 0 && (
                  <>
                    <select
                      value={paperFilter}
                      onChange={(event) => setPaperFilter(event.target.value)}
                      className="rounded-md border border-border-variant bg-background px-1.5 py-1 text-xs text-text"
                      aria-label="按论文筛选"
                    >
                      <option value="all">全部论文</option>
                      {papers.map((title) => (
                        <option key={title} value={title}>
                          {truncate(title, 40)}
                        </option>
                      ))}
                    </select>
                    <select
                      value={verifyFilter}
                      onChange={(event) =>
                        setVerifyFilter(event.target.value as VerifyFilter)
                      }
                      className="rounded-md border border-border-variant bg-background px-1.5 py-1 text-xs text-text"
                      aria-label="按核实状态筛选"
                    >
                      <option value="all">核实：全部</option>
                      <option value="verified">只看已核实</option>
                      <option value="unverified">只看未核实</option>
                    </select>
                    <select
                      value={provFilter}
                      onChange={(event) => setProvFilter(event.target.value as ProvFilter)}
                      className="rounded-md border border-border-variant bg-background px-1.5 py-1 text-xs text-text"
                      aria-label="按归属筛选"
                    >
                      <option value="all">归属：全部</option>
                      <option value="own">本文自己的</option>
                      <option value="cited">引述他人的</option>
                      <option value="unknown">未判定的</option>
                    </select>
                    <select
                      value={sortMode}
                      onChange={(event) => setSortMode(event.target.value as SortMode)}
                      className="rounded-md border border-border-variant bg-background px-1.5 py-1 text-xs text-text"
                      aria-label="排序方式"
                    >
                      <option value="location">按论文 · 页码</option>
                      <option value="verified-first">已核实优先</option>
                    </select>
                  </>
                )}
              </div>

              {records.length > 0 && visibleRecords.length === 0 && (
                <p className="rounded-lg border border-border-variant bg-background px-3 py-2 text-xs text-muted">
                  筛选条件下没有记录，放宽筛选试试。
                </p>
              )}

              {visibleRecords.length > 0 && (
                <div className="overflow-x-auto rounded-lg border border-border-variant">
                  <table className="w-full text-xs">
                    <thead>
                      <tr className="border-b border-border-variant text-left text-muted">
                        <th className="whitespace-nowrap px-3 py-2 font-medium">论文</th>
                        {usableColumns.map((column) => (
                          <th
                            key={column.key || column.label}
                            className="whitespace-nowrap px-3 py-2 font-medium"
                          >
                            {column.label.trim()}
                          </th>
                        ))}
                        <th className="whitespace-nowrap px-3 py-2 font-medium">观测</th>
                      </tr>
                    </thead>
                    {groups.map((group) => {
                      const expanded = expandedPapers.has(group.title);
                      const verifiedCount = group.records.filter(
                        (record) => record.verifyStatus === "verified",
                      ).length;
                      return (
                        <tbody key={group.title}>
                          <tr className="border-b border-border-variant last:border-0">
                            <td className="max-w-64 px-3 py-2">
                              <button
                                type="button"
                                onClick={() => togglePaper(group.title)}
                                className="flex min-w-0 items-center gap-1 text-left font-medium text-text"
                              >
                                {expanded ? (
                                  <ChevronDown size={13} />
                                ) : (
                                  <ChevronRight size={13} />
                                )}
                                <span className="truncate">{group.title}</span>
                              </button>
                            </td>
                            {usableColumns.map((column) => {
                              const entries = cellEntries(group.records, column.key);
                              if (entries.length === 0) {
                                return (
                                  <td key={column.key || column.label} className="px-3 py-2 text-muted">
                                    —
                                  </td>
                                );
                              }
                              if (entries.length === 1) {
                                return (
                                  <td
                                    key={column.key || column.label}
                                    className="max-w-52 truncate px-3 py-2 text-text"
                                    title={entries[0].value}
                                  >
                                    {entries[0].value}
                                  </td>
                                );
                              }
                              return (
                                <td key={column.key || column.label} className="px-3 py-2">
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setCellView({
                                        paperTitle: group.title,
                                        columnLabel: column.label.trim(),
                                        entries,
                                      })
                                    }
                                    className="text-primary hover:underline"
                                  >
                                    {truncate(entries[0].value, 18)} 等 {entries.length} 条
                                  </button>
                                </td>
                              );
                            })}
                            <td className="whitespace-nowrap px-3 py-2 text-subtext">
                              {verifiedCount}/{group.records.length} 已核实
                            </td>
                          </tr>
                          {expanded && (
                            <tr className="border-b border-border-variant last:border-0 bg-background">
                              <td colSpan={usableColumns.length + 2} className="px-3 py-2">
                                <ObservationTable
                                  records={group.records}
                                  columns={usableColumns}
                                  onOpenSource={(record) => void openSource(record)}
                                />
                              </td>
                            </tr>
                          )}
                        </tbody>
                      );
                    })}
                  </table>
                </div>
              )}

              {selectedRun.status === "done" && records.length === 0 && (
                <p className="rounded-lg border border-border-variant bg-background px-3 py-2 text-xs text-muted">
                  没抽到记录。可以换句话重新生成字段再试，或检查这批论文是否有开放全文。
                </p>
              )}
            </div>
          )}
        </div>
      )}

      {cellView && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
          onClick={() => setCellView(null)}
        >
          <div
            className="flex max-h-[70vh] w-full max-w-2xl flex-col rounded-xl border border-border-variant bg-background shadow-dropdown"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3 border-b border-border-variant px-4 py-3">
              <div className="min-w-0">
                <p className="truncate text-sm font-semibold text-text">
                  {cellView.paperTitle}
                </p>
                <p className="mt-0.5 text-xs text-muted">{cellView.columnLabel}</p>
              </div>
              <button
                type="button"
                onClick={() => setCellView(null)}
                className="text-muted hover:text-text"
                aria-label="关闭"
              >
                <X size={16} />
              </button>
            </div>
            <ul className="min-h-0 flex-1 overflow-y-auto px-4 py-2">
              {cellView.entries.map(({ value, record }) => (
                <li
                  key={record.id}
                  className="flex items-center gap-2 border-b border-border-variant py-2 text-xs last:border-0"
                >
                  <span className="min-w-0 flex-1 text-text">{value}</span>
                  <span className={provenanceChip(record.provenance)}>
                    {provenanceLabel(record.provenance)}
                  </span>
                  {record.page > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        setCellView(null);
                        void openSource(record);
                      }}
                      className="whitespace-nowrap text-primary hover:underline"
                    >
                      第{record.page}页 · 第{record.lineStart}行
                    </button>
                  )}
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}

      {sourceView && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
          onClick={() => setSourceView(null)}
        >
          <div
            className="flex max-h-[80vh] w-full max-w-3xl flex-col rounded-xl border border-border-variant bg-background shadow-dropdown"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3 border-b border-border-variant px-4 py-3">
              <div className="min-w-0">
                <p className="truncate text-sm font-semibold text-text">
                  {sourceView.record.paperTitle}
                </p>
                <p className="mt-0.5 text-xs text-muted">
                  第 {sourceView.record.page} 页 · 第 {sourceView.record.lineStart} 行
                  <span className="ml-2 text-subtext">
                    抽到：{sourceView.record.excerpt || "—"}
                  </span>
                </p>
              </div>
              <button
                type="button"
                onClick={() => setSourceView(null)}
                className="text-muted hover:text-text"
                aria-label="关闭"
              >
                <X size={16} />
              </button>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
              {sourceView.loading ? (
                <p className="text-xs text-muted">读取原文…</p>
              ) : sourceView.source && sourceView.source.lines.length > 0 ? (
                <pre className="whitespace-pre-wrap break-words font-sans text-xs leading-5 text-text">
                  {sourceView.source.lines.map((line, index) => (
                    <span
                      key={index}
                      className={`block px-1 ${
                        index + 1 >= sourceView.record.lineStart &&
                        index + 1 <= Math.max(
                          sourceView.record.lineEnd,
                          sourceView.record.lineStart,
                        )
                          ? "rounded bg-primary-subtle text-primary"
                          : index % 2 === 0
                            ? "bg-background"
                            : ""
                      }`}
                    >
                      <span className="mr-2 inline-block w-7 text-right text-muted">
                        {index + 1}
                      </span>
                      {line || " "}
                    </span>
                  ))}
                </pre>
              ) : (
                <p className="text-xs text-muted">
                  这一页原文没有留存（可能是旧任务）。重新跑一次抽取就能看。
                </p>
              )}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
