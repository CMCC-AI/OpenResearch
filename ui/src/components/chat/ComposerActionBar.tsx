import { CornerDownLeft, FileUp, FolderUp, Goal, Lightbulb, Square, SquareTerminal, ToggleRight, X } from "lucide-react";
import { type RefObject } from "react";
import {
  isDemoProjectId,
  reasoningFor,
  withAutoReviewer,
  type ChatSession,
  type Harness,
} from "../../api";
import { autoDir } from "../../i18n";
import { m } from "../../paraglide/messages.js";
import { type ResearchStudy } from "../../research";
import { ChatWorkflowChooser } from "../../workflow/ChatWorkflowChooser";
import { LitSourcesList } from "../LitSourcesPicker";
import { ModelPicker, usePopover, type ModelSelection } from "../ModelPicker";
import { ContextMeter } from "../ContextMeter";
import { ResearchPauseControl } from "../ResearchPauseControl";
import { Button, IconButton, Spinner } from "../ui";

export function ComposerActionBar({
  embedded,
  readOnly,
  expertContext,
  workflowBound,
  workflowDraftId,
  workflowChooserAllowed,
  busy,
  onChooseWorkflow,
  dataSources,
  fileInputRef,
  folderInputRef,
  onAddFiles,
  sessionGoal,
  onClearGoal,
  planActive,
  onExitPlanMode,
  bashActive,
  onExitBashMode,
  composerSelection,
  activeHarness,
  opencodeReviewModel,
  opts,
  reasoningChoices,
  defaultReasoningId,
  autonomy,
  lockHarness,
  modelPickerRequest,
  onSelectModel,
  onSelectPermission,
  onSelectReasoning,
  onSelectAutonomy,
  contextUsage,
  projectId,
  researchStudy,
  stopping,
  pendingQuestion,
  onStop,
  demoHintVisible,
  onSendOrRunShell,
  sendDisabled,
}: {
  embedded: boolean;
  readOnly: boolean;
  expertContext: boolean;
  workflowBound: boolean;
  workflowDraftId: string | null;
  workflowChooserAllowed: boolean;
  busy: boolean;
  onChooseWorkflow: (request: string) => void;
  dataSources: ReturnType<typeof usePopover>;
  fileInputRef: RefObject<HTMLInputElement | null>;
  folderInputRef: RefObject<HTMLInputElement | null>;
  onAddFiles: (files: File[]) => void;
  sessionGoal: string;
  onClearGoal: () => void;
  planActive: boolean;
  onExitPlanMode: () => void;
  bashActive: boolean;
  onExitBashMode: () => void;
  composerSelection: ModelSelection | null;
  activeHarness: Harness | undefined;
  opencodeReviewModel: string | null | undefined;
  opts: Harness["options"] | undefined;
  reasoningChoices: ReturnType<typeof reasoningFor>["choices"];
  defaultReasoningId: string | null;
  autonomy: ChatSession["autonomy"];
  lockHarness: boolean;
  modelPickerRequest: number;
  onSelectModel: (next: Partial<ModelSelection>) => void;
  onSelectPermission: (id: string) => void;
  onSelectReasoning: (id: string) => void;
  onSelectAutonomy: (autonomy: ChatSession["autonomy"]) => void;
  contextUsage: ChatSession["contextUsage"];
  projectId: string;
  researchStudy: ResearchStudy | null | undefined;
  stopping: boolean;
  pendingQuestion: string | null;
  onStop: () => void;
  demoHintVisible: boolean;
  onSendOrRunShell: () => void;
  sendDisabled: boolean;
}) {
  return (
    <div className="composer-actions flex min-w-0 justify-end items-center gap-2 pt-1.5 px-2 pb-2">
      {!embedded && !readOnly && !expertContext && workflowChooserAllowed && !workflowBound && !workflowDraftId && (
        <ChatWorkflowChooser disabled={busy} onChoose={onChooseWorkflow} />
      )}
      <div className="option-picker relative inline-flex shrink-0" ref={dataSources.ref}>
        <IconButton
          type="button"
          className="composer-bare"
          title={m.chat_panel_data_sources()}
          aria-label={m.chat_panel_data_sources()}
          aria-haspopup="dialog"
          aria-expanded={dataSources.open}
          onClick={() => dataSources.setOpen((open: boolean) => !open)}
        >
          <ToggleRight size={16} />
        </IconButton>
        {dataSources.open && (
          <div className="composer-sources-menu absolute bottom-[calc(100%_+_8px)] start-0 z-50 flex min-w-72 flex-col gap-1 rounded-md border border-border bg-background p-2 shadow-dropdown">
            <span className="px-1 text-sm font-medium text-muted">{m.chat_panel_data_sources()}</span>
            <LitSourcesList />
          </div>
        )}
      </div>
      <input
        ref={fileInputRef}
        type="file"
        multiple
        hidden
        onChange={(e) => {
          onAddFiles(Array.from(e.target.files ?? []));
          e.target.value = "";
        }}
      />
      <IconButton
        type="button"
        className="composer-attach"
        title={m.start_panel_upload_files_title()}
        aria-label={m.start_panel_upload_files_title()}
        onClick={() => fileInputRef.current?.click()}
      >
        <FileUp size={16} />
      </IconButton>
      <input
        ref={(element) => {
          folderInputRef.current = element;
          element?.setAttribute("webkitdirectory", "");
        }}
        type="file"
        multiple
        hidden
        onChange={(event) => {
          onAddFiles(Array.from(event.target.files ?? []));
          event.target.value = "";
        }}
      />
      <IconButton
        type="button"
        title={m.start_panel_upload_folder_title()}
        aria-label={m.start_panel_upload_folder_title()}
        onClick={() => folderInputRef.current?.click()}
      >
        <FolderUp size={16} />
      </IconButton>
      {sessionGoal && (
        <Button
          type="button"
          variant="ghost"
          active
          className="group max-w-60"
          title={m.chat_panel_clear_goal({ goal: autoDir(sessionGoal) })}
          aria-label={m.chat_panel_clear_goal({ goal: autoDir(sessionGoal) })}
          onClick={onClearGoal}
        >
          <span className="relative size-4" aria-hidden="true">
            <Goal className="absolute inset-0 transition-opacity group-hover:opacity-0 group-focus-visible:opacity-0" size={16} strokeWidth={1.6} />
            <X className="absolute inset-0 opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100" size={16} strokeWidth={1.8} />
          </span>
          <span className="truncate">{m.chat_panel_goal()}</span>
        </Button>
      )}
      {planActive && (
        <Button
          type="button"
          variant="ghost"
          active
          className="group"
          title={m.chat_panel_exit_plan_mode()}
          aria-label={m.chat_panel_exit_plan_mode()}
          onClick={onExitPlanMode}
        >
          <span className="relative size-4" aria-hidden="true">
            <Lightbulb className="absolute inset-0 transition-opacity group-hover:opacity-0 group-focus-visible:opacity-0" size={16} strokeWidth={1.6} />
            <X className="absolute inset-0 opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100" size={16} strokeWidth={1.8} />
          </span>
          <span>{m.chat_panel_plan()}</span>
        </Button>
      )}
      {bashActive && (
        <Button
          type="button"
          variant="ghost"
          active
          className="group"
          title={m.chat_panel_exit_bash_mode()}
          aria-label={m.chat_panel_exit_bash_mode()}
          onClick={onExitBashMode}
        >
          <span className="relative size-4" aria-hidden="true">
            <SquareTerminal className="absolute inset-0 transition-opacity group-hover:opacity-0 group-focus-visible:opacity-0" size={16} strokeWidth={1.6} />
            <X className="absolute inset-0 opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100" size={16} strokeWidth={1.8} />
          </span>
          <span>{m.chat_panel_bash()}</span>
        </Button>
      )}
      <div className="min-w-0 flex-1" />
      <div className="flex min-w-0 items-center">
        <ModelPicker
          value={composerSelection}
          onSelect={onSelectModel}
          permissionChoices={
            activeHarness?.agentReady
              ? withAutoReviewer(opts?.permissionModes ?? [], activeHarness, opencodeReviewModel, composerSelection?.model)
              : []
          }
          defaultPermissionId={opts?.defaultPermissionMode ?? null}
          onSelectPermission={onSelectPermission}
          reasoningChoices={activeHarness?.agentReady ? reasoningChoices : []}
          defaultReasoningId={defaultReasoningId}
          onSelectReasoning={onSelectReasoning}
          autonomy={autonomy}
          onSelectAutonomy={onSelectAutonomy}
          lockHarness={lockHarness}
          openRequest={modelPickerRequest}
        />
        <ContextMeter usage={contextUsage} />
      </div>
      {!embedded &&
        !isDemoProjectId(projectId) &&
        !researchStudy?.modelBlock &&
        (researchStudy?.status === "active" || researchStudy?.status === "paused") && (
          <ResearchPauseControl study={researchStudy} />
        )}
      {stopping || (busy && !pendingQuestion) ? (
        <IconButton
          className="send-btn"
          variant="stop"
          title={stopping ? m.common_stopping() : m.chat_panel_stop()}
          aria-label={stopping ? m.common_stopping() : m.chat_panel_stop()}
          aria-busy={stopping}
          disabled={stopping}
          onClick={onStop}
        >
          {stopping ? <Spinner aria-hidden="true" /> : <Square size={14} fill="currentColor" aria-hidden="true" />}
        </IconButton>
      ) : (
        <IconButton
          className={`send-btn ${demoHintVisible && activeHarness?.agentReady ? "ring-2 ring-primary ring-offset-2 ring-offset-background" : ""}`}
          variant="primary"
          title={bashActive ? m.chat_panel_run() : m.chat_panel_send()}
          aria-label={bashActive ? m.chat_panel_run() : m.chat_panel_send()}
          onClick={onSendOrRunShell}
          disabled={sendDisabled}
        >
          <CornerDownLeft size={16} />
        </IconButton>
      )}
    </div>
  );
}
