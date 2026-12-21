import {
  ChevronLeft,
  ChevronRight,
  CircleX,
  Copy,
  FileText,
  Pencil,
  SquareTerminal,
  Users,
} from "lucide-react";
import { memo, useEffect, useRef, useState } from "react";
import {
  chatAttachmentUrl,
  fmtDuration,
  fmtNumber,
  type ChatMessage,
  type ChatPart,
  type PromptAnswer,
  type SkillInfo,
} from "../../api";
import { recoveryAction as parseRecoveryAction } from "../../chatRecovery";
import {
  isTurnStatusPart,
  isUsageLimitPart,
  partIsVisible,
  partsTailToolId,
  responseText,
  runningTailToolId,
  shellExchangePart,
  splitTurnParts,
  withoutDuplicateTurnError,
} from "../../chatRendering";
import { canonicalSkillName } from "../../composerCommands";
import type { ComposerAnnotation } from "../../composerStash";
import { autoDir } from "../../i18n";
import { useLocale } from "../../locale";
import type { ImageCandidate } from "../../markdownTarget";
import { m } from "../../paraglide/messages.js";
import { getLocale } from "../../paraglide/runtime.js";
import { LOCAL_PREFIX } from "../../queries/chatState";
import { tabOpenGestureHandlers, type TabOpenIntent } from "../../tabPreview";
import { researchLeadAvatarSrc } from "../../workflow/agentAvatar.ts";
import { MaterialChip } from "../MaterialChip";
import { Md } from "../Md";
import { useReadOnlyWorkspace } from "../ReadOnlyWorkspace";
import { MessageWithChips } from "../SkillChips";
import { Button, IconButton, showAlert } from "../ui";
import { AnnotationsPopover } from "./annotations";
import { PROMPT_ACTIONS_CLASS_NAME, PromptCard } from "./PromptCard";
import {
  cleanToolError,
  inputString,
  toolActivity,
  type OpenSubagent,
  type OpenTranscriptFile,
  type OpenTranscriptTarget,
} from "./toolActivity";
import {
  activityInProgress,
  permissionActivityLabel,
  TOOL_LINE_CLASS_NAME,
  TOOL_OUTPUT_CLASS_NAME,
  ToolActivityIcon,
  ToolGroup,
  TurnStatusRow,
  useDelayedToolShimmer,
} from "./ToolViews";

/** Whether a message renders anything once resolved-permission cards vanish —
 * a bridge permission card rides its own message, so resolving it leaves the
 * message empty and it must drop out of the transcript entirely. */
export function messageHasVisibleContent(m: ChatMessage, activePermissionId?: string | null): boolean {
  if (m.role === "user") return true;
  return m.parts.some((part) => partIsVisible(part, activePermissionId));
}

/** Resolve an `image` (attachment) part into what the transcript renders: a
 * source URL, whether it's a PDF (file chip vs inline image), and a name. */
function attachmentPartView(p: ChatPart): { src: string; isPdf: boolean; name: string } {
  const raw = p.text ?? "";
  const src = raw.startsWith("data:") ? raw : chatAttachmentUrl(raw);
  // Server file names embed the original after a `__` marker; optimistic parts
  // carry the real name on the part instead (no server file yet).
  const derived = raw.startsWith("data:")
    ? ""
    : raw.includes("__")
      ? raw.slice(raw.indexOf("__") + 2)
      : raw;
  const name = p.name || derived || "attachment";
  const isPdf =
    raw.startsWith("data:application/pdf") || /\.pdf$/i.test(name) || /\.pdf$/i.test(raw);
  return { src, isPdf, name };
}

export async function copyToClipboard(text: string) {
  try {
    if (!navigator.clipboard) throw new Error(m.file_tree_clipboard_unavailable());
    await navigator.clipboard.writeText(text);
    showAlert(m.common_copied(), "success");
  } catch (error) {
    showAlert(error instanceof Error ? error.message : String(error), "error");
  }
}

export function downloadMarkdown(fileName: string, markdown: string) {
  const url = URL.createObjectURL(new Blob([markdown], { type: "text/markdown;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  // Safari ignores a detached anchor and cancels a download whose blob is revoked too early.
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** The pager stays visible once a prompt has more than one version — hiding it
 * would leave no sign that the other versions exist. */
function ForkControls({
  text,
  createdAt,
  count,
  index,
  prevId,
  nextId,
  onSelect,
  pagerDisabled,
  onEdit,
  editDisabled,
}: {
  text: string;
  createdAt: number;
  count: number;
  index: number;
  prevId?: string;
  nextId?: string;
  onSelect: (leafId: string) => void;
  pagerDisabled: boolean;
  onEdit: () => void;
  editDisabled: boolean;
}) {
  const readOnly = useReadOnlyWorkspace();
  const many = count > 1;
  const sentAt = new Date(createdAt);
  const copy = () => copyToClipboard(text);
  return (
    <div
      className={`fork-controls flex items-center gap-0.5 transition-opacity duration-80 ease-standard ${
        many ? "opacity-100" : "opacity-0 group-hover/turn:opacity-100 group-focus-within/turn:opacity-100"
        }`}
    >
      {many && (
        <>
          <IconButton size="small"
            title={m.chat_panel_previous_version()}
            aria-label={m.chat_panel_previous_version()}
            disabled={pagerDisabled || !prevId}
            onClick={() => prevId && onSelect(prevId)}
          >
            <ChevronLeft size={14} />
          </IconButton>
          <span className="fork-count text-xs text-subtext tabular-nums select-none">
            {index + 1}/{count}
          </span>
          <IconButton size="small"
            title={m.chat_panel_next_version()}
            aria-label={m.chat_panel_next_version()}
            disabled={pagerDisabled || !nextId}
            onClick={() => nextId && onSelect(nextId)}
          >
            <ChevronRight size={14} />
          </IconButton>
        </>
      )}
      <div className="flex items-center gap-0.5 opacity-0 group-hover/turn:opacity-100 group-focus-within/turn:opacity-100 transition-opacity duration-80 ease-standard">
        <time dateTime={sentAt.toISOString()} className="text-xs text-subtext tabular-nums me-2">
          {sentAt.toLocaleTimeString(getLocale(), { hour: "numeric", minute: "2-digit" })}
        </time>
        <IconButton size="small" aria-label={m.md_copy()} disabled={!text} onClick={copy}>
          <Copy size={13} />
        </IconButton>
      </div>
      {!readOnly && <IconButton size="small"
        title={m.chat_panel_edit_and_re_send()}
        aria-label={m.chat_panel_edit_and_re_send()}
        disabled={editDisabled}
        onClick={onEdit}
      >
        <Pencil size={13} />
      </IconButton>}
    </div>
  );
}

/** Memoized: streaming re-broadcasts the whole updated message up to ~13x/sec, and
 * `upsertMessage` preserves object identity for every untouched message — so
 * only the message actually being streamed re-renders (and re-parses its
 * markdown/KaTeX), not the entire transcript. Callback props must stay
 * referentially stable for this to hold (see the useCallback/useMemo wiring
 * in ChatPanel). `Transcript` adds a second boundary for the other hot
 * path — composer keystrokes re-render ChatPanel itself, and the transcript
 * memo stops those from touching the rows at all. */
export const Message = memo(function Message({
  message,
  speaker,
  activePermissionId,
  pendingTailToolId,
  onOpenFile,
  resolveFilePath,
  resolveImageSrc,
  onOpenRun,
  onOpenSpawnedSession,
  runExperimentName,
  onOpenExperiment,
  experimentName,
  onRespond,
  onOpenPlan,
  onOpenSubagent,
  busy = false,
  recoveringTurnId,
  onRecover,
  skills,
  predictTextTail = false,
  forkCount,
  forkIndex = 0,
  forkPrevId,
  forkNextId,
  forkDisabled,
  branchDisabled,
  onFork,
  onSelectFork,
}: {
  message: ChatMessage;
  /** 研究/工作流会话里这条回答的发言人（研究负责人或专家名）；普通对话为空。 */
  speaker?: string | null;
  activePermissionId: string | null;
  pendingTailToolId?: string | null;
  onOpenFile?: OpenTranscriptFile;
  resolveFilePath?: (path: string) => string | null;
  resolveImageSrc?: (src: string) => ImageCandidate[];
  onOpenRun?: OpenTranscriptTarget;
  onOpenSpawnedSession?: (sessionId: string) => void;
  runExperimentName?: (runId: string) => string;
  onOpenExperiment?: OpenTranscriptTarget;
  experimentName?: (experimentId: string) => string;
  onRespond?: (answer: PromptAnswer) => void;
  /** Open a plan's full markdown in the right pane (plan cards/strip). */
  onOpenPlan?: (plan: string, promptId: string, intent: TabOpenIntent) => void;
  /** Open a sub-agent's transcript in the right pane (spawn-row "view"). */
  onOpenSubagent?: OpenSubagent;
  busy?: boolean;
  recoveringTurnId?: string | null;
  onRecover?: (turnId: string, action: "retry" | "continue") => void;
  /** Known slash-skills, for rendering a `/name` token as a command chip. */
  skills?: SkillInfo[];
  predictTextTail?: boolean;
  /** Set only on a user message, the one bearer of the fork controls. */
  forkCount?: number;
  forkIndex?: number;
  forkPrevId?: string;
  forkNextId?: string;
  forkDisabled: boolean;
  /** Paging between forks is a read-only pointer move, so it stays available
   * when editing does not (an unavailable harness still has branches to read). */
  branchDisabled: boolean;
  onFork: (messageId: string, text: string) => void;
  onSelectFork: (leafId: string) => void;
}) {
  useLocale();
  const readOnly = useReadOnlyWorkspace();
  // Editing re-asks as a new fork rather than rewriting history, so the original
  // stays reachable through the pager.
  const [editDraft, setEditDraft] = useState<string | null>(null);
  const shell = shellExchangePart(message);
  if (shell) return <ShellExchangeCard part={shell} />;
  if (message.role === "user") {
    const text = message.parts
      .filter((p) => p.type === "text")
      .map((p) => p.text ?? "")
      .join("\n");
    // Known `/command` tokens render as the chips the composer showed, where
    // they were typed. Unknown commands (or skills removed since) stay plain text.
    const isCommand = (name: string) => !!skills?.some((s) => s.name === canonicalSkillName(name));
    // Optimistic parts carry a data URL; server parts carry a file name.
    const attachments = (readOnly && !readOnly.native ? [] : message.parts)
      .filter((p) => p.type === "image" && p.text)
      .map(attachmentPartView);
    const images = attachments.filter((a) => !a.isPdf);
    const files = attachments.filter((a) => a.isPdf);
    const annotations: ComposerAnnotation[] = message.parts
      .filter((part) => part.type === "annotation" && part.text)
      .map((part) => ({
        id: part.id,
        text: part.text ?? "",
      }));
    if (editDraft !== null) {
      const submit = () => {
        const next = editDraft.trim();
        // Closing the editor on a send that cannot run would drop the edit with
        // nothing to show for it.
        if (!next || forkDisabled) return;
        setEditDraft(null);
        onFork(message.id, next);
      };
      return (
        <div className="msg-user-group ms-auto self-end flex w-full max-w-[88%] flex-col items-end gap-1.5">
          <div className="msg-user-edit w-full bg-panel rounded-[16px] py-2.5 px-[15px] flex flex-col gap-2">
            <textarea
              dir="auto"
              className="w-full bg-transparent text-base text-text resize-none outline-none field-sizing-content min-h-16"
              aria-label={m.chat_panel_edit_message()}
              value={editDraft}
              autoFocus
              onChange={(e) => setEditDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) {
                  e.stopPropagation();
                  return;
                }
                if (e.key === "Escape") {
                  e.preventDefault();
                  setEditDraft(null);
                } else if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  submit();
                }
              }}
            />
            <div className={`${PROMPT_ACTIONS_CLASS_NAME} justify-end`}>
              <Button size="small" onClick={() => setEditDraft(null)}>
                {m.chat_panel_cancel()}
              </Button>
              <Button
                size="small"
                variant="primary"
                onClick={submit}
                disabled={forkDisabled || !editDraft.trim()}
              >
                {m.chat_panel_send()}
              </Button>
            </div>
          </div>
        </div>
      );
    }
    return (
      <div className="msg-user-group group/turn ms-auto self-end flex max-w-[88%] flex-col items-end gap-1.5">
        {annotations.length > 0 && (
          <AnnotationsPopover annotations={annotations} variant="sent" />
        )}
        <div dir="auto" className="msg-user max-w-full bg-panel rounded-[16px] py-2.5 px-[15px] text-base whitespace-pre-wrap wrap-anywhere [&_.skill-chip]:align-baseline">
          <MessageWithChips text={text} isCommand={isCommand} />
          {readOnly && !readOnly.native && message.parts.filter((part) => part.type === "image").map((part) => <div key={part.id} className="mt-2 text-sm text-subtext">附件：{part.name || "原会话附件"}（请在已公开文件中查看）</div>)}
          {images.length > 0 && (
            <div className="msg-images flex flex-wrap gap-1.5 mt-2 [&_img]:max-w-55 [&_img]:max-h-40 [&_img]:border [&_img]:border-border-variant [&_img]:rounded-xs [&_img]:block">
              {images.map((a, i) => (
                <a key={i} href={a.src} target="_blank" rel="noreferrer">
                  <img src={a.src} alt={m.chat_attachment_alt()} />
                </a>
              ))}
            </div>
          )}
          {message.parts.filter(p => p.type === "pending-material").map(p => <span key={p.id} className="mt-2 text-xs text-subtext">{p.name} · 正在发送</span>)}
          {message.parts.filter(p => p.type === "material" && p.text).map(p => <MaterialChip key={p.id} id={p.text!} />)}
          {files.length > 0 && (
            <div className="msg-files flex flex-wrap gap-1.5 mt-2">
              {files.map((a, i) => (
                <a key={i} className="msg-file inline-flex items-center gap-1.5 max-w-60 py-1.5 px-2.5 border border-border-variant rounded-sm text-text no-underline [&:hover]:border-text [&_span]:overflow-hidden [&_span]:text-ellipsis [&_span]:whitespace-nowrap" href={a.src} target="_blank" rel="noreferrer">
                  <FileText size={15} />
                  <span>{a.name}</span>
                </a>
              ))}
            </div>
          )}
        </div>
        {forkCount !== undefined && (
          <ForkControls
            text={text}
            createdAt={message.createdAt}
            count={forkCount}
            index={forkIndex}
            prevId={forkPrevId}
            nextId={forkNextId}
            onSelect={onSelectFork}
            pagerDisabled={branchDisabled}
            onEdit={() => setEditDraft(text)}
            editDisabled={forkDisabled}
          />
        )}
      </div>
    );
  }
  const usageLimit = message.parts.find((part) => part.type === "tool" && isUsageLimitPart(part));
  const turnStatus = message.parts.find(isTurnStatusPart) ?? usageLimit;
  const turnParts = message.parts.filter((part) => part !== turnStatus && !(usageLimit && isUsageLimitPart(part)));
  const regularParts = withoutDuplicateTurnError(turnParts, turnStatus);
  const temporaryApiError = regularParts.length < turnParts.length && turnParts.at(-1)?.tool === "api_error";
  const copyText = predictTextTail && !message.completedAt ? "" : responseText(message);
  return (
    <div className="msg-assistant group/turn text-base leading-[1.62] text-text min-w-0">
      {speaker ? <SpeakerLabel name={speaker} /> : null}
      <AssistantTurn message={message} parts={regularParts} options={{
        activePermissionId,
        pendingTailToolId,
        onOpenFile,
        resolveFilePath,
        resolveImageSrc,
        onOpenRun,
        onOpenSpawnedSession,
        runExperimentName,
        onOpenExperiment,
        experimentName,
        onRespond,
        onOpenPlan,
        onOpenSubagent,
        predictTextTail,
      }} />
      {turnStatus && (
        <TurnStatusRow
          part={turnStatus}
          usageLimited={Boolean(usageLimit)}
          temporaryApiError={temporaryApiError}
          busy={busy}
          recovering={recoveringTurnId === turnStatus.state?.input?.turnId}
          onRecover={onRecover}
        />
      )}
      {copyText && (
        <div className="flex opacity-0 transition-opacity duration-80 ease-standard group-hover/turn:opacity-100 group-focus-within/turn:opacity-100">
          <IconButton
            size="small"
            title={m.chat_copy_response()}
            aria-label={m.chat_copy_response()}
            onClick={() => void copyToClipboard(copyText)}
          >
            <Copy size={13} />
          </IconButton>
        </div>
      )}
    </div>
  );
});

/** 多专家对话里标明这条回答的发言人；普通一对一对话不传 speaker，保持匿名。
 * 研究负责人用专属头像，其他发言人保持通用图标，避免把自定义专家误认成内置专家。 */
function SpeakerLabel({ name }: { name: string }) {
  return (
    <div className="msg-speaker mb-2 flex items-center gap-2.5 text-sm font-medium text-text" data-speaker-name={name}>
      {name === "研究负责人"
        ? <img src={researchLeadAvatarSrc()} alt="" className="size-7 shrink-0 rounded-lg border border-border bg-background object-cover" />
        : <Users size={15} className="shrink-0" aria-hidden="true" />}
      <span className="min-w-0 truncate">{name}</span>
    </div>
  );
}

const TURN_MARKER_TOOLS = new Set(["provider_switch", "compacted"]);

/** Whether `message` belongs to a turn that takes an earlier failed turn's place: shell
 * exchanges, local send errors, agent switches, compactions and standalone approvals start none. */
export function startsTurn(message: ChatMessage) {
  if (message.id.startsWith(LOCAL_PREFIX)) return false;
  if (message.role === "user") return !shellExchangePart(message);
  return !message.parts.every((part) => (part.tool && TURN_MARKER_TOOLS.has(part.tool))
    || (part.type === "prompt" && part.prompt?.kind === "permission"));
}

function AssistantTurn({ message, parts, options }: {
  message: ChatMessage;
  parts: ChatPart[];
  options: Parameters<typeof renderParts>[1];
}) {
  const streaming = options.predictTextTail ?? false;
  const { work, answer } = splitTurnParts(parts, streaming);
  const [expanded, setExpanded] = useState(false);
  const [, tick] = useState(0);
  useEffect(() => {
    if (!streaming || message.completedAt != null || work.length === 0) return;
    const timer = window.setInterval(() => tick((value) => value + 1), 1000);
    return () => window.clearInterval(timer);
  }, [streaming, message.completedAt, work.length]);
  if (work.length === 0) return <>{renderParts(answer, options)}</>;
  const end = message.completedAt ?? (streaming ? Date.now() : null);
  const elapsed = end === null ? null : end - message.createdAt;
  const duration = elapsed === null ? null : elapsed < 60_000 || elapsed >= 3_600_000
    ? fmtDuration(elapsed)
    : m.chat_work_duration({ minutes: fmtNumber(Math.floor(elapsed / 60_000)), seconds: fmtNumber(Math.floor(elapsed / 1000) % 60) });
  return (
    <>
      <div className="turn-work mb-4">
        <button
          type="button"
          className="flex w-full items-center gap-1.5 border-b border-border/50 pb-2 text-start text-base text-subtext cursor-pointer hover:text-text focus-visible:outline-2 focus-visible:outline-primary"
          aria-expanded={expanded}
          data-work-toggle
          onClick={() => setExpanded((value) => !value)}
        >
          <span>{duration === null ? m.chat_work_details() : m.chat_worked_for({ duration })}</span>
          <ChevronRight size={16} className={`shrink-0 text-muted transition-transform duration-200 ease-standard motion-reduce:transition-none ${expanded ? "rotate-90" : ""}`} />
        </button>
        <div className={`tool-group-disclosure ${expanded ? "open" : ""}`} aria-hidden={!expanded} inert={!expanded}>
          <div className="tool-group-disclosure-inner">
            <div className="turn-work-content pt-4">{renderParts(work, { ...options, predictTextTail: false, pendingTailToolId: null })}</div>
          </div>
        </div>
      </div>
      <div className="turn-answer">{renderParts(answer, options)}</div>
    </>
  );
}

/** A composer `!` command and what it printed: the user's own shell run, shown
 * where it happened on the branch. */
function ShellExchangeCard({ part }: { part: ChatPart }) {
  const state = part.state;
  const command = inputString(state?.input ?? {}, "command") ?? "";
  const running = state?.status === "running";
  const failed = state?.status === "error";
  const exitCode = typeof state?.input?.exitCode === "number" ? state.input.exitCode : null;
  const output = [state?.output, state?.error].filter(Boolean).join("\n");
  const footer = running
    ? m.activity_running()
    : failed && exitCode !== null
      ? m.chat_bash_exit_code({ code: fmtNumber(exitCode) })
      : null;
  return (
    <div className="msg-shell ms-auto self-end flex w-full max-w-[88%] flex-col items-stretch gap-1.5">
      <div dir="ltr" className="max-w-full bg-panel rounded-[16px] py-2.5 px-[15px] text-base">
        <div className="flex items-start gap-2 font-mono text-sm text-text whitespace-pre-wrap wrap-anywhere">
          <span className="sr-only">{m.chat_panel_bash()} </span>
          <SquareTerminal
            size={16}
            strokeWidth={1.6}
            className={`mt-0.5 shrink-0 ${failed ? "text-accent-red" : "text-muted"}`}
            aria-hidden="true"
          />
          <span>{command}</span>
        </div>
        {output && (
          <div className={`${TOOL_OUTPUT_CLASS_NAME} mt-2`}>
            {output.slice(0, 20000)}
          </div>
        )}
        {footer && (
          <div className={`mt-1.5 text-xs ${failed ? "text-accent-red" : "text-muted"}`}>{footer}</div>
        )}
      </div>
    </div>
  );
}

/** Shared assistant-parts renderer, reused for a message body and (recursively)
 * for a sub-agent's nested transcript. Coalesces consecutive tool parts into one
 * collapsed group (Claude-desktop style); text / prompt parts break a run and
 * render inline, while reasoning parts are never rendered. A sub-agent spawn
 * part (tool `subagent`) also breaks the run and renders as its own nested
 * block. */
export function renderParts(
  parts: ChatPart[],
  opts: {
    activePermissionId?: string | null;
    pendingTailToolId?: string | null;
    onOpenFile?: OpenTranscriptFile;
    resolveFilePath?: (path: string) => string | null;
    resolveImageSrc?: (src: string) => ImageCandidate[];
    onOpenRun?: OpenTranscriptTarget;
    onOpenSpawnedSession?: (sessionId: string) => void;
    runExperimentName?: (runId: string) => string;
    onOpenExperiment?: OpenTranscriptTarget;
    experimentName?: (experimentId: string) => string;
    onRespond?: (answer: PromptAnswer) => void;
    onOpenPlan?: (plan: string, promptId: string, intent: TabOpenIntent) => void;
    onOpenSubagent?: OpenSubagent;
    predictTextTail?: boolean;
  },
): React.ReactNode[] {
  const {
    activePermissionId,
    pendingTailToolId,
    onOpenFile,
    resolveFilePath,
    resolveImageSrc,
    onOpenRun,
    onOpenSpawnedSession,
    runExperimentName,
    onOpenExperiment,
    experimentName,
    onRespond,
    onOpenPlan,
    onOpenSubagent,
    predictTextTail = false,
  } = opts;
  // A steer never becomes the tail — the streaming caret belongs on the
  // assistant text it interrupted.
  const visibleTail = parts
    .filter((part) => part.type !== "steer" && partIsVisible(part, activePermissionId))
    .at(-1);
  const rendered: React.ReactNode[] = [];
  let toolRun: ChatPart[] = [];
  const flushTools = () => {
    if (toolRun.length === 0) return;
    rendered.push(
      <ToolGroup
        key={`tg-${toolRun[0].id}`}
        parts={toolRun}
        pendingTail={toolRun.some((part) => part.id === pendingTailToolId)}
        liveTailId={runningTailToolId(toolRun, predictTextTail)}
        onOpenFile={onOpenFile}
        onOpenRun={onOpenRun}
        onOpenSpawnedSession={onOpenSpawnedSession}
        runExperimentName={runExperimentName}
        onOpenExperiment={onOpenExperiment}
        experimentName={experimentName}
      />,
    );
    toolRun = [];
  };
  for (const part of parts) {
    // A part that renders nothing must not break a tool run either — e.g. the
    // empty reasoning parts encrypted-thinking models produced (stored
    // transcripts predating the ingest-side skip still carry them), or a
    // resolved permission card. Without this, each invisible part splits
    // consecutive tools into single-row groups.
    if (!partIsVisible(part, activePermissionId)) continue;
    if (part.type === "tool" && part.tool === "api_error") {
      flushTools();
      rendered.push(<TurnStatusRow key={part.id} part={part} busy={false} recovering={false} temporaryApiError />);
      continue;
    }
    // A sub-agent spawn part streams its own transcript in `children` — render
    // it as a standalone nested block, not folded into a tool run. Codex tags
    // its rows `subagent`; Claude's `Task`/`Agent` and OpenCode's `task` are
    // spawn tools by name (a prose-only agent may have zero children yet still
    // carry a final report); anything else with children streamed into it is a
    // spawn too.
    if (
      part.type === "tool" &&
      (isSpawnTool(part.tool) || (part.children?.length ?? 0) > 0)
    ) {
      flushTools();
      rendered.push(
        <SubagentBlock
          key={part.id}
          part={part}
          // A spawn row runs in parallel with whatever streams after it, so its
          // shimmer follows its own status while the turn is live — the shared
          // tail-tool id only ever points at one row and would freeze the rest.
          pendingTail={(predictTextTail && part.state?.status === "running") || part.id === pendingTailToolId}
          onOpenSubagent={onOpenSubagent}
        />,
      );
      continue;
    }
    if (part.type === "tool") {
      toolRun.push(part);
      continue;
    }
    flushTools();
    // The visibility skip above guarantees text parts here are non-empty and
    // that reasoning parts never reach this point.
    if (part.type === "text")
      rendered.push(
        <Md
          key={part.id}
          text={part.text!}
          onOpenFile={onOpenFile}
          resolveFilePath={resolveFilePath}
          resolveImageSrc={resolveImageSrc}
          onOpenRun={onOpenRun}
          predict={predictTextTail && part.id === visibleTail?.id}
        />,
      );
    else if (part.type === "steer")
      // A message the user sent into this turn while it ran — the same bubble a
      // user message gets, sitting where the agent received it.
      rendered.push(
        <div
          key={part.id}
          dir="auto"
          role="note"
          aria-label={m.chat_panel_you_mid_task()}
          className="msg-steer my-2 ms-auto w-fit max-w-[88%] bg-panel rounded-[16px] py-2.5 px-[15px] text-base whitespace-pre-wrap wrap-anywhere"
        >
          {part.text}
        </div>,
      );
    else if (part.type === "prompt" && part.prompt)
      rendered.push(
        <PromptCard
          key={part.id}
          part={part}
          onRespond={onRespond}
          onOpenFile={onOpenFile}
          onOpenPlan={onOpenPlan}
        />,
      );
  }
  flushTools();
  return rendered;
}

/** A sub-agent spawn row's display title — what its tab is named. */
export function spawnRowTitle(part: ChatPart): string {
  return toolActivity(part).label;
}

/** Whether a tool name is a sub-agent spawn: codex tags rows `subagent`,
 * Claude spawns via `Task`/`Agent`, OpenCode via `task`. */
function isSpawnTool(tool: string | undefined): boolean {
  const name = (tool ?? "").toLowerCase();
  return name === "subagent" || name === "task" || name === "agent";
}

/** The spawn tool result that stands in for a prose-less sub-agent transcript
 * (a sync Claude agent's final report is delivered as the tool output). The
 * async-launch acknowledgement is internal metadata, not a report — newly
 * stored parts omit it, and the prefix guard covers older transcripts. */
function spawnFinalReport(part: ChatPart): string {
  const output = part.state?.status === "completed" ? (part.state?.output ?? "") : "";
  return output.startsWith("Async agent launched") ? "" : output;
}

/** Find a part by id anywhere in a parts tree (depth-first). Used by the
 * end-pane sub-agent tab to locate a spawn part across a session's messages. */
export function findPartById(parts: ChatPart[], id: string): ChatPart | null {
  for (const part of parts) {
    if (part.id === id) return part;
    const nested = part.children && findPartById(part.children, id);
    if (nested) return nested;
  }
  return null;
}

/** The sub-agent's transcript, rendered standalone in the end-pane tab (the
 * only place the transcript is shown — the inline row just opens this). Reuses
 * `renderParts`, so nested sub-agents are themselves click-to-open rows. */
export function SubagentTranscript({
  spawn,
  onOpenFile,
  resolveFilePath,
  resolveImageSrc,
  onOpenRun,
  runExperimentName,
  onOpenExperiment,
  experimentName,
  onOpenSubagent,
}: {
  spawn: ChatPart;
  onOpenFile?: OpenTranscriptFile;
  resolveFilePath?: (path: string) => string | null;
  resolveImageSrc?: (src: string) => ImageCandidate[];
  onOpenRun?: OpenTranscriptTarget;
  runExperimentName?: (runId: string) => string;
  onOpenExperiment?: OpenTranscriptTarget;
  experimentName?: (experimentId: string) => string;
  onOpenSubagent?: OpenSubagent;
}) {
  const parts = spawn.children ?? [];
  const running = spawn.state?.status === "running";
  const errored = spawn.state?.status === "error";
  const errorMessage = errored
    ? cleanToolError(spawn.state?.error || spawn.state?.output || "")
    : "";
  // Gate the empty state on what actually renders, not the raw part count — a
  // stored transcript of nothing but invisible parts must still read as empty.
  const rendered = renderParts(parts, {
    onOpenFile,
    resolveFilePath,
    resolveImageSrc,
    onOpenRun,
    runExperimentName,
    onOpenExperiment,
    experimentName,
    onOpenSubagent,
    predictTextTail: running,
    // Same contract as the main transcript's streamTailTool: while the
    // sub-agent runs, its tail tool (completed or not) keeps the group lit.
    pendingTailToolId: running ? partsTailToolId(parts) : null,
  });
  // Claude Code forwards a sub-agent's tool activity but never its text/thinking
  // blocks — the final report only exists as the spawn tool's result. When the
  // streamed transcript carries no prose of its own, close it with that report.
  const hasProseChild = parts.some((p) => p.type === "text" && !!p.text);
  const finalReport = hasProseChild ? "" : spawnFinalReport(spawn);
  return (
    <div className="msg-assistant text-base leading-[1.62] text-text min-w-0">
      {errored && <span className="sr-only">{m.chat_panel_failed()} </span>}
      {errorMessage && (
        <div className={TOOL_OUTPUT_CLASS_NAME}>
          {errorMessage.slice(0, 20000)}
        </div>
      )}
      {rendered.length === 0 && !finalReport && !errorMessage ? (
        <div className="subagent-empty py-[3px] px-1 text-sm text-muted">{running ? m.chat_working() : m.chat_no_activity()}</div>
      ) : (
        <>
          {rendered}
          {finalReport && <Md text={finalReport} onOpenFile={onOpenFile} onOpenRun={onOpenRun} />}
        </>
      )}
    </div>
  );
}

/** A Codex/Claude/OpenCode sub-agent spawn row: a one-liner (icon + label)
 * whether the agent is running (shimmer) or done. Click-to-open — the
 * transcript shows in a right-side panel tab, never inline — when there is
 * anything to open (streamed children, a final report, or an error); a pure
 * interaction marker renders as an inert status line instead. */
function SubagentBlock({
  part,
  pendingTail,
  onOpenSubagent,
}: {
  part: ChatPart;
  pendingTail?: boolean;
  onOpenSubagent?: OpenSubagent;
}) {
  const errored = part.state?.status === "error";
  const errorMessage = cleanToolError(part.state?.error || part.state?.output || "");
  const activity = pendingTail && !errored
    ? activityInProgress(toolActivity(part))
    : toolActivity(part);
  const shimmering = useDelayedToolShimmer(Boolean(pendingTail && !errored));
  // Openable when there is anything to show in the tab: streamed children, a
  // final report standing in for them, or an error. Only a pure interaction
  // marker (codex's "reported back" rows) is inert.
  const inert = (part.children?.length ?? 0) === 0 && !errored && !spawnFinalReport(part);
  const line = (
    <>
      {errored && <span className="sr-only">{m.chat_panel_failed()} </span>}
      {errored ? (
        <span className="flex h-6 shrink-0 items-center text-accent-red">
          <CircleX size={16} strokeWidth={1.75} className="subagent-icon" aria-hidden="true" />
        </span>
      ) : (
        <ToolActivityIcon activity={activity} className={`subagent-icon ${shimmering ? "tool-running-shimmer-icon" : "text-muted"}`} />
      )}
      {/* Spawn rows read as activity, not prose — gray like the tool rows
          around them. */}
      <span className={`${TOOL_LINE_CLASS_NAME} ${shimmering ? "tool-running-shimmer" : errored ? "text-accent-red" : "text-subtext"}`}>{activity.label}</span>
    </>
  );
  // Only a row that actually owns a transcript is click-to-open. Codex's
  // interaction markers (and a spawn row before any activity arrived) have no
  // children — offering a transcript there opens an empty pane.
  if (inert) {
    return (
      <div className="subagent-row flex items-start gap-2 w-full my-3.5 mx-0 py-[3px] px-1 text-text text-base text-start rounded-sm">
        {line}
      </div>
    );
  }
  return (
    <button
      className="subagent-row flex items-start gap-2 w-full my-3.5 mx-0 py-[3px] px-1 cursor-pointer text-text text-base text-start rounded-sm [&:hover:not(:disabled)]:bg-surface [&:disabled]:cursor-default"
      title={errored && errorMessage ? errorMessage : m.chat_open_subagent_transcript()}
      {...tabOpenGestureHandlers<HTMLButtonElement>((intent) =>
        onOpenSubagent?.(part.id, activity.label, intent),
      )}
      disabled={!onOpenSubagent}
    >
      {line}
      <span className="subagent-row-chevron flex h-6 shrink-0 items-center text-muted">
        <ChevronRight size={12} />
      </span>
    </button>
  );
}

interface AnnouncedToolState {
  status: string;
  part: ChatPart;
}

function latestToolStates(messages: ChatMessage[]): { messageId: string; states: Map<string, AnnouncedToolState> } {
  const states = new Map<string, AnnouncedToolState>();
  let message: ChatMessage | undefined;
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messages[index].role !== "assistant") continue;
    message = messages[index];
    break;
  }
  if (!message) return { messageId: "", states };
  const visit = (parts: ChatPart[], parent: string) => {
    for (const part of parts) {
      const path = `${parent}/${part.id}`;
      if (part.type === "tool" && part.state?.status) {
        states.set(path, { status: part.state.status, part });
      }
      if (part.children?.length) visit(part.children, path);
    }
  };
  visit(message.parts, message.id);
  return { messageId: message.id, states };
}

export function firstPendingPermission(messages: ChatMessage[]): { id: string; path: string; label: string } | null {
  const visit = (parts: ChatPart[], parent: string): { id: string; path: string; label: string } | null => {
    for (const part of parts) {
      const prompt = part.prompt;
      if (part.type === "prompt" && prompt?.kind === "permission" && !prompt.resolved) {
        const toolInput = prompt.toolInput ?? {};
        const reason = inputString(toolInput, "reason", "description");
        const label = reason || permissionActivityLabel(prompt.tool, toolInput);
        return { id: part.id, path: `${parent}/${part.id}`, label };
      }
      if (part.children?.length) {
        const nested = visit(part.children, `${parent}/${part.id}`);
        if (nested) return nested;
      }
    }
    return null;
  };
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    const pending = visit(message.parts, message.id);
    if (pending) return pending;
  }
  return null;
}

interface TranscriptAnnouncement {
  text: string;
  sequence: number;
}

export function useTranscriptAnnouncement(messages: ChatMessage[]): TranscriptAnnouncement {
  const [announcement, setAnnouncement] = useState<TranscriptAnnouncement>({ text: "", sequence: 0 });
  const previous = useRef<{
    transcript: string;
    messageId: string;
    states: Map<string, AnnouncedToolState>;
    permissionPath: string | null;
  } | null>(null);
  useEffect(() => {
    const transcript = messages[0]?.id ?? "";
    const { messageId, states } = latestToolStates(messages);
    const pendingPermission = firstPendingPermission(messages);
    if (!previous.current || previous.current.transcript !== transcript) {
      previous.current = { transcript, messageId, states, permissionPath: pendingPermission?.path ?? null };
      setAnnouncement((current) => ({
        text: pendingPermission ? m.announcement_approval_required({ label: autoDir(pendingPermission.label) }) : "",
        sequence: current.sequence + 1,
      }));
      return;
    }
    const previousStates = previous.current.messageId === messageId ? previous.current.states : new Map<string, AnnouncedToolState>();
    const previousPermissionPath = previous.current.permissionPath;
    const changes = [...states].filter(([path, state]) => previousStates.get(path)?.status !== state.status);
    previous.current = { transcript, messageId, states, permissionPath: pendingPermission?.path ?? null };
    if (pendingPermission && pendingPermission.path !== previousPermissionPath) {
      setAnnouncement((current) => ({
        text: m.announcement_approval_required({ label: autoDir(pendingPermission.label) }),
        sequence: current.sequence + 1,
      }));
      return;
    }
    const turnStatus = changes.find(([, state]) => isTurnStatusPart(state.part))?.[1].part;
    if (turnStatus?.id === "turn-recovery") {
      const action = parseRecoveryAction(turnStatus.state?.input?.recoveryAction);
      setAnnouncement((current) => ({
        text: `${m.announcement_turn_incomplete()}${action ? ` ${action === "retry" ? m.announcement_retry_available() : m.announcement_continue_available()}` : ""}`,
        sequence: current.sequence + 1,
      }));
      return;
    }
    if (turnStatus?.id === "turn-retry") {
      setAnnouncement((current) => ({
        text: m.announcement_cli_retrying(),
        sequence: current.sequence + 1,
      }));
      return;
    }
    const failures = changes.filter(([, state]) => state.status === "error");
    if (failures.length > 0) {
      const labels = failures.slice(0, 2).map(([, state]) => toolActivity(state.part).label).join(", ");
      setAnnouncement((current) => ({
        text: failures.length === 1
          ? m.announcement_tool_failed({ labels })
          : m.announcement_tools_failed({ count: fmtNumber(failures.length), labels }),
        sequence: current.sequence + 1,
      }));
      return;
    }
    const running = changes.filter(([, state]) => state.status === "running");
    if (running.length > 0) {
      const part = running.at(-1)?.[1].part;
      setAnnouncement((current) => ({
        text: part ? activityInProgress(toolActivity(part)).label : m.announcement_running_tool(),
        sequence: current.sequence + 1,
      }));
      return;
    }
    if (changes.some(([, state]) => state.status === "completed")) {
      setAnnouncement((current) => ({ text: m.announcement_tool_completed(), sequence: current.sequence + 1 }));
    }
  }, [messages]);
  return announcement;
}
