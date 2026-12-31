import { createFileRoute } from "@tanstack/react-router";
import { lazy, Suspense } from "react";
import { Spinner } from "../components/ui";

const LibraryPage = lazy(() => import("../product/literature/LibraryPage"));

export const Route = createFileRoute("/literature/library")({
  component: () => (
    <Suspense
      fallback={
        <main className="flex h-full items-center justify-center bg-background">
          <Spinner />
        </main>
      }
    >
      <LibraryPage />
    </Suspense>
  ),
});
