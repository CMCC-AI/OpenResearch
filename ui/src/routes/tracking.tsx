import { createFileRoute } from "@tanstack/react-router";
import { PaperTrackingPage } from "../product/tracking/PaperTrackingPage";

export const Route = createFileRoute("/tracking")({
  validateSearch: (search: Record<string, unknown>) => ({
    seed: typeof search.seed === "string" && search.seed.trim() ? search.seed.trim() : undefined,
  }),
  component: TrackingRoute,
});

function TrackingRoute() {
  const { seed } = Route.useSearch();
  return <PaperTrackingPage initialSeed={seed} />;
}
