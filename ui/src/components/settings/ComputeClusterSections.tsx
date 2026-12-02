import {
  setScopedQueryData,
  workspaceScope,
  isCurrentScope,
  queryClient,
} from "../../queries/client";
import { useMutation, useQuery, useQueries } from "@tanstack/react-query";
import {
  getK8sSettingsQuery,
  getModalSettingsQuery,
  getSshMasterStatusQuery,
  getSshSettingsQuery,
  getSlurmSettingsQuery,
  getRaySettingsQuery,
} from "../../queries/settings";
import { ChevronDown, RefreshCw, Settings } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  saveModalToken,
  saveK8sSettings,
  saveRaySettings,
  saveSlurmSettings,
  rayPreflight,
  timeAgo,
  type K8sSettings,
  type ModalSettings,
  type RayPreflight,
  type RaySettings,
  type SlurmPreflight,
  type SlurmSettings,
  type SshPreflight,
  type SshExecutionPreflight,
  testSshExecution,
} from "../../api";
import { m } from "../../paraglide/messages.js";
import { ltr } from "../../i18n";
import { OptionPicker } from "../ModelPicker";
import { SshConnectTerminal, SshTerminalTranscript } from "../SshConnectTerminal";
import { SshExecutionSettings, SshDefaultHost } from "../SshExecutionSettings";
import { SshConfigDialog } from "../SshConfigDialog";
import {
  Badge,
  Button,
  Input,
  LoadingRow,
  showAlert,
  Spinner,
} from "../ui";
import { COMPUTE_DIAGNOSTIC_CLASS_NAME, FORM_CLASS_NAME } from "./shared";

// --- compute (kubernetes) -------------------------------------------------------

function K8sHealthBadge({ s }: { s: K8sSettings }) {
  const p = s.preflight;
  if (!p.kubectlFound) return <Badge variant="error">{m.settings_page_kubectl_not_found()}</Badge>;
  if (!p.reachable) return <Badge variant="error">{m.settings_page_cluster_unreachable()}</Badge>;
  if (!p.canCreateJobs) return <Badge variant="error">{m.settings_page_no_job_create_permission()}</Badge>;
  return <Badge variant="success">{m.settings_page_connected()}</Badge>;
}

export function K8sSection({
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

export function ModalSection() {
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

export function SshSection() {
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

export function SlurmSection() {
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

export function RaySection() {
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
