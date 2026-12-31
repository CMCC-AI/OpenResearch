import { lazy, Suspense } from "react";
import { createFileRoute } from "@tanstack/react-router";

const Ai4NetWorkbench = lazy(() =>
  import("../product/Ai4NetWorkbench").then((m) => ({
    default: m.Ai4NetWorkbench,
  })),
);

export const Route = createFileRoute("/apps/ai4net")({
  validateSearch: (search: Record<string, unknown>) => ({
    project: typeof search.project === "string" ? search.project : undefined,
    session: typeof search.session === "string" ? search.session : undefined,
  }),
  component: function Ai4NetRoute() {
    return (
      <Suspense fallback={null}>
        <Ai4NetWorkbench />
      </Suspense>
    );
  },
});
