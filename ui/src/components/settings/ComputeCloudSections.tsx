import { queryClient, setScopedQueryData } from "../../queries/client";
import { useMutation, useQuery } from "@tanstack/react-query";
import {
  getHfSettingsQuery,
  getOpenResearchSettingsQuery,
  getTinkerSettingsQuery,
} from "../../queries/settings";
import { Info, RefreshCw, SquareTerminal } from "lucide-react";
import { useState } from "react";
import {
  fmtBytes,
  saveHfToken,
  saveTinkerKey,
  type ComputeTargetSummary,
  type HfSettings,
  type LocalMachine,
  type TinkerSettings,
} from "../../api";
import { m } from "../../paraglide/messages.js";
import { ltr } from "../../i18n";
import { OpenResearchSetupTerminal } from "../SshConnectTerminal";
import {
  Badge,
  Button,
  Input,
  LoadingRow,
  showAlert,
  Spinner,
  Tooltip,
} from "../ui";
import {
  CommandRunTerminal,
  COMPUTE_DETAILS_CLASS_NAME,
  COMPUTE_DIAGNOSTIC_CLASS_NAME,
  RunnableNote,
  SETTINGS_NOTE_CLASS_NAME,
  useCommandRun,
} from "./shared";

// --- compute (local) --------------------------------------------------------------

export function localMachineSummary(hw: LocalMachine) {
  const processor = hw.chip ?? `${hw.os}/${hw.arch}`;
  const memory = hw.memBytes === null ? null : fmtBytes(hw.memBytes);
  const gpu = hw.gpus.length === 0 ? null : m.settings_gpu_count({ count: hw.gpus.length });
  return [processor, hw.cpuCount > 0 ? m.settings_cpu_cores({ count: hw.cpuCount }) : null, memory, gpu]
    .filter(Boolean)
    .join(" · ");
}

// --- compute (openresearch) ---------------------------------------------------------

export function OpenResearchSection({ remote }: { remote: boolean }) {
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

// --- compute (tinker) ----------------------------------------------------------

export function TinkerSection({ target }: { target: ComputeTargetSummary }) {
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

// --- compute (hf) ---------------------------------------------------------------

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

export function HfSection({ remote }: { remote: boolean }) {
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
export const HF_TOKEN_RE = /^hf_[A-Za-z0-9]{10,}$/;

/** The wrong-key warning shown when an hf_… value is headed somewhere else. */
export function HfHintRow() {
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
