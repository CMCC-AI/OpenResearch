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
import { m } from "../paraglide/messages.js";
import { getLocale } from "../paraglide/runtime.js";

function reviewKindTitle(kind: MetabolomicsReviewSummary["kind"], fallback: string): string {
  if (kind === "metadata") return m.meta_rev_kind_metadata();
  if (kind === "pathway") return m.meta_rev_kind_pathway();
  if (kind === "identity") return m.meta_rev_kind_identity();
  if (kind === "knowledge") return m.meta_rev_kind_knowledge();
  return fallback;
}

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
        <h3 className="m-0 text-sm font-semibold text-text">{m.meta_rev_val_title()}</h3>
        {counts && (
          <span className="text-subtext">
            {m.meta_rev_val_counts({
              sample: counts.Sample ?? 0,
              qc: counts.QC ?? 0,
              blank: counts.Blank ?? 0,
              excluded: exclusions.length,
            })}
          </span>
        )}
      </div>

      {!errors.length && !rowErrors.length && !designIssues.length ? (
        <p className="m-0 mt-2 flex items-center gap-1.5 text-accent-green">
          <CheckCircle2 size={14} aria-hidden="true" />
          <span>{m.meta_rev_val_pass()}</span>
        </p>
      ) : (
        <div className="mt-2.5 space-y-2 text-accent-red">
          {errors.length > 0 && (
            <div>
              <div className="font-semibold">{m.meta_rev_val_errors()}</div>
              <ul className="m-0 mt-1 list-disc space-y-0.5 ps-4">
                {errors.map((item, idx) => (
                  <li key={idx}>{item}</li>
                ))}
              </ul>
            </div>
          )}
          {rowErrors.length > 0 && (
            <div>
              <div className="font-semibold">{m.meta_rev_val_row_errors({ count: rowErrors.length })}</div>
              <ul className="m-0 mt-1 list-disc space-y-0.5 ps-4">
                {rowErrors.slice(0, 15).map((item, idx) => (
                  <li key={idx}>
                    {item.sample_id}: {item.needs_attention}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {designIssues.length > 0 && (
            <div>
              <div className="font-semibold">{m.meta_rev_val_design_issues()}</div>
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
        <p className="m-0 mt-2 text-subtext">
          {m.meta_rev_val_exclusions({ items: exclusions.join(getLocale() === "en" ? ", " : "\u3001") })}
        </p>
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
            {item || m.meta_rev_cell_empty()}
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
        setListError(cause instanceof Error ? cause.message : m.meta_rev_list_load_err());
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
          <h2 className="m-0 text-sm font-semibold text-text">{m.meta_rev_header_title()}</h2>
          <p className="m-0 mt-0.5 text-xs text-subtext">
            {m.meta_rev_header_desc()}
          </p>
        </div>
        <Button size="small" variant="default" onClick={() => void loadList()}>
          <RefreshCw size={13} />
          {m.meta_rev_refresh()}
        </Button>
      </div>

      {loadingList && <p className="m-0 text-sm text-subtext">{m.meta_rev_loading_list()}</p>}
      {listError && (
        <div className="rounded-xl border border-accent-red/30 bg-accent-red-subtle px-4 py-3 text-xs text-accent-red">
          {listError}
        </div>
      )}

      {!loadingList && items.length === 0 && (
        <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-border-variant bg-surface/50 px-6 py-12 text-center">
          <FileCheck2 size={32} className="text-muted" aria-hidden="true" />
          <h3 className="m-0 mt-3 text-base font-medium text-text">{m.meta_rev_empty_title()}</h3>
          <p className="m-0 mt-1.5 max-w-md text-xs leading-relaxed text-subtext">
            {m.meta_rev_empty_desc()}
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
                  <span className="font-semibold">{reviewKindTitle(item.kind, item.title)}</span>
                  <span className="text-muted">{m.meta_rev_rows_meta({ name: item.name, total: item.total })}</span>
                  {item.alreadyApproved ? (
                    <span className="rounded-full bg-accent-green-subtle px-2 py-0.5 font-medium text-accent-green">
                      {m.meta_rev_badge_approved()}
                    </span>
                  ) : item.pendingCount > 0 ? (
                    <span className="rounded-full bg-accent-amber-subtle px-2 py-0.5 font-medium text-accent-amber">
                      {m.meta_rev_badge_pending({ count: item.pendingCount })}
                    </span>
                  ) : (
                    <span className="rounded-full bg-surface px-2 py-0.5 font-medium text-muted">
                      {m.meta_rev_badge_none()}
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
          setError(cause instanceof Error ? cause.message : m.meta_rev_doc_read_err());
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
          setError(m.meta_rev_incomplete_err());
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
          ? m.meta_rev_updated_resume_err({ msg: next.message || m.meta_rev_updated_default(), err: next.resumeError })
          : next.message || m.meta_rev_saved_default(),
      );
      onChanged();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : m.meta_rev_action_err());
    } finally {
      setBusy(false);
    }
  };

  if (!doc && !error) {
    return <p className="m-0 text-sm text-subtext">{m.meta_rev_loading_doc()}</p>;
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
            {m.meta_rev_reload_discard()}
          </Button>
        </div>
      )}

      {doc && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-divider-faint pb-3">
            <div>
              <div className="flex items-center gap-2">
                <strong className="text-sm text-text">{reviewKindTitle(doc.kind, doc.title)}</strong>
                <span className="rounded-md bg-surface px-2 py-0.5 font-mono text-xs text-subtext">
                  {doc.sha256.slice(0, 12)}
                </span>
              </div>
              <p className="m-0 mt-1 text-xs text-subtext">
                {m.meta_rev_doc_meta({ path: doc.path, total: doc.total })}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button size="small" variant="default" disabled={busy || !dirty} onClick={() => void runAction("save")}>
                <Save size={13} />
                {dirty ? m.meta_rev_save_dirty() : m.meta_rev_save()}
              </Button>
              {doc.kind === "metadata" && (
                <Button size="small" variant="default" disabled={busy || dirty} onClick={() => void runAction("validate")}>
                  <RefreshCw size={13} />
                  {m.meta_rev_revalidate()}
                </Button>
              )}
            </div>
          </div>

          {doc.kind !== "metadata" && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border-variant bg-surface/60 px-3 py-2 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                <div className="flex items-center gap-1" role="group" aria-label={m.meta_rev_filter_aria()}>
                  {(
                    [
                      { id: "all", label: m.meta_rev_filter_all() },
                      { id: "pending", label: m.meta_rev_filter_pending() },
                      { id: "approved", label: m.meta_rev_filter_approved() },
                      { id: "excluded", label: m.meta_rev_filter_excluded() },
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
                  <span>{m.meta_rev_select_page({ count: selectedRows.size })}</span>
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
                    {m.meta_rev_select_all_valid({ count: validCandidateRows.length })}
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
                    {m.meta_rev_clear_sel()}
                  </Button>
                )}
              </div>
            </div>
          )}

          <div className="max-h-96 overflow-auto rounded-xl border border-border-variant">
            <table className="w-full border-collapse text-left text-xs">
              <thead className="sticky top-0 bg-surface text-subtext">
                <tr>
                  {doc.kind !== "metadata" && <th className="border-b border-border-variant px-2.5 py-2">{m.meta_rev_col_approve()}</th>}
                  <th className="border-b border-border-variant px-2.5 py-2">{m.meta_rev_col_row()}</th>
                  {doc.columns.map((column) => (
                    <th key={column} className="whitespace-nowrap border-b border-border-variant px-2.5 py-2 font-medium">
                      <span>{column}</span>
                      {!doc.editableColumns.includes(column) && (
                        <span className="ms-1 rounded bg-background px-1 py-0.5 text-muted">{m.meta_rev_readonly()}</span>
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
                            aria-label={m.meta_rev_select_row_aria({ row: rowIndex + 1 })}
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
              {m.meta_rev_page_range({
                start: doc.total ? offset + 1 : 0,
                end: Math.min(offset + doc.limit, doc.total),
                total: doc.total,
              })}
            </span>
            <div className="flex items-center gap-2">
              <Button size="small" variant="default" disabled={busy || dirty || offset === 0} onClick={() => setOffset(Math.max(0, offset - 50))}>
                {m.meta_rev_prev_page()}
              </Button>
              <Button size="small" variant="default" disabled={busy || dirty || offset + 50 >= doc.total} onClick={() => setOffset(offset + 50)}>
                {m.meta_rev_next_page()}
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
              {m.meta_rev_zero_rows()}
            </div>
          ) : (
            <section className="flex flex-col gap-3 rounded-xl border border-border-variant bg-surface p-4">
            <div className="flex items-center gap-2">
              <ShieldCheck size={16} className="text-primary" aria-hidden="true" />
              <h3 className="m-0 text-sm font-semibold text-text">
                {doc.kind === "metadata" ? m.meta_rev_sign_meta_title() : m.meta_rev_sign_rows_title()}
              </h3>
            </div>
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              <label className="flex flex-col gap-1 text-xs font-medium text-text">
                <span>{m.meta_rev_reviewer_label()}</span>
                <input
                  value={reviewer}
                  maxLength={200}
                  placeholder={m.meta_rev_reviewer_placeholder()}
                  onChange={(e) => {
                    setReviewer(e.target.value);
                    setAcknowledged(false);
                  }}
                  className="rounded-lg border border-border-variant bg-background px-3 py-2 text-xs text-text focus:border-primary focus:outline-none"
                />
              </label>
              <label className="flex flex-col gap-1 text-xs font-medium text-text">
                <span>{m.meta_rev_evidence_label()}</span>
                <input
                  value={evidence}
                  maxLength={2000}
                  placeholder={m.meta_rev_evidence_placeholder()}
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
                <summary className="cursor-pointer font-medium text-text">{m.meta_rev_options_summary()}</summary>
                <div className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-2">
                  <label className="flex flex-col gap-1 text-subtext">
                    <span>{m.meta_rev_design_label()}</span>
                    <select
                      value={design}
                      onChange={(e) => {
                        setDesign(e.target.value);
                        setAcknowledged(false);
                      }}
                      className="rounded-lg border border-border-variant bg-surface px-2.5 py-1.5 text-text"
                    >
                      <option value="">{m.meta_rev_design_keep()}</option>
                      <option value="independent">{m.meta_rev_design_independent()}</option>
                      <option value="paired">{m.meta_rev_design_paired()}</option>
                      <option value="repeated_measures">{m.meta_rev_design_rm()}</option>
                    </select>
                  </label>
                  <label className="flex flex-col gap-1 text-subtext">
                    <span>{m.meta_rev_groups_label()}</span>
                    <input
                      value={groups}
                      placeholder={m.meta_rev_groups_placeholder()}
                      onChange={(e) => {
                        setGroups(e.target.value);
                        setAcknowledged(false);
                      }}
                      className="rounded-lg border border-border-variant bg-surface px-2.5 py-1.5 text-text"
                    />
                  </label>
                </div>
                <label className="mt-3 flex flex-col gap-1 text-subtext">
                  <span>{m.meta_rev_excl_label()}</span>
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
                          {m.meta_rev_load_excl()}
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
                    <span>{m.meta_rev_accept_incomplete()}</span>
                  </label>
                  {allowIncomplete && (
                    <div className="space-y-1">
                      <input
                        value={incompleteReason}
                        placeholder={m.meta_rev_incomplete_placeholder()}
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
                          {m.meta_rev_incomplete_hint()}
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
                      <span>{m.meta_rev_overwrite()}</span>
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
                    <span>{m.meta_rev_exclude_unmatched()}</span>
                  </label>
                )}
                <label className="inline-flex cursor-pointer items-center gap-2 text-text">
                  <input
                    type="checkbox"
                    checked={acknowledged}
                    onChange={(e) => setAcknowledged(e.target.checked)}
                  />
                  <span>
                    {doc.kind === "metadata" ? m.meta_rev_ack_meta() : m.meta_rev_ack_rows()}
                  </span>
                </label>
                {hasSession && (
                  <label className="inline-flex cursor-pointer items-center gap-2 text-subtext">
                    <input
                      type="checkbox"
                      checked={resumeSession}
                      onChange={(e) => setResumeSession(e.target.checked)}
                    />
                    <span>{m.meta_rev_auto_resume()}</span>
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
                  ? m.meta_rev_submitting()
                  : doc.kind === "metadata"
                    ? m.meta_rev_submit_meta()
                    : selectedRows.size > 0
                      ? excludeUnmatched
                        ? m.meta_rev_submit_rows_excl({ count: selectedRows.size })
                        : m.meta_rev_submit_rows({ count: selectedRows.size })
                      : m.meta_rev_submit_excl_only()}
              </Button>
            </div>
          </section>
          )}

          {doc.audit.length > 0 && (
            <details className="rounded-xl border border-border-variant bg-surface/50 px-4 py-3 text-xs">
              <summary className="flex cursor-pointer items-center gap-1.5 font-medium text-subtext">
                <History size={13} aria-hidden="true" />
                <span>{m.meta_rev_audit_summary({ count: doc.audit.length })}</span>
              </summary>
              <div className="mt-2.5 space-y-2">
                {doc.audit.map((item) => (
                  <div key={item.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-divider-faint bg-background px-3 py-2">
                    <div>
                      <span className="font-medium text-text">{item.action}</span>
                      <span className="ms-2 text-subtext">{item.reviewer || m.meta_rev_audit_draft()}</span>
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
