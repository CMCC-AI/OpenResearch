import { harnessSetupPath } from "../harnessSetupPath";
export { harnessSetupPath } from "../harnessSetupPath";
import { isSettingsSection as isAvailableSettingsTab } from "../workspaceState";
import { cn } from "./ui/cn";
import { TARGET_LABELS } from "../computeTargets";
import { HarnessSetupDialog } from "./HarnessSetupDialog";
import {
  setScopedQueryData,
  workspaceScope,
  isCurrentScope,
  queryClient,
} from "../queries/client";
import { useMutation, useQuery, useQueries } from "@tanstack/react-query";

import {
  getHarnessesQuery,
  getHarnessSetupCommandsQuery,
  refreshHarnesses,
  getK8sSettingsQuery,
  getModalSettingsQuery,
  getSshMasterStatusQuery,
  getSshSettingsQuery,
  getSlurmSettingsQuery,
  getRaySettingsQuery,
  getOpenResearchSettingsQuery,
  getLocalMachineQuery,
  getComputeSettingsQuery,
  getTinkerSettingsQuery,
  getHfSettingsQuery,
  getEnvVarsQuery,
} from "../queries/settings";
import { getUiStateQuery } from "../queries/projects";
import {
  ArrowLeft,
  ArrowRight,
  ChevronDown,
  Cpu,
  Info,
  Plus,
  RefreshCw,
  Settings,
  SquareTerminal,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  deleteEnvVar,
  fmtBytes,
  fmtNumber,
  setComputeDefault,
  saveHfToken,
  saveTinkerKey,
  saveModalToken,
  saveK8sSettings,
  saveRaySettings,
  saveSlurmSettings,
  setEnvVar,
  rayPreflight,
  timeAgo,
  type ComputeSettings,
  type ComputeTargetId,
  type ComputeTargetSummary,
  type EnvVar,
  type Project,
  type Harness,
  type HarnessId,
  type HfSettings,
  type TinkerSettings,
  type K8sSettings,
  type LocalMachine,
  type ModalSettings,
  type RayPreflight,
  type RaySettings,
  type SlurmPreflight,
  type SlurmSettings,
  type SshPreflight,
  type SshExecutionPreflight,
  testSshExecution,
  updateUiState,
  harnessModelLabel,
} from "../api";
import { appBasePath } from "../appBasePath";
import { isCloudWorkspace } from "../product/CloudWorkspace";
import { useOptionalAuthSession } from "../product/AuthSession";
import { m } from "../paraglide/messages.js";
import { ltr } from "../i18n";
import { claudeProviderLabel } from "./claudeProvider";
import { BackendLogo } from "./BackendLogos";
import { OptionPicker } from "./ModelPicker";
import { HarnessLogo } from "./HarnessLogo";
import { LocalModelSetup } from "./LocalModelSetup";
import { OpenResearchSetupTerminal, SshConnectTerminal, SshTerminalTranscript } from "./SshConnectTerminal";
import { SshExecutionSettings, SshDefaultHost } from "./SshExecutionSettings";
import { SshConfigDialog } from "./SshConfigDialog";
import {
  Badge,
  Button,
  IconButton,
  Input,
  LoadingRow,
  showAlert,
  Spinner,
  Tooltip,
  type BadgeVariant,
} from "./ui";
import { AppearanceTab } from "./settings/AppearanceTab";
import { ComputeActivity, InstanceHistory } from "./settings/InstancesSection";
import { GitTab, ProjectDefaultsTab } from "./settings/ProjectAndGitTabs";
import { StorageTab } from "./settings/StorageTab";
import { TelemetryTab, UpdatesTab } from "./settings/UpdatesAndTelemetryTab";
import {
  CommandRunTerminal,
  COMPUTE_DETAILS_CLASS_NAME,
  COMPUTE_DIAGNOSTIC_CLASS_NAME,
  FORM_CLASS_NAME,
  KV_CLASS_NAME,
  RunnableNote,
  SETTINGS_CARD_CLASS_NAME,
  SETTINGS_NOTE_CLASS_NAME,
  SETTINGS_STACK_SECTION_CLASS_NAME,
  settingsCommandPath,
  useCommandRun,
} from "./settings/shared";

export type SettingsTab = import("../workspaceState").SettingsSection;
type Tab = SettingsTab;

// --- harnesses ---------------------------------------------------------------

function harnessStatus(h: Harness): { cls: string; variant: BadgeVariant; label: string } {
  if (h.catalogPending) return { cls: "warn", variant: "warning", label: m.onboarding_checking() };
  if (h.authCheckFailed) return { cls: "warn", variant: "warning", label: m.settings_page_unable_to_verify() };
  if (h.agentReady && !h.authenticated && h.authMethod !== "local") return { cls: "warn", variant: "warning", label: m.onboarding_not_signed_in() };
  if (h.agentReady) return { cls: "ok", variant: "success", label: h.authMethod === "thirdParty" || claudeProviderLabel(h) ? m.settings_page_ready_to_use() : h.authMethod === "local" ? m.onboarding_ready() : m.settings_page_signed_in() };
  // Not installed — the same blocker whether or not there's saved auth: the
  // CLI has to be installed before anything can run. Amber "action needed".
  if (!h.installed) return { cls: "warn", variant: "warning", label: m.settings_page_not_installed() };
  if (h.installBroken) return { cls: "warn", variant: "warning", label: m.settings_page_install_broken() };
  if (h.authMethod === "local") return { cls: "warn", variant: "warning", label: m.onboarding_server_unavailable() };
  // A config fault reports `unsupported`, but no update repairs it; the note
  // carries the actual repair, so the badge must not promise an update.
  if (h.needsConfigRepair || h.authState === "unknown") return { cls: "warn", variant: "warning", label: m.settings_page_unable_to_verify() };
  if (h.authState === "unsupported") return { cls: "warn", variant: "warning", label: m.settings_page_update_required() };
  return { cls: "warn", variant: "warning", label: m.settings_page_not_signed_in() };
}

function AuthLabel({ h }: { h: Harness }) {
  if (h.id === "opencode" && h.agentReady && !h.authenticated && !h.authMethod) return <>{m.settings_free_models_no_sign_in()}</>;
  const provider = claudeProviderLabel(h);
  if (provider) return <>{provider}</>;
  if (!h.authMethod) return <>—</>;
  if (h.authMethod === "local") return <>{m.projects_local()}</>;
  if (h.authMethod === "thirdParty") return <>{m.settings_providers()}</>;
  return <>{h.authMethod === "oauth" ? m.settings_oauth_login() : m.onboarding_api_key()}</>;
}


export function HarnessesTab({ remote }: { remote: boolean }) {
  const authSession = useOptionalAuthSession();
  const canConfigureModels = (!appBasePath && !isCloudWorkspace()) || !!authSession?.user?.isAdmin;
  const harnessesOptions = getHarnessesQuery();
  const { data: harnesses = null } = useQuery(harnessesOptions);
  const [active, setActive] = useState<HarnessId | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const setupRun = useCommandRun();
  const [setupHarness, setSetupHarness] = useState<Harness | null>(null);
  const setupCommands = useQuery(getHarnessSetupCommandsQuery());

  const load = (refresh: boolean, retryRejected = false) => {
    setRefreshing(true);
    refreshHarnesses(refresh, retryRejected)
      .catch(() => {})
      .finally(() => setRefreshing(false));
  };

  const orderedHarnesses = [...(harnesses ?? [])].sort(
    (a, b) => Number(b.agentReady) - Number(a.agentReady),
  );
  const h = orderedHarnesses.find((x) => x.id === active) ?? orderedHarnesses[0];
  useEffect(() => {
    // Pin the settled default so a failed refresh cannot switch harnesses.
    if (h && active !== h.id && !orderedHarnesses.some((x) => x.catalogPending)) setActive(h.id);
  }, [h, active, orderedHarnesses]);

  return (
    <>
      <h2>{m.settings_page_harnesses()}</h2>
      {!remote && setupHarness && setupCommands.data && (
        <HarnessSetupDialog
          harness={setupHarness}
          commands={setupCommands.data[setupHarness.id]}
          onClose={() => setSetupHarness(null)}
        />
      )}
      <div className="mt-3 mb-3.5 w-fit max-w-full [&_.option-menu]:w-max">
        <OptionPicker
          variant="field"
          dropDown
          title={m.settings_page_harnesses()}
          choices={orderedHarnesses.map((harness) => ({ id: harness.id, label: harness.name }))}
          value={h?.id ?? null}
          onSelect={(id) => {
            const selected = orderedHarnesses.find((harness) => harness.id === id);
            if (selected) setActive(selected.id);
          }}
          renderIcon={(choice) => {
            const harness = orderedHarnesses.find((harness) => harness.id === choice.id);
            return harness && <HarnessLogo harness={harness.id} />;
          }}
          renderLabel={(choice) => {
            const harness = orderedHarnesses.find((harness) => harness.id === choice.id);
            const status = harness && harnessStatus(harness);
            return (
              <span className="inline-flex items-center gap-2 whitespace-nowrap">
                {choice.label}
                {status && (
                  <>
                    <span aria-hidden="true" className={`size-1.5 shrink-0 rounded-full bg-muted [&.ok]:bg-accent-green [&.err]:bg-accent-red [&.warn]:bg-accent-amber ${status.cls}`} />
                    <span className="sr-only">{status.label}</span>
                  </>
                )}
              </span>
            );
          }}
        />
      </div>
      {!harnesses ? (
        <LoadingRow>
          <Spinner /> {m.settings_page_detecting_harnesses()}
        </LoadingRow>
      ) : !h ? null : (
        <div className={SETTINGS_CARD_CLASS_NAME}>
          <div className="settings-card-head flex items-center gap-2.5 mb-3">
            <Badge variant={harnessStatus(h).variant}>{harnessStatus(h).label}</Badge>
            <div className="spacer flex-1" />
            {!remote && !h.catalogPending && h.installed && !h.installBroken && !h.authenticated && !h.needsConfigRepair && (h.id === "claude-code" ? h.loginEligible : h.authMethod !== "local" && h.authMethod !== "apiKey" && h.authState !== "unsupported") && (
              <Button size="small" onClick={() => setSetupHarness(h)} disabled={!setupCommands.data} aria-haspopup="dialog">
                <SquareTerminal size={14} /> {m.harness_setup_login()}
              </Button>
            )}
            <Button size="small" onClick={() => load(true, true)} disabled={refreshing}>
              <RefreshCw size={12} className={refreshing ? "animate-[spin_0.9s_linear_infinite]" : ""} /> {m.settings_page_refresh()}
            </Button>
          </div>
          <div className={cn(KV_CLASS_NAME, "[&_.v]:text-sm")}>
            <span className="k">{m.settings_page_binary()}</span>
            <span className="v">{h.binPath ?? m.settings_not_found_on_path()}</span>
            <span className="k">{m.settings_page_version()}</span>
            <span className="v">{h.version ?? "—"}</span>
            {(h.authMethod === "apiKey" || h.authMethod === "thirdParty" || h.authMethod === "local" || claudeProviderLabel(h)) && (
              <>
                <span className="k">{m.settings_page_auth()}</span>
                <span className="v"><AuthLabel h={h} /></span>
              </>
            )}
            {h.account && (
              <>
                <span className="k">{h.id === "opencode" ? m.settings_providers() : m.settings_page_account()}</span>
                <span className="v">{h.account}</span>
              </>
            )}
            {h.org && (
              <>
                <span className="k">{m.settings_page_org()}</span>
                <span className="v">{h.org}</span>
              </>
            )}
            <span className="k">{m.settings_page_agent_models()}</span>
            <span className="v">
              {h.catalogPending
                ? m.onboarding_checking()
                : h.models.length > 0
                ? m.settings_models_available({ count: fmtNumber(h.models.length) })
                : h.agentReady ? m.model_picker_default_model() : m.settings_none()}
            </span>
          </div>
          <RunnableNote
            note={h.agentNote}
            className={cn(SETTINGS_NOTE_CLASS_NAME, "text-sm")}
            disabled={remote}
            resolve={(command) => harnessSetupPath(h, setupCommands.data?.[h.id], command) ?? settingsCommandPath(command)}
            onRun={(command, path) => setupRun.start(command, path, h.id)}
          />
          {setupRun.run && (
            // Hidden, not unmounted, while another harness tab is showing: a
            // switch mid-OAuth must not kill the sign-in.
            <div hidden={setupRun.run.owner !== h.id}>
              <CommandRunTerminal run={setupRun.run} onComplete={() => load(true, true)} onClose={setupRun.clear} />
            </div>
          )}
          {h.id === "opencode" && !remote && <AutoReviewerSetting opencode={h} />}
          {h.id === "opencode" && !remote && <DraftModelSetting opencode={h} />}
          {h.id === "opencode" && canConfigureModels && <LocalModelSetup installed={h.installed} />}
        </div>
      )}
    </>
  );
}

function AutoReviewerSetting({ opencode }: { opencode: Harness }) {
  const { data: uiState } = useQuery(getUiStateQuery());
  const save = useMutation({
    mutationFn: (opencodeReviewModel: string) => updateUiState({ opencodeReviewModel }),
    onSuccess: (next) => {
      queryClient.setQueryData(getUiStateQuery().queryKey, next);
    },
  });
  const remoteModels = opencode.models.filter((model) => !model.id.startsWith("orx-local-"));
  const choices = [
    { id: "", label: m.settings_auto_reviewer_same() },
    ...remoteModels.map((model) => ({ id: model.id, label: harnessModelLabel(model) })),
  ];
  return (
    <div className="mt-4 flex flex-wrap items-center justify-between gap-4 border-t border-border pt-4">
      <div className="min-w-0 flex-1">
        <div className="text-sm font-medium text-text">{m.settings_auto_reviewer()}</div>
        <p className="mt-0.5 text-sm text-subtext">{m.settings_auto_reviewer_description()}</p>
      </div>
      <div className="w-64 shrink-0">
        <OptionPicker
          choices={choices}
          value={uiState?.opencodeReviewModel ?? ""}
          title={m.settings_auto_reviewer()}
          variant="field"
          dropDown
          disabled={save.isPending}
          onSelect={(id) => save.mutate(id)}
        />
      </div>
    </div>
  );
}

/** 一句话生成工作流/专家时用的模型；空值沿用对话模型，响应慢的思考模型可以在这里换成更快的。 */
function DraftModelSetting({ opencode }: { opencode: Harness }) {
  const { data: uiState } = useQuery(getUiStateQuery());
  const save = useMutation({
    mutationFn: (draftModel: string) => updateUiState({ draftModel }),
    onSuccess: (next) => {
      queryClient.setQueryData(getUiStateQuery().queryKey, next);
    },
  });
  const remoteModels = opencode.models.filter((model) => !model.id.startsWith("orx-local-"));
  const choices = [
    { id: "", label: m.settings_draft_model_same() },
    ...remoteModels.map((model) => ({ id: model.id, label: harnessModelLabel(model) })),
  ];
  return (
    <div className="mt-4 flex flex-wrap items-center justify-between gap-4 border-t border-border pt-4">
      <div className="min-w-0 flex-1">
        <div className="text-sm font-medium text-text">{m.settings_draft_model()}</div>
        <p className="mt-0.5 text-sm text-subtext">{m.settings_draft_model_description()}</p>
      </div>
      <div className="w-64 shrink-0">
        <OptionPicker
          choices={choices}
          value={uiState?.draftModel ?? ""}
          title={m.settings_draft_model()}
          variant="field"
          dropDown
          disabled={save.isPending}
          onSelect={(id) => save.mutate(id)}
        />
      </div>
    </div>
  );
}

// --- compute (kubernetes) -------------------------------------------------------

function K8sHealthBadge({ s }: { s: K8sSettings }) {
  const p = s.preflight;
  if (!p.kubectlFound) return <Badge variant="error">{m.settings_page_kubectl_not_found()}</Badge>;
  if (!p.reachable) return <Badge variant="error">{m.settings_page_cluster_unreachable()}</Badge>;
  if (!p.canCreateJobs) return <Badge variant="error">{m.settings_page_no_job_create_permission()}</Badge>;
  return <Badge variant="success">{m.settings_page_connected()}</Badge>;
}

function K8sSection({
  onEditState,
}: {
  onEditState?: (state: { dirty: boolean; saving: boolean }) => void;
}) {
  const saveK8sSettingsMutation = useMutation({ mutationFn: saveK8sSettings });

  const settingsOptions = getK8sSettingsQuery();
  const settingsQuery = useQuery(settingsOptions);
  const settings = settingsQuery.data ?? null;
  const setSettings = (value: React.SetStateAction<K8sSettings | null>) => {
    setScopedQueryData(settingsOptions.queryKey, (current) => (typeof value === "function" ? value(current ?? null) : value) ?? undefined);
  };
  const loadError = settings ? null : settingsQuery.error?.message ?? null;
  const [context, setContext] = useState("");
  const [namespace, setNamespace] = useState("");
  const [saving, setSaving] = useState(false);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const apply = (s: K8sSettings) => {
    setSettings(s);
    setContext(s.context ?? "");
    setNamespace(s.namespace);
  };

  const previousSettings = useRef<K8sSettings | null>(null);
  useEffect(() => {
    const previous = previousSettings.current;
    previousSettings.current = settings;
    if (settings && (!previous || (
      context === (previous.context ?? "") && namespace.trim() === previous.namespace
    ))) {
      setContext(settings.context ?? "");
      setNamespace(settings.namespace ?? "");
    }
  }, [settings, context, namespace]);

  const unchanged =
    settings !== null &&
    context === (settings.context ?? "") &&
    namespace.trim() === settings.namespace;
  const dirty = settings !== null && !unchanged;

  useEffect(() => {
    onEditState?.({ dirty, saving });
  }, [dirty, saving, onEditState]);

  async function checkAgain() {
    if (checking || saving || !unchanged) return;
    setChecking(true);
    try {
      await queryClient.fetchQuery({ ...getK8sSettingsQuery(), staleTime: 0 });
    } catch (err) {
      showAlert(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setChecking(false);
    }
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (saving || checking) return;
    setSaving(true);
    setError(null);
    try {
      apply(await saveK8sSettingsMutation.mutateAsync({ context, namespace: namespace.trim() }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      {loadError ? (
        <p className="m-0 text-sm text-accent-red whitespace-pre-wrap break-words">{loadError}</p>
      ) : !settings ? (
        <LoadingRow>
          <Spinner /> {m.settings_page_checking_kubectl()}
        </LoadingRow>
      ) : (
        <>
          <dl className="m-0 flex items-center justify-between gap-4 text-sm">
            <dt className="text-subtext">{m.settings_page_status()}</dt>
            <dd className="m-0">
              {checking || saving ? (
                <Badge>{m.common_checking()}</Badge>
              ) : dirty ? (
                <Badge>{m.file_viewer_unsaved()}</Badge>
              ) : (
                <K8sHealthBadge s={settings} />
              )}
            </dd>
          </dl>
          {unchanged && !checking && !saving && settings.preflight.error && (
            <p className={`${COMPUTE_DIAGNOSTIC_CLASS_NAME} break-words`}>{settings.preflight.error}</p>
          )}
          <form className="mt-5 flex flex-col gap-4" onSubmit={submit}>
            <label className="flex flex-col gap-2 text-sm font-medium text-subtext">
              {m.settings_page_context()}
              <OptionPicker
                choices={[
                  {
                    id: "",
                    label: settings.currentContext ? m.settings_kubectl_default_context({ context: ltr(settings.currentContext) }) : m.settings_kubectl_default(),
                  },
                  ...(context && !settings.contexts.includes(context)
                    ? [{ id: context, label: m.settings_not_in_kubeconfig({ context: ltr(context) }) }]
                    : []),
                  ...settings.contexts.map((item) => ({ id: item, label: item })),
                ]}
                value={context}
                variant="field"
                dropDown
                disabled={saving || checking}
                onSelect={setContext}
              />
            </label>
            <label className="flex flex-col gap-2 text-sm font-medium text-subtext">
              {m.settings_page_namespace()}
              <Input
                type="text"
                value={namespace}
                disabled={saving || checking}
                onChange={(e) => setNamespace(e.target.value)}
                placeholder={m.settings_page_default()}
                autoComplete="off"
                spellCheck={false}
              />
            </label>
            {error && <p className="m-0 text-sm text-accent-red whitespace-pre-wrap break-words">{error}</p>}
            <div className="flex justify-end gap-2">
              <Button type="button" onClick={() => void checkAgain()} disabled={saving || checking || !unchanged}>
                <RefreshCw size={13} /> {checking ? m.common_checking() : m.settings_check_again()}
              </Button>
              <Button variant="primary" type="submit" disabled={saving || checking || unchanged}>
                {saving ? m.common_saving() : m.common_save()}
              </Button>
            </div>
          </form>
        </>
      )}
    </>
  );
}

// --- compute (modal) ------------------------------------------------------------

function ModalSection() {
  const saveModalTokenMutation = useMutation({ mutationFn: (args: Parameters<typeof saveModalToken>) => saveModalToken(...args) });

  const sOptions = getModalSettingsQuery();
  const sQuery = useQuery(sOptions);
  const s = sQuery.data ?? null;
  const setS = (value: React.SetStateAction<ModalSettings | null>) => {
    setScopedQueryData(sOptions.queryKey, (current) => (typeof value === "function" ? value(current ?? null) : value) ?? undefined);
  };
  const [actionError, setError] = useState<string | null>(null);
  const error = actionError ?? sQuery.error?.message ?? null;
  const [tokenId, setTokenId] = useState("");
  const [tokenSecret, setTokenSecret] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const loading = sQuery.isPending || refreshing;
  const [saving, setSaving] = useState(false);

  async function refresh() {
    if (loading || saving) return;
    setRefreshing(true);
    setError(null);
    try {
      await queryClient.fetchQuery({ ...getModalSettingsQuery(), staleTime: 0 });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRefreshing(false);
    }
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!tokenId.trim() || !tokenSecret.trim() || loading || saving || s?.processEnv) return;
    setSaving(true);
    setError(null);
    try {
      setS(await saveModalTokenMutation.mutateAsync([tokenId.trim(), tokenSecret.trim()]));
      setTokenId("");
      setTokenSecret("");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      {!s && loading ? (
        <LoadingRow>
          <Spinner /> {m.settings_page_checking_modal()}
        </LoadingRow>
      ) : s && (
        <dl className="m-0 flex items-center justify-between gap-4 text-sm">
          <dt className="font-medium text-subtext">{m.settings_page_status()}</dt>
          <dd className="m-0">
            <Badge variant={s.tokenConfigured ? "success" : "warning"}>
              {s.tokenConfigured ? m.settings_page_ready_to_use() : m.settings_page_not_configured()}
            </Badge>
          </dd>
        </dl>
      )}
      {s?.processEnv && <p className="mt-2 mb-0 text-sm text-subtext">{m.settings_modal_env_override()}</p>}
      <form className="mt-5 flex flex-col gap-4" onSubmit={submit}>
        <label className="flex flex-col gap-2 text-sm font-medium text-subtext">
          {s?.tokenConfigured ? m.settings_modal_replace_id() : m.settings_modal_token_id()}
          <Input type="password" value={tokenId} onChange={(event) => setTokenId(event.target.value)}
            placeholder={s?.maskedTokenId ?? "ak-…"} autoComplete="new-password" disabled={s?.processEnv} />
        </label>
        <label className="flex flex-col gap-2 text-sm font-medium text-subtext">
          {s?.tokenConfigured ? m.settings_modal_replace_secret() : m.settings_modal_token_secret()}
          <Input type="password" value={tokenSecret} onChange={(event) => setTokenSecret(event.target.value)}
            placeholder={s?.maskedTokenSecret ?? "as-…"} autoComplete="new-password" disabled={s?.processEnv} />
        </label>
        <a className="self-start text-sm text-subtext underline" href="https://modal.com/docs/sdk/py/latest/config" target="_blank" rel="noreferrer">
          {m.settings_modal_setup_help()}
        </a>
        {error && <p className="m-0 text-sm text-accent-red">{error}</p>}
        <div className="flex justify-end gap-2">
          <Button type="button" disabled={loading || saving} onClick={() => void refresh()}>
            <RefreshCw size={13} /> {m.settings_page_refresh()}
          </Button>
          <Button variant="primary" type="submit" disabled={!tokenId.trim() || !tokenSecret.trim() || loading || saving || s?.processEnv}>
            {saving ? m.common_saving() : m.common_save()}
          </Button>
        </div>
      </form>
    </>
  );
}

// --- compute (ssh) ---------------------------------------------------------------

const CONNECTION_BADGE_IDLE_CLASS = "rounded-sm border-border-strong bg-surface text-subtext";
const CONNECTION_BADGE_CONNECTING_CLASS = "rounded-sm border-accent-blue bg-accent-blue-subtle text-accent-blue";
const SSH_MASTER_POLL_MS = 5_000;

function useSshMasterStatuses(hosts: string[]) {
  const scope = workspaceScope();
  const options = hosts.map((host) => getSshMasterStatusQuery(host));
  const queries = useQueries({ queries: options.map((query) => ({ ...query, refetchInterval: SSH_MASTER_POLL_MS })) });
  const statuses = Object.fromEntries(hosts.flatMap((host, index) => queries[index].data ? [[host, queries[index].data.running]] : []));
  const markRunning = (host: string) => {
    if (isCurrentScope(scope)) setScopedQueryData(getSshMasterStatusQuery(host).queryKey, { running: true });
  };
  return [statuses, markRunning] as const;
}

function HostTestCell({ test, connecting, masterRunning, containerFailed = false }: { test: SshPreflight | undefined; connecting: boolean; masterRunning: boolean | null | undefined; containerFailed?: boolean }) {
  if (connecting)
    return (
      <span role="status">
        <Badge className={CONNECTION_BADGE_CONNECTING_CLASS}>{m.settings_connecting()}</Badge>
      </span>
    );
  if (test === undefined) return <Badge className={CONNECTION_BADGE_IDLE_CLASS}>{m.settings_page_not_checked()}</Badge>;
  const missingTools = test.missingTools ?? [];
  const disconnected = test.reachable && test.toolsFound && masterRunning === false;
  const badge = !test.reachable || containerFailed ? (
    <Badge className="rounded-sm" variant="error">{m.settings_page_failed()}</Badge>
  ) : !test.toolsFound ? (
    <Badge className="rounded-sm" variant="error">
      {missingTools.length === 1 ? m.settings_needs_tool({ tool: ltr(missingTools[0]) }) : m.settings_needs_tools()}
    </Badge>
  ) : disconnected ? (
    <Badge className="rounded-sm" variant="warning">{m.settings_disconnected()}</Badge>
  ) : (
    <Badge className="rounded-sm" variant="success">{m.settings_page_ready()}</Badge>
  );
  return (
    <div className="flex items-center gap-4" role="status">
      {badge}
      {!disconnected && (
        <span className="ssh-tested-at whitespace-nowrap text-xs text-subtext">{timeAgo(test.testedAt)}</span>
      )}
    </div>
  );
}

function SshSection() {
  const hostsOptions = getSshSettingsQuery();
  const hostsQuery = useQuery(hostsOptions);
  const hosts = hostsQuery.data?.hosts ?? (hostsQuery.isError ? [] : null);
  const [configOpen, setConfigOpen] = useState(false);
  const [tests, setTests] = useState<Record<string, SshExecutionPreflight>>({});
  const [drafts, setDrafts] = useState<Record<string, string | null>>({});
  const activeAttempt = useRef(0);
  const [probing, setProbing] = useState(false);
  const [expandedHosts, setExpandedHosts] = useState<Record<string, boolean>>({});
  const [connectingHost, setConnectingHost] = useState<string | null>(null);
  const [connectionFailed, setConnectionFailed] = useState(false);
  const [connectionAttempt, setConnectionAttempt] = useState(0);
  const checkedHosts = hosts
    ?.filter((host) => {
      const test = tests[host.host] ?? host.lastTest;
      return test?.reachable && test.toolsFound;
    })
    .map((host) => host.host) ?? [];
  const [masterRunning, markMasterRunning] = useSshMasterStatuses(checkedHosts);

  function connect(host: string) {
    activeAttempt.current += 1;
    setProbing(false);
    setConnectionFailed(false);
    setConnectionAttempt((attempt) => attempt + 1);
    setConnectingHost(host);
    setExpandedHosts((expanded) => ({ ...expanded, [host]: true }));
  }

  function cancelConnect() {
    activeAttempt.current += 1;
    setProbing(false);
    setConnectionFailed(false);
    setConnectingHost(null);
  }

  function toggle(host: string, open: boolean) {
    setExpandedHosts((expanded) => ({ ...expanded, [host]: !open }));
  }

  return (
    <>
      {hostsQuery.error && <p className="text-sm text-accent-red">{hostsQuery.error.message}</p>}
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        {hostsQuery.data && <SshDefaultHost settings={hostsQuery.data} />}
        <Button variant="ghost" className="ms-auto" onClick={() => setConfigOpen(true)}>
          <Settings size={14} /> {m.ssh_configure_hosts()}
        </Button>
      </div>
      {hosts === null ? (
        <LoadingRow>
          <Spinner /> {m.settings_page_reading_ssh_config()}
        </LoadingRow>
      ) : hosts.length === 0 ? (
        <p className="settings-empty mt-1 mx-0 mb-0 text-base text-subtext">{m.settings_page_no_hosts_found_in_ssh_config()}</p>
      ) : (
        <div className="border-y border-border-variant divide-y divide-border-variant">
          {hosts.map((h) => {
            // Session-local result wins; the persisted one covers restarts.
            const reference = drafts[h.host] === undefined ? h.container ?? null : drafts[h.host];
            const executionTest = tests[h.host];
            const containerTest = reference !== null && executionTest?.container?.reference === reference.trim()
              ? executionTest : undefined;
            const hostTest = reference !== null ? containerTest
              : executionTest?.container ? h.lastTest : executionTest ?? h.lastTest;
            const containerError = containerTest?.container?.error;
            const containerFailed = containerTest?.container?.ready === false;
            const connectionError = hostTest?.error || containerError;
            const connecting = connectingHost === h.host;
            const open = expandedHosts[h.host] ?? false;
            const hasTerminal = connecting || Boolean(connectionError);
            const address =
              `${h.user ? `${h.user}@` : ""}${h.hostname ?? h.host}${h.port ? `:${h.port}` : ""}`;
            return (
              <div key={h.host}>
                <div
                  className="flex items-center gap-3 py-3"
                >
                  <div className="flex min-w-0 flex-1 items-center gap-2.5">
                    <div className="min-w-0">
                      <div className="truncate text-base font-medium text-text" title={h.host}>{h.host}</div>
                      <div className="mt-1 truncate text-sm text-subtext" title={address}>{address}</div>
                    </div>
                  </div>
                  <div className="grid flex-none grid-cols-[8.5rem_5rem] items-center gap-x-12">
                    <div className="flex items-center gap-2 text-start">
                      <HostTestCell test={hostTest} connecting={connecting && !connectionFailed} masterRunning={masterRunning[h.host]} containerFailed={containerFailed} />
                      {hasTerminal && (
                        <button
                          type="button"
                          className="flex-none inline-flex items-center p-0.5 rounded-sm [&:hover]:bg-panel"
                          aria-expanded={open}
                          aria-label={open ? m.a11y_collapse_item({ name: ltr(h.host) }) : m.a11y_expand_item({ name: ltr(h.host) })}
                          onClick={(event) => {
                            event.stopPropagation();
                            toggle(h.host, open);
                          }}
                        >
                          <ChevronDown
                            size={18}
                            className={`text-muted transition-transform duration-120 ease-standard${open ? " rotate-180" : ""}`}
                          />
                        </button>
                      )}
                    </div>
                    <Button size="small"
                      type="button"
                      className="justify-self-end"
                      onClick={(event) => {
                        event.stopPropagation();
                        if (connecting && !connectionFailed) cancelConnect();
                        else connect(h.host);
                      }}
                      disabled={!connecting && ((connectingHost !== null && !connectionFailed) || (reference !== null && !reference.trim()))}
                    >
                      {connecting
                        ? connectionFailed
                          ? m.app_retry()
                          : m.settings_page_cancel()
                        : hostTest?.reachable === false || containerFailed
                          ? m.app_retry()
                          : hostTest
                            ? m.settings_reconnect()
                            : m.settings_connect()}
                    </Button>
                  </div>
                </div>
                <SshExecutionSettings host={h} connecting={connecting && !connectionFailed} reference={reference}
                  onChange={(value) => {
                    if (connecting) cancelConnect();
                    setDrafts((drafts) => ({ ...drafts, [h.host]: value }));
                    setTests((tests) => {
                      const next = { ...tests };
                      delete next[h.host];
                      return next;
                    });
                  }} />
                {hasTerminal && (open || connecting) && (
                  <div className={`border-t border-t-border-variant py-3${open ? "" : " hidden"}`}>
                    {!connecting && connectionError && (
                      <SshTerminalTranscript host={h.host} transcript={connectionError} />
                    )}
                    {connecting && !probing && (
                      <SshConnectTerminal
                        key={connectionAttempt}
                        host={h.host}
                        backend="ssh"
                        active={open}
                        onComplete={(complete) => {
                          if (complete.backend !== "ssh") return;
                          markMasterRunning(h.host);
                          const attempt = activeAttempt.current;
                          if (reference === null) {
                            setTests((tests) => ({ ...tests, [h.host]: { ...complete.result, container: null } }));
                            setConnectionFailed(false);
                            setConnectingHost(null);
                            return;
                          }
                          setProbing(true);
                          void testSshExecution(h.host, reference.trim()).then((result) => {
                            if (activeAttempt.current !== attempt) return;
                            setTests((tests) => ({ ...tests, [h.host]: {
                              ...result,
                              container: result.container ?? { reference: reference.trim(), ready: false, error: result.error ?? null },
                            } }));
                          }).catch((error: unknown) => {
                            if (activeAttempt.current !== attempt) return;
                            setTests((tests) => ({ ...tests, [h.host]: {
                              ...complete.result,
                              container: { reference: reference.trim(), ready: false, error: error instanceof Error ? error.message : String(error) },
                            } }));
                          }).finally(() => {
                            if (activeAttempt.current !== attempt) return;
                            setProbing(false);
                            setConnectionFailed(false);
                            setConnectingHost(null);
                          });
                        }}
                        onError={(error) => {
                          setConnectionFailed(true);
                          setTests((tests) => ({
                            ...tests,
                            [h.host]: {
                              container: reference === null ? null : { reference: reference.trim(), ready: false, error },
                              reachable: false,
                              toolsFound: false,
                              missingTools: [],
                              error,
                              testedAt: Date.now(),
                            },
                          }));
                        }}
                      />
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
      {configOpen && (
        <SshConfigDialog
          onClose={() => setConfigOpen(false)}
        />
      )}
    </>
  );
}

// --- compute (slurm) --------------------------------------------------------------

/** First failing check wins, like K8sHealthBadge. */
function SlurmTestBadge({ test, connecting, masterRunning }: { test: SlurmPreflight | null; connecting: boolean; masterRunning: boolean | null | undefined }) {
  if (connecting) return <Badge className={CONNECTION_BADGE_CONNECTING_CLASS}>{m.settings_connecting()}</Badge>;
  if (test === null) return <Badge className={CONNECTION_BADGE_IDLE_CLASS}>{m.settings_page_not_checked()}</Badge>;
  if (!test.reachable) return <Badge className="rounded-sm" variant="error">{m.settings_page_failed()}</Badge>;
  if (!test.slurmFound) return <Badge className="rounded-sm" variant="error">{m.settings_page_no_slurm_cli()}</Badge>;
  if (!test.toolsFound) return <Badge className="rounded-sm" variant="error">{m.settings_page_missing_bash_tar()}</Badge>;
  if (masterRunning === false) return <Badge className="rounded-sm" variant="warning">{m.settings_disconnected()}</Badge>;
  return <Badge className="rounded-sm" variant="success">{m.settings_page_ready()}</Badge>;
}

function SlurmSection() {
  const saveSlurmSettingsMutation = useMutation({ mutationFn: saveSlurmSettings });

  const settingsOptions = getSlurmSettingsQuery();
  const settingsQuery = useQuery(settingsOptions);
  const settings = settingsQuery.data ?? null;
  const setSettings = (value: React.SetStateAction<SlurmSettings | null>) => {
    setScopedQueryData(settingsOptions.queryKey, (current) => (typeof value === "function" ? value(current ?? null) : value) ?? undefined);
  };
  const loadError = settings ? null : settingsQuery.error?.message ?? null;
  const [host, setHost] = useState("");
  const [partition, setPartition] = useState("");
  const [account, setAccount] = useState("");
  const [timeLimit, setTimeLimit] = useState("");
  const [cpusPerTask, setCpusPerTask] = useState("");
  const [mem, setMem] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [test, setTest] = useState<SlurmPreflight | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [connectionFailed, setConnectionFailed] = useState(false);
  const [connectionAttempt, setConnectionAttempt] = useState(0);
  const readyHost = host && test?.reachable && test.slurmFound && test.toolsFound ? [host] : [];
  const [masterRunning, markMasterRunning] = useSshMasterStatuses(readyHost);

  function connect() {
    setConnectionFailed(false);
    setConnectionAttempt((attempt) => attempt + 1);
    setConnecting(true);
  }

  const apply = (s: SlurmSettings) => {
    setSettings(s);
    setHost(s.host ?? "");
    setPartition(s.partition ?? "");
    setAccount(s.account ?? "");
    setTimeLimit(s.timeLimit ?? "");
    setCpusPerTask(s.cpusPerTask === null ? "" : String(s.cpusPerTask));
    setMem(s.mem ?? "");
  };

  const previousSettings = useRef<SlurmSettings | null>(null);
  useEffect(() => {
    const previous = previousSettings.current;
    previousSettings.current = settings;
    if (settings && (!previous || (
      host === (previous.host ?? "")
      && partition.trim() === (previous.partition ?? "")
      && account.trim() === (previous.account ?? "")
      && timeLimit.trim() === (previous.timeLimit ?? "")
      && cpusPerTask.trim() === (previous.cpusPerTask === null ? "" : String(previous.cpusPerTask))
      && mem.trim() === (previous.mem ?? "")
    ))) {
      setHost(settings.host ?? "");
      setPartition(settings.partition ?? "");
      setAccount(settings.account ?? "");
      setTimeLimit(settings.timeLimit ?? "");
      setCpusPerTask(settings.cpusPerTask === null ? "" : String(settings.cpusPerTask));
      setMem(settings.mem ?? "");
    }
  }, [settings, host, partition, account, timeLimit, cpusPerTask, mem]);

  const unchanged =
    settings !== null &&
    host === (settings.host ?? "") &&
    partition.trim() === (settings.partition ?? "") &&
    account.trim() === (settings.account ?? "") &&
    timeLimit.trim() === (settings.timeLimit ?? "") &&
    cpusPerTask.trim() === (settings.cpusPerTask === null ? "" : String(settings.cpusPerTask)) &&
    mem.trim() === (settings.mem ?? "");

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      apply(
        await saveSlurmSettingsMutation.mutateAsync({
          host,
          partition: partition.trim(),
          account: account.trim(),
          timeLimit: timeLimit.trim(),
          // Blank means "clear it"; the API reads 0 as back-to-partition-default.
          cpusPerTask: Number(cpusPerTask.trim()) || 0,
          mem: mem.trim(),
        }),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      {loadError ? (
        <div className="error">{loadError}</div>
      ) : !settings ? (
        <LoadingRow>
          <Spinner /> {m.settings_page_loading_slurm_settings()}
        </LoadingRow>
      ) : (
        <>
          {!connecting && test?.error && <p className={COMPUTE_DIAGNOSTIC_CLASS_NAME}>{test.error}</p>}
          <form className={FORM_CLASS_NAME} onSubmit={submit}>
            <div className="max-w-xl">
              <label>
                {m.settings_page_login_node()}
                <OptionPicker
                  choices={[
                    { id: "", label: m.settings_page_not_set_pass_host_per_launch() },
                    ...(host && !settings.hosts.some((item) => item.host === host)
                      ? [{ id: host, label: `${host} (not in ~/.ssh/config)` }]
                      : []),
                    ...settings.hosts.map((item) => ({ id: item.host, label: item.host })),
                  ]}
                  value={host}
                  variant="field"
                  dropDown
                  disabled={saving || connecting}
                  onSelect={(id) => {
                    setHost(id);
                    setTest(null); // a badge earned by cluster A must not vouch for cluster B
                    setConnecting(false);
                    setConnectionFailed(false);
                  }}
                />
              </label>
            </div>
            <div className="actions">
              <Button
                type="button"
                onClick={() => {
                  if (connecting && !connectionFailed) {
                    setConnectionFailed(false);
                    setConnecting(false);
                  } else {
                    connect();
                  }
                }}
                disabled={!host}
                title={host ? undefined : m.settings_pick_login_node()}
              >
                {connecting
                  ? connectionFailed
                    ? m.app_retry()
                    : m.settings_page_cancel()
                  : test
                    ? m.settings_reconnect()
                    : m.settings_connect()}
              </Button>
              <span role="status">
                <SlurmTestBadge
                  test={test}
                  connecting={connecting && !connectionFailed}
                  masterRunning={masterRunning[host]}
                />
              </span>
            </div>
            <div className="mt-5 border-t border-border pt-5">
              <div className="row2">
                <label>
                  {m.settings_page_partition()}
                  <Input
                    type="text"
                    list="slurm-partitions"
                    value={partition}
                    onChange={(e) => setPartition(e.target.value)}
                    placeholder={m.settings_page_cluster_default()}
                    autoComplete="off"
                    spellCheck={false}
                  />
                  <datalist id="slurm-partitions">
                    {test?.partitions.map((p) => <option key={p} value={p} />)}
                  </datalist>
                </label>
                <label>
                  {m.settings_page_account()}
                  <Input
                    type="text"
                    value={account}
                    onChange={(e) => setAccount(e.target.value)}
                    placeholder={m.settings_page_cluster_default()}
                    autoComplete="off"
                    spellCheck={false}
                  />
                </label>
              </div>
              <label className="mt-3 block max-w-xl">
                {m.settings_page_time_limit()}
                <Input
                  type="text"
                  value={timeLimit}
                  onChange={(e) => setTimeLimit(e.target.value)}
                  placeholder={m.settings_page_cluster_default_e_g_4h_30m()}
                  autoComplete="off"
                  spellCheck={false}
                />
              </label>
              <div className="row2 mt-3">
                <label>
                  {m.settings_slurm_cpus_per_job()}
                  <Input
                    type="number"
                    min={1}
                    value={cpusPerTask}
                    onChange={(e) => setCpusPerTask(e.target.value)}
                    placeholder={m.settings_slurm_cpus_placeholder()}
                    autoComplete="off"
                  />
                </label>
                <label>
                  {m.settings_slurm_memory()}
                  <Input
                    type="text"
                    value={mem}
                    onChange={(e) => setMem(e.target.value)}
                    placeholder={m.settings_slurm_memory_placeholder()}
                    autoComplete="off"
                    spellCheck={false}
                  />
                </label>
              </div>
            </div>
            {error && <div className="error">{error}</div>}
            <div className="actions">
              <Button variant="primary" type="submit" disabled={saving || unchanged || connecting}>
                {saving ? m.common_saving() : m.common_save()}
              </Button>
            </div>
          </form>
          {connecting && (
            <SshConnectTerminal
              key={connectionAttempt}
              host={host}
              backend="slurm"
              onComplete={(complete) => {
                if (complete.backend !== "slurm") return;
                setTest(complete.result);
                markMasterRunning(host);
                setConnectionFailed(false);
                setConnecting(false);
              }}
              onError={(error) => {
                setConnectionFailed(true);
                setTest({
                  reachable: false,
                  slurmFound: false,
                  toolsFound: false,
                  partitions: [],
                  error,
                });
              }}
            />
          )}
        </>
      )}
    </>
  );
}

function RaySection() {
  const saveRaySettingsMutation = useMutation({ mutationFn: saveRaySettings });

  const settingsOptions = getRaySettingsQuery();
  const settingsQuery = useQuery(settingsOptions);
  const settings = settingsQuery.data ?? null;
  const setSettings = (value: React.SetStateAction<RaySettings | null>) => {
    setScopedQueryData(settingsOptions.queryKey, (current) => (typeof value === "function" ? value(current ?? null) : value) ?? undefined);
  };
  const loadError = settings ? null : settingsQuery.error?.message ?? null;
  const [address, setAddress] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [test, setTest] = useState<"testing" | RayPreflight | null>(null);
  const preflight = test !== null && test !== "testing" ? test : null;

  const apply = (s: RaySettings) => {
    setSettings(s);
    setAddress(s.address ?? "");
  };

  const previousSettings = useRef<RaySettings | null>(null);
  useEffect(() => {
    const previous = previousSettings.current;
    previousSettings.current = settings;
    if (settings && (!previous || (address === (previous.address ?? "")))) {
      setAddress(settings.address ?? "");
    }
  }, [settings, address]);

  const unchanged = settings !== null && address === (settings.address ?? "");

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      apply(await saveRaySettingsMutation.mutateAsync({ address }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  async function runPreflight() {
    setTest("testing");
    try {
      setTest(await rayPreflight(address.trim() || undefined));
    } catch (err) {
      setTest({
        reachable: false,
        address: address.trim() || "(unknown)",
        rayVersion: null,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return (
    <>
      {loadError ? (
        <div className="error">{loadError}</div>
      ) : !settings ? (
        <LoadingRow>
          <Spinner /> {m.settings_page_loading_ray_settings()}
        </LoadingRow>
      ) : (
        <>
          {preflight?.error && <p className={COMPUTE_DIAGNOSTIC_CLASS_NAME}>{preflight.error}</p>}
          <form className={FORM_CLASS_NAME} onSubmit={submit}>
            <label>
              {m.settings_page_jobs_dashboard_url()}
              <Input
                type="text"
                value={address}
                onChange={(e) => {
                  setAddress(e.target.value);
                  setTest(null);
                }}
                placeholder="http://127.0.0.1:8265"
                autoComplete="off"
                spellCheck={false}
              />
            </label>
            <p className="m-0 text-sm text-subtext">
              {m.settings_page_effective_url()}: {ltr(settings.resolvedAddress)} · {m.settings_page_source()}: {settings.source}
            </p>
            {error && <div className="error">{error}</div>}
            <div className="actions">
              <Button variant="primary" type="submit" disabled={saving || unchanged}>
                {saving ? m.common_saving() : m.common_save()}
              </Button>
              <Button
                type="button"

                onClick={() => void runPreflight()}
                disabled={test === "testing"}
              >
                {m.settings_page_test_connection()}
              </Button>
              <RayTestBadge test={test} />
            </div>
            {preflight?.reachable && preflight.rayVersion && (
              <p className="m-0 text-sm text-subtext">
                {m.settings_page_ray_version()}: {preflight.rayVersion}
              </p>
            )}
          </form>
        </>
      )}
    </>
  );
}

function RayTestBadge({ test }: { test: "testing" | RayPreflight | null }) {
  if (test === null) return null;
  if (test === "testing") return <Badge>{m.settings_page_testing()}</Badge>;
  if (test.reachable) return <Badge variant="success">{m.settings_page_reachable()}</Badge>;
  return <Badge variant="error">{m.settings_page_failed()}</Badge>;
}

// --- compute (local) --------------------------------------------------------------

function localMachineSummary(hw: LocalMachine) {
  const processor = hw.chip ?? `${hw.os}/${hw.arch}`;
  const memory = hw.memBytes === null ? null : fmtBytes(hw.memBytes);
  const gpu = hw.gpus.length === 0 ? null : m.settings_gpu_count({ count: hw.gpus.length });
  return [processor, hw.cpuCount > 0 ? m.settings_cpu_cores({ count: hw.cpuCount }) : null, memory, gpu]
    .filter(Boolean)
    .join(" · ");
}

// --- compute (openresearch) ---------------------------------------------------------

function OpenResearchSection({ remote }: { remote: boolean }) {
  const settingsQuery = useQuery(getOpenResearchSettingsQuery());
  const s = settingsQuery.data;
  const loadError = settingsQuery.error?.message;
  const busy = settingsQuery.isFetching;
  const [loginAttempt, setLoginAttempt] = useState(0);
  const [terminalLogin, setTerminalLogin] = useState(true);
  const [signingIn, setSigningIn] = useState(false);
  const refresh = () => settingsQuery.refetch();

  return (
    <>
      {loadError && !s ? (
        <div className="error">{loadError}</div>
      ) : (
        <>
          <div className={COMPUTE_DETAILS_CLASS_NAME}>
            <span className="k">{m.settings_page_status()}</span>
            <span className="v">
              {(!s && busy) || signingIn ? (
                <Badge className="gap-1.5" role="status"><Spinner />{signingIn ? m.settings_openresearch_setting_up() : m.common_checking()}</Badge>
              ) : loadError ? (
                <Badge variant="warning">{m.settings_page_unable_to_verify()}</Badge>
              ) : !s ? null : !s.loggedIn ? (
                <Badge variant="warning">{m.settings_page_not_signed_in()}</Badge>
              ) : s.sshKeyStatus === "matched" ? (
                <Badge variant="success">{m.settings_page_ready()}</Badge>
              ) : s.sshKeyStatus === "unknown" ? (
                <Badge variant="warning">{m.settings_page_unable_to_verify()}</Badge>
              ) : (
                <Badge variant="warning">{m.settings_page_not_configured()}</Badge>
              )}
            </span>
            <span className="k">{m.settings_page_orgs()}</span>
            <span className="v">{s?.loggedIn && s.orgs.length > 0 ? s.orgs.join(", ") : "—"}</span>
            <span className="k">{m.settings_page_ssh_key()}</span>
            <span className="v">
              {!s?.loggedIn ? "—" : s.sshKeyStatus === "matched" ? (
                <Badge variant="success">{m.settings_page_on_this_computer()}</Badge>
              ) : s.sshKeyStatus === "no_local_match" ? (
                <Badge variant="warning">{m.settings_page_not_on_this_computer()}</Badge>
              ) : s.sshKeyStatus === "none_registered" ? (
                <Badge variant="error">{m.settings_page_none_registered()}</Badge>
              ) : (
                <Badge>{m.settings_page_unknown()}</Badge>
              )}
            </span>
          </div>
          {remote && s && !s.loggedIn && (
            <p className="mt-4 mb-0 text-sm text-subtext">
              {m.settings_login_help({ command: ltr("orx login") })}
            </p>
          )}
          {!remote && loginAttempt > 0 && (
            <OpenResearchSetupTerminal
              key={loginAttempt}
              login={terminalLogin}
              onComplete={() => {
                setSigningIn(false);
                setLoginAttempt(0);
                void refresh();
              }}
              onError={(error) => {
                setSigningIn(false);
                showAlert(error, "error");
              }}
            />
          )}
          {remote && s?.loggedIn && s.sshKeyStatus === "none_registered" &&
            (s.sshKeyPath ? (
              <p dir="auto" className={SETTINGS_NOTE_CLASS_NAME}>
                {m.settings_page_add_one_with()} <code>orx ssh-key add {s.sshKeyPath}</code>.
              </p>
            ) : (
              <p dir="auto" className={SETTINGS_NOTE_CLASS_NAME}>
                {m.settings_page_no_key_on_this_computer_yet_create_one()}{" "}
                <code>ssh-keygen -t ed25519</code>{m.settings_page_then_add_it_with()}{" "}
                <code>orx ssh-key add</code>.
              </p>
            ))}
          {remote && s?.loggedIn && s.sshKeyStatus === "no_local_match" &&
            (s.sshKeyPath ? (
              <p dir="auto" className={SETTINGS_NOTE_CLASS_NAME}>
                {m.settings_register_computer_help({ register: ltr(`orx ssh-key add ${s.sshKeyPath}`), load: ltr("ssh-add") })}
              </p>
            ) : (
              <p dir="auto" className={SETTINGS_NOTE_CLASS_NAME}>
                {m.settings_page_no_key_on_this_computer_to_register_load()}{" "}
                <code>ssh-add</code>{m.settings_page_or_create_one_with()}{" "}
                <code>ssh-keygen -t ed25519</code>.
              </p>
            ))}
          {!busy && (loadError || s?.error) && <p dir="auto" className="mt-4 mb-0 text-sm text-accent-red whitespace-pre-wrap break-words">{loadError || s?.error}</p>}
        </>
      )}
      <div className="mt-4 flex justify-end gap-2">
        <Button onClick={() => void refresh()} disabled={busy || signingIn}>
          <RefreshCw size={13} /> {busy ? m.common_checking() : m.settings_check_again()}
        </Button>
        {!remote && s && (!s.loggedIn || s.sshKeyStatus !== "matched") && (
          <Button variant="primary" disabled={busy || signingIn} onClick={() => {
            setTerminalLogin(!s.loggedIn);
            setSigningIn(true);
            setLoginAttempt((attempt) => attempt + 1);
          }}>
            {signingIn ? <Spinner /> : <SquareTerminal size={13} />} {s.loggedIn ? m.settings_setup_ssh_key() : m.settings_sign_in()}
          </Button>
        )}
      </div>
    </>
  );
}

// --- compute -----------------------------------------------------------------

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

function ComputeTab({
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

// --- compute (tinker) ----------------------------------------------------------

function TinkerSection({ target }: { target: ComputeTargetSummary }) {
  const saveTinkerKeyMutation = useMutation({ mutationFn: saveTinkerKey });

  const [apiKey, setApiKey] = useState("");
  const [saving, setSaving] = useState(false);
  const [actionError, setError] = useState<string | null>(null);

  const settingsOptions = getTinkerSettingsQuery();
  const settingsQuery = useQuery(settingsOptions);
  const settings = settingsQuery.data ?? null;
  const error = actionError ?? settingsQuery.error?.message ?? null;
  const setSettings = (value: React.SetStateAction<TinkerSettings | null>) => {
    setScopedQueryData(settingsOptions.queryKey, (current) => (typeof value === "function" ? value(current ?? null) : value) ?? undefined);
  };
  const [refreshing, setRefreshing] = useState(false);
  const checking = settingsQuery.isPending || refreshing;

  async function refresh() {
    if (checking || saving) return;
    setRefreshing(true);
    setError(null);
    try {
      await queryClient.fetchQuery({ ...getTinkerSettingsQuery(), staleTime: 0 });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRefreshing(false);
    }
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!apiKey.trim() || saving || checking) return;
    setSaving(true);
    setError(null);
    try {
      setSettings(await saveTinkerKeyMutation.mutateAsync(apiKey.trim()));
      setApiKey("");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      {!settings && checking ? <LoadingRow><Spinner /> {m.common_checking()}</LoadingRow> : settings && <dl className="m-0 flex items-center justify-between gap-4 text-sm">
        <dt className="font-medium text-subtext">{m.settings_page_status()}</dt>
        <dd className="m-0">
          <Badge variant={settings.validationStatus === "valid" ? "success" : settings.validationStatus === "invalid" ? "error" : "warning"}>
            {settings.validationStatus === "valid" ? m.settings_page_ready()
              : settings.validationStatus === "invalid" ? m.settings_tinker_invalid_key()
                : settings.validationStatus === "billingRequired" ? m.settings_tinker_billing_required()
                  : m.settings_page_not_configured()}
          </Badge>
        </dd>
      </dl>}
      {settings?.validationStatus === "billingRequired" && (
        <p className="mt-2 mb-0 text-sm text-subtext">
          <a className="underline" href="https://tinker.thinkingmachines.ai/" target="_blank" rel="noreferrer">{m.settings_tinker_billing_help()}</a>
        </p>
      )}
      {settings?.processEnv && <p className="mt-2 mb-0 text-sm text-subtext">{m.settings_tinker_env_override()}</p>}
      <form className="mt-5 flex flex-col gap-4" onSubmit={submit}>
        <label className="flex flex-col gap-2 text-sm font-medium text-subtext">
          {target.configured || (settings !== null && settings.validationStatus !== "missing") ? m.settings_replace_key() : m.onboarding_api_key()}
          <Input
            type="password"
            value={apiKey}
            placeholder={settings?.maskedKey ?? ""}
            onChange={(e) => setApiKey(e.target.value)}
            autoComplete="new-password"
          />
        </label>
        {error && <p className="m-0 text-sm text-accent-red">{error}</p>}
        <div className="flex justify-end gap-2">
          <Button type="button" disabled={saving || checking} onClick={() => void refresh()}>
            <RefreshCw size={13} /> {checking ? m.common_checking() : m.settings_check_again()}
          </Button>
          <Button variant="primary" type="submit" disabled={!apiKey.trim() || saving || checking}>
            {saving ? m.settings_validating() : m.common_save()}
          </Button>
        </div>
      </form>
    </>
  );
}

// --- environment ---------------------------------------------------------------

function HfStatusBadge({ settings }: { settings: HfSettings }) {
  if (settings.validationStatus === "missing") return <Badge variant="warning">{m.settings_page_not_configured()}</Badge>;
  if (settings.validationStatus === "invalid") return <Badge variant="error">{m.settings_page_invalid_token()}</Badge>;
  if (settings.validationStatus !== "valid") return null;
  if (settings.jobsWrite === true) return <Badge variant="success">{m.settings_page_ready()}</Badge>;
  if (settings.jobsWrite === false)
    return (
      <span className="inline-flex items-center gap-2">
        <Badge variant="warning">{m.settings_page_no_job_write_permission()}</Badge>
        <Tooltip content={m.settings_hf_write_permission_help()} className="text-subtext">
          <Info size={15} />
        </Tooltip>
      </span>
    );
  return null;
}

function HfSection({ remote }: { remote: boolean }) {
  const saveHfTokenMutation = useMutation({ mutationFn: saveHfToken });

  const settingsOptions = getHfSettingsQuery();
  const settingsQuery = useQuery(settingsOptions);
  const settings = settingsQuery.data ?? null;
  const setSettings = (value: React.SetStateAction<HfSettings | null>) => {
    setScopedQueryData(settingsOptions.queryKey, (current) => (typeof value === "function" ? value(current ?? null) : value) ?? undefined);
  };
  const loadError = settings ? null : settingsQuery.error?.message ?? null;
  const [token, setToken] = useState("");
  const [saving, setSaving] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const login = useCommandRun();

  async function refresh() {
    if (saving || refreshing || (!settings && !loadError)) return;
    setRefreshing(true);
    setError(null);
    try {
      await queryClient.fetchQuery({ ...getHfSettingsQuery(), staleTime: 0 });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRefreshing(false);
    }
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!token.trim() || saving || refreshing || (!settings && !loadError)) return;
    setSaving(true);
    setError(null);
    try {
      const next = await saveHfTokenMutation.mutateAsync(token.trim());
      setSettings(next);
      setError(null);
      setToken("");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      {loadError ? (
        <div className="error">{loadError}</div>
      ) : !settings ? (
        <LoadingRow>
          <Spinner /> {m.settings_page_loading_status()}
        </LoadingRow>
      ) : (
        <>
          <dl className="m-0 flex flex-col gap-3 text-sm">
            {settings.username && <div className="flex items-center justify-between gap-4">
              <dt className="font-medium text-subtext">{m.settings_page_account()}</dt>
              <dd className="m-0 text-text">
                {settings.username}
              </dd>
            </div>}
            {(settings.validationStatus === "missing" || settings.validationStatus === "invalid" ||
              (settings.validationStatus === "valid" && settings.jobsWrite !== null)) && (
                <div className="flex items-center justify-between gap-4">
                  <dt className="font-medium text-subtext">{m.settings_page_status()}</dt>
                  <dd className="m-0 text-text"><HfStatusBadge settings={settings} /></dd>
                </div>
              )}
          </dl>
          {settings.validationStatus === "unreachable" && settings.validationError && (
            <p className={COMPUTE_DIAGNOSTIC_CLASS_NAME}>{settings.validationError}</p>
          )}
          {settings.source === "env" && (
            <p className={SETTINGS_NOTE_CLASS_NAME}>
              {m.settings_page_hf_token_is_set_in_the_environment_and()}
            </p>
          )}
          {settings.validationStatus === "valid" && settings.jobsWrite === null && (
            <RunnableNote
              note={m.settings_hf_token_help({ login: "`hf auth login`", url: ltr("huggingface.co/settings/tokens") })}
              className={SETTINGS_NOTE_CLASS_NAME}
              disabled={remote}
              onRun={login.start}
            />
          )}
          <CommandRunTerminal run={login.run} onComplete={() => void settingsQuery.refetch()} onClose={login.clear} />
        </>
      )}
      <form className="mt-5 flex flex-col gap-4" onSubmit={submit}>
        <label className="flex flex-col gap-2 text-sm font-medium text-subtext">
          {settings?.configured ? m.settings_replace_token() : m.settings_new_token()}
          <Input
            type="password"
            value={token}
            onChange={(e) => setToken(e.target.value)}
            placeholder={settings?.maskedToken ?? m.settings_page_hf()}
            autoComplete="off"
          />
        </label>
        {error && <div className="error">{error}</div>}
        <div className="flex justify-end gap-2">
          <Button type="button" disabled={saving || refreshing || (!settings && !loadError)} onClick={() => void refresh()}>
            <RefreshCw size={13} /> {refreshing ? m.common_checking() : m.settings_check_again()}
          </Button>
          <Button variant="primary" type="submit" disabled={!token.trim() || saving || refreshing || (!settings && !loadError)}>
            {saving ? m.settings_validating() : m.common_save()}
          </Button>
        </div>
      </form>
    </>
  );
}

// HF user access tokens are `hf_` + alphanumeric. Compute runs resolve the
// token strictly by the name HF_TOKEN, so an hf_… value saved under any other
// key is invisible to them — worth a (non-blocking) warning.
const HF_TOKEN_RE = /^hf_[A-Za-z0-9]{10,}$/;

/** The wrong-key warning shown when an hf_… value is headed somewhere else. */
function HfHintRow() {
  return (
    <tr>
      {/* colSpan tracks the EnvRow/AddVarRow column count */}
      <td colSpan={3}>
        <p dir="auto" className={SETTINGS_NOTE_CLASS_NAME}>
          {m.settings_page_this_value_looks_like_a_hugging_face_token()}{" "}
          <code>HF_TOKEN</code>{m.settings_page_save_it_under_that_key_if_it_apos()}
        </p>
      </td>
    </tr>
  );
}

// Keys runs typically need (HF_TOKEN is also read by orx itself), always
// shown as rows alongside custom variables.
const RECOMMENDED_ENV_KEYS = ["TINKER_API_KEY", "HF_TOKEN", "WANDB_API_KEY"];

function showEnvError(name: string, err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  showAlert(message.includes(name) ? message : `${name}: ${message}`, "error");
}

/** One variable row. Set: masked value + delete. Unset: inline value input. */
function EnvRow({
  name,
  entry,
  onVars,
}: {
  name: string;
  entry: EnvVar | undefined;
  onVars: (vars: EnvVar[]) => void;
}) {
  const setEnvVarMutation = useMutation({ mutationFn: (args: Parameters<typeof setEnvVar>) => setEnvVar(...args) });
  const deleteEnvVarMutation = useMutation({ mutationFn: deleteEnvVar });

  const [value, setValue] = useState("");
  const [saving, setSaving] = useState(false);

  async function save() {
    if (!value.trim() || saving) return;
    setSaving(true);
    try {
      onVars(await setEnvVarMutation.mutateAsync([name, value.trim()]));
      setValue("");
    } catch (err) {
      showEnvError(name, err);
    } finally {
      setSaving(false);
    }
  }

  async function remove() {
    if (saving) return;
    setSaving(true);
    try {
      onVars(await deleteEnvVarMutation.mutateAsync(name));
    } catch (err) {
      showEnvError(name, err);
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <tr>
        <td className="font-mono text-sm">{name}</td>
        <td className="text-base text-subtext">
          {entry ? (
            <>
              {entry.maskedValue}
              {entry.inProcessEnv && <Badge>{m.settings_page_overridden_by_env()}</Badge>}
            </>
          ) : (
            <Input
              variant="inline"
              className="text-base"
              type="password"
              value={value}
              onChange={(e) => setValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void save();
                }
                if (e.key === "Escape" && !saving) setValue("");
              }}
              placeholder={m.settings_page_value()}
              aria-label={m.a11y_value_for({ name: ltr(name) })}
              autoComplete="new-password"
              disabled={saving}
            />
          )}
        </td>
        <td>
          {entry ? (
            <IconButton
              className="[&:hover:not(:disabled)]:text-accent-red"
              title={m.a11y_delete_item({ name: ltr(name) })}
              aria-label={m.a11y_delete_item({ name: ltr(name) })}
              onClick={() => void remove()}
              disabled={saving}
            >
              <Trash2 size={13} />
            </IconButton>
          ) : (
            value.trim() && (
              <Button size="small" onClick={() => void save()} disabled={saving}>
                {saving ? m.common_saving() : m.common_save()}
              </Button>
            )
          )}
        </td>
      </tr>
      {!entry && name !== "HF_TOKEN" && HF_TOKEN_RE.test(value.trim()) && <HfHintRow />}
    </>
  );
}

/** The in-table row for a new custom variable (opened by “Add variable”). */
function AddVarRow({
  onVars,
  onDone,
}: {
  onVars: (vars: EnvVar[]) => void;
  onDone: () => void;
}) {
  const setEnvVarMutation = useMutation({ mutationFn: (args: Parameters<typeof setEnvVar>) => setEnvVar(...args) });

  const [key, setKey] = useState("");
  const [value, setValue] = useState("");
  const [saving, setSaving] = useState(false);

  async function save() {
    if (!key.trim() || !value.trim() || saving) return;
    setSaving(true);
    try {
      onVars(await setEnvVarMutation.mutateAsync([key.trim(), value.trim()]));
      onDone();
    } catch (err) {
      showEnvError(key.trim(), err);
    } finally {
      setSaving(false);
    }
  }

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter") {
      e.preventDefault();
      void save();
    }
    if (e.key === "Escape" && !saving) onDone();
  };

  return (
    <>
      <tr>
        <td>
          <Input
            autoFocus
            variant="inline"
            className="font-mono text-sm"
            type="text"
            value={key}
            onChange={(e) => setKey(e.target.value)}
            onKeyDown={onKeyDown}
            placeholder="MY_API_KEY"
            aria-label={m.settings_page_new_variable_key()}
            autoComplete="off"
            spellCheck={false}
            disabled={saving}
          />
        </td>
        <td>
          <Input
            variant="inline"
            className="text-base"
            type="password"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={onKeyDown}
            placeholder={m.settings_page_value()}
            aria-label={m.settings_page_new_variable_value()}
            autoComplete="new-password"
            disabled={saving}
          />
        </td>
        <td>
          <Button size="small"
            onClick={() => void save()}
            disabled={saving || !key.trim() || !value.trim()}
          >
            {saving ? m.common_saving() : m.common_save()}
          </Button>
          <IconButton
            title={m.settings_page_cancel()}
            aria-label={m.settings_page_cancel_new_variable()}
            onClick={onDone}
            disabled={saving}
          >
            <X size={13} />
          </IconButton>
        </td>
      </tr>
      {key.trim() !== "HF_TOKEN" && HF_TOKEN_RE.test(value.trim()) && <HfHintRow />}
    </>
  );
}

function EnvVarsSection() {
  const varsOptions = getEnvVarsQuery();
  const varsQuery = useQuery(varsOptions);
  const vars = varsQuery.data ?? null;
  const setVars = (value: React.SetStateAction<EnvVar[] | null>) => {
    setScopedQueryData(varsOptions.queryKey, (current) => (typeof value === "function" ? value(current ?? null) : value) ?? undefined);
  };
  const loadError = vars ? null : varsQuery.error?.message ?? null;
  const [adding, setAdding] = useState(false);

  // Recommended keys first (fixed order), then custom variables in file order.
  const customKeys =
    vars === null ? [] : vars.map((v) => v.key).filter((k) => !RECOMMENDED_ENV_KEYS.includes(k));
  const names = [...RECOMMENDED_ENV_KEYS, ...customKeys];

  return (
    <>
      <div className="mb-4.5 flex items-center justify-between gap-4">
        <p className="m-0 text-base leading-relaxed text-text">
          {m.settings_page_variables_available_to_runs_and_the_research_agent()}
        </p>
        <Button size="small" className="shrink-0"
          onClick={() => setAdding(true)}
          disabled={adding || vars === null}
        >
          <Plus size={12} /> {m.settings_page_add_variable()}
        </Button>
      </div>
      <div className={SETTINGS_CARD_CLASS_NAME}>
        {loadError ? (
          <div className="error">{loadError}</div>
        ) : vars === null ? (
          <LoadingRow>
            <Spinner /> {m.settings_page_loading()}
          </LoadingRow>
        ) : (
          <table className="env-table w-full table-fixed border-collapse text-base [&_td:first-child]:w-[32%] [&_td:first-child]:wrap-anywhere [&_.badge]:ms-2 [&_td]:h-12 [&_td]:pt-0 [&_td]:pe-2.5 [&_td]:pb-0 [&_td]:ps-0 [&_td]:align-middle [&_td]:border-b [&_td]:border-b-border-variant [&_tr:last-child_td]:border-b-0 [&_td:last-child]:w-29 [&_td:last-child]:whitespace-nowrap [&_td:last-child]:text-end [&_td[colspan]]:whitespace-normal [&_td[colspan]]:text-start [&_.icon-btn]:ms-2 [&_.icon-btn]:align-middle">
            <tbody>
              {names.map((name) => (
                <EnvRow
                  key={name}
                  name={name}
                  entry={vars.find((v) => v.key === name)}
                  onVars={setVars}
                />
              ))}
              {adding && (
                <AddVarRow onVars={setVars} onDone={() => setAdding(false)} />
              )}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}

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
