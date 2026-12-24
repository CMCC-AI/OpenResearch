import { useMutation, useQuery } from "@tanstack/react-query";
import { ExternalLink } from "lucide-react";
import { useState } from "react";
import {
  deleteOverleafSession,
  deleteOverleafToken,
  disableProjectGithub,
  enableProjectGithub,
  initializeProjectGit,
  saveOverleafSession,
  saveOverleafToken,
  setProjectDefaults,
  type OverleafSettings,
  type Project,
  type ProjectDefaultsSettings,
  type ProjectGitStatus,
} from "../../api";
import { ltr } from "../../i18n";
import { m } from "../../paraglide/messages.js";
import { queryClient, setScopedQueryData } from "../../queries/client";
import { getOverleafSettingsQuery } from "../../queries/files";
import { getProjectDefaultsQuery, getProjectGitStatusQuery } from "../../queries/settings";
import { TokenForm } from "../GitTokenForm";
import { Badge, Button, ButtonLink, LoadingRow, Spinner, Switch } from "../ui";
import {
  CommandRunTerminal,
  GIT_CARD_ACTIONS_CLASS_NAME,
  GIT_SETTINGS_CARD_CLASS_NAME,
  KV_CLASS_NAME,
  PROJECT_DEFAULT_ROW_CLASS_NAME,
  RunnableNote,
  SETTINGS_CARD_CLASS_NAME,
  SETTINGS_NOTE_CLASS_NAME,
  useCommandRun,
} from "./shared";

export function ProjectDefaultsTab({ remote }: { remote: boolean }) {
  const setProjectDefaultsMutation = useMutation({ mutationFn: (args: Parameters<typeof setProjectDefaults>) => setProjectDefaults(...args) });

  const settingsOptions = getProjectDefaultsQuery();
  const settingsQuery = useQuery(settingsOptions);
  const settings = settingsQuery.data ?? null;
  const setSettings = (value: React.SetStateAction<ProjectDefaultsSettings | null>) => {
    setScopedQueryData(settingsOptions.queryKey, (current) => (typeof value === "function" ? value(current ?? null) : value) ?? undefined);
  };
  const [saving, setSaving] = useState(false);
  const [actionError, setError] = useState<string | null>(null);
  const error = actionError ?? settingsQuery.error?.message ?? null;

  const load = async () => { await settingsQuery.refetch({ cancelRefetch: false }); };
  const gh = useCommandRun();

  const toggle = () => {
    if (!settings || saving) return;
    const enabled = !settings.githubForNewProjects;
    setSaving(true);
    setError(null);
    void setProjectDefaultsMutation.mutateAsync([enabled, true])
      .then(setSettings)
      .catch((err) => setError(err instanceof Error ? err.message : String(err)))
      .finally(() => setSaving(false));
  };

  return (
    <>
      <h2>{m.settings_page_general()}</h2>
      {!settings ? (
        error ? <div className="error">{error}</div> : <LoadingRow><Spinner /> {m.settings_page_loading()}</LoadingRow>
      ) : (
        <div className={`${SETTINGS_CARD_CLASS_NAME} mt-3 project-defaults-card [&_.settings-card-head]:justify-between [&_.settings-card-head]:mb-0 [&_.settings-card-head]:pb-3 [&_.settings-card-head_h3]:m-0`}>
          <div className="settings-card-head flex items-center gap-2.5 mb-3">
            <h3>{m.settings_page_git_hub_publishing()}</h3>
            <Badge variant={settings.githubAuthenticated ? "success" : settings.ghInstalled ? "warning" : "error"}>
              {settings.githubAuthenticated ? m.settings_connected_via_github_cli() : m.settings_not_connected()}
            </Badge>
          </div>
          <div className={PROJECT_DEFAULT_ROW_CLASS_NAME}>
            <div>
              <div className="project-default-title text-base font-medium">{m.settings_page_enable_git_hub_syncing_for_new_projects()}</div>
              <p>
                {m.settings_page_when_enabled_each_new_project_gets_a_private()}
              </p>
            </div>
            <Switch
              type="button"
              checked={settings.githubForNewProjects}
              aria-label={m.settings_page_enable_git_hub_syncing_for_new_projects()}
              disabled={saving || (!settings.githubAuthenticated && !settings.githubForNewProjects)}
              onClick={toggle}
            />
          </div>
          {!settings.githubAuthenticated && (
            <div className="mt-3.5 pt-3.5 border-t border-t-border-variant">
              <GitHubCliHelp ghInstalled={settings.ghInstalled} remote={remote} onCheck={load} onRun={gh.start} />
            </div>
          )}
          <CommandRunTerminal run={gh.run} onComplete={() => void load()} onClose={gh.clear} />
          {error && <div className="error">{error}</div>}
        </div>
      )}
    </>
  );
}

function GitHubCliHelp({
  ghInstalled,
  remote,
  onCheck,
  onRun,
}: {
  ghInstalled: boolean;
  remote: boolean;
  onCheck: () => Promise<void>;
  onRun: (command: string, path: string) => void;
}) {
  const [checking, setChecking] = useState(false);
  const check = () => {
    setChecking(true);
    void onCheck().finally(() => setChecking(false));
  };

  return (
    <>
      <RunnableNote
        note={ghInstalled ? m.settings_run_gh_auth_login() : m.settings_install_gh_then_login()}
        className="git-card-helper m-0 text-sm leading-relaxed text-text"
        disabled={remote || !ghInstalled}
        onRun={onRun}
      />
      <div className="flex flex-wrap gap-2 mt-2.5">
        {!ghInstalled && (
          <ButtonLink variant="primary"
            href="https://cli.github.com/"
            target="_blank"
            rel="noreferrer"
          >
            {m.settings_page_install_git_hub_cli()} <ExternalLink size={12} />
          </ButtonLink>
        )}
        <Button type="button" variant={ghInstalled ? "warning" : "default"} disabled={checking} onClick={check}>
          {checking ? m.common_checking() : m.settings_check_again()}
        </Button>
      </div>
    </>
  );
}

/** The Overleaf Git authentication token and session cookie are machine-wide.
 * Which Overleaf *project* a paper pushes to is per-paper, and lives on the
 * .tex tab. */
export function OverleafCard() {
  const deleteOverleafTokenMutation = useMutation({ mutationFn: deleteOverleafToken });
  const deleteOverleafSessionMutation = useMutation({ mutationFn: deleteOverleafSession });

  const tokenOptions = getOverleafSettingsQuery();
  const settings = useQuery(tokenOptions);
  const hasToken = settings.data?.hasToken ?? null;
  const hasSession = settings.data?.hasSession ?? null;
  const patch = (next: Partial<OverleafSettings>) =>
    setScopedQueryData(tokenOptions.queryKey, {
      hasToken: hasToken ?? false,
      hasSession: hasSession ?? false,
      ...next,
    });
  const setHasToken = (value: boolean) => patch({ hasToken: value });
  const [saving, setSaving] = useState(false);
  const [actionError, setError] = useState<string | null>(null);

  const error = actionError ?? settings.error?.message;

  return (
    <div className={GIT_SETTINGS_CARD_CLASS_NAME}>
      <h3>{m.settings_page_overleaf()}</h3>
      <div className={KV_CLASS_NAME}>
        <span className="k">{m.settings_page_git_token()}</span>
        <span className="v">
          <Badge variant={hasToken ? "success" : "default"}>
            {hasToken === null ? (error ? m.model_picker_unavailable() : m.common_checking()) : hasToken ? m.settings_saved() : m.settings_not_set()}
          </Badge>
        </span>
      </div>
      <p className="git-card-helper mt-3.5 mx-0 mb-0 text-sm leading-relaxed text-text">
        {m.settings_page_with_a_token_saved_a_paper_opened_in()}
      </p>
      {hasToken ? (
        <div className={GIT_CARD_ACTIONS_CLASS_NAME}>
          <Button
            disabled={saving}
            onClick={() => {
              setSaving(true);
              setError(null);
              void deleteOverleafTokenMutation.mutateAsync()
                .then((s) => setHasToken(s.hasToken))
                .catch((err) => setError(err instanceof Error ? err.message : String(err)))
                .finally(() => setSaving(false));
            }}
          >
            {saving ? m.settings_removing() : m.settings_remove_token()}
          </Button>
        </div>
      ) : (
        <TokenForm
          save={saveOverleafToken}
          onSaved={(result) => setHasToken(result.hasToken)}
          placeholder={m.settings_page_overleaf_git_authentication_token()}
          createHref="https://www.overleaf.com/user/settings"
        />
      )}
      <div className={KV_CLASS_NAME}>
        <span className="k">{m.settings_page_session_cookie()}</span>
        <span className="v">
          <Badge variant={hasSession ? "success" : "default"}>
            {hasSession === null ? (error ? m.model_picker_unavailable() : m.common_checking()) : hasSession ? m.settings_saved() : m.settings_not_set()}
          </Badge>
        </span>
      </div>
      <p className="git-card-helper mt-3.5 mx-0 mb-0 text-sm leading-relaxed text-text">
        {m.settings_page_session_cookie_help()}
      </p>
      {hasSession ? (
        <div className={GIT_CARD_ACTIONS_CLASS_NAME}>
          <Button
            disabled={saving}
            onClick={() => {
              setSaving(true);
              setError(null);
              void deleteOverleafSessionMutation.mutateAsync()
                .then((s) => patch({ hasSession: s.hasSession }))
                .catch((err) => setError(err instanceof Error ? err.message : String(err)))
                .finally(() => setSaving(false));
            }}
          >
            {saving ? m.settings_removing() : m.settings_remove_session()}
          </Button>
        </div>
      ) : (
        <TokenForm
          save={(session) => saveOverleafSession(session)}
          onSaved={(result) => patch({ hasSession: result.hasSession })}
          placeholder={m.overleaf_session_cookie()}
          createHref="https://www.overleaf.com/project"
          createLabel={m.overleaf_open_overleaf()}
        />
      )}
      {error && <div className="error">{error}</div>}
    </div>
  );
}

export function GitTab({
  project,
  onProjectUpdate,
  remote,
}: {
  project: Project | null;
  onProjectUpdate: (project: Project) => void;
  remote: boolean;
}) {
  const setProjectDefaultsMutation = useMutation({ mutationFn: (args: Parameters<typeof setProjectDefaults>) => setProjectDefaults(...args) });

  const statusOptions = { ...getProjectGitStatusQuery(project?.id ?? ""), enabled: Boolean(project) };
  const statusQuery = useQuery(statusOptions);
  const gh = useCommandRun();
  const status = statusQuery.data ?? null;
  const setStatus = (value: React.SetStateAction<ProjectGitStatus | null>) => {
    setScopedQueryData(statusOptions.queryKey, (current) => (typeof value === "function" ? value(current ?? null) : value) ?? undefined);
  };
  const [saving, setSaving] = useState(false);
  const [actionError, setError] = useState<string | null>(null);
  const error = actionError ?? statusQuery.error?.message ?? null;
  const [defaultPromptOpen, setDefaultPromptOpen] = useState(false);
  const [defaultPromptSaving, setDefaultPromptSaving] = useState(false);
  const [defaultPromptError, setDefaultPromptError] = useState<string | null>(null);
  const hasGithubRepository = Boolean(status?.github.owner && status.github.repo);

  const load = async () => { await statusQuery.refetch({ cancelRefetch: false }); };

  const syncErrorMessage = (err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    if (message.toLowerCase().includes("archived")) {
      return m.settings_github_archived_error();
    }
    if (message.includes("(fetch first)") || message.includes("non-fast-forward")) {
      return m.settings_github_fetch_first_error();
    }
    if (message.includes("403") || message.toLowerCase().includes("permission denied")) {
      return m.settings_github_permission_error();
    }
    return message;
  };

  const enableSync = () => {
    if (!project) return;
    setSaving(true);
    setError(null);
    void enableProjectGithub(project.id)
      .then((result) => {
        setStatus(result.git);
        onProjectUpdate(result.project);
        void queryClient.fetchQuery(getProjectDefaultsQuery())
          .then((defaults) => {
            if (!defaults.githubForNewProjects && !defaults.githubDefaultPromptSeen) {
              setDefaultPromptOpen(true);
            }
          })
          .catch(() => {});
      })
      .catch((err) => setError(syncErrorMessage(err)))
      .finally(() => setSaving(false));
  };

  const finishDefaultPrompt = (enabled: boolean) => {
    setDefaultPromptSaving(true);
    setDefaultPromptError(null);
    void setProjectDefaultsMutation.mutateAsync([enabled, true])
      .then(() => setDefaultPromptOpen(false))
      .catch((err) => setDefaultPromptError(err instanceof Error ? err.message : String(err)))
      .finally(() => setDefaultPromptSaving(false));
  };

  return (
    <>
      <h1>{m.settings_page_repository()}</h1>
      <p className="settings-sub mt-0 mx-0 mb-4.5 text-base leading-relaxed text-text">
        {m.settings_repository_description({ project: project?.name ?? m.settings_current_project() })}
      </p>
      {!project ? (
        <div className={SETTINGS_CARD_CLASS_NAME}><p className={SETTINGS_NOTE_CLASS_NAME}>{m.settings_page_open_a_project_to_inspect_its_repository_and()}</p></div>
      ) : error && !status ? (
        <div className="error">{error}</div>
      ) : !status ? (
        <LoadingRow>
          <Spinner /> {m.settings_page_loading()}
        </LoadingRow>
      ) : (
        <>
          <div className={GIT_SETTINGS_CARD_CLASS_NAME}>
            <h3>{m.settings_page_local_repository()}</h3>
            <div className={KV_CLASS_NAME}>
              <span className="k">{m.settings_page_path()}</span><span className="v">{status.path}</span>
              <span className="k">Git</span><span className="v">{status.gitVersion ?? m.onboarding_not_found()}</span>
              <span className="k">{m.settings_page_state()}</span><span className="v">{status.initialized ? m.settings_git_state({ branch: ltr(status.currentBranch ?? m.settings_detached()), state: status.clean ? m.settings_clean() : m.settings_has_changes() }) : m.settings_not_initialized()}</span>
              <span className="k">{m.settings_page_baseline()}</span><span className="v">{status.baselineBranch}</span>
              <span className="k">{m.settings_page_remotes()}</span><span className="v">{status.remotes.length ? status.remotes.map((remote) => `${remote.name}: ${remote.url}`).join(" · ") : m.settings_none()}</span>
            </div>
            {!status.initialized && <div className={GIT_CARD_ACTIONS_CLASS_NAME}><Button variant="primary" onClick={() => void initializeProjectGit(project.id).then(setStatus).catch((err) => setError(String(err)))}>{m.settings_page_initialize_git()}</Button></div>}
          </div>
          <div className={GIT_SETTINGS_CARD_CLASS_NAME}>
            <h3>GitHub</h3>
            <div className={KV_CLASS_NAME}>
              <span className="k">{m.settings_page_authentication()}</span><span className="v"><Badge variant={status.github.authenticated ? "success" : status.github.ghInstalled ? "warning" : "error"}>{status.github.authenticated ? m.settings_connected_via_github_cli() : m.settings_not_connected()}</Badge></span>
              <span className="k">{m.settings_page_project()}</span><span className="v">{hasGithubRepository ? <><span>{status.github.owner}/{status.github.repo}</span>{!status.github.enabled && <Badge>{m.settings_page_syncing_off()}</Badge>}</> : <Badge>{m.settings_page_local_only()}</Badge>}</span>
              {status.github.enabled && <><span className="k">{m.settings_page_sync()}</span><span className="v">{status.github.syncStatus}</span></>}
            </div>
            {!status.github.authenticated && (
              <div className="mt-3.5 pt-3.5 border-t border-t-border-variant">
                <GitHubCliHelp ghInstalled={status.github.ghInstalled} remote={remote} onCheck={() => load()} onRun={gh.start} />
              </div>
            )}
            <CommandRunTerminal run={gh.run} onComplete={() => void load()} onClose={gh.clear} />
            {status.github.authenticated && !status.github.enabled && (
              <>
                <p className="git-card-helper mt-3.5 mx-0 mb-0 text-sm leading-relaxed text-text">
                  {hasGithubRepository
                    ? m.settings_use_existing_github_repository()
                    : m.settings_create_private_github_repository()}
                </p>
                <div className={GIT_CARD_ACTIONS_CLASS_NAME}>
                  {hasGithubRepository && status.github.url && <ButtonLink href={status.github.url} target="_blank" rel="noreferrer">{m.settings_page_open_on_git_hub()} <ExternalLink size={12} /></ButtonLink>}
                  <Button variant="primary" disabled={saving} onClick={enableSync}>{saving ? m.repository_enabling() : m.repository_enable_syncing()}</Button>
                </div>
              </>
            )}
            {status.github.enabled && (
              <>
                <p className="git-card-helper mt-3.5 mx-0 mb-0 text-sm leading-relaxed text-text">
                  {m.settings_page_disabling_syncing_stops_automatic_pushes_compute_continues_to()}
                </p>
                <div className={GIT_CARD_ACTIONS_CLASS_NAME}>
                  {status.github.url && <ButtonLink href={status.github.url} target="_blank" rel="noreferrer">{m.settings_page_open_on_git_hub()} <ExternalLink size={12} /></ButtonLink>}
                  <Button disabled={saving} onClick={() => { setSaving(true); void disableProjectGithub(project.id).then((result) => { setStatus(result.git); onProjectUpdate(result.project); }).catch((err) => setError(err instanceof Error ? err.message : String(err))).finally(() => setSaving(false)); }}>{saving ? m.repository_updating() : m.repository_disable_syncing()}</Button>
                </div>
              </>
            )}
          </div>
          <OverleafCard />
          {error && <div className="error">{syncErrorMessage(error)}</div>}
        </>
      )}
      {defaultPromptOpen && (
        <div className="modal-backdrop fixed inset-0 bg-modal-backdrop-light flex items-start justify-center pt-[var(--modal-top)] px-4 pb-6 overflow-y-auto z-100" onClick={() => finishDefaultPrompt(false)}>
          <div
            className="modal max-w-[94vw] max-h-[calc(100vh_-_var(--modal-top)_-_48px)] overflow-y-auto bg-background border border-border rounded-xl shadow-modal p-6 [&_h2]:mt-0 [&_h2]:mx-0 [&_h2]:mb-3.5 [&_h2]:text-xl github-default-modal w-110 [&_>_p]:m-0 [&_>_p]:text-sm [&_>_p]:leading-relaxed [&_>_p]:text-text [&_>_.error]:mt-3.5"
            role="dialog"
            aria-modal="true"
            aria-labelledby="github-default-title"
            onClick={(event) => event.stopPropagation()}
          >
            <h2 id="github-default-title">{m.settings_page_make_git_hub_syncing_the_default()}</h2>
            <p>
              {m.settings_page_this_is_useful_when_collaborators_follow_project_changes()}
            </p>
            {defaultPromptError && <div className="error">{defaultPromptError}</div>}
            <div className="github-default-actions flex justify-end gap-2.5 mt-5.5">
              <Button disabled={defaultPromptSaving} onClick={() => finishDefaultPrompt(false)}>
                {m.settings_page_not_now()}
              </Button>
              <Button variant="primary" disabled={defaultPromptSaving} onClick={() => finishDefaultPrompt(true)}>
                {defaultPromptSaving ? m.common_saving() : m.settings_make_default()}
              </Button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
