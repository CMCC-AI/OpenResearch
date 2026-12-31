import { Users } from "lucide-react";
import { m } from "../paraglide/messages.js";

/** Expert team overview; roles and tasks are planned dynamically per study. */
export function ResearchJourneyIntro() {
  return <section aria-label={m.research_intro_aria()} className="rounded-xl border border-border bg-canvas p-3 sm:p-4">
    <h3 className="m-0 flex items-center gap-2 text-sm font-semibold text-text"><Users size={17} className="text-primary" />{m.research_intro_title()}</h3>
    <p className="mt-2 mb-0 text-sm text-subtext">{m.research_intro_desc()}</p>
  </section>;
}
