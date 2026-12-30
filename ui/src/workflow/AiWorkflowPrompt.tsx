import { useState } from "react";
import { Sparkles } from "lucide-react";
import { m } from "../paraglide/messages.js";
import { Button } from "../components/ui";

export function AiWorkflowPrompt({ disabled = false, onGenerate }: {
  disabled?: boolean;
  onGenerate: (intent: string) => boolean;
}) {
  const [open, setOpen] = useState(false);
  const [intent, setIntent] = useState("");
  const request = intent.trim();

  function generate() {
    if (!request) return;
    if (onGenerate(request)) setOpen(false);
  }

  return <div className="relative" onKeyDown={(event) => { if (event.key === "Escape" && open) { event.stopPropagation(); setOpen(false); } }}>
    <Button variant="ghost" disabled={disabled} aria-expanded={open} aria-haspopup="dialog" onClick={() => setOpen((value) => !value)}><Sparkles size={14} />{m.wf_ai_btn()}</Button>
    {open && <div role="dialog" aria-label={m.wf_ai_btn()} className="absolute start-0 top-full z-50 mt-2 flex w-80 flex-col gap-2 rounded-md border border-border bg-background p-3 shadow-dropdown">
      <strong className="text-sm font-normal">{m.wf_ai_title()}</strong>
      <p className="m-0 text-xs text-subtext">{m.wf_ai_desc()}</p>
      <textarea className="min-h-20 resize-y rounded-md border border-border bg-background p-2.5 text-sm text-text outline-none focus:border-text" value={intent} placeholder={m.wf_ai_placeholder()} onChange={(event) => setIntent(event.target.value)} />
      <div className="flex items-center justify-between gap-2">
        <Button size="small" variant="ghost" onClick={() => setOpen(false)}>{m.wf_ab_close()}</Button>
        <Button size="small" variant="primary" disabled={!request} onClick={generate}>{m.wf_ai_generate()}</Button>
      </div>
    </div>}
  </div>;
}
