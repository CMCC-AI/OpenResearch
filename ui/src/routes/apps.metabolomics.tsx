import { lazy, Suspense } from "react";
import { createFileRoute } from "@tanstack/react-router";

const MetabolomicsWorkbench = lazy(() =>
  import("../product/MetabolomicsWorkbench").then((module) => ({
    default: module.MetabolomicsWorkbench,
  })),
);

export const Route = createFileRoute("/apps/metabolomics")({
  validateSearch: (search: Record<string, unknown>): { project?: string; session?: string } => ({
    project: typeof search.project === "string" && search.project.trim() ? search.project.trim() : undefined,
    session: typeof search.session === "string" && search.session.trim() ? search.session.trim() : undefined,
  }),
  component: MetabolomicsAppRoute,
});

function MetabolomicsAppRoute() {
  return (
    <Suspense
      fallback={
        <div role="status" className="flex h-full items-center justify-center text-sm text-subtext">
          正在加载环境暴露代谢组学 AI 工作台…
        </div>
      }
    >
      <MetabolomicsWorkbench />
    </Suspense>
  );
}
