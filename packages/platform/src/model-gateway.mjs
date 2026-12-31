import { readFile } from "node:fs/promises";
import { once } from "node:events";
import { hash, check, HttpError } from "./security.mjs";
import { body, MAX_BODY } from "./tunnel.mjs";
import { tokenInteger } from "./token-quotas.mjs";
import { t } from "./i18n.mjs";

async function readBoundedText(body, maxBytes = 16 * 1024) {
  if (!body) return "";
  const chunks = [];
  let bytes = 0;
  let reader;
  try {
    if (typeof body.getReader === "function") {
      reader = body.getReader();
      while (bytes < maxBytes) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        const buf = Buffer.from(value);
        const remaining = maxBytes - bytes;
        if (buf.length > remaining) {
          chunks.push(buf.subarray(0, remaining));
          bytes += remaining;
          break;
        }
        chunks.push(buf);
        bytes += buf.length;
      }
      return Buffer.concat(chunks).toString("utf8");
    }
    if (typeof body[Symbol.asyncIterator] === "function") {
      for await (const chunk of body) {
        if (!chunk) continue;
        const buf = Buffer.from(chunk);
        const remaining = maxBytes - bytes;
        if (buf.length > remaining) {
          chunks.push(buf.subarray(0, remaining));
          bytes += remaining;
          break;
        }
        chunks.push(buf);
        bytes += buf.length;
      }
      return Buffer.concat(chunks).toString("utf8");
    }
    return "";
  } catch {
    return Buffer.concat(chunks).toString("utf8");
  } finally {
    if (reader) {
      await reader.cancel().catch(() => {});
      try {
        reader.releaseLock?.();
      } catch {
        // Ignore release errors after cancel.
      }
    } else if (typeof body.cancel === "function") {
      await body.cancel().catch(() => {});
    } else if (typeof body.destroy === "function") {
      try {
        body.destroy();
      } catch {
        // Ignore destroy errors.
      }
    }
  }
}

const OVERFLOW_EXCLUSION_RE =
  /rate[\s_-]?limit|too many requests|throttl|tokens? per (?:min(?:ute)?|sec(?:ond)?|day|hour)|max_tokens must be less than|quota|insufficient_quota|\b(?:tpm|rpm)\b|限流|频次|频率|配额|额度/i;

const CONTEXT_OVERFLOW_RE =
  /context_length_exceeded|model_context_window_exceeded|context_window_exceeded|maximum context length|exceeds the (?:model(?:'s)? )?(?:maximum )?context|prompt (?:is )?too long|input (?:is )?too long|input length.*exceed|range of input length|token count exceeds|request too large.*context|too many tokens|context length.*exceed|tokens? exceed.*(?:limit|maximum|window|context)|(?:输入|上下文|提示词).{0,16}(?:过长|超长|超出|超过)/i;

const PAYLOAD_TOO_LARGE_RE =
  /payload too large|request entity too large|body too large|request payload is too large|请求体过大/i;

export function classifyUpstreamRejection(status, rawText = "") {
  if (status !== 400 && status !== 413 && status !== 422) return null;
  const text = typeof rawText === "string" ? rawText : "";
  if (text && OVERFLOW_EXCLUSION_RE.test(text)) return null;
  if (text && CONTEXT_OVERFLOW_RE.test(text)) {
    return {
      status: 400,
      code: "context_length_exceeded",
      type: "invalid_request_error",
      message:
        "This model's maximum context length was exceeded. Please reduce the length of the messages.",
    };
  }
  if (status === 413 || (text && PAYLOAD_TOO_LARGE_RE.test(text))) {
    return {
      status: 413,
      code: "payload_too_large",
      type: "invalid_request_error",
      message:
        "Request payload is too large. Please reduce the size of the messages.",
    };
  }
  return null;
}

export function quotaConfiguration(env) {
  check(
    env.TOKEN_QUOTAS_ENABLED === undefined ||
      ["true", "false"].includes(env.TOKEN_QUOTAS_ENABLED),
    500,
    t(
      "TOKEN_QUOTAS_ENABLED must be true or false.",
      "TOKEN_QUOTAS_ENABLED 必须为 true 或 false",
    ),
  );
  const enabled = env.TOKEN_QUOTAS_ENABLED === "true";
  const monthlyTokens = Number(
    env.TOKEN_QUOTA_DEFAULT_MONTHLY_TOKENS ?? 2000000,
  );
  tokenInteger(monthlyTokens);
  if (enabled)
    check(
      env.TOKEN_QUOTA_MODELS_FILE &&
        env.PRIVATE_USER_SPACES === "true" &&
        env.MANAGED_EXECUTORS === "true",
      500,
      t(
        "Token quotas require private spaces and TOKEN_QUOTA_MODELS_FILE.",
        "Token 配额需要私人托管空间和 TOKEN_QUOTA_MODELS_FILE",
      ),
    );
  return {
    enabled,
    monthlyTokens,
    modelsFile: env.TOKEN_QUOTA_MODELS_FILE || "",
  };
}
const modelFields = new Set([
  "reasoning",
  "attachment",
  "temperature",
  "tool_call",
  "modalities",
  "interleaved",
  "variants",
]);
const secretFields = new Set([
  "apikey",
  "api_key",
  "authorization",
  "cookie",
  "headers",
  "baseurl",
  "secret",
  "password",
]);
function safeMetadata(value) {
  if (value === null || typeof value !== "object") return true;
  if (Array.isArray(value)) return value.every(safeMetadata);
  return Object.entries(value).every(
    ([key, item]) => !secretFields.has(key.toLowerCase()) && safeMetadata(item),
  );
}
export async function loadQuotaModels(file, options = {}) {
  const { models } = await loadQuotaDocument(file, options);
  return models;
}
export async function loadQuotaDocument(file, options = {}) {
  let document;
  try {
    document = JSON.parse(await readFile(file, "utf8"));
  } catch {
    throw new HttpError(
      503,
      t("Platform model configuration is unavailable.", "平台模型配置不可用"),
    );
  }
  validateQuotaModels(document, options);
  return {
    models: document.models,
    opencodeFreeModels: Array.isArray(document.opencodeFreeModels)
      ? document.opencodeFreeModels
      : [],
    discoverDefaultModel:
      typeof document.discoverDefaultModel === "string" &&
      document.discoverDefaultModel.trim()
        ? document.discoverDefaultModel.trim()
        : null,
    trackingEmbeddingModel:
      typeof document.trackingEmbeddingModel === "string" &&
      document.trackingEmbeddingModel.trim()
        ? document.trackingEmbeddingModel.trim()
        : null,
    trackingFastModel:
      typeof document.trackingFastModel === "string" &&
      document.trackingFastModel.trim()
        ? document.trackingFastModel.trim()
        : null,
    trackingReasoningModel:
      typeof document.trackingReasoningModel === "string" &&
      document.trackingReasoningModel.trim()
        ? document.trackingReasoningModel.trim()
        : null,
  };
}
export function validateQuotaModels(document, { allowEmpty = false } = {}) {
  check(
    Array.isArray(document.models) &&
      (allowEmpty ? document.models.length >= 0 : document.models.length > 0) &&
      document.models.length <= 100,
    503,
    t("Invalid platform model list.", "平台模型列表无效"),
  );
  const seen = new Set();
  for (const model of document.models) {
    check(
      model &&
        typeof model.id === "string" &&
        /^[a-zA-Z0-9_.:-]{1,100}$/.test(model.id) &&
        !["__proto__", "prototype", "constructor"].includes(model.id) &&
        !seen.has(model.id),
      503,
      t("Invalid or duplicate model alias.", "模型别名无效或重复"),
    );
    seen.add(model.id);
    check(
      !model.providerId ||
        (/^[a-zA-Z0-9_-]{1,100}$/.test(model.providerId) &&
          !["__proto__", "prototype", "constructor"].includes(
            model.providerId,
          )),
      503,
      t("Invalid model provider ID.", "模型供应商标识无效"),
    );
    if (model.opencode !== undefined) {
      check(
        model.opencode &&
          typeof model.opencode === "object" &&
          !Array.isArray(model.opencode) &&
          Object.keys(model.opencode).every((k) => modelFields.has(k)) &&
          JSON.stringify(model.opencode).length <= 32768 &&
          safeMetadata(model.opencode),
        503,
        t(
          "Invalid public model capability configuration or contains authentication fields.",
          "公开模型能力配置无效或包含认证字段",
        ),
      );
      for (const key of ["reasoning", "attachment", "temperature", "tool_call"])
        check(
          model.opencode[key] === undefined ||
            typeof model.opencode[key] === "boolean",
          503,
          t("Invalid model capability format.", "模型能力格式无效"),
        );
    }
    if (model.headers !== undefined)
      check(
        model.headers &&
          typeof model.headers === "object" &&
          !Array.isArray(model.headers) &&
          Object.entries(model.headers).every(
            ([key, value]) =>
              /^[a-zA-Z0-9!#$%&'*+.^_`|~-]+$/.test(key) &&
              ![
                "authorization",
                "host",
                "cookie",
                "proxy-authorization",
                "content-length",
                "content-type",
                "connection",
                "transfer-encoding",
                "x-client-request-id",
              ].includes(key.toLowerCase()) &&
              typeof value === "string" &&
              value.length <= 2048 &&
              !/[\r\n]/.test(value),
          ),
        503,
        t(
          "Invalid provider request header configuration.",
          "供应商请求头配置无效",
        ),
      );

    check(
      typeof model.model === "string" &&
        model.model.length > 0 &&
        model.model.length <= 200 &&
        typeof model.apiKey === "string" &&
        model.apiKey.length > 0 &&
        !/[\r\n]/.test(model.apiKey),
      503,
      t("Invalid model authentication configuration.", "模型认证配置无效"),
    );
    let url;
    try {
      url = new URL(model.baseUrl);
    } catch {
      throw new HttpError(503, t("Invalid model URL.", "模型地址无效"));
    }
    check(
      ["https:", "http:"].includes(url.protocol) &&
        !url.username &&
        !url.password &&
        !url.search &&
        !url.hash,
      503,
      t("Invalid model URL.", "模型地址无效"),
    );
    check(
      Number.isSafeInteger(model.contextTokens) &&
        model.contextTokens > 0 &&
        model.contextTokens <= 10000000 &&
        Number.isSafeInteger(model.maxOutputTokens) &&
        model.maxOutputTokens > 0 &&
        model.maxOutputTokens <= model.contextTokens,
      503,
      t(
        "Configure trusted model context and output limits.",
        "请配置可信的模型上下文和输出上限",
      ),
    );
    check(
      !model.outputParameter ||
        ["max_tokens", "max_completion_tokens"].includes(model.outputParameter),
      503,
      t("Invalid output limit field.", "输出上限字段无效"),
    );
  }
  if (document.providers !== undefined) {
    check(
      document.providers &&
        typeof document.providers === "object" &&
        !Array.isArray(document.providers),
      503,
      t("Invalid provider configuration.", "供应商配置无效"),
    );
    for (const [providerId, provider] of Object.entries(document.providers)) {
      check(
        /^[a-zA-Z0-9_-]{1,100}$/.test(providerId) &&
          !["__proto__", "prototype", "constructor"].includes(providerId) &&
          provider &&
          typeof provider === "object" &&
          !Array.isArray(provider),
        503,
        t("Invalid model provider ID.", "模型供应商标识无效"),
      );
      check(
        typeof provider.apiKey === "string" &&
          provider.apiKey.length > 0 &&
          !/[\r\n]/.test(provider.apiKey),
        503,
        t("Invalid model authentication configuration.", "模型认证配置无效"),
      );
      let url;
      try {
        url = new URL(provider.baseUrl);
      } catch {
        throw new HttpError(503, t("Invalid model URL.", "模型地址无效"));
      }
      check(
        ["https:", "http:"].includes(url.protocol) &&
          !url.username &&
          !url.password &&
          !url.search &&
          !url.hash,
        503,
        t("Invalid model URL.", "模型地址无效"),
      );
      if (provider.discoveredModels !== undefined)
        check(
          Array.isArray(provider.discoveredModels) &&
            provider.discoveredModels.length <= 200 &&
            provider.discoveredModels.every(
              (m) =>
                typeof m === "string" &&
                m.length > 0 &&
                m.length <= 200 &&
                !/[\x00-\x1f{}]/.test(m),
            ),
          503,
          t("Invalid probed model list.", "探测模型列表无效"),
        );
    }
  }
  if (document.opencodeFreeModels !== undefined) {
    check(
      Array.isArray(document.opencodeFreeModels) &&
        document.opencodeFreeModels.length <= 100 &&
        document.opencodeFreeModels.every(
          (id) =>
            typeof id === "string" &&
            /^[a-zA-Z0-9_.:-]{1,120}$/.test(id) &&
            !["__proto__", "prototype", "constructor"].includes(id),
        ),
      503,
      t("Invalid built-in free model list.", "内置免费模型列表无效"),
    );
  }
  if (document.availableOpenCodeFreeModels !== undefined) {
    check(
      Array.isArray(document.availableOpenCodeFreeModels) &&
        document.availableOpenCodeFreeModels.length <= 200 &&
        document.availableOpenCodeFreeModels.every(
          (item) =>
            item &&
            typeof item === "object" &&
            typeof item.id === "string" &&
            /^[a-zA-Z0-9_.:-]{1,120}$/.test(item.id) &&
            typeof item.name === "string" &&
            item.name.length > 0 &&
            item.name.length <= 200,
        ),
      503,
      t(
        "Invalid built-in free model catalog cache.",
        "内置免费模型目录缓存无效",
      ),
    );
  }
  for (const [field, label] of [
    [
      "discoverDefaultModel",
      t(
        "Invalid Paper Discovery default model configuration.",
        "论文发现默认模型配置无效",
      ),
    ],
    [
      "trackingEmbeddingModel",
      t(
        "Invalid Paper Tracking embedding model configuration.",
        "论文追踪 Embedding 模型配置无效",
      ),
    ],
    [
      "trackingFastModel",
      t(
        "Invalid Paper Tracking L2 screening model configuration.",
        "论文追踪 L2 初筛模型配置无效",
      ),
    ],
    [
      "trackingReasoningModel",
      t(
        "Invalid Paper Tracking L3 selection model configuration.",
        "论文追踪 L3 终选模型配置无效",
      ),
    ],
  ]) {
    if (document[field] !== undefined && document[field] !== null) {
      check(typeof document[field] === "string", 503, label);
      const ref = document[field].trim();
      const parts = ref.split("/");
      check(
        parts.length === 2 &&
          /^[a-zA-Z0-9_-]{1,100}$/.test(parts[0]) &&
          /^[a-zA-Z0-9_.:-]{1,120}$/.test(parts[1]) &&
          !parts.some((p) =>
            ["__proto__", "prototype", "constructor"].includes(p),
          ),
        503,
        label,
      );
    }
  }
  return document.models;
}
export function nativeUsage(value) {
  const usage = value?.usage;
  const input = usage?.prompt_tokens,
    output = usage?.completion_tokens;
  if (
    !Number.isSafeInteger(input) ||
    input < 0 ||
    !Number.isSafeInteger(output) ||
    output < 0 ||
    !Number.isSafeInteger(input + output)
  )
    return null;
  if (usage.total_tokens !== undefined && usage.total_tokens !== input + output)
    return null;
  // Cached input and reasoning output are already included by this protocol.
  return input + output;
}
export function publicModelConfig(
  models,
  base,
  secret,
  opencodeFreeModels = [],
  discoverDefaultModel = null,
) {
  const groups = new Map();
  for (const model of models) {
    const id = model.providerId || "mobilesci";
    if (!groups.has(id))
      groups.set(id, {
        name: model.providerName || t("Platform quota model", "平台额度模型"),
        npm: "@ai-sdk/openai-compatible",
        options: {
          baseURL: `${base.replace(/\/$/, "")}/api/platform/model-gateway/v1`,
          apiKey: secret,
        },
        whitelist: [],
        models: {},
      });
    const group = groups.get(id);
    group.whitelist.push(model.id);
    group.models[model.id] = {
      ...structuredClone(model.opencode || {}),
      name: model.name || model.id,
      provider: {
        npm: "@ai-sdk/openai-compatible",
        api: `${base.replace(/\/$/, "")}/api/platform/model-gateway/v1`,
      },
      limit: { context: model.contextTokens, output: model.maxOutputTokens },
    };
  }
  if (
    Array.isArray(opencodeFreeModels) &&
    opencodeFreeModels.length > 0 &&
    !groups.has("opencode")
  ) {
    groups.set("opencode", {
      whitelist: [...opencodeFreeModels],
    });
  }
  const selected =
    models.length > 0
      ? `${models[0].providerId || "mobilesci"}/${models[0].id}`
      : `opencode/${opencodeFreeModels[0]}`;
  const validDiscoverDefault =
    typeof discoverDefaultModel === "string" &&
    discoverDefaultModel.trim().length > 0 &&
    (models.some(
      (m) => `${m.providerId || "mobilesci"}/${m.id}` === discoverDefaultModel,
    ) ||
      (Array.isArray(opencodeFreeModels) &&
        discoverDefaultModel.startsWith("opencode/") &&
        opencodeFreeModels.includes(
          discoverDefaultModel.slice("opencode/".length),
        )));
  return {
    enabled_providers: [...groups.keys()],
    model: selected,
    small_model: selected,
    discover_model: validDiscoverDefault ? discoverDefaultModel : selected,
    provider: Object.fromEntries(groups),
  };
}
export function allowsEofWithoutDone(model) {
  // Temporary model-specific compatibility for Jiutian jt236b (vLLM):
  // its SSE stream ends after the usage chunk without emitting "data: [DONE]".
  // Remove this helper and its call site together when jt236b is retired.
  return model?.id === "jt236b" || model?.model === "jt236b";
}

export function connectionNotEstablished(error) {
  const safe = new Set([
    "ENOTFOUND",
    "EAI_AGAIN",
    "ECONNREFUSED",
    "ENETUNREACH",
    "EHOSTUNREACH",
    "UND_ERR_CONNECT_TIMEOUT",
  ]);
  const cause = error?.cause;
  if (Array.isArray(cause?.errors) && cause.errors.length)
    return cause.errors.every((item) => safe.has(item?.code));
  return safe.has(cause?.code);
}

export function modelGateway({
  pool,
  quota,
  settings,
  limit,
  fetcher = fetch,
}) {
  async function identity(req) {
    check(
      !req.headers.origin,
      403,
      t(
        "Model gateway does not accept browser origins.",
        "模型网关不接受浏览器来源",
      ),
    );
    const match = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(
      req.headers.authorization || "",
    );
    check(
      match,
      401,
      t("Invalid model gateway credentials.", "模型网关凭据无效"),
    );
    const tokenHash = hash(match[1]);
    let row = (
      await pool.query(
        `SELECT r.workspace_id,p.user_id,NULL::uuid AS local_token_id FROM runners r JOIN personal_spaces p ON p.workspace_id=r.workspace_id JOIN platform_users u ON u.id=p.user_id WHERE r.token_hash=$1 AND r.expires_at>now() AND NOT u.disabled`,
        [tokenHash],
      )
    ).rows[0];
    if (!row) {
      row = (
        await pool.query(
          `SELECT t.workspace_id,t.user_id,t.id AS local_token_id FROM local_client_tokens t JOIN platform_users u ON u.id=t.user_id WHERE t.token_hash=$1 AND t.expires_at>now() AND NOT u.disabled AND u.deleted_at IS NULL`,
          [tokenHash],
        )
      ).rows[0];
      if (row?.local_token_id) {
        void pool
          .query(
            "UPDATE local_client_tokens SET last_used_at=now() WHERE id=$1",
            [row.local_token_id],
          )
          .catch(() => {});
      }
    }
    check(
      row,
      401,
      t("Model gateway credentials have expired.", "模型网关凭据已失效"),
    );
    return {
      workspace_id: row.workspace_id,
      user_id: row.user_id,
      secret: match[1],
    };
  }
  return async function handle(req, res, path) {
    const configPath = "/api/platform/runner/model-config";
    const prefix = "/api/platform/model-gateway/v1";
    if (path !== configPath && !path.startsWith(prefix + "/")) return false;
    check(
      settings.enabled,
      404,
      t(
        "Token quota model gateway is not enabled.",
        "Token 配额模型网关未启用",
      ),
    );
    const user = await identity(req);
    await limit(`model-gateway:${user.user_id}`, 120, 60);
    const { models, opencodeFreeModels, discoverDefaultModel } =
      await loadQuotaDocument(settings.modelsFile);
    const send = (value) => {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(value));
    };
    if (path === configPath && req.method === "GET") {
      send(
        publicModelConfig(
          models,
          "",
          user.secret,
          opencodeFreeModels,
          discoverDefaultModel,
        ),
      );
      return true;
    }
    if (path === prefix + "/models" && req.method === "GET") {
      send({
        object: "list",
        data: models.map((m) => ({
          id: m.id,
          object: "model",
          owned_by: "mobilesci",
        })),
      });
      return true;
    }
    check(
      path === prefix + "/chat/completions" && req.method === "POST",
      404,
      t("Unsupported model API.", "不支持的模型接口"),
    );
    check(
      req.headers["content-type"]?.split(";")[0] === "application/json",
      415,
    );
    let input;
    try {
      input = JSON.parse((await body(req, MAX_BODY)).toString());
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(
        400,
        t("Invalid model request JSON.", "模型请求 JSON 无效"),
      );
    }
    check(input && typeof input === "object" && !Array.isArray(input), 400);
    const model = models.find((m) => m.id === input.model);
    check(model, 400, t("This model is not available.", "该模型未开放"));
    check(
      Array.isArray(input.messages) && input.messages.length > 0,
      400,
      t("Invalid message list.", "消息列表无效"),
    );
    if (input.messages.length > 1000) {
      throw new HttpError(
        400,
        "This model's maximum context length was exceeded. Please reduce the length of the messages.",
        {
          code: "context_length_exceeded",
          type: "invalid_request_error",
        },
      );
    }
    check(
      input.messages.every(
        (m) =>
          m &&
          typeof m.role === "string" &&
          (typeof m.content === "string" ||
            m.content === null ||
            (Array.isArray(m.content) &&
              m.content.every(
                (c) =>
                  c &&
                  typeof c === "object" &&
                  !Array.isArray(c) &&
                  typeof c.type === "string",
              ))) &&
          !("audio" in m),
      ),
      400,
      t("Invalid model message content format.", "模型消息内容格式无效"),
    );
    check(
      input.stream === undefined || typeof input.stream === "boolean",
      400,
      t("Invalid stream format.", "stream 格式无效"),
    );
    check(
      input.n === undefined || input.n === 1,
      400,
      t("Only a single response (n=1) is supported.", "仅支持单个响应"),
    );
    const requested =
      input.max_completion_tokens ?? input.max_tokens ?? model.maxOutputTokens;
    tokenInteger(requested);
    check(
      requested > 0 && requested <= model.maxOutputTokens,
      400,
      t(
        "Requested output limit exceeds the model configuration.",
        "请求输出上限超过模型配置",
      ),
    );
    // Reserve a conservative bound, not an untrusted client token estimate.
    // The configured provider must enforce its advertised context/output limits.
    const reserved = model.contextTokens + requested;
    const request = await quota.reserve(
      user.user_id,
      user.workspace_id,
      model.id,
      reserved,
    );
    res.setHeader("x-token-quota-request-id", request);
    const abort = new AbortController();
    const close = () => {
      if (!res.writableEnded) abort.abort();
    };
    res.on("close", close);
    let settled = false;
    try {
      const payload = {};
      for (const key of [
        "messages",
        "tools",
        "tool_choice",
        "temperature",
        "top_p",
        "response_format",
        "parallel_tool_calls",
        "stop",
        "seed",
        "thinking",
        "reasoning_effort",
        "reasoning",
        "enable_thinking",
      ])
        if (input[key] !== undefined) payload[key] = input[key];
      payload.model = model.model;
      payload[model.outputParameter || "max_tokens"] = requested;
      payload.stream = !!input.stream;
      if (payload.stream) payload.stream_options = { include_usage: true };
      const headers = new Headers(model.headers || {});
      headers.set("authorization", `Bearer ${model.apiKey}`);
      headers.set("content-type", "application/json");
      headers.set("x-client-request-id", request);
      if (!headers.has("user-agent"))
        headers.set(
          "user-agent",
          req.headers["user-agent"] || "MobileSci-Quota",
        );
      const upstream = await fetcher(
        `${model.baseUrl.replace(/\/$/, "")}/chat/completions`,
        {
          method: "POST",
          redirect: "error",
          headers,
          body: JSON.stringify(payload),
          signal: AbortSignal.any([
            abort.signal,
            AbortSignal.timeout(
              Number(process.env.MODEL_GATEWAY_TIMEOUT_MS) || 960000,
            ),
          ]),
        },
      ).catch(async (error) => {
        // These errors prove that no upstream connection was established.
        // Resets, body/header timeouts and client cancellation do not.
        if (connectionNotEstablished(error)) {
          await quota.settle(request, 0, null, "connection_not_established");
          settled = true;
        }
        console.warn(
          "Model gateway connection failed",
          JSON.stringify({
            request,
            model: model.id,
            code: error?.cause?.code || "unknown",
            connected: settled ? false : "unconfirmed",
          }),
        );
        throw new HttpError(
          424,
          settled
            ? t(
                `Model connection was not established; this reservation has been released. Please try again later. Request ID: ${request}`,
                `模型连接未建立，本次预占已释放。请稍后重试。请求标识：${request}`,
              )
            : t(
                `Model connection was interrupted; usage is pending confirmation. Do not retry repeatedly. Request ID: ${request}`,
                `模型连接中断，用量待确认，请勿连续重试。请求标识：${request}`,
              ),
        );
      });
      await quota.upstream(
        request,
        upstream.headers.get("x-request-id") ||
          upstream.headers.get("request-id"),
      );
      if (!upstream.ok) {
        const rejectionText = [400, 413, 422].includes(upstream.status)
          ? await readBoundedText(upstream.body, 16 * 1024)
          : (await upstream.body?.cancel(), "");
        if ([400, 401, 403, 404, 413, 422, 429].includes(upstream.status)) {
          await quota.settle(request, 0, null, "provider_rejected");
          settled = true;
        }
        const classified = classifyUpstreamRejection(
          upstream.status,
          rejectionText,
        );
        if (classified) {
          throw new HttpError(classified.status, classified.message, {
            code: classified.code,
            type: classified.type,
          });
        }
        throw new HttpError(
          424,
          t(
            "Upstream model rejected the request; contact an administrator and provide the quota request ID.",
            "上游模型拒绝请求，请联系管理员并提供配额请求标识",
          ),
        );
      }
      if (!payload.stream) {
        const chunks = [];
        let bytes = 0;
        for await (const chunk of upstream.body) {
          bytes += chunk.length;
          check(
            bytes <= 16 * 1024 * 1024,
            502,
            t("Model response is too large.", "模型响应过大"),
          );
          chunks.push(chunk);
        }
        let result;
        try {
          result = JSON.parse(Buffer.concat(chunks).toString());
        } catch {
          throw new HttpError(
            502,
            t("Invalid model response format.", "模型响应格式无效"),
          );
        }
        const used = nativeUsage(result);
        if (used !== null) {
          await quota.settle(request, used);
          settled = true;
        }
        send(result);
      } else {
        check(
          upstream.headers.get("content-type")?.startsWith("text/event-stream"),
          502,
          t("Invalid model stream format.", "模型流格式无效"),
        );
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-store",
        });
        const decoder = new TextDecoder();
        let buffer = "",
          used = null,
          done = false,
          invalid = false;
        upstreamChunks: for await (const chunk of upstream.body) {
          buffer += decoder.decode(chunk, { stream: true });
          check(
            buffer.length <= 1024 * 1024,
            502,
            t("Model stream event is too large.", "模型流事件过大"),
          );
          let split;
          while ((split = /\r?\n\r?\n/.exec(buffer))) {
            const frame = buffer.slice(0, split.index);
            buffer = buffer.slice(split.index + split[0].length);
            const data = frame
              .split(/\r?\n/)
              .filter((x) => x.startsWith("data:"))
              .map((x) => x.slice(5).trimStart())
              .join("\n");
            if (data === "[DONE]") {
              done = true;
              break upstreamChunks;
            }
            if (data) {
              try {
                const v = JSON.parse(data);
                if (v.usage) {
                  const n = nativeUsage(v);
                  if (n === null || (used !== null && n < used)) invalid = true;
                  else used = n;
                }
              } catch {
                invalid = true;
              }
            }
            if (!res.write(frame + "\n\n"))
              await once(res, "drain", { signal: abort.signal });
          }
        }
        if (
          !done &&
          allowsEofWithoutDone(model) &&
          !invalid &&
          used !== null &&
          buffer.trim() === ""
        ) {
          done = true;
        }
        if (done && !invalid && used !== null) {
          await quota.settle(request, used);
          settled = true;
        }
        if (done) res.write("data: [DONE]\n\n");
        res.end();
      }
      return true;
    } catch (error) {
      if (!settled && !res.headersSent && error.status !== 424)
        throw new HttpError(
          424,
          `模型请求未完成，用量待确认，请勿连续重试。请求标识：${request}`,
        );
      throw error;
    } finally {
      res.removeListener("close", close);
      if (!settled) await quota.pending(request, "usage_unconfirmed");
    }
  };
}
