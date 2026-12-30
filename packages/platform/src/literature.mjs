import { createHmac } from "node:crypto";
import { once } from "node:events";
import { localize, requestLocale } from "./i18n.mjs";
import { ensurePersonalSpace } from "./personal-spaces.mjs";
import {
  allowsEofWithoutDone,
  connectionNotEstablished,
  loadQuotaDocument,
  nativeUsage,
} from "./model-gateway.mjs";
import {
  browserSessionOrigin,
  check,
  HttpError,
  sameOrigin,
  SECURITY_HEADERS,
  workspaceOrigin,
} from "./security.mjs";
import { body } from "./tunnel.mjs";

const MAX_CHAT_MESSAGES = 20;
const MAX_CHAT_MESSAGE_CHARS = 16_000;
const MAX_CHAT_TOTAL_CHARS = 60_000;
const MAX_QUOTED_CHARS = 4_000;
const MAX_CONCURRENT_CHATS_PER_USER = 2;
const MAX_PROXY_JSON_BYTES = 2 * 1024 * 1024;
const ARXIV_OR_PAPER_ID_RE = /^[A-Za-z0-9._-]{2,80}$/;
const FILENAME_RE = /^[a-zA-Z0-9._-]+\.pdf$/;

export function signDeepXivHeaders(
  secret,
  { method, pathAndQuery, user = null, now = Date.now() },
) {
  const ts = String(now);
  const userId = user?.user_id ? String(user.user_id).trim() : "";
  const userNameB64 = user?.name
    ? Buffer.from(String(user.name), "utf8").toString("base64url")
    : "";
  const userRole = userId ? (user?.is_admin ? "admin" : "user") : "";
  const payload = [
    ts,
    method.toUpperCase(),
    pathAndQuery,
    userId,
    userNameB64,
    userRole,
  ].join("\n");
  const sig = createHmac("sha256", secret).update(payload).digest("hex");
  const headers = {
    "x-mobilesci-internal-ts": ts,
    "x-mobilesci-internal-sig": sig,
  };
  if (userId) {
    headers["x-mobilesci-internal-user-id"] = userId;
    headers["x-mobilesci-internal-user-name"] = userNameB64;
    headers["x-mobilesci-internal-user-role"] = userRole;
  }
  return headers;
}

export function validateChatPayload(raw, locale = "zh-CN") {
  check(
    raw && typeof raw === "object" && !Array.isArray(raw),
    400,
    localize(locale, "Invalid chat request body", "聊天请求体无效"),
  );
  const paperId = typeof raw.paperId === "string" ? raw.paperId.trim() : "";
  check(
    ARXIV_OR_PAPER_ID_RE.test(paperId),
    400,
    localize(locale, "Invalid paperId format", "paperId 格式无效"),
  );
  check(
    Array.isArray(raw.messages) &&
      raw.messages.length >= 1 &&
      raw.messages.length <= MAX_CHAT_MESSAGES,
    400,
    localize(
      locale,
      `Message count must be between 1 and ${MAX_CHAT_MESSAGES}`,
      `消息条数必须在 1 到 ${MAX_CHAT_MESSAGES} 之间`,
    ),
  );
  let totalChars = 0;
  const messages = [];
  for (const item of raw.messages) {
    check(
      item &&
        typeof item === "object" &&
        !Array.isArray(item) &&
        (item.role === "user" || item.role === "assistant") &&
        typeof item.content === "string",
      400,
      localize(locale, "Invalid message format.", "消息格式无效"),
    );
    const content = item.content.trim();
    check(
      content.length > 0 && content.length <= MAX_CHAT_MESSAGE_CHARS,
      400,
      localize(
        locale,
        `Each message must be non-empty and at most ${MAX_CHAT_MESSAGE_CHARS} characters`,
        `单条消息不能为空且不超过 ${MAX_CHAT_MESSAGE_CHARS} 字符`,
      ),
    );
    totalChars += content.length;
    check(
      totalChars <= MAX_CHAT_TOTAL_CHARS,
      400,
      localize(
        locale,
        "Conversation context is too long.",
        "对话上下文总长度超限",
      ),
    );
    messages.push({ role: item.role, content });
  }
  const quotedText =
    typeof raw.quotedText === "string"
      ? raw.quotedText.trim().slice(0, MAX_QUOTED_CHARS)
      : "";
  const model =
    typeof raw.model === "string" && raw.model.trim() ? raw.model.trim() : "";
  const paperTitle =
    typeof raw.paperTitle === "string"
      ? raw.paperTitle.trim().slice(0, 500)
      : "";
  const paperAbstract =
    typeof raw.paperAbstract === "string"
      ? raw.paperAbstract.trim().slice(0, 8_000)
      : "";
  return {
    paperId,
    messages,
    quotedText,
    model,
    paperTitle,
    paperAbstract,
  };
}

function buildLiteratureSystemPrompt(context, quotedText, locale = "en") {
  const isZh = locale === "zh-CN";
  const sections = [
    `You are MobileSci DeepXiv AI, an expert academic research assistant helping a researcher deeply understand a specific scientific paper.`,
    `**Paper ID**: ${context.id}`,
    `**Paper Title**: ${context.title}`,
  ];
  if (context.abstract) {
    sections.push(`**Abstract**:\n${context.abstract}`);
  }
  if (context.blogSectionsText) {
    sections.push(
      `**Structured Paper Overview**:\n${context.blogSectionsText}`,
    );
  }
  if (context.pdfExcerpt) {
    sections.push(`**Extracted Paper Excerpts**:\n${context.pdfExcerpt}`);
  }
  if (quotedText) {
    sections.push(`**User-Selected Excerpt**:\n"""\n${quotedText}\n"""`);
  }
  const defaultLangClause = isZh
    ? "defaulting to clear academic Chinese when asked in Chinese"
    : "defaulting to clear academic English unless the user asks in another language";
  sections.push(
    `Instructions:
1. Ground your explanation strictly in the paper's actual claims, methods, equations, figures, and tables.
2. When citing specific parts, use concise references like [Sec X.X], [Page N], [Fig X], [Eq X], or [Table X].
3. Support LaTeX math using $...$ for inline and $$...$$ for display formulas.
4. Answer in the same language as the user's question (${defaultLangClause}).
5. If a detail is absent from the provided excerpts, state clearly what is missing rather than fabricating results.`,
  );
  return sections.join("\n\n");
}

function parseLiteratureRoute(suffix, locale = "zh-CN") {
  if (suffix === "" || suffix === "/") return { kind: "unknown" };
  if (suffix === "/status") return { kind: "status" };
  if (suffix === "/chat") return { kind: "chat" };
  if (suffix === "/papers")
    return { kind: "proxy", internalPath: "/internal/papers", auth: "soft" };
  if (suffix === "/library")
    return {
      kind: "proxy",
      internalPath: "/internal/library",
      auth: "required",
    };
  if (suffix === "/notes")
    return { kind: "proxy", internalPath: "/internal/notes", auth: "required" };
  if (suffix === "/comments")
    return {
      kind: "proxy",
      internalPath: "/internal/comments",
      auth: "write-only",
    };
  if (suffix === "/researchers")
    return {
      kind: "proxy",
      internalPath: "/internal/researchers",
      auth: "soft",
    };
  if (suffix === "/profile")
    return {
      kind: "proxy",
      internalPath: "/internal/profile",
      auth: "required",
    };

  const assetMatch = /^\/assets\/([^/]+)$/.exec(suffix);
  if (assetMatch) {
    const filename = decodeURIComponent(assetMatch[1]);
    check(
      FILENAME_RE.test(filename),
      400,
      localize(locale, "Invalid PDF filename", "无效的 PDF 文件名"),
    );
    return {
      kind: "stream",
      internalPath: `/internal/assets/${encodeURIComponent(filename)}`,
      auth: "soft",
    };
  }

  const pdfMatch = /^\/papers\/([^/]+)\/pdf$/.exec(suffix);
  if (pdfMatch) {
    const paperId = decodeURIComponent(pdfMatch[1]);
    check(
      ARXIV_OR_PAPER_ID_RE.test(paperId),
      400,
      localize(locale, "Invalid paper ID", "无效的论文 ID"),
    );
    return {
      kind: "stream",
      internalPath: `/internal/papers/${encodeURIComponent(paperId)}/pdf`,
      auth: "soft",
    };
  }

  const danmakuMatch = /^\/papers\/([^/]+)\/danmaku$/.exec(suffix);
  if (danmakuMatch) {
    const paperId = decodeURIComponent(danmakuMatch[1]);
    check(
      ARXIV_OR_PAPER_ID_RE.test(paperId),
      400,
      localize(locale, "Invalid paper ID", "无效的论文 ID"),
    );
    return {
      kind: "proxy",
      internalPath: `/internal/papers/${encodeURIComponent(paperId)}/danmaku`,
      auth: "write-only",
    };
  }

  const ingestMatch = /^\/papers\/([^/]+)\/ingest$/.exec(suffix);
  if (ingestMatch) {
    const paperId = decodeURIComponent(ingestMatch[1]);
    check(
      ARXIV_OR_PAPER_ID_RE.test(paperId),
      400,
      localize(locale, "Invalid paper ID", "无效的论文 ID"),
    );
    return {
      kind: "proxy",
      internalPath: `/internal/papers/${encodeURIComponent(paperId)}/ingest`,
      auth: "required",
    };
  }

  const paperMatch = /^\/papers\/([^/]+)$/.exec(suffix);
  if (paperMatch) {
    const paperId = decodeURIComponent(paperMatch[1]);
    check(
      ARXIV_OR_PAPER_ID_RE.test(paperId),
      400,
      localize(locale, "Invalid paper ID", "无效的论文 ID"),
    );
    return {
      kind: "proxy",
      internalPath: `/internal/papers/${encodeURIComponent(paperId)}`,
      auth: "soft",
    };
  }

  return { kind: "unknown" };
}

export function literatureRoutes({
  config,
  pool,
  session,
  quota,
  limit,
  json,
  fetcher = fetch,
}) {
  const activeChatsByUser = new Map();

  function requireConfigured(locale = "zh-CN") {
    check(
      config.literatureApi,
      503,
      localize(
        locale,
        "Literature reading service is not configured",
        "文献精读服务未配置",
      ),
    );
    return config.literatureApi;
  }

  async function resolveChatCatalog(locale = "en") {
    if (config.tokenQuota?.enabled && config.tokenQuota.modelsFile) {
      try {
        const doc = await loadQuotaDocument(config.tokenQuota.modelsFile, {
          allowEmpty: true,
        });
        const models = doc.models.map((m) => ({
          id: m.id,
          name: m.name || m.id,
          providerName:
            m.providerName ||
            localize(locale, "Platform quota model", "平台额度模型"),
        }));
        const defaultFromDiscover = doc.discoverDefaultModel
          ? doc.discoverDefaultModel.split("/").slice(1).join("/")
          : null;
        const defaultChatModel =
          (defaultFromDiscover &&
            models.some((m) => m.id === defaultFromDiscover) &&
            defaultFromDiscover) ||
          models[0]?.id ||
          null;
        return {
          quotaEnabled: true,
          chatModels: models,
          defaultChatModel,
          rawModels: doc.models,
        };
      } catch {
        return {
          quotaEnabled: true,
          chatModels: [],
          defaultChatModel: null,
          rawModels: [],
        };
      }
    }
    const fallbackKey =
      process.env.LITERATURE_CHAT_API_KEY || process.env.QWEN_API_KEY || "";
    const fallbackModel =
      process.env.LITERATURE_CHAT_MODEL ||
      process.env.QWEN_MODEL ||
      "qwen3.7-max";
    return {
      quotaEnabled: false,
      chatModels: fallbackKey
        ? [
            {
              id: fallbackModel,
              name: fallbackModel,
              providerName: localize(locale, "Default model", "默认模型"),
            },
          ]
        : [],
      defaultChatModel: fallbackKey ? fallbackModel : null,
      rawModels: [],
    };
  }

  async function callDeepXiv(
    method,
    internalPathWithQuery,
    {
      user = null,
      reqBody = null,
      headers = {},
      locale = null,
      signal = undefined,
      timeoutMs = 20_000,
    },
  ) {
    const api = requireConfigured(locale);
    const signed = signDeepXivHeaders(api.secret, {
      method,
      pathAndQuery: internalPathWithQuery,
      user,
    });
    const extra = locale ? { "x-orx-locale": locale } : {};
    const fetchHeaders = new Headers({ ...headers, ...extra, ...signed });
    const url = `${api.origin}${internalPathWithQuery}`;
    const combinedSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs);
    return fetcher(url, {
      method,
      headers: fetchHeaders,
      body: reqBody,
      redirect: "error",
      signal: combinedSignal,
    });
  }

  async function handleStatus(res, locale = "zh-CN") {
    const catalog = await resolveChatCatalog(locale);
    if (!config.literatureApi) {
      json(res, {
        connected: false,
        mode: "native",
        quotaEnabled: catalog.quotaEnabled,
        chatModels: catalog.chatModels,
        defaultChatModel: catalog.defaultChatModel,
        message: localize(
          locale,
          "Literature reading service is not configured",
          "文献精读服务未配置",
        ),
      });
      return true;
    }
    try {
      const upstream = await fetcher(`${config.literatureApi.origin}/healthz`, {
        method: "GET",
        redirect: "error",
        signal: AbortSignal.timeout(3_000),
      });
      const connected = upstream.ok;
      json(res, {
        connected,
        mode: "native",
        quotaEnabled: catalog.quotaEnabled,
        chatModels: catalog.chatModels,
        defaultChatModel: catalog.defaultChatModel,
        message: connected
          ? localize(
              locale,
              "Literature reading service connected",
              "文献精读服务已连接",
            )
          : localize(
              locale,
              "Literature reading service is temporarily unavailable",
              "文献精读服务暂不可用",
            ),
      });
      return true;
    } catch {
      json(res, {
        connected: false,
        mode: "native",
        quotaEnabled: catalog.quotaEnabled,
        chatModels: catalog.chatModels,
        defaultChatModel: catalog.defaultChatModel,
        message: localize(
          locale,
          "Unable to reach literature reading service",
          "无法连接文献精读服务",
        ),
      });
      return true;
    }
  }

  async function handleStreamProxy(
    req,
    res,
    internalPathWithQuery,
    user,
    locale = "zh-CN",
  ) {
    check(req.method === "GET" || req.method === "HEAD", 405);
    const forwardHeaders = {};
    for (const key of [
      "range",
      "if-range",
      "if-none-match",
      "if-modified-since",
    ]) {
      if (typeof req.headers[key] === "string" && req.headers[key]) {
        forwardHeaders[key] = req.headers[key];
      }
    }
    const abort = new AbortController();
    res.once("close", () => {
      if (!res.writableEnded) abort.abort();
    });
    let upstream;
    try {
      upstream = await callDeepXiv(req.method, internalPathWithQuery, {
        user,
        headers: forwardHeaders,
        locale,
        signal: abort.signal,
        timeoutMs: 45_000,
      });
    } catch {
      throw new HttpError(
        502,
        localize(
          locale,
          "Literature PDF service is temporarily unavailable",
          "文献 PDF 服务暂不可用",
        ),
      );
    }

    const outHeaders = { ...SECURITY_HEADERS };
    for (const key of [
      "content-type",
      "content-length",
      "content-range",
      "accept-ranges",
      "content-disposition",
      "cache-control",
      "etag",
      "last-modified",
    ]) {
      const val = upstream.headers.get(key);
      if (val) outHeaders[key] = val;
    }
    res.writeHead(upstream.status, outHeaders);
    if (req.method === "HEAD" || !upstream.body) {
      res.end();
      return true;
    }
    try {
      for await (const chunk of upstream.body) {
        if (abort.signal.aborted || res.destroyed) break;
        if (!res.write(chunk)) {
          await once(res, "drain", { signal: abort.signal });
        }
      }
      if (!res.writableEnded) res.end();
    } catch {
      if (!res.writableEnded) res.destroy();
    }
    return true;
  }

  async function handleJsonProxy(
    req,
    res,
    internalPathWithQuery,
    user,
    locale = "zh-CN",
  ) {
    check(
      ["GET", "POST", "PATCH", "DELETE"].includes(req.method),
      405,
      localize(locale, "Unsupported request method", "不支持的请求方法"),
    );
    let rawBody = null;
    const headers = {};
    if (req.method === "POST" || req.method === "PATCH") {
      rawBody = await body(req, MAX_PROXY_JSON_BYTES);
      if (rawBody.length > 0) {
        headers["content-type"] = "application/json";
      }
    }
    const abort = new AbortController();
    res.once("close", () => {
      if (!res.writableEnded) abort.abort();
    });
    let upstream;
    try {
      upstream = await callDeepXiv(req.method, internalPathWithQuery, {
        user,
        reqBody: rawBody && rawBody.length > 0 ? rawBody : undefined,
        headers,
        locale,
        signal: abort.signal,
        timeoutMs: 25_000,
      });
    } catch {
      throw new HttpError(
        502,
        localize(
          locale,
          "Literature reading service is temporarily unavailable. Please try again later.",
          "文献精读服务暂不可用，请稍后重试",
        ),
      );
    }

    const payload = Buffer.from(await upstream.arrayBuffer());
    res.writeHead(upstream.status, {
      ...SECURITY_HEADERS,
      "content-type":
        upstream.headers.get("content-type") ||
        "application/json; charset=utf-8",
      "content-length": payload.length,
      "cache-control": "no-store",
    });
    res.end(payload);
    return true;
  }

  async function handleChat(req, res, user, locale = "zh-CN") {
    check(
      req.method === "POST",
      405,
      localize(locale, "Only POST is supported", "仅支持 POST"),
    );
    check(
      req.headers["content-type"]?.split(";")[0] === "application/json",
      415,
      localize(
        locale,
        "Only application/json is supported",
        "仅支持 application/json",
      ),
    );
    await limit(`lit-chat:${user.user_id}`, 30, 60);

    const inFlight = activeChatsByUser.get(user.user_id) || 0;
    check(
      inFlight < MAX_CONCURRENT_CHATS_PER_USER,
      429,
      localize(
        locale,
        "You already have a paper Q&A session in progress. Please try again shortly.",
        "您当前有正在进行的论文问答，请稍候再试",
      ),
    );

    let parsed;
    try {
      parsed = JSON.parse(
        (await body(req, MAX_CHAT_TOTAL_CHARS * 2 + 16_384)).toString("utf8"),
      );
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(
        400,
        localize(locale, "Invalid JSON payload", "JSON 格式无效"),
      );
    }
    const payload = validateChatPayload(parsed, locale);

    const catalog = await resolveChatCatalog(locale);
    const quotaMode = catalog.quotaEnabled;
    let selectedModel = null;
    let fallbackBaseUrl = "";
    let fallbackApiKey = "";
    let fallbackModelId = "";

    if (quotaMode) {
      const targetId = payload.model || catalog.defaultChatModel;
      selectedModel = catalog.rawModels.find((m) => m.id === targetId);
      check(
        selectedModel,
        400,
        localize(
          locale,
          "Selected model is not available, or the platform has not configured any model.",
          "所选模型未开放或平台尚未配置模型",
        ),
      );
    } else {
      fallbackApiKey =
        process.env.LITERATURE_CHAT_API_KEY || process.env.QWEN_API_KEY || "";
      fallbackBaseUrl =
        process.env.LITERATURE_CHAT_BASE_URL ||
        process.env.QWEN_BASE_URL ||
        "https://dashscope.aliyuncs.com/compatible-mode/v1";
      fallbackModelId =
        payload.model ||
        process.env.LITERATURE_CHAT_MODEL ||
        process.env.QWEN_MODEL ||
        "qwen3.7-max";
      check(
        fallbackApiKey,
        503,
        localize(
          locale,
          "No paper Q&A model is configured in this environment.",
          "当前环境未配置论文问答模型",
        ),
      );
    }

    // Fetch grounded context from DeepXiv API (best-effort fallback to client hints)
    let context = {
      id: payload.paperId,
      title: payload.paperTitle || `arXiv:${payload.paperId}`,
      abstract: payload.paperAbstract || "",
      blogSectionsText: undefined,
      pdfExcerpt: undefined,
    };
    if (config.literatureApi) {
      try {
        const qs = new URLSearchParams();
        if (payload.paperTitle) qs.set("title", payload.paperTitle);
        if (payload.paperAbstract)
          qs.set("abstract", payload.paperAbstract.slice(0, 2000));
        const queryStr = qs.toString() ? `?${qs.toString()}` : "";
        const ctxRes = await callDeepXiv(
          "GET",
          `/internal/papers/${encodeURIComponent(payload.paperId)}/context${queryStr}`,
          { user, locale, timeoutMs: 10_000 },
        );
        if (ctxRes.ok) {
          const fetched = await ctxRes.json();
          if (fetched && typeof fetched.title === "string") {
            context = fetched;
          }
        }
      } catch {
        // Non-fatal: continue with title/abstract hints.
      }
    }

    const systemPrompt = buildLiteratureSystemPrompt(
      context,
      payload.quotedText,
      locale,
    );
    const llmMessages = [
      { role: "system", content: systemPrompt },
      ...payload.messages,
    ];

    activeChatsByUser.set(user.user_id, inFlight + 1);
    const abort = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) abort.abort();
    };
    res.on("close", onClose);

    let quotaRequestId = null;
    let settled = false;
    try {
      let upstreamUrl;
      let upstreamHeaders;
      let upstreamBody;

      if (quotaMode && selectedModel) {
        const workspaceId =
          user.workspace_id || (await ensurePersonalSpace(pool, user.user_id));
        const maxOut = Math.min(4096, selectedModel.maxOutputTokens);
        const reserved = selectedModel.contextTokens + maxOut;
        quotaRequestId = await quota.reserve(
          user.user_id,
          workspaceId,
          selectedModel.id,
          reserved,
        );
        res.setHeader("x-token-quota-request-id", quotaRequestId);
        upstreamUrl = `${selectedModel.baseUrl.replace(/\/$/, "")}/chat/completions`;
        upstreamHeaders = new Headers(selectedModel.headers || {});
        upstreamHeaders.set("authorization", `Bearer ${selectedModel.apiKey}`);
        upstreamHeaders.set("content-type", "application/json");
        upstreamHeaders.set("x-client-request-id", quotaRequestId);
        if (!upstreamHeaders.has("user-agent")) {
          upstreamHeaders.set("user-agent", "MobileSci-LiteratureChat");
        }
        const reqPayload = {
          model: selectedModel.model,
          messages: llmMessages,
          temperature: 0.4,
          stream: true,
          stream_options: { include_usage: true },
        };
        reqPayload[selectedModel.outputParameter || "max_tokens"] = maxOut;
        upstreamBody = JSON.stringify(reqPayload);
      } else {
        upstreamUrl = `${fallbackBaseUrl.replace(/\/$/, "")}/chat/completions`;
        upstreamHeaders = new Headers({
          authorization: `Bearer ${fallbackApiKey}`,
          "content-type": "application/json",
          "user-agent": "MobileSci-LiteratureChat",
        });
        upstreamBody = JSON.stringify({
          model: fallbackModelId,
          messages: llmMessages,
          temperature: 0.4,
          max_tokens: 4096,
          stream: true,
        });
      }

      const upstream = await fetcher(upstreamUrl, {
        method: "POST",
        redirect: "error",
        headers: upstreamHeaders,
        body: upstreamBody,
        signal: AbortSignal.any([abort.signal, AbortSignal.timeout(180_000)]),
      }).catch(async (error) => {
        if (quotaRequestId && connectionNotEstablished(error)) {
          await quota.settle(
            quotaRequestId,
            0,
            null,
            "connection_not_established",
          );
          settled = true;
        }
        throw new HttpError(
          quotaMode ? 424 : 502,
          quotaRequestId
            ? settled
              ? localize(
                  locale,
                  `Model connection was not established; this reservation has been released. Please try again later. Request ID: ${quotaRequestId}`,
                  `模型连接未建立，本次预占已释放，请稍后重试。请求标识：${quotaRequestId}`,
                )
              : localize(
                  locale,
                  `Model connection was interrupted; usage is pending confirmation. Do not retry repeatedly. Request ID: ${quotaRequestId}`,
                  `模型连接中断，用量待确认，请勿连续重试。请求标识：${quotaRequestId}`,
                )
            : localize(
                locale,
                "Paper Q&A model is temporarily unavailable. Please try again later.",
                "论文问答模型暂不可用，请稍后重试",
              ),
        );
      });

      if (quotaRequestId) {
        await quota.upstream(
          quotaRequestId,
          upstream.headers.get("x-request-id") ||
            upstream.headers.get("request-id"),
        );
      }

      if (!upstream.ok || !upstream.body) {
        await upstream.body?.cancel();
        if (
          quotaRequestId &&
          [400, 401, 403, 404, 413, 422, 429].includes(upstream.status)
        ) {
          await quota.settle(quotaRequestId, 0, null, "provider_rejected");
          settled = true;
        }
        throw new HttpError(
          quotaMode ? 424 : 502,
          localize(
            locale,
            "Upstream model is temporarily unresponsive. Please try again later.",
            "上游模型暂时无法响应，请稍后重试",
          ),
        );
      }

      res.writeHead(200, {
        ...SECURITY_HEADERS,
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-store",
        "x-accel-buffering": "no",
      });

      const decoder = new TextDecoder();
      let buffer = "";
      let used = null;
      let done = false;
      let invalid = false;

      outer: for await (const chunk of upstream.body) {
        buffer += decoder.decode(chunk, { stream: true });
        if (buffer.length > 1024 * 1024) {
          invalid = true;
          break;
        }
        let split;
        while ((split = /\r?\n\r?\n/.exec(buffer))) {
          const frame = buffer.slice(0, split.index);
          buffer = buffer.slice(split.index + split[0].length);
          const data = frame
            .split(/\r?\n/)
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trimStart())
            .join("\n");
          if (!data) continue;
          if (data === "[DONE]") {
            done = true;
            break outer;
          }
          try {
            const parsedChunk = JSON.parse(data);
            if (parsedChunk.usage) {
              const n = nativeUsage(parsedChunk);
              if (n === null || (used !== null && n < used)) invalid = true;
              else used = n;
            }
            const delta = parsedChunk?.choices?.[0]?.delta?.content;
            if (typeof delta === "string" && delta.length > 0) {
              const line = `data: ${JSON.stringify({ content: delta })}\n\n`;
              if (!res.write(line)) {
                await once(res, "drain", { signal: abort.signal });
              }
            }
          } catch {
            invalid = true;
          }
        }
      }

      if (
        !done &&
        selectedModel &&
        allowsEofWithoutDone(selectedModel) &&
        !invalid &&
        used !== null &&
        buffer.trim() === ""
      ) {
        done = true;
      }

      if (quotaRequestId && done && !invalid && used !== null) {
        await quota.settle(quotaRequestId, used);
        settled = true;
      }
      if (!res.writableEnded) {
        res.write("data: [DONE]\n\n");
        res.end();
      }
      return true;
    } catch (error) {
      if (
        quotaRequestId &&
        !settled &&
        !res.headersSent &&
        error.status !== 424
      )
        throw new HttpError(
          424,
          localize(
            locale,
            `Paper Q&A request did not complete; usage is pending confirmation. Request ID: ${quotaRequestId}`,
            `论文问答请求未完成，用量待确认。请求标识：${quotaRequestId}`,
          ),
        );
      throw error;
    } finally {
      res.removeListener("close", onClose);
      const current = activeChatsByUser.get(user.user_id) || 1;
      if (current <= 1) activeChatsByUser.delete(user.user_id);
      else activeChatsByUser.set(user.user_id, current - 1);
      if (quotaRequestId && !settled) {
        await quota.pending(quotaRequestId, "usage_unconfirmed");
      }
    }
  }

  async function dispatch(req, res, suffix, userResolver, isLocalClient) {
    const reqLocale = requestLocale(req);
    const route = parseLiteratureRoute(suffix, reqLocale);
    if (route.kind === "unknown")
      throw new HttpError(
        404,
        localize(reqLocale, "Literature endpoint not found", "文献接口不存在"),
      );
    if (route.kind === "status") {
      check(req.method === "GET", 405);
      if (isLocalClient) await userResolver(true);
      return await handleStatus(res, reqLocale);
    }
    if (route.kind === "chat") {
      const user = await userResolver(true);
      return await handleChat(req, res, user, requestLocale(req, user));
    }

    const mustAuth =
      isLocalClient ||
      route.auth === "required" ||
      (route.auth === "write-only" &&
        req.method !== "GET" &&
        req.method !== "HEAD");
    const user = await userResolver(mustAuth);
    const locale = requestLocale(req, user);
    if (user) {
      await limit(`literature:${user.user_id}`, 360, 60);
    }
    const url = new URL(req.url, config.origin);
    const internalPathWithQuery = `${route.internalPath}${url.search}`;
    if (route.kind === "stream") {
      return await handleStreamProxy(
        req,
        res,
        internalPathWithQuery,
        user,
        locale,
      );
    }
    return await handleJsonProxy(req, res, internalPathWithQuery, user, locale);
  }

  /** Web browser handler: /api/platform/literature/* */
  const handler = async (req, res, path, requestedWorkspace = null) => {
    const prefix = "/api/platform/literature";
    if (path !== prefix && !path.startsWith(prefix + "/")) return false;
    const expectedOrigin = requestedWorkspace
      ? workspaceOrigin(config, requestedWorkspace)
      : !req.headers.origin || req.headers.origin === config.origin.origin
        ? config.origin.origin
        : config.appOrigin;
    if (req.headers.origin) {
      browserSessionOrigin(req, expectedOrigin);
      res.setHeader("access-control-allow-origin", expectedOrigin);
      res.setHeader("access-control-allow-credentials", "true");
      res.setHeader("vary", "Origin");
    }
    if (req.method === "OPTIONS") {
      res.setHeader(
        "access-control-allow-methods",
        "GET, HEAD, POST, PATCH, DELETE, OPTIONS",
      );
      res.setHeader(
        "access-control-allow-headers",
        "content-type, range, x-orx-locale",
      );
      res.writeHead(204);
      res.end();
      return true;
    }
    if (!["GET", "HEAD"].includes(req.method)) {
      sameOrigin(req, expectedOrigin);
    }
    const suffix = path.slice(prefix.length);
    return await dispatch(
      req,
      res,
      suffix,
      async (required) => {
        try {
          return await session(req, res);
        } catch (error) {
          if (!required && error?.status === 401) return null;
          throw error;
        }
      },
      false,
    );
  };

  /** Desktop local-client handler: /api/platform/local-client/literature/* */
  handler.localClient = async (req, res, path, authenticateBearer) => {
    const prefix = "/api/platform/local-client/literature";
    if (path !== prefix && !path.startsWith(prefix + "/")) return false;
    res.setHeader("cache-control", "private, no-store");
    const suffix = path.slice(prefix.length);
    return await dispatch(
      req,
      res,
      suffix,
      async () => await authenticateBearer(req),
      true,
    );
  };

  return handler;
}
