import type { InfiniteData } from "@tanstack/react-query";
import { isQuickChatProject, type ChatSession, type SidebarChatPage } from "../api";
import { markLiveUpdate } from "./live";
import {
  refreshHarness,
  refreshHarnesses,
  getHarnessesQuery,
  getUpdateStatusQuery,
} from "./settings";
import { dispatchChat } from "./chatStore";
import { useEffect } from "react";
import {
  emitEntity,
  onDataDirMove,
  onProjectActivityEvent,
  onChatEvent,
  onHarnessAuth,
  onHarnessCatalog,
  onAi4NetJobEvent,
  onLocalServiceEvent,
  onMetabolomicsJobEvent,
  onPlatformGatewayEvent,
  onUpdateStatus,
  useOrxEventStream,
} from "../events";
import { queryClient, workspaceScope, isCurrentScope, deletedSessionIds } from "./client";
import { getProjectQuery, listProjectsQuery, listRunsQuery, listExperimentsQuery } from "./projects";
import { listChatSessionsQuery } from "./chat";
import { refreshScheduler } from "./refreshScheduler";

import { artifactFamilies, liveFamilies, invalidateFamilies, removeSession } from "./invalidation";

function upsert<T extends { id: string; updatedAt: number }>(rows: T[] | undefined, next: T) {
  if (!rows) return undefined;
  const old = rows.find((row) => row.id === next.id);
  if (old && old.updatedAt > next.updatedAt) return rows;
  return old ? rows.map((row) => row.id === next.id ? next : row) : [...rows, next];
}

export function QueryEvents() {
  const scope = workspaceScope();
  useOrxEventStream({
    onRun(run) {
      if (!isCurrentScope(scope)) return;
      const old = queryClient.getQueryData(listRunsQuery(run.projectId).queryKey)?.find((row) => row.id === run.id);
      markLiveUpdate(queryClient, listRunsQuery(run.projectId).queryKey, run.id);
      queryClient.setQueryData(listRunsQuery(run.projectId).queryKey, (rows) => upsert(rows, run));
      if (old?.commitSha !== run.commitSha) {
        invalidateFamilies(["getRunDiff"], scope, (query) => query.queryKey[3] === run.id);
        invalidateFamilies(["getExperimentDiff"], scope, (query) => query.queryKey[3] === run.experimentId);
      }
      emitEntity.onRun(run);
    },
    onExperiment(experiment) {
      if (!isCurrentScope(scope)) return;
      markLiveUpdate(queryClient, listExperimentsQuery(experiment.projectId).queryKey, experiment.id);
      queryClient.setQueryData(listExperimentsQuery(experiment.projectId).queryKey, (rows) => upsert(rows, experiment));
      invalidateFamilies(["getProjectStarterPrompts"], scope, (query) => query.queryKey[3] === experiment.projectId);
      invalidateFamilies(["getExperimentDiff"], scope, (query) => query.queryKey[3] === experiment.id);
      invalidateFamilies(["getRunDiff"], scope, (query) => queryClient.getQueryData(listRunsQuery(experiment.projectId).queryKey)?.some((run) => run.experimentId === experiment.id && run.id === query.queryKey[3]) ?? false);
    },
    onProject(project) {
      if (!isCurrentScope(scope)) return;
      if (isQuickChatProject(project)) {
        queryClient.setQueryData(getProjectQuery(project.id).queryKey, project);
        return;
      }
      markLiveUpdate(queryClient, listProjectsQuery().queryKey, project.id);
      queryClient.setQueryData(listProjectsQuery().queryKey, (rows) => upsert(rows, project));
    },
    onArtifacts(projectId) {
      if (!isCurrentScope(scope)) return;
      invalidateFamilies(artifactFamilies, scope, (query) => query.queryKey[3] === projectId);
      invalidateFamilies(["resolvedFile"], scope, (query) => query.queryKey[3] === projectId && query.queryKey[5] === "artifacts");
    },
    onReconnect() {
      if (!isCurrentScope(scope)) return;
      invalidateFamilies(liveFamilies, scope);
      emitEntity.onReconnect();
    },
  });
  useEffect(() => {
    // Token deltas arrive throughout every expert reply. Summary reads must
    // stay bounded independently of token rate and the number of experts.
    const sidebarRefresh = refreshScheduler(() => invalidateFamilies(["listSidebarChatSessions"], scope), 1_000);
    const activityRefresh = refreshScheduler(() => invalidateFamilies(["listProjectActivity"], scope), 5_000);
    const researchRefresh = refreshScheduler(() => invalidateFamilies(["researchStudy"], scope), 1_000);
    const offActivity = onProjectActivityEvent(activityRefresh.schedule);
    const offMove = onDataDirMove((event) => { if (event.type === "done") invalidateFamilies(["getDataDir"], scope); });
    const offChat = onChatEvent((event) => {
      if (!isCurrentScope(scope)) return;
      if (event.type === "message" || event.type === "busy" || event.type === "branch") researchRefresh.schedule();
      if (event.type === "session" || event.type === "sessionDeleted") sidebarRefresh.schedule();
      if (event.type === "session") markLiveUpdate(queryClient, listChatSessionsQuery(event.session.projectId).queryKey, event.session.id);
      else if (event.type === "busy" || event.type === "usage") markLiveUpdate(queryClient, [...scope, "listChatSessions"], event.sessionId);
      if (event.type === "message" || event.type === "queued" || event.type === "branch") {
        dispatchChat("", event.type === "message"
          ? { type: "upsertMessage", sessionId: event.sessionId, message: event.message }
          : event.type === "queued" ? { type: "setQueued", sessionId: event.sessionId, items: event.items }
            : { type: "activeLeaf", sessionId: event.sessionId, leafId: event.activeLeafId }, true);
      }
      if (event.type === "session" && !deletedSessionIds.has(event.session.id)) {
        queryClient.setQueryData(listChatSessionsQuery(event.session.projectId).queryKey, (rows) => {
          if (!rows) return undefined;
          const old = rows.find((row) => row.id === event.session.id);
          if (!old) return [event.session, ...rows];
          return upsert(rows, { ...event.session, contextUsage: event.session.contextUsage ?? old.contextUsage });
        });
      } else if (event.type === "sessionDeleted") {
        removeSession(event.sessionId);
      } else if (event.type === "busy" || event.type === "usage") {
        const update = (row: ChatSession) => row.id !== event.sessionId ? row : event.type === "busy" ? { ...row, busy: event.busy } : { ...row, contextUsage: event.usage };
        queryClient.setQueriesData<ChatSession[]>({ queryKey: [...scope, "listChatSessions"] }, (rows) => rows?.map(update));
        queryClient.setQueriesData<InfiniteData<SidebarChatPage>>({ queryKey: [...scope, "listSidebarChatSessions"] }, (data) => data && {
          ...data, pages: data.pages.map((page) => ({ ...page, sessions: page.sessions.map(update) })),
        });
      }
    });
    const offAuth = onHarnessAuth(({ harness }) => {
      if (!isCurrentScope(scope)) return;
      // Re-probe only the harness whose sign-in changed; a full sweep waits on the slowest CLI.
      void (harness === "*" ? refreshHarnesses(true) : refreshHarness(harness)).catch(() => {});
    });
    // The catalog fill already ran server-side; a plain read serves the
    // updated cache — forcing a refresh here would spawn a second sweep. The
    // query's 5-minute staleTime would swallow a bare fetchQuery, so bypass it.
    const offCatalog = onHarnessCatalog(() => { if (isCurrentScope(scope)) void queryClient.fetchQuery({ ...getHarnessesQuery(), staleTime: 0 }).catch(() => {}); });
    const offUpdate = onUpdateStatus((status) => {
      if (!isCurrentScope(scope)) return;
      markLiveUpdate(queryClient, getUpdateStatusQuery().queryKey);
      queryClient.setQueryData(getUpdateStatusQuery().queryKey, status);
    });
    const offMetaJob = onMetabolomicsJobEvent((projectId) => {
      if (!isCurrentScope(scope)) return;
      invalidateFamilies(["metabolomicsJobs", "metabolomicsWorkspace"], scope, (q) => q.queryKey[3] === projectId);
    });
    const offAi4NetJob = onAi4NetJobEvent((projectId) => {
      if (!isCurrentScope(scope)) return;
      invalidateFamilies(["ai4netJobs", "ai4netWorkspace"], scope, (q) => q.queryKey[3] === projectId);
    });
    const offLocalSvc = onLocalServiceEvent(() => {
      void queryClient.invalidateQueries({ queryKey: ["local-service-manifest"] });
    });
    const offGateway = onPlatformGatewayEvent(() => {
      void queryClient.invalidateQueries({ queryKey: ["platform-gateway"] });
      void queryClient.invalidateQueries({ queryKey: ["local-service-manifest"] });
      void queryClient.invalidateQueries({ queryKey: getHarnessesQuery().queryKey });
      invalidateFamilies(["listProjects", "listProjectActivity"], scope);
    });
    return () => {
      activityRefresh.cancel();
      sidebarRefresh.cancel();
      researchRefresh.cancel();
      offActivity();
      offMove();
      offChat();
      offAuth();
      offCatalog();
      offUpdate();
      offMetaJob();
      offAi4NetJob();
      offLocalSvc();
      offGateway();
    };
  }, [scope[1]]);
  return null;
}
