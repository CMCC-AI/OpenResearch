import { useEffect, useState } from "react";
import { AlertTriangle, CheckCircle2, FileCheck2, History, RefreshCw, Save, ShieldCheck } from "lucide-react";
import {
  approveMetabolomicsReview,
  getMetabolomicsReview,
  listMetabolomicsReviews,
  saveMetabolomicsReview,
  validateMetabolomicsReview,
  type MetabolomicsReviewDocument,
  type MetabolomicsReviewSummary,
} from "../api/metabolomics";
import { Button } from "../components/ui";

function ValidationSummary({ value }: { value: Record<string, unknown> }) {
  const errors = Array.isArray(value.errors) ? value.errors.map(String) : [];
  const designIssues = Array.isArray(value.design_issues) ? value.design_issues.map(String) : [];
  const rowErrors = Array.isArray(value.row_errors)
    ? (value.row_errors as { sample_id: string; needs_attention: string }[])
    : [];
  const exclusions = Array.isArray(value.excluded_sample_ids) ? value.excluded_sample_ids.map(String) : [];
  const counts = value.actual_counts as Record<string, number> | undefined;

  return (
    <section className="rounded-xl border border-border-variant bg-surface p-4 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="m-0 text-sm font-semibold text-text">样本校验结果</h3>
        {counts && (
          <span className="text-subtext">
            研究样本 {counts.Sample ?? 0} · QC {counts.QC ?? 0} · Blank {counts.Blank ?? 0} · 排除 {exclusions.length}
          </span>
        )}
      </div>

      {!errors.length && !rowErrors.length && !designIssues.length ? (
        <p className="m-0 mt-2 flex items-center gap-1.5 text-accent-green">
          <CheckCircle2 size={14} aria-hidden="true" />
          <span>字段与研究设计基础检查通过，请核对具体分组后签字批准。</span>
        </p>
      ) : (
        <div className="mt-2.5 space-y-2 text-accent-red">
          {errors.length > 0 && (
            <div>
              <div className="font-semibold">需要修正的问题</div>
              <ul className="m-0 mt-1 list-disc space-y-0.5 ps-4">
                {errors.map((item, idx) => (
                  <li key={idx}>{item}</li>
                ))}
              </ul>
            </div>
          )}
          {rowErrors.length > 0 && (
            <div>
              <div className="font-semibold">存在字段问题的样本（{rowErrors.length} 个）</div>
              <ul className="m-0 mt-1 list-disc space-y-0.5 ps-4">
                {rowErrors.slice(0, 15).map((item, idx) => (
                  <li key={idx}>
                    {item.sample_id}：{item.needs_attention}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {designIssues.length > 0 && (
            <div>
              <div className="font-semibold">研究设计核对项</div>
              <ul className="m-0 mt-1 list-disc space-y-0.5 ps-4">
                {designIssues.map((item, idx) => (
                  <li key={idx}>{item}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      {exclusions.length > 0 && (
        <p className="m-0 mt-2 text-subtext">待确认排除：{exclusions.join("、")}</p>
      )}
    </section>
  );
}

function CellEditor({
  column,
  value,
  onChange,
}: {
  column: string;
  value: string;
  onChange: (value: string) => void;
}) {
  const choices =
    column === "include" || column === "compound_representative"
      ? ["", "true", "false"]
      : column === "mapping_status"
        ? ["pending", "unmatched", "ambiguous", "rejected", "excluded", "approved"]
        : column === "review_status"
          ? ["needs_review", "pending", "ambiguous", "rejected", "excluded", "approved"]
          : column === "stance"
            ? ["supports", "contradicts", "uncertain"]
            : column === "expected_direction"
              ? ["up", "down", "any", "not_applicable"]
              : null;

  if (choices) {
    return (
      <select
        aria-label={column}
        value={choices.includes(value.toLowerCase()) ? value.toLowerCase() : value}
        onChange={(event) => onChange(event.target.value)}
        className="w-full min-w-24 rounded-md border border-border-variant bg-background px-2 py-1 text-xs text-text focus:border-primary focus:outline-none"
      >
        {!choices.includes(value.toLowerCase()) && <option value={value}>{value}</option>}
        {choices.map((item) => (
          <option key={item} value={item} disabled={item === "approved"}>
            {item || "未填写"}
          </option>
        ))}
      </select>
    );
  }

  return (
    <input
      aria-label={column}
      value={value}
      maxLength={2000}
      onChange={(event) => onChange(event.target.value)}
      className="w-full min-w-28 rounded-md border border-border-variant bg-background px-2 py-1 text-xs text-text focus:border-primary focus:outline-none"
    />
  );
}

export function MetabolomicsReviewPanel({
  projectId,
  hasSession,
  onApprovedOrChanged,
}: {
  projectId: string;
  hasSession: boolean;
  onApprovedOrChanged: () => void;
}) {
  const [items, setItems] = useState<MetabolomicsReviewSummary[]>([]);
  const [selectedId, setSelectedId] = useState("");
  const [loadingList, setLoadingList] = useState(true);
  const [listError, setListError] = useState("");

  const loadList = async (signal?: AbortSignal) => {
    setLoadingList(true);
    setListError("");
    try {
      const rows = await listMetabolomicsReviews(projectId, signal);
      setItems(rows);
      setSelectedId((prev) => {
        if (prev && rows.some((r) => r.id === prev)) return prev;
        const firstPending = rows.find((r) => !r.alreadyApproved && r.pendingCount > 0);
        return firstPending?.id ?? rows[0]?.id ?? "";
      });
    } catch (cause) {
      if (!(cause instanceof Error && cause.name === "AbortError")) {
        setListError(cause instanceof Error ? cause.message : "加载科研审核列表失败");
      }
    } finally {
      setLoadingList(false);
    }
  };

  useEffect(() => {
    const controller = new AbortController();
    void loadList(controller.signal);
    return () => controller.abort();
  }, [projectId]);

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border-variant bg-surface px-4 py-3">
        <div>
          <h2 className="m-0 text-sm font-semibold text-text">科研表格人工审核门禁（SHA-256 并发锁）</h2>
          <p className="m-0 mt-0.5 text-xs text-subtext">
            样本分组、KEGG 通路映射与特征身份映射必须经研究者核对并签字；统计数值列与原始来源保持只读。
          </p>
        </div>
        <Button size="small" variant="default" onClick={() => void loadList()}>
          <RefreshCw size={13} />
          刷新审核表
        </Button>
      </div>

      {loadingList && <p className="m-0 text-sm text-subtext">正在检索当前项目的可审核表格…</p>}
      {listError && (
        <div className="rounded-xl border border-accent-red/30 bg-accent-red-subtle px-4 py-3 text-xs text-accent-red">
          {listError}
        </div>
      )}

      {!loadingList && items.length === 0 && (
        <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-border-variant bg-surface/50 px-6 py-12 text-center">
          <FileCheck2 size={32} className="text-muted" aria-hidden="true" />
          <h3 className="m-0 mt-3 text-base font-medium text-text">暂无待审核的科研表格</h3>
          <p className="m-0 mt-1.5 max-w-md text-xs leading-relaxed text-subtext">
            在“AI 编排”或“数据挂载”中生成样本分组草稿（sample_metadata.csv）、KEGG 通路映射表或身份审核表后，会在此自动出现。
          </p>
        </div>
      )}

      {items.length > 0 && (
        <div className="flex flex-col gap-4">
          <div className="flex flex-wrap items-center gap-2">
            {items.map((item) => {
              const active = item.id === selectedId;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setSelectedId(item.id)}
                  className={`flex cursor-pointer items-center gap-2 rounded-xl border px-3.5 py-2 text-left text-xs transition-colors ${
                    active
                      ? "border-primary bg-primary-subtle text-text"
                      : "border-border-variant bg-background text-subtext hover:border-border-strong hover:text-text"
                  }`}
                >
                  <span className="font-semibold">{item.title}</span>
                  <span className="text-muted">· {item.name}（{item.total} 行）</span>
                  {item.alreadyApproved ? (
                    <span className="rounded-full bg-accent-green-subtle px-2 py-0.5 font-medium text-accent-green">
                      已批准
                    </span>
                  ) : item.pendingCount > 0 ? (
                    <span className="rounded-full bg-accent-amber-subtle px-2 py-0.5 font-medium text-accent-amber">
                      待审核 {item.pendingCount}
                    </span>
                  ) : (
                    <span className="rounded-full bg-surface px-2 py-0.5 font-medium text-muted">
                      暂无候选
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          {selectedId && (
            <ReviewTableEditor
              key={`${projectId}:${selectedId}`}
              projectId={projectId}
              fileId={selectedId}
              hasSession={hasSession}
              onChanged={() => {
                void loadList();
                onApprovedOrChanged();
              }}
            />
          )}
        </div>
      )}
    </div>
  );
}

function ReviewTableEditor({
  projectId,
  fileId,
  hasSession,
  onChanged,
}: {
  projectId: string;
  fileId: string;
  hasSession: boolean;
  onChanged: () => void;
}) {
  const [doc, setDoc] = useState<MetabolomicsReviewDocument | null>(null);
  const [offset, setOffset] = useState(0);
  const [edits, setEdits] = useState<Record<number, Record<string, string>>>({});
  const [selectedRows, setSelectedRows] = useState<Set<number>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [reviewer, setReviewer] = useState("");
  const [evidence, setEvidence] = useState("");
  const [acknowledged, setAcknowledged] = useState(false);
  const [resumeSession, setResumeSession] = useState(true);
  const [design, setDesign] = useState("");
  const [groups, setGroups] = useState("");
  const [exclusions, setExclusions] = useState("");
  const [allowIncomplete, setAllowIncomplete] = useState(false);
  const [incompleteReason, setIncompleteReason] = useState("");
  const [overwrite, setOverwrite] = useState(false);
  const [excludeUnmatched, setExcludeUnmatched] = useState(false);
  const [statusFilter, setStatusFilter] = useState<"all" | "pending" | "approved" | "excluded">("all");

  const dirty = Object.keys(edits).length > 0;
  const validCandidateRows = doc?.validCandidateRows ?? [];
  const statusColumnIndex = doc
    ? doc.columns.indexOf(doc.kind === "pathway" ? "mapping_status" : "review_status")
    : -1;
  const visibleRows = doc
    ? doc.rows
        .map((row, idx) => ({ row, rowIndex: offset + idx }))
        .filter(({ row }) => {
          if (doc.kind === "metadata" || statusFilter === "all" || statusColumnIndex < 0) return true;
          const st = (row[statusColumnIndex] ?? "").trim().toLowerCase();
          if (statusFilter === "approved") return st === "approved";
          if (statusFilter === "excluded") return st === "excluded" || st === "rejected";
          return st !== "approved" && st !== "excluded" && st !== "rejected";
        })
    : [];

  useEffect(() => {
    setExcludeUnmatched(doc?.kind === "pathway");
  }, [doc?.id, doc?.kind]);

  useEffect(() => {
    const controller = new AbortController();
    setError("");
    setDoc(null);
    getMetabolomicsReview(projectId, fileId, offset, 50, controller.signal)
      .then(setDoc)
      .catch((cause) => {
        if (!(cause instanceof Error && cause.name === "AbortError")) {
          setError(cause instanceof Error ? cause.message : "读取审核表失败");
        }
      });
    return () => controller.abort();
  }, [projectId, fileId, offset]);

  const reload = async () => {
    setEdits({});
    setError("");
    setDoc(await getMetabolomicsReview(projectId, fileId, offset, 50));
  };

  const updateCell = (row: number, column: string, value: string) => {
    setEdits((current) => ({ ...current, [row]: { ...current[row], [column]: value } }));
    setAcknowledged(false);
    setNotice("");
  };

  const runAction = async (kind: "save" | "validate" | "approve") => {
    if (!doc || busy) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      let next: MetabolomicsReviewDocument & { resumeError?: string | null };
      if (kind === "save") {
        next = await saveMetabolomicsReview(
          projectId,
          fileId,
          doc.sha256,
          Object.entries(edits).map(([row, changes]) => ({ row: Number(row), changes })),
        );
      } else if (kind === "validate") {
        next = await validateMetabolomicsReview(projectId, fileId, doc.sha256);
      } else {
        if (doc.kind === "metadata" && allowIncomplete && !incompleteReason.trim()) {
          setError("已勾选「经核对，接受校验报告列出的不完整实验设计」，请先在下方的「实际科研理由」输入框填写说明后再签字。");
          setBusy(false);
          return;
        }
        next = await approveMetabolomicsReview(projectId, fileId, {
          sha256: doc.sha256,
          reviewer,
          evidence,
          selectedRows: [...selectedRows],
          resumeSession: hasSession && resumeSession,
          options:
            doc.kind === "metadata"
              ? {
                  ...(design ? { analysis_design: design } : {}),
                  ...(groups.trim() ? { groups: groups.split(/[,，]/).map((s) => s.trim()).filter(Boolean) } : {}),
                  confirmed_exclusions: exclusions.split(/[,，\n]/).map((s) => s.trim()).filter(Boolean),
                  allow_incomplete: allowIncomplete,
                  incomplete_reason: incompleteReason,
                  overwrite,
                }
              : {
                  exclude_unmatched: excludeUnmatched,
                },
        });
      }
      setEdits({});
      setSelectedRows(new Set());
      setAcknowledged(false);
      setDoc(next);
      setNotice(
        next.resumeError
          ? `${next.message || "已更新"}（自动唤醒底层会话失败：${next.resumeError}）`
          : next.message || "已完成保存并更新版本指纹。",
      );
      onChanged();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "审核操作失败");
    } finally {
      setBusy(false);
    }
  };

  if (!doc && !error) {
    return <p className="m-0 text-sm text-subtext">正在加载审核表格内容…</p>;
  }

  return (
    <div className="flex flex-col gap-4 rounded-2xl border border-border-variant bg-background p-5">
      {error && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-accent-red/30 bg-accent-red-subtle px-4 py-2.5 text-xs text-accent-red">
          <div className="flex items-center gap-2">
            <AlertTriangle size={14} aria-hidden="true" />
            <span>{error}</span>
          </div>
          <Button size="small" variant="default" disabled={busy} onClick={() => void reload()}>
            重新读取（放弃未保存修改）
          </Button>
        </div>
      )}

      {doc && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-divider-faint pb-3">
            <div>
              <div className="flex items-center gap-2">
                <strong className="text-sm text-text">{doc.title}</strong>
                <span className="rounded-md bg-surface px-2 py-0.5 font-mono text-xs text-subtext">
                  {doc.sha256.slice(0, 12)}
                </span>
              </div>
              <p className="m-0 mt-1 text-xs text-subtext">
                {doc.path} · 共 {doc.total} 行 · 修改已批准的行会重置该行审核状态并留存备份
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button size="small" variant="default" disabled={busy || !dirty} onClick={() => void runAction("save")}>
                <Save size={13} />
                {dirty ? "保存草稿*" : "保存草稿"}
              </Button>
              {doc.kind === "metadata" && (
                <Button size="small" variant="default" disabled={busy || dirty} onClick={() => void runAction("validate")}>
                  <RefreshCw size={13} />
                  重新校验
                </Button>
              )}
            </div>
          </div>

          {doc.kind !== "metadata" && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border-variant bg-surface/60 px-3 py-2 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                <div className="flex items-center gap-1" role="group" aria-label="审核状态筛选">
                  {(
                    [
                      { id: "all", label: "全部" },
                      { id: "pending", label: "待审核" },
                      { id: "approved", label: "已批准" },
                      { id: "excluded", label: "已排除" },
                    ] as const
                  ).map((tab) => (
                    <button
                      key={tab.id}
                      type="button"
                      onClick={() => setStatusFilter(tab.id)}
                      aria-pressed={statusFilter === tab.id}
                      className={`cursor-pointer rounded-full border px-2 py-0.5 text-xs transition-colors ${
                        statusFilter === tab.id
                          ? "border-primary bg-primary-subtle font-medium text-text"
                          : "border-border-variant bg-background text-subtext hover:text-text"
                      }`}
                    >
                      {tab.label}
                    </button>
                  ))}
                </div>
                <label className="inline-flex cursor-pointer items-center gap-2 font-medium text-text">
                  <input
                    type="checkbox"
                    checked={doc.rows.length > 0 && doc.rows.every((_, idx) => selectedRows.has(offset + idx))}
                    onChange={(event) => {
                      setSelectedRows((current) => {
                        const next = new Set(current);
                        doc.rows.forEach((_, idx) => {
                          if (event.target.checked) next.add(offset + idx);
                          else next.delete(offset + idx);
                        });
                        return next;
                      });
                      setAcknowledged(false);
                    }}
                  />
                  <span>全选本页待批准映射行（当前已选 {selectedRows.size} 行）</span>
                </label>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {validCandidateRows.length > 0 && (
                  <Button
                    size="small"
                    variant="default"
                    disabled={busy}
                    onClick={() => {
                      setSelectedRows(new Set(validCandidateRows));
                      setAcknowledged(false);
                    }}
                  >
                    全选全表有效候选（{validCandidateRows.length} 行）
                  </Button>
                )}
                {selectedRows.size > 0 && (
                  <Button
                    size="small"
                    variant="default"
                    disabled={busy}
                    onClick={() => {
                      setSelectedRows(new Set());
                      setAcknowledged(false);
                    }}
                  >
                    清空选择
                  </Button>
                )}
              </div>
            </div>
          )}

          <div className="max-h-96 overflow-auto rounded-xl border border-border-variant">
            <table className="w-full border-collapse text-left text-xs">
              <thead className="sticky top-0 bg-surface text-subtext">
                <tr>
                  {doc.kind !== "metadata" && <th className="border-b border-border-variant px-2.5 py-2">批准</th>}
                  <th className="border-b border-border-variant px-2.5 py-2">行</th>
                  {doc.columns.map((column) => (
                    <th key={column} className="whitespace-nowrap border-b border-border-variant px-2.5 py-2 font-medium">
                      <span>{column}</span>
                      {!doc.editableColumns.includes(column) && (
                        <span className="ms-1 rounded bg-background px-1 py-0.5 text-muted">只读</span>
                      )}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-divider-faint">
                {visibleRows.map(({ row, rowIndex }) => (
                    <tr key={rowIndex} className="hover:bg-surface/40">
                      {doc.kind !== "metadata" && (
                        <td className="px-2.5 py-1.5">
                          <input
                            type="checkbox"
                            aria-label={`选择第 ${rowIndex + 1} 行`}
                            checked={selectedRows.has(rowIndex)}
                            onChange={(event) => {
                              setSelectedRows((current) => {
                                const next = new Set(current);
                                if (event.target.checked) next.add(rowIndex);
                                else next.delete(rowIndex);
                                return next;
                              });
                              setAcknowledged(false);
                            }}
                          />
                        </td>
                      )}
                      <td className="px-2.5 py-1.5 tabular-nums text-muted">{rowIndex + 1}</td>
                      {doc.columns.map((column, cellIdx) => (
                        <td key={column} className="px-2 py-1.5">
                          {doc.editableColumns.includes(column) ? (
                            <CellEditor
                              column={column}
                              value={edits[rowIndex]?.[column] ?? row[cellIdx]}
                              onChange={(val) => updateCell(rowIndex, column, val)}
                            />
                          ) : column === "evidence_text" || column === "source_locator" ? (
                            <span className="block max-w-sm whitespace-normal break-words leading-relaxed text-subtext">
                              {row[cellIdx]}
                            </span>
                          ) : (
                            <span className="block max-w-48 truncate text-subtext" title={row[cellIdx]}>
                              {row[cellIdx]}
                            </span>
                          )}
                        </td>
                      ))}
                    </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-subtext">
            <span>
              显示第 {doc.total ? offset + 1 : 0}–{Math.min(offset + doc.limit, doc.total)} 行，共 {doc.total} 行
            </span>
            <div className="flex items-center gap-2">
              <Button size="small" variant="default" disabled={busy || dirty || offset === 0} onClick={() => setOffset(Math.max(0, offset - 50))}>
                上一页
              </Button>
              <Button size="small" variant="default" disabled={busy || dirty || offset + 50 >= doc.total} onClick={() => setOffset(offset + 50)}>
                下一页
              </Button>
            </div>
          </div>

          {notice && (
            <p role="status" className="m-0 rounded-lg bg-accent-green-subtle px-3 py-2 text-xs text-accent-green">
              {notice}
            </p>
          )}

          {doc.validation && <ValidationSummary value={doc.validation} />}

          {doc.total === 0 ? (
            <div className="rounded-xl border border-dashed border-border-variant bg-surface/50 px-4 py-3 text-xs text-subtext">
              当前审核表暂无候选记录（0 行），无需签字；待上游分析步骤提取出候选记录后，将自动出现在此供审阅与批准。
            </div>
          ) : (
            <section className="flex flex-col gap-3 rounded-xl border border-border-variant bg-surface p-4">
            <div className="flex items-center gap-2">
              <ShieldCheck size={16} className="text-primary" aria-hidden="true" />
              <h3 className="m-0 text-sm font-semibold text-text">
                {doc.kind === "metadata" ? "签字批准整份样本分组表" : "签字批准所选映射行"}
              </h3>
            </div>
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              <label className="flex flex-col gap-1 text-xs font-medium text-text">
                <span>实际审核人</span>
                <input
                  value={reviewer}
                  maxLength={200}
                  placeholder="请输入科研审核人姓名"
                  onChange={(e) => {
                    setReviewer(e.target.value);
                    setAcknowledged(false);
                  }}
                  className="rounded-lg border border-border-variant bg-background px-3 py-2 text-xs text-text focus:border-primary focus:outline-none"
                />
              </label>
              <label className="flex flex-col gap-1 text-xs font-medium text-text">
                <span>审核依据（实验记录 / 谱图 / 文献依据）</span>
                <input
                  value={evidence}
                  maxLength={2000}
                  placeholder="例如：已核对正负离子采样顺序、QC 重复及分组命名"
                  onChange={(e) => {
                    setEvidence(e.target.value);
                    setAcknowledged(false);
                  }}
                  className="rounded-lg border border-border-variant bg-background px-3 py-2 text-xs text-text focus:border-primary focus:outline-none"
                />
              </label>
            </div>

            {doc.kind === "metadata" && (
              <details className="rounded-lg border border-border-variant bg-background p-3 text-xs">
                <summary className="cursor-pointer font-medium text-text">研究设计、排除样本名单与重审选项</summary>
                <div className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-2">
                  <label className="flex flex-col gap-1 text-subtext">
                    <span>研究设计（留空沿用草稿）</span>
                    <select
                      value={design}
                      onChange={(e) => {
                        setDesign(e.target.value);
                        setAcknowledged(false);
                      }}
                      className="rounded-lg border border-border-variant bg-surface px-2.5 py-1.5 text-text"
                    >
                      <option value="">沿用草稿</option>
                      <option value="independent">独立组（independent）</option>
                      <option value="paired">配对（paired）</option>
                      <option value="repeated_measures">三时间点重复测量（repeated_measures）</option>
                    </select>
                  </label>
                  <label className="flex flex-col gap-1 text-subtext">
                    <span>有序分组（逗号分隔；留空沿用草稿）</span>
                    <input
                      value={groups}
                      placeholder="例如：Control, Low, High"
                      onChange={(e) => {
                        setGroups(e.target.value);
                        setAcknowledged(false);
                      }}
                      className="rounded-lg border border-border-variant bg-surface px-2.5 py-1.5 text-text"
                    />
                  </label>
                </div>
                <label className="mt-3 flex flex-col gap-1 text-subtext">
                  <span>明确确认的排除样本（逗号分隔，须包含所有待排除样本）</span>
                  <div className="flex gap-2">
                    <input
                      value={exclusions}
                      onChange={(e) => {
                        setExclusions(e.target.value);
                        setAcknowledged(false);
                      }}
                      className="flex-1 rounded-lg border border-border-variant bg-surface px-2.5 py-1.5 text-text"
                    />
                    {Array.isArray(doc.validation?.excluded_sample_ids) &&
                      (doc.validation!.excluded_sample_ids as string[]).length > 0 && (
                        <Button
                          size="small"
                          variant="default"
                          onClick={() => {
                            setExclusions((doc.validation!.excluded_sample_ids as string[]).join(", "));
                            setAcknowledged(false);
                          }}
                        >
                          载入待排除名单
                        </Button>
                      )}
                  </div>
                </label>
                <div className="mt-3 space-y-2">
                  <label className="flex cursor-pointer items-center gap-2 text-subtext">
                    <input
                      type="checkbox"
                      checked={allowIncomplete}
                      onChange={(e) => {
                        setAllowIncomplete(e.target.checked);
                        setAcknowledged(false);
                      }}
                    />
                    <span>经核对，接受校验报告列出的不完整实验设计</span>
                  </label>
                  {allowIncomplete && (
                    <div className="space-y-1">
                      <input
                        value={incompleteReason}
                        placeholder="请填写接受不完整设计的实际科研理由（必填）"
                        onChange={(e) => {
                          setIncompleteReason(e.target.value);
                          setAcknowledged(false);
                        }}
                        className={`w-full rounded-lg border bg-surface px-2.5 py-1.5 text-text focus:outline-none ${
                          incompleteReason.trim()
                            ? "border-border-variant focus:border-primary"
                            : "border-accent-amber focus:border-accent-amber"
                        }`}
                      />
                      {!incompleteReason.trim() && (
                        <p className="m-0 text-xs text-accent-amber">
                          请填写一句实际科研理由（例如：缺失组合为实际失访或未采集），否则无法签字批准。
                        </p>
                      )}
                    </div>
                  )}
                  {doc.alreadyApproved && (
                    <label className="flex cursor-pointer items-center gap-2 text-accent-amber">
                      <input
                        type="checkbox"
                        checked={overwrite}
                        onChange={(e) => {
                          setOverwrite(e.target.checked);
                          setAcknowledged(false);
                        }}
                      />
                      <span>明确重新审核并覆盖已发布的批准表</span>
                    </label>
                  )}
                </div>
              </details>
            )}

            <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
              <div className="flex flex-col gap-1.5 text-xs">
                {doc.kind !== "metadata" && (
                  <label className="inline-flex cursor-pointer items-center gap-2 text-subtext">
                    <input
                      type="checkbox"
                      checked={excludeUnmatched}
                      onChange={(e) => {
                        setExcludeUnmatched(e.target.checked);
                        setAcknowledged(false);
                      }}
                    />
                    <span>同时将其余未选中/未匹配行标记为 excluded，以便完成本表审结</span>
                  </label>
                )}
                <label className="inline-flex cursor-pointer items-center gap-2 text-text">
                  <input
                    type="checkbox"
                    checked={acknowledged}
                    onChange={(e) => setAcknowledged(e.target.checked)}
                  />
                  <span>
                    我已核对{doc.kind === "metadata" ? "整份样本分组、重复关系与排除名单" : "所选行的身份与映射依据"}
                  </span>
                </label>
                {hasSession && (
                  <label className="inline-flex cursor-pointer items-center gap-2 text-subtext">
                    <input
                      type="checkbox"
                      checked={resumeSession}
                      onChange={(e) => setResumeSession(e.target.checked)}
                    />
                    <span>批准后自动唤醒 MobileSci 执行引擎继续后续步骤</span>
                  </label>
                )}
              </div>
              <Button
                variant="primary"
                disabled={
                  busy ||
                  dirty ||
                  !acknowledged ||
                  !reviewer.trim() ||
                  !evidence.trim() ||
                  (doc.kind !== "metadata" && !selectedRows.size && !excludeUnmatched) ||
                  (doc.kind === "metadata" && doc.alreadyApproved && !overwrite)
                }
                onClick={() => void runAction("approve")}
              >
                {busy
                  ? "正在提交…"
                  : doc.kind === "metadata"
                    ? "签字批准分组表"
                    : selectedRows.size > 0
                      ? `批准所选 ${selectedRows.size} 行${excludeUnmatched ? "并排除其余未匹配行" : ""}`
                      : "仅排除其余未匹配行并完成审核"}
              </Button>
            </div>
          </section>
          )}

          {doc.audit.length > 0 && (
            <details className="rounded-xl border border-border-variant bg-surface/50 px-4 py-3 text-xs">
              <summary className="flex cursor-pointer items-center gap-1.5 font-medium text-subtext">
                <History size={13} aria-hidden="true" />
                <span>审计修订记录（最近 {doc.audit.length} 条）</span>
              </summary>
              <div className="mt-2.5 space-y-2">
                {doc.audit.map((item) => (
                  <div key={item.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-divider-faint bg-background px-3 py-2">
                    <div>
                      <span className="font-medium text-text">{item.action}</span>
                      <span className="ms-2 text-subtext">{item.reviewer || "草稿编辑"}</span>
                    </div>
                    <span className="font-mono text-muted">
                      {item.beforeSha256.slice(0, 8)} → {item.afterSha256.slice(0, 8)} · {item.backupPath}
                    </span>
                  </div>
                ))}
              </div>
            </details>
          )}
        </>
      )}
    </div>
  );
}
