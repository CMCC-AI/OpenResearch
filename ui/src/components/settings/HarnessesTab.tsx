import { harnessSetupPath } from "../../harnessSetupPath";
import { HarnessSetupDialog } from "../HarnessSetupDialog";
import { queryClient } from "../../queries/client";
import { useMutation, useQuery } from "@tanstack/react-query";
import {
  getHarnessesQuery,
  getHarnessSetupCommandsQuery,
  refreshHarnesses,
} from "../../queries/settings";
import { getUiStateQuery } from "../../queries/projects";
import { RefreshCw, SquareTerminal } from "lucide-react";
import { useEffect, useState } from "react";
import {
  fmtNumber,
  harnessModelLabel,
  type Harness,
  type HarnessId,
  updateUiState,
} from "../../api";
import { appBasePath } from "../../appBasePath";
import { isCloudWorkspace } from "../../product/CloudWorkspace";
import { useOptionalAuthSession } from "../../product/AuthSession";
import { m } from "../../paraglide/messages.js";
import { claudeProviderLabel } from "../claudeProvider";
import { OptionPicker } from "../ModelPicker";
import { HarnessLogo } from "../HarnessLogo";
import { LocalModelSetup } from "../LocalModelSetup";
import {
  Badge,
  Button,
  LoadingRow,
  Spinner,
  type BadgeVariant,
} from "../ui";
import { cn } from "../ui/cn";
import {
  CommandRunTerminal,
  KV_CLASS_NAME,
  RunnableNote,
  SETTINGS_CARD_CLASS_NAME,
  SETTINGS_NOTE_CLASS_NAME,
  settingsCommandPath,
  useCommandRun,
} from "./shared";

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
            {!remote && !h.catalogPending && !h.bundled && (!h.installed || h.installBroken) && (
              <Button size="small" variant="primary" onClick={() => setSetupHarness(h)} disabled={!setupCommands.data} aria-haspopup="dialog">
                <SquareTerminal size={14} /> {h.installBroken ? "修复安装" : "一键安装"}
              </Button>
            )}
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
