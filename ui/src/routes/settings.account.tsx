import { createFileRoute } from "@tanstack/react-router";
import { lazy, Suspense } from "react";
import { Spinner } from "../components/ui";

const SettingsStandalonePage = lazy(() =>
  import("../components/settings/SettingsShell").then((module) => ({
    default: module.SettingsStandalonePage,
  })),
);

export const Route = createFileRoute("/settings/account")({
  component: () => (
    <Suspense
      fallback={
        <div role="status" className="flex h-full items-center justify-center">
          <Spinner />
        </div>
      }
    >
      <SettingsStandalonePage initialTab="account" />
    </Suspense>
  ),
});
