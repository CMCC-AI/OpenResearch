import { Check, ChevronRight, CircleHelp, FileText, Pencil, TriangleAlert, X } from "lucide-react";
import { createContext, useContext, useState } from "react";
import type { ChatPart, ChatPrompt, PromptAnswer } from "../../api";
import type { ComposerAnnotation } from "../../composerStash";
import { m } from "../../paraglide/messages.js";
import { tabOpenGestureHandlers, type TabOpenIntent } from "../../tabPreview";
import { Md } from "../Md";
import { Button } from "../ui";
import { AnnotationsPopover } from "./annotations";
import { inputString, type OpenTranscriptFile } from "./toolActivity";
import { permissionActivityLabel } from "./ToolViews";

const PROMPT_COLLAPSED_CLASS_NAME = [
  "prompt-collapsed text-muted text-base font-[375] my-3.5 mx-0 [&_summary]:flex",
  "[&_summary]:items-center [&_summary]:gap-2 [&_summary]:cursor-pointer",
  "[&_summary]:list-none [&_summary]:select-none [&_summary::-webkit-details-marker]:hidden",
  "[&_summary::after]:content-['›'] [&_summary::after]:text-muted",
  "[&_summary::after]:transition-transform [&_summary::after]:duration-80 [&_summary::after]:ease-standard [&[open]_summary::after]:rotate-90",
].join(" ");

const PROMPT_COLLAPSED_BODY_CLASS_NAME = [
  "prompt-collapsed-body mt-1.5 ps-3 border-s-2 border-s-border",
  "text-sm text-subtext",
].join(" ");

const PLAN_RESOLVED_CLASS_NAME = [
  "prompt-collapsed plan-resolved text-subtext my-3.5 mx-0",
  "[&_summary]:flex [&_summary]:items-center [&_summary]:gap-2 [&_summary]:w-fit [&_summary]:max-w-full",
  "[&_summary]:py-[3px] [&_summary]:px-1 [&_summary]:cursor-pointer [&_summary]:rounded-sm",
  "[&_summary]:list-none [&_summary]:select-none [&_summary:hover]:bg-surface",
  "[&_summary::-webkit-details-marker]:hidden",
  "[&_summary_.plan-chevron]:transition-transform [&_summary_.plan-chevron]:duration-120",
  "[&_summary_.plan-chevron]:ease-standard [&[open]_summary_.plan-chevron]:rotate-90",
].join(" ");

const PROMPT_HEAD_CLASS_NAME = [
  "prompt-head text-sm font-medium text-text",
  "[&_code]:font-mono [&_code]:text-sm [&_code]:text-text",
].join(" ");

export const PROMPT_ACTIONS_CLASS_NAME = "prompt-actions flex flex-wrap gap-2";

/** Unresolved prompt parts whose actions a card docked above the composer
 * owns, by part id. The transcript copy then steps down to a one-line marker,
 * the way an inline plan card defers to the plan strip. */
export const DockedPromptsContext = createContext<ReadonlySet<string>>(new Set());

/** Interactive card for a plan / permission / question prompt. Approving (or
 * answering) resumes the session. Once resolved, cards mirror Claude Code:
 * a permission leaves no trace, a plan collapses to an expandable
 * "Proposed plan" row, a question collapses to a compact record of the
 * chosen answer — all inline at the card's chronological position. */
export function PromptCard({
  part,
  onRespond,
  onOpenFile,
  onOpenPlan,
  docked = false,
}: {
  part: ChatPart;
  onRespond?: (answer: PromptAnswer) => void;
  onOpenFile?: OpenTranscriptFile;
  onOpenPlan?: (plan: string, promptId: string, intent: TabOpenIntent) => void;
  /** The copy docked above the composer: keeps the full card, while the
   * transcript's copy of the same part steps down to a marker. */
  docked?: boolean;
}) {
  const p = part.prompt as ChatPrompt;
  const [picked, setPicked] = useState<string[]>([]);
  // Read-only host (no onRespond): actions disabled or hidden, card visible.
  const done = !onRespond;
  const steppedDown = !docked && useContext(DockedPromptsContext).has(part.id);

  const respond = (answer: Omit<PromptAnswer, "promptId">) =>
    onRespond?.({ promptId: part.id, ...answer });

  // Resolved rendering, keyed off `resolved` alone (`done` also covers
  // read-only hosts, where an *unresolved* card must stay visible).
  if (p.resolved) {
    if (p.kind === "permission") return null;
    if (p.kind === "plan") {
      const outcome = p.approved === true
        ? { label: m.chat_panel_plan_approved(), icon: Check, iconClass: "text-accent-green" }
        : p.approved === false && p.note
          ? { label: m.chat_panel_plan_revision_requested(), icon: Pencil, iconClass: "text-accent-amber" }
          : p.approved === false
            ? { label: m.chat_panel_plan_rejected(), icon: X, iconClass: "text-accent-red" }
            : { label: m.chat_panel_plan_resolved(), icon: FileText, iconClass: "text-muted" };
      const OutcomeIcon = outcome.icon;
      return (
        <details className={PLAN_RESOLVED_CLASS_NAME}>
          <summary>
            <span className="plan-resolved-label text-base font-[375] wrap-anywhere">
              {p.synthesized ? m.chat_plan() : m.chat_proposed_plan()}
            </span>
            <OutcomeIcon size={17} strokeWidth={1.8} className={`shrink-0 ${outcome.iconClass}`} />
            <span className="plan-resolved-label prompt-outcome text-base font-[375] wrap-anywhere">{outcome.label}</span>
            <ChevronRight size={12} className="plan-chevron shrink-0 text-muted" />
          </summary>
          <div className={`${PROMPT_COLLAPSED_BODY_CLASS_NAME} ms-6`}>
            <Md text={p.plan ?? ""} onOpenFile={onOpenFile} />
            {p.note && <div className="prompt-collapsed-note mt-1.5 italic">{p.note}</div>}
          </div>
        </details>
      );
    }
    // question — one line: header/question + what was chosen (or the typed
    // custom answer). No echo at all (stale-resolved): neutral "Resolved",
    // matching the plan row.
    const skipped = !!p.skipScope && p.approved === false;
    const chosen = skipped ? m.chat_question_skipped() : (p.answers ?? []).join(", ") || p.note || "";
    const annotations: ComposerAnnotation[] = (p.annotations ?? []).map((annotation, index) => ({
      id: `${part.id}-annotation-${index}`,
      text: annotation.text,
    }));
    return (
      <div className="flex flex-col items-end gap-1.5">
        {annotations.length > 0 && <AnnotationsPopover annotations={annotations} variant="sent" />}
        <details className={PROMPT_COLLAPSED_CLASS_NAME}>
          <summary>
            <span className="prompt-collapsed-title font-[375] wrap-anywhere">{p.header || p.question || m.chat_question()}</span>
            <span className={`prompt-outcome font-[375] text-subtext wrap-anywhere [&.approved]:text-accent-green [&.chosen]:text-accent-green [&.approved::before]:content-['✓_'] [&.chosen::before]:content-['✓_'] [&.revised]:text-accent-amber [&.rejected]:text-accent-amber ${skipped ? "rejected" : chosen ? "chosen" : ""}`}>{chosen || m.chat_resolved()}</span>
          </summary>
          <div className={PROMPT_COLLAPSED_BODY_CLASS_NAME}>
            {/* The summary title already shows the question when there's no header. */}
            {p.header && p.question && <div className="prompt-q text-base font-semibold leading-normal text-text">{p.question}</div>}
            {(p.options ?? []).length > 0 && (
              <ul className="prompt-collapsed-options mt-1.5 mx-0 mb-0 ps-4.5 [&_.sel]:text-text [&_.sel]:font-medium">
                {(p.options ?? []).map((o) => (
                  <li key={o.label} className={!skipped && p.answers?.includes(o.label) ? "sel" : ""}>
                    {o.label}
                  </li>
                ))}
              </ul>
            )}
            {/* A note-only answer is already the summary outcome — don't echo it twice. */}
            {!skipped && p.note && p.note !== chosen && <div className="prompt-collapsed-note mt-1.5 italic">{p.note}</div>}
          </div>
        </details>
      </div>
    );
  }

  if (p.kind === "plan") {
    // With a plan-strip host (onOpenPlan), the docked strip owns the approval
    // actions and the full plan lives in the right pane — the inline card is a
    // compact, clamped in-transcript record. Without one, it keeps its own
    // buttons (approving leaves plan mode; resumeMode values are
    // harness-agnostic permission-mode wire ids).
    const docked = !!onOpenPlan;
    return (
      <div className={`prompt-card my-2 mx-0 py-3 px-3.5 border border-border border-s-[3px] border-s-border rounded-sm bg-accent-blue-subtle flex flex-col gap-[9px] [&.plan]:border-s-accent-blue [&.permission]:border-s-accent-amber [&.question]:border-s-accent-purple [&.readonly]:opacity-60 plan ${done ? "readonly" : ""}`}>
        <div className="prompt-head text-base font-semibold text-text">
          {p.synthesized ? m.chat_plan_ready() : m.chat_proposed_plan()}
        </div>
        <div className={`prompt-plan text-base leading-[1.6] text-text max-h-85 overflow-y-auto [&.clamped]:max-h-[9.5em] [&.clamped]:overflow-hidden [&.clamped]:relative [&.clamped::after]:content-[''] [&.clamped::after]:absolute [&.clamped::after]:inset-x-0 [&.clamped::after]:bottom-0 [&.clamped::after]:top-auto [&.clamped::after]:h-8.5 [&.clamped::after]:bg-[linear-gradient(to_bottom,_transparent,_var(--accent-blue-subtle))] [&.clamped::after]:pointer-events-none ${docked ? "clamped" : ""}`}>
          <Md text={p.plan ?? ""} onOpenFile={onOpenFile} />
        </div>
        {docked && (
          <button
            className="prompt-plan-open self-start border-0 bg-transparent text-accent-blue text-sm p-0 cursor-pointer [&:hover]:underline"
            {...tabOpenGestureHandlers<HTMLButtonElement>((intent) =>
              onOpenPlan(p.plan ?? "", part.id, intent),
            )}
          >
            {m.chat_panel_view_full_plan()}
          </button>
        )}
        {/* Strip-less fallback (unreachable in the main app — App always
            provides onOpenPlan): same action semantics as the strip. */}
        {!done && !docked && (
          <div className={PROMPT_ACTIONS_CLASS_NAME}>
            <Button size="small" variant="primary" onClick={() => respond({ approve: true, resumeMode: "auto" })}>
              {m.chat_panel_accept_and_auto_mode()}
            </Button>
            <Button size="small" onClick={() => respond({ approve: true, resumeMode: "bypassPermissions" })}>
              {m.chat_panel_accept_and_bypass_all()}
            </Button>
            <Button size="small" onClick={() => respond({ approve: false })}>
              {m.chat_panel_reject()}
            </Button>
          </div>
        )}
      </div>
    );
  }

  // A docked card owns the actions; keep only the card's place in the thread.
  if (steppedDown) {
    return (
      <div className={`prompt-card ${p.kind} my-2 mx-0 py-2 px-3.5 border border-border border-s-[3px] rounded-sm bg-background [&.question]:border-s-accent-purple [&.question]:bg-accent-purple-subtle [&.permission]:border-s-accent-amber flex items-center gap-2`}>
        <span dir="auto" className="min-w-0 flex-1 truncate text-base font-[375] text-subtext">{p.kind === "permission" ? m.chat_panel_approval_required() : p.header || p.question || m.chat_question()}</span>
        <span className="shrink-0 text-sm text-subtext">{p.kind === "permission" ? m.chat_panel_confirm_above_composer() : m.chat_panel_answer_above_composer()}</span>
      </div>
    );
  }

  if (p.kind === "permission") {
    const toolInput = p.toolInput ?? {};
    const summary =
      inputString(toolInput, "command", "cmd", "filePath", "file_path", "path") ||
      "";
    // Codex approval cards ship a human-readable reason (and fileChange cards
    // carry nothing else) — show it so the user knows what they're granting.
    const reason =
      (typeof p.toolInput?.reason === "string" && p.toolInput.reason) || "";
    const description = inputString(toolInput, "description") || "";
    const explanation = reason || description || permissionActivityLabel(p.tool, toolInput);
    const headingId = `permission-heading-${part.id}`;
    return (
      <div
        className={`prompt-card permission ${docked ? "my-0 max-w-none shadow-plan max-h-[min(24rem,50vh)]" : "my-3 max-w-2xl shadow-hairline"} w-full overflow-hidden rounded-md border border-border bg-background [&.readonly]:opacity-60 ${done ? "readonly" : ""}`}
        role="group"
        aria-labelledby={headingId}
      >
        <div className="flex items-center gap-2.5 px-3.5 pt-3 pb-0">
          <span className="flex size-7 shrink-0 items-center justify-center rounded-md bg-accent-amber-subtle text-accent-amber">
            <TriangleAlert size={15} strokeWidth={1.8} aria-hidden="true" />
          </span>
          <span id={headingId} className="text-base font-semibold text-text">{m.chat_panel_approval_required()}</span>
        </div>
        <div className="flex flex-col gap-3 px-3.5 py-3">
          <div className="prompt-sub text-base font-normal leading-normal text-text wrap-anywhere">{explanation}</div>
          {summary && (
            <code className="prompt-command block max-h-36 overflow-auto whitespace-pre-wrap wrap-anywhere rounded-md border border-border-variant bg-surface px-3 py-2 font-mono text-sm leading-relaxed text-text">
              {summary}
            </code>
          )}
          {!done && (
            // No resumeMode: the harness picks the right one for an approval.
            // Claude resumes under `bypassPermissions` (the only mode that grants a
            // blocked tool — acceptEdits would re-deny Bash); inline harnesses
            // (opencode) reply once/reject keyed off `approve`. Deny denies either way.
            <div className="prompt-actions flex items-center justify-end gap-2 pt-0.5">
              <Button
                size="small"
                variant="ghost"
                onClick={() => respond({ approve: false })}
              >
                {m.chat_panel_deny()}
              </Button>
              <Button
                size="small"
                variant="primary"
                onClick={() => respond({ approve: true })}
              >
                {m.chat_panel_allow()}
              </Button>
            </div>
          )}
        </div>
      </div>
    );
  }

  // question
  const toggle = (label: string) =>
    setPicked((cur) =>
      p.multiSelect
        ? cur.includes(label)
          ? cur.filter((l) => l !== label)
          : [...cur, label]
        : [label],
    );
  return (
    <div className={`prompt-card ${docked ? "my-0 rounded-md shadow-plan max-h-[min(24rem,50vh)] overflow-y-auto" : "my-2 rounded-sm"} mx-0 py-3 px-3.5 border border-border border-s-[3px] border-s-border bg-accent-purple-subtle flex flex-col gap-[9px] [&.plan]:border-s-accent-blue [&.permission]:border-s-accent-amber [&.question]:border-s-accent-purple [&.readonly]:opacity-60 question ${done ? "readonly" : ""}`}>
      {docked && <div className="flex items-center gap-2">
        <CircleHelp size={14} className="shrink-0 text-accent-purple" aria-hidden="true" />
        <span className="text-sm font-semibold text-text">{m.chat_panel_research_lead_awaits()}</span>
      </div>}
      {p.header && <div className={PROMPT_HEAD_CLASS_NAME}>{p.header}</div>}
      {p.question && <div className="prompt-q text-base font-semibold leading-normal text-text">{p.question}</div>}
      <div className="prompt-options flex flex-col gap-1.5">
        {(p.options ?? []).map((o) => {
          const sel = picked.includes(o.label);
          return (
            <button
              key={o.label}
              className={`prompt-option flex flex-col items-start gap-0.5 w-full py-2 px-[11px] text-start border border-border rounded-sm bg-background text-text cursor-pointer transition-[border-color,background] duration-80 ease-standard [&:hover:not(:disabled)]:border-border-strong [&:hover:not(:disabled)]:bg-surface [&.sel]:border-primary [&.sel]:bg-primary-subtle [&:disabled]:cursor-default ${sel ? "sel" : ""}`}
              disabled={done}
              onClick={() => (done ? undefined : p.multiSelect ? toggle(o.label) : respond({ answers: [o.label] }))}
            >
              <span className="prompt-option-label block text-sm font-medium">{o.label}</span>
              {o.description && <span className="prompt-option-desc block text-sm font-normal leading-[1.45] text-subtext">{o.description}</span>}
            </button>
          );
        })}
      </div>
      {p.multiSelect && !done && (
        <div className={PROMPT_ACTIONS_CLASS_NAME}>
          <Button
            size="small"
            variant="primary"
            disabled={picked.length === 0}
            onClick={() => respond({ answers: picked })}
          >
            {m.chat_panel_submit()}
          </Button>
        </div>
      )}
      {p.skipScope && !done && (
        <div className={PROMPT_ACTIONS_CLASS_NAME}>
          <Button size="small" onClick={() => respond({ approve: false, answers: [] })}>
            {p.skipScope === "form" ? m.chat_skip_questions() : m.chat_skip_question()}
          </Button>
        </div>
      )}
    </div>
  );
}
