import { useId, useRef } from "react";
import { m } from "../paraglide/messages.js";
import { createPortal } from "react-dom";
import { Users, X } from "lucide-react";
import { ResearchJourneyIntro } from "./ResearchJourneyIntro";
import { useDialogFocus } from "./useDialogFocus";
import { Button, IconButton } from "./ui";

export function ResearchOverviewDialog({ onClose }: { onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useDialogFocus(ref, onClose);
  return createPortal(<div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-3 sm:p-6" onClick={onClose}>
    <div ref={ref} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} className="flex max-h-full w-full max-w-6xl flex-col overflow-hidden rounded-xl border border-border bg-background text-text shadow-elevated" onClick={(event) => event.stopPropagation()}>
      <header className="flex shrink-0 items-center justify-between gap-3 border-b border-border p-4"><h2 id={titleId} className="flex items-center gap-2 font-semibold"><Users size={20} className="text-primary" />{m.research_overview_title()}</h2><IconButton data-initial-focus aria-label={m.research_overview_close()} onClick={onClose}><X size={18} /></IconButton></header>
      <div className="flex min-h-0 flex-col gap-4 overflow-y-auto p-4 sm:p-5">
        <ResearchJourneyIntro />
      </div>
    </div>
  </div>, document.body);
}


export function ResearchStateErrorDialog({ error, onRetry, onClose, loading = false }: { loading?: boolean; error: string; onRetry: () => void; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useDialogFocus(ref, onClose);
  return createPortal(<div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-3" onClick={onClose}><div ref={ref} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} className="w-full max-w-lg rounded-xl border border-border bg-background p-4 text-text shadow-elevated" onClick={(event) => event.stopPropagation()}><div className="flex items-center justify-between"><h2 id={titleId} className="font-semibold">{loading ? m.research_status_loading_title() : m.research_status_failed_title()}</h2><IconButton data-initial-focus aria-label={m.research_status_close()} onClick={onClose}><X size={18} /></IconButton></div><p role={loading ? "status" : "alert"} className={`my-3 break-words text-sm ${loading ? "text-subtext" : "text-accent-red"}`}>{loading ? m.research_status_loading_body() : error}</p><Button disabled={loading} onClick={onRetry}>{m.app_retry()}</Button></div></div>, document.body);
}
