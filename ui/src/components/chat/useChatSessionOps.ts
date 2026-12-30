import { useMutation } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState, type Dispatch, type MutableRefObject, type RefObject, type SetStateAction } from "react";
import {
  cancelQueuedMessage,
  deleteChatSession,
  editQueuedMessage,
  DEMO_FIGURE_SESSION_ID,
  DEMO_LITERATURE_SESSION_ID,
  DEMO_PROJECT_ID,
  forkChatTurn,
  interruptChat,
  recoverChatTurn,
  renameChatSession,
  retryQueuedMessage,
  selectChatBranch,
  setChatSessionArchived,
  type ChatSession,
} from "../../api";
import { recoveryTurnOptions } from "../../chatRecovery";
import { type ComposerAnnotation, type ComposerAttachment, type ComposerStash } from "../../composerStash";
import { deleteSessionEndingResearch, researchBlocksSessionDelete } from "../../deleteSession";
import { loadReadDemoSessions } from "../../demoSessionState";
import { onChatEvent } from "../../events";
import { autoDir, ltr } from "../../i18n";
import { m } from "../../paraglide/messages.js";
import { pendingJournal } from "../../pendingSubmissions";
import { getChatMessagesQuery, listChatSessionsQuery } from "../../queries/chat";
import { type Action } from "../../queries/chatState";
import { deletedSessionIds, isCurrentScope, queryClient, setScopedQueryData } from "../../queries/client";
import { removeSession as removeCachedSession } from "../../queries/invalidation";
import { markLiveUpdate } from "../../queries/live";
import { TITLE_REVEAL_CLEAR_MS } from "../NativeSidebarRows";
import { type ModelSelection } from "../ModelPicker";
import { dismissAlert, showAlert } from "../ui";

/** Whether an event target sits inside the side-chat pane. */
export function inSideChat(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest("[data-side-chat]") !== null;
}

export function useChatSessionOps({
  projectId,
  activeId,
  mainView,
  embedded,
  busy,
  sessionsOptions,
  activeHarnessReady,
  activeLeafRef,
  projectVisitRef,
  composerScopeRef,
  onActiveSessionChangeRef,
  pendingStorageScope,
  composerStashRef,
  prefillScopeRef,
  composerRef,
  recoveryOverrides,
  setRecoveryOverrides,
  emptyRecoveryOverrides,
  dispatch,
  queueSessionMutation,
  pinTranscriptToBottom,
  setDraft,
  setAttachments,
  setAnnotations,
  setDemoHintDismissed,
  setSettingsError,
  startNewTask,
}: {
  projectId: string;
  activeId: string | null;
  mainView: string;
  embedded: boolean;
  busy: boolean;
  sessionsOptions: ReturnType<typeof listChatSessionsQuery>;
  activeHarnessReady: boolean;
  activeLeafRef: MutableRefObject<string | null>;
  projectVisitRef: MutableRefObject<{ projectId: string }>;
  composerScopeRef: MutableRefObject<{ projectId: string; activeId: string | null; mainView: string }>;
  onActiveSessionChangeRef: MutableRefObject<(
    sessionId: string | null,
    options?: { replace?: boolean; projectId?: string; preservePane?: boolean },
  ) => void>;
  pendingStorageScope: string | null;
  composerStashRef: MutableRefObject<Map<string, ComposerStash>>;
  prefillScopeRef: MutableRefObject<string | null>;
  composerRef: RefObject<HTMLTextAreaElement | null>;
  recoveryOverrides: Partial<ModelSelection> & { planMode?: boolean };
  setRecoveryOverrides: Dispatch<SetStateAction<Partial<ModelSelection> & { planMode?: boolean }>>;
  emptyRecoveryOverrides: Partial<ModelSelection> & { planMode?: boolean };
  dispatch: Dispatch<Action>;
  queueSessionMutation: <T>(mutation: () => Promise<T>) => Promise<T>;
  pinTranscriptToBottom: () => void;
  setDraft: Dispatch<SetStateAction<string>>;
  setAttachments: Dispatch<SetStateAction<ComposerAttachment[]>>;
  setAnnotations: Dispatch<SetStateAction<ComposerAnnotation[]>>;
  setDemoHintDismissed: Dispatch<SetStateAction<boolean>>;
  setSettingsError: Dispatch<SetStateAction<string | null>>;
  startNewTask: () => void;
}) {
  const setChatSessionArchivedMutation = useMutation({
    mutationFn: (args: Parameters<typeof setChatSessionArchived>) => setChatSessionArchived(...args),
  });
  const renameChatSessionMutation = useMutation({
    mutationFn: (args: Parameters<typeof renameChatSession>) => renameChatSession(...args),
  });
  const deleteChatSessionMutation = useMutation({
    mutationFn: (id: string) => deleteChatSession(id),
  });

  const [unreadSessionIds, setUnreadSessionIds] = useState<ReadonlySet<string>>(new Set());
  const [titleReveals, setTitleReveals] = useState<Map<string, number>>(new Map());
  const seenTitles = useRef(new Map<string, string | null>());
  const stopRequests = useRef(new Set<string>());
  const [stoppingSessionIds, setStoppingSessionIds] = useState<ReadonlySet<string>>(() => new Set());
  const stopping = Boolean(activeId && stoppingSessionIds.has(activeId));
  const [recoveringTurnId, setRecoveringTurnId] = useState<string | null>(null);
  const recoveringTurnRef = useRef(false);
  const [retryingQueuedId, setRetryingQueuedId] = useState<string | null>(null);
  const lastPointerInSide = useRef(false);

  /** Drop every trace of a session — the local row, the open-thread selection,
   * and the cached transcript. Used on delete (ours or another dashboard's). */
  function forgetSession(sessionId: string) {
    removeCachedSession(sessionId);
    if (pendingStorageScope) {
      void pendingJournal
        .read(pendingStorageScope, sessionId)
        .then((row) => row && pendingJournal.remove(pendingStorageScope, sessionId, row.id))
        .catch(() => undefined);
    }
    composerStashRef.current.delete(sessionId);
    if (prefillScopeRef.current === sessionId) prefillScopeRef.current = null;
    if (
      composerScopeRef.current.projectId === projectId &&
      composerScopeRef.current.activeId === sessionId &&
      composerScopeRef.current.mainView === "chat"
    ) {
      setDraft("");
      setAttachments([]);
      setAnnotations([]);
      onActiveSessionChangeRef.current(null, { replace: true });
    }
    setUnreadSessionIds((current) => {
      if (!current.has(sessionId)) return current;
      const next = new Set(current);
      next.delete(sessionId);
      return next;
    });
    seenTitles.current.delete(sessionId);
  }

  const syncSessionList = useCallback(async (force = false): Promise<ChatSession[] | null> => {
    const visit = projectVisitRef.current;
    if (visit.projectId !== projectId || !isCurrentScope(sessionsOptions.queryKey)) return null;
    const before = (queryClient.getQueryData(sessionsOptions.queryKey) ?? []).map((s) => s.id);
    try {
      const response = await queryClient.fetchQuery({ ...sessionsOptions, ...(force ? { staleTime: 0 } : {}) });
      if (projectVisitRef.current !== visit || !isCurrentScope(sessionsOptions.queryKey)) return null;
      const list = response.filter((s) => !deletedSessionIds.has(s.id));
      const ids = new Set(list.map((s) => s.id));
      for (const id of before) if (!ids.has(id)) forgetSession(id);
      seenTitles.current = new Map(list.map((s) => [s.id, s.title]));
      return list;
    } catch {
      return null;
    }
  }, [projectId]);

  const reseedSession = useCallback(
    async (sessionId: string) => {
      if (projectVisitRef.current.projectId !== projectId || !isCurrentScope(sessionsOptions.queryKey)) return;
      await Promise.all([
        queryClient.fetchQuery({ ...getChatMessagesQuery(sessionId), staleTime: 0 }),
        syncSessionList(true),
      ]).catch(() => {});
    },
    [projectId, syncSessionList],
  );

  // Reset everything when the project changes.
  useEffect(() => {
    const readDemoSessions = loadReadDemoSessions();
    setUnreadSessionIds(
      projectId === DEMO_PROJECT_ID
        ? new Set(
          [DEMO_FIGURE_SESSION_ID, DEMO_LITERATURE_SESSION_ID].filter(
            (sessionId) => !readDemoSessions.has(sessionId),
          ),
        )
        : new Set(),
    );
    setDemoHintDismissed(false);
    setTitleReveals(new Map());
    seenTitles.current = new Map();
    void syncSessionList();
    const visit = projectVisitRef.current;
    return () => {
      if (projectVisitRef.current === visit) projectVisitRef.current = { projectId };
    };
  }, [projectId, syncSessionList]);

  useEffect(() => {
    return onChatEvent((ev) => {
      switch (ev.type) {
        case "session": {
          if (ev.session.projectId !== projectId) return;
          if (deletedSessionIds.has(ev.session.id)) return;
          const known = seenTitles.current.has(ev.session.id);
          const changed = seenTitles.current.get(ev.session.id) !== ev.session.title;
          seenTitles.current.set(ev.session.id, ev.session.title);
          if (known && changed && ev.session.titleSource === "generated") {
            setTitleReveals((cur) => {
              const next = new Map(cur);
              next.set(ev.session.id, (cur.get(ev.session.id) ?? 0) + 1);
              return next;
            });
            window.setTimeout(() => {
              setTitleReveals((cur) => {
                if (!cur.has(ev.session.id)) return cur;
                const next = new Map(cur);
                next.delete(ev.session.id);
                return next;
              });
            }, TITLE_REVEAL_CLEAR_MS);
          }
          break;
        }
        case "sessionDeleted":
          forgetSession(ev.sessionId);
          break;
      }
    });
  }, [projectId]);

  useEffect(() => onChatEvent((event) => {
    if (event.type === "reconnected") void syncSessionList(true);
  }), [syncSessionList]);

  function stop() {
    const sessionId = activeId;
    if (!sessionId || stopRequests.current.has(sessionId)) return;
    stopRequests.current.add(sessionId);
    setStoppingSessionIds(new Set(stopRequests.current));
    void interruptChat(sessionId).then(() => reseedSession(sessionId)).catch(() => {
      if (composerScopeRef.current.projectId === projectId && composerScopeRef.current.activeId === sessionId) {
        setSettingsError(m.chat_stop_failed());
      }
    }).finally(() => {
      stopRequests.current.delete(sessionId);
      setStoppingSessionIds(new Set(stopRequests.current));
    });
  }

  const recoverFailedTurn = useCallback(
    async (turnId: string, action: "retry" | "continue") => {
      if (!activeId || recoveringTurnRef.current) return;
      recoveringTurnRef.current = true;
      setSettingsError(null);
      setRecoveringTurnId(turnId);
      try {
        const turnOpts = recoveryTurnOptions({
          model: recoveryOverrides.model,
          serviceTier: recoveryOverrides.serviceTier,
          permissionMode: recoveryOverrides.permissionMode,
          planMode: recoveryOverrides.planMode,
          reasoningLevel: recoveryOverrides.reasoningLevel,
        });
        const sessionId = activeId;
        const response = await recoverChatTurn(sessionId, turnId, action, turnOpts);
        if (response.turn.existing) await reseedSession(sessionId);
        setRecoveryOverrides(emptyRecoveryOverrides);
      } catch {
        setSettingsError(m.chat_recover_failed());
      } finally {
        recoveringTurnRef.current = false;
        setRecoveringTurnId(null);
      }
    },
    [activeId, recoveryOverrides, reseedSession],
  );

  const forkTurn = useCallback(
    (messageId: string, text: string) => {
      if (!activeId || busy || !activeHarnessReady) return;
      const sid = activeId;
      dispatch({ type: "busy", sessionId: sid, busy: true });
      pinTranscriptToBottom();
      void queueSessionMutation(() => forkChatTurn(sid, messageId, text)).catch((err) => {
        dispatch({ type: "busy", sessionId: sid, busy: false });
        const detail = err instanceof Error ? err.message : String(err);
        dispatch({ type: "localError", sessionId: sid, text: m.chat_resend_failed({ error: ltr(detail) }) });
      });
    },
    [activeId, busy, activeHarnessReady, pinTranscriptToBottom, queueSessionMutation],
  );

  const selectBranch = useCallback(
    (leafId: string) => {
      if (!activeId || busy) return;
      const sid = activeId;
      const previous = activeLeafRef.current;
      dispatch({ type: "activeLeaf", sessionId: sid, leafId });
      void queueSessionMutation(() => selectChatBranch(sid, leafId)).catch((err) => {
        dispatch({ type: "activeLeaf", sessionId: sid, leafId: previous });
        const detail = err instanceof Error ? err.message : String(err);
        dispatch({ type: "localError", sessionId: sid, text: m.chat_switch_fork_failed({ error: ltr(detail) }) });
      });
    },
    [activeId, busy, queueSessionMutation],
  );

  function cancelQueued(itemId: string) {
    if (!activeId) return;
    const sid = activeId;
    void cancelQueuedMessage(sid, itemId)
      .then(({ removed }) => {
        if (!removed) return;
        return reseedSession(sid);
      })
      .catch(() => setSettingsError(m.chat_remove_queued_failed()));
  }

  async function retryQueued(itemId: string) {
    if (!activeId || retryingQueuedId) return;
    const sid = activeId;
    setSettingsError(null);
    setRetryingQueuedId(itemId);
    try {
      await retryQueuedMessage(sid, itemId);
      await reseedSession(sid);
    } catch {
      setSettingsError(m.chat_retry_queued_failed());
    } finally {
      setRetryingQueuedId(null);
    }
  }

  async function editQueued(itemId: string, text: string): Promise<boolean> {
    if (!activeId) return false;
    const trimmed = text.trim();
    if (!trimmed) return false;
    const sid = activeId;
    setSettingsError(null);
    try {
      const { updated } = await editQueuedMessage(sid, itemId, trimmed);
      if (updated) await reseedSession(sid);
      return updated;
    } catch {
      setSettingsError(m.queue_update_failed());
      return false;
    }
  }

  useEffect(() => {
    const onDown = (e: PointerEvent) => { lastPointerInSide.current = inSideChat(e.target); };
    document.addEventListener("pointerdown", onDown, true);
    return () => document.removeEventListener("pointerdown", onDown, true);
  }, []);

  useEffect(() => {
    if (!busy || mainView !== "chat") return;
    function onKey(e: KeyboardEvent) {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      const side = e.target === document.body ? lastPointerInSide.current : inSideChat(e.target);
      if (side !== embedded) return;
      e.preventDefault();
      stop();
      composerRef.current?.focus();
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [busy, activeId, mainView, embedded]);

  function updateSidebarSession(session: ChatSession, changes: Partial<ChatSession>) {
    const options = listChatSessionsQuery(session.projectId);
    markLiveUpdate(queryClient, options.queryKey, session.id);
    setScopedQueryData(options.queryKey, (current) =>
      current?.map((row) => (row.id === session.id ? { ...row, ...changes } : row)),
    );
  }

  function setArchived(session: ChatSession, archived: boolean) {
    const prev = session.archived;
    updateSidebarSession(session, { archived });
    void setChatSessionArchivedMutation.mutateAsync([session.id, archived]).catch(() => {
      updateSidebarSession(session, { archived: prev });
    });
  }

  function rename(session: ChatSession, title: string) {
    const prev = session.title;
    updateSidebarSession(session, { title });
    void renameChatSessionMutation.mutateAsync([session.id, title]).catch(() => {
      updateSidebarSession(session, { title: prev });
    });
  }

  async function removeSession(session: ChatSession) {
    const title = session.title?.trim() || m.chat_untitled();
    if (!window.confirm(m.chat_delete_session_confirm({ title: autoDir(title) }))) return;
    const failed = (reason: string) => m.chat_delete_session_failed({ title: autoDir(title), error: ltr(reason) });
    try {
      await deleteChatSessionMutation.mutateAsync(session.id);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      const alertId = showAlert(failed(reason), "error", researchBlocksSessionDelete(err) ? {
        action: {
          label: m.chat_end_research_then_delete(),
          onClick: () => {
            dismissAlert(alertId);
            void deleteSessionEndingResearch(session.id)
              .then(() => forgetSession(session.id))
              .catch((next) => showAlert(failed(next instanceof Error ? next.message : String(next)), "error"));
          },
        },
      } : undefined);
      return;
    }
    forgetSession(session.id);
  }

  useEffect(() => {
    if (embedded) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.repeat ||
        event.key !== "Enter" ||
        (!event.metaKey && !event.ctrlKey) ||
        event.altKey ||
        !event.shiftKey ||
        inSideChat(event.target)
      ) {
        return;
      }
      event.preventDefault();
      startNewTask();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [startNewTask, embedded]);

  return {
    unreadSessionIds,
    setUnreadSessionIds,
    titleReveals,
    stopRequests,
    stopping,
    recoveringTurnId,
    retryingQueuedId,
    syncSessionList,
    reseedSession,
    stop,
    recoverFailedTurn,
    forkTurn,
    selectBranch,
    cancelQueued,
    editQueued,
    retryQueued,
    setArchived,
    rename,
    removeSession,
  };
}
