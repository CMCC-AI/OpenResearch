import { useInfiniteQuery, useQueries, useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { defaultRangeExtractor, useVirtualizer } from "@tanstack/react-virtual";
import { FolderPlus } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  captureUiEvent,
  DEMO_EXPERIMENT_LABELS,
  DEMO_PROJECT_ID,
  isQuickChatProject,
  QUICK_CHAT_PROJECT_ID,
  QUICK_CHAT_PROJECT_NAME,
  type ChatSession,
  type Project,
  type RuntimeInfo,
  type SidebarChatCursor,
} from "../../api";
import { markDemoSessionRead } from "../../demoSessionState";
import { m } from "../../paraglide/messages.js";
import { ProductSidebar } from "../../product/ProductNav";
import { listChatSessionsQuery, readSidebarChatPage } from "../../queries/chat";
import { deletedSessionIds, workspaceKey } from "../../queries/client";
import { listProjectActivityQuery, listProjectsQuery } from "../../queries/projects";
import { isSidebarSession } from "../../researchSessions";
import { fitSidebarRows, sidebarClasses, sidebarRowHeight, type SidebarRow } from "../../sidebarLayout";
import {
  QuickChatGroupControls,
  SessionFilterMenu,
  SessionRow,
  useCollapsedSidebarGroups,
  type SessionFilter,
} from "../NativeSidebarRows";
import { ProjectInfoCard } from "../ProjectInfoCard";
import { ResearchNavigationMore } from "../ResearchNavigation";
import { WorkspaceConnection } from "../WorkspaceConnection";
import { Button, IconButton, Spinner, Tooltip } from "../ui";

/** Whether the rail's current filter shows a session in this archived state. */
export const matchesFilter = (filter: SessionFilter, archived: boolean) =>
  filter === "all" ? true : filter === "archived" ? archived : !archived;

const EMPTY_SESSIONS: ChatSession[] = [];

export function ChatRail({
  readOnly,
  embedded,
  railOpen,
  railWidth,
  mainView,
  projectId,
  activeId,
  sidebarActiveId,
  sessions,
  busySessions,
  waitingSessions,
  unreadSessionIds,
  titleReveals,
  runtime,
  sessionFilter,
  onSessionFilterChange,
  onCollapseRail,
  onShowRail,
  onNewProject,
  onActiveSessionChange,
  onRename,
  onSetArchived,
  onRemoveSession,
}: {
  readOnly: boolean;
  embedded: boolean;
  railOpen: boolean;
  railWidth?: number;
  mainView: string;
  projectId: string;
  activeId: string | null;
  sidebarActiveId: string | null;
  sessions: ChatSession[];
  busySessions: ReadonlySet<string>;
  waitingSessions: ReadonlySet<string>;
  unreadSessionIds: ReadonlySet<string>;
  titleReveals: ReadonlyMap<string, number>;
  runtime: RuntimeInfo;
  sessionFilter: SessionFilter;
  onSessionFilterChange: (filter: SessionFilter) => void;
  onCollapseRail?: () => void;
  onShowRail?: () => void;
  onNewProject?: () => void;
  onActiveSessionChange: (
    sessionId: string | null,
    options?: { replace?: boolean; projectId?: string; preservePane?: boolean },
  ) => void;
  onRename: (session: ChatSession, title: string) => void;
  onSetArchived: (session: ChatSession, archived: boolean) => void;
  onRemoveSession: (session: ChatSession) => void;
}) {
  const navigate = useNavigate();
  const { data: rawSidebarProjects = [] } = useQuery({ ...listProjectsQuery(), enabled: !embedded });
  const sidebarProjects = useMemo(
    () => rawSidebarProjects.filter((project) => !isQuickChatProject(project)),
    [rawSidebarProjects],
  );
  const { data: projectActivity = [] } = useQuery({ ...listProjectActivityQuery(), enabled: !embedded });
  const [sidebarGrouping, setSidebarGrouping] = useState<"projects" | "list">(() => {
    try { return localStorage.getItem("sidebar-grouping") === "list" ? "list" : "projects"; }
    catch { return "projects"; }
  });
  const [pinnedProjects, setPinnedProjects] = useState<string[]>(() => {
    try {
      const stored: unknown = JSON.parse(localStorage.getItem("sidebar-pinned-projects") ?? "[]");
      return Array.isArray(stored) ? stored.filter((id): id is string => typeof id === "string") : [];
    } catch { return []; }
  });
  const [collapsedGroups, toggleCollapsedGroup] = useCollapsedSidebarGroups();
  const [sidebarExpanded, setSidebarExpanded] = useState(false);
  const railBodyRef = useRef<HTMLDivElement>(null);
  const [railHeight, setRailHeight] = useState(0);
  const [focusedSidebarRow, setFocusedSidebarRow] = useState<string | null>(null);
  const [chatLimits, setChatLimits] = useState<Record<string, number>>({});

  useLayoutEffect(() => {
    const body = railBodyRef.current;
    if (!body || embedded) return;
    const resize = () => setRailHeight(body.clientHeight);
    const observer = new ResizeObserver(resize);
    observer.observe(body);
    resize();
    return () => observer.disconnect();
  }, [railOpen, embedded, mainView]);

  const recentActivity = new Map(projectActivity.map((activity) => [activity.projectId, activity.lastActivityAt]));
  const sortedProjects = [...sidebarProjects].sort(
    (a, b) =>
      Number(pinnedProjects.includes(b.id)) - Number(pinnedProjects.includes(a.id)) ||
      Math.max(recentActivity.get(b.id) ?? 0, b.updatedAt) - Math.max(recentActivity.get(a.id) ?? 0, a.updatedAt),
  );
  const candidateLimit =
    sidebarGrouping === "list" || sidebarExpanded ? sortedProjects.length : Math.max(1, Math.ceil(railHeight / 36));
  let shownProjects = sortedProjects.slice(0, candidateLimit);
  const currentProject = sidebarProjects.find((project) => project.id === projectId);
  if (currentProject && !shownProjects.some((project) => project.id === projectId)) {
    shownProjects = [...shownProjects.slice(0, candidateLimit - 1), currentProject];
  }

  const projectSessionsQueries = useQueries({
    queries: (sidebarGrouping === "projects" ? shownProjects : []).map((project) => ({
      ...listChatSessionsQuery(project.id),
      enabled: !embedded,
    })),
  });

  const quickChatProject = useMemo<Project>(() => ({
    id: QUICK_CHAT_PROJECT_ID,
    name: QUICK_CHAT_PROJECT_NAME,
    slug: "__quick_chat__",
    githubOwner: "",
    githubRepo: "",
    baselineBranch: "main",
    repoPath: "",
    path: "",
    isQuickChat: true,
    githubEnabled: false,
    artifactsDir: "",
    createdAt: 0,
    updatedAt: 0,
  }), []);

  const quickChatSessionsQuery = useQuery({
    ...listChatSessionsQuery(QUICK_CHAT_PROJECT_ID),
    enabled: !embedded && sidebarGrouping === "projects" && projectId !== QUICK_CHAT_PROJECT_ID,
  });

  const flatSessions = useInfiniteQuery({
    queryKey: workspaceKey("listSidebarChatSessions", sessionFilter),
    queryFn: ({ pageParam, signal }: { pageParam: SidebarChatCursor | null; signal: AbortSignal }) =>
      readSidebarChatPage(sessionFilter, pageParam, signal),
    initialPageParam: null,
    getNextPageParam: (page): SidebarChatCursor | undefined => page.next ?? undefined,
    enabled: !embedded && sidebarGrouping === "list",
  });

  const sessionBusy = (project: Project, session: ChatSession) =>
    project.id === projectId ? busySessions.has(session.id) : session.busy;

  const sidebarRows: SidebarRow[] = [];
  if (sidebarGrouping === "projects") {
    const groups = [
      ...shownProjects.map((project, index) => ({ project, query: projectSessionsQueries[index] })),
      { project: quickChatProject, query: quickChatSessionsQuery },
    ];
    for (const { project, query } of groups) {
      const projectSessions = project.id === projectId ? sessions : query.data ?? EMPTY_SESSIONS;
      const collapsed = collapsedGroups.includes(project.id);
      const busy =
        collapsed &&
        projectSessions.some(
          (session) => isSidebarSession(session) && sessionBusy(project, session) && !waitingSessions.has(session.id),
        );
      sidebarRows.push({ kind: "project", project, collapsed, busy });
      if (collapsed) continue;

      const matching = projectSessions
        .filter((session) => isSidebarSession(session) && (matchesFilter(sessionFilter, session.archived) || session.id === sidebarActiveId))
        .sort((a, b) => b.updatedAt - a.updatedAt);
      const chatLimit = chatLimits[project.id] ?? 6;
      let visible = matching.slice(0, chatLimit);
      const selected = matching.find((session) => session.id === sidebarActiveId);
      if (selected && !visible.some((session) => session.id === sidebarActiveId)) {
        visible = [...visible.slice(0, chatLimit - 1), selected];
      }
      visible.forEach((session) => sidebarRows.push({ kind: "chat", project, session, indented: true }));
      if (matching.length > chatLimit) sidebarRows.push({ kind: "more", project, indented: true });
      if (!visible.length) {
        const useQueryStatus = project.id !== QUICK_CHAT_PROJECT_ID || project.id !== projectId;
        sidebarRows.push({
          kind: "status",
          project,
          pending: useQueryStatus && query.isPending,
          error: useQueryStatus && Boolean(query.error),
          retry: () => { void query.refetch(); },
          indented: true,
        });
      }
    }
  }
  if (sidebarGrouping === "list") {
    const flat = flatSessions.data?.pages.flatMap((page) => page.sessions) ?? [];
    const selected = sessions.find((session) => session.id === sidebarActiveId);
    if (selected && !flat.some((session) => session.id === selected.id)) flat.push(selected);
    flat
      .filter((session) => isSidebarSession(session) && !deletedSessionIds.has(session.id))
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .forEach((session) => {
        const project =
          session.projectId === QUICK_CHAT_PROJECT_ID
            ? quickChatProject
            : sidebarProjects.find((item) => item.id === session.projectId);
        if (project) sidebarRows.push({ kind: "chat", project, session, indented: false });
      });
    const project = currentProject ?? (projectId === QUICK_CHAT_PROJECT_ID ? quickChatProject : sidebarProjects[0]);
    if (project && (!sidebarRows.length || flatSessions.isFetchingNextPage || flatSessions.isError)) {
      sidebarRows.push({
        kind: "status",
        project,
        pending: flatSessions.isPending || flatSessions.isFetchingNextPage,
        error: flatSessions.isError,
        retry: () => { void (flatSessions.isFetchNextPageError ? flatSessions.fetchNextPage() : flatSessions.refetch()); },
        indented: false,
      });
    }
  }

  const sidebarScrollable = sidebarGrouping === "list" || sidebarExpanded;
  const initialRows = fitSidebarRows(sidebarRows, railHeight, sidebarActiveId);
  const hasHiddenProjects = initialRows.length < sidebarRows.length || shownProjects.length < sortedProjects.length;
  const defaultRows =
    sidebarGrouping === "projects" && hasHiddenProjects
      ? fitSidebarRows(sidebarRows, Math.max(0, railHeight - 38), sidebarActiveId)
      : initialRows;
  const showProjectMore = sidebarGrouping === "projects" && !sidebarExpanded && hasHiddenProjects;
  const defaultRowsHeight = defaultRows.reduce((height, row) => height + sidebarRowHeight(row), 0);
  const sidebarRowKey = (row: SidebarRow) => (row.kind === "chat" ? row.session.id : `${row.kind}:${row.project.id}`);

  const sidebarVirtualizer = useVirtualizer({
    count: sidebarRows.length,
    getScrollElement: () => railBodyRef.current,
    getItemKey: (index) => sidebarRowKey(sidebarRows[index]),
    estimateSize: (index) => sidebarRowHeight(sidebarRows[index]),
    overscan: 5,
    rangeExtractor: (range) => {
      const indexes = defaultRangeExtractor(range);
      const focused = sidebarRows.findIndex((row) => sidebarRowKey(row) === focusedSidebarRow);
      return focused < 0 || indexes.includes(focused) ? indexes : [...indexes, focused].sort((a, b) => a - b);
    },
    enabled: sidebarScrollable && railOpen && !embedded,
  });

  const sidebarVirtualItems = sidebarVirtualizer.getVirtualItems();
  const lastVisibleIndex = sidebarVirtualItems.at(-1)?.index ?? -1;

  useEffect(() => {
    if (
      sidebarGrouping === "list" &&
      railOpen &&
      !embedded &&
      lastVisibleIndex >= sidebarRows.length - 6 &&
      flatSessions.hasNextPage &&
      !flatSessions.isFetching &&
      !flatSessions.isError
    ) {
      void flatSessions.fetchNextPage();
    }
  }, [
    sidebarGrouping,
    railOpen,
    embedded,
    lastVisibleIndex,
    sidebarRows.length,
    flatSessions.hasNextPage,
    flatSessions.isFetching,
    flatSessions.isError,
    flatSessions.fetchNextPage,
  ]);

  if (readOnly) {
    return <ProductSidebar collapsed={!railOpen} onCollapse={railOpen ? onCollapseRail : onShowRail} width={railWidth} />;
  }

  return (
    <ProductSidebar collapsed={!railOpen} onCollapse={railOpen ? onCollapseRail : onShowRail} width={railWidth} connectionInfo={<WorkspaceConnection runtime={runtime} />} projectId={projectId}>
      <div className={sidebarClasses.heading}>
        <div className={sidebarClasses.label}>
          {sidebarGrouping === "projects" ? m.projects_home_projects() : m.chat_all_sessions()}
        </div>
        <div className={sidebarClasses.actions}>
          {onNewProject && (
            <Tooltip interactive content={m.projects_home_new_project()} className="rounded-sm">
              <IconButton size="small" className="text-subtext" aria-label={m.projects_home_new_project()} onClick={onNewProject}>
                <FolderPlus size={15} className="text-subtext" />
              </IconButton>
            </Tooltip>
          )}
          <SessionFilterMenu
            value={sessionFilter}
            onChange={onSessionFilterChange}
            grouping={sidebarGrouping}
            onGroupingChange={(grouping) => {
              setSidebarGrouping(grouping);
              try { localStorage.setItem("sidebar-grouping", grouping); } catch {}
              setSidebarExpanded(false);
              setChatLimits({});
              if (railBodyRef.current) railBodyRef.current.scrollTop = 0;
            }}
          />
        </div>
      </div>
      <div className="relative flex-1 min-h-0">
        <div ref={railBodyRef} tabIndex={-1} className={`rail-body h-full overflow-x-hidden ${sidebarScrollable ? "overflow-y-auto" : "overflow-y-hidden"}`}>
          <div
            className="relative"
            style={{
              height:
                (sidebarScrollable ? sidebarVirtualizer.getTotalSize() : defaultRowsHeight) +
                (showProjectMore ? 38 : 0) +
                (sidebarExpanded ? 46 : 0),
            }}
          >
            {(sidebarScrollable
              ? sidebarVirtualItems.map((item) => ({ row: sidebarRows[item.index], top: item.start, index: item.index }))
              : defaultRows.map((row, index) => ({ row, top: 0, index }))
            ).map(({ row, top, index }) => {
              const project = row.project;
              const s = row.kind === "chat" ? row.session : null;
              return (
                <div
                  key={sidebarRowKey(row)}
                  data-index={index}
                  onFocusCapture={() => setFocusedSidebarRow(sidebarRowKey(row))}
                  onBlurCapture={(event) => {
                    if (!event.currentTarget.contains(event.relatedTarget)) setFocusedSidebarRow(null);
                  }}
                  className={sidebarScrollable ? "absolute top-0 start-0 w-full" : "relative"}
                  style={{ height: sidebarRowHeight(row), transform: sidebarScrollable ? `translateY(${top}px)` : undefined }}
                >
                  {row.kind === "project" ? (
                    <div className={sidebarClasses.project}>
                      {project.id === QUICK_CHAT_PROJECT_ID ? (
                        <QuickChatGroupControls
                          collapsed={row.collapsed}
                          busy={row.busy}
                          onToggle={() => toggleCollapsedGroup(project.id)}
                          onNewChat={() => void navigate({ to: "/projects", search: {} })}
                        />
                      ) : (
                        <ProjectInfoCard
                          readOnly={Boolean(readOnly)}
                          onNewChat={readOnly ? undefined : () => void navigate({ to: "/projects", search: { project: project.id } })}
                          onOpen={() =>
                            readOnly
                              ? onActiveSessionChange(activeId || null)
                              : void navigate({ to: "/projects/$projectId", params: { projectId: project.id } })
                          }
                          project={project}
                          chatCount={
                            project.id === projectId
                              ? sessions.filter(isSidebarSession).length
                              : projectSessionsQueries[shownProjects.findIndex((item) => item.id === project.id)]?.data?.filter(isSidebarSession).length
                          }
                          collapsed={row.collapsed}
                          busy={row.busy}
                          onToggleCollapsed={() => toggleCollapsedGroup(project.id)}
                          pinned={pinnedProjects.includes(project.id)}
                          onPin={() => {
                            const next = pinnedProjects.includes(project.id)
                              ? pinnedProjects.filter((id) => id !== project.id)
                              : [...pinnedProjects, project.id];
                            setPinnedProjects(next);
                            try { localStorage.setItem("sidebar-pinned-projects", JSON.stringify(next)); } catch {}
                          }}
                          onRemoved={() => { if (project.id === projectId) void navigate({ to: "/projects" }); }}
                        />
                      )}
                    </div>
                  ) : s ? (
                    <div className={row.indented !== false && sidebarGrouping === "projects" ? sidebarClasses.indent : undefined}>
                      <SessionRow
                        readOnly={Boolean(readOnly)}
                        key={s.id}
                        session={s}
                        active={s.id === sidebarActiveId && mainView === "chat"}
                        unread={unreadSessionIds.has(s.id)}
                        busy={sessionBusy(project, s)}
                        waiting={waitingSessions.has(s.id)}
                        revealTitle={titleReveals.get(s.id)}
                        onOpen={() => {
                          onActiveSessionChange(s.id, { projectId: project.id });
                          if (project.id === DEMO_PROJECT_ID) {
                            markDemoSessionRead(s.id);
                            const experiment = DEMO_EXPERIMENT_LABELS[s.id];
                            if (experiment) {
                              captureUiEvent({
                                name: "demo_experiment_started",
                                kind: "curated",
                                experiment,
                              });
                              captureUiEvent({
                                name: "first_action",
                                surface: "demo",
                                action: "open_experiment",
                              });
                            }
                          }
                        }}
                        onRename={(title) => onRename(s, title)}
                        onSetArchived={(archived) => onSetArchived(s, archived)}
                        onDelete={() => onRemoveSession(s)}
                      />
                    </div>
                  ) : row.kind === "more" ? (
                    <ResearchNavigationMore
                      indented={row.indented !== false}
                      onClick={() => {
                        setSidebarExpanded(true);
                        setChatLimits((current) => ({ ...current, [project.id]: (current[project.id] ?? 6) + 6 }));
                      }}
                    />
                  ) : (
                    row.kind === "status" && (
                      <div className={`${sidebarClasses.status} ${row.indented !== false && sidebarGrouping === "projects" ? sidebarClasses.indent : ""}`}>
                        {row.error ? (
                          <Button size="small" onClick={row.retry}>{m.app_retry()}</Button>
                        ) : row.pending ? (
                          <Spinner />
                        ) : sessionFilter === "archived" ? (
                          m.chat_no_archived_sessions()
                        ) : (
                          m.chat_no_sessions_yet()
                        )}
                      </div>
                    )
                  )}
                </div>
              );
            })}
            {showProjectMore && (
              <div className="absolute start-0 flex h-9.5 w-full items-center pt-1" style={{ top: sidebarScrollable ? sidebarVirtualizer.getTotalSize() : defaultRowsHeight }}>
                <Button variant="ghost" size="small" className="text-subtext" onClick={() => { setSidebarExpanded(true); }}>
                  {m.common_show_more()}
                </Button>
              </div>
            )}
            {sidebarExpanded && (
              <div className="absolute start-0 w-full pt-1" style={{ top: sidebarVirtualizer.getTotalSize() + (showProjectMore ? 38 : 0) }}>
                <Button
                  variant="ghost"
                  size="small"
                  className="text-subtext"
                  onClick={() => {
                    setSidebarExpanded(false);
                    setChatLimits({});
                    setFocusedSidebarRow(null);
                    if (railBodyRef.current) {
                      railBodyRef.current.scrollTop = 0;
                      railBodyRef.current.focus();
                    }
                  }}
                >
                  {m.common_show_less()}
                </Button>
              </div>
            )}
          </div>
        </div>
        {sidebarScrollable && (
          <>
            {(sidebarVirtualizer.scrollOffset ?? 0) > 0 && (
              <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 top-0 z-5 h-3 bg-linear-to-b from-background to-transparent" />
            )}
            <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 bottom-0 z-5 h-3 bg-linear-to-t from-background to-transparent" />
          </>
        )}
      </div>
    </ProductSidebar>
  );
}
