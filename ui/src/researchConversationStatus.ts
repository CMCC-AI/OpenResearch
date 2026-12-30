import { currentDecisions, isLogicalGate, researchDeliveryConfirmed, type ResearchStudy } from "./research.ts";
import { m } from "./paraglide/messages.js";

export type ResearchConversationStatus = {
  kind: "working" | "experts" | "confirmation" | "attention" | "complete" | "paused" | "idle";
  label: string;
  placeholder?: string;
};

/** Describe the whole study without treating an idle lead as a completed study. */
export function researchConversationStatus(study: ResearchStudy, {
  busy, stopping, waitingForInput, busySessions, runs, unavailable = false,
}: {
  busy: boolean;
  stopping: boolean;
  waitingForInput: boolean;
  busySessions: ReadonlySet<string>;
  runs: readonly { id: string; status: string }[];
  unavailable?: boolean;
}): ResearchConversationStatus {
  if (unavailable) return { kind: "attention", label: m.rcs_unavailable() };
  if (study.status === "stopped") return { kind: "idle", label: m.rcs_stopped() };
  if (study.modelBlock) return { kind: "attention", label: m.rcs_model_blocked() };
  if (study.status === "paused") return { kind: "paused", label: m.rcs_paused() };
  if (stopping) return { kind: "working", label: m.rcs_stopping() };
  const tasks = study.plans.at(-1)?.tasks ?? [];
  const decisions = currentDecisions(study);
  const activeRuns = runs.filter((run) => !["done", "failed", "cancelled"].includes(run.status));
  const activeTasks = tasks.filter((task) => task.state === "running"
    || Boolean(task.sessionId && task.sessionId !== study.sessionId && busySessions.has(task.sessionId)));
  const pending = decisions.filter((decision) => decision.status === "pending" && !isLogicalGate(decision.gate));
  if (pending.length || waitingForInput) return {
    kind: "confirmation",
    label: `${pending.length ? m.rcs_pending_confirm({ count: pending.length }) : m.rcs_waiting_reply()}${activeTasks.length ? m.rcs_active_tasks_suffix({ count: activeTasks.length }) : ""}`,
  };
  if (busy) return { kind: "working", label: m.rcs_processing() };
  if (activeTasks.length) return {
    kind: "experts",
    label: m.rcs_tasks_running({ count: activeTasks.length }),
    placeholder: m.rcs_tasks_placeholder(),
  };
  if (activeRuns.length) return {
    kind: "experts", label: m.rcs_waiting_experiments({ count: activeRuns.length }),
    placeholder: m.rcs_experiments_placeholder(),
  };
  if (decisions.some((decision) => decision.status === "rejected")
    || tasks.some((task) => ["failed", "cancelled"].includes(task.state))) {
    return { kind: "attention", label: m.rcs_needs_adjustment() };
  }
  const awaitingHuman = tasks.find((task) => task.state === "awaiting");
  if (awaitingHuman) {
    return {
      kind: "confirmation",
      label: m.rcs_waiting_human({
        suffix: activeTasks.length ? m.rcs_active_tasks_suffix({ count: activeTasks.length }) : "",
      }),
    };
  }
  if (tasks.length && tasks.every((task) => task.state === "completed" || task.state === "skipped")) {
    if (study.evidenceReviewRequired) return { kind: "attention", label: m.rcs_review_required() };
    if (tasks.some(task => task.verdict?.status === "blocked")) return { kind: "attention", label: m.rcs_verdict_blocked() };
    return researchDeliveryConfirmed(study)
      ? { kind: "complete", label: m.rcs_completed() }
      : {
          kind: "attention",
          label: study.deliveryError
            ? m.rcs_delivery_blocked({ error: study.deliveryError })
            : m.rcs_generating_delivery(),
        };
  }
  return { kind: "idle", label: tasks.length ? m.rcs_incomplete() : m.rcs_ready_for_plan() };
}
