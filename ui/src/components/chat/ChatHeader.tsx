import { HelpCircle, MessagesSquare, Trash2, Users } from "lucide-react";
import { type ReactNode } from "react";
import { type ChatSession } from "../../api";
import { m } from "../../paraglide/messages.js";
import { isSidebarSession } from "../../researchSessions";
import { ExpertConversationHeader } from "../ExpertConversationHeader";
import { TitleReveal } from "../NativeSidebarRows";
import { PaperTitle } from "../PaperTitle";
import { Button, IconButton, Spinner } from "../ui";

export function ChatHeader({
  railOpen,
  embedded,
  railReopen,
  headerClass,
  expertContext,
  activeSession,
  activeTitleReveal,
  busy,
  projectName,
  readOnly,
  activeId,
  sessions,
  onActiveSessionChange,
  onOpenDemoWelcome,
  onRemoveSession,
}: {
  railOpen: boolean;
  embedded: boolean;
  railReopen: ReactNode;
  headerClass: string;
  expertContext: { name: string; task: string | null; mainSessionId: string } | null | undefined;
  activeSession: ChatSession | undefined;
  activeTitleReveal: number | undefined;
  busy: boolean;
  projectName: string;
  readOnly: boolean;
  activeId: string | null;
  sessions: ChatSession[];
  onActiveSessionChange: (
    sessionId: string | null,
    options?: { replace?: boolean; projectId?: string; preservePane?: boolean },
  ) => void;
  onOpenDemoWelcome?: () => void;
  onRemoveSession: (session: ChatSession) => void;
}) {
  return (
    <div
      className={
        railOpen || embedded
          ? "contents"
          : "grid shrink-0 grid-cols-[2rem_minmax(0,1fr)_2rem] mac-titlebar:grid-cols-[6rem_minmax(0,1fr)_6rem] items-center"
      }
    >
      {railReopen}
      <div className={headerClass}>
        <div className="flex min-w-0 flex-1 items-center gap-2">
          {expertContext ? (
            <ExpertConversationHeader
              name={expertContext.name}
              task={expertContext.task}
              onReturn={() => onActiveSessionChange(expertContext.mainSessionId, { preservePane: true })}
            />
          ) : (
            activeSession && (
              <>
                {activeSession.title?.trim() ? (
                  <PaperTitle variant="header" className="flex-initial" title={activeSession.title.trim()}>
                    <TitleReveal
                      key={activeTitleReveal ?? "static"}
                      title={activeSession.title.trim()}
                      animate={activeTitleReveal !== undefined}
                    />
                  </PaperTitle>
                ) : busy ? (
                  <Spinner />
                ) : null}
                <span
                  className="min-w-0 truncate rounded-md border border-border bg-surface px-2.5 py-0.5 text-sm font-normal text-subtext"
                  title={projectName}
                >
                  {projectName}
                </span>
              </>
            )
          )}
        </div>
        {readOnly && !embedded && (
          <select
            aria-label="案例对话"
            value={activeId ?? ""}
            onChange={(event) => onActiveSessionChange(event.target.value)}
            className="min-w-0 max-w-60 rounded-md border border-border bg-background px-2 py-1 text-sm text-text"
          >
            {sessions.filter(isSidebarSession).map((session) => (
              <option key={session.id} value={session.id}>
                {session.title || m.chat_untitled()}
              </option>
            ))}
          </select>
        )}
        {!embedded && onOpenDemoWelcome && (
          <IconButton
            data-tip={m.chat_panel_about_this_demo()}
            aria-label={m.chat_panel_about_this_demo()}
            onClick={onOpenDemoWelcome}
          >
            <HelpCircle size={15} />
          </IconButton>
        )}
        {embedded && activeSession && !readOnly && (
          <IconButton
            aria-label={m.side_chat_delete()}
            data-tip={m.side_chat_delete()}
            onClick={() => onRemoveSession(activeSession)}
          >
            <Trash2 size={15} />
          </IconButton>
        )}
      </div>
    </div>
  );
}

export function ChatPaneFallback({
  contentError,
  onRetryContent,
  historyError,
  onRetryHistory,
  loading,
  expertContext,
  isSideChat,
  readOnly,
}: {
  contentError: string | null;
  onRetryContent?: () => void;
  historyError: Error | null;
  onRetryHistory: () => void;
  loading: boolean;
  expertContext: boolean;
  isSideChat: boolean;
  readOnly: boolean;
}) {
  if (contentError) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-5 text-subtext" role="alert">
        <p>{contentError}</p>
        <Button onClick={onRetryContent}>{m.app_retry()}</Button>
      </div>
    );
  }
  if (historyError) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-5 text-subtext" role="alert">
        <p>{historyError.message}</p>
        <Button onClick={onRetryHistory}>{m.app_retry()}</Button>
      </div>
    );
  }
  if (loading) {
    return (
      <div
        className="chat-loading flex-1 min-h-0 overflow-hidden [scrollbar-gutter:stable_both-edges]"
        role="status"
        aria-label={m.chat_panel_loading_conversation()}
        aria-busy="true"
      >
        <div
          aria-hidden="true"
          className="mx-auto flex h-full w-full max-w-readable flex-col gap-6 px-4 pb-8 pt-4 motion-safe:animate-pulse"
        >
          <div className="ms-auto h-14 w-3/5 shrink-0 rounded-lg bg-panel" />
          <div className="flex shrink-0 flex-col gap-3">
            {["w-5/6", "w-full", "w-11/12", "w-2/3", "w-full", "w-3/4", "w-1/2"].map((width, index) => (
              <div key={index} className={`h-3 rounded bg-panel ${width}`} />
            ))}
          </div>
          <div className="ms-auto h-10 w-2/5 shrink-0 rounded-lg bg-panel" />
          <div className="flex shrink-0 flex-col gap-3">
            {["w-full", "w-11/12", "w-3/4", "w-5/6", "w-1/2", "w-full", "w-5/6", "w-11/12", "w-2/3", "w-3/4", "w-1/3"].map(
              (width, index) => (
                <div key={index} className={`h-3 rounded bg-panel ${width}`} />
              ),
            )}
          </div>
          <div className="ms-auto h-16 w-1/2 shrink-0 rounded-lg bg-panel" />
        </div>
      </div>
    );
  }
  if (expertContext) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-8 text-center text-subtext">
        <Users size={22} aria-hidden="true" />
        <p className="m-0">暂无执行记录，专家的处理过程会显示在这里。</p>
      </div>
    );
  }
  if (isSideChat) {
    return (
      <div className="chat-empty flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center text-subtext">
        <MessagesSquare size={22} />
        <p className="m-0 text-balance">{m.side_chat_empty()}</p>
      </div>
    );
  }
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center p-8 text-sm text-subtext">
      {readOnly ? "暂无对话记录。" : "暂无消息，可在下方继续对话。"}
    </div>
  );
}
