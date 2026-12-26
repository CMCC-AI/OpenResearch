import { replaceWorkspace } from "../queries/client";
import { get, json, post, put, writeResponse } from "./client";

export type HfTokenSource = "env" | "openresearchEnv" | "hfCache";
export type HfValidationStatus = "missing" | "valid" | "invalid" | "unreachable";

export interface HfSettings {
  configured: boolean;
  source: HfTokenSource | null;
  maskedToken: string | null;
  validationStatus: HfValidationStatus;
  validationError: string | null;
  username: string | null;
  jobsWrite: boolean | null;
}

export const getHfSettings = (signal?: AbortSignal) => get<HfSettings>("/api/settings/hf", signal);

export const saveHfToken = (token: string) => post<HfSettings>("/api/settings/hf", { token });

export interface TinkerSettings {
  maskedKey: string | null;
  validationStatus: "missing" | "valid" | "invalid" | "billingRequired";
  processEnv: boolean;
}

export const getTinkerSettings = (signal?: AbortSignal) => get<TinkerSettings>("/api/settings/tinker", signal);
export const saveTinkerKey = (key: string) => post<TinkerSettings>("/api/settings/tinker", { key });

// --- updates ------------------------------------------------------------------

/** How orx was installed. `installer`, `app-bundle`, `appimage` and `portable` update themselves. */
export type InstallChannel = "product" | "installer" | "app-bundle" | "appimage" | "portable" | "cargo" | "homebrew" | "nix" | "unknown";

export type UpdateMode = "in-place" | "installer-guided" | "manual";

export interface UpdateStatus {
  current: string;
  /** Latest release this install can actually move to. */
  latest: string | null;
  latestTag: string | null;
  channel: InstallChannel;
  /** Whether this install is one orx can replace in place. */
  selfUpdates: boolean;
  autoUpdate: boolean;
  /** `autoUpdate` is off because of the environment, not the user's setting. */
  envDisabled: boolean;
  updateAvailable: boolean;
  /** The newer version already on disk. Distinct from `latest`: a release can
   *  land between the install and the restart. */
  installedVersion: string | null;
  installedTag: string | null;
  restartRequired: boolean;
  /** Whether `restartApp` is honored; always true today, kept for a channel that cannot. */
  canRestart: boolean;
  /** Per-process id: changes when the server has relaunched. */
  instance: string;
  /** Self-hosted Platform Release Feed fields. */
  releaseChannel?: string | null;
  updateMode?: UpdateMode;
  minSupportedVersion?: string | null;
  forceUpdate?: boolean;
  releaseNotesSummary?: string | null;
  releaseNotesHighlights?: string[];
  changelogUrl?: string | null;
  downloadUrl?: string | null;
  downloadPageUrl?: string | null;
  assetFilename?: string | null;
  assetSize?: number | null;
  assetSha256?: string | null;
  downloadedPath?: string | null;
  downloadedVersion?: string | null;
  signatureVerified?: boolean;
  checkedAt?: number | null;
  lastError?: string | null;
}

export interface OpenInstallerResult {
  opened: boolean;
  exiting: boolean;
  path: string;
}

export interface InstalledCli {
  link: string;
  /** The link's directory — what to add to PATH when `onPath` is false. */
  dir: string;
  target: string;
  onPath: boolean;
  alreadyCurrent: boolean;
}

export const getUpdateStatus = (signal?: AbortSignal) => get<UpdateStatus>("/api/update", signal);

export const checkForUpdates = () => post<UpdateStatus>("/api/update/check");

export const applyUpdate = () => post<UpdateStatus>("/api/update/apply");

export const openUpdateInstaller = () => post<OpenInstallerResult>("/api/update/open-installer");

/** Relaunch the server into the copy the updater installed. The old server
 *  answers and then goes away; poll `getUpdateStatus` for the new one. */
export const restartApp = () =>
  post<{ restarting: boolean; version: string }>("/api/update/restart");

export const setAutoUpdate = (enabled: boolean) =>
  post<UpdateStatus>("/api/update/auto", { enabled });

export const installCli = (force = false) =>
  post<InstalledCli>("/api/update/install-cli", { force });

// --- settings: kubernetes -----------------------------------------------------

export interface K8sPreflight {
  kubectlFound: boolean;
  reachable: boolean;
  canCreateJobs: boolean;
  error?: string;
}

export interface K8sSettings {
  configured: boolean;
  contexts: string[];
  currentContext: string | null;
  context: string | null;
  namespace: string;
  preflight: K8sPreflight;
}

export const getK8sSettings = (signal?: AbortSignal) => get<K8sSettings>("/api/settings/k8s", signal);

export const saveK8sSettings = (body: { context?: string; namespace?: string }) =>
  post<K8sSettings>("/api/settings/k8s", body);

// --- settings: modal ----------------------------------------------------------

export type ModalTokenSource = "env" | "syncedEnv" | "modalToml";

export interface ModalSettings {
  tokenConfigured: boolean;
  tokenSource: ModalTokenSource | null;
  maskedTokenId: string | null;
  maskedTokenSecret: string | null;
  processEnv: boolean;
}

export const getModalSettings = (signal?: AbortSignal) => get<ModalSettings>("/api/settings/modal", signal);
export const saveModalToken = (tokenId: string, tokenSecret: string) =>
  post<ModalSettings>("/api/settings/modal", { tokenId, tokenSecret });

// --- settings: env vars / git / harnesses ------------------------------------

export interface EnvVar {
  key: string;
  maskedValue: string;
  inProcessEnv: boolean;
}

export const getEnvVars = (signal?: AbortSignal) =>
  get<{ vars: EnvVar[] }>("/api/settings/env", signal).then((r) => r.vars);

export const setEnvVar = (key: string, value: string) =>
  post<{ vars: EnvVar[] }>("/api/settings/env", { key, value }).then((r) => r.vars);

export const deleteEnvVar = (key: string) =>
  writeResponse(`/api/settings/env/${encodeURIComponent(key)}`, { method: "DELETE" })
    .then((r) => json<{ vars: EnvVar[] }>(r))
    .then((r) => r.vars);

/** Where `source` says the resolved data dir came from. `env` means the
 * `$ORX_DATA_DIR` override forces it — the UI shows the field read-only. */
export type DataDirSource = "env" | "config" | "xdg" | "default";

export interface DataDirSettings {
  current: string;
  defaultPath: string;
  isDefault: boolean;
  source: DataDirSource;
}

export const getDataDir = (signal?: AbortSignal) => get<DataDirSettings>("/api/settings/data-dir", signal);

export interface DataDirValidation {
  ok: boolean;
  error?: string;
  treeBytes?: number;
  freeBytes?: number;
  sameFilesystem?: boolean;
}

export const validateDataDir = (path: string) =>
  post<DataDirValidation>("/api/settings/data-dir/validate", { path });

/** Set the path without moving (onboarding / already-populated target). */
export const setDataDir = (path: string) =>
  post<DataDirSettings>("/api/settings/data-dir", { path }).then((result) => { replaceWorkspace(); return result; });

/** Kick off a relocate. Resolves once the move has *started* (HTTP 202); watch
 * `onDataDirMove` (events.ts) for `progress` / `done` / `error`. Throws on the
 * 409 in-flight guard with the server's message. */
export const moveDataDir = (path: string) =>
  post<{ started: boolean }>("/api/settings/data-dir/move", { path });

export interface SshHost {
  container?: string | null;
  host: string;
  hostname?: string;
  user?: string;
  port?: string;
  identityFile?: string;
  /** Most recent preflight result, persisted across restarts. */
  lastTest?: SshPreflight;
}

export interface SshSettings { hosts: SshHost[]; defaultHost: string | null }
export const getSshSettings = (signal?: AbortSignal) => get<SshSettings>("/api/settings/ssh", signal);
export const saveSshHost = (body: { host: string; container: string | null }) =>
  post<{ ok: boolean }>("/api/settings/ssh", body);
export const saveSshDefault = (host: string | null) => post<{ ok: boolean }>("/api/settings/ssh/default", { host });
export interface SshExecutionPreflight extends SshPreflight {
  container: { reference: string; ready: boolean; error: string | null } | null;
}
export const testSshExecution = (host: string, container: string | null) =>
  post<SshExecutionPreflight>("/api/settings/ssh/preflight", { host, container });

export interface SshConfigFile {
  path: string;
  content: string;
}

export const getSshConfig = (signal?: AbortSignal) => get<SshConfigFile>("/api/settings/ssh/config", signal);

export const saveSshConfig = (content: string, previousContent: string) =>
  put<{ ok: boolean }>("/api/settings/ssh/config", { content, previousContent });

export const getSshMasterStatus = (host: string, signal?: AbortSignal) =>
  get<{ running: boolean | null }>(`/api/settings/ssh/master?host=${encodeURIComponent(host)}`, signal);

export type RemoteSessionStatus =
  | "connecting"
  | "needsInstall"
  | "needsUpdate"
  | "applying"
  | "connected"
  | "reconnecting"
  | "disconnected";

export interface RemoteInstallPaths {
  binary: string;
  database: string;
  cache: string;
}

export interface RemoteSessionInfo {
  id: string;
  host: string;
  user: string | null;
  status: RemoteSessionStatus;
  version: string | null;
  dashboardProtocol: number | null;
  gatewayUrl: string;
  error: string | null;
  /** Server-derived repair command for a permission rejection, shown inline so
   * the user can copy it or run it in the terminal. */
  repairCommand: string | null;
  installPaths: RemoteInstallPaths | null;
  uiPreferences: { theme: string | null; locale: string | null };
  canStartNewHost: boolean;
}

export type RuntimeInfo =
  | { kind: "local"; version: string; accountUrl: string }
  | { kind: "ssh"; version: string; dashboardProtocol: number; session: RemoteSessionInfo };

export const getRuntime = (signal?: AbortSignal) => get<RuntimeInfo>("/_orx/runtime", signal);

export const listRemoteSessions = (signal?: AbortSignal) =>
  get<{ sessions: RemoteSessionInfo[] }>("/api/remote/sessions", signal).then((r) => r.sessions);

export const createRemoteSession = (
  host: string,
  uiPreferences: { theme: string | null; locale: string | null },
) => post<RemoteSessionInfo>("/api/remote/sessions", { host, uiPreferences });

export const reconnectRemoteSession = (id: string) =>
  post<RemoteSessionInfo>(`/api/remote/sessions/${encodeURIComponent(id)}/reconnect`);

export const disconnectRemoteSession = (id: string) =>
  post<RemoteSessionInfo>(`/api/remote/sessions/${encodeURIComponent(id)}/disconnect`);

export const installRemoteSession = (paths: RemoteInstallPaths) =>
  post<RemoteSessionInfo>("/_orx/install", paths);

export const reconnectCurrentRemote = () => post<RemoteSessionInfo>("/_orx/reconnect");

export const disconnectCurrentRemote = () => post<RemoteSessionInfo>("/_orx/disconnect");

export const startCurrentRemoteHost = () => post<RemoteSessionInfo>("/_orx/start-host");

export interface RemoteStopPreview {
  instanceId: string;
  activeTurnCount: number;
  queuedMessageCount: number;
  pendingPermissionCount: number;
  activeRunCount: number;
  attachmentCount: number;
}

export const getRemoteStopPreview = () => get<RemoteStopPreview>("/_orx/stop-host");

export const stopCurrentRemoteHost = (preview: RemoteStopPreview) =>
  post<{ accepted: boolean }>("/_orx/stop-host", {
    expectedInstanceId: preview.instanceId,
    expectedPreview: {
      activeTurnCount: preview.activeTurnCount,
      queuedMessageCount: preview.queuedMessageCount,
      pendingPermissionCount: preview.pendingPermissionCount,
      activeRunCount: preview.activeRunCount,
      attachmentCount: preview.attachmentCount,
    },
  });

export interface SshPreflight {
  reachable: boolean;
  toolsFound: boolean;
  missingTools?: string[];
  error: string | null;
  /** Unix millis. */
  testedAt: number;
}

// --- settings: slurm ----------------------------------------------------------

export interface SlurmSettings {
  /** Default login node (an ~/.ssh/config alias); null = must pass --host. */
  host: string | null;
  /** Cluster defaults; null = the cluster decides. */
  partition: string | null;
  account: string | null;
  timeLimit: string | null;
  /** `--cpus-per-task` default; null = the partition decides (often one core). */
  cpusPerTask: number | null;
  /** `--mem` default in Slurm syntax ("64G"); null = the partition decides. */
  mem: string | null;
  /** Login-node candidates, from ~/.ssh/config (same source as SSH). */
  hosts: SshHost[];
}

export const getSlurmSettings = (signal?: AbortSignal) => get<SlurmSettings>("/api/settings/slurm", signal);

/** Empty string clears a field back to the cluster default. */
export const saveSlurmSettings = (body: {
  host?: string;
  partition?: string;
  account?: string;
  timeLimit?: string;
  /** 0 clears it back to the partition default. */
  cpusPerTask?: number;
  mem?: string;
}) => post<SlurmSettings>("/api/settings/slurm", body);

export interface SlurmPreflight {
  reachable: boolean;
  slurmFound: boolean;
  toolsFound: boolean;
  partitions: string[];
  error: string | null;
}

// --- settings: ray ------------------------------------------------------------

export interface RaySettings {
  /** Saved Jobs / Dashboard URL; null = fall back to env / localhost. */
  address: string | null;
  /** Effective address after settings → env → default resolution. */
  resolvedAddress: string;
  /** settings | ASTROAI_RAY_JOBS_ADDRESS | RAY_DASHBOARD_URL | default */
  source: string;
}

export const getRaySettings = (signal?: AbortSignal) => get<RaySettings>("/api/settings/ray", signal);

/** Empty string clears the saved address (fall back to env / default). */
export const saveRaySettings = (body: { address?: string }) =>
  post<RaySettings>("/api/settings/ray", body);

export interface RayPreflight {
  reachable: boolean;
  address: string;
  rayVersion: string | null;
  error: string | null;
}

/** Live-test a Ray Jobs / Dashboard endpoint. */
export const rayPreflight = (address?: string) =>
  post<RayPreflight>("/api/settings/ray/preflight", { address: address ?? null });

// --- settings: compute targets (unified list + default) ------------------------

export type ComputeTargetId =
  | "local"
  | "tinker"
  | "hf"
  | "modal"
  | "k8s"
  | "ssh"
  | "slurm"
  | "ray"
  | "openresearch";

/** Cheap fs/env probe only — "worth trying", not "healthy". Deep health lives
 * in each backend's own settings endpoint, fetched when its setup surface opens. */
export interface ComputeTargetSummary {
  id: ComputeTargetId;
  configured: boolean;
  fromEnvironmentTab?: boolean;
  /**
   * The readiness check couldn't run (offline, unreadable ~/.ssh), so
   * `configured` is a guess rather than an answer. Absent for backends whose
   * state is decidable locally.
   */
  unverified?: boolean;
  summary: string;
  enabled: boolean;
  disabledReason?: string | null;
}

export interface ComputeSettings {
  defaultBackend: ComputeTargetId | null;
  defaultFlavor: string | null;
  targets: ComputeTargetSummary[];
  configuredDefaultBackend?: ComputeTargetId | null;
  configuredDefaultFlavor?: string | null;
}

export const getComputeSettings = (projectId?: string, signal?: AbortSignal) =>
  get<ComputeSettings>(
    `/api/settings/compute${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ""}`,
    signal,
  );

/** Set (or clear, with backend: null) the default compute target. Responds
 * with the full compute payload so the caller reconciles in one shot. */
export const setComputeDefault = (body: {
  backend: ComputeTargetId | null;
  flavor?: string | null;
  projectId?: string;
}) => post<ComputeSettings>("/api/settings/compute/default", body);

export interface LocalGpu {
  name: string;
  memMib: number | null;
}

/** What `--backend local` runs on: this machine's detected hardware. */
export interface LocalMachine {
  hostname: string;
  os: string;
  arch: string;
  /** CPU brand string on macOS (e.g. "Apple M2 Pro"). */
  chip: string | null;
  cpuCount: number;
  memBytes: number | null;
  gpus: LocalGpu[];
}

export const getLocalMachine = (signal?: AbortSignal) => get<LocalMachine>("/api/settings/local", signal);

export interface OpenResearchSettings {
  loggedIn: boolean;
  apiUrl: string | null;
  orgs: string[];
  /**
   * Whether a registered key's private half is on THIS machine — `matched` is
   * the only state that can actually reach a box. Optional: an older `orx`
   * binary serving a newer ui omits it.
   */
  sshKeyStatus?: "matched" | "no_local_match" | "none_registered" | "unknown";
  /** The `.pub` on this machine worth registering; null if there isn't one. */
  sshKeyPath?: string | null;
  error: string | null;
}

export const getOpenResearchSettings = (signal?: AbortSignal) =>
  get<OpenResearchSettings>("/api/settings/openresearch", signal);
