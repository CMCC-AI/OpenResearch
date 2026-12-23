import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronRight, Play, Plus, Trash2 } from "lucide-react";
import {
  createExtraction,
  deleteExtraction,
  listExtractionRecords,
  listExtractions,
  type ExtractionColumnDef,
  type ExtractionRecord,
  type ExtractionRun,
} from "../api";

interface ExtractionPanelProps {
  ownerKey: string;
  query: string;
  paperCount: number;
  snapshotId: string;
  llmConfigured: boolean;
  /** 发起抽取前确保当前检索快照已落库，返回快照 id。 */
  ensureSnapshotSaved: () => Promise<string>;
}

const DEFAULT_COLUMNS: ExtractionColumnDef[] = [
  { key: "sample", label: "样品" },
  { key: "value", label: "数值" },
  { key: "unit", label: "单位" },
  { key: "medium", label: "介质" },
  { key: "method", label: "采样方法" },
  { key: "technique", label: "检测技术" },
];

const STATUS_LABEL: Record<ExtractionRun["status"], string> = {
  pending: "等待中",
  running: "抽取中",
  done: "完成",
  failed: "失败",
};

function statusChip(status: ExtractionRun["status"]) {
  const palette: Record<ExtractionRun["status"], string> = {
    pending: "bg-surface text-subtext",
    running: "bg-primary-subtle text-primary",
    done: "bg-primary-subtle text-primary",
    failed: "bg-accent-red-subtle text-accent-red",
  };
  return `inline-flex items-center rounded px-1.5 py-0.5 text-xs ${palette[status]}`;
}

function verifyChip(status: ExtractionRecord["verifyStatus"]) {
  return status === "verified"
    ? "inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs bg-primary-subtle text-primary"
    : "inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs bg-accent-red-subtle text-accent-red";
}

export function ExtractionPanel({
  ownerKey,
  query,
  paperCount,
  snapshotId,
  llmConfigured,
  ensureSnapshotSaved,
}: ExtractionPanelProps) {
  const [open, setOpen] = useState(false);
  const [columns, setColumns] = useState<ExtractionColumnDef[]>(DEFAULT_COLUMNS);
  const [runs, setRuns] = useState<ExtractionRun[]>([]);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [records, setRecords] = useState<ExtractionRecord[]>([]);
  const [creating, setCreating] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const pollTimer = useRef<number | null>(null);

  const snapshotRuns = useMemo(
    () =>
      runs
        .filter((run) => run.discoverHistoryId === snapshotId)
        .sort((a, b) => b.updatedAt - a.updatedAt),
    [runs, snapshotId],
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

  const selectedRun = snapshotRuns.find((run) => run.id === selectedRunId) ?? null;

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
    if (!open || !selectedRun) {
      setRecords([]);
      return;
    }
    if (selectedRun.status !== "done") {
      setRecords([]);
      return;
    }
    const controller = new AbortController();
    listExtractionRecords(ownerKey, selectedRun.id, controller.signal)
      .then(setRecords)
      .catch(() => setRecords([]));
    return () => controller.abort();
  }, [open, selectedRun, ownerKey]);

  // 任务状态从运行中翻成完成时，主动拉一次记录。
  useEffect(() => {
    if (!open || !selectedRun) return;
    if (selectedRun.status !== "done") return;
    const controller = new AbortController();
    listExtractionRecords(ownerKey, selectedRun.id, controller.signal)
      .then(setRecords)
      .catch(() => undefined);
    return () => controller.abort();
  }, [open, selectedRun?.status, selectedRun?.id, ownerKey]);

  const handleCreate = async () => {
    setNotice(null);
    setCreating(true);
    try {
      const historyId = await ensureSnapshotSaved();
      const run = await createExtraction(
        ownerKey,
        historyId,
        query.trim(),
        columns.filter((col) => col.key.trim() && col.label.trim()),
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
            把这批论文里的具体数值抽成一张表，每条都能对回原文
          </span>
        </div>
        {snapshotRuns.length > 0 && (
          <span className={statusChip(snapshotRuns[0].status)}>
            {STATUS_LABEL[snapshotRuns[0].status]}
          </span>
        )}
      </button>

      {open && (
        <div className="border-t border-border-variant px-4 py-3">
          {!llmConfigured && (
            <p className="mb-3 rounded-lg bg-accent-red-subtle px-3 py-2 text-xs text-accent-red">
              还没配置研究简报模型，抽不了。先到「设置 → 研究简报」里填好模型再来。
            </p>
          )}

          <div className="flex flex-wrap items-end gap-3">
            <div className="min-w-0 flex-1">
              <p className="mb-1 text-xs text-muted">要抽什么（字段名给你看，key 给系统用）</p>
              <div className="space-y-1.5">
                {columns.map((column, index) => (
                  <div key={index} className="flex items-center gap-2">
                    <input
                      value={column.key}
                      onChange={(event) =>
                        setColumns((cols) =>
                          cols.map((col, i) =>
                            i === index ? { ...col, key: event.target.value } : col,
                          ),
                        )
                      }
                      placeholder="key"
                      className="w-28 rounded-md border border-border-variant bg-background px-2 py-1 font-mono text-xs text-text"
                    />
                    <input
                      value={column.label}
                      onChange={(event) =>
                        setColumns((cols) =>
                          cols.map((col, i) =>
                            i === index ? { ...col, label: event.target.value } : col,
                          ),
                        )
                      }
                      placeholder="显示名"
                      className="w-32 rounded-md border border-border-variant bg-background px-2 py-1 text-xs text-text"
                    />
                    <button
                      type="button"
                      onClick={() =>
                        setColumns((cols) => cols.filter((_, i) => i !== index))
                      }
                      className="text-muted hover:text-accent-red"
                      aria-label="删除字段"
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                ))}
                <button
                  type="button"
                  onClick={() =>
                    setColumns((cols) => [...cols, { key: "", label: "" }])
                  }
                  className="inline-flex items-center gap-1 text-xs text-primary"
                >
                  <Plus size={14} /> 加字段
                </button>
              </div>
            </div>
            <button
              type="button"
              disabled={creating || !llmConfigured || paperCount === 0}
              onClick={() => void handleCreate()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-background disabled:opacity-50"
            >
              <Play size={14} />
              {creating ? "创建中…" : `开始抽取（${paperCount} 篇）`}
            </button>
          </div>

          {notice && (
            <p className="mt-3 rounded-lg bg-accent-red-subtle px-3 py-2 text-xs text-accent-red">
              {notice}
            </p>
          )}

          {snapshotRuns.length > 0 && (
            <div className="mt-4">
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
                          {run.paperCount} 篇 ·{" "}
                          {new Date(run.updatedAt).toLocaleString()}
                        </span>
                      </div>
                      {run.error && (
                        <p className="mt-1 truncate text-accent-red">{run.error}</p>
                      )}
                    </button>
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
            <div className="mt-4">
              <p className="mb-1.5 text-xs text-muted">
                {selectedRun.status === "done"
                  ? `抽出的观测记录（核实 / 未核实见每行状态）`
                  : selectedRun.status === "failed"
                    ? "任务失败，没有记录"
                    : "任务进行中，完成后自动显示…"}
              </p>
              {records.length > 0 && (
                <div className="overflow-x-auto rounded-lg border border-border-variant">
                  <table className="w-full text-xs">
                    <thead>
                      <tr className="border-b border-border-variant text-left text-muted">
                        <th className="px-3 py-2 font-medium">论文</th>
                        <th className="px-3 py-2 font-medium">样品</th>
                        <th className="px-3 py-2 font-medium">数值</th>
                        <th className="px-3 py-2 font-medium">单位</th>
                        <th className="px-3 py-2 font-medium">介质</th>
                        <th className="px-3 py-2 font-medium">方法</th>
                        <th className="px-3 py-2 font-medium">位置</th>
                        <th className="px-3 py-2 font-medium">状态</th>
                        <th className="px-3 py-2 font-medium">原文</th>
                      </tr>
                    </thead>
                    <tbody>
                      {records.map((record) => (
                        <tr
                          key={record.id}
                          className="border-b border-border-variant last:border-0"
                        >
                          <td
                            className="max-w-44 truncate px-3 py-2 text-text"
                            title={record.paperTitle}
                          >
                            {record.paperTitle}
                          </td>
                          <td className="px-3 py-2 text-text">{record.sample || "—"}</td>
                          <td className="px-3 py-2 font-medium text-text">
                            {record.valueRaw || "—"}
                          </td>
                          <td className="px-3 py-2 text-text">{record.unitRaw || "—"}</td>
                          <td className="px-3 py-2 text-text">{record.medium || "—"}</td>
                          <td className="px-3 py-2 text-text">{record.method || "—"}</td>
                          <td className="whitespace-nowrap px-3 py-2 text-subtext">
                            {record.page > 0
                              ? `第${record.page}页 · 第${record.lineStart}行`
                              : "—"}
                          </td>
                          <td className="px-3 py-2">
                            <span className={verifyChip(record.verifyStatus)}>
                              {record.verifyStatus === "verified" ? "已核实" : "未核实"}
                            </span>
                          </td>
                          <td
                            className="max-w-56 truncate px-3 py-2 text-subtext"
                            title={record.excerpt}
                          >
                            {record.excerpt || "—"}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              {selectedRun.status === "done" && records.length === 0 && (
                <p className="rounded-lg border border-border-variant bg-background px-3 py-2 text-xs text-muted">
                  没抽到观测记录。可以换一批字段再试，或检查这批论文是否有开放全文。
                </p>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
