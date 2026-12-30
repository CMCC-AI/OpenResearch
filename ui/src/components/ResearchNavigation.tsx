import { useEffect, useMemo, useState } from "react";
import { sidebarClasses } from "../sidebarLayout";
import { useNavigate } from "@tanstack/react-router";
import { useQueries, useQuery } from "@tanstack/react-query";
import { FolderPlus } from "lucide-react";
import { listProjectsQuery, listProjectActivityQuery } from "../queries/projects";
import { listChatSessionsQuery } from "../queries/chat";
import { useLocale } from "../locale";
import { taskLocation } from "../workspaceState";
import { useSessionNavigation } from "../useSessionNavigation";
import { QUICK_CHAT_PROJECT_ID, isQuickChatProject, deleteChatSession, renameChatSession, setChatSessionArchived, type ChatSession } from "../api";
import { deleteSessionEndingResearch, researchBlocksSessionDelete } from "../deleteSession";
import { ProjectInfoCard } from "./ProjectInfoCard";
import { QuickChatGroupControls, SessionFilterMenu, SessionRow, useCollapsedSidebarGroups, type SessionFilter } from "./NativeSidebarRows";
import { m } from "../paraglide/messages.js";
import { isSidebarSession } from "../researchSessions";
import { useOptionalAuthSession } from "../product/AuthSession";
import { workbenchRouteForSession } from "../product/workbenchRouting";
import { readSidebarProjectsSnapshot, readSidebarSessionsSnapshot, writeSidebarProjectsSnapshot, writeSidebarSessionsSnapshot } from "../sidebarSnapshot";
import { IconButton, Button, dismissAlert, showAlert } from "./ui";

export function ResearchNavigationMore({ onClick, indented = true }: { onClick: () => void; indented?: boolean }) {
  return <div className={`flex h-8.5 items-start ${indented ? sidebarClasses.indent : ""}`}>
    <Button size="small" variant="ghost" className="font-normal text-subtext" onClick={onClick}>{m.common_show_more()}</Button>
  </div>;
}

function storedIds(key: string): string[] {
  try { const value: unknown = JSON.parse(localStorage.getItem(key) ?? "[]"); return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : []; } catch { return []; }
}

export function ResearchProjectNavigation({ enabled }: { enabled: boolean }) {
  const navigate = useNavigate();
  const sessionNavigation = useSessionNavigation(true);
  useLocale();
  const auth = useOptionalAuthSession();
  const userId = auth?.user?.id;
  const canPublish = auth?.user?.isAdmin === true && auth?.sessionSource !== "gateway";
  const cachedProjects = useMemo(() => readSidebarProjectsSnapshot(userId), [userId]);
  const projects = useQuery({ ...listProjectsQuery(true), enabled, ...(cachedProjects ? { placeholderData: cachedProjects } : {}) });
  const activity = useQuery({ ...listProjectActivityQuery(true), enabled: enabled && !projects.isPlaceholderData });
  const [filter, setFilter] = useState<SessionFilter>("active");
  const [grouping, setGrouping] = useState<"projects" | "list">(() => { try { return localStorage.getItem("sidebar-grouping") === "list" ? "list" : "projects"; } catch { return "projects"; } });
  const [pinned, setPinned] = useState(() => storedIds("sidebar-pinned-projects"));
  const [collapsed, toggleCollapsed] = useCollapsedSidebarGroups();
  const [limits, setLimits] = useState<Record<string, number>>({});
  const sorted = [...(projects.data ?? [])]
    .filter((project) => !isQuickChatProject(project))
    .sort((a, b) => Number(pinned.includes(b.id)) - Number(pinned.includes(a.id)) || (activity.data?.find((row) => row.projectId === b.id)?.lastActivityAt ?? b.updatedAt) - (activity.data?.find((row) => row.projectId === a.id)?.lastActivityAt ?? a.updatedAt));
  const sessions = useQueries({
    queries: sorted.map((project) => {
      const cachedSessions = readSidebarSessionsSnapshot(userId, project.id);
      return {
        ...listChatSessionsQuery(project.id, true),
        enabled: enabled && !projects.isPlaceholderData && (grouping === "list" || !collapsed.includes(project.id)),
        refetchInterval: 5000,
        ...(cachedSessions ? { placeholderData: cachedSessions } : {}),
      };
    }),
  });
  const cachedQuickChatSessions = useMemo(() => readSidebarSessionsSnapshot(userId, QUICK_CHAT_PROJECT_ID), [userId]);
  const quickChatSessions = useQuery({
    ...listChatSessionsQuery(QUICK_CHAT_PROJECT_ID, true),
    enabled: enabled && !projects.isPlaceholderData && (grouping === "list" || !collapsed.includes(QUICK_CHAT_PROJECT_ID)),
    refetchInterval: 5000,
    ...(cachedQuickChatSessions ? { placeholderData: cachedQuickChatSessions } : {}),
  });
  useEffect(() => {
    if (userId && projects.data && !projects.isPlaceholderData) writeSidebarProjectsSnapshot(userId, projects.data);
  }, [userId, projects.data, projects.isPlaceholderData]);
  useEffect(() => {
    if (!userId || projects.isPlaceholderData) return;
    sorted.forEach((project, index) => {
      const query = sessions[index];
      if (query?.data && !query.isPlaceholderData) writeSidebarSessionsSnapshot(userId, project.id, query.data);
    });
    if (quickChatSessions.data && !quickChatSessions.isPlaceholderData) {
      writeSidebarSessionsSnapshot(userId, QUICK_CHAT_PROJECT_ID, quickChatSessions.data);
    }
  }, [userId, projects.isPlaceholderData, sorted, sessions, quickChatSessions.data, quickChatSessions.isPlaceholderData]);
  const toggleId = (id: string, values: string[], update: (next: string[]) => void, key: string) => {
    const next = values.includes(id) ? values.filter((value) => value !== id) : [...values, id];
    update(next); try { localStorage.setItem(key, JSON.stringify(next)); } catch { /* Preferences are optional. */ }
  };
  async function act(action: () => Promise<unknown>, session: ChatSession) {
    try {
      await action();
      await refresh(session);
    }
    catch (error) { showAlert(error instanceof Error ? error.message : String(error), "error"); }
  }
  async function refresh(session: ChatSession) {
    if (session.projectId === QUICK_CHAT_PROJECT_ID) await quickChatSessions.refetch();
    else await sessions[sorted.findIndex((project) => project.id === session.projectId)]?.refetch();
  }
  async function removeSession(session: ChatSession) {
    if (!window.confirm(m.chat_delete_session_confirm({ title: session.title || m.chat_untitled() }))) return;
    try {
      await deleteChatSession(session.id, true);
      await refresh(session);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      // 进行中的研究会挡住删除：给出一键结束本轮研究并删除的入口，和项目侧栏保持一致。
      const alertId = showAlert(reason, "error", researchBlocksSessionDelete(error) ? {
        action: { label: m.chat_end_research_then_delete(), onClick: () => { dismissAlert(alertId); void act(() => deleteSessionEndingResearch(session.id, true), session); } },
      } : undefined);
    }
  }
  const matching = (rows: ChatSession[]) => rows.filter((session) => isSidebarSession(session) && (filter === "all" || (filter === "archived" ? session.archived : !session.archived))).sort((a, b) => b.updatedAt - a.updatedAt);
  const renderSession = (session: ChatSession) => <SessionRow key={session.id} session={session} active={false} unread={false} busy={session.busy} waiting={false} revealTitle={undefined}
    onOpen={() => {
      const workbench = workbenchRouteForSession(session);
      if (workbench) {
        void navigate({ to: workbench.to, search: workbench.search });
        return;
      }
      sessionNavigation.open(session.projectId, session.id, (pane) => { void navigate({ href: taskLocation(session.projectId, session.id, pane) }); });
    }}
    onRename={(title) => void act(() => renameChatSession(session.id, title, true), session)}
    onSetArchived={(archived) => void act(() => setChatSessionArchived(session.id, archived, true), session)}
    onDelete={() => void removeSession(session)} />;
  const skeleton = <div role="status" aria-busy="true" aria-label={m.nav_preparing_projects()} className="flex flex-col gap-2.5 px-2 py-1">
    <p className="m-0 text-xs text-subtext">{m.nav_preparing_projects_ellipsis()}</p>
    <div aria-hidden="true" className="flex flex-col gap-2 motion-safe:animate-pulse">
      <div className="h-4 w-3/4 rounded bg-panel" />
      <div className="ms-3 h-3.5 w-2/3 rounded bg-panel" />
      <div className="ms-3 h-3.5 w-1/2 rounded bg-panel" />
      <div className="mt-1 h-4 w-4/5 rounded bg-panel" />
      <div className="ms-3 h-3.5 w-3/5 rounded bg-panel" />
    </div>
  </div>;
  return <>
    <div className="research-projects flex min-h-0 flex-1 flex-col">
      <div className={sidebarClasses.heading}><h2 className={sidebarClasses.label}>{grouping === "projects" ? m.projects_home_projects() : m.chat_all_sessions()}</h2><div className={sidebarClasses.actions}><IconButton size="small" aria-label={m.projects_home_new_project()} onClick={() => void navigate({ to: "/projects", search: { new: true } })}><FolderPlus size={15} /></IconButton><SessionFilterMenu value={filter} onChange={setFilter} grouping={grouping} onGroupingChange={(next) => { setGrouping(next); try { localStorage.setItem("sidebar-grouping", next); } catch { /* optional */ } }} /></div></div>
      <div className="rail-body min-h-0 flex-1 overflow-y-auto">
        {projects.isPlaceholderData && <p role="status" className="m-0 px-2 pb-1 text-xs text-subtext">{m.nav_waking_sync()}</p>}
        {!enabled && !projects.data ? <p className="px-2 text-xs text-subtext">{m.nav_return_for_projects()}</p> : projects.error ? <div className="px-2 text-xs text-accent-red">{m.nav_projects_failed()}<Button size="small" onClick={() => void projects.refetch()}>{m.app_retry()}</Button></div> : projects.isPending ? skeleton : grouping === "list" ? <>{matching([...sessions.flatMap((query) => query.data ?? []), ...(quickChatSessions.data ?? [])]).map(renderSession)}{(sessions.some((query) => query.isPending) || quickChatSessions.isPending) && <p className={`m-0 ${sidebarClasses.status}`}>{m.nav_loading_sessions()}</p>}{(sessions.some((query) => query.error) || quickChatSessions.error) && <Button size="small" onClick={() => { sessions.forEach((query) => { if (query.error) void query.refetch(); }); if (quickChatSessions.error) void quickChatSessions.refetch(); }}>{m.nav_retry_sessions()}</Button>}</> : <>
          {!sorted.length && <p className="px-2 text-xs text-subtext">{m.nav_no_projects()}</p>}
          {[...sorted.map((project, index) => ({ project, query: sessions[index] })), { project: null, query: quickChatSessions }].map(({ project, query }) => {
            const id = project?.id ?? QUICK_CHAT_PROJECT_ID;
            const rows = matching(query.data ?? []);
            const limit = limits[id] ?? 6;
            const isCollapsed = collapsed.includes(id);
            const busy = rows.some((session) => session.busy);
            const onToggle = () => toggleCollapsed(id);
            return <section key={id} aria-label={project ? m.nav_project_aria({ name: project.name }) : m.quick_chat_name()}>
              <div className={sidebarClasses.project}>
                {project ? <ProjectInfoCard
                  personal
                  project={project}
                  chatCount={query.data?.filter(isSidebarSession).length}
                  collapsed={isCollapsed}
                  busy={busy}
                  onToggleCollapsed={onToggle}
                  onNewChat={() => void navigate({ to: "/projects", search: { project: id } })}
                  onOpen={() => void navigate({ to: "/projects/$projectId", params: { projectId: id } })}
                  onFeature={canPublish ? () => void navigate({ to: "/admin/cases", search: { project: id } }) : undefined}
                  pinned={pinned.includes(id)}
                  onPin={() => toggleId(id, pinned, setPinned, "sidebar-pinned-projects")}
                  onRemoved={() => void projects.refetch()}
                /> : <QuickChatGroupControls
                  collapsed={isCollapsed}
                  busy={busy}
                  onToggle={onToggle}
                  onNewChat={() => void navigate({ to: "/projects", search: {} })}
                />}
              </div>
              {!isCollapsed && <div className={sidebarClasses.indent}>
                {!enabled && !query.data ? <p className={`m-0 ${sidebarClasses.status}`}>{m.nav_return_for_sessions()}</p>
                  : query.isPending ? <p className={`m-0 ${sidebarClasses.status}`}>{m.nav_loading_sessions()}</p>
                  : query.error ? <Button size="small" onClick={() => void query.refetch()}>{m.nav_retry_sessions()}</Button>
                  : !rows.length ? <p className={`m-0 ${sidebarClasses.status}`}>{filter === "archived" ? m.chat_no_archived_sessions() : m.chat_no_sessions_yet()}</p>
                  : rows.slice(0, limit).map(renderSession)}
                {rows.length > limit && <ResearchNavigationMore indented={false} onClick={() => setLimits((current) => ({ ...current, [id]: limit + 6 }))} />}
              </div>}
            </section>;
          })}
        </>}
      </div>
    </div>
  </>;
}
