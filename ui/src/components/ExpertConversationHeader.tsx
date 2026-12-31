import { ArrowLeft, Users } from "lucide-react";
import { m } from "../paraglide/messages.js";

export function ExpertConversationHeader({ name, task, onReturn }: { name: string; task: string | null; onReturn: () => void }) {
  return <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1 py-2" aria-label={m.expert_nav_aria()}>
    <button type="button" onClick={onReturn} className="flex shrink-0 items-center gap-1 rounded text-sm text-primary hover:underline focus-visible:outline-2 focus-visible:outline-primary"><ArrowLeft size={15} aria-hidden="true" />{m.expert_back_main()}</button>
    <span aria-hidden="true" className="text-muted">/</span>
    <span className="flex min-w-0 items-center gap-1.5 text-sm font-medium"><Users size={15} className="shrink-0 text-subtext" aria-hidden="true" />{name}</span>
    {task && <p className="m-0 w-full truncate text-xs text-subtext" title={task}>{m.expert_current_task({ task })}</p>}
  </div>;
}
