import { FileText, FlaskConical, X } from "lucide-react";
import {
  isDemoProjectId,
  type ChatSession,
  type Harness,
  type NativeChat,
  type SkillInfo,
} from "../../api";
import { type ComposerAnnotation, type ComposerAttachment } from "../../composerStash";
import { type FileMentionMatch } from "../../fileMentions";
import { m } from "../../paraglide/messages.js";
import { hasPendingFlight, type PendingSubmission } from "../../pendingSubmissions";
import { type ResearchStudy } from "../../research";
import { type ResearchConversationStatus as ResearchConversationStatusModel } from "../../researchConversationStatus";
import { FileMentionMenu } from "../FileMentionMenu";
import { ResearchConversationStatus } from "../ResearchConversationStatus";
import { ResumeDialog } from "../ResumeDialog";
import { SkillMenu } from "../SkillMenu";
import { WorkModeSwitch, type WorkMode } from "../WorkModeSwitch";
import { renderNote } from "../agentNote";
import { IconButton } from "../ui";
import { ComposerAnnotations } from "./annotations";

const COMPOSER_HINT_CLASS =
  "flex items-center gap-2.5 mb-2.5 py-2 ps-3.5 pe-2 rounded-lg border border-border bg-surface text-text text-sm leading-normal";

export function DemoComposerHint({
  id,
  onDismiss,
}: {
  id: string;
  onDismiss: () => void;
}) {
  return (
    <div id={id} role="note" className={`composer-demo-hint ${COMPOSER_HINT_CLASS}`}>
      <span className="flex-1" dir="auto">
        <FlaskConical size={16} className="inline-block align-text-bottom me-2 text-primary" />
        {m.chat_panel_demo_hint_body()}
      </span>
      <IconButton
        size="small"
        aria-label={m.chat_panel_dismiss_demo_hint()}
        title={m.chat_panel_dismiss_demo_hint()}
        onClick={onDismiss}
      >
        <X size={14} />
      </IconButton>
    </div>
  );
}

export function ComposerBoxBanners({
  activeHarness,
  setupPath,
  onRunSetup,
  skillMenuOpen,
  skillMatches,
  activeSkillIdx,
  onPickSkill,
  onHoverSkill,
  mentionMenuOpen,
  mentionMatches,
  activeMentionIdx,
  onPickMention,
  onHoverMention,
  resumeOpen,
  activeId,
  onCloseResume,
  onResumeSession,
  onImportChat,
  annotations,
  onClearAnnotations,
  onRemoveAnnotation,
  attachments,
  onRemoveAttachment,
  uploadingMaterials,
  errorText,
  pendingLoading,
  pendingRecovery,
  pendingStorageScope,
  onRefreshPending,
  onRestorePendingRecovery,
  onDiscardPendingRecovery,
  settingsError,
  embedded,
  projectId,
  researchStudy,
  researchLoaded,
  currentWorkMode,
  onResearchModeChange,
  workflowDraftId,
  onWorkflowDraftChange,
  conversationStatus,
  workflowBound,
  onOpenWorkflow,
  onOpenResearch,
  stopping,
}: {
  activeHarness: Harness | undefined;
  setupPath: (command: string) => string | undefined;
  onRunSetup?: (command: string, path: string) => void;
  skillMenuOpen: boolean;
  skillMatches: SkillInfo[];
  activeSkillIdx: number;
  onPickSkill: (skill: SkillInfo) => void;
  onHoverSkill: (idx: number) => void;
  mentionMenuOpen: boolean;
  mentionMatches: FileMentionMatch[];
  activeMentionIdx: number;
  onPickMention: (match: FileMentionMatch) => void;
  onHoverMention: (idx: number) => void;
  resumeOpen: boolean;
  activeId: string | null;
  onCloseResume: () => void;
  onResumeSession: (session: ChatSession) => void;
  onImportChat: (chat: NativeChat) => void;
  annotations: ComposerAnnotation[];
  onClearAnnotations: () => void;
  onRemoveAnnotation: (id: string) => void;
  attachments: ComposerAttachment[];
  onRemoveAttachment: (index: number) => void;
  uploadingMaterials: boolean;
  errorText: string | null;
  pendingLoading: boolean;
  pendingRecovery: PendingSubmission | null;
  pendingStorageScope: string | null;
  onRefreshPending: () => void;
  onRestorePendingRecovery: () => void;
  onDiscardPendingRecovery: () => void;
  settingsError: string | null;
  embedded: boolean;
  projectId: string;
  researchStudy: ResearchStudy | null | undefined;
  researchLoaded: boolean;
  currentWorkMode: WorkMode;
  onResearchModeChange: (mode: WorkMode) => void;
  workflowDraftId: string | null;
  onWorkflowDraftChange: (id: string | null) => void;
  conversationStatus: ResearchConversationStatusModel | null;
  workflowBound: boolean;
  onOpenWorkflow?: () => void;
  onOpenResearch?: () => void;
  stopping: boolean;
}) {
  return (
    <>
      {activeHarness && !activeHarness.agentReady && (
        <div className="composer-harness-warning py-2 px-3 text-subtext text-sm leading-normal border-b border-b-border-variant [&_strong]:text-accent-amber [&_strong]:font-medium [&_code]:font-mono [&_code]:text-text">
          {activeHarness.catalogPending ? (
            <span>{activeHarness.name}：{m.onboarding_checking()}</span>
          ) : (
            <>
              <strong>{activeHarness.name} {m.chat_panel_is_unavailable()}</strong>{" "}
              {activeHarness.agentNote
                ? renderNote(activeHarness.agentNote, onRunSetup && {
                  canRun: (command) => setupPath(command) !== undefined,
                  onRun: (command) => {
                    const path = setupPath(command);
                    if (path) onRunSetup(command, path);
                  },
                })
                : m.chat_recheck_setup()}
            </>
          )}
        </div>
      )}
      {skillMenuOpen && (
        <SkillMenu
          skills={skillMatches}
          activeIndex={activeSkillIdx}
          onPick={onPickSkill}
          onHover={onHoverSkill}
        />
      )}
      {mentionMenuOpen && (
        <FileMentionMenu
          matches={mentionMatches}
          activeIndex={activeMentionIdx}
          onPick={onPickMention}
          onHover={onHoverMention}
        />
      )}
      {resumeOpen && (
        <ResumeDialog
          activeSessionId={activeId}
          onClose={onCloseResume}
          onResume={onResumeSession}
          onImport={onImportChat}
        />
      )}
      {annotations.length > 0 && (
        <ComposerAnnotations
          annotations={annotations}
          onClear={onClearAnnotations}
          onRemove={onRemoveAnnotation}
        />
      )}
      {attachments.length > 0 && (
        <div className="composer-attachments flex flex-wrap gap-1.5 pt-2 px-3 pb-0">
          {attachments.map((a, i) => {
            const remove = () => onRemoveAttachment(i);
            return a.file || a.mediaType === "application/pdf" ? (
              <div
                key={i}
                className="attachment-file [&_button]:absolute [&_button]:-top-[5px] [&_button]:-right-[5px] [&_button]:inline-flex [&_button]:items-center [&_button]:justify-center [&_button]:w-4 [&_button]:h-4 [&_button]:p-0 [&_button]:border [&_button]:border-border [&_button]:rounded-full [&_button]:bg-surface [&_button]:text-text [&_button]:cursor-pointer [&_button:hover]:bg-text [&_button:hover]:text-background relative inline-flex items-center gap-2 max-w-55 py-2 px-2.5 border border-border rounded-sm text-text bg-surface [&_svg]:shrink-0 [&_svg]:text-muted"
                title={a.name}
              >
                <FileText size={22} />
                <span className="attachment-file-name overflow-hidden text-ellipsis whitespace-nowrap text-sm">
                  {a.name ?? "document.pdf"}
                </span>
                <button title={m.chat_panel_remove_file()} aria-label={m.chat_panel_remove_file()} onClick={remove}>
                  <X size={11} />
                </button>
              </div>
            ) : (
              <div
                key={i}
                className="attachment-thumb relative [&_img]:w-13 [&_img]:h-13 [&_img]:object-cover [&_img]:border [&_img]:border-border [&_img]:rounded-sm [&_img]:block [&_button]:absolute [&_button]:-top-[5px] [&_button]:-right-[5px] [&_button]:inline-flex [&_button]:items-center [&_button]:justify-center [&_button]:w-4 [&_button]:h-4 [&_button]:p-0 [&_button]:border [&_button]:border-border [&_button]:rounded-full [&_button]:bg-surface [&_button]:text-text [&_button]:cursor-pointer [&_button:hover]:bg-text [&_button:hover]:text-background"
              >
                <img src={a.dataUrl} alt={m.chat_pasted_image()} />
                <button title={m.chat_panel_remove_image()} aria-label={m.chat_panel_remove_image()} onClick={remove}>
                  <X size={11} />
                </button>
              </div>
            );
          })}
        </div>
      )}
      {uploadingMaterials && (
        <div className="px-3 pt-2 text-sm text-subtext" role="status">{m.composer_uploading_materials()}</div>
      )}
      {errorText && (
        <div className="composer-attach-error pt-1.5 px-3 pb-0 text-sm text-accent-red" role="alert">
          {errorText}
        </div>
      )}
      {pendingLoading && (
        <div className="px-3 pt-2 text-sm text-subtext" role="status">{m.composer_verifying_pending()}</div>
      )}
      {pendingRecovery?.sessionId === activeId && pendingRecovery.scope === pendingStorageScope && (
        <div className="flex flex-wrap items-center gap-2 px-3 pt-2 text-sm text-subtext" role="status">
          <span>{m.composer_pending_warning()}</span>
          <button
            type="button"
            className="underline"
            disabled={pendingLoading || hasPendingFlight(pendingRecovery.key)}
            onClick={onRefreshPending}
          >
            {m.composer_verify_result()}
          </button>
          <button
            type="button"
            className="underline"
            disabled={pendingLoading || hasPendingFlight(pendingRecovery.key)}
            onClick={onRestorePendingRecovery}
          >
            {m.composer_restore_draft()}
          </button>
          <button
            type="button"
            className="underline"
            disabled={pendingLoading || hasPendingFlight(pendingRecovery.key)}
            onClick={onDiscardPendingRecovery}
          >
            {m.composer_discard_local()}
          </button>
        </div>
      )}
      {settingsError && (
        <div className="composer-settings-error pt-1.5 px-3 pb-0 text-sm text-accent-red" role="alert">
          {settingsError}
        </div>
      )}
      {!embedded && !isDemoProjectId(projectId) && (!activeId || researchLoaded) && (
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-3 pt-3 pb-1">
          <WorkModeSwitch
            value={currentWorkMode}
            onChange={onResearchModeChange}
            readOnly={Boolean(activeId)}
            activeWorkflow={researchStudy?.plans.at(-1)?.workflow}
            workflowDraftId={workflowDraftId}
            onWorkflowDraftChange={onWorkflowDraftChange}
            boundWorkflowName={researchStudy?.plans.at(-1)?.workflowSource?.name ?? null}
          />
          {conversationStatus ? (
            <ResearchConversationStatus
              status={conversationStatus}
              onOpen={workflowBound && onOpenWorkflow ? onOpenWorkflow : onOpenResearch}
            />
          ) : stopping ? (
            <span role="status" className="text-xs text-subtext">{m.common_stopping()}</span>
          ) : null}
        </div>
      )}
    </>
  );
}
