import { isCancelledError, useQuery } from "@tanstack/react-query";
import { ProjectsHome } from "./components/ProjectsHome";
import { setScopedQueryData } from "./queries/client";
import { listProjectsQuery, getUiStateQuery } from "./queries/projects";
import { isCloudWorkspace } from "./product/CloudWorkspace";
import { useRouteContext, Link, useNavigate, useSearch, type ErrorComponentProps } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";

import { useRuntime } from "./RemoteRuntime";

import { globalResumeLocation, projectResumeLocation } from "./routeResume";
import { m } from "./paraglide/messages.js";
import { QUICK_CHAT_PROJECT_ID, createChatSession, sendChatMessage, getChatSubmission, type Project } from "./api";
import { createClientTurnId } from "./clientTurnId";
import { canStartQuestionDirectly, submitHomeQuestion, type HomeQuestionAttempt } from "./homeConversationStart";
import { getHarnessesQuery } from "./queries/settings";
import { listChatSessionsQuery } from "./queries/chat";
import { defaultSelection } from "./components/ModelPicker";
import { researchModes } from "./research";
import { getComposerStashStore, getResearchSubmissionStore, type ComposerStash } from "./composerStash";
import { getWorkspaceGeneration } from "./queries/client";
import { OfflineBanner } from "./components/OfflineBanner";
import { WorkspaceConnection } from "./components/WorkspaceConnection";
import { UpdateBanner, useUpdateStatus } from "./components/UpdateBanner";
import { Button, showAlert, Spinner } from "./components/ui";
import { PlatformFrame } from "./product/ProductNav";
import { clearPendingWorkflowUse, peekPendingWorkflowUse, type PendingWorkflowUse } from "./workflow/pendingUse";

export function RoutePending() {
  return <div className="flex flex-1 h-full items-center justify-center"><Spinner /></div>;
}

export function RouteNotFound() {
  return (
    <div className="flex flex-1 h-full flex-col items-center justify-center gap-3 text-subtext">
      <p>{m.model_picker_unavailable()}</p>
      <Link to="/projects">{m.app_projects()}</Link>
    </div>
  );
}

export function RouteFailure({ error, reset }: Pick<ErrorComponentProps, "error" | "reset">) {
  return (
    <div className="flex flex-1 h-full flex-col items-center justify-center gap-3 text-subtext">
      <p role="alert">{error.message}</p>
      <Button onClick={reset}>{m.app_retry()}</Button>
      <Link to="/projects">{m.app_projects()}</Link>
    </div>
  );
}

function Resume({ projectId }: { projectId?: string }) {
  const { queryClient: client } = useRouteContext({ from: "__root__" });
  const navigate = useNavigate();
  const [error, setError] = useState<Error | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let current = true;
    setError(null);
    void (projectId ? projectResumeLocation(projectId, client) : globalResumeLocation(client))
      .then((href) => { if (current) void navigate({ href, replace: true }); })
      .catch((cause: unknown) => {
        if (!current) return;
        // A shared read can be cancelled by invalidation or the last observer leaving.
        if (isCancelledError(cause)) setAttempt((value) => value + 1);
        else setError(cause instanceof Error ? cause : new Error(String(cause)));
      });
    return () => { current = false; };
  }, [projectId, attempt, navigate, client]);
  return error ? <RouteFailure error={error} reset={() => setAttempt((value) => value + 1)} /> : <RoutePending />;
}

export function ResumeGlobal() { return <Resume />; }
export function ResumeProject({ projectId }: { projectId: string }) { return <Resume projectId={projectId} />; }

export function ProjectsPage() {
  const { queryClient: client } = useRouteContext({ from: "__root__" });
  const runtime = useRuntime();
  const navigate = useNavigate();
  const start = useSearch({ from: "/projects/" });
  const projectsOptions = listProjectsQuery();
  const projectsQuery = useQuery(projectsOptions);
  const stateQuery = useQuery(getUiStateQuery());
  const projects = projectsQuery.data;
  const state = stateQuery.data;
  const error = projectsQuery.error ?? stateQuery.error;
  const retry = () => { void projectsQuery.refetch(); void stateQuery.refetch(); };
  const { status } = useUpdateStatus(runtime.kind === "local" && !isCloudWorkspace());
  useEffect(() => {
    document.title = "MobileSci";
  }, []);
  const openProject = (projectId: string) => void navigate({ to: "/projects/$projectId", params: { projectId } });
  const startingRef = useRef(false);
  const [starting, setStarting] = useState(false);
  // 在 ProjectsPage 层只读初始化并由挂载 effect 清理本地标记（避免 StrictMode 双调初始化吞掉预选）；
  // 跨 ProjectsHome 的项目切换重挂载保留，卸载或手动改动后不再强行预选。
  const [pendingWorkflow, setPendingWorkflow] = useState<PendingWorkflowUse | null>(() => peekPendingWorkflowUse());
  useEffect(() => {
    clearPendingWorkflowUse();
  }, []);
  const questionAttempts = useRef(new Map<string, HomeQuestionAttempt & { generation: number }>());

  async function beginConversation(projectId: string, draft: ComposerStash) {
    if (startingRef.current) return;
    const generation = getWorkspaceGeneration();
    if (!draft.draft.trim() && !draft.attachments.length && !draft.annotations.length) return;
    const isQuickChat = projectId === QUICK_CHAT_PROJECT_ID;
    const stashKey = isQuickChat ? "research-home" : `${projectId}:new`;
    startingRef.current = true;
    setStarting(true);
    try {
      const [harnesses] = await Promise.all([
        client.fetchQuery(getHarnessesQuery()),
        client.fetchQuery(listChatSessionsQuery(projectId)),
      ]);
      const selection = defaultSelection(harnesses, state?.preferredAgent ?? null);
      if (!selection || !harnesses.find((harness) => harness.id === selection.harness)?.agentReady) {
        throw new Error(m.chat_selected_harness_unavailable());
      }
      if (generation !== getWorkspaceGeneration()) return;
      const mode = draft.workMode ?? "normal";
      // 工作流模式在底层仍编译为专家团模式 + 绑定的工作流；没挑工作流就不开始。
      if (mode === "workflow" && !draft.workflowDraftId) throw new Error(m.route_select_workflow_first());
      const options = {
        ...selection,
        autonomy: state?.preferredAutonomy ?? undefined,
        ...(mode !== "normal" ? { research: { mode: mode === "workflow" ? "team" : mode, objective: draft.draft.trim() || (mode === "workflow" ? m.route_workflow_research() : researchModes[mode]), ...(draft.workflowDraftId ? { workflowDraftId: draft.workflowDraftId } : {}) } } : {}),
      };
      const direct = canStartQuestionDirectly(draft);
      const signature = JSON.stringify([projectId, draft.draft.trim(), mode, draft.workflowDraftId ?? null]);
      const savedAttempt = questionAttempts.current.get(projectId);
      const previous = savedAttempt?.generation === generation ? savedAttempt : null;
      if (previous && (!direct || previous.signature !== signature)) {
        throw new Error(m.route_unconfirmed_prev());
      }
      const session = previous?.session ?? await createChatSession(projectId, selection.harness, options);
      if (generation !== getWorkspaceGeneration()) return;
      // Register before sending so busy/title SSE updates can find the session.
      // Keep that live row when navigating rather than overwriting it with the
      // empty snapshot returned at session creation.
      const rememberSession = () => setScopedQueryData(listChatSessionsQuery(projectId).queryKey, (rows) => [rows?.find((row) => row.id === session.id) ?? session, ...(rows ?? []).filter((row) => row.id !== session.id)]);
      rememberSession();
      if (direct) {
        const attempt = previous ?? { signature, session, clientTurnId: createClientTurnId(), options, generation };
        questionAttempts.current.set(projectId, attempt);
        await submitHomeQuestion(attempt, draft.draft, {
          send: (id, text, opts, turnId) => sendChatMessage(id, text, opts, undefined, undefined, turnId),
          receipt: (id, turnId) => getChatSubmission(id, turnId, AbortSignal.timeout(3000)),
          isCurrent: () => generation === getWorkspaceGeneration(),
        });
      } else {
        getComposerStashStore(generation).set(session.id, draft);
        getResearchSubmissionStore(generation).set(session.id, draft);
      }
      rememberSession();
      getComposerStashStore(generation).delete(stashKey);
      await navigate({ to: "/projects/$projectId/tasks/$sessionId", params: { projectId, sessionId: session.id } });
      questionAttempts.current.delete(projectId);
    } catch (error) {
      if (generation === getWorkspaceGeneration()) {
        getComposerStashStore(generation).set(stashKey, draft);
        showAlert(error instanceof Error ? error.message : String(error), "error");
        if (!isQuickChat && start.project !== projectId) await navigate({ to: "/projects", search: { project: projectId }, replace: true });
      }
    } finally {
      startingRef.current = false;
      setStarting(false);
    }
  }

  const beginResearch = (project: Project, draft: ComposerStash) => beginConversation(project.id, draft);
  const beginQuickChat = (draft: ComposerStash) => beginConversation(QUICK_CHAT_PROJECT_ID, draft);

  return (
    <PlatformFrame title={m.route_new_chat_title()} projectId={projects?.some((project) => project.id === start.project) ? start.project : undefined}>
    <div className="app flex flex-col flex-1 min-h-0">
      {runtime.kind === "local" && !isCloudWorkspace() && <><OfflineBanner /><UpdateBanner status={status} /></>}
      {error && (!projects || !state) ? <RouteFailure error={error} reset={retry} />
        : (
            <ProjectsHome
              key={start.project ?? "research-home"}
              preferredAgent={state?.preferredAgent ?? null}
              pendingWorkflow={pendingWorkflow}
              onPendingWorkflowClear={() => setPendingWorkflow(null)}
              starting={starting || (Boolean(start.project) && !projects)}
              projects={projects ?? []}
              initialDialogOpen={Boolean(start.new)}
              initialProjectId={start.project}
              onResume={beginResearch}
              onStartQuickChat={beginQuickChat}
              onCreated={async (project, publicationError, draft) => {
                if (publicationError) {
                  if (draft) getComposerStashStore(getWorkspaceGeneration()).set(`${project.id}:new`, draft);
                  showAlert(publicationError, "error");
                  void navigate({ to: "/projects/$projectId/settings/$tab", params: { projectId: project.id, tab: "git" } });
                } else if (draft && (draft.draft.trim() || draft.attachments.length || draft.annotations.length)) {
                  await beginResearch(project, draft);
                } else openProject(project.id);
              }}
            />
          )}
      {runtime.kind === "ssh" && <WorkspaceConnection runtime={runtime} corner />}
    </div>
    </PlatformFrame>
  );
}
