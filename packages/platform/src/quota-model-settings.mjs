import { readFile, writeFile, rename, unlink } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { check, HttpError } from "./security.mjs";
import { validateQuotaModels } from "./model-gateway.mjs";
import { t } from "./i18n.mjs";

const revision = (text) => createHash("sha256").update(text).digest("hex");
export function normalizeDiscoverModelPreference(value) {
  if (value === null) return null;
  if (typeof value !== "string")
    throw new HttpError(
      400,
      t("Invalid Paper Discovery model format.", "论文发现模型格式无效"),
    );
  const trimmed = value.trim();
  if (!trimmed) return null;
  const slash = trimmed.indexOf("/");
  if (
    trimmed.length > 200 ||
    /\s/.test(trimmed) ||
    slash <= 0 ||
    slash >= trimmed.length - 1
  )
    throw new HttpError(
      400,
      t("Invalid Paper Discovery model format.", "论文发现模型格式无效"),
    );
  return trimmed;
}
const MODELS_DEV_URL = "https://models.dev/api.json";
const MODELS_DEV_CACHE_TTL_MS = 60 * 60 * 1000;
const MODELS_DEV_PROVIDER_ALIASES = {
  qwen: ["alibaba", "alibaba-cn"],
  zhipu: ["zhipuai", "zai"],
  zhipuai: ["zai"],
  google: ["google-vertex"],
  moonshot: ["moonshotai-cn", "moonshotai"],
  "moonshotai-cn": ["moonshotai"],
};
const CANONICAL_MODELS_DEV_PROVIDERS = [
  "deepseek",
  "openai",
  "anthropic",
  "google",
  "moonshotai-cn",
  "moonshotai",
  "alibaba",
  "alibaba-cn",
  "zhipuai",
  "zai",
  "xai",
  "mistral",
  "minimax",
  "opencode",
];
const pickPositiveInt = (...values) =>
  values.find((v) => Number.isSafeInteger(v) && v > 0);
const normalizeModelKey = (id) => {
  const trimmed = String(id || "")
    .trim()
    .toLowerCase();
  const slash = trimmed.lastIndexOf("/");
  return slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
};
function findModelInProviderMap(modelsMap, modelId) {
  if (!modelsMap || typeof modelsMap !== "object" || Array.isArray(modelsMap))
    return null;
  if (
    Object.hasOwn(modelsMap, modelId) &&
    modelsMap[modelId] &&
    typeof modelsMap[modelId] === "object"
  ) {
    return modelsMap[modelId];
  }
  const target = normalizeModelKey(modelId);
  if (!target) return null;
  let fallback = null;
  for (const [key, entry] of Object.entries(modelsMap)) {
    if (!entry || typeof entry !== "object") continue;
    const matches =
      normalizeModelKey(key) === target ||
      normalizeModelKey(entry.id) === target ||
      normalizeModelKey(entry.canonical_model_id) === target;
    if (!matches) continue;
    if (entry.status !== "deprecated") return entry;
    fallback ??= entry;
  }
  return fallback;
}
function lookupModelsDevEntry(catalog, providerId, modelId) {
  if (!catalog || typeof catalog !== "object" || Array.isArray(catalog))
    return null;
  const providerCandidates = [
    providerId,
    ...(MODELS_DEV_PROVIDER_ALIASES[providerId] || []),
  ];
  for (const pid of providerCandidates) {
    const entry = findModelInProviderMap(catalog[pid]?.models, modelId);
    if (entry) return entry;
  }
  for (const pid of CANONICAL_MODELS_DEV_PROVIDERS) {
    if (providerCandidates.includes(pid)) continue;
    const entry = findModelInProviderMap(catalog[pid]?.models, modelId);
    if (entry) return entry;
  }
  for (const [pid, provider] of Object.entries(catalog)) {
    if (
      providerCandidates.includes(pid) ||
      CANONICAL_MODELS_DEV_PROVIDERS.includes(pid)
    )
      continue;
    const entry = findModelInProviderMap(provider?.models, modelId);
    if (entry) return entry;
  }
  return null;
}
function mergeModelsDevEntry(meta, entry) {
  const next = { ...meta };
  if (!next.name && typeof entry.name === "string" && entry.name.trim()) {
    next.name = entry.name.trim().slice(0, 200);
  }
  const limitContext = pickPositiveInt(entry.limit?.context);
  if (!next.contextTokens && limitContext) {
    next.contextTokens = limitContext;
  }
  const limitOutput = pickPositiveInt(entry.limit?.output);
  if (!next.maxOutputTokens && limitOutput) {
    next.maxOutputTokens = limitOutput;
  }
  const opencode = { ...(next.opencode || {}) };
  if (
    opencode.reasoning === undefined &&
    typeof entry.reasoning === "boolean"
  ) {
    opencode.reasoning = entry.reasoning;
  }
  if (
    opencode.tool_call === undefined &&
    typeof entry.tool_call === "boolean"
  ) {
    opencode.tool_call = entry.tool_call;
  }
  if (
    opencode.attachment === undefined &&
    typeof entry.attachment === "boolean"
  ) {
    opencode.attachment = entry.attachment;
  }
  if (
    !opencode.modalities &&
    entry.modalities &&
    typeof entry.modalities === "object"
  ) {
    const input = Array.isArray(entry.modalities.input)
      ? entry.modalities.input.filter((x) => typeof x === "string")
      : [];
    const output = Array.isArray(entry.modalities.output)
      ? entry.modalities.output.filter((x) => typeof x === "string")
      : [];
    if (input.length || output.length) {
      opencode.modalities = {
        input: input.length ? input : ["text"],
        output: output.length ? output : ["text"],
      };
    }
  }
  if (
    !opencode.interleaved &&
    entry.interleaved &&
    typeof entry.interleaved === "object"
  ) {
    opencode.interleaved = entry.interleaved;
  }
  if (Object.keys(opencode).length) next.opencode = opencode;
  return next;
}
const fields = [
  "id",
  "name",
  "providerId",
  "providerName",
  "model",
  "baseUrl",
  "contextTokens",
  "maxOutputTokens",
  "outputParameter",
  "opencode",
];
function providerMap(document) {
  const raw = document.providers;
  return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
}
function validateProviderId(providerId) {
  check(
    typeof providerId === "string" &&
      /^[a-zA-Z0-9_-]{1,100}$/.test(providerId) &&
      !["__proto__", "prototype", "constructor"].includes(providerId),
    400,
    t("Invalid model provider ID.", "模型供应商标识无效"),
  );
  return providerId;
}
function validateApiKey(apiKey) {
  check(
    apiKey === undefined ||
      (typeof apiKey === "string" &&
        apiKey.length <= 8192 &&
        !/[\x00-\x1f{}]/.test(apiKey)),
    400,
    t("Invalid API Key format.", "API Key 格式不正确"),
  );
}
function validateBaseUrl(baseUrl) {
  check(
    typeof baseUrl === "string" &&
      baseUrl.length > 0 &&
      baseUrl.length <= 2048 &&
      !/[\x00-\x1f{}]/.test(baseUrl),
    400,
    t("Invalid model field format.", "模型字段格式不正确"),
  );
  let url;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new HttpError(
      400,
      t(
        "Invalid model configuration: check alias, base URL, API key, capabilities, and context/output limits.",
        "模型配置无效：请检查别名、接口地址、密钥、能力及上下文和输出上限",
      ),
    );
  }
  check(
    ["https:", "http:"].includes(url.protocol) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      !["169.254.169.254", "metadata.google.internal"].includes(
        url.hostname.toLowerCase(),
      ),
    400,
    t(
      "Invalid model configuration: check alias, base URL, API key, capabilities, and context/output limits.",
      "模型配置无效：请检查别名、接口地址、密钥、能力及上下文和输出上限",
    ),
  );
  return baseUrl;
}
function isEnabledDiscoverModel(document, modelRef) {
  if (typeof modelRef !== "string") return false;
  const ref = modelRef.trim();
  if (!ref) return false;
  if (
    Array.isArray(document.models) &&
    document.models.some(
      (m) => `${m.providerId || "mobilesci"}/${m.id}` === ref,
    )
  ) {
    return true;
  }
  if (
    ref.startsWith("opencode/") &&
    Array.isArray(document.opencodeFreeModels) &&
    document.opencodeFreeModels.includes(ref.slice("opencode/".length))
  ) {
    return true;
  }
  return false;
}
function pruneDiscoverDefaultModel(document) {
  if (
    document.discoverDefaultModel &&
    !isEnabledDiscoverModel(document, document.discoverDefaultModel)
  ) {
    delete document.discoverDefaultModel;
  }
}
export function quotaModelSettings(file, { fetcher = fetch } = {}) {
  let pending = Promise.resolve();
  let modelsDevCache = null;
  async function loadModelsDevCatalog() {
    if (
      modelsDevCache &&
      Date.now() - modelsDevCache.fetchedAt < MODELS_DEV_CACHE_TTL_MS
    ) {
      return modelsDevCache.catalog;
    }
    try {
      const response = await fetcher(MODELS_DEV_URL, {
        method: "GET",
        headers: { accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(5000),
      });
      if (!response?.ok) return modelsDevCache?.catalog || null;
      const catalog = await response.json();
      if (!catalog || typeof catalog !== "object" || Array.isArray(catalog)) {
        return modelsDevCache?.catalog || null;
      }
      modelsDevCache = { catalog, fetchedAt: Date.now() };
      return catalog;
    } catch {
      return modelsDevCache?.catalog || null;
    }
  }
  async function load() {
    try {
      const text = await readFile(file, "utf8");
      const document = JSON.parse(text);
      validateQuotaModels(document, { allowEmpty: true });
      return { document, revision: revision(text) };
    } catch {
      throw new HttpError(
        503,
        t(
          "Platform model configuration is unavailable; check the manifest file and permissions.",
          "平台模型配置不可用，请检查清单文件及权限",
        ),
      );
    }
  }
  function summary(state) {
    const providersById = new Map();
    for (const [id, entry] of Object.entries(providerMap(state.document))) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      providersById.set(id, {
        id,
        name: typeof entry.name === "string" && entry.name ? entry.name : id,
        baseUrl: typeof entry.baseUrl === "string" ? entry.baseUrl : "",
        hasApiKey: !!entry.apiKey,
        ...(Array.isArray(entry.discoveredModels)
          ? {
              discoveredModels: entry.discoveredModels.filter(
                (m) => typeof m === "string" && m.length > 0,
              ),
            }
          : {}),
      });
    }
    for (const model of state.document.models) {
      const id = model.providerId || "mobilesci";
      const current = providersById.get(id);
      if (!current) {
        providersById.set(id, {
          id,
          name: model.providerName || id,
          baseUrl: model.baseUrl || "",
          hasApiKey: !!model.apiKey,
        });
      } else {
        if (!current.name || current.name === id)
          current.name = model.providerName || current.name;
        if (!current.baseUrl && model.baseUrl) current.baseUrl = model.baseUrl;
        if (model.apiKey) current.hasApiKey = true;
      }
    }
    return {
      enabled: true,
      backend: "quota",
      revision: state.revision,
      providers: [...providersById.values()],
      opencodeFreeModels: Array.isArray(state.document.opencodeFreeModels)
        ? state.document.opencodeFreeModels
        : [],
      ...(Array.isArray(state.document.availableOpenCodeFreeModels)
        ? {
            availableOpenCodeFreeModels:
              state.document.availableOpenCodeFreeModels,
          }
        : {}),
      discoverDefaultModel: isEnabledDiscoverModel(
        state.document,
        state.document.discoverDefaultModel,
      )
        ? state.document.discoverDefaultModel
        : null,
      models: state.document.models.map((model) => ({
        ...Object.fromEntries(
          fields
            .filter((key) => model[key] !== undefined)
            .map((key) => [key, model[key]]),
        ),
        hasApiKey: !!model.apiKey,
      })),
    };
  }
  function update(action, data, audit) {
    const operation = pending.then(async () => {
      const state = await load();
      check(
        data.revision === state.revision,
        409,
        t(
          "The model manifest was updated; refresh the page and try again.",
          "模型清单已更新，请刷新页面后重试",
        ),
      );
      const models = state.document.models;
      if (action === "connectProvider") {
        const providerId = validateProviderId(data.providerId);
        if (data.providerName !== undefined)
          check(
            typeof data.providerName === "string" &&
              data.providerName.length <= 2048 &&
              !/[\x00-\x1f{}]/.test(data.providerName),
            400,
            t("Invalid model field format.", "模型字段格式不正确"),
          );
        const baseUrl = validateBaseUrl(data.baseUrl);
        validateApiKey(data.apiKey);
        const providers = providerMap(state.document);
        const existingProvider = providers[providerId] || {};
        const matchingModels = models.filter(
          (m) => (m.providerId || "mobilesci") === providerId,
        );
        const resolvedApiKey =
          data.apiKey ||
          existingProvider.apiKey ||
          matchingModels.find((m) => m.apiKey)?.apiKey ||
          "";
        check(
          typeof resolvedApiKey === "string" && resolvedApiKey.length > 0,
          400,
          t(
            "An API Key is required when connecting a provider for the first time.",
            "首次连接供应商必须填写 API Key",
          ),
        );
        const providerName =
          (typeof data.providerName === "string" && data.providerName.trim()) ||
          existingProvider.name ||
          matchingModels.find((m) => m.providerName)?.providerName ||
          providerId;
        state.document.providers = {
          ...providers,
          [providerId]: {
            ...existingProvider,
            name: providerName,
            baseUrl,
            apiKey: resolvedApiKey,
          },
        };
        for (const m of matchingModels) {
          m.baseUrl = baseUrl;
          m.providerName = providerName;
          if (data.apiKey) m.apiKey = data.apiKey;
        }
      } else if (action === "disconnectProvider") {
        const providerId = validateProviderId(data.providerId);
        const providers = providerMap(state.document);
        const matchingCount = models.filter(
          (m) => (m.providerId || "mobilesci") === providerId,
        ).length;
        check(
          Object.hasOwn(providers, providerId) || matchingCount > 0,
          404,
          t("Provider not found.", "供应商不存在"),
        );
        const remaining = models.filter(
          (m) => (m.providerId || "mobilesci") !== providerId,
        );
        check(
          remaining.length >= 1,
          400,
          t("Keep at least one available model.", "至少保留一个可用模型"),
        );
        state.document.models = remaining;
        if (
          state.document.providers &&
          typeof state.document.providers === "object"
        ) {
          delete state.document.providers[providerId];
        }
        pruneDiscoverDefaultModel(state.document);
      } else if (action === "setOpenCodeFreeModels") {
        check(
          Array.isArray(data.models) && data.models.length <= 100,
          400,
          t("Invalid built-in free model list.", "内置免费模型列表无效"),
        );
        const normalized = [];
        const seen = new Set();
        for (const raw of data.models) {
          check(
            typeof raw === "string",
            400,
            t("Invalid built-in free model ID.", "内置免费模型 ID 无效"),
          );
          const trimmed = raw.trim();
          const id = trimmed.startsWith("opencode/")
            ? trimmed.slice("opencode/".length).trim()
            : trimmed;
          check(
            /^[a-zA-Z0-9_.:-]{1,120}$/.test(id) &&
              !["__proto__", "prototype", "constructor"].includes(id),
            400,
            t("Invalid built-in free model ID.", "内置免费模型 ID 无效"),
          );
          if (!seen.has(id)) {
            seen.add(id);
            normalized.push(id);
          }
        }
        state.document.opencodeFreeModels = normalized;
        pruneDiscoverDefaultModel(state.document);
      } else if (action === "setDiscoverDefaultModel") {
        if (
          data.model === null ||
          data.model === undefined ||
          (typeof data.model === "string" && data.model.trim() === "")
        ) {
          delete state.document.discoverDefaultModel;
        } else {
          check(
            typeof data.model === "string",
            400,
            t(
              "Invalid Paper Discovery default model format.",
              "论文发现默认模型格式无效",
            ),
          );
          const ref = data.model.trim();
          const parts = ref.split("/");
          check(
            parts.length === 2 &&
              /^[a-zA-Z0-9_-]{1,100}$/.test(parts[0]) &&
              /^[a-zA-Z0-9_.:-]{1,120}$/.test(parts[1]) &&
              !parts.some((p) =>
                ["__proto__", "prototype", "constructor"].includes(p),
              ),
            400,
            t(
              "Invalid Paper Discovery default model format.",
              "论文发现默认模型格式无效",
            ),
          );
          check(
            isEnabledDiscoverModel(state.document, ref),
            400,
            t(
              "The selected Paper Discovery default model is not enabled.",
              "所选论文发现默认模型未启用",
            ),
          );
          state.document.discoverDefaultModel = ref;
        }
      } else {
        const index = models.findIndex((m) => m.id === data.id);
        if (action === "remove" || action === "default") {
          check(index >= 0, 404, t("Model not found.", "模型不存在"));
          if (action === "remove") {
            check(
              models.length > 1,
              400,
              t("Keep at least one available model.", "至少保留一个可用模型"),
            );
            models.splice(index, 1);
            pruneDiscoverDefaultModel(state.document);
          } else models.unshift(...models.splice(index, 1));
        } else {
          check(
            data.npm === undefined || data.npm === "@ai-sdk/openai-compatible",
            400,
            t(
              "The quota gateway only supports OpenAI-compatible APIs.",
              "额度网关仅支持 OpenAI 兼容接口",
            ),
          );
          const existing = models[index] || {};
          const model = { ...existing };
          for (const key of fields)
            if (Object.hasOwn(data, key)) model[key] = data[key];
          for (const key of [
            "id",
            "name",
            "providerId",
            "providerName",
            "model",
            "baseUrl",
          ])
            if (model[key] !== undefined)
              check(
                typeof model[key] === "string" &&
                  model[key].length <= 2048 &&
                  !/[\x00-\x1f{}]/.test(model[key]),
                400,
                t("Invalid model field format.", "模型字段格式不正确"),
              );
          validateApiKey(data.apiKey);
          const providerId = model.providerId || "mobilesci";
          const storedProvider = providerMap(state.document)[providerId];
          const siblings = models.filter(
            (m, i) =>
              i !== index && (m.providerId || "mobilesci") === providerId,
          );
          if (data.apiKey) model.apiKey = data.apiKey;
          else if (!model.apiKey)
            model.apiKey =
              storedProvider?.apiKey || siblings.find((m) => m.apiKey)?.apiKey;
          if (!model.baseUrl)
            model.baseUrl =
              storedProvider?.baseUrl ||
              siblings.find((m) => m.baseUrl)?.baseUrl;
          if (!model.providerName && storedProvider?.name)
            model.providerName = storedProvider.name;
          if (model.headers === undefined) {
            const sharedHeaders =
              storedProvider?.headers ||
              siblings.find((m) => m.headers)?.headers;
            if (sharedHeaders !== undefined) model.headers = sharedHeaders;
          }
          if (storedProvider && typeof storedProvider === "object") {
            if (data.apiKey) storedProvider.apiKey = data.apiKey;
            if (model.baseUrl) storedProvider.baseUrl = model.baseUrl;
            if (model.providerName) storedProvider.name = model.providerName;
          }
          if (index < 0) models.push(model);
          else models[index] = model;
        }
      }
      try {
        validateQuotaModels(state.document, {
          allowEmpty: action === "connectProvider",
        });
      } catch {
        throw new HttpError(
          400,
          t(
            "Invalid model configuration: check alias, base URL, API key, capabilities, and context/output limits.",
            "模型配置无效：请检查别名、接口地址、密钥、能力及上下文和输出上限",
          ),
        );
      }
      const text = JSON.stringify(state.document, null, 2) + "\n";
      const temporary = `${file}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, text, { mode: 0o600, flag: "wx" });
        // Fail rather than overwrite a concurrent administrator or operator edit.
        check(
          revision(await readFile(file, "utf8")) === state.revision,
          409,
          t(
            "The model manifest was updated; refresh the page and try again.",
            "模型清单已更新，请刷新页面后重试",
          ),
        );
        await audit();
        await rename(temporary, file);
      } catch (error) {
        if (error instanceof HttpError) throw error;
        throw new HttpError(
          500,
          t(
            "Save failed; ensure the model manifest directory is a platform-dedicated writable mount.",
            "保存失败，请检查模型清单目录为平台专用可写挂载",
          ),
        );
      } finally {
        await unlink(temporary).catch(() => {});
      }
      return summary({ document: state.document, revision: revision(text) });
    });
    pending = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }
  async function probeModels(data, audit = async () => {}) {
    if (data.providerId !== undefined) validateProviderId(data.providerId);
    validateApiKey(data.apiKey);
    const state = await load();
    const providerId = data.providerId || "mobilesci";
    const storedProvider = providerMap(state.document)[providerId];
    const matchingModels = state.document.models.filter(
      (m) => (m.providerId || "mobilesci") === providerId,
    );
    const rawBaseUrl =
      (typeof data.baseUrl === "string" && data.baseUrl.trim()) ||
      storedProvider?.baseUrl ||
      matchingModels.find((m) => m.baseUrl)?.baseUrl ||
      "";
    const baseUrl = validateBaseUrl(rawBaseUrl);
    const apiKey =
      (typeof data.apiKey === "string" && data.apiKey) ||
      storedProvider?.apiKey ||
      matchingModels.find((m) => m.apiKey)?.apiKey ||
      "";
    check(
      typeof apiKey === "string" && apiKey.length > 0 && !/[\r\n]/.test(apiKey),
      400,
      t(
        "Probing the model list requires a valid API Key.",
        "探测模型列表需要有效的 API Key",
      ),
    );
    await audit();
    let payload;
    try {
      const response = await fetcher(`${baseUrl.replace(/\/+$/, "")}/models`, {
        method: "GET",
        headers: {
          authorization: `Bearer ${apiKey}`,
          accept: "application/json",
        },
        redirect: "error",
        signal: AbortSignal.timeout(15000),
      });
      check(
        response.ok,
        502,
        t(
          "Provider model list probe failed; check the base URL and API Key.",
          "供应商模型列表探测失败，请检查接口地址与 API Key",
        ),
      );
      payload = await response.json();
    } catch (error) {
      if (error instanceof HttpError) throw error;
      if (["TimeoutError", "AbortError"].includes(error?.name))
        throw new HttpError(
          504,
          t(
            "Provider model probe timed out. Please try again later.",
            "供应商模型探测超时，请稍后重试",
          ),
        );
      throw new HttpError(
        502,
        t(
          "Provider model list probe failed; check the base URL and API Key.",
          "供应商模型列表探测失败，请检查接口地址与 API Key",
        ),
      );
    }
    const items = Array.isArray(payload?.data)
      ? payload.data
      : Array.isArray(payload?.models)
        ? payload.models
        : [];
    const modelMeta = {};
    for (const item of items) {
      if (!item || typeof item !== "object" || typeof item.id !== "string")
        continue;
      const id = item.id.trim();
      if (!id || id.length > 200 || /[\x00-\x1f{}]/.test(id)) continue;
      const meta = {};
      if (typeof item.name === "string" && item.name.trim())
        meta.name = item.name.trim();
      const contextTokens = pickPositiveInt(
        item.context_length,
        item.context_window,
        item.max_model_len,
        item.top_provider?.context_length,
      );
      if (contextTokens) meta.contextTokens = contextTokens;
      const maxOutputTokens = pickPositiveInt(
        item.max_output_tokens,
        item.max_completion_tokens,
        item.top_provider?.max_completion_tokens,
        item.max_tokens,
      );
      if (maxOutputTokens) meta.maxOutputTokens = maxOutputTokens;
      const opencode = {};
      const inputMods = Array.isArray(item.architecture?.input_modalities)
        ? item.architecture.input_modalities.filter(
            (x) => typeof x === "string",
          )
        : null;
      const outputMods = Array.isArray(item.architecture?.output_modalities)
        ? item.architecture.output_modalities.filter(
            (x) => typeof x === "string",
          )
        : null;
      if (inputMods?.length) {
        opencode.modalities = {
          input: inputMods,
          output: outputMods?.length ? outputMods : ["text"],
        };
        opencode.attachment = inputMods.includes("image");
      }
      if (Array.isArray(item.supported_parameters)) {
        const params = new Set(item.supported_parameters);
        if (params.has("tools") || params.has("tool_choice"))
          opencode.tool_call = true;
        if (params.has("reasoning") || params.has("include_reasoning"))
          opencode.reasoning = true;
      }
      if (Object.keys(opencode).length) meta.opencode = opencode;
      if (Object.keys(meta).length) modelMeta[id] = meta;
    }
    const models = [
      ...new Set(
        items
          .map((item) =>
            typeof item === "string"
              ? item.trim()
              : typeof item?.id === "string"
                ? item.id.trim()
                : "",
          )
          .filter(
            (id) =>
              id.length > 0 && id.length <= 200 && !/[\x00-\x1f{}]/.test(id),
          ),
      ),
    ].slice(0, 200);
    const modelsNeedingMeta = models.filter(
      (id) => !modelMeta[id]?.contextTokens || !modelMeta[id]?.maxOutputTokens,
    );
    if (modelsNeedingMeta.length > 0) {
      const catalog = await loadModelsDevCatalog();
      if (catalog) {
        for (const id of modelsNeedingMeta) {
          const entry = lookupModelsDevEntry(catalog, providerId, id);
          if (!entry) continue;
          const merged = mergeModelsDevEntry(modelMeta[id] || {}, entry);
          if (Object.keys(merged).length) modelMeta[id] = merged;
        }
      }
    }
    return { models, modelMeta };
  }
  async function probeOpenCodeFreeModels(_data, audit = async () => {}) {
    let payload;
    try {
      const response = await fetcher("https://models.dev/api.json", {
        method: "GET",
        headers: { accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(15000),
      });
      check(
        response.ok,
        502,
        t(
          "Failed to fetch the official free model catalog. Please try again later.",
          "获取官方免费模型目录失败，请稍后重试",
        ),
      );
      payload = await response.json();
    } catch (error) {
      if (error instanceof HttpError) throw error;
      if (["TimeoutError", "AbortError"].includes(error?.name))
        throw new HttpError(
          504,
          t(
            "Probing the official free models timed out. Please try again later.",
            "探测官方免费模型超时，请稍后重试",
          ),
        );
      throw new HttpError(
        502,
        t(
          "Failed to fetch the official free model catalog; check the network connection.",
          "获取官方免费模型目录失败，请检查网络连接",
        ),
      );
    }
    const rawModels = payload?.opencode?.models;
    check(
      rawModels && typeof rawModels === "object" && !Array.isArray(rawModels),
      502,
      t(
        "Invalid official free model catalog format.",
        "官方免费模型目录格式无效",
      ),
    );
    const catalog = [];
    for (const [rawId, entry] of Object.entries(rawModels)) {
      if (!entry || typeof entry !== "object") continue;
      if (entry.status === "deprecated") continue;
      const id = String(rawId).trim();
      if (
        !/^[a-zA-Z0-9_.:-]{1,120}$/.test(id) ||
        ["__proto__", "prototype", "constructor"].includes(id)
      )
        continue;
      const cost = entry.cost;
      if (!cost || cost.input !== 0 || cost.output !== 0) continue;
      const name =
        typeof entry.name === "string" && entry.name.trim()
          ? entry.name.trim().slice(0, 200)
          : id;
      catalog.push({
        id,
        name,
        description: t(
          "Built-in free model (does not consume platform token quota)",
          "内置免费模型（不消耗平台 Token 额度）",
        ),
      });
    }
    catalog.sort((a, b) => a.id.localeCompare(b.id));
    check(
      catalog.length > 0,
      502,
      t(
        "No free models found in the official free model catalog.",
        "未在官方免费模型目录中发现免费模型",
      ),
    );

    const operation = pending.then(async () => {
      const state = await load();
      state.document.availableOpenCodeFreeModels = catalog.slice(0, 200);
      const text = JSON.stringify(state.document, null, 2) + "\n";
      const temporary = `${file}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, text, { mode: 0o600, flag: "wx" });
        check(
          revision(await readFile(file, "utf8")) === state.revision,
          409,
          t(
            "The model manifest was updated; refresh the page and try again.",
            "模型清单已更新，请刷新页面后重试",
          ),
        );
        await audit();
        await rename(temporary, file);
      } catch (error) {
        if (error instanceof HttpError) throw error;
        throw new HttpError(
          500,
          t(
            "Save failed; ensure the model manifest directory is a platform-dedicated writable mount.",
            "保存失败，请检查模型清单目录为平台专用可写挂载",
          ),
        );
      } finally {
        await unlink(temporary).catch(() => {});
      }
      return summary({ document: state.document, revision: revision(text) });
    });
    pending = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }
  return {
    async read() {
      return summary(await load());
    },
    save(data, audit = async () => {}) {
      return update("save", data, audit);
    },
    remove(data, audit = async () => {}) {
      return update("remove", data, audit);
    },
    default(data, audit = async () => {}) {
      return update("default", data, audit);
    },
    connectProvider(data, audit = async () => {}) {
      return update("connectProvider", data, audit);
    },
    disconnectProvider(data, audit = async () => {}) {
      return update("disconnectProvider", data, audit);
    },
    setOpenCodeFreeModels(data, audit = async () => {}) {
      return update("setOpenCodeFreeModels", data, audit);
    },
    setDiscoverDefaultModel(data, audit = async () => {}) {
      return update("setDiscoverDefaultModel", data, audit);
    },
    probeOpenCodeFreeModels,
    probeModels,
  };
}
