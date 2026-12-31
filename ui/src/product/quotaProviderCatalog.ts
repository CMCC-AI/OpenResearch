import { m } from "../paraglide/messages.js";

export interface QuotaModel {
  id: string;
  name?: string;
  providerId?: string;
  providerName?: string;
  model: string;
  baseUrl: string;
  contextTokens: number;
  maxOutputTokens: number;
  outputParameter?: string;
  opencode?: Record<string, unknown>;
  hasApiKey?: boolean;
}

export interface QuotaBackendProvider {
  id: string;
  name?: string;
  baseUrl?: string;
  hasApiKey?: boolean;
  discoveredModels?: string[];
}

export interface OpenCodeFreeModelPreset {
  id: string;
  name: string;
  description?: string;
}

export interface QuotaModels {
  enabled: boolean;
  backend: "quota";
  revision: string;
  providers?: QuotaBackendProvider[];
  models: QuotaModel[];
  opencodeFreeModels?: string[];
  availableOpenCodeFreeModels?: OpenCodeFreeModelPreset[];
  discoverDefaultModel?: string | null;
}

export interface CatalogModelPreset {
  model: string;
  name: string;
  contextTokens: number;
  maxOutputTokens: number;
  outputParameter?: "max_tokens" | "max_completion_tokens";
  opencode?: Record<string, unknown>;
}

export interface CatalogProvider {
  id: string;
  name: string;
  description: string;
  defaultBaseUrl: string;
  models: CatalogModelPreset[];
}

export interface DiscoveredModelMeta {
  name?: string;
  contextTokens?: number;
  maxOutputTokens?: number;
  opencode?: Record<string, unknown>;
}

export interface SessionProviderState {
  id: string;
  name: string;
  baseUrl: string;
  apiKey: string;
  hasApiKey: boolean;
  discoveredModels: string[];
  discoveredMeta?: Record<string, DiscoveredModelMeta>;
}

export interface ResolvedProvider {
  id: string;
  name: string;
  description: string;
  baseUrl: string;
  hasApiKey: boolean;
  sessionApiKey: string;
  isBuiltin: boolean;
  enabledCount: number;
  models: ResolvedProviderModel[];
}

export interface ResolvedProviderModel {
  key: string;
  providerId: string;
  model: string;
  name: string;
  baseUrl: string;
  contextTokens: number;
  maxOutputTokens: number;
  outputParameter: "max_tokens" | "max_completion_tokens";
  opencode: Record<string, unknown>;
  enabled: boolean;
  isDefault: boolean;
  source: "saved" | "catalog" | "discovered";
  needsLimitConfirmation: boolean;
  savedModel?: QuotaModel;
}

export const DEFAULT_CONTEXT_TOKENS = 131072;
export const DEFAULT_MAX_OUTPUT_TOKENS = 8192;

export const QUOTA_PROVIDERS: CatalogProvider[] = [
  {
    id: "moonshotai-cn",
    name: "Kimi / Moonshot",
    description: "Moonshot AI Open Platform (OpenAI-compatible)",
    defaultBaseUrl: "https://api.moonshot.cn/v1",
    models: [
      { model: "kimi-k2.6", name: "Kimi K2.6", contextTokens: 131072, maxOutputTokens: 8192, opencode: { tool_call: true } },
      { model: "kimi-k2.7-code", name: "Kimi K2.7 Code", contextTokens: 131072, maxOutputTokens: 16384, opencode: { tool_call: true } },
      { model: "kimi-k2.7-code-highspeed", name: "Kimi K2.7 Code HighSpeed", contextTokens: 131072, maxOutputTokens: 16384, opencode: { tool_call: true } },
      { model: "kimi-k3", name: "Kimi K3", contextTokens: 131072, maxOutputTokens: 16384, opencode: { tool_call: true, reasoning: true } },
      { model: "kimi-k3.1-pro", name: "Kimi K3.1 Pro", contextTokens: 131072, maxOutputTokens: 16384, opencode: { tool_call: true, reasoning: true } },
      { model: "kimi-k3.1-pro-highspeed", name: "Kimi K3.1 Pro Highspeed", contextTokens: 131072, maxOutputTokens: 16384, opencode: { tool_call: true, reasoning: true } },
      { model: "kimi-k2-0905-preview", name: "Kimi K2 0905 Preview", contextTokens: 262144, maxOutputTokens: 16384, opencode: { tool_call: true } },
      { model: "moonshot-v1-128k", name: "Moonshot V1 128K", contextTokens: 131072, maxOutputTokens: 8192, opencode: { tool_call: true } },
    ],
  },
  {
    id: "deepseek",
    name: "DeepSeek",
    description: "DeepSeek official OpenAI-compatible API",
    defaultBaseUrl: "https://api.deepseek.com/v1",
    models: [
      { model: "deepseek-chat", name: "DeepSeek Chat (V3)", contextTokens: 131072, maxOutputTokens: 8192, opencode: { tool_call: true } },
      { model: "deepseek-reasoner", name: "DeepSeek Reasoner (R1)", contextTokens: 131072, maxOutputTokens: 16384, opencode: { tool_call: true, reasoning: true } },
    ],
  },
  {
    id: "openai",
    name: "OpenAI",
    description: "OpenAI Chat Completions API or compatible gateway",
    defaultBaseUrl: "https://api.openai.com/v1",
    models: [
      { model: "gpt-4.1", name: "GPT-4.1", contextTokens: 1047576, maxOutputTokens: 32768, outputParameter: "max_completion_tokens", opencode: { tool_call: true, attachment: true } },
      { model: "gpt-4.1-mini", name: "GPT-4.1 mini", contextTokens: 1047576, maxOutputTokens: 32768, outputParameter: "max_completion_tokens", opencode: { tool_call: true, attachment: true } },
      { model: "gpt-4o", name: "GPT-4o", contextTokens: 128000, maxOutputTokens: 16384, outputParameter: "max_completion_tokens", opencode: { tool_call: true, attachment: true } },
      { model: "gpt-4o-mini", name: "GPT-4o mini", contextTokens: 128000, maxOutputTokens: 16384, outputParameter: "max_completion_tokens", opencode: { tool_call: true, attachment: true } },
      { model: "o3-mini", name: "o3-mini", contextTokens: 200000, maxOutputTokens: 65536, outputParameter: "max_completion_tokens", opencode: { tool_call: true, reasoning: true } },
      { model: "o4-mini", name: "o4-mini", contextTokens: 200000, maxOutputTokens: 65536, outputParameter: "max_completion_tokens", opencode: { tool_call: true, reasoning: true, attachment: true } },
    ],
  },
  {
    id: "zhipuai",
    name: "Zhipu GLM",
    description: "Zhipu Open Platform (OpenAI-compatible)",
    defaultBaseUrl: "https://open.bigmodel.cn/api/paas/v4",
    models: [
      { model: "glm-4.5", name: "GLM-4.5", contextTokens: 131072, maxOutputTokens: 16384, opencode: { tool_call: true, reasoning: true } },
      { model: "glm-4.5-air", name: "GLM-4.5 Air", contextTokens: 131072, maxOutputTokens: 16384, opencode: { tool_call: true, reasoning: true } },
      { model: "glm-4-plus", name: "GLM-4 Plus", contextTokens: 131072, maxOutputTokens: 8192, opencode: { tool_call: true } },
      { model: "glm-z1-plus", name: "GLM-Z1 Plus", contextTokens: 131072, maxOutputTokens: 16384, opencode: { tool_call: true, reasoning: true } },
    ],
  },
  {
    id: "openrouter",
    name: "OpenRouter",
    description: "Multi-provider routing via OpenRouter (OpenAI-compatible)",
    defaultBaseUrl: "https://openrouter.ai/api/v1",
    models: [
      { model: "anthropic/claude-sonnet-4", name: "Claude Sonnet 4", contextTokens: 200000, maxOutputTokens: 16384, opencode: { tool_call: true, reasoning: true, attachment: true } },
      { model: "google/gemini-2.5-pro", name: "Gemini 2.5 Pro", contextTokens: 1048576, maxOutputTokens: 65536, opencode: { tool_call: true, reasoning: true, attachment: true } },
      { model: "google/gemini-2.5-flash", name: "Gemini 2.5 Flash", contextTokens: 1048576, maxOutputTokens: 65536, opencode: { tool_call: true, reasoning: true, attachment: true } },
      { model: "openai/gpt-4.1", name: "GPT-4.1 (OpenRouter)", contextTokens: 1047576, maxOutputTokens: 32768, opencode: { tool_call: true, attachment: true } },
      { model: "deepseek/deepseek-chat-v3-0324", name: "DeepSeek V3 0324", contextTokens: 131072, maxOutputTokens: 8192, opencode: { tool_call: true } },
    ],
  },
  {
    id: "dashscope",
    name: "Alibaba Bailian / Qwen",
    description: "DashScope OpenAI-compatible mode",
    defaultBaseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    models: [
      { model: "qwen-max", name: "Qwen Max", contextTokens: 131072, maxOutputTokens: 8192, opencode: { tool_call: true } },
      { model: "qwen-plus", name: "Qwen Plus", contextTokens: 131072, maxOutputTokens: 8192, opencode: { tool_call: true } },
      { model: "qwen-coder-plus", name: "Qwen Coder Plus", contextTokens: 131072, maxOutputTokens: 8192, opencode: { tool_call: true } },
      { model: "qwq-plus", name: "QwQ Plus", contextTokens: 131072, maxOutputTokens: 16384, opencode: { tool_call: true, reasoning: true } },
    ],
  },
  {
    id: "siliconflow",
    name: "SiliconFlow",
    description: "SiliconFlow OpenAI-compatible inference service",
    defaultBaseUrl: "https://api.siliconflow.cn/v1",
    models: [
      { model: "deepseek-ai/DeepSeek-V3", name: "DeepSeek-V3", contextTokens: 65536, maxOutputTokens: 8192, opencode: { tool_call: true } },
      { model: "deepseek-ai/DeepSeek-R1", name: "DeepSeek-R1", contextTokens: 65536, maxOutputTokens: 16384, opencode: { tool_call: true, reasoning: true } },
      { model: "Qwen/Qwen2.5-72B-Instruct", name: "Qwen2.5-72B-Instruct", contextTokens: 131072, maxOutputTokens: 8192, opencode: { tool_call: true } },
    ],
  },
];

export function findCatalogProvider(providerId: string): CatalogProvider | undefined {
  return QUOTA_PROVIDERS.find((provider) => provider.id === providerId);
}

export function formatTokenCount(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0";
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
  }
  if (tokens >= 1024 && tokens % 1024 === 0) {
    return `${tokens / 1024}K`;
  }
  if (tokens >= 1000) {
    const k = tokens / 1000;
    return `${Number.isInteger(k) ? k : k.toFixed(1)}K`;
  }
  return String(tokens);
}

export function capabilityLabels(opencode?: Record<string, unknown>): string[] {
  if (!opencode) return [];
  const labels: string[] = [];
  const mods = (opencode.modalities as { input?: unknown } | undefined)?.input;
  if (opencode.attachment || (Array.isArray(mods) && mods.includes("image"))) {
    labels.push(m.qpc_cap_vision());
  } else if (opencode.attachment === false || (Array.isArray(mods) && mods.length > 0)) {
    labels.push(m.qpc_cap_text());
  }
  if (opencode.reasoning) labels.push(m.qpc_cap_reasoning());
  if (opencode.tool_call) labels.push(m.qpc_cap_tool());
  return labels;
}

export function sanitizeAliasFragment(value: string): string {
  const cleaned = value.trim().replace(/[^a-zA-Z0-9_.:-]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned || "model";
}

export function buildModelAlias(providerId: string, modelId: string, savedModels: QuotaModel[]): string {
  const existing = savedModels.find((m) => (m.providerId || "mobilesci") === providerId && m.model === modelId);
  if (existing) return existing.id;

  const baseAlias = sanitizeAliasFragment(modelId);
  const taken = new Set(savedModels.map((m) => m.id));
  if (!taken.has(baseAlias)) return baseAlias;

  const prefixed = `${sanitizeAliasFragment(providerId)}:${baseAlias}`.slice(0, 100);
  if (!taken.has(prefixed)) return prefixed;

  let index = 2;
  while (taken.has(`${prefixed}-${index}`.slice(0, 100))) index += 1;
  return `${prefixed}-${index}`.slice(0, 100);
}

export function resolveConnectedProviders(
  settings: QuotaModels,
  sessionProviders: Record<string, SessionProviderState>,
): ResolvedProvider[] {
  const defaultModelId = settings.models[0]?.id;
  const providerIds = new Set<string>();

  for (const backendProvider of settings.providers || []) {
    providerIds.add(backendProvider.id);
  }
  for (const model of settings.models) {
    providerIds.add(model.providerId || "mobilesci");
  }
  for (const id of Object.keys(sessionProviders)) {
    providerIds.add(id);
  }

  const resolved: ResolvedProvider[] = [];
  for (const id of providerIds) {
    const catalog = findCatalogProvider(id);
    const backend = settings.providers?.find((p) => p.id === id);
    const session = sessionProviders[id];
    const savedForProvider = settings.models.filter((m) => (m.providerId || "mobilesci") === id);
    const firstSaved = savedForProvider[0];

    const baseUrl = session?.baseUrl || backend?.baseUrl || firstSaved?.baseUrl || catalog?.defaultBaseUrl || "";
    const sessionApiKey = session?.apiKey || "";
    const hasApiKey = Boolean(sessionApiKey || session?.hasApiKey || backend?.hasApiKey || savedForProvider.some((m) => m.hasApiKey));
    const name = session?.name || backend?.name || firstSaved?.providerName || catalog?.name || id;
    const description = catalog?.description || m.qpc_custom_provider_desc();

    const models: ResolvedProviderModel[] = [];
    const seenModelIds = new Set<string>();

    for (const saved of savedForProvider) {
      seenModelIds.add(saved.model);
      models.push({
        key: `${id}::${saved.id}`,
        providerId: id,
        model: saved.model,
        name: saved.name || saved.model,
        baseUrl: saved.baseUrl || baseUrl,
        contextTokens: saved.contextTokens,
        maxOutputTokens: saved.maxOutputTokens,
        outputParameter: saved.outputParameter === "max_completion_tokens" ? "max_completion_tokens" : "max_tokens",
        opencode: saved.opencode || {},
        enabled: true,
        isDefault: saved.id === defaultModelId,
        source: "saved",
        needsLimitConfirmation: false,
        savedModel: saved,
      });
    }

    if (catalog) {
      for (const preset of catalog.models) {
        if (seenModelIds.has(preset.model)) continue;
        seenModelIds.add(preset.model);
        models.push({
          key: `${id}::${preset.model}`,
          providerId: id,
          model: preset.model,
          name: preset.name,
          baseUrl,
          contextTokens: preset.contextTokens,
          maxOutputTokens: preset.maxOutputTokens,
          outputParameter: preset.outputParameter || "max_tokens",
          opencode: preset.opencode || {},
          enabled: false,
          isDefault: false,
          source: "catalog",
          needsLimitConfirmation: false,
        });
      }
    }

    const discovered = [...(backend?.discoveredModels || []), ...(session?.discoveredModels || [])];
    for (const modelId of discovered) {
      const trimmed = modelId.trim();
      if (!trimmed || seenModelIds.has(trimmed)) continue;
      seenModelIds.add(trimmed);
      const meta = session?.discoveredMeta?.[trimmed];
      const contextTokens = meta?.contextTokens || DEFAULT_CONTEXT_TOKENS;
      const maxOutputTokens = Math.min(
        meta?.maxOutputTokens || DEFAULT_MAX_OUTPUT_TOKENS,
        contextTokens,
      );
      models.push({
        key: `${id}::${trimmed}`,
        providerId: id,
        model: trimmed,
        name: meta?.name || trimmed,
        baseUrl,
        contextTokens,
        maxOutputTokens,
        outputParameter: "max_tokens",
        opencode: meta?.opencode || { tool_call: true },
        enabled: false,
        isDefault: false,
        source: "discovered",
        needsLimitConfirmation: !meta?.contextTokens,
      });
    }

    resolved.push({
      id,
      name,
      description,
      baseUrl,
      hasApiKey,
      sessionApiKey,
      isBuiltin: Boolean(catalog),
      enabledCount: savedForProvider.length,
      models,
    });
  }

  return resolved.sort((a, b) => {
    const aHasDefault = a.models.some((m) => m.isDefault);
    const bHasDefault = b.models.some((m) => m.isDefault);
    if (aHasDefault !== bHasDefault) return aHasDefault ? -1 : 1;
    if (b.enabledCount !== a.enabledCount) return b.enabledCount - a.enabledCount;
    return a.name.localeCompare(b.name, "zh-CN");
  });
}

export const OPENCODE_FREE_MODEL_PRESETS: OpenCodeFreeModelPreset[] = [
  { id: "big-pickle", name: "Big Pickle", description: "Official built-in free model" },
  { id: "beam-free", name: "Beam Free", description: "Official free general-purpose model" },
  { id: "deepseek-v4.1-flash-free", name: "DeepSeek V4.1 Flash Free", description: "Fast-response free model" },
  { id: "flint-40b-free", name: "Flint 40B Free", description: "Lightweight efficient free model" },
  { id: "glm-5.3-flash-free", name: "GLM 5.3 Flash Free", description: "Zhipu Flash free tier" },
  { id: "mimo-v2.6-flash-free", name: "MiMo V2.6 Flash Free", description: "MiMo Flash free tier" },
  { id: "nemotron-3-ultra-free", name: "Nemotron 3 Ultra Free", description: "NVIDIA Nemotron free model" },
  { id: "nemotron-3.5-lightning-free", name: "Nemotron 3.5 Lightning Free", description: "Low-latency free reasoning model" },
  { id: "nemotron-3.5-super-vl-free", name: "Nemotron 3.5 Super VL Free", description: "Vision-capable free model" },
];

export interface ResolvedOpenCodeFreeModel {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  isCustom: boolean;
}

export function normalizeOpenCodeFreeModelId(raw: string): string {
  const trimmed = raw.trim();
  return trimmed.startsWith("opencode/") ? trimmed.slice("opencode/".length).trim() : trimmed;
}

export function resolveOpenCodeFreeModels(settings: QuotaModels): ResolvedOpenCodeFreeModel[] {
  const enabledSet = new Set((settings.opencodeFreeModels || []).map(normalizeOpenCodeFreeModelId).filter(Boolean));
  const byId = new Map<string, ResolvedOpenCodeFreeModel>();

  const sourceList = settings.availableOpenCodeFreeModels?.length
    ? settings.availableOpenCodeFreeModels
    : OPENCODE_FREE_MODEL_PRESETS;

  for (const item of sourceList) {
    const id = normalizeOpenCodeFreeModelId(item.id);
    if (!id) continue;
    byId.set(id, {
      id,
      name: item.name || id,
      description: item.description || m.qpc_free_default_desc(),
      enabled: enabledSet.has(id),
      isCustom: false,
    });
  }

  for (const id of enabledSet) {
    if (!byId.has(id)) {
      byId.set(id, {
        id,
        name: id,
        description: m.qpc_free_custom_desc(),
        enabled: true,
        isCustom: true,
      });
    }
  }

  return [...byId.values()];
}
