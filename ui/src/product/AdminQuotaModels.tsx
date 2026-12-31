import { useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Cpu,
  Gift,
  KeyRound,
  Layers,
  Plus,
  RefreshCw,
  Search,
  Server,
  SlidersHorizontal,
  Sparkles,
  X,
} from "lucide-react";
import { Badge, Button, Input, Switch } from "../components/ui";
import { m } from "../paraglide/messages.js";
import { caseWrite } from "./featuredCasesApi";
import {
  buildModelAlias,
  capabilityLabels,
  DEFAULT_CONTEXT_TOKENS,
  DEFAULT_MAX_OUTPUT_TOKENS,
  findCatalogProvider,
  formatTokenCount,
  normalizeOpenCodeFreeModelId,
  QUOTA_PROVIDERS,
  resolveConnectedProviders,
  resolveOpenCodeFreeModels,
  type DiscoveredModelMeta,
  type QuotaModel,
  type QuotaModels,
  type ResolvedProvider,
  type ResolvedProviderModel,
  type SessionProviderState,
} from "./quotaProviderCatalog";

export type { QuotaModels };

type ActiveTab = "providers" | "models" | "free";

interface ProviderConnectDraft {
  id: string;
  name: string;
  baseUrl: string;
  apiKey: string;
  isNewCustom: boolean;
  hasExistingKey: boolean;
}

interface ModelEditorDraft {
  key: string;
  providerId: string;
  id: string;
  name: string;
  model: string;
  baseUrl: string;
  apiKey: string;
  contextTokens: number;
  maxOutputTokens: number;
  outputParameter: "max_tokens" | "max_completion_tokens";
  capabilitiesJson: string;
  isSaved: boolean;
  enableOnSave: boolean;
}

interface CustomModelDraft {
  providerId: string;
  model: string;
  name: string;
  contextTokens: number;
  maxOutputTokens: number;
  outputParameter: "max_tokens" | "max_completion_tokens";
}

function isQuotaModelsResponse(value: unknown): value is QuotaModels {
  return Boolean(value && typeof value === "object" && "models" in value && Array.isArray((value as QuotaModels).models));
}

export function AdminQuotaModels({
  settings,
  base,
  onModelsChanged,
}: {
  settings: QuotaModels;
  base: string;
  onModelsChanged?: () => void;
}) {
  const [saved, setSaved] = useState<QuotaModels>(settings);
  const [sessionProviders, setSessionProviders] = useState<Record<string, SessionProviderState>>({});
  const [tab, setTab] = useState<ActiveTab>(settings.models.length > 0 ? "models" : "providers");
  const [providerQuery, setProviderQuery] = useState("");
  const [modelQuery, setModelQuery] = useState("");
  const [freeQuery, setFreeQuery] = useState("");
  const [customFreeId, setCustomFreeId] = useState("");
  const [expandedProviders, setExpandedProviders] = useState<Record<string, boolean>>(() => {
    const initial: Record<string, boolean> = {};
    for (const model of settings.models) {
      initial[model.providerId || "mobilesci"] = true;
    }
    return initial;
  });
  const [connectDraft, setConnectDraft] = useState<ProviderConnectDraft | null>(null);
  const [modelEditor, setModelEditor] = useState<ModelEditorDraft | null>(null);
  const [customModelDraft, setCustomModelDraft] = useState<CustomModelDraft | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const connectDialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = connectDialogRef.current;
    if (!dialog) return;
    if (connectDraft) {
      if (!dialog.open) dialog.showModal();
    } else if (dialog.open) {
      dialog.close();
    }
  }, [connectDraft]);

  const connectedProviders = useMemo(
    () => resolveConnectedProviders(saved, sessionProviders),
    [saved, sessionProviders],
  );

  const connectedMap = useMemo(
    () => new Map(connectedProviders.map((provider) => [provider.id, provider])),
    [connectedProviders],
  );

  const freeModels = useMemo(() => resolveOpenCodeFreeModels(saved), [saved]);
  const enabledFreeModels = useMemo(() => freeModels.filter((m) => m.enabled), [freeModels]);

  const filteredFreeModels = useMemo(() => {
    const q = freeQuery.trim().toLowerCase();
    if (!q) return freeModels;
    return freeModels.filter(
      (m) =>
        m.id.toLowerCase().includes(q) ||
        m.name.toLowerCase().includes(q) ||
        m.description.toLowerCase().includes(q),
    );
  }, [freeModels, freeQuery]);

  const filteredCatalogProviders = useMemo(() => {
    const q = providerQuery.trim().toLowerCase();
    if (!q) return QUOTA_PROVIDERS;
    return QUOTA_PROVIDERS.filter(
      (provider) =>
        provider.id.toLowerCase().includes(q) ||
        provider.name.toLowerCase().includes(q) ||
        provider.description.toLowerCase().includes(q),
    );
  }, [providerQuery]);

  const filteredConnectedProviders = useMemo(() => {
    const q = modelQuery.trim().toLowerCase();
    if (!q) return connectedProviders;
    return connectedProviders
      .map((provider) => {
        const providerMatches = provider.name.toLowerCase().includes(q) || provider.id.toLowerCase().includes(q);
        const models = providerMatches
          ? provider.models
          : provider.models.filter(
              (m) =>
                m.name.toLowerCase().includes(q) ||
                m.model.toLowerCase().includes(q) ||
                (m.savedModel?.id.toLowerCase().includes(q) ?? false),
            );
        return { ...provider, models };
      })
      .filter((provider) => provider.models.length > 0);
  }, [connectedProviders, modelQuery]);

  const defaultModel = saved.models[0];

  function clearFeedback() {
    setError("");
    setMessage("");
  }

  function openConnectForm(presetId?: string, existing?: ResolvedProvider) {
    clearFeedback();
    if (existing) {
      setConnectDraft({
        id: existing.id,
        name: existing.name,
        baseUrl: existing.baseUrl,
        apiKey: existing.sessionApiKey || "",
        isNewCustom: false,
        hasExistingKey: existing.hasApiKey,
      });
      return;
    }
    if (presetId) {
      const catalog = findCatalogProvider(presetId);
      const current = connectedMap.get(presetId);
      setConnectDraft({
        id: presetId,
        name: current?.name || catalog?.name || presetId,
        baseUrl: current?.baseUrl || catalog?.defaultBaseUrl || "",
        apiKey: current?.sessionApiKey || "",
        isNewCustom: false,
        hasExistingKey: Boolean(current?.hasApiKey),
      });
      return;
    }
    setConnectDraft({
      id: "",
      name: "",
      baseUrl: "",
      apiKey: "",
      isNewCustom: true,
      hasExistingKey: false,
    });
  }

  async function saveOpenCodeFreeModels(nextIds: string[], successMessage: string) {
    const normalized = [...new Set(nextIds.map(normalizeOpenCodeFreeModelId).filter(Boolean))];
    setBusy(true);
    clearFeedback();
    try {
      const result = await caseWrite<QuotaModels>(base, "admin/opencode", {
        action: "setOpenCodeFreeModels",
        models: normalized,
        revision: saved.revision,
      });
      if (isQuotaModelsResponse(result)) {
        setSaved({
          ...result,
          opencodeFreeModels: result.opencodeFreeModels ?? normalized,
        });
      } else {
        setSaved((prev) => ({ ...prev, opencodeFreeModels: normalized }));
      }
      setMessage(successMessage);
      onModelsChanged?.();
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : m.aqm_err_save_free();
      if (msg.includes("\u4e0d\u652f\u6301\u7684\u6a21\u578b\u914d\u7f6e\u64cd\u4f5c") || msg.includes("Unsupported model config")) { // i18n-legacy-cjk
        setError(m.aqm_err_free_api_disabled());
      } else {
        setError(msg);
      }
    } finally {
      setBusy(false);
    }
  }

  async function probeOpenCodeFreeModels() {
    setBusy(true);
    clearFeedback();
    try {
      const result = await caseWrite<QuotaModels>(base, "admin/opencode", {
        action: "probeOpenCodeFreeModels",
      });
      if (isQuotaModelsResponse(result)) {
        setSaved(result);
        const count = result.availableOpenCodeFreeModels?.length ?? resolveOpenCodeFreeModels(result).length;
        setMessage(m.aqm_msg_free_refreshed({ count }));
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : m.aqm_err_free_refresh());
    } finally {
      setBusy(false);
    }
  }

  async function submitProviderConnect(event: React.FormEvent) {
    event.preventDefault();
    if (!connectDraft) return;
    const id = connectDraft.id.trim();
    const baseUrl = connectDraft.baseUrl.trim();
    const apiKey = connectDraft.apiKey.trim();
    if (!id || !baseUrl) {
      setError(m.aqm_err_provider_required());
      return;
    }

    setBusy(true);
    clearFeedback();
    try {
      let discoveredModels: string[] = [];
      let discoveredMeta: Record<string, DiscoveredModelMeta> = {};

      try {
        const result = await caseWrite<QuotaModels | { models?: string[] }>(base, "admin/opencode", {
          action: "connectProvider",
          providerId: id,
          providerName: connectDraft.name.trim() || id,
          baseUrl,
          apiKey,
          revision: saved.revision,
        });
        if (isQuotaModelsResponse(result)) {
          setSaved(result);
        }
      } catch (cause) {
        const msg = cause instanceof Error ? cause.message : "";
        if (!msg.includes("\u4e0d\u652f\u6301\u7684\u6a21\u578b\u914d\u7f6e\u64cd\u4f5c") && !msg.includes("Unsupported model config")) { // i18n-legacy-cjk
          throw cause;
        }
      }

      try {
        const probed = await caseWrite<{ models?: string[]; modelMeta?: Record<string, DiscoveredModelMeta> }>(base, "admin/opencode", {
          action: "probeModels",
          providerId: id,
          baseUrl,
          apiKey,
        });
        if (Array.isArray(probed?.models)) {
          discoveredModels = probed.models;
        }
        if (probed?.modelMeta && typeof probed.modelMeta === "object") {
          discoveredMeta = probed.modelMeta;
        }
      } catch {
        // Optional probe endpoint; built-in catalog or manual model ID still works.
      }

      setSessionProviders((prev) => ({
        ...prev,
        [id]: {
          id,
          name: connectDraft.name.trim() || prev[id]?.name || findCatalogProvider(id)?.name || id,
          baseUrl,
          apiKey: apiKey || prev[id]?.apiKey || "",
          hasApiKey: Boolean(apiKey || connectDraft.hasExistingKey || prev[id]?.hasApiKey),
          discoveredModels: discoveredModels.length > 0 ? discoveredModels : (prev[id]?.discoveredModels || []),
          discoveredMeta: Object.keys(discoveredMeta).length > 0 ? discoveredMeta : (prev[id]?.discoveredMeta || {}),
        },
      }));
      setExpandedProviders((prev) => ({ ...prev, [id]: true }));
      setConnectDraft(null);
      setTab("models");
      setMessage(
        discoveredModels.length > 0
          ? m.aqm_msg_connected_with_models({ name: connectDraft.name.trim() || id, count: discoveredModels.length })
          : m.aqm_msg_connected_no_models({ name: connectDraft.name.trim() || id }),
      );
      onModelsChanged?.();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : m.aqm_err_connect_failed());
    } finally {
      setBusy(false);
    }
  }

  async function probeProviderModels(provider: ResolvedProvider) {
    setBusy(true);
    clearFeedback();
    try {
      const probed = await caseWrite<{ models?: string[]; modelMeta?: Record<string, DiscoveredModelMeta> }>(base, "admin/opencode", {
        action: "probeModels",
        providerId: provider.id,
        baseUrl: provider.baseUrl,
        apiKey: provider.sessionApiKey,
      });
      const list = Array.isArray(probed?.models) ? probed.models : [];
      const meta = probed?.modelMeta && typeof probed.modelMeta === "object" ? probed.modelMeta : {};
      setSessionProviders((prev) => ({
        ...prev,
        [provider.id]: {
          id: provider.id,
          name: provider.name,
          baseUrl: provider.baseUrl,
          apiKey: provider.sessionApiKey,
          hasApiKey: provider.hasApiKey,
          discoveredModels: list,
          discoveredMeta: Object.keys(meta).length > 0 ? meta : (prev[provider.id]?.discoveredMeta || {}),
        },
      }));
      const autoMatchedCount = list.filter((id) => Boolean(meta[id]?.contextTokens)).length;
      setExpandedProviders((prev) => ({ ...prev, [provider.id]: true }));
      setTab("models");
      setMessage(
        list.length > 0
          ? autoMatchedCount === list.length
            ? m.aqm_msg_probe_all_matched({ name: provider.name, count: list.length })
            : autoMatchedCount > 0
              ? m.aqm_msg_probe_some_matched({ name: provider.name, count: list.length, matched: autoMatchedCount })
              : m.aqm_msg_probe_none_matched({ name: provider.name, count: list.length })
          : m.aqm_msg_probe_empty({ name: provider.name }),
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : m.aqm_err_probe_failed({ name: provider.name }));
    } finally {
      setBusy(false);
    }
  }

  async function disconnectProvider(provider: ResolvedProvider) {
    if (provider.enabledCount > 0 && saved.models.length - provider.enabledCount < 1) {
      setError(m.aqm_err_keep_one_before_disconnect());
      return;
    }
    setBusy(true);
    clearFeedback();
    try {
      let current = saved;
      try {
        const result = await caseWrite<QuotaModels>(base, "admin/opencode", {
          action: "disconnectProvider",
          providerId: provider.id,
          revision: current.revision,
        });
        if (isQuotaModelsResponse(result)) {
          current = result;
        }
      } catch (cause) {
        const msg = cause instanceof Error ? cause.message : "";
        if (!msg.includes("\u4e0d\u652f\u6301\u7684\u6a21\u578b\u914d\u7f6e\u64cd\u4f5c") && !msg.includes("Unsupported model config")) { // i18n-legacy-cjk
          throw cause;
        }
        const toRemove = current.models.filter((m) => (m.providerId || "mobilesci") === provider.id);
        for (const model of toRemove) {
          current = await caseWrite<QuotaModels>(base, "admin/opencode", {
            action: "remove",
            id: model.id,
            revision: current.revision,
          });
        }
      }
      setSaved(current);
      setSessionProviders((prev) => {
        const next = { ...prev };
        delete next[provider.id];
        return next;
      });
      setMessage(m.aqm_msg_disconnected({ name: provider.name }));
      onModelsChanged?.();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : m.aqm_err_disconnect_failed());
    } finally {
      setBusy(false);
    }
  }

  function openModelEditor(provider: ResolvedProvider, item: ResolvedProviderModel, enableOnSave = false) {
    clearFeedback();
    const alias = item.savedModel?.id || buildModelAlias(provider.id, item.model, saved.models);
    setModelEditor({
      key: item.key,
      providerId: provider.id,
      id: alias,
      name: item.name,
      model: item.model,
      baseUrl: item.baseUrl || provider.baseUrl,
      apiKey: provider.sessionApiKey || "",
      contextTokens: item.contextTokens,
      maxOutputTokens: item.maxOutputTokens,
      outputParameter: item.outputParameter,
      capabilitiesJson: JSON.stringify(item.opencode || {}, null, 2),
      isSaved: item.enabled,
      enableOnSave,
    });
  }

  async function writeModelPayload(payload: {
    id: string;
    name: string;
    providerId: string;
    providerName: string;
    model: string;
    baseUrl: string;
    apiKey: string;
    contextTokens: number;
    maxOutputTokens: number;
    outputParameter: "max_tokens" | "max_completion_tokens";
    opencode: Record<string, unknown>;
  }) {
    const result = await caseWrite<QuotaModels>(base, "admin/opencode", {
      ...payload,
      revision: saved.revision,
    });
    setSaved(result);
    setModelEditor(null);
    setCustomModelDraft(null);
    setMessage(m.aqm_msg_gateway_saved());
    onModelsChanged?.();
  }

  async function toggleModel(provider: ResolvedProvider, item: ResolvedProviderModel) {
    clearFeedback();
    if (item.enabled && item.savedModel) {
      if (saved.models.length <= 1) {
        setError(m.aqm_err_keep_one_model());
        return;
      }
      setBusy(true);
      try {
        const result = await caseWrite<QuotaModels>(base, "admin/opencode", {
          action: "remove",
          id: item.savedModel.id,
          revision: saved.revision,
        });
        setSaved(result);
        setMessage(m.aqm_msg_model_disabled({ name: item.name }));
        onModelsChanged?.();
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : m.aqm_err_disable_model());
      } finally {
        setBusy(false);
      }
      return;
    }

    if (item.needsLimitConfirmation || (!provider.sessionApiKey && !provider.hasApiKey) || !provider.baseUrl) {
      openModelEditor(provider, item, true);
      if (item.needsLimitConfirmation) {
        setMessage(m.aqm_msg_confirm_limits_hint());
      }
      return;
    }

    setBusy(true);
    try {
      await writeModelPayload({
        id: buildModelAlias(provider.id, item.model, saved.models),
        name: item.name,
        providerId: provider.id,
        providerName: provider.name,
        model: item.model,
        baseUrl: item.baseUrl || provider.baseUrl,
        apiKey: provider.sessionApiKey,
        contextTokens: item.contextTokens,
        maxOutputTokens: item.maxOutputTokens,
        outputParameter: item.outputParameter,
        opencode: item.opencode,
      });
    } catch (cause) {
      openModelEditor(provider, item, true);
      setError(cause instanceof Error ? cause.message : m.aqm_err_enable_model());
    } finally {
      setBusy(false);
    }
  }

  async function setDefaultModel(model: QuotaModel) {
    setBusy(true);
    clearFeedback();
    try {
      const result = await caseWrite<QuotaModels>(base, "admin/opencode", {
        action: "default",
        id: model.id,
        revision: saved.revision,
      });
      setSaved(result);
      setMessage(m.aqm_msg_default_set({ name: model.name || model.id }));
      onModelsChanged?.();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : m.aqm_err_default_set());
    } finally {
      setBusy(false);
    }
  }

  async function setDiscoverDefaultModel(modelRef: string) {
    setBusy(true);
    clearFeedback();
    try {
      const result = await caseWrite<QuotaModels>(base, "admin/opencode", {
        action: "setDiscoverDefaultModel",
        model: modelRef || null,
        revision: saved.revision,
      });
      setSaved(result);
      setMessage(
        modelRef
          ? m.aqm_msg_discover_default_set({ ref: modelRef })
          : m.aqm_msg_discover_default_follow(),
      );
      onModelsChanged?.();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : m.aqm_err_discover_default_set());
    } finally {
      setBusy(false);
    }
  }

  async function submitModelEditor(event: React.FormEvent) {
    event.preventDefault();
    if (!modelEditor) return;
    let parsedCapabilities: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(modelEditor.capabilitiesJson);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        setError(m.aqm_err_capabilities_json());
        return;
      }
      parsedCapabilities = parsed as Record<string, unknown>;
    } catch {
      setError(m.aqm_err_capabilities_json());
      return;
    }

    const provider = connectedMap.get(modelEditor.providerId);
    setBusy(true);
    clearFeedback();
    try {
      await writeModelPayload({
        id: modelEditor.id.trim(),
        name: modelEditor.name.trim() || modelEditor.model.trim(),
        providerId: modelEditor.providerId,
        providerName: provider?.name || modelEditor.providerId,
        model: modelEditor.model.trim(),
        baseUrl: modelEditor.baseUrl.trim(),
        apiKey: modelEditor.apiKey.trim(),
        contextTokens: modelEditor.contextTokens,
        maxOutputTokens: modelEditor.maxOutputTokens,
        outputParameter: modelEditor.outputParameter,
        opencode: parsedCapabilities,
      });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : m.aqm_err_save_model_params());
    } finally {
      setBusy(false);
    }
  }

  async function submitCustomModel(event: React.FormEvent, provider: ResolvedProvider) {
    event.preventDefault();
    if (!customModelDraft) return;
    const modelId = customModelDraft.model.trim();
    if (!modelId) return;

    setBusy(true);
    clearFeedback();
    try {
      await writeModelPayload({
        id: buildModelAlias(provider.id, modelId, saved.models),
        name: customModelDraft.name.trim() || modelId,
        providerId: provider.id,
        providerName: provider.name,
        model: modelId,
        baseUrl: provider.baseUrl,
        apiKey: provider.sessionApiKey,
        contextTokens: customModelDraft.contextTokens,
        maxOutputTokens: customModelDraft.maxOutputTokens,
        outputParameter: customModelDraft.outputParameter,
        opencode: { tool_call: true },
      });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : m.aqm_err_add_custom_model());
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <section aria-label={m.aqm_overview_aria()} className="grid grid-cols-4 gap-4 max-lg:grid-cols-2 max-sm:grid-cols-1">
        <div className="flex items-center justify-between gap-3 rounded-xl border border-border bg-background p-4 shadow-xs">
          <div className="min-w-0">
            <span className="block text-xs font-medium text-subtext">{m.aqm_stat_default_model()}</span>
            <strong className="mt-1 block truncate text-sm font-semibold text-text">
              {defaultModel?.name || defaultModel?.id || m.aqm_unconfigured()}
            </strong>
          </div>
          <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-primary-subtle text-primary">
            <Sparkles size={16} />
          </span>
        </div>

        <div className="flex items-center justify-between gap-3 rounded-xl border border-border bg-background p-4 shadow-xs">
          <div className="min-w-0">
            <span className="block text-xs font-medium text-subtext">{m.aqm_stat_enabled_gateway()}</span>
            <strong className="mt-1 block text-xl font-semibold tabular-nums text-text">
              {saved.models.length}
            </strong>
          </div>
          <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-accent-blue-subtle text-accent-blue">
            <Cpu size={16} />
          </span>
        </div>

        <div className="flex items-center justify-between gap-3 rounded-xl border border-border bg-background p-4 shadow-xs">
          <div className="min-w-0">
            <span className="block text-xs font-medium text-subtext">{m.aqm_stat_connected_providers()}</span>
            <strong className="mt-1 block text-xl font-semibold tabular-nums text-text">
              {connectedProviders.length}
            </strong>
          </div>
          <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-surface text-subtext">
            <Server size={16} />
          </span>
        </div>

        <div className="flex items-center justify-between gap-3 rounded-xl border border-border bg-background p-4 shadow-xs">
          <div className="min-w-0">
            <span className="block text-xs font-medium text-subtext">{m.aqm_stat_free_models()}</span>
            <strong className="mt-1 block text-xl font-semibold tabular-nums text-text">
              {enabledFreeModels.length}
            </strong>
          </div>
          <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-accent-green-subtle text-accent-green">
            <Gift size={16} />
          </span>
        </div>
      </section>

      <section
        aria-label={m.aqm_discover_default_title()}
        className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-border bg-background p-4 shadow-xs"
      >
        <div className="min-w-0 flex-1">
          <h2 className="m-0 text-sm font-semibold text-text">{m.aqm_discover_default_title()}</h2>
          <p className="mt-1 mb-0 text-xs text-subtext">
            {m.aqm_discover_default_desc()}
          </p>
        </div>
        <select
          aria-label={m.aqm_discover_default_title()}
          disabled={busy}
          value={saved.discoverDefaultModel ?? ""}
          onChange={(event) => void setDiscoverDefaultModel(event.target.value)}
          className="h-9 min-w-64 rounded-md border border-border bg-background px-2.5 text-sm text-text disabled:opacity-50"
        >
          <option value="">
            {m.aqm_discover_follow_default({ name: defaultModel?.name || defaultModel?.id || m.aqm_unconfigured() })}
          </option>
          {saved.models.length > 0 && (
            <optgroup label={m.aqm_optgroup_gateway()}>
              {saved.models.map((model) => {
                const ref = `${model.providerId || "mobilesci"}/${model.id}`;
                return (
                  <option key={ref} value={ref}>
                    {model.name || model.id} ({model.providerName || model.providerId || m.aqm_platform_gateway()})
                  </option>
                );
              })}
            </optgroup>
          )}
          {enabledFreeModels.length > 0 && (
            <optgroup label={m.aqm_optgroup_free()}>
              {enabledFreeModels.map((model) => {
                const ref = `opencode/${model.id}`;
                return (
                  <option key={ref} value={ref}>
                    {m.aqm_free_suffix({ name: model.name })}
                  </option>
                );
              })}
            </optgroup>
          )}
        </select>
      </section>

      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-border pb-1">
        <div role="tablist" aria-label={m.aqm_tablist_aria()} className="flex items-center gap-1">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "providers"}
            onClick={() => setTab("providers")}
            className={`relative px-4 py-2.5 text-sm font-medium transition-colors ${
              tab === "providers"
                ? "text-primary after:absolute after:inset-x-2 after:bottom-0 after:h-0.5 after:bg-primary"
                : "text-subtext hover:text-text"
            }`}
          >{m.aqm_tab_providers()}</button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "models"}
            onClick={() => setTab("models")}
            className={`relative px-4 py-2.5 text-sm font-medium transition-colors ${
              tab === "models"
                ? "text-primary after:absolute after:inset-x-2 after:bottom-0 after:h-0.5 after:bg-primary"
                : "text-subtext hover:text-text"
            }`}
          >{m.aqm_tab_models()}</button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "free"}
            onClick={() => setTab("free")}
            className={`relative px-4 py-2.5 text-sm font-medium transition-colors ${
              tab === "free"
                ? "text-primary after:absolute after:inset-x-2 after:bottom-0 after:h-0.5 after:bg-primary"
                : "text-subtext hover:text-text"
            }`}
          >{m.aqm_tab_free()}</button>
        </div>

        <p className="m-0 pb-2 text-xs text-subtext">
          {m.aqm_billing_note()}
        </p>
      </div>

      {error && (
        <p role="alert" className="m-0 rounded-xl border border-danger-notice-border bg-accent-red-subtle px-4 py-3 text-sm text-accent-red">
          {error}
        </p>
      )}
      {message && (
        <p role="status" className="m-0 rounded-xl border border-accent-green/40 bg-accent-green-subtle/60 px-4 py-3 text-sm text-text">
          {message}
        </p>
      )}

      {tab === "providers" && (
        <div className="flex flex-col gap-6">
          <section className="flex flex-col gap-3" aria-label={m.aqm_connected_providers_aria()}>
            <div className="flex items-center justify-between">
              <h2 className="m-0 text-sm font-semibold text-text">{m.aqm_connected_providers_title({ count: connectedProviders.length })}</h2>
            </div>
            {connectedProviders.length === 0 ? (
              <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed border-border bg-background/60 p-8 text-center">
                <Layers size={24} className="text-muted" />
                <p className="m-0 text-sm text-subtext">{m.aqm_no_connected_providers()}</p>
              </div>
            ) : (
              <div className="flex flex-col divide-y divide-border-variant rounded-xl border border-border bg-background shadow-xs">
                {connectedProviders.map((provider) => (
                  <div key={provider.id} className="flex flex-wrap items-center justify-between gap-3 p-4">
                    <div className="flex min-w-0 flex-col gap-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-semibold text-text">{provider.name}</span>
                        {provider.hasApiKey && (
                          <Badge size="small" className="gap-1">
                            <KeyRound size={11} />
                            {m.aqm_api_key_badge()}
                          </Badge>
                        )}
                        <Badge size="small" variant="success">{m.aqm_enabled_count_badge({ count: provider.enabledCount })}</Badge>
                      </div>
                      <p className="m-0 truncate font-mono text-xs text-subtext">
                        {provider.id} · {provider.baseUrl || m.aqm_url_unconfigured()}
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <Button type="button" variant="default" size="small" disabled={busy} onClick={() => openConnectForm(provider.id, provider)}>
                        {m.aqm_btn_update_key()}
                      </Button>
                      <Button type="button" variant="default" size="small" disabled={busy} onClick={() => void probeProviderModels(provider)}>
                        <RefreshCw size={13} />
                        {m.aqm_btn_probe_models()}
                      </Button>
                      <Button
                        type="button"
                        variant="default"
                        size="small"
                        disabled={busy}
                        onClick={() => {
                          setExpandedProviders((prev) => ({ ...prev, [provider.id]: true }));
                          setTab("models");
                        }}
                      >
                        {m.aqm_btn_manage_models()}
                      </Button>
                      <Button type="button" variant="danger" size="small" disabled={busy} onClick={() => void disconnectProvider(provider)}>
                        {m.aqm_btn_disconnect()}
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className="flex flex-col gap-3" aria-label={m.aqm_catalog_providers_aria()}>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h2 className="m-0 text-sm font-semibold text-text">{m.aqm_catalog_providers_title()}</h2>
              <Button type="button" variant="default" size="small" disabled={busy} onClick={() => openConnectForm()}>
                <Plus size={14} />
                {m.aqm_btn_custom_provider()}
              </Button>
            </div>
            <div className="relative">
              <Search size={15} className="pointer-events-none absolute start-3 top-1/2 -translate-y-1/2 text-muted" />
              <Input
                aria-label={m.aqm_search_providers_aria()}
                className="h-9 ps-9"
                placeholder={m.aqm_search_providers_placeholder()}
                value={providerQuery}
                onChange={(e) => setProviderQuery(e.target.value)}
              />
            </div>
            <div className="grid grid-cols-2 gap-3 max-md:grid-cols-1">
              {filteredCatalogProviders.map((provider) => {
                const connected = connectedMap.get(provider.id);
                return (
                  <div
                    key={provider.id}
                    className="flex items-center justify-between gap-3 rounded-xl border border-border bg-background p-4 shadow-xs transition-colors hover:border-border-strong"
                  >
                    <div className="flex min-w-0 flex-col gap-1">
                      <div className="flex items-center gap-2">
                        <span className="truncate text-sm font-medium text-text">{provider.name}</span>
                        {connected && <Badge size="small" variant="success">{m.aqm_badge_connected()}</Badge>}
                      </div>
                      <p className="m-0 truncate text-xs text-subtext">
                        {m.aqm_builtin_models_count({ desc: provider.description, count: provider.models.length })}
                      </p>
                    </div>
                    <Button
                      type="button"
                      variant={connected ? "default" : "primary"}
                      size="small"
                      disabled={busy}
                      onClick={() => openConnectForm(provider.id, connected)}
                    >
                      <Plus size={13} />
                      {connected ? m.aqm_btn_edit() : m.aqm_btn_connect()}
                    </Button>
                  </div>
                );
              })}
            </div>
          </section>
        </div>
      )}

      {tab === "models" && (
        <div className="flex flex-col gap-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="relative min-w-60 flex-1">
              <Search size={15} className="pointer-events-none absolute start-3 top-1/2 -translate-y-1/2 text-muted" />
              <Input
                aria-label={m.aqm_search_models_aria()}
                className="h-9 ps-9"
                placeholder={m.aqm_search_models_placeholder()}
                value={modelQuery}
                onChange={(e) => setModelQuery(e.target.value)}
              />
            </div>
            <Button type="button" variant="default" disabled={busy} onClick={() => setTab("providers")}>
              <Plus size={14} />
              {m.aqm_btn_connect_provider()}
            </Button>
          </div>

          {filteredConnectedProviders.length === 0 ? (
            <div className="flex flex-col items-center gap-3 rounded-xl border border-dashed border-border bg-background/60 p-10 text-center">
              <Cpu size={28} className="text-muted" />
              <p className="m-0 text-sm text-subtext">
                {connectedProviders.length === 0 ? m.aqm_no_providers_yet() : m.aqm_no_matching_models()}
              </p>
              {connectedProviders.length === 0 && (
                <Button type="button" variant="primary" onClick={() => setTab("providers")}>
                  {m.aqm_btn_go_connect()}
                </Button>
              )}
            </div>
          ) : (
            <div className="flex flex-col gap-4">
              {filteredConnectedProviders.map((provider) => {
                const isExpanded = modelQuery.trim() !== "" || Boolean(expandedProviders[provider.id]);
                const isAddingCustom = customModelDraft?.providerId === provider.id;

                return (
                  <section
                    key={provider.id}
                    className="flex flex-col overflow-hidden rounded-xl border border-border bg-background shadow-xs"
                    aria-label={provider.name}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-3 bg-surface/60 px-4 py-3">
                      <button
                        type="button"
                        aria-expanded={isExpanded}
                        onClick={() => setExpandedProviders((prev) => ({ ...prev, [provider.id]: !isExpanded }))}
                        className="flex min-w-0 flex-1 items-center gap-2 text-start"
                      >
                        {isExpanded ? (
                          <ChevronDown size={16} className="shrink-0 text-subtext" />
                        ) : (
                          <ChevronRight size={16} className="shrink-0 text-subtext" />
                        )}
                        <span className="text-sm font-semibold text-text">{provider.name}</span>
                        <Badge size="small" variant={provider.enabledCount > 0 ? "success" : "default"}>
                          {m.aqm_provider_enabled_ratio({ enabled: provider.enabledCount, total: provider.models.length })}
                        </Badge>
                      </button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="small"
                        disabled={busy}
                        onClick={() => {
                          setExpandedProviders((prev) => ({ ...prev, [provider.id]: true }));
                          setCustomModelDraft({
                            providerId: provider.id,
                            model: "",
                            name: "",
                            contextTokens: DEFAULT_CONTEXT_TOKENS,
                            maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS,
                            outputParameter: "max_tokens",
                          });
                        }}
                      >
                        <Plus size={13} />
                        {m.aqm_btn_add_custom_model()}
                      </Button>
                    </div>

                    {isExpanded && (
                      <div className="flex flex-col divide-y divide-border-variant">
                        {isAddingCustom && customModelDraft && (
                          <form onSubmit={(event) => void submitCustomModel(event, provider)} className="flex flex-col gap-3 bg-surface/40 p-4">
                            <div className="flex items-center justify-between">
                              <span className="text-sm font-medium text-text">{m.aqm_custom_model_title({ name: provider.name })}</span>
                              <Button type="button" variant="ghost" size="small" onClick={() => setCustomModelDraft(null)}>
                                {m.aqm_btn_cancel()}
                              </Button>
                            </div>
                            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                              <label className="flex flex-col gap-1 text-xs font-medium text-subtext">
                                {m.aqm_label_upstream_model_id()}
                                <Input
                                  required
                                  maxLength={200}
                                  placeholder={m.aqm_placeholder_model_id()}
                                  value={customModelDraft.model}
                                  onChange={(e) => setCustomModelDraft({ ...customModelDraft, model: e.target.value })}
                                />
                              </label>
                              <label className="flex flex-col gap-1 text-xs font-medium text-subtext">
                                {m.aqm_label_display_name()}
                                <Input
                                  maxLength={200}
                                  placeholder={m.aqm_placeholder_display_name()}
                                  value={customModelDraft.name}
                                  onChange={(e) => setCustomModelDraft({ ...customModelDraft, name: e.target.value })}
                                />
                              </label>
                              <label className="flex flex-col gap-1 text-xs font-medium text-subtext">
                                {m.aqm_label_context_tokens()}
                                <Input
                                  type="number"
                                  required
                                  min={1}
                                  max={10000000}
                                  value={customModelDraft.contextTokens}
                                  onChange={(e) => setCustomModelDraft({ ...customModelDraft, contextTokens: Number(e.target.value) })}
                                />
                              </label>
                              <label className="flex flex-col gap-1 text-xs font-medium text-subtext">
                                {m.aqm_label_max_output_tokens()}
                                <Input
                                  type="number"
                                  required
                                  min={1}
                                  max={customModelDraft.contextTokens}
                                  value={customModelDraft.maxOutputTokens}
                                  onChange={(e) => setCustomModelDraft({ ...customModelDraft, maxOutputTokens: Number(e.target.value) })}
                                />
                              </label>
                            </div>
                            <div className="flex gap-2">
                              <Button type="submit" size="small" variant="primary" disabled={busy}>
                                {busy ? m.aqm_btn_saving() : m.aqm_btn_confirm_enable()}
                              </Button>
                              <Button type="button" variant="default" size="small" onClick={() => setCustomModelDraft(null)}>
                                {m.aqm_btn_cancel()}
                              </Button>
                            </div>
                          </form>
                        )}

                        {provider.models.length === 0 ? (
                          <div className="p-4 text-sm text-subtext">
                            {m.aqm_empty_provider_models()}
                          </div>
                        ) : (
                          provider.models.map((item) => {
                            const editingThis = modelEditor?.key === item.key;
                            const caps = capabilityLabels(item.opencode);

                            return (
                              <div key={item.key} className="flex flex-col">
                                <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 transition-colors hover:bg-hover-faint">
                                  <div className="flex min-w-0 flex-1 flex-col gap-1">
                                    <div className="flex flex-wrap items-center gap-2">
                                      <span className="text-sm font-medium text-text">{item.name}</span>
                                      {item.isDefault && <Badge size="small" variant="success">{m.aqm_badge_default_model()}</Badge>}
                                      {item.enabled && item.savedModel && saved.discoverDefaultModel === `${provider.id}/${item.savedModel.id}` && (
                                        <Badge size="small">{m.aqm_badge_discover_default()}</Badge>
                                      )}
                                      {!item.enabled && item.source === "catalog" && <Badge size="small">{m.aqm_badge_catalog()}</Badge>}
                                      {!item.enabled && item.source === "discovered" && (
                                        item.needsLimitConfirmation ? (
                                          <Badge size="small" variant="warning">{m.aqm_badge_needs_limit()}</Badge>
                                        ) : (
                                          <Badge size="small" variant="success">{m.aqm_badge_auto_matched()}</Badge>
                                        )
                                      )}
                                    </div>
                                    <div className="flex flex-wrap items-center gap-2 text-xs text-subtext">
                                      <span className="font-mono">{item.model}</span>
                                      {item.savedModel && item.savedModel.id !== item.model && (
                                        <span>{m.aqm_alias_prefix({ id: item.savedModel.id })}</span>
                                      )}
                                      <span className="tabular-nums">{m.aqm_context_suffix({ count: formatTokenCount(item.contextTokens) })}</span>
                                      <span className="tabular-nums">{m.aqm_output_suffix({ count: formatTokenCount(item.maxOutputTokens) })}</span>
                                      {caps.map((cap) => (
                                        <span key={cap} className="rounded bg-surface px-1.5 py-0.5 text-xs text-subtext">
                                          {cap}
                                        </span>
                                      ))}
                                    </div>
                                  </div>

                                  <div className="flex items-center gap-2">
                                    {item.enabled && item.savedModel && !item.isDefault && (
                                      <Button
                                        type="button"
                                        variant="default"
                                        size="small"
                                        disabled={busy}
                                        onClick={() => void setDefaultModel(item.savedModel!)}
                                      >
                                        {m.aqm_btn_set_default()}
                                      </Button>
                                    )}
                                    <Button
                                      type="button"
                                      variant="ghost"
                                      size="small"
                                      disabled={busy}
                                      aria-label={m.aqm_edit_params_aria({ name: item.name })}
                                      onClick={() => (editingThis ? setModelEditor(null) : openModelEditor(provider, item, !item.enabled))}
                                    >
                                      <SlidersHorizontal size={13} />
                                      {m.aqm_btn_params()}
                                    </Button>
                                    <Switch
                                      checked={item.enabled}
                                      disabled={busy}
                                      aria-label={item.enabled ? m.aqm_toggle_disable_aria({ name: item.name }) : m.aqm_toggle_enable_aria({ name: item.name })}
                                      onClick={() => void toggleModel(provider, item)}
                                    />
                                  </div>
                                </div>

                                {editingThis && modelEditor && (
                                  <form
                                    onSubmit={(event) => void submitModelEditor(event)}
                                    className="flex flex-col gap-4 border-t border-border-variant bg-surface/40 p-4"
                                  >
                                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                                      <label className="flex flex-col gap-1 text-xs font-medium text-subtext">
                                        {m.aqm_label_model_alias()}
                                        <Input
                                          required
                                          readOnly={modelEditor.isSaved}
                                          pattern="[a-zA-Z0-9_.:-]+"
                                          maxLength={100}
                                          value={modelEditor.id}
                                          onChange={(e) => setModelEditor({ ...modelEditor, id: e.target.value })}
                                        />
                                      </label>
                                      <label className="flex flex-col gap-1 text-xs font-medium text-subtext">
                                        {m.aqm_label_display_name()}
                                        <Input
                                          maxLength={200}
                                          value={modelEditor.name}
                                          onChange={(e) => setModelEditor({ ...modelEditor, name: e.target.value })}
                                        />
                                      </label>
                                      <label className="flex flex-col gap-1 text-xs font-medium text-subtext">
                                        {m.aqm_label_context_for_quota()}
                                        <Input
                                          type="number"
                                          required
                                          min={1}
                                          max={10000000}
                                          value={modelEditor.contextTokens}
                                          onChange={(e) => setModelEditor({ ...modelEditor, contextTokens: Number(e.target.value) })}
                                        />
                                      </label>
                                      <label className="flex flex-col gap-1 text-xs font-medium text-subtext">
                                        {m.aqm_label_max_output_tokens()}
                                        <Input
                                          type="number"
                                          required
                                          min={1}
                                          max={modelEditor.contextTokens}
                                          value={modelEditor.maxOutputTokens}
                                          onChange={(e) => setModelEditor({ ...modelEditor, maxOutputTokens: Number(e.target.value) })}
                                        />
                                      </label>
                                      <label className="flex flex-col gap-1 text-xs font-medium text-subtext">
                                        {m.aqm_label_output_param()}
                                        <select
                                          className="h-8 rounded-md border border-border bg-background px-2.5 text-sm text-text"
                                          value={modelEditor.outputParameter}
                                          onChange={(e) =>
                                            setModelEditor({
                                              ...modelEditor,
                                              outputParameter: e.target.value === "max_completion_tokens" ? "max_completion_tokens" : "max_tokens",
                                            })
                                          }
                                        >
                                          <option value="max_tokens">max_tokens</option>
                                          <option value="max_completion_tokens">max_completion_tokens</option>
                                        </select>
                                      </label>
                                      <label className="flex flex-col gap-1 text-xs font-medium text-subtext">
                                        {provider.hasApiKey || provider.sessionApiKey ? m.aqm_label_api_key_optional() : m.aqm_label_api_key_required()}
                                        <Input
                                          type="password"
                                          autoComplete="new-password"
                                          required={!provider.hasApiKey && !provider.sessionApiKey}
                                          maxLength={8192}
                                          placeholder={provider.hasApiKey || provider.sessionApiKey ? m.aqm_placeholder_keep_key() : m.aqm_placeholder_enter_key()}
                                          value={modelEditor.apiKey}
                                          onChange={(e) => setModelEditor({ ...modelEditor, apiKey: e.target.value })}
                                        />
                                      </label>
                                    </div>
                                    <details>
                                      <summary className="cursor-pointer text-xs text-subtext">{m.aqm_details_capabilities()}</summary>
                                      <textarea
                                        className="mt-2 w-full rounded-lg border border-border bg-background p-2 font-mono text-xs text-text"
                                        rows={5}
                                        value={modelEditor.capabilitiesJson}
                                        onChange={(e) => setModelEditor({ ...modelEditor, capabilitiesJson: e.target.value })}
                                      />
                                    </details>
                                    <div className="flex gap-2">
                                      <Button type="submit" size="small" variant="primary" disabled={busy}>
                                        {busy ? m.aqm_btn_saving() : modelEditor.enableOnSave ? m.aqm_btn_confirm_enable_model() : m.aqm_btn_save_params()}
                                      </Button>
                                      <Button type="button" variant="default" size="small" onClick={() => setModelEditor(null)}>
                                        {m.aqm_btn_cancel()}
                                      </Button>
                                    </div>
                                  </form>
                                )}
                              </div>
                            );
                          })
                        )}
                      </div>
                    )}
                  </section>
                );
              })}
            </div>
          )}
        </div>
      )}

      {tab === "free" && (
        <div className="flex flex-col gap-5">
          <div className="flex flex-wrap items-start justify-between gap-4 rounded-xl border border-accent-green/35 bg-accent-green-subtle/40 p-4">
            <div className="flex items-start gap-3 min-w-0 flex-1">
              <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg bg-accent-green-subtle text-accent-green">
                <Gift size={16} />
              </span>
              <div className="min-w-0">
                <h2 className="m-0 text-sm font-semibold text-text">{m.aqm_free_section_title()}</h2>
                <p className="mb-0 mt-1 text-xs text-subtext">
                  {m.aqm_free_section_desc_prefix()}
                  <strong className="font-medium text-text">{m.aqm_free_section_desc_strong()}</strong>
                  {m.aqm_free_section_desc_suffix()}
                </p>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="small"
                disabled={busy}
                onClick={() => void probeOpenCodeFreeModels()}
              >
                <RefreshCw size={13} className={busy ? "animate-spin" : undefined} />
                {m.aqm_btn_refresh_free()}
              </Button>
              <Button
                type="button"
                size="small"
                disabled={busy || freeModels.every((m) => m.enabled)}
                onClick={() =>
                  void saveOpenCodeFreeModels(
                    freeModels.map((m) => m.id),
                    m.aqm_msg_all_free_enabled({ count: freeModels.length }),
                  )
                }
              >
                {m.aqm_btn_enable_all()}
              </Button>
              <Button
                type="button"
                size="small"
                disabled={busy || enabledFreeModels.length === 0}
                onClick={() =>
                  void saveOpenCodeFreeModels([], m.aqm_msg_all_free_hidden())
                }
              >
                {m.aqm_btn_hide_all()}
              </Button>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <div className="relative min-w-60 flex-1">
              <Search size={15} className="pointer-events-none absolute start-3 top-1/2 -translate-y-1/2 text-muted" />
              <Input
                aria-label={m.aqm_search_free_aria()}
                className="h-9 ps-9"
                placeholder={m.aqm_search_free_placeholder()}
                value={freeQuery}
                onChange={(e) => setFreeQuery(e.target.value)}
              />
            </div>

            <form
              className="flex items-center gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                const id = normalizeOpenCodeFreeModelId(customFreeId);
                if (!id) return;
                const next = [...enabledFreeModels.map((m) => m.id), id];
                setCustomFreeId("");
                void saveOpenCodeFreeModels(next, m.aqm_msg_custom_free_enabled({ id }));
              }}
            >
              <Input
                aria-label={m.aqm_add_custom_free_aria()}
                className="h-9 w-56 font-mono text-xs"
                placeholder={m.aqm_placeholder_custom_free()}
                maxLength={120}
                value={customFreeId}
                onChange={(e) => setCustomFreeId(e.target.value)}
              />
              <Button type="submit" size="small" disabled={busy || !normalizeOpenCodeFreeModelId(customFreeId)}>
                <Plus size={13} />
                {m.aqm_btn_add_and_enable()}
              </Button>
            </form>
          </div>

          <div className="flex flex-col divide-y divide-border-variant rounded-xl border border-border bg-background shadow-xs">
            {filteredFreeModels.map((item) => (
              <div
                key={item.id}
                className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5 transition-colors hover:bg-hover-faint"
              >
                <div className="flex min-w-0 flex-1 flex-col gap-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-medium text-text">{item.name}</span>
                    <Badge size="small" variant="success">{m.aqm_badge_free_unlimited()}</Badge>
                    {item.enabled && saved.discoverDefaultModel === `opencode/${item.id}` && (
                      <Badge size="small">{m.aqm_badge_discover_default()}</Badge>
                    )}
                    {item.isCustom && <Badge size="small">{m.aqm_badge_custom()}</Badge>}
                  </div>
                  <div className="flex flex-wrap items-center gap-2 text-xs text-subtext">
                    <code className="font-mono text-text">{item.id}</code>
                    <span>· {item.description}</span>
                  </div>
                </div>
                <Switch
                  checked={item.enabled}
                  disabled={busy}
                  aria-label={item.enabled ? m.aqm_toggle_hide_free_aria({ name: item.name }) : m.aqm_toggle_enable_free_aria({ name: item.name })}
                  onClick={() => {
                    const current = enabledFreeModels.map((m) => m.id);
                    const next = item.enabled
                      ? current.filter((id) => id !== item.id)
                      : [...current, item.id];
                    void saveOpenCodeFreeModels(
                      next,
                      item.enabled
                        ? m.aqm_msg_free_hidden({ id: item.id })
                        : m.aqm_msg_free_enabled({ id: item.id }),
                    );
                  }}
                />
              </div>
            ))}
            {filteredFreeModels.length === 0 && (
              <div className="p-8 text-center text-sm text-subtext">
                {m.aqm_no_matching_free()}
              </div>
            )}
          </div>
        </div>
      )}

      <dialog
        ref={connectDialogRef}
        aria-labelledby="provider-connect-dialog-title"
        onCancel={(event) => {
          if (busy) {
            event.preventDefault();
            return;
          }
          setConnectDraft(null);
        }}
        className="m-auto w-full max-w-xl rounded-2xl border border-border bg-background p-6 text-text shadow-modal backdrop:bg-modal-backdrop backdrop:backdrop-blur-xs"
      >
        {connectDraft && (
          <form onSubmit={(event) => void submitProviderConnect(event)} className="flex flex-col gap-4">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 id="provider-connect-dialog-title" className="m-0 text-lg font-semibold text-text">
                  {connectDraft.isNewCustom ? m.aqm_dialog_new_custom_title() : m.aqm_dialog_connect_title({ name: connectDraft.name })}
                </h2>
                <p className="mb-0 mt-1 text-xs text-subtext">
                  {m.aqm_dialog_connect_desc()}
                </p>
              </div>
              <button
                type="button"
                aria-label={m.aqm_dialog_close_aria()}
                disabled={busy}
                onClick={() => setConnectDraft(null)}
                className="rounded-md p-1 text-muted transition-colors hover:bg-surface hover:text-text disabled:opacity-45"
              >
                <X size={16} />
              </button>
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <label className="flex flex-col gap-1.5 text-sm font-medium text-text">
                {m.aqm_label_provider_id()}
                <Input
                  autoFocus={connectDraft.isNewCustom}
                  required
                  readOnly={!connectDraft.isNewCustom}
                  pattern="[a-zA-Z0-9_-]+"
                  maxLength={100}
                  placeholder={m.aqm_placeholder_provider_id()}
                  value={connectDraft.id}
                  onChange={(e) => setConnectDraft({ ...connectDraft, id: e.target.value })}
                />
              </label>
              <label className="flex flex-col gap-1.5 text-sm font-medium text-text">
                {m.aqm_label_display_name()}
                <Input
                  maxLength={100}
                  placeholder={m.aqm_placeholder_provider_name()}
                  value={connectDraft.name}
                  onChange={(e) => setConnectDraft({ ...connectDraft, name: e.target.value })}
                />
              </label>
            </div>

            <label className="flex flex-col gap-1.5 text-sm font-medium text-text">
              {m.aqm_label_base_url()}
              <Input
                type="url"
                required
                maxLength={2048}
                placeholder="https://api.example.com/v1"
                value={connectDraft.baseUrl}
                onChange={(e) => setConnectDraft({ ...connectDraft, baseUrl: e.target.value })}
              />
            </label>

            <label className="flex flex-col gap-1.5 text-sm font-medium text-text">
              API Key
              <Input
                autoFocus={!connectDraft.isNewCustom}
                type="password"
                autoComplete="new-password"
                required={!connectDraft.hasExistingKey}
                maxLength={8192}
                placeholder={connectDraft.hasExistingKey ? m.aqm_placeholder_api_key_saved() : m.aqm_placeholder_api_key_new()}
                value={connectDraft.apiKey}
                onChange={(e) => setConnectDraft({ ...connectDraft, apiKey: e.target.value })}
              />
            </label>

            <div className="flex justify-end gap-2.5 pt-2">
              <Button type="button" variant="default" disabled={busy} onClick={() => setConnectDraft(null)}>
                {m.aqm_btn_cancel()}
              </Button>
              <Button type="submit" variant="primary" disabled={busy}>
                {busy ? m.aqm_btn_connecting() : m.aqm_btn_save_connect()}
              </Button>
            </div>
          </form>
        )}
      </dialog>
    </div>
  );
}
