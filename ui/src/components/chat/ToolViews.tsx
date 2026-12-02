import {
  ArrowUpRight,
  Blocks,
  BookOpen,
  ChevronRight,
  CircleX,
  Gauge,
  Globe,
  Pencil,
  Search,
  SquareTerminal,
  TriangleAlert,
  Users,
  WifiOff,
} from "lucide-react";
import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import { fmtNumber, type ChatPart } from "../../api";
import {
  recoveryAction as parseRecoveryAction,
  retryStatusLabel,
} from "../../chatRecovery";
import { isModelAccessLimitPart, isUsageLimitPart } from "../../chatRendering";
import { ltr } from "../../i18n";
import { m } from "../../paraglide/messages.js";
import { tabOpenGestureHandlers } from "../../tabPreview";
import { LitSourceLogo, paperUrl } from "../LitSourceLogo";
import { Button, Spinner } from "../ui";
import {
  cleanToolError,
  inputString,
  toolActivity,
  type OpenTranscriptFile,
  type OpenTranscriptTarget,
  type ToolActivity,
  type ToolActivityKind,
} from "./toolActivity";

export const TOOL_LINE_CLASS_NAME = "tool-line flex-1 min-w-0 line-clamp-2 break-words text-base leading-6";
export const TOOL_OUTPUT_CLASS_NAME = "tool-output py-1.5 px-2.5 font-mono text-xs text-subtext whitespace-pre-wrap wrap-anywhere max-h-65 overflow-y-auto bg-background border border-border-variant rounded-sm";

export function ToolActivityIcon({ activity, className = "" }: { activity: ToolActivity; className?: string }) {
  const props = { size: 16, strokeWidth: 1.75, className: "tool-kind-icon" };
  let icon: React.ReactNode = <SquareTerminal {...props} />;
  if (activity.litCall) {
    icon = <LitSourceLogo source={activity.litCall.source} size={16} className="tool-kind-icon" />;
  } else {
    switch (activity.kind) {
      case "skill":
        icon = <Blocks {...props} />;
        break;
      case "read":
      case "project":
        icon = <BookOpen {...props} />;
        break;
      case "search":
        icon = <Search {...props} />;
        break;
      case "edit":
        icon = <Pencil {...props} />;
        break;
      case "web":
        icon = <Globe {...props} />;
        break;
      case "agent":
        icon = <Users {...props} />;
        break;
      case "command":
        break;
    }
  }
  return <span className={`flex h-6 shrink-0 items-center ${className}`}>{icon}</span>;
}

function ToolTargetOverflow({
  items,
  onOpen,
  onSelect,
  targetType,
}: {
  items: Array<{ id: string; label: string }>;
  onOpen?: OpenTranscriptTarget;
  onSelect?: (id: string) => void;
  targetType: string;
}) {
  const [open, setOpen] = useState(false);
  const revealRef = useRef<HTMLSpanElement>(null);
  const focusReveal = useRef(false);

  useEffect(() => {
    if (!open || !focusReveal.current) return;
    focusReveal.current = false;
    revealRef.current?.querySelector<HTMLButtonElement>("button")?.focus();
  }, [open]);

  return (
    <span className="tool-target-overflow inline">
      {open && (
        <span className="tool-target-reveal" ref={revealRef}>
          {items.map((item, index) => (
            <span key={item.id}>
              {index > 0 && ", "}
              {onOpen || onSelect ? (
                <button
                  className="tool-target"
                  {...(onOpen
                    ? tabOpenGestureHandlers<HTMLButtonElement>(
                      (intent) => onOpen(item.id, intent),
                      { stopPropagation: true },
                    )
                    : {
                      onClick: (event: ReactMouseEvent<HTMLButtonElement>) => {
                        event.stopPropagation();
                        onSelect?.(item.id);
                      },
                    })}
                >
                  {item.label}
                </button>
              ) : (
                <span>{item.label}</span>
              )}
            </span>
          ))}
        </span>
      )}
      {open && ", "}
      <button
        className="tool-target-more"
        aria-expanded={open}
        aria-label={open ? m.a11y_hide_additional({ target: targetType }) : m.a11y_show_more_targets({ count: fmtNumber(items.length), target: targetType })}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          focusReveal.current = !open && event.detail === 0;
          setOpen((value) => !value);
        }}
      >
        {open ? m.common_show_less() : m.common_more_count({ count: fmtNumber(items.length) })}
      </button>
    </span>
  );
}

function ToolActivityLabel({
  activity,
  onOpenFile,
  onOpenRun,
  onOpenSpawnedSession,
  runExperimentName,
  onOpenExperiment,
  experimentName,
}: {
  activity: ToolActivity;
  onOpenFile?: OpenTranscriptFile;
  onOpenRun?: OpenTranscriptTarget;
  onOpenSpawnedSession?: (sessionId: string) => void;
  runExperimentName?: (runId: string) => string;
  onOpenExperiment?: OpenTranscriptTarget;
  experimentName?: (experimentId: string) => string;
}) {
  if (activity.searchPattern) {
    return activity.label;
  }
  if (activity.litCall?.kind === "paper" && activity.litCall.id) {
    return (
      <a
        className="tool-target"
        href={paperUrl(activity.litCall.source, activity.litCall.id)}
        target="_blank"
        rel="noopener noreferrer"
      >
        {activity.label}
        <ArrowUpRight className="inline ms-1 opacity-50" size={13} aria-hidden="true" />
      </a>
    );
  }
  if (activity.filePath && activity.labelTarget && onOpenFile) {
    const filePath = activity.filePath;
    return (
      <span
        className="tool-target"
        role="button"
        tabIndex={0}
        {...tabOpenGestureHandlers<HTMLSpanElement>((intent) =>
          onOpenFile(filePath, undefined, undefined, activity.fileRef, intent),
          { stopPropagation: true })}
      >
        {activity.label}
      </span>
    );
  }
  if (activity.spawnedSessionIds?.length && onOpenSpawnedSession) {
    const sessionIds = activity.spawnedSessionIds;
    const visibleSessionIds = sessionIds.slice(0, 3);
    const hiddenSessions = sessionIds.slice(visibleSessionIds.length).map((sessionId, index) => ({
      id: sessionId,
      label: m.chat_agent_number({ number: fmtNumber(visibleSessionIds.length + index + 1) }),
    }));
    return (
      <>
        {activity.label}{" — "}
        {visibleSessionIds.map((sessionId, index) => (
          <span key={sessionId}>
            {index > 0 && ", "}
            <button
              className="tool-target"
              title={m.chat_panel_open_the_session_this_agent_spawned()}
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                onOpenSpawnedSession(sessionId);
              }}
            >
              {m.chat_agent_number({ number: fmtNumber(index + 1) })}
            </button>
          </span>
        ))}
        {hiddenSessions.length > 0 && (
          <>
            {", "}
            <ToolTargetOverflow
              items={hiddenSessions}
              onSelect={onOpenSpawnedSession}
              targetType={m.chat_agent_sessions()}
            />
          </>
        )}
      </>
    );
  }
  if (activity.runIds?.length) {
    const runIds = runExperimentName
      ? activity.runIds.filter((runId) => Boolean(runExperimentName(runId)))
      : activity.runIds;
    if (runIds.length === 0) return activity.label;
    const visibleRunIds = runIds.slice(0, 3);
    const hiddenRuns = runIds.slice(visibleRunIds.length).map((runId) => ({
      id: runId,
      label: runExperimentName?.(runId) || m.tree_experiment(),
    }));
    return (
      <>
        {activity.label}{" — "}
        {visibleRunIds.map((runId, index) => (
          <span key={runId}>
            {index > 0 && ", "}
            {onOpenRun ? (
              <button
                className="tool-target"
                title={m.a11y_open_logs_for_run({ run: ltr(runId) })}
                {...tabOpenGestureHandlers<HTMLButtonElement>((intent) =>
                  onOpenRun(runId, intent),
                  { stopPropagation: true })}
              >
                {runExperimentName?.(runId) || m.tree_experiment()}
              </button>
            ) : (
              <span>{runExperimentName?.(runId) || m.tree_experiment()}</span>
            )}
          </span>
        ))}
        {hiddenRuns.length > 0 && (
          <>
            {", "}
            <ToolTargetOverflow items={hiddenRuns} onOpen={onOpenRun} targetType={m.chat_run_logs()} />
          </>
        )}
      </>
    );
  }
  if (activity.experimentIds?.length) {
    const experimentIds = experimentName
      ? activity.experimentIds.filter((experimentId) => Boolean(experimentName(experimentId)))
      : activity.experimentIds;
    if (experimentIds.length === 0) return activity.label;
    const visibleExperimentIds = experimentIds.slice(0, 3);
    const hiddenExperiments = experimentIds.slice(visibleExperimentIds.length).map((experimentId) => ({
      id: experimentId,
      label: experimentName?.(experimentId) || m.tree_experiment(),
    }));
    return (
      <>
        {activity.label}{" — "}{visibleExperimentIds.map((experimentId, index) => (
          <span key={experimentId}>
            {index > 0 && ", "}
            {onOpenExperiment ? (
              <button
                className="tool-target"
                title={m.a11y_open_experiment({ name: experimentName?.(experimentId) || ltr(experimentId) })}
                {...tabOpenGestureHandlers<HTMLButtonElement>((intent) =>
                  onOpenExperiment(experimentId, intent),
                  { stopPropagation: true })}
              >
                {experimentName?.(experimentId) || m.tree_experiment()}
              </button>
            ) : (
              <span>{experimentName?.(experimentId) || m.tree_experiment()}</span>
            )}
          </span>
        ))}
        {hiddenExperiments.length > 0 && (
          <>
            {", "}
            <ToolTargetOverflow items={hiddenExperiments} onOpen={onOpenExperiment} targetType={m.chat_experiments()} />
          </>
        )}
      </>
    );
  }
  return activity.label;
}

export function activityInProgress(activity: ToolActivity): ToolActivity {
  const label = activity.progressLabel ?? {
    skill: m.activity_loading(),
    read: m.activity_reading(),
    search: m.activity_searching(),
    edit: m.activity_editing(),
    project: m.activity_reviewing(),
    web: m.activity_browsing(),
    agent: m.activity_delegating(),
    command: m.activity_running(),
  }[activity.kind];
  return { ...activity, label };
}

export function permissionActivityLabel(tool: string | undefined, input: Record<string, unknown> | undefined): string {
  const activity = toolActivity({
    id: "permission-preview",
    type: "tool",
    tool,
    state: { status: "running", input },
  });
  return {
    skill: m.activity_load(),
    read: m.activity_read(),
    search: m.activity_search(),
    edit: m.activity_edit(),
    project: m.activity_review(),
    web: m.activity_browse(),
    agent: m.activity_delegate(),
    command: m.activity_run(),
  }[activity.kind];
}

function emptyToolInput(input: unknown): boolean {
  if (input == null) return true;
  return typeof input === "object" && !Array.isArray(input) && Object.keys(input).length === 0;
}

const TOOL_LABEL_DWELL_MS = 250;

/** Hold each in-progress tool label on screen for a minimum dwell before
 * swapping to the next, so a burst of sub-second calls reads as a steady
 * sequence instead of a flicker. Activation and deactivation are immediate —
 * only label→label swaps are paced — and the swap always lands on the latest
 * activity, skipping intermediates that expired within one dwell. */
function useDwelledActivity(activity: ToolActivity | null, provisional: boolean): ToolActivity | null {
  const [shown, setShown] = useState<ToolActivity | null>(activity);
  const shownAt = useRef(Date.now());
  const latest = useRef(activity);
  useEffect(() => {
    // Updated in the effect (not during render) so discarded concurrent
    // renders can't leak into the pending swap's timer.
    latest.current = activity;
    if (activity?.label === shown?.label) return;
    // A provisional activity (its call not yet classifiable) never replaces a
    // real label — hold the previous one until the call resolves. It still
    // paints when there is nothing better to show.
    if (provisional && activity != null && shown != null) return;
    if (activity == null || shown == null) {
      shownAt.current = Date.now();
      setShown(activity);
      return;
    }
    const remaining = TOOL_LABEL_DWELL_MS - (Date.now() - shownAt.current);
    if (remaining <= 0) {
      shownAt.current = Date.now();
      setShown(activity);
      return;
    }
    const timeout = window.setTimeout(() => {
      shownAt.current = Date.now();
      setShown(latest.current);
    }, remaining);
    return () => window.clearTimeout(timeout);
  }, [activity, shown, provisional]);
  // Same-label activities pass through fresh: the dwell paces label swaps
  // only, so metadata that resolves later (run ids, file refs) isn't held
  // back with a stale copy.
  return activity != null && activity.label === shown?.label ? activity : shown;
}

const TOOL_TAIL_SHIMMER_DELAY_MS = 160;
export function useDelayedToolShimmer(active: boolean): boolean {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (!active) {
      setVisible(false);
      return;
    }
    const timeout = window.setTimeout(
      () => setVisible(true),
      TOOL_TAIL_SHIMMER_DELAY_MS,
    );
    return () => window.clearTimeout(timeout);
  }, [active]);

  return active && visible;
}

function groupIconActivity(activities: ToolActivity[]): ToolActivity {
  const priority: ToolActivityKind[] = ["skill", "read", "search", "edit", "project", "web", "command", "agent"];
  for (const kind of priority) {
    const activity = activities.find((candidate) => candidate.kind === kind);
    if (activity) return activity;
  }
  return activities[0] ?? { kind: "command", label: m.chat_panel_used_tools() };
}

interface SquashedToolPart {
  part: ChatPart;
  activity: ToolActivity;
  count: number;
}

function squashableToolPartKey(part: ChatPart, activity: ToolActivity): string | null {
  if (part.state?.status !== "completed") return null;
  return JSON.stringify([
    activity.kind,
    activity.label,
    activity.filePath ?? null,
    activity.fileRef ?? null,
    activity.litCall?.kind === "paper" ? activity.litCall.id ?? null : null,
    activity.runIds ?? null,
    activity.experimentIds ?? null,
    activity.spawnedSessionIds ?? null,
    activity.queries ?? null,
  ]);
}

function squashToolParts(parts: ChatPart[]): SquashedToolPart[] {
  const squashed: SquashedToolPart[] = [];
  let previousKey: string | null = null;
  for (const part of parts) {
    const activity = toolActivity(part);
    const key = squashableToolPartKey(part, activity);
    const previous = squashed[squashed.length - 1];
    if (key && previous && previousKey === key) {
      previous.count++;
    } else {
      squashed.push({ part, activity, count: 1 });
    }
    previousKey = key;
  }
  return squashed;
}

export function TurnStatusRow({
  part,
  busy,
  recovering,
  onRecover,
  usageLimited = false,
  temporaryApiError = false,
}: {
  part: ChatPart;
  usageLimited?: boolean;
  temporaryApiError?: boolean;
  busy: boolean;
  recovering: boolean;
  onRecover?: (turnId: string, action: "retry" | "continue") => void;
}) {
  const input = part.state?.input;
  const nextRetryAt = input?.nextRetryAt ?? null;
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (typeof nextRetryAt !== "number") return;
    setNow(Date.now());
    if (nextRetryAt <= Date.now()) return;
    const timer = window.setInterval(() => {
      const current = Date.now();
      setNow(current);
      if (current >= nextRetryAt) window.clearInterval(timer);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [nextRetryAt]);
  if (part.id === "turn-retry") {
    const label = retryStatusLabel(input ?? {}, now);
    return (
      <div className="turn-retry-row flex items-center gap-2 py-1 px-1 text-sm text-subtext">
        <Spinner />
        <span>{label}</span>
      </div>
    );
  }
  const action = parseRecoveryAction(input?.recoveryAction);
  const turnId = input?.turnId;
  const rawError = cleanToolError(part.state?.error || "");
  const errorHeadline = rawError.split("\n", 1)[0].trim();
  const label = isModelAccessLimitPart(part)
    ? m.chat_model_unavailable()
    : usageLimited ? m.chat_session_limit_reached()
    : temporaryApiError ? m.chat_panel_temporary_api_error()
    : errorHeadline || m.chat_turn_incomplete();
  const Icon = temporaryApiError ? WifiOff : usageLimited ? Gauge : TriangleAlert;
  const errorMessage = rawError || m.chat_turn_incomplete();
  return (
    <details className="turn-usage-limit group/limit text-base text-subtext">
      <summary className="flex w-fit max-w-full items-center gap-2 cursor-pointer list-none rounded-sm focus-visible:outline-2 focus-visible:outline-text [&::-webkit-details-marker]:hidden">
        <Icon size={18} className={temporaryApiError ? "shrink-0 text-subtext" : "shrink-0 text-accent-red"} aria-hidden="true" />
        <span>{label}</span>
        <ChevronRight size={16} className="shrink-0 text-text transition-transform duration-120 ease-standard group-open/limit:rotate-90 motion-reduce:transition-none" aria-hidden="true" />
      </summary>
      <pre className="mt-2 rounded-md bg-surface p-2 text-sm font-mono whitespace-pre-wrap wrap-anywhere">
        {errorMessage}
      </pre>
      {!usageLimited && onRecover && turnId && (action === "retry" || action === "continue") && (
        <Button
          type="button"
          size="small"
          className="mt-2"
          disabled={busy || recovering}
          onClick={() => onRecover(turnId, action)}
        >
          {recovering ? m.chat_starting() : action === "retry" ? m.app_retry() : m.chat_continue()}
        </Button>
      )}
    </details>
  );
}

/** Routine successful calls are static activity rows. Only failures disclose
 * raw command/output, because that detail is useful for diagnosis. A call the
 * transcript knows is still running (a long shell command, a live expert
 * transcript) keeps its label and shimmers instead of looking finished. */
export function ToolRow({
  part,
  activity,
  repeatCount = 1,
  running = false,
  onOpenFile,
  onOpenRun,
  onOpenSpawnedSession,
  runExperimentName,
  onOpenExperiment,
  experimentName,
}: {
  part: ChatPart;
  activity: ToolActivity;
  repeatCount?: number;
  running?: boolean;
  onOpenFile?: OpenTranscriptFile;
  onOpenRun?: OpenTranscriptTarget;
  onOpenSpawnedSession?: (sessionId: string) => void;
  runExperimentName?: (runId: string) => string;
  onOpenExperiment?: OpenTranscriptTarget;
  experimentName?: (experimentId: string) => string;
}) {
  const state = part.state;
  const failed = state?.status === "error";
  const errorMessage = cleanToolError(state?.error || state?.output || "");
  const hasDetail = failed && Boolean(errorMessage);
  const [detailOpen, setDetailOpen] = useState(false);
  const detailId = `tool-error-${part.id.replace(/[^A-Za-z0-9_-]/g, "-")}`;
  if (part.tool === "local_error") {
    return <div role="alert" className="flex items-start gap-2 px-1 py-1 text-sm text-accent-red"><TriangleAlert size={18} className="shrink-0" aria-hidden="true" /><span className="min-w-0 whitespace-pre-wrap wrap-anywhere">{errorMessage}</span></div>;
  }
  if (part.tool === "error") {
    return <TurnStatusRow part={part} busy={false} recovering={false} usageLimited={isUsageLimitPart(part)} />;
  }
  // Only the transcript's live tail animates: a persisted row that still
  // claims to run in a finished turn stays static.
  const live = running && state?.status === "running";
  const line = (
    <>
      {failed && <span className="sr-only">{m.chat_panel_failed()} </span>}
      {failed ? (
        <span className="flex h-6 shrink-0 items-center text-accent-red">
          <CircleX size={16} strokeWidth={1.75} className="tool-kind-icon" aria-hidden="true" />
        </span>
      ) : (
        <ToolActivityIcon activity={activity} className={live ? "tool-running-shimmer-icon" : "text-muted"} />
      )}
      <span className={`${TOOL_LINE_CLASS_NAME} ${live ? "tool-running-shimmer" : failed ? "text-accent-red group-hover/detail:text-text" : "text-subtext"}`} title={live ? activity.label : undefined}>
        <ToolActivityLabel
          activity={activity}
          onOpenFile={onOpenFile}
          onOpenRun={onOpenRun}
          onOpenSpawnedSession={onOpenSpawnedSession}
          runExperimentName={runExperimentName}
          onOpenExperiment={onOpenExperiment}
          experimentName={experimentName}
        />
        {repeatCount > 1 && (
          <span className="tool-repeat-count ms-1 text-muted font-normal" title={m.a11y_identical_calls({ count: fmtNumber(repeatCount) })}>
            ×{repeatCount}
          </span>
        )}
        {live && <span className="sr-only"> {m.activity_running()}</span>}
      </span>
    </>
  );

  if (!hasDetail) {
    return <div className="tool-row flex items-start gap-2 min-w-0 py-[3px] px-1">{line}</div>;
  }

  return (
    <div className="tool-row tool-row-error flex flex-col min-w-0">
      <div
        className="group/detail flex items-start gap-2 w-fit max-w-full py-[3px] px-1 min-w-0 rounded-sm cursor-pointer hover:bg-surface"
        onClick={toggleUnlessControl(() => setDetailOpen((current) => !current))}
      >
        {line}
        <button
          type="button"
          data-row-toggle
          className="tool-row-detail-toggle inline-flex h-6 shrink-0 items-center justify-center p-0.5 rounded-sm cursor-pointer"
          aria-expanded={detailOpen}
          aria-controls={detailId}
          aria-label={detailOpen ? m.a11y_hide_error_details({ activity: activity.label }) : m.a11y_show_error_details({ activity: activity.label })}
        >
          <ChevronRight size={16} className={`text-accent-red transition-transform duration-120 ease-standard ${detailOpen ? "rotate-90" : ""}`} />
        </button>
      </div>
      {detailOpen && (
        <div className="tool-detail mt-1 me-0 mb-1 ms-6" id={detailId}>
          <div className={TOOL_OUTPUT_CLASS_NAME}>
            {errorMessage.slice(0, 20000)}
          </div>
        </div>
      )}
    </div>
  );
}

/** Toggles the row on click, unless a nested link or button without `data-row-toggle` was hit. */
function toggleUnlessControl(toggle: () => void) {
  return (event: React.MouseEvent<HTMLElement>) => {
    const control = (event.target as Element).closest("a, button, [role='button']");
    if (control && !control.hasAttribute("data-row-toggle")) return;
    toggle();
  };
}

/** Consecutive calls render as one Codex-style activity group: a readable
 * aggregate description and a collapsible list of semantic rows. */
export function ToolGroup({
  parts,
  pendingTail,
  liveTailId = null,
  onOpenFile,
  onOpenRun,
  onOpenSpawnedSession,
  runExperimentName,
  onOpenExperiment,
  experimentName,
}: {
  parts: ChatPart[];
  pendingTail?: boolean;
  /** The tool a live transcript still reports running (expert sub-transcripts
   * have no turn-level pending tool id). It keeps its label and shimmers. */
  liveTailId?: string | null;
  onOpenFile?: OpenTranscriptFile;
  onOpenRun?: OpenTranscriptTarget;
  onOpenSpawnedSession?: (sessionId: string) => void;
  runExperimentName?: (runId: string) => string;
  onOpenExperiment?: OpenTranscriptTarget;
  experimentName?: (experimentId: string) => string;
}) {
  const [open, setOpen] = useState(false);
  const [hasOpened, setHasOpened] = useState(false);
  const toggle = () => {
    setHasOpened(true);
    setOpen((value) => !value);
  };
  const displayParts = squashToolParts(parts);
  const activities = displayParts.map(({ activity }) => activity);
  const livePart = liveTailId ? displayParts.find(({ part }) => part.id === liveTailId)?.part : undefined;
  const tail = pendingTail ? displayParts.at(-1) : undefined;
  const tailPart = tail?.part;
  const tailActivity = tail?.activity;
  const rawPending = tailPart?.state?.status !== "error"
    ? (tailActivity && activityInProgress(tailActivity)) ?? null
    : null;
  // Hold the prior label while a call lacks input, unless its name provides a
  // specific progress label already.
  const tailUnclassified = !!tailPart && tailPart.state?.status === "running" &&
    !rawPending?.progressLabel &&
    (emptyToolInput(tailPart.state?.input) || (rawPending?.kind === "command" && !inputString(tailPart.state?.input ?? {}, "command", "cmd")));
  const pendingActivity = useDwelledActivity(rawPending, tailUnclassified);
  const shimmering = useDelayedToolShimmer(pendingActivity != null || livePart != null);
  const iconActivity = pendingActivity ?? groupIconActivity(activities);
  const summaryLabel = pendingActivity
    ? pendingActivity.label
    : m.chat_panel_used_tools();
  if (parts.length === 1) {
    if (pendingActivity) {
      return (
        <div className="tool-group my-3.5 mx-0">
          <div className="tool-row flex items-start gap-2 min-w-0 py-[3px] px-1 text-base leading-6 text-subtext">
            <ToolActivityIcon activity={pendingActivity} className={shimmering ? "tool-running-shimmer-icon" : "text-muted"} />
            <span
              className={`${shimmering ? "tool-running-shimmer" : ""} min-w-0 line-clamp-2 break-words`}
              title={summaryLabel}
            >
              <ToolActivityLabel
                activity={pendingActivity}
                onOpenFile={onOpenFile}
                onOpenRun={onOpenRun}
                onOpenSpawnedSession={onOpenSpawnedSession}
                runExperimentName={runExperimentName}
                onOpenExperiment={onOpenExperiment}
                experimentName={experimentName}
              />
            </span>
          </div>
        </div>
      );
    }
    return (
      <div className="tool-group my-3.5 mx-0">
        <ToolRow
          part={parts[0]}
          activity={displayParts[0].activity}
          running={shimmering && livePart?.id === parts[0].id}
          onOpenFile={onOpenFile}
          onOpenRun={onOpenRun}
          onOpenSpawnedSession={onOpenSpawnedSession}
          runExperimentName={runExperimentName}
          onOpenExperiment={onOpenExperiment}
          experimentName={experimentName}
        />
      </div>
    );
  }

  return (
    <div className="tool-group my-3.5 mx-0">
      <div
        className="tool-group-summary flex items-start gap-2 w-fit max-w-full py-[3px] px-1 text-base leading-6 text-subtext text-start cursor-pointer"
        onClick={toggleUnlessControl(toggle)}
      >
        <ToolActivityIcon activity={iconActivity} className={shimmering ? "tool-running-shimmer-icon" : "text-muted"} />
        {pendingActivity ? (
          <span
            className={`tool-group-label min-w-0 line-clamp-2 break-words ${shimmering ? "tool-running-shimmer" : ""}`}
            title={summaryLabel}
          >
            <ToolActivityLabel
              activity={pendingActivity}
              onOpenFile={onOpenFile}
              onOpenRun={onOpenRun}
              onOpenSpawnedSession={onOpenSpawnedSession}
              runExperimentName={runExperimentName}
              onOpenExperiment={onOpenExperiment}
              experimentName={experimentName}
            />
          </span>
        ) : (
          <button
            type="button"
            className="tool-group-label min-w-0 whitespace-normal break-words cursor-pointer text-start"
            data-row-toggle
            aria-expanded={open}
          >
            {summaryLabel}
          </button>
        )}
        <button
          type="button"
          className="tool-group-chevron-button inline-flex h-6 shrink-0 items-center justify-center p-px cursor-pointer rounded-sm"
          data-row-toggle
          aria-expanded={open}
          aria-label={open ? m.chat_collapse_tool_activity() : m.chat_expand_tool_activity()}
        >
          <ChevronRight size={16} className={`tool-chevron text-muted transition-[transform,color] duration-120 ease-standard [&.open]:rotate-90 ${open ? "open" : ""}`} />
        </button>
      </div>
      <div
        className={`tool-group-disclosure ${open ? "open" : ""}`}
        aria-hidden={!open}
        inert={!open}
      >
        <div className="tool-group-disclosure-inner">
          <div className="tool-group-rows flex flex-col gap-px mt-0.5 me-0 mb-1 ms-6">
            {hasOpened && displayParts.map(({ part, count, activity }) => (
              <ToolRow
                key={part.id}
                part={part}
                repeatCount={count}
                activity={activity}
                running={shimmering && livePart?.id === part.id}
                onOpenFile={onOpenFile}
                onOpenRun={onOpenRun}
                onOpenSpawnedSession={onOpenSpawnedSession}
                runExperimentName={runExperimentName}
                onOpenExperiment={onOpenExperiment}
                experimentName={experimentName}
              />
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
