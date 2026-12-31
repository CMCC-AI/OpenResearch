import { useReadOnlyWorkspace } from "./ReadOnlyWorkspace";
import { lazy, Suspense, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { getResearchStudy, decideResearchGate } from "../api";
import { requestComposerDraft } from "../workflow/conversation";
import { m } from "../paraglide/messages.js";
import { workspaceKey } from "../queries/client";
import { claimSupportLabel, currentDecisions, deliveryGate, expertRoles, isLogicalGate, isTemplatePlanSummary, researchConversationNotices, researchFileSize, researchHasRecords, researchProgress, researchModes, researchWorkflowMode, researchAttention, researchWorkflow, gateNames, type ResearchDecision, type ResearchMode, type ResearchScopeTask } from "../research";
import { Button } from "./ui/Button";
import { IconButton, MenuItem } from "./ui";
import { ResearchStateErrorDialog } from "./ResearchOverviewDialog";
import { Users, Workflow, ArrowRight, CheckCircle2, ChevronDown, CircleDot, XCircle } from "lucide-react";
const ResearchTeamDagDialog = lazy(() => import("./ResearchTeamDag").then((m) => ({ default: m.ResearchTeamDagDialog })));
import { EndResearchControl } from "./EndResearchControl";

export function ResearchPanel({ sessionId, onStartWorkflow, disabled, onOpenSession, placement = "composer", expanded = false, onOpenResearch, active = false, onOpenWorkflow, workflowActive = false, records = true, recordsOpen, onRecordsToggle }: {
  sessionId: string | null; onStartWorkflow?: (mode: ResearchMode) => Promise<void>; disabled: boolean; onOpenSession?: (sessionId: string) => void; placement?: "composer" | "workspace" | "pane" | "conversation" | "records"; expanded?: boolean; onOpenResearch?: () => void; active?: boolean; onOpenWorkflow?: () => void; workflowActive?: boolean;
  /** 对话里是否收着已决定的确认记录；群聊时间线的对话把它挪到右侧栏。 */
  records?: boolean;
  /** `records` 放置下由宿主控制「确认记录」的展开，方便与节点详情互斥。 */
  recordsOpen?: boolean;
  onRecordsToggle?: (open: boolean) => void;
}) {
  const readOnly = useReadOnlyWorkspace();
  const query = useQuery({ queryKey: workspaceKey("researchStudy", sessionId), queryFn: ({ signal }) => getResearchStudy(sessionId!, signal), enabled: Boolean(sessionId), refetchInterval: (query) => ["active", "paused"].includes(query.state.data?.study?.status ?? "") ? 2500 : false });
  const data = query.data;
  const pending = query.isPending;
  const queryError = query.error;
  const [error, setError] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const [dagOpen, setDagOpen] = useState(false);
  const study = data?.study;
  async function act(action: () => Promise<unknown>) {
    setWorking(true); setError(null);
    try { await action(); await query.refetch(); } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setWorking(false); }
  }
  if (placement === "composer" && pending) return <p className="text-sm text-subtext py-2">{m.rpanel_loading_mode()}</p>;
  if (placement === "composer" && queryError) return <div role="alert" className="text-sm text-accent-red py-2">{m.rpanel_status_failed({ error: queryError.message })}<Button onClick={() => void query.refetch()}>{m.app_retry()}</Button></div>;
  const plan = study?.plans.at(-1);
  const progress = study ? researchProgress(study) : null;
  const decisions = study ? currentDecisions(study) : [];
  const activeStages = study ? researchWorkflow(study).filter((stage) => ["running", "blocked"].includes(stage.state)) : [];
  // 确认卡用任务/专家名代替内部任务号；分流等无角色节点按类型兜底。
  const taskNames = new Map((plan?.tasks ?? []).map((task) => [task.id, task.agent?.name ?? expertRoles[task.role] ?? (task.kind === "human" ? m.rconv_kind_human() : task.id)]));
  const staleReviewerNames = (study?.staleReviewTaskIds ?? [])
    .map((id) => plan?.tasks.find((task) => task.id === id))
    .filter((task): task is NonNullable<typeof task> => task?.state === "completed")
    .map((task) => taskNames.get(task.id) ?? m.rpanel_review_task());
  const claimChanges = study?.claimChanges ?? [];
  const firstReason = claimChanges.find((change) => change.reason.trim())?.reason.trim() ?? "";
  const claimChangeNote = claimChanges.length > 0
    ? m.rpanel_claims_changed_n({ count: claimChanges.length, reason: firstReason ? m.rpanel_claims_changed_reason({ reason: firstReason.length > 30 ? `${firstReason.slice(0, 30)}…` : firstReason }) : "" })
    : m.rpanel_claims_changed_generic();
  const renderDecision = (decision: ResearchDecision) => <GateCard key={decision.id} decision={decision} taskNames={taskNames} deliveryGateName={study ? deliveryGate(researchWorkflowMode(study)) : "G4"} readOnly={Boolean(readOnly)} disabled={working || study?.status === "stopped"} onDecide={(accepted, reason) => act(async () => {
    if (!study) return;
    const result = await decideResearchGate(study.id, decision.id, decision.scopeHash, accepted, reason);
    if (result.resumeError) throw new Error(m.rpanel_resume_err({ error: result.resumeError }));
  })} />;
  // G1/G4 是逻辑节点：系统登记即批准，不作为待办或确认记录展示；旧数据里残留的同类记录同样隐藏。
  const pendingDecisions = decisions.filter((decision) => decision.status === "pending" && !isLogicalGate(decision.gate));
  const decided = decisions.filter((decision) => decision.status !== "pending" && !isLogicalGate(decision.gate));
  // 对话卡片只保留确认门；结束动作由管理面板（专家团确认区、工作流侧栏）承载。
  const endResearchBlock = study && (study.status === "active" || study.status === "paused") && !readOnly
    ? <EndResearchControl study={study} version={plan?.version ?? 0} disabled={working || disabled} onDone={() => query.refetch()} />
    : null;
  const decisionCards = <>
    {study?.deliveryError && <div role="alert" className="flex flex-col gap-1">
      <p className="m-0 text-sm text-accent-red">{m.rpanel_cannot_deliver({ error: study.deliveryError })}</p>
      {staleReviewerNames.length > 0 && <p className="m-0 text-xs text-subtext">
        {m.rpanel_stale_review_note({ names: staleReviewerNames.join(", "), note: claimChangeNote })}
      </p>}
      <p className="m-0 text-xs text-subtext">{m.rpanel_redo_hint()}</p>
      {study.status === "active" && !readOnly && <Button size="small" variant="ghost" className="self-start" onClick={() => {
        requestComposerDraft(study.projectId, study.sessionId, m.rpanel_redo_prompt());
        onOpenSession?.(study.sessionId);
        setDagOpen(false);
      }}>{m.rpanel_redo_btn()}</Button>}
    </div>}
    {study?.status === "stopped" && <p role="status" className="text-sm text-subtext">{m.rpanel_stopped_note()}</p>}
    {pendingDecisions.length > 0 ? pendingDecisions.map(renderDecision) : placement !== "conversation" ? <p className="text-sm text-subtext">{study?.status === "active" && plan?.tasks.length && plan.tasks.every((task) => task.state === "completed") && !decisions.some((decision) => decision.status === "approved" && decision.gate === deliveryGate(researchWorkflowMode(study))) ? m.rpanel_delivery_pending() : m.rpanel_no_pending()}</p> : null}
    {records && decided.length > 0 && <details><summary className="cursor-pointer text-xs text-subtext">{m.rpanel_records_summary({ count: decided.length })}</summary><div className="mt-2 flex flex-col gap-2">{decided.map(renderDecision)}</div></details>}
    {error && <p role="alert" className="text-sm text-accent-red">{error}</p>}
  </>;
  const dagDialog = dagOpen && (sessionId && (queryError || pending) ? <ResearchStateErrorDialog loading={pending} error={queryError?.message ?? ""} onRetry={() => void query.refetch()} onClose={() => setDagOpen(false)} /> : <Suspense fallback={<div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4 text-sm text-subtext">{m.rpanel_loading_dag()}</div>}><ResearchTeamDagDialog metrics={data?.metrics} study={study ?? null} runs={data?.runs ?? []} onClose={() => setDagOpen(false)} confirmationContent={<>{decisionCards}{endResearchBlock}</>} onOpenSession={onOpenSession} /></Suspense>);
  const openResearch = () => onOpenResearch ? onOpenResearch() : setDagOpen(true);
  if (placement === "conversation") {
    if (queryError) return <section aria-label={m.rpanel_confirm_aria()} className="flex flex-col gap-3"><div role="alert" className="text-sm text-accent-red">{m.rpanel_confirm_failed()}<Button size="small" onClick={() => void query.refetch()}>{m.app_retry()}</Button></div></section>;
    const hasContent = Boolean(study && researchConversationNotices(study, records));
    return hasContent ? <section aria-label={m.rpanel_confirm_aria()} className="flex flex-col gap-3">{decisionCards}</section> : null;
  }
  if (placement === "records") {
    if (!study || !researchHasRecords(study)) return null;
    return <div className="flex flex-col gap-3 p-3">
      {decided.length > 0 && <details open={recordsOpen} onToggle={event => onRecordsToggle?.(event.currentTarget.open)}><summary className="cursor-pointer text-xs text-subtext">{m.rpanel_records_summary({ count: decided.length })}</summary><div className="mt-2 flex flex-col gap-2">{decided.map(renderDecision)}</div></details>}
      {error && <p role="alert" className="m-0 text-sm text-accent-red">{error}</p>}
    </div>;
  }
  if (readOnly && !study && placement === "composer") return null;
  if (placement === "pane") return <div className="flex h-full min-h-0 flex-col">{pending && sessionId ? <p className="p-4 text-sm text-subtext">{m.rpanel_loading_team_status()}</p> : queryError ? <div role="alert" className="p-4 text-sm text-accent-red">{m.rpanel_status_failed({ error: queryError.message })}<Button onClick={() => void query.refetch()}>{m.app_retry()}</Button></div> : <Suspense fallback={<p className="p-4 text-sm text-subtext">{m.rpanel_loading_dag()}</p>}><ResearchTeamDagDialog embedded metrics={data?.metrics} study={study ?? null} runs={data?.runs ?? []} onClose={() => {}} confirmationContent={<>{decisionCards}{endResearchBlock}</>} onOpenSession={onOpenSession} /></Suspense>}</div>;
  if (placement === "workspace") {
    const workflowEntry = Boolean(plan?.workflowSource) && Boolean(onOpenWorkflow);
    const Icon = workflowEntry ? Workflow : Users;
    const entryLabel = workflowEntry ? m.app_tab_workflow() : m.app_tab_research();
    const pressActive = workflowEntry ? workflowActive : active;
    return <>
      {expanded ? <MenuItem className="min-h-7 py-1" aria-label={workflowEntry ? m.rpanel_wf_entry_aria() : m.rpanel_team_entry_aria()} onClick={workflowEntry ? onOpenWorkflow : openResearch} disabled={Boolean(sessionId) && pending}><span className="flex min-w-0 flex-col gap-0.5"><span className="flex items-center gap-4"><Icon size={15} className="shrink-0 text-primary" />{entryLabel}</span><span className="truncate ps-[31px] text-menu text-subtext">{study ? researchAttention(study) : queryError ? m.rpanel_status_retry() : readOnly ? m.rpanel_ended_no_flow() : m.rpanel_team_entry_sub()}</span></span></MenuItem> : <IconButton aria-label={workflowEntry ? m.rpanel_wf_entry_aria() : m.rpanel_team_entry_aria()} data-tip={workflowEntry ? m.rpanel_wf_tip() : m.rpanel_team_tip()} aria-pressed={pressActive} active={pressActive} disabled={Boolean(sessionId) && pending} onClick={workflowEntry ? onOpenWorkflow : openResearch}><Icon size={15} /></IconButton>}
      {dagDialog}
    </>;
  }
  return <section className={`mb-2 rounded-lg border text-sm ${study ? "border-primary bg-primary-subtle" : "border-border bg-background"}`} aria-label={m.rpanel_current_flow_aria()}>
    {!study ? readOnly ? null : <div className="p-3">
      <div className="flex flex-wrap items-center gap-2">
        <details><summary className="cursor-pointer text-xs text-subtext">{m.rm_team()}</summary><div className="mt-2 flex flex-col gap-2"><Button size="small" disabled={disabled || working} onClick={() => void act(() => onStartWorkflow?.("team") ?? Promise.resolve())}>{m.rpanel_new_team_chat()}</Button></div></details>
      </div>
    </div> : <div className="p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2"><Users size={16} className="shrink-0 text-primary" /><strong className="text-text">{researchModes[researchWorkflowMode(study)]}</strong></div>
        <Button size="small" onClick={openResearch}>{m.rpanel_view_flow_btn()} <ArrowRight size={14} /></Button>
      </div>
      <p role="status" className="mt-2 text-sm font-medium text-primary">{researchAttention(study)}</p>
      {activeStages.length > 0 && <p className="mt-1 text-xs text-subtext">{m.rpanel_current_stage({ stages: activeStages.map((stage) => stage.title).join(" · ") })}</p>}
      <div className="mt-2 flex items-center gap-3"><div className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-surface" role="progressbar" aria-label={m.rpanel_progress_aria()} aria-valuemin={0} aria-valuemax={progress?.total || 1} aria-valuenow={progress?.completed ?? 0}><div className="h-full rounded-full bg-primary" style={{ width: `${progress?.total ? progress.completed / progress.total * 100 : 0}%` }} /></div><span className="shrink-0 text-xs text-subtext">{m.rpanel_tasks_ratio({ done: progress?.completed ?? 0, total: progress?.total ?? 0 })}{plan ? ` · v${plan.version}` : m.rpanel_planning()}</span></div>

    </div>}
    {error && <p role="alert" className="px-3 pb-3 text-accent-red">{error}</p>}
    {dagDialog}
  </section>;
}

function GateCard({ decision, taskNames, deliveryGateName, disabled, onDecide, readOnly = false }: { readOnly?: boolean; decision: ResearchDecision; taskNames: Map<string, string>; deliveryGateName: string; disabled: boolean; onDecide: (approved: boolean, reason: string) => Promise<void> }) {
  const [reason, setReason] = useState("");
  let scope: {
    summary?: string; command?: string;
    options?: { backend?: string; flavor?: string; host?: string; timeout?: string };
    plan?: { summary?: string; tasks?: ResearchScopeTask[]; version?: number };
    claims?: { id?: string; text?: string; support?: string; source?: string; location?: string }[];
    taskId?: string; artifacts?: { path: string; sha256: string }[];
  } = {};
  try { const parsed: unknown = JSON.parse(decision.scope); if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) scope = parsed; } catch { /* old text scopes remain readable */ }
  // 界面上只出现中文名：任务确认带专家名，其余门用预定义名称，G 编码留在数据里。
  // 运行授权固定是 G2/G3 两张同 scope 的卡：按钮和说明必须分开，避免用户把两张卡当成同一项重复点。
  const taskApproval = decision.gate.startsWith("G5:");
  const taskId = scope.taskId ?? (taskApproval ? decision.gate.slice(3) : null);
  const resourceApproval = decision.gate === "G2" && Boolean(scope.command);
  const runApproval = decision.gate === "G3" && Boolean(scope.command);
  const gateLabel = taskApproval
    ? m.rg_task_confirm({ name: taskId ? taskNames.get(taskId) ?? taskId : m.rgate_fallback_task() })
    : resourceApproval ? m.rgate_exp_resource_confirm()
      : runApproval ? m.rgate_exp_run_confirm()
        : decision.gate === "G3" ? m.rgate_exp_plan_confirm()
          : gateNames[decision.gate] ?? decision.gate;
  const primaryLabel = resourceApproval ? m.rgate_approve_resource() : runApproval ? m.rgate_approve_and_run() : decision.gate === "G3" ? m.rgate_approve_plan() : m.rgate_approve_btn();
  const scopeTasks: ResearchScopeTask[] = Array.isArray(scope.plan?.tasks) ? scope.plan.tasks : [];
  const planSummary = scope.summary ?? scope.plan?.summary;
  const showPlanSummary = Boolean(planSummary) && !(scopeTasks.length > 0 && isTemplatePlanSummary(planSummary));
  const deliveryDecision = decision.gate === deliveryGateName && Boolean(scope.plan);
  const scopeClaims = deliveryDecision && Array.isArray(scope.claims) ? scope.claims.filter((claim) => claim.text) : [];
  const status = decision.status === "approved"
    ? { label: m.rgate_approved(), icon: CheckCircle2, tone: "bg-accent-green-subtle text-accent-green" }
    : decision.status === "rejected"
      ? { label: m.rgate_rejected(), icon: XCircle, tone: "bg-accent-red-subtle text-accent-red" }
      : { label: m.rgate_pending(), icon: CircleDot, tone: "bg-accent-amber-subtle text-accent-amber" };
  const StatusIcon = status.icon;
  return <section className={`flex flex-col gap-3 rounded-xl border p-4 ${decision.status === "pending" ? "border-border bg-background" : "border-border-variant bg-surface"}`} aria-label={gateLabel}>
    <div className="flex flex-wrap items-center gap-2">
      <strong className="min-w-0 text-sm font-semibold text-text">{gateLabel}</strong>
      <span className={`ms-auto inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-xs ${status.tone}`}><StatusIcon size={12} aria-hidden="true" />{status.label}</span>
    </div>
    {showPlanSummary && <p className="m-0 whitespace-pre-wrap text-sm leading-relaxed text-text">{planSummary}</p>}
    {scopeClaims.length > 0 && <div className="flex min-w-0 flex-col gap-2" data-delivery-claims>
      <h3 className="m-0 text-xs font-medium text-subtext">{m.rgate_claims_heading({ count: scopeClaims.length })}</h3>
      <ul className="m-0 flex list-none flex-col gap-2 p-0">
        {scopeClaims.map((claim, index) => <li key={claim.id ?? index} className="min-w-0">
          <p className="m-0 text-sm leading-relaxed text-text">{claim.text}</p>
          <p className="m-0 break-words text-xs text-subtext">{claimSupportLabel(claim.support ?? "")}{claim.source ? ` · ${claim.source}` : ""}{claim.location ? ` · ${claim.location}` : ""}</p>
        </li>)}
      </ul>
    </div>}
    {taskApproval && scope.artifacts?.length ? <p className="m-0 break-all text-xs text-subtext">{m.rgate_accepted_artifacts({ paths: scope.artifacts.map((artifact) => artifact.path).join(", ") })}</p> : null}
    {scope.command && <div className="flex min-w-0 flex-col gap-1 text-xs">
      <p className="m-0 text-subtext">{m.rgate_exec_location()}{scope.options?.backend} {scope.options?.host} {scope.options?.flavor} {scope.options?.timeout}</p>
      <pre className="m-0 max-h-40 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-surface p-2 font-mono text-xs text-text">{scope.command}</pre>
    </div>}
    {taskApproval && <p className="m-0 text-xs leading-relaxed text-subtext">{m.rgate_task_approval_hint()}</p>}
    {resourceApproval && <p className="m-0 text-xs leading-relaxed text-subtext">{m.rgate_resource_approval_hint()}</p>}
    {runApproval && <p className="m-0 text-xs leading-relaxed text-subtext">{m.rgate_run_approval_hint()}</p>}
    {decision.gate === "G3" && !scope.command && <p className="m-0 text-xs leading-relaxed text-subtext">{m.rgate_g3_hint()}</p>}
    {(() => {
      const artifacts = scopeTasks.flatMap((task) => task.artifacts ?? []);
      if (!artifacts.length) return null;
      const total = artifacts.reduce((sum, artifact) => sum + (artifact.bytes ?? 0), 0);
      return <details data-delivery-artifacts className="group rounded-lg bg-surface px-3 py-2">
        <summary className="flex cursor-pointer list-none items-center gap-1.5 text-sm text-subtext [&::-webkit-details-marker]:hidden">{m.rgate_delivery_files({ count: artifacts.length, size: researchFileSize(total) })}<ChevronDown size={14} className="shrink-0 transition-transform group-open:rotate-180" aria-hidden="true" /></summary>
        <ul className="m-0 mt-2 flex list-none flex-col divide-y divide-border-variant p-0 text-xs">
          {artifacts.map((artifact) => <li key={`${artifact.path}:${artifact.sha256 ?? ""}`} className="flex min-w-0 flex-wrap items-baseline gap-x-2 py-1.5 first:pt-1">
            <span className="min-w-0 break-all text-text">{artifact.path}</span>
            {artifact.bytes != null && <span className="text-subtext">{researchFileSize(artifact.bytes)}</span>}
          </li>)}
        </ul>
      </details>;
    })()}
    {decision.status === "pending" && !readOnly ? <div className="flex flex-wrap items-center gap-2 pt-1">
      <input aria-label={m.rgate_reason_aria({ gate: gateLabel })} placeholder={m.rgate_reason_placeholder()} value={reason} onChange={(e) => setReason(e.target.value)} className="h-9 min-w-40 flex-1 rounded-lg border border-border-variant bg-background px-3 text-sm" />
      <Button size="small" variant="primary" disabled={disabled} onClick={() => void onDecide(true, reason)}>{primaryLabel}</Button>
      <Button size="small" variant="ghost" disabled={disabled} onClick={() => void onDecide(false, reason)}>{m.rgate_reject_btn()}</Button>
    </div> : decision.reason && <p className="m-0 text-xs text-subtext">{decision.reason}</p>}
  </section>;
}
