import { useState } from "react";
import { Check, Clock, Pencil, TriangleAlert, X } from "lucide-react";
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
  onEditQueued,
}: {
  queued: QueuedMessage[];
  firstBlockedQueueIndex: number;
  queueClock: number;
  retryingQueuedId: string | null;
  onRetryQueued: (itemId: string) => void;
  onCancelQueued: (itemId: string) => void;
  onEditQueued?: (itemId: string, text: string) => Promise<boolean>;
}) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [savingId, setSavingId] = useState<string | null>(null);

  if (queued.length === 0) return null;

  const startEdit = (item: QueuedMessage) => {
    setEditingId(item.id);
    setDraft(item.text);
  };

  const cancelEdit = () => {
    if (savingId) return;
    setEditingId(null);
    setDraft("");
  };

  const saveEdit = async (itemId: string) => {
    if (!onEditQueued || savingId) return;
    const trimmed = draft.trim();
    if (!trimmed) return;
    setSavingId(itemId);
    try {
      const ok = await onEditQueued(itemId, trimmed);
      if (ok) {
        setEditingId(null);
        setDraft("");
      }
    } finally {
      setSavingId(null);
    }
  };

  return (
    <div className="composer-queued flex flex-col gap-1 mb-1.5">
      {queued.map((q, index) => {
        const isEditing = editingId === q.id;
        const isSaving = savingId === q.id;
        return (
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
            {isEditing ? (
              <>
                <input
                  type="text"
                  value={draft}
                  autoFocus
                  disabled={isSaving}
                  aria-label={m.queue_edit_aria()}
                  onChange={(event) => setDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.nativeEvent.isComposing) return;
                    if (event.key === "Enter") {
                      event.preventDefault();
                      void saveEdit(q.id);
                    } else if (event.key === "Escape") {
                      event.preventDefault();
                      cancelEdit();
                    }
                  }}
                  className="min-w-0 flex-1 rounded-sm border border-border bg-surface px-2 py-0.5 text-sm text-text outline-none focus:border-primary"
                />
                <button
                  type="button"
                  title={m.queue_save_title()}
                  aria-label={m.queue_save_aria()}
                  disabled={isSaving || !draft.trim()}
                  onClick={() => void saveEdit(q.id)}
                  className="shrink-0 inline-flex items-center justify-center w-5 h-5 p-0 border-0 rounded-full text-primary cursor-pointer disabled:opacity-50 [&:hover:not(:disabled)]:bg-surface"
                >
                  <Check size={12} />
                </button>
                <button
                  type="button"
                  title={m.queue_cancel_title()}
                  aria-label={m.queue_cancel_aria()}
                  disabled={isSaving}
                  onClick={cancelEdit}
                  className="shrink-0 inline-flex items-center justify-center w-5 h-5 p-0 border-0 rounded-full text-muted cursor-pointer disabled:opacity-50 [&:hover:not(:disabled)]:bg-surface [&:hover:not(:disabled)]:text-text"
                >
                  <X size={12} />
                </button>
              </>
            ) : (
              <>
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
                {onEditQueued && (
                  <button
                    type="button"
                    title={m.queue_edit_aria()}
                    aria-label={m.queue_edit_aria()}
                    disabled={retryingQueuedId !== null || savingId !== null}
                    onClick={() => startEdit(q)}
                    className="shrink-0 inline-flex items-center justify-center w-4 h-4 p-0 border-0 rounded-full text-muted cursor-pointer disabled:opacity-50 [&:hover:not(:disabled)]:text-text"
                  >
                    <Pencil size={11} />
                  </button>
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
              </>
            )}
          </div>
        );
      })}
    </div>
  );
}
