import { isSettingsSection as isAvailableSettingsTab } from "../workspaceState";
import { Cpu, Settings } from "lucide-react";
import { useLayoutEffect, useRef } from "react";
import type { Project } from "../api";
import { m } from "../paraglide/messages.js";
import { AppearanceTab } from "./settings/AppearanceTab";
import { ComputeTab } from "./settings/ComputeTab";
import { EnvVarsSection } from "./settings/EnvVarsTab";
import { InstanceHistory } from "./settings/InstancesSection";
import { GitTab, ProjectDefaultsTab } from "./settings/ProjectAndGitTabs";
import { StorageTab } from "./settings/StorageTab";
import { TelemetryTab, UpdatesTab } from "./settings/UpdatesAndTelemetryTab";
import { SETTINGS_STACK_SECTION_CLASS_NAME } from "./settings/shared";

export { harnessSetupPath } from "../harnessSetupPath";
export { HarnessesTab } from "./settings/HarnessesTab";

export type SettingsTab = import("../workspaceState").SettingsSection;
type Tab = SettingsTab;

// --- embedded view -----------------------------------------------------------

type SettingsNavItem = {
  id: Tab;
  label: () => string;
  icon: React.ReactNode;
  activeTabs: Tab[];
};

const SETTINGS_SECTIONS: Tab[] = ["projects", "storage"];

/** Primary rail entries. Configuration sections share the Settings entry. */
export const SETTINGS_NAV: SettingsNavItem[] = [
  {
    id: "compute",
    label: m.settings_page_compute,
    icon: <Cpu size={15} />,
    activeTabs: ["compute", "instances"],
  },
  {
    id: "settings",
    label: m.settings_page_settings,
    icon: <Settings size={15} />,
    activeTabs: ["settings", ...SETTINGS_SECTIONS],
  },
];

function isSettingsSection(tab: Tab): boolean {
  return SETTINGS_SECTIONS.includes(tab);
}

/** One settings section's content, shown in the middle pane in place of chat. */
export function SettingsView({
  tab,
  project,
  onProjectUpdate,
  onSelectTab,
  remote = false,
  embedded = false,
}: {
  tab: Tab;
  embedded?: boolean;
  project: Project | null;
  onProjectUpdate: (project: Project) => void;
  onSelectTab: (tab: Tab) => void;
  remote?: boolean;
}) {
  const showsSettings = tab === "settings" || isSettingsSection(tab);
  const sectionRef = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const section = sectionRef.current;
    const stack = section?.parentElement;
    if (!section || !stack) return;
    const reveal = () => section.scrollIntoView({ block: "start" });
    // Earlier sections load asynchronously; keep the target visible until the user interacts.
    const observer = new ResizeObserver(reveal);
    observer.observe(stack);
    reveal();
    const stop = () => observer.disconnect();
    const events = ["wheel", "touchstart", "pointerdown", "keydown"];
    for (const event of events) window.addEventListener(event, stop, { passive: true });
    return () => {
      stop();
      for (const event of events) window.removeEventListener(event, stop);
    };
  }, [tab, project?.id]);

  if (!isAvailableSettingsTab(tab)) return <p role="alert" className="p-6 text-subtext">该配置页面暂不开放。</p>;

  return (
    <div className={`settings-view ${embedded ? "min-w-0" : "max-w-readable my-0 mx-auto pt-6 px-8 pb-15"} [&_h1]:mt-0 [&_h1]:mx-0 [&_h1]:mb-1.5 [&_h1]:text-3xl [&_>_.error]:text-accent-red [&_>_.error]:text-base [&_>_.error]:whitespace-pre-wrap [&_>_.error]:mt-0 [&_>_.error]:mx-0 [&_>_.error]:mb-3`}>
      {showsSettings && (
        <>
          {!embedded && <h1>{m.settings_page_settings()}</h1>}
          <div className="settings-stack mt-4.5">
            <section className={SETTINGS_STACK_SECTION_CLASS_NAME}>
              <AppearanceTab />
            </section>
            <section ref={tab === "projects" ? sectionRef : undefined} className={SETTINGS_STACK_SECTION_CLASS_NAME}>
              <ProjectDefaultsTab remote={remote} />
            </section>
            {!remote && (
              <section ref={tab === "storage" ? sectionRef : undefined} className={SETTINGS_STACK_SECTION_CLASS_NAME}>
                <StorageTab />
              </section>
            )}
            <section className={SETTINGS_STACK_SECTION_CLASS_NAME}>
              <TelemetryTab />
            </section>
            {!remote && (
              <section className={SETTINGS_STACK_SECTION_CLASS_NAME}>
                <UpdatesTab />
              </section>
            )}
          </div>
        </>
      )}
      {tab === "compute" && (
        <ComputeTab
          project={project}
          onViewHistory={() => onSelectTab("instances")}
          remote={remote}
        />
      )}
      {tab === "instances" && (
        <InstanceHistory projectId={project?.id} onBack={() => onSelectTab("compute")} />
      )}
      {tab === "environment" && (
        <>
          <h1>{m.settings_page_environment()}</h1>
          <EnvVarsSection />
        </>
      )}
      {tab === "git" && (
        <GitTab
          project={project}
          onProjectUpdate={onProjectUpdate}
          remote={remote}
        />
      )}
    </div>
  );
}
