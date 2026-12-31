import { TARGET_LABELS } from "../../computeTargets";
import { setScopedQueryData } from "../../queries/client";
import { useMutation, useQuery } from "@tanstack/react-query";
import {
  getComputeSettingsQuery,
  getLocalMachineQuery,
} from "../../queries/settings";
import { ArrowLeft, ArrowRight, ChevronDown, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  setComputeDefault,
  type ComputeSettings,
  type ComputeTargetId,
  type ComputeTargetSummary,
  type Project,
} from "../../api";
import { m } from "../../paraglide/messages.js";
import { ltr } from "../../i18n";
import { BackendLogo } from "../BackendLogos";
import { OptionPicker } from "../ModelPicker";
import { Badge, IconButton, LoadingRow, Spinner } from "../ui";
import {
  K8sSection,
  ModalSection,
  RaySection,
  SlurmSection,
  SshSection,
} from "./ComputeClusterSections";
import {
  HfSection,
  localMachineSummary,
  OpenResearchSection,
  TinkerSection,
} from "./ComputeCloudSections";
import { ComputeActivity } from "./InstancesSection";
import { LocalUsagePanel } from "./LocalUsagePanel";
import { SETTINGS_NOTE_CLASS_NAME } from "./shared";

const TARGET_CARD_DESCRIPTIONS: Record<ComputeTargetId, () => string> = {
  local: m.compute_description_local,
  ssh: m.compute_description_ssh,
  tinker: m.compute_description_tinker,
  hf: m.compute_description_hf,
  modal: m.compute_description_modal,
  k8s: m.compute_description_k8s,
  slurm: m.compute_description_slurm,
  ray: m.compute_description_ray,
  openresearch: m.compute_description_openresearch,
};

/** Kind strings from the runs table — reuses the instances-table logos. */
const TARGET_KIND: Record<ComputeTargetId, string> = {
  local: "local_job",
  tinker: "tinker_job",
  hf: "hf_job",
  modal: "modal_job",
  k8s: "k8s_job",
  ssh: "ssh_job",
  slurm: "slurm_job",
  ray: "ray_job",
  openresearch: "openresearch_job",
};

/** Backends whose launches take --flavor; mirrors the server's validation. */
const FLAVORED_TARGETS: ComputeTargetId[] = ["hf", "modal", "slurm", "ray", "openresearch"];
/** Of those, the ones where a launch *requires* a flavor. */
const FLAVOR_REQUIRED: ComputeTargetId[] = ["hf", "modal", "openresearch"];

const FLAVOR_SUGGESTIONS: Partial<Record<ComputeTargetId, string[]>> = {
  hf: ["cpu-basic", "t4-small", "a10g-small", "a10g-large", "a100-large", "h100", "h200"],
  modal: ["cpu", "t4", "l4", "a10g", "a100", "a100-80gb", "l40s", "h100", "h100:2"],
  slurm: ["gpu", "h100:1", "h100:2", "a100:4"],
  ray: ["cpu", "cpu:2", "gpu", "gpu:1", "gpu:1,cpu:4", "gpu:1,mem:8GiB"],
  openresearch: ["h100_sxm", "h100_sxm:2", "cpu5c", "cpu5g", "cpu5m"],
};

const QUICK_SETUP_TARGETS: ComputeTargetId[] = ["tinker", "hf", "modal", "ray", "k8s"];

const TARGET_USAGE: Partial<Record<ComputeTargetId, () => string>> = {
  tinker: m.compute_usage_tinker,
  hf: m.compute_usage_hf,
  modal: m.compute_usage_modal,
  openresearch: m.compute_usage_openresearch,
};

const CUSTOM_FLAVOR_ID = "__custom__";

function isCustomFlavor(backend: ComputeTargetId, flavor: string) {
  return Boolean(flavor && !(FLAVOR_SUGGESTIONS[backend] ?? []).includes(flavor));
}

function DefaultDestinationEditor({
  settings,
  projectId,
  onSaved,
}: {
  settings: ComputeSettings;
  projectId?: string;
  onSaved: (settings: ComputeSettings) => void;
}) {
  const setComputeDefaultMutation = useMutation({ mutationFn: setComputeDefault });

  const savedBackend = settings.configuredDefaultBackend ?? settings.defaultBackend ?? "local";
  const savedFlavor = settings.defaultFlavor ?? "";
  const [backend, setBackend] = useState(savedBackend);
  const [flavor, setFlavor] = useState(savedFlavor);
  const [customFlavor, setCustomFlavor] = useState(isCustomFlavor(savedBackend, savedFlavor));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const target = settings.targets.find((candidate) => candidate.id === backend);
  const choices = settings.targets.filter(
    (candidate) => candidate.configured || candidate.id === savedBackend,
  );
  const flavored = FLAVORED_TARGETS.includes(backend);
  const flavorRequired = FLAVOR_REQUIRED.includes(backend);
  const flavorSuggestions = FLAVOR_SUGGESTIONS[backend] ?? [];
  const unchanged =
    backend === savedBackend && (!flavored || flavor.trim() === savedFlavor);
  const destination = TARGET_LABELS[backend]();
  const usage = TARGET_USAGE[backend];
  const helperText =
    saving
      ? m.settings_updating_default_destination()
      : flavorRequired && !flavor.trim()
        ? m.settings_choose_flavor_for_runs({ destination })
        : backend === "ssh"
          ? m.settings_new_runs_use_ssh()
          : m.settings_new_runs_use_destination({ destination });

  useEffect(() => {
    setBackend(savedBackend);
    setFlavor(savedFlavor);
    setCustomFlavor(isCustomFlavor(savedBackend, savedFlavor));
  }, [savedBackend, savedFlavor]);

  async function save(nextBackend: ComputeTargetId, nextFlavor: string) {
    const nextFlavored = FLAVORED_TARGETS.includes(nextBackend);
    if (saving || (FLAVOR_REQUIRED.includes(nextBackend) && !nextFlavor.trim())) return;
    setSaving(true);
    setError(null);
    try {
      onSaved(
        await setComputeDefaultMutation.mutateAsync({
          backend: nextBackend,
          flavor: nextFlavored ? nextFlavor.trim() || null : null,
          projectId,
        }),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBackend(savedBackend);
      setFlavor(savedFlavor);
      setCustomFlavor(isCustomFlavor(savedBackend, savedFlavor));
    } finally {
      setSaving(false);
    }
  }

  function changeBackend(id: string) {
    const next = settings.targets.find((candidate) => candidate.id === id);
    if (!next) return;
    setBackend(next.id);
    const nextFlavor = next.id === savedBackend ? savedFlavor : "";
    setFlavor(nextFlavor);
    setCustomFlavor(isCustomFlavor(next.id, nextFlavor));
    if (!FLAVOR_REQUIRED.includes(next.id)) void save(next.id, nextFlavor);
  }

  function changeFlavor(id: string) {
    if (id === CUSTOM_FLAVOR_ID) {
      setCustomFlavor(true);
      return;
    }
    setCustomFlavor(false);
    setFlavor(id);
    if (!flavorRequired || id) void save(backend, id);
  }

  return (
    <section className="mb-8">
      <h2 className="mt-0 mx-0 mb-2 text-lg">{m.settings_page_default_destination()}</h2>
      <div>
        <form
          className="grid grid-cols-[minmax(12rem,18rem)_minmax(12rem,18rem)] items-start gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (!unchanged) void save(backend, flavor);
          }}
        >
          <OptionPicker
            choices={choices.map((choice) => ({
              id: choice.id,
              label: TARGET_LABELS[choice.id](),
            }))}
            value={backend}
            variant="field"
            dropDown
            disabled={saving}
            renderIcon={(choice) => {
              const target = settings.targets.find((candidate) => candidate.id === choice.id);
              return target ? <BackendLogo kind={TARGET_KIND[target.id]} size={16} /> : null;
            }}
            onSelect={changeBackend}
          />
          {flavored && (
            <div>
              {customFlavor ? (
                <div className="relative">
                  <input
                    className="h-9 w-full rounded-md border border-border bg-background py-0 pe-10 ps-3 font-sans text-sm text-text outline-none focus:border-text"
                    type="text"
                    value={flavor}
                    onChange={(event) => setFlavor(event.target.value)}
                    onBlur={() => {
                      if (flavorRequired && !flavor.trim()) {
                        if (backend === savedBackend) {
                          setFlavor(savedFlavor);
                          setCustomFlavor(isCustomFlavor(savedBackend, savedFlavor));
                        }
                        return;
                      }
                      if (!unchanged) void save(backend, flavor);
                    }}
                    placeholder={m.settings_page_custom_flavor()}
                    autoFocus
                    autoComplete="off"
                    spellCheck={false}
                    disabled={saving}
                  />
                  <button
                    type="button"
                    className="absolute inset-y-0 end-0 inline-flex w-9 items-center justify-center text-muted hover:text-text"
                    aria-label={m.settings_page_choose_a_preset_flavor()}
                    title={m.settings_page_choose_a_preset_flavor()}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => setCustomFlavor(false)}
                  >
                    <ChevronDown size={12} />
                  </button>
                </div>
              ) : (
                <OptionPicker
                  choices={[
                    {
                      id: "",
                      label: flavorRequired ? m.settings_choose_flavor() : m.settings_no_default_flavor(),
                    },
                    ...(flavor && !flavorSuggestions.includes(flavor)
                      ? [{ id: flavor, label: m.settings_custom_value({ value: ltr(flavor) }) }]
                      : []),
                    ...flavorSuggestions.map((suggestion) => ({
                      id: suggestion,
                      label: suggestion,
                    })),
                    { id: CUSTOM_FLAVOR_ID, label: m.settings_page_custom_flavor_1c8a207() },
                  ]}
                  value={flavor}
                  variant="field"
                  dropDown
                  disabled={saving}
                  onSelect={changeFlavor}
                />
              )}
            </div>
          )}
        </form>
        {error && <div className="error mt-2.5">{error}</div>}
        {target && !target.configured && (
          <p className={SETTINGS_NOTE_CLASS_NAME}>
            {m.settings_page_this_saved_destination_is_not_configured_set_it()}
          </p>
        )}
      </div>
      <p className="mt-2 mb-0 text-sm leading-relaxed text-subtext">{helperText}</p>
      {usage && <p className="mt-1 mb-0 text-sm leading-relaxed text-subtext">{usage()}</p>}
    </section>
  );
}

function TargetTile({
  target,
  isDefault,
  summary,
  onOpen,
}: {
  target: ComputeTargetSummary;
  isDefault: boolean;
  summary?: string;
  onOpen?: () => void;
}) {
  const summaryId = `compute-${target.id}-summary`;
  const setupLabel = target.unverified
    ? m.settings_check_setup()
    : target.id === "openresearch"
      ? m.settings_sign_in()
      : target.id === "ray"
        ? m.settings_connect()
        : m.settings_set_up();

  return (
    <div
      className={`group relative flex min-h-41 w-full flex-col items-start rounded-lg border border-border bg-background p-5 text-start font-sans ${onOpen && target.enabled ? "transition-colors duration-120 ease-standard hover:border-text hover:bg-surface" : ""} ${!target.enabled ? "opacity-52" : ""}`}
    >
      {onOpen && (
        <button
          type="button"
          className="absolute inset-0 z-10 rounded-lg focus-visible:outline-2 focus-visible:outline-text focus-visible:outline-offset-2 disabled:cursor-default"
          onClick={onOpen}
          disabled={!target.enabled}
          aria-label={TARGET_LABELS[target.id]()}
          aria-describedby={summaryId}
          aria-haspopup={QUICK_SETUP_TARGETS.includes(target.id) ? "dialog" : undefined}
        />
      )}
      <span className="flex h-16 w-40 flex-none items-center justify-start">
        <BackendLogo kind={TARGET_KIND[target.id]} size={48} />
      </span>
      <span className="mt-5 text-lg font-semibold text-text">{TARGET_LABELS[target.id]()}</span>
      <span className="mt-1 line-clamp-2 min-h-9 text-sm leading-normal text-text">
        {TARGET_CARD_DESCRIPTIONS[target.id]()}
      </span>
      <span id={summaryId} className="mt-2 line-clamp-2 min-h-8 text-xs leading-normal text-subtext">
        {target.fromEnvironmentTab ? (
          <>
            {target.id === "tinker" ? m.settings_key_from() : m.settings_token_from()}{" "}
            <span>{m.settings_environment_tab()}</span>
          </>
        ) : summary ?? target.summary}
      </span>
      <span className="mt-auto flex w-full items-center justify-between gap-3 pt-3 text-sm">
        <span className={isDefault ? "font-medium text-primary" : "text-subtext"}>
          {isDefault
            ? m.settings_page_default_808d7dc()
            : target.configured
              ? !onOpen || QUICK_SETUP_TARGETS.includes(target.id)
                ? m.settings_page_ready_to_use()
                : m.settings_view_settings()
              : setupLabel}
        </span>
        {onOpen && (
          <span className="text-subtext transition-transform duration-120 ease-standard group-hover:translate-x-0.5" aria-hidden="true">
            <ArrowRight size={16} />
          </span>
        )}
      </span>
    </div>
  );
}

function BackendDetailPage({
  target,
  isDefault,
  onBack,
  remote,
}: {
  target: ComputeTargetSummary;
  isDefault: boolean;
  onBack: () => void;
  remote: boolean;
}) {
  return (
    <>
      <button
        type="button"
        className="settings-back mb-6 inline-flex items-center gap-2 text-sm font-medium text-subtext hover:text-text"
        onClick={onBack}
      >
        <ArrowLeft size={16} /> {m.settings_page_back_to_compute()}
      </button>
      <div className="flex items-center justify-between gap-6">
        <div className="flex min-w-0 items-center gap-3">
          <span className="flex h-10 w-10 flex-none items-center justify-center">
            <BackendLogo kind={TARGET_KIND[target.id]} size={36} />
          </span>
          <h1 className="m-0 min-w-0 text-2xl">{TARGET_LABELS[target.id]()}</h1>
        </div>
        {isDefault && (
          <Badge className="flex-none border-primary bg-primary-subtle text-primary">
            {m.settings_page_default_808d7dc()}
          </Badge>
        )}
      </div>
      <div className="mt-6 font-sans text-base text-text [&_.settings-card]:mb-0 [&_.settings-form]:mt-6 [&_.settings-form]:border-t-0 [&_.settings-form]:pt-0 [&>.settings-form:first-child]:mt-0 [&>div:first-child]:border-t-0">
        {target.id === "ssh" && <SshSection />}
        {target.id === "slurm" && <SlurmSection />}
        {target.id === "openresearch" && <OpenResearchSection remote={remote} />}
      </div>
    </>
  );
}

function QuickSetupDialog({ target, remote, onClose }: { target: ComputeTargetSummary; remote: boolean; onClose: () => void }) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [editState, setEditState] = useState({ dirty: false, saving: false });

  useEffect(() => {
    const dialog = dialogRef.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);

  const close = () => {
    if (editState.saving) return;
    if (editState.dirty && !window.confirm(m.settings_k8s_discard_changes())) return;
    onClose();
  };

  return (
    <dialog
      ref={dialogRef}
      className="m-auto w-140 max-w-[calc(100vw_-_40px)] max-h-[calc(100vh_-_40px)] overflow-y-auto rounded-xl border border-border bg-background p-5 text-text shadow-modal backdrop:bg-modal-backdrop-light"
      aria-labelledby="compute-quick-setup-title"
      // Escape on keydown (not just cancel) so a declined discard confirm can't be
      // force-closed by the close watcher; an open OptionPicker swallows it first.
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        close();
      }}
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
    >
      <div className="mb-5 flex items-center justify-between gap-4">
        <div className="flex min-w-0 items-center gap-3">
          <BackendLogo kind={TARGET_KIND[target.id]} size={32} />
          <h2 id="compute-quick-setup-title" className="m-0 text-xl font-medium text-text">
            {TARGET_LABELS[target.id]()}
          </h2>
        </div>
        <IconButton title={m.app_close_panel()} aria-label={m.app_close_panel()} onClick={close} disabled={editState.saving}>
          <X size={14} />
        </IconButton>
      </div>
      {target.id === "tinker" && <TinkerSection target={target} />}
      {target.id === "hf" && <HfSection remote={remote} />}
      {target.id === "modal" && <ModalSection />}
      {target.id === "ray" && <RaySection />}
      {target.id === "k8s" && <K8sSection onEditState={setEditState} />}
    </dialog>
  );
}

export function ComputeTab({
  project,
  onViewHistory,
  remote,
}: {
  project: Project | null;
  onViewHistory: () => void;
  remote: boolean;
}) {
  const settingsOptions = getComputeSettingsQuery(project?.id);
  const settingsQuery = useQuery(settingsOptions);
  const settings = settingsQuery.data ?? null;
  const setSettings = (value: React.SetStateAction<ComputeSettings | null>) => {
    setScopedQueryData(settingsOptions.queryKey, (current) => (typeof value === "function" ? value(current ?? null) : value) ?? undefined);
  };
  const loadError = settings ? null : settingsQuery.error?.message ?? null;
  const [selectedTarget, setSelectedTarget] = useState<ComputeTargetId | null>(null);
  const [error, setError] = useState<string | null>(null);
  const localMachineOptions = getLocalMachineQuery();
  const localMachineQuery = useQuery(localMachineOptions);
  const localMachine = localMachineQuery.data ?? null;
  const localMachineError = localMachineQuery.error?.message ?? null;
  useEffect(() => { setSelectedTarget(null); setError(null); }, [project?.id]);

  const apply = (s: ComputeSettings) => {
    setSettings(s);
    setError(null);
  };

  // Preserve server order except for the selected default, which leads its section.
  const targets = settings ? settings.targets : null;
  const defaultBackend = settings?.configuredDefaultBackend ?? settings?.defaultBackend;
  const orderedTargets = targets
    ? [...targets].sort(
      (a, b) => Number(b.id === defaultBackend) - Number(a.id === defaultBackend),
    )
    : null;
  const configuredTargets = orderedTargets?.filter((target) => target.configured) ?? [];
  const renderTarget = (target: ComputeTargetSummary) => (
    <TargetTile
      key={`${project?.id ?? "none"}:${target.id}`}
      target={target}
      isDefault={defaultBackend === target.id}
      summary={target.id === "local" ? localMachine ? localMachineSummary(localMachine) : localMachineError ?? m.settings_page_detecting_hardware() : undefined}
      onOpen={target.id === "local" ? undefined : () => setSelectedTarget(target.id)}
    />
  );
  const selected = selectedTarget
    ? settings?.targets.find((target) => target.id === selectedTarget && target.configured)
    : null;

  if (selected && !QUICK_SETUP_TARGETS.includes(selected.id)) {
    return (
      <BackendDetailPage
        target={selected}
        isDefault={defaultBackend === selected.id}
        onBack={() => setSelectedTarget(null)}
        remote={remote}
      />
    );
  }

  return (
    <>
      <h1>{m.settings_page_compute()}</h1>
      <p className="settings-sub mt-0 mx-0 mb-4.5 text-base leading-relaxed text-text">
        {m.settings_page_connect_compute_backends_and_choose_where_new_runs()}
      </p>
      <ComputeActivity projectId={project?.id} onViewHistory={onViewHistory} />
      {loadError ? (
        <div className="error">{loadError}</div>
      ) : !settings ? (
        <LoadingRow>
          <Spinner /> {m.settings_page_checking_compute_targets()}
        </LoadingRow>
      ) : (
        <>
          {error && <div className="error">{error}</div>}
          <DefaultDestinationEditor
            settings={settings}
            projectId={project?.id}
            onSaved={apply}
          />
          {configuredTargets.some((target) => target.id === "local") && (
            <LocalUsagePanel hardware={localMachine} />
          )}
          <section className="mb-8">
            <h2 className="mt-0 mx-0 mb-2 text-lg">{m.settings_page_ready_to_use()}</h2>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {configuredTargets.map(renderTarget)}
            </div>
          </section>
          {selected && <QuickSetupDialog target={selected} remote={remote} onClose={() => setSelectedTarget(null)} />}
        </>
      )}
    </>
  );
}
