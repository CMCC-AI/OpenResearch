import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { getWorkspaceGeneration, subscribeWorkspace } from "../queries/client";
import { useLocale } from "../locale";
import { m } from "../paraglide/messages.js";
import type { MaterialPackage } from "../materialReader";
import { exclusionLabels, loadMaterialCoverage, type CoverageGroup, type MaterialCoverage } from "../materialReadCoverage";
import { useReadOnlyWorkspace } from "./ReadOnlyWorkspace";
import { Button, Spinner } from "./ui";

const pageSize = 25;
export function MaterialReadCoverage({ material, sessionId }: { material: MaterialPackage; sessionId?: string }) {
  const locale = useLocale();
  const readOnly = useReadOnlyWorkspace();
  const generation = useSyncExternalStore(subscribeWorkspace, getWorkspaceGeneration);
  const [source, setSource] = useState("");
  const [currentOnly, setCurrentOnly] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [page, setPage] = useState(0);
  const [result, setResult] = useState<{ key: string; value?: MaterialCoverage; error?: string } | null>(null);
  const materialVersion = useMemo(() => JSON.stringify(material.files.map(file => [file.id, file.path, file.sha256, file.format])), [material.files]);
  const filteredSession = currentOnly && !readOnly ? sessionId : undefined;
  const key = JSON.stringify([material.id, materialVersion, source, filteredSession, generation, readOnly?.caseId, attempt]);
  useEffect(() => {
    const controller = new AbortController();
    let disposed = false;
    setPage(0);
    void loadMaterialCoverage(material, { source: source || undefined, session: filteredSession }, controller.signal)
      .then(value => { if (!disposed) setResult({ key, value }); })
      .catch(error => { if (!disposed) setResult({ key, error: error instanceof Error ? error.message : String(error) }); });
    return () => { disposed = true; controller.abort(); };
  }, [key, material, source, filteredSession]);
  const active = result?.key === key ? result : null;
  const value = active?.value;
  const groups = value?.coverage.groups ?? [];
  const lastPage = Math.max(0, Math.ceil(groups.length / pageSize) - 1);
  const currentPage = Math.min(page, lastPage);
  return <section aria-label={m.mat_cov_aria()} className="flex h-full min-h-0 flex-col">
    <div className="min-h-0 flex-1 overflow-auto">
      <div className="flex flex-col gap-2 border-b border-border p-3 text-xs text-subtext">
        <p className="m-0">{m.mat_cov_note()}</p>
        <div className="flex flex-wrap items-center gap-2">
          <label className="flex min-w-0 flex-1 items-center gap-2">{m.mat_cov_file_label()}<select aria-label={m.mat_cov_file_aria()} className="min-w-0 flex-1 rounded-md border border-border bg-background p-1.5 text-text" value={source} onChange={event => setSource(event.target.value)}><option value="">{m.mat_cov_entire_package()}</option>{material.files.map(file => <option key={file.id} value={file.id}>{file.path}</option>)}</select></label>
          {sessionId && !readOnly && <label className="flex items-center gap-1.5"><input type="checkbox" checked={currentOnly} onChange={event => setCurrentOnly(event.target.checked)} />{m.mat_cov_current_session()}</label>}
          <Button size="small" onClick={() => setAttempt(value => value + 1)}>{readOnly ? m.mat_cov_reload_snapshot() : m.mat_cov_refresh()}</Button>
        </div>
        {readOnly && <p className="m-0">{m.mat_cov_readonly_note()}</p>}
      </div>
      <div className="p-4">
        {!active ? <p role="status" className="flex items-center gap-2 text-sm text-subtext"><Spinner />{m.mat_cov_loading()}</p>
          : active.error ? <div role="alert" className="text-sm text-subtext"><p>{active.error}</p><p>{readOnly ? m.mat_cov_error_readonly() : m.mat_cov_error_live()}{m.mat_cov_error_suffix()}</p><Button size="small" onClick={() => setAttempt(value => value + 1)}>{m.mat_cov_retry()}</Button></div>
            : value && <>
              <p className="mt-0 text-sm text-subtext">{m.mat_cov_summary({ events: value.coverage.consideredEvents, groups: groups.length, time: new Date(value.measuredAt).toLocaleString(locale) })}</p>
              {Object.entries(value.coverage.excluded).length > 0 && <div className="mb-4 rounded-md border border-border p-3 text-xs text-subtext"><p className="mb-1 mt-0">{m.mat_cov_excluded_heading()}</p><ul className="m-0 list-inside list-disc p-0">{Object.entries(value.coverage.excluded).map(([reason, count]) => <li key={reason}>{exclusionLabels[reason]}: {count}</li>)}</ul></div>}
              {!groups.length ? <p role="status" className="text-sm text-subtext">{value.coverage.consideredEvents === 0 ? m.mat_cov_empty_zero() : m.mat_cov_empty_none()}{m.mat_cov_empty_suffix()}</p>
                : <ul className="m-0 list-none space-y-3 p-0">{groups.slice(currentPage * pageSize, (currentPage + 1) * pageSize).map((group, index) => <CoverageRow key={`${currentPage}:${index}`} group={group} />)}</ul>}
            </>}
      </div>
    </div>
    {groups.length > pageSize && <nav aria-label={m.mat_cov_pagination_aria()} className="flex shrink-0 items-center justify-between gap-2 border-t border-border p-3 text-xs text-subtext"><Button size="small" disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>{m.mat_cov_prev_page()}</Button><span>{m.mat_cov_page_info({ page: currentPage + 1, total: lastPage + 1, size: pageSize })}</span><Button size="small" disabled={currentPage === lastPage} onClick={() => setPage(currentPage + 1)}>{m.mat_cov_next_page()}</Button></nav>}
  </section>;
}

export function CoverageRow({ group }: { group: CoverageGroup }) {
  const scope = group.scope;
  const context = scope.taskId ? m.mat_cov_task_ctx({ id: scope.taskId }) : scope.conversationId ? m.mat_cov_conv_ctx({ id: scope.conversationId }) : m.mat_cov_cli_ctx();
  const plan = scope.planVersion == null ? m.mat_cov_plan_none() : scope.planVersion === 0 ? m.mat_cov_plan_zero() : m.mat_cov_plan_ver({ version: scope.planVersion });
  const ranges = group.ranges.map(([first, last]) => first === last ? `${first}` : `${first}–${last}`);
  return <li className="rounded-md border border-border p-3 text-sm">
    <h3 className="mb-1 mt-0 break-words text-sm font-medium">{scope.path} · {scope.source}</h3>
    <p className="my-1 break-all text-xs text-subtext">{context} · {plan}{scope.studyId ? m.mat_cov_study_suffix({ id: scope.studyId }) : ""}</p>
    <p className="my-2">{scope.page == null ? scope.format === "notebook" ? m.mat_cov_view_nb() : m.mat_cov_view_text() : m.mat_cov_view_pdf({ page: scope.page })}{m.mat_cov_lines_covered({ covered: group.coveredLines, total: group.viewTotalLines })}</p>
    {scope.format === "pdf" && <p className="my-1 text-xs text-subtext">{m.mat_cov_pdf_page_only()}</p>}
    <p className="my-1 break-words text-xs text-subtext">{m.mat_cov_line_ranges({ ranges: ranges.slice(0, 6).join(", ") })}{ranges.length > 6 ? m.mat_cov_more_ranges({ count: ranges.length }) : ""}</p>
    <details className="mt-2 text-xs text-subtext"><summary className="cursor-pointer">{m.mat_cov_details()}</summary><dl className="space-y-1 break-all"><div>{m.mat_cov_all_ranges({ ranges: ranges.join(", ") })}</div><div>{m.mat_cite_file_sha({ sha: scope.sha256 })}</div><div>{m.mat_cov_parser({ parser: scope.view.parser })}{scope.view.parserVersion ? ` · ${scope.view.parserVersion}` : ""}</div><div>{m.mat_cov_parsed_view({ rev: scope.view.viewRevision, sha: scope.view.textSha256 })}</div>{scope.view.executableSha256 && <div>{m.mat_cov_tool_sha({ sha: scope.view.executableSha256 })}</div>}<div>{m.mat_cov_producer({ versions: group.producerVersions.join(", ") })}</div>{scope.taskSessionId && <div>{m.mat_cov_task_session({ id: scope.taskSessionId })}</div>}<div>{m.mat_cov_in_plan({ value: scope.inPlanInputs === null ? m.mat_cov_unknown() : scope.inPlanInputs ? m.mat_cov_yes() : m.mat_cov_no() })}</div></dl></details>
  </li>;
}
