import { Clock, TriangleAlert, X } from "lucide-react";
import { type QueuedMessage } from "../../api";
import { queuedRetryLabel } from "../../chatRecovery";
import { m } from "../../paraglide/messages.js";

export function QueuedMessagesBar({
  queued,
  firstBlockedQueueIndex,
  queueClock,
  retryingQueuedId,
  onRetryQueued,
  onCancelQueued,
}: {
  queued: QueuedMessage[];
  firstBlockedQueueIndex: number;
  queueClock: number;
  retryingQueuedId: string | null;
  onRetryQueued: (itemId: string) => void;
  onCancelQueued: (itemId: string) => void;
}) {
  if (queued.length === 0) return null;
  return (
    <div className="composer-queued flex flex-col gap-1 mb-1.5">
      {queued.map((q, index) => (
        <div
          key={q.id}
          className="queued-chip flex flex-wrap items-center gap-x-2 gap-y-1 py-1.5 px-2.5 text-sm text-subtext bg-background border border-border rounded-sm"
          title={q.error ? `${q.text}\n\n${q.error}` : q.text}
        >
          {q.dispatchState === "blocked" ? (
            <TriangleAlert size={13} className="shrink-0 text-accent-amber" />
          ) : (
            <Clock size={13} className="shrink-0 text-muted" />
          )}
          <span className="flex-1 overflow-hidden text-ellipsis whitespace-nowrap text-text">
            {q.text}
          </span>
          {q.dispatchState !== "blocked" && (
            <span className="shrink-0 text-sm text-muted">
              {q.dispatchState === "retrying"
                ? queuedRetryLabel(q.nextRetryAt, queueClock)
                : m.chat_queued()}
            </span>
          )}
          {q.dispatchState === "blocked" ? (
            <>
              <button
                onClick={() => onRetryQueued(q.id)}
                aria-label={m.a11y_retry_queued_message({ text: q.text })}
                disabled={retryingQueuedId !== null}
                className="shrink-0 px-1.5 py-0.5 border border-border rounded-sm text-sm text-text bg-background cursor-pointer disabled:opacity-50 disabled:cursor-default [&:hover:not(:disabled)]:border-text"
              >
                {retryingQueuedId === q.id ? m.retrying() : m.app_retry()}
              </button>
              <button
                onClick={() => onCancelQueued(q.id)}
                aria-label={m.a11y_remove_queued_message({ text: q.text })}
                disabled={retryingQueuedId !== null}
                className="shrink-0 px-1.5 py-0.5 border-0 text-sm text-muted bg-transparent cursor-pointer disabled:opacity-50 disabled:cursor-default [&:hover:not(:disabled)]:text-text"
              >
                {m.chat_panel_remove()}
              </button>
              {index === firstBlockedQueueIndex && index < queued.length - 1 && (
                <span className="basis-full ps-5 text-sm text-muted">
                  {m.chat_panel_later_queued_messages_will_wait_until_this_is()}
                </span>
              )}
            </>
          ) : (
            <button
              title={m.chat_panel_remove_queued_message()}
              aria-label={m.chat_panel_remove_queued_message()}
              onClick={() => onCancelQueued(q.id)}
              className="shrink-0 inline-flex items-center justify-center w-4 h-4 p-0 border-0 rounded-full text-muted cursor-pointer [&:hover]:bg-text [&:hover]:text-background"
            >
              <X size={11} />
            </button>
          )}
        </div>
      ))}
    </div>
  );
}
