import { useEffect, useState } from "react";
import { m } from "../paraglide/messages.js";
import { ArrowRight, CheckCircle2, Circle, CircleDot, ShieldCheck } from "lucide-react";
import { expertRoles, researchDeliveryConfirmed, researchTaskStatus, workflowTextColor, workflowTone, type ResearchStudy, type ResearchTask, type WorkflowState } from "../research";
import { invalidateFamilies } from "../queries/invalidation";
import * as api from "../api";
import { useReadOnlyWorkspace } from "./ReadOnlyWorkspace";
import { Button } from "./ui";

export { workflowTone };

export function StateIcon({ state }: { state: WorkflowState }) {
  const Icon = state === "completed" ? CheckCircle2 : state === "running" ? CircleDot : state === "blocked" ? ShieldCheck : Circle;
  return <Icon size={16} className="shrink-0" aria-hidden="true" />;
}

export function TaskDetails({ study, task, runs, onOpenSession, onInspectInChat }: { study: ResearchStudy; task: ResearchTask; runs: { id: string; status: string; cancelRequested?: boolean }[]; onOpenSession?: (sessionId: string) => void; /** 在主对话时间线里定位这条任务的发言。 */ onInspectInChat?: (taskId: string, sessionId: string) => void }) {
  const readOnly = useReadOnlyWorkspace();
  const canInspectInChat = Boolean(task.sessionId && task.kind !== "human" && task.kind !== "experiment");
  const status = researchTaskStatus(study, task);
  const planTasks = study.plans.at(-1)?.tasks ?? [];
  const current = planTasks.some((entry) => entry.id === task.id);
  // 已确认交付后不能直接重开：修订走计划新版本（forceRerun），与后端守卫一致。
  const delivered = researchDeliveryConfirmed(study);
  const canReopen = current && !readOnly && study.status === "active" && task.kind === "human" && task.state === "completed" && !delivered;
  const [confirmReopen, setConfirmReopen] = useState(false);
  const [reopening, setReopening] = useState(false);
  const [reopenError, setReopenError] = useState<string | null>(null);
  const reopen = async () => {
    setReopening(true); setReopenError(null);
    try {
      await api.reopenHumanTask(study.id, task.id);
      setConfirmReopen(false);
      invalidateFamilies(["researchStudy"]);
    } catch (cause) {
      setReopenError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setReopening(false);
    }
  };
  const dependencyNames = task.dependsOn.map((id) => {
    const parent = planTasks.find((entry) => entry.id === id);
    if (!parent) return id;
    // 分流/人工/实验节点没有 role，按类型兜底显示，避免空名。
    const kindLabels: Record<string, string> = { route: m.rconv_kind_route(), human: m.rconv_kind_human(), experiment: m.rwfp_kind_exp() };
    return parent.agent?.name ?? (expertRoles[parent.role] || kindLabels[parent.kind ?? ""] || parent.role || id);
  });
  return <section className="mt-3 rounded-lg border border-primary bg-primary-subtle p-4 text-sm" aria-label={m.rwfp_task_details_aria({ id: task.id })}>
    <div className="flex flex-wrap justify-between gap-2"><strong>{task.agent?.name ?? expertRoles[task.role] ?? ((task.kind === "human" ? m.rconv_kind_human() : task.kind === "route" ? task.brief || m.rconv_kind_route() : task.role) || task.id)}</strong><span className={`flex items-center gap-1 ${workflowTextColor[status.state]}`}><StateIcon state={status.state} />{status.label}</span></div>
    <p className="mt-2 whitespace-pre-wrap">{task.brief}</p>
    {dependencyNames.length > 0 && <p className="mt-2 flex items-center gap-1 text-xs text-subtext"><ArrowRight size={12} />{m.rwf_list_dep_prefix({ deps: dependencyNames.join(", ") })}</p>}
    {task.kind !== "route" && <p className="mt-1 text-xs text-subtext">{m.rwfp_required_outputs({ outputs: task.outputs.join(", ") })}</p>}
    {task.kind === "route" && task.route?.on === "agent" && <p className="mt-1 text-xs text-subtext">{m.rwfp_route_hint()}</p>}
    {task.kind === "route" && task.route?.on === "agent" && task.route.criteria && <p className="mt-1 whitespace-pre-wrap text-xs text-subtext">{task.route.criteria}</p>}
    {task.state === "awaiting" && <HumanSubmitForm study={study} task={task} />}
    {current && task.kind === "human" && task.state === "completed" && delivered && study.status === "active" && <p className="mt-2 text-xs text-subtext">{m.rwfp_delivered_edit_hint()}</p>}
    {canReopen && <div className="mt-3 flex flex-col gap-2">
      {confirmReopen ? <div className="flex flex-wrap items-center gap-2 rounded-md border border-accent-amber bg-background p-2 text-xs">
        <span className="min-w-0 flex-1">{m.rconv_reopen_warning()}</span>
        <Button size="small" disabled={reopening} onClick={() => void reopen()}>{reopening ? m.rconv_reopening() : m.rconv_confirm_reopen()}</Button>
        <Button size="small" variant="ghost" disabled={reopening} onClick={() => setConfirmReopen(false)}>{m.confirm_cancel()}</Button>
      </div> : <Button size="small" variant="ghost" className="self-start" onClick={() => setConfirmReopen(true)}>{m.rconv_edit_step()}</Button>}
      {reopenError && <p role="alert" className="m-0 text-xs text-accent-red">{m.rconv_reopen_failed({ error: reopenError })}</p>}
    </div>}
    {(task.sessionId && onOpenSession) || (onInspectInChat && canInspectInChat) ? <div className="mt-3 flex flex-wrap gap-2">
      {task.sessionId && onOpenSession && <Button size="small" onClick={() => onOpenSession(task.sessionId!)}>{task.kind === "route" ? m.rconv_view_route_chat() : m.rconv_open_expert_chat()}</Button>}
      {onInspectInChat && canInspectInChat && task.sessionId && <Button size="small" variant="ghost" onClick={() => onInspectInChat(task.id, task.sessionId!)}>{m.rwfp_inspect_in_chat()}</Button>}
    </div> : null}
    {task.artifacts.length > 0 && <ul className="mt-3 flex flex-col gap-1 text-xs text-accent-green" aria-label={m.rwfp_delivered_artifacts()}>{task.artifacts.map((artifact) => <li key={artifact.path} className="break-all">{artifact.path} · {m.rwfp_bytes({ bytes: artifact.bytes })}</li>)}</ul>}
    {task.summary && <p className="mt-2 whitespace-pre-wrap">{task.summary}</p>}
    {(() => {
      const runStatuses = task.runIds.map((id) => runs.find((entry) => entry.id === id));
      const active = runStatuses.filter((run) => run && !["done", "failed", "cancelled"].includes(run.status)).length;
      if (!runStatuses.length) return null;
      const cancelled = runStatuses.some((run) => run?.cancelRequested) ? m.rwfp_cancel_requested() : "";
      return <p className="mt-2 text-xs text-subtext">{m.rwfp_exp_runs({ total: runStatuses.length, active: active ? m.rwfp_exp_active({ count: active }) : "", cancelled })}</p>;
    })()}
  </section>;
}

/** 人工任务的提交框：用户的文字直接写入任务产物并推进流程。 */
export function HumanSubmitForm({ study, task }: { study: ResearchStudy; task: ResearchTask }) {
  const [content, setContent] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  // 文件不存在或不可读时也要结束载入状态，否则用户会一直看到「正在载入」且无从提交。
  const [loadMissing, setLoadMissing] = useState(false);
  const output = task.outputs[0];
  // 验收被撤回/作废后，产物文件通常就是用户想重新提交的正文；载入它，避免重新手打。
  const reopened = Boolean(task.summary && (task.summary.includes("\u539f\u9a8c\u6536\u4f5c\u5e9f") || task.summary.includes("\u5df2\u64a4\u56de\u8be5\u6b65\u9a8c\u6536"))); // i18n-legacy-cjk
  useEffect(() => {
    if (!reopened) {
      setLoading(false);
      setLoadMissing(false);
      return;
    }
    // 不缓存「已载入」标记：StrictMode 会先执行一次再立刻清理，标记一旦生效，
    // 第二次执行就会跳过，而第一次的结果已被丢弃，loading 将永远停不下来。
    let cancelled = false;
    setLoading(true);
    setLoadMissing(false);
    void api.getArtifactFileText(study.projectId, `research/${study.id}/${output}`)
      .then((file) => {
        if (cancelled) return;
        if (!file || file.binary || file.truncated || file.content.length > 24000) {
          setLoadMissing(true);
          return;
        }
        setContent((current) => current || file.content);
      })
      .catch(() => { if (!cancelled) setLoadMissing(true); /* 文件不存在时保持空白，由用户直接填写。 */ })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [reopened, task.id, study.projectId, study.id, output]);
  const submit = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.submitHumanTaskOutput(study.id, task.id, content);
      setContent("");
      invalidateFamilies(["researchStudy"]);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };
  return <div className="mt-3 flex flex-col gap-2 rounded-md border border-border bg-background p-3">
    <label className="flex flex-col gap-1 text-xs text-subtext">
      {m.rwfp_output_dest({ output })}
      <textarea className="min-h-24 resize-y rounded-md border border-border bg-background p-2.5 text-sm text-text outline-none focus:border-text" value={content} maxLength={24000} aria-label={m.rwfp_output_aria()} onChange={(event) => setContent(event.target.value)} />
    </label>
    {loading && <p className="m-0 text-xs text-subtext">{m.rwfp_loading_file()}</p>}
    {reopened && !loading && !loadMissing && <p className="m-0 text-xs text-subtext">{m.rwfp_loaded_reopen()}</p>}
    {reopened && loadMissing && !loading && <p className="m-0 text-xs text-subtext">{m.rwfp_missing_reopen()}</p>}
    {error && <p className="m-0 text-xs text-accent-red" role="alert">{error}</p>}
    <Button size="small" disabled={!content.trim() || busy} onClick={() => void submit()}>{busy ? m.rwfp_submitting() : m.rwfp_submit_continue()}</Button>
  </div>;
}
