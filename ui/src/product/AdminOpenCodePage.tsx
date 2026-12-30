import { AdminQuotaModels, type QuotaModels } from "./AdminQuotaModels";
import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { refreshPlatformGateway } from "../api";
import { Button, Input } from "../components/ui";
import { m } from "../paraglide/messages.js";
import { useAuthSession } from "./AuthSession";
import { useCasesBase } from "./FeaturedCases";
import { caseRequest, caseWrite } from "./featuredCasesApi";
import { WebPortalNotice } from "./WebPortalNotice";

interface Provider {
  id: string;
  name: string;
  npm: string;
  baseUrl: string;
  hasApiKey: boolean;
  connected: boolean;
  models: string[];
}
interface Settings {
  enabled: boolean;
  backend?: string;
  providerId?: string;
  npm?: string;
  baseUrl?: string;
  modelId?: string;
  hasApiKey?: boolean;
  providers?: Provider[];
}
interface Verification {
  ok: boolean;
  providerId: string;
  modelId: string;
  checkedAt: string;
  durationMs: number;
  message: string;
}
interface Draft {
  providerId: string;
  npm: string;
  baseUrl: string;
  modelId: string;
  apiKey: string;
}

function getInterfaces() {
  return [
    ["@ai-sdk/openai-compatible", m.aoc_iface_compat()],
    ["@ai-sdk/openai", "OpenAI"],
    ["@ai-sdk/anthropic", "Anthropic"],
    ["@ai-sdk/google", "Google Gemini"],
  ] as const;
}

function ModelForm({ settings, base }: { settings: Settings; base: string }) {
  const [saved, setSaved] = useState(settings);
  const [draft, setDraft] = useState<Draft>({
    providerId: settings.providerId || "openresearch",
    npm: settings.npm || "@ai-sdk/openai-compatible",
    baseUrl: settings.baseUrl || "",
    modelId: settings.modelId || "",
    apiKey: "",
  });
  const [verification, setVerification] = useState<Verification | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const providers = saved.providers || [];
  const selected = providers.find((provider) => provider.id === draft.providerId);
  const hasApiKey = selected?.hasApiKey || (draft.providerId === saved.providerId && saved.hasApiKey);

  useEffect(() => {
    setVerification(null);
  }, [draft.providerId, draft.modelId, draft.npm, draft.baseUrl, draft.apiKey]);

  const savedSelection =
    !!selected &&
    selected.npm === draft.npm &&
    selected.baseUrl === draft.baseUrl &&
    !draft.apiKey &&
    selected.models.includes(draft.modelId);

  function chooseProvider(id: string) {
    const provider = providers.find((item) => item.id === id);
    setDraft({
      providerId: id || "openresearch",
      npm: provider?.npm || "@ai-sdk/openai-compatible",
      baseUrl: provider?.baseUrl || "",
      modelId: id === saved.providerId ? saved.modelId || "" : "",
      apiKey: "",
    });
    setError("");
    setMessage("");
    setVerification(null);
  }

  async function save() {
    setBusy(true);
    setError("");
    setMessage("");
    setVerification(null);
    try {
      const result = await caseWrite<Settings>(base, "admin/opencode", draft);
      setSaved(result);
      setDraft((value) => ({ ...value, apiKey: "" }));
      setMessage(m.aoc_saved_msg());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : m.aoc_save_failed());
    } finally {
      setBusy(false);
    }
  }

  async function verify() {
    setBusy(true);
    setError("");
    setMessage("");
    setVerification(null);
    try {
      setVerification(
        await caseWrite<Verification>(base, "admin/opencode", {
          action: "verify",
          providerId: draft.providerId,
          modelId: draft.modelId,
        }),
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : m.aoc_verify_failed());
    } finally {
      setBusy(false);
    }
  }

  async function disconnect() {
    setBusy(true);
    setError("");
    setMessage("");
    setVerification(null);
    try {
      const result = await caseWrite<Settings>(base, "admin/opencode", {
        action: "disconnect",
        providerId: draft.providerId,
      });
      setSaved(result);
      setDraft((value) => ({
        ...value,
        apiKey: "",
        ...(draft.providerId === saved.providerId ? { modelId: "" } : {}),
      }));
      setMessage(m.aoc_disconnected_msg());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : m.aoc_disconnect_failed());
    } finally {
      setBusy(false);
    }
  }

  const interfaces = getInterfaces();

  return (
    <form
      className="flex max-w-3xl flex-col gap-5 rounded-xl border border-border bg-background p-6 shadow-xs"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <fieldset disabled={busy} className="flex flex-col gap-4 border-0 p-0">
        {providers.length > 0 && (
          <label className="flex flex-col gap-1.5 text-sm font-medium text-text">
            {m.aoc_select_provider()}
            <select
              className="h-9 rounded-md border border-border bg-background px-2.5 text-sm text-text"
              value={selected ? selected.id : ""}
              onChange={(event) => chooseProvider(event.target.value)}
            >
              <option value="">{m.aoc_custom_service()}</option>
              {providers.map((provider) => (
                <option key={provider.id} value={provider.id}>
                  {provider.name}
                  {provider.connected ? m.aoc_configured_suffix() : ""}
                </option>
              ))}
            </select>
            <span className="text-xs font-normal text-subtext">
              {m.aoc_provider_hint()}
            </span>
          </label>
        )}

        <div className="grid grid-cols-2 gap-4 max-md:grid-cols-1">
          <label className="flex flex-col gap-1.5 text-sm font-medium text-text">
            {m.aoc_iface_type()}
            <select
              className="h-9 rounded-md border border-border bg-background px-2.5 text-sm text-text"
              value={draft.npm}
              onChange={(event) => setDraft({ ...draft, npm: event.target.value })}
            >
              {interfaces.map(([id, label]) => (
                <option key={id} value={id}>
                  {label}
                </option>
              ))}
              {!interfaces.some(([id]) => id === draft.npm) && (
                <option value={draft.npm} disabled>
                  {m.aoc_iface_unsupported()}
                </option>
              )}
            </select>
          </label>

          <label className="flex flex-col gap-1.5 text-sm font-medium text-text">
            {m.aoc_provider_id()}
            <Input
              required
              maxLength={100}
              pattern="[a-zA-Z0-9_-]+"
              value={draft.providerId}
              onChange={(event) => setDraft({ ...draft, providerId: event.target.value, apiKey: "" })}
            />
            <span className="text-xs font-normal text-subtext">{m.aoc_provider_id_hint()}</span>
          </label>
        </div>

        <label className="flex flex-col gap-1.5 text-sm font-medium text-text">
          {m.aoc_base_url()}
          <Input
            type="url"
            required={draft.npm === "@ai-sdk/openai-compatible"}
            maxLength={2048}
            placeholder={draft.npm === "@ai-sdk/openai-compatible" ? "https://api.example.com/v1" : m.aoc_base_url_default_ph()}
            value={draft.baseUrl}
            onChange={(event) => setDraft({ ...draft, baseUrl: event.target.value })}
          />
        </label>

        <label className="flex flex-col gap-1.5 text-sm font-medium text-text">
          API Key
          <Input
            type="password"
            autoComplete="new-password"
            maxLength={8192}
            placeholder={hasApiKey || selected?.connected ? m.aoc_apikey_keep_ph() : m.aoc_apikey_empty_ph()}
            value={draft.apiKey}
            onChange={(event) => setDraft({ ...draft, apiKey: event.target.value })}
          />
          <span className="text-xs font-normal text-subtext">{m.aoc_apikey_hint()}</span>
        </label>

        <label className="flex flex-col gap-1.5 text-sm font-medium text-text">
          {m.aoc_default_model()}
          <Input
            required
            list="opencode-provider-models"
            maxLength={256}
            placeholder={m.aoc_default_model_ph()}
            value={draft.modelId}
            onChange={(event) => setDraft({ ...draft, modelId: event.target.value })}
          />
          <datalist id="opencode-provider-models">
            {selected?.models.map((id) => (
              <option key={id} value={id} />
            ))}
          </datalist>
          <span className="text-xs font-normal text-subtext">{m.aoc_default_model_hint()}</span>
        </label>
      </fieldset>

      {error && (
        <p role="alert" className="m-0 rounded-lg border border-danger-notice-border bg-accent-red-subtle px-3 py-2 text-sm text-accent-red">
          {error}
        </p>
      )}
      {message && (
        <p role="status" className="m-0 rounded-lg border border-accent-green/40 bg-accent-green-subtle/60 px-3 py-2 text-sm text-text">
          {message}
        </p>
      )}
      {verification && (
        <p
          role={verification.ok ? "status" : "alert"}
          className={`m-0 rounded-lg border px-3 py-2 text-sm ${
            verification.ok
              ? "border-accent-green/40 bg-accent-green-subtle/60 text-text"
              : "border-danger-notice-border bg-accent-red-subtle text-accent-red"
          }`}
        >
          {verification.message} · {verification.providerId}/{verification.modelId} ·{" "}
          {new Date(verification.checkedAt).toLocaleString()} · {m.aoc_verify_seconds({ sec: (verification.durationMs / 1000).toFixed(1) })}
        </p>
      )}

      <p className="m-0 text-xs text-subtext">
        {m.aoc_verify_hint()}
      </p>

      <div className="flex flex-wrap gap-2.5 border-t border-border-variant pt-4">
        <Button type="submit" variant="primary" disabled={busy}>
          {busy ? m.aoc_processing() : m.aoc_save_btn()}
        </Button>
        {saved.backend === "opencode" && (
          <Button type="button" disabled={busy || !selected?.connected || !savedSelection} onClick={() => void verify()}>
            {m.aoc_verify_btn()}
          </Button>
        )}
        {(selected?.connected || hasApiKey) && (
          <Button type="button" variant="danger" disabled={busy} onClick={() => void disconnect()}>
            {m.aoc_disconnect_btn()}
          </Button>
        )}
      </div>
    </form>
  );
}

export function AdminOpenCodePage() {
  const { accountUrl, sessionSource } = useAuthSession();
  const base = useCasesBase();
  const queryClient = useQueryClient();
  const webAdminOnly = sessionSource === "gateway";
  const query = useQuery({
    queryKey: ["admin-opencode", base],
    queryFn: () => caseRequest<Settings | QuotaModels>(base, "admin/opencode"),
    enabled: !webAdminOnly && Boolean(base),
    retry: false,
  });

  const handleModelsChanged = () => {
    void queryClient.invalidateQueries({ queryKey: ["discover-llm-settings"] });
    if (base === "/api/platform-gateway") {
      void refreshPlatformGateway().catch(() => {});
    }
  };

  return (
    <main className="min-h-0 flex-1 overflow-y-auto px-6 py-7 max-md:px-4">
      <div className="mx-auto flex max-w-290 flex-col gap-6">
        <header className="flex flex-col gap-1">
          <h1 className="m-0 text-2xl font-semibold tracking-tight text-text">{m.aoc_page_title()}</h1>
          <p className="m-0 text-sm text-subtext">
            {m.aoc_page_desc()}
          </p>
        </header>

        {webAdminOnly ? (
          <WebPortalNotice
            accountUrl={accountUrl || base}
            targetPath="/admin/opencode"
            headingId="web-opencode-admin-title"
            description={m.aoc_desktop_desc()}
            openLabel={m.aoc_desktop_open_label()}
          />
        ) : query.isPending ? (
          <p role="status" className="text-sm text-subtext">
            {m.aoc_loading()}
          </p>
        ) : query.isError ? (
          <p role="alert" className="m-0 rounded-xl border border-danger-notice-border bg-accent-red-subtle px-4 py-3 text-sm text-accent-red">
            {query.error.message}
          </p>
        ) : !query.data.enabled ? (
          <p role="alert" className="m-0 rounded-xl border border-danger-notice-border bg-accent-red-subtle px-4 py-3 text-sm text-accent-red">
            {m.aoc_service_disabled()}
          </p>
        ) : query.data.backend === "quota" ? (
          <AdminQuotaModels settings={query.data as QuotaModels} base={base} onModelsChanged={handleModelsChanged} />
        ) : (
          <ModelForm settings={query.data as Settings} base={base} />
        )}
      </div>
    </main>
  );
}
