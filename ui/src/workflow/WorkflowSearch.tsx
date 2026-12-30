import { Search, X } from "lucide-react";
import { m } from "../paraglide/messages.js";

/** 工作流挑选界面共用的搜索框；匹配逻辑在 model.searchWorkflows，各入口保持同一套行为。 */
export function WorkflowSearchBox({ value, onChange, matched, total, onKeyDown, autoFocus = false, compact = false }: {
  value: string;
  onChange: (keyword: string) => void;
  matched?: number;
  total?: number;
  onKeyDown?: (event: React.KeyboardEvent<HTMLInputElement>) => void;
  autoFocus?: boolean;
  /** 窄下拉菜单里的紧凑尺寸，避免搜索框比菜单项高出一截。 */
  compact?: boolean;
}) {
  if (compact) {
    return <div role="search" className="flex items-center gap-1.5 rounded-lg border border-border bg-background px-2 py-1 shadow-hairline transition-shadow focus-within:border-primary">
      <Search size={14} className="shrink-0 text-muted" />
      <input aria-label={m.wf_srch_aria()} value={value} maxLength={200} autoFocus={autoFocus} placeholder={m.wf_srch_ph()} onChange={(event) => onChange(event.target.value)} onKeyDown={onKeyDown} className="min-w-0 flex-1 border-0 bg-transparent py-0 text-sm text-text outline-none focus:border-0 placeholder:text-muted" />
      {value && <button type="button" aria-label={m.wf_srch_clear()} title={m.wf_srch_clear()} onClick={() => onChange("")} className="inline-flex size-5 shrink-0 items-center justify-center rounded text-muted hover:bg-canvas hover:text-text"><X size={12} /></button>}
      {typeof matched === "number" && typeof total === "number" && <span className="shrink-0 pe-0.5 text-xs text-muted">{matched === total ? m.wf_srch_total({ total }) : m.wf_srch_ratio({ matched, total })}</span>}
    </div>;
  }
  return <div role="search" className="flex items-center gap-2.5 rounded-xl border border-border bg-background p-2 ps-4 shadow-hairline transition-shadow focus-within:border-primary">
    <Search size={20} className="shrink-0 text-muted" />
    <input aria-label={m.wf_srch_aria()} value={value} maxLength={200} autoFocus={autoFocus} placeholder={m.wf_srch_ph()} onChange={(event) => onChange(event.target.value)} onKeyDown={onKeyDown} className="min-w-0 flex-1 border-0 bg-transparent py-2 text-base text-text outline-none focus:border-0 placeholder:text-muted" />
    {value && <button type="button" aria-label={m.wf_srch_clear()} title={m.wf_srch_clear()} onClick={() => onChange("")} className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg text-muted hover:bg-canvas hover:text-text"><X size={15} /></button>}
    {typeof matched === "number" && typeof total === "number" && <span className="shrink-0 pe-2 text-xs text-muted">{matched === total ? m.wf_srch_total({ total }) : m.wf_srch_ratio({ matched, total })}</span>}
  </div>;
}
