import { useParams } from "@tanstack/react-router";
import { lazy, Suspense } from "react";
import type { SettingsModalTab } from "../components/settings/SettingsModalContext";
import { Spinner } from "../components/ui";
import { isSettingsSection } from "../workspaceState";

const SettingsStandalonePage = lazy(() =>
  import("../components/settings/SettingsShell").then((module) => ({
    default: module.SettingsStandalonePage,
  })),
);

function mapRouteTab(tab: string): {
  initialTab: SettingsModalTab;
  initialComputeView: "backends" | "instances";
} {
  if (tab === "instances") {
    return { initialTab: "compute", initialComputeView: "instances" };
  }
  if (tab === "compute") {
    return { initialTab: "compute", initialComputeView: "backends" };
  }
  if (tab === "projects") {
    return { initialTab: "integrations", initialComputeView: "backends" };
  }
  if (tab === "storage") {
    return { initialTab: "storage", initialComputeView: "backends" };
  }
  return { initialTab: "general", initialComputeView: "backends" };
}

/** Legacy `/settings/$tab` route mapped onto the unified two-pane Settings shell. */
export function WorkspaceSettingsPage() {
  const { tab } = useParams({ from: "/settings/$tab" });
  if (!isSettingsSection(tab) || tab === "git") return null;
  const mapped = mapRouteTab(tab);
  return (
    <Suspense
      fallback={
        <div role="status" className="flex h-full items-center justify-center">
          <Spinner />
        </div>
      }
    >
      <SettingsStandalonePage
        initialTab={mapped.initialTab}
        initialComputeView={mapped.initialComputeView}
      />
    </Suspense>
  );
}
