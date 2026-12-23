import { Users } from "lucide-react";

/** Expert team overview; roles and tasks are planned dynamically per study. */
export function ResearchJourneyIntro() {
  return <section aria-label="科研专家团说明" className="rounded-xl border border-border bg-canvas p-3 sm:p-4">
    <h3 className="m-0 flex items-center gap-2 text-sm font-semibold text-text"><Users size={17} className="text-primary" />科研专家团</h3>
    <p className="mt-2 mb-0 text-sm text-subtext">专家团会根据你的研究目标动态规划所需角色、任务分工与交付要求。</p>
  </section>;
}
