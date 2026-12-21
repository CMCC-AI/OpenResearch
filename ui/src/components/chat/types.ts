import { type ReactNode } from "react";
import { type Autonomy, type RuntimeInfo } from "../../api";
import { type TabOpenIntent } from "../../tabPreview";
import { type ModelSelection } from "../ModelPicker";
import { type SettingsTab } from "../SettingsPage";
import { type OpenTranscriptTarget } from "./toolActivity";

export interface ChatPanelProps {
  projectId: string;
  projectName: string;
  contentLoading?: boolean;
  contentError?: string | null;
  onRetryContent?: () => void;
  /** Brand and project creation controls at the top of the rail. */
  onCollapseRail?: () => void;
  /** Whether the agents rail is showing (collapsed via its own header icon). */
  railOpen: boolean;
  /** Shared sidebar width persisted across product pages and workspaces. */
  railWidth?: number;
  /** Reopen the rail (from the chat header's sidebar icon). */
  onShowRail: () => void;
  onNewProject?: () => void;
  /** Run a harness setup command (`path` is its setup route) in the right panel's terminal tab. */
  onRunSetup?: (command: string, path: string) => void;
  /** Settings sections replace chat; Artifacts remains a right-panel tool. */
  mainView: "chat" | "skills" | "workflows" | SettingsTab;
  onSelectMainView: (view: "chat" | "skills" | "workflows" | SettingsTab) => void;
  /** Open a project file in the right pane (chat tool rows are clickable).
   * `sessionId` is the chat session the click came from, so relative paths
   * can resolve against that session's worktree. */
  onOpenFile?: (
    path: string,
    sessionId: string | undefined,
    line: number | undefined,
    exp: string | undefined,
    ref: string | undefined,
    intent: TabOpenIntent,
  ) => void;
  /** Open a run's logs in the right pane (agent-emitted `<run>` evidence chips).
   * Run ids are globally unique, so no session context is needed. */
  onOpenRun?: OpenTranscriptTarget;
  /** Resolve a run to the experiment name shown on tool activity links. */
  runExperimentName?: (runId: string) => string;
  /** Open an experiment overview, where its notes are displayed. */
  onOpenExperiment?: OpenTranscriptTarget;
  /** Resolve an experiment id to the name shown on tool activity links. */
  experimentName?: (experimentId: string) => string;
  /** Open a plan's markdown as a right-pane tab (plan strip / plan cards). */
  onOpenResearch?: () => void;
  /** 打开工作流画布侧栏；工作流对话的状态条点击跳这里，不再落回专家团面板。 */
  onOpenWorkflow?: () => void;
  /** 时间线专家发言行「在流程中查看」：打开右侧总览并定位该节点。 */
  onInspectInWorkflow?: (taskId: string) => void;
  /** 外部定位时间线里的来宾发言行（总览「在对话中查看」）；`visit` 每次请求自增，触发滚动与闪示。 */
  focusGuest?: { rowId: string; visit: number } | null;
  onOpenPlan?: (
    plan: string,
    sessionId: string,
    promptId: string,
    intent: TabOpenIntent,
  ) => void;
  /** Open a sub-agent's transcript as a right-pane tab (spawn-row "view").
   * `sessionId` is the chat session; `spawnPartId` locates the spawn part. */
  onOpenSubagent?: (
    sessionId: string,
    spawnPartId: string,
    label: string | undefined,
    intent: TabOpenIntent,
  ) => void;
  runtime: RuntimeInfo;
  /** Reopen the demo welcome modal without changing the main workspace header. */
  onOpenDemoWelcome?: () => void;
  /** Increments when the demo welcome hands focus to the composer. */
  composerFocusNonce?: number;
  /** Demo run currently executing, for the monitor-it hint above the composer. */
  activeSessionId: string | null;
  onActiveSessionChange: (
    sessionId: string | null,
    options?: { replace?: boolean; projectId?: string; preservePane?: boolean },
  ) => void;
  /** Database-backed selection used to seed new chat sessions. */
  preferredAgent: ModelSelection | null;
  onPreferredAgentChange: (selection: ModelSelection) => Promise<void>;
  preferredAutonomy: Autonomy;
  onPreferredAutonomyChange: (autonomy: Autonomy) => void;
  /** A second instance hosting a side chat in the right pane: no rail, and
   * global shortcuts act on it only while focus is inside it. */
  embedded?: boolean;
  sideParentSessionId?: string;
  /** Branch a side chat off `parentSessionId`; a question, if given, is its first message. */
  onOpenSideChat?: (parentSessionId: string, question: string) => void;
  /** Middle-pane content when a settings section is active. */
  children?: ReactNode;
}
