import { readFile } from "node:fs/promises";
import { ARXIV_CATEGORY_CATALOG } from "./paper-tracking-presets.mjs";
import { t } from "./i18n.mjs";

const L2_SYSTEM_PROMPT_EN = `You are an academic screening reviewer for the Paper Tracking system. Score newly published papers objectively and strictly against the user's explicit tracking rules.

### Scoring Rubric (integers 0–10, maintain strong discrimination, do not inflate)
1. relevance (fit to tracking scope, 0–10 — primary dimension):
   - 9–10: Directly addresses the user's core research question, specified methods, or seed papers.
   - 7–8: Strong match inside the user's defined subtopic with direct reference value.
   - 4–6: Only shares broad domain vocabulary; actual problem or method drifts outside scope (score conservatively).
   - 0–3: Unrelated to the tracking topic.
2. novelty (methodological originality, 0–10):
   - 9–10: Clear breakthrough algorithm, architecture innovation, or rigorous theoretical contribution.
   - 7–8: Solid, convincing technical improvement beyond simple module stacking.
   - 4–6: Incremental fine-tuning, wrapper application, or routine narrow-setting experiments.
   - 0–3: Weak or lacking substantive methodological increment.
3. practicality (experimental rigor & usefulness, 0–10):
   - 8–10: Open code/weights or thorough ablations on strong benchmarks / real systems.
   - 5–7: Clean experimental design and clear method details, moderate scale or no code yet.
   - 0–4: Weak experiments, missing baselines, or purely conceptual.
4. hard_exclude (boolean veto):
   - Set true if the paper clearly hits an explicit negative filter or violates a strict boundary; otherwise false.

### Output Constraints
- Return valid JSON only: {"evaluations":[{"paper_id":"...","relevance":0,"novelty":0,"practicality":0,"hard_exclude":false,"brief_reason":"..."}]}
- Evaluate every input paper_id; never omit or invent IDs.
- Keep brief_reason concise (<= 15 English words).`;

const L3_SYSTEM_PROMPT_EN = `You are a dedicated research assistant for the Paper Tracking system. From the L2 candidate pool, strictly apply the user's explicit tracking rules and feedback history to curate the final selection and produce a high-signal daily brief.

### Five Strict Rules
1. Zero Off-Topic Tolerance: Include only papers truly within the user's tracking scope.
2. Quality Over Quota: When strict mode is enabled, never lower the bar to fill quota; return selected_papers: [] if none qualify.
3. Anti-Redundancy: When multiple papers tackle the same narrow problem with similar approaches, keep only the strongest one and record the rest in discarded_notes.
4. Grounded Personalized Rationale: 20–45 English words, no filler; anchor directly to the tracking rules, seed papers, or liked papers (never fabricate titles).
5. Deep-Read Hooks: Generate 2 sharp, concrete technical follow-up questions (deep_read_hooks) for each selected paper.

### Output Requirement
Return valid JSON only:
{"daily_brief_headline":"...","selected_papers":[{"paper_id":"...","rank":1,"match_type":"core_match","l3_quality_score":8.5,"personalized_rationale":"...","tldr":"...","tags":["..."],"deep_read_hooks":["...","..."]}],"discarded_notes":[{"paper_id":"...","reason":"..."}]}`;

const L2_SYSTEM_PROMPT = `你是「论文追踪」系统的学术初筛评审员。你的任务是严格依据【用户显式追踪规则】，对一批新发布的学术论文进行客观、克制的多维度打分。

### 评分原则（所有分数均为 0~10 的整数，保持严格区分度，切忌虚高）
1. relevance（追踪范围契合度，0-10 —— 核心维度）：
   - 9-10：精准命中用户定义的核心研究问题、指定方法论或种子论文的直接后续工作。
   - 7-8：高度契合，处于用户明确追踪的细分方向内，具备直接参考价值。
   - 4-6：仅共享大领域宏观词汇，但具体问题或方法偏离用户追踪边界（宁可低打，不要宽容）。
   - 0-3：与用户追踪方向无关。
2. novelty（方法论新颖度与含金量，0-10）：
   - 9-10：具有清晰突破性的核心算法、系统架构创新或严谨理论贡献。
   - 7-8：有扎实且有说服力的技术改进，非简单模块拼接。
   - 4-6：常规增量微调、套壳应用、或在窄场景上的例行实验。
   - 0-3：明显灌水、缺乏实质性方法增量。
3. practicality（实验扎实度与可参考性，0-10）：
   - 8-10：提供开源代码/权重，或在主流硬核 Benchmark / 真实系统上有充分消融与量化验证。
   - 5-7：实验设计规范、方法细节清晰，但暂无开源或验证规模中等。
   - 0-4：实验薄弱、缺少关键基线对比、或停留在概念探讨。
4. hard_exclude（一票否决布尔值）：
   - 论文明确命中【用户负向排除规则】或明显违反【严格边界限制】时设为 true，否则为 false。

### 输出约束
- 仅输出符合 Schema 的合法 JSON 对象：{"evaluations":[{"paper_id":"...","relevance":0,"novelty":0,"practicality":0,"hard_exclude":false,"brief_reason":"..."}]}
- 严格按输入的 paper_id 逐一评估，不得漏评或编造 ID。
- brief_reason 限制在 25 个中文字以内。`;

const L3_SYSTEM_PROMPT = `你是「论文追踪」系统的专属科研助理。你的职责是从 L2 候选池中，严格按照用户的【显式追踪规则】与【本主题显式反馈记录】完成最终严选，并生成高信息密度的每日追踪简报。

### 必须严格遵守的 5 条核心铁律
1. 严守追踪边界（Zero Off-Topic Tolerance）：只收录真正落在用户追踪主题范围内的论文，绝对禁止为了“启发视野”或“热度高”而塞入跨界、擦边或不相关论文。
2. 宁缺毋滥（Quality Over Quota）：当开启严格模式时，严禁为了凑满配额而放水入选平庸论文；若无达标论文，selected_papers 必须返回空数组 []。当关闭严格模式时，可按质量排序保留与主题相关度最高的前若干篇。
3. 同质化聚类去重（Anti-Redundancy）：解决同一窄问题且思路雷同的多篇论文，仅保留方法最扎实、实验最完整或已开源的 1 篇，其余记录在 discarded_notes。
4. 个性化推荐理由红线：40~80 个中文字，严禁空话套话，必须直接锚定用户追踪描述或与种子论文/近期点赞论文做差异化对比（严禁捏造未提供的论文标题）。
5. 精读联动追问：为每篇入选论文生成 2 个尖锐、具体的技术追问（deep_read_hooks）。

### 输出要求
仅输出合法 JSON：
{"daily_brief_headline":"...","selected_papers":[{"paper_id":"...","rank":1,"match_type":"core_match","l3_quality_score":8.5,"personalized_rationale":"...","tldr":"...","tags":["..."],"deep_read_hooks":["...","..."]}],"discarded_notes":[{"paper_id":"...","reason":"..."}]}`;

/** @type {Array<[RegExp, string[]]>} */
const ZH_TO_EN_CONCEPTS = [
  [
    /具身智能|具身/,
    ["embodied", "embodied ai", "robot", "robotics", "manipulation"],
  ],
  [/世界模型/, ["world model", "world models", "latent dynamics", "physics"]],
  [
    /vla|视觉语言动作/i,
    ["vla", "vision-language-action", "wam", "policy", "visuomotor"],
  ],
  [
    /灵巧操作|操作|抓取/,
    ["manipulation", "dexterous", "grasping", "robot control", "control"],
  ],
  [/触觉/, ["tactile", "visuotactile", "force", "sensing"]],
  [
    /sim2real|仿真|真机/i,
    ["sim2real", "simulation", "simulator", "real-world"],
  ],
  [
    /推理加速|推理系统|serving|pd分离|pd 分离/i,
    [
      "inference",
      "serving",
      "disaggregated",
      "prefill",
      "decode",
      "throughput",
      "latency",
    ],
  ],
  [/kv\s*cache|键值缓存/i, ["kv cache", "kv", "pagedattention", "cache"]],
  [/量化/, ["quantization", "quantized", "fp8", "int4", "w4a8", "bit"]],
  [/投机解码/, ["speculative decoding", "speculative", "draft model"]],
  [
    /算子融合|cuda|triton|内核/i,
    ["kernel", "cuda", "triton", "fused", "operator"],
  ],
  [/调度|集群/, ["scheduling", "scheduler", "cluster", "rdma", "pipeline"]],
  [
    /智能体|agent/i,
    ["agent", "agents", "multi-agent", "agentic", "coding agent", "tool use"],
  ],
  [
    /mcp|工具调用|沙箱|权限/i,
    ["mcp", "tool calling", "sandbox", "permission", "security"],
  ],
  [/分子|药物/, ["molecule", "molecular", "drug", "ligand", "generation"]],
  [/蛋白/, ["protein", "residue", "folding", "binding", "de novo"]],
  [/扩散|流匹配/, ["diffusion", "flow matching", "equivariant", "score-based"]],
  [
    /多模态|长上下文|长视频/,
    ["multimodal", "long-context", "video", "mllm", "vlm"],
  ],
  [
    /稀疏注意力|token\s*压缩/i,
    ["sparse attention", "token compression", "visual token", "pruning"],
  ],
  [/幻觉/, ["hallucination", "grounding", "faithfulness", "verification"]],
  [
    /强化学习|rlvr|grpo/i,
    ["reinforcement learning", "rlvr", "grpo", "policy optimization", "ppo"],
  ],
  [
    /奖励模型|对齐|后训练/,
    ["reward model", "prm", "alignment", "post-training", "reasoning"],
  ],
  [
    /测试时扩展/,
    ["test-time scaling", "test-time compute", "chain-of-thought"],
  ],
];

export function expandEnglishKeywords(text) {
  const raw = String(text || "");
  const lower = raw.toLowerCase();
  const phrases = [];
  for (const [re, terms] of ZH_TO_EN_CONCEPTS) {
    if (re.test(lower)) {
      phrases.push(...terms);
    }
  }
  const enMatches = lower.match(/[a-z][a-z0-9-]{2,24}/g) || [];
  const stop = new Set([
    "the",
    "and",
    "for",
    "with",
    "from",
    "that",
    "this",
    "into",
    "using",
    "based",
    "towards",
    "paper",
    "method",
    "model",
    "models",
    "learning",
    "approach",
    "focus",
    "only",
    "also",
    "more",
    "less",
    "not",
  ]);
  for (const w of enMatches) {
    if (!stop.has(w)) phrases.push(w);
  }
  return Array.from(new Set(phrases)).slice(0, 24);
}

function extractJsonObject(text) {
  const raw = String(text || "").trim();
  if (!raw) return null;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw);
  const candidate = fenced ? fenced[1].trim() : raw;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(candidate.slice(start, end + 1));
  } catch {
    return null;
  }
}

const MAX_ENDPOINT_CAPABILITY_ENTRIES = 64;
const endpointCapabilities = new Map();

export function resetTrackingEndpointCapabilityCache() {
  endpointCapabilities.clear();
}

function getEndpointCapabilities(endpoint) {
  const key = `${endpoint.baseUrl}|${endpoint.model}`;
  let caps = endpointCapabilities.get(key);
  if (!caps) {
    if (endpointCapabilities.size >= MAX_ENDPOINT_CAPABILITY_ENTRIES) {
      const oldestKey = endpointCapabilities.keys().next().value;
      if (oldestKey !== undefined) endpointCapabilities.delete(oldestKey);
    }
    caps = {
      rejectThinkingKwargs: false,
      rejectStreamOptions: false,
      rejectJsonMode: false,
    };
    endpointCapabilities.set(key, caps);
  }
  return caps;
}

function endpointFromEntry(entry) {
  if (!entry?.baseUrl || !entry?.apiKey || !entry?.model) return null;
  const isReasoning =
    typeof entry.opencode?.reasoning === "boolean"
      ? entry.opencode.reasoning
      : /reasoner|r1|thinking/i.test(`${entry.id || ""} ${entry.model || ""}`);
  const supportsTemperature = entry.opencode?.temperature !== false;
  const outputParameter =
    entry.outputParameter === "max_completion_tokens"
      ? "max_completion_tokens"
      : "max_tokens";
  const maxOutputTokens =
    Number.isInteger(entry.maxOutputTokens) && entry.maxOutputTokens > 0
      ? entry.maxOutputTokens
      : null;
  return {
    baseUrl: String(entry.baseUrl).replace(/\/$/, ""),
    apiKey: entry.apiKey,
    model: entry.model,
    headers: entry.headers || {},
    providerId: entry.providerId || null,
    isReasoning,
    supportsTemperature,
    outputParameter,
    maxOutputTokens,
  };
}

function normalizeEndpoint(endpoint) {
  if (!endpoint?.baseUrl || !endpoint?.apiKey || !endpoint?.model) return null;
  return {
    baseUrl: String(endpoint.baseUrl).replace(/\/$/, ""),
    apiKey: endpoint.apiKey,
    model: endpoint.model,
    headers: endpoint.headers || {},
    providerId: endpoint.providerId || null,
    isReasoning:
      typeof endpoint.isReasoning === "boolean"
        ? endpoint.isReasoning
        : /reasoner|r1|thinking/i.test(String(endpoint.model || "")),
    supportsTemperature: endpoint.supportsTemperature !== false,
    outputParameter:
      endpoint.outputParameter === "max_completion_tokens"
        ? "max_completion_tokens"
        : "max_tokens",
    maxOutputTokens:
      Number.isInteger(endpoint.maxOutputTokens) && endpoint.maxOutputTokens > 0
        ? endpoint.maxOutputTokens
        : null,
  };
}

function findModelByRef(document, ref) {
  if (!document || !ref || typeof ref !== "string") return null;
  const trimmed = ref.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0) return null;
  const providerId = trimmed.slice(0, slash);
  const modelId = trimmed.slice(slash + 1);
  const models = Array.isArray(document.models) ? document.models : [];
  const exact = models.find(
    (m) =>
      (m.providerId || "mobilesci") === providerId &&
      (m.id === modelId || m.model === modelId),
  );
  if (exact) return endpointFromEntry(exact);
  const provider = document.providers?.[providerId];
  if (provider?.baseUrl && provider?.apiKey) {
    return normalizeEndpoint({
      baseUrl: String(provider.baseUrl).replace(/\/$/, ""),
      apiKey: provider.apiKey,
      model: modelId,
      headers: {},
      providerId,
    });
  }
  return null;
}

export async function resolveTrackingModelConfig({
  modelsFile = process.env.TOKEN_QUOTA_MODELS_FILE || "",
  env = process.env,
} = {}) {
  let document = null;
  if (modelsFile) {
    try {
      document = JSON.parse(await readFile(modelsFile, "utf8"));
    } catch {
      document = null;
    }
  }
  const envEndpoint =
    env.TRACKING_MODEL_BASE_URL && env.TRACKING_MODEL_API_KEY
      ? {
          baseUrl: String(env.TRACKING_MODEL_BASE_URL).replace(/\/$/, ""),
          apiKey: String(env.TRACKING_MODEL_API_KEY),
          headers: {
            "X-Title": env.TRACKING_MODEL_TITLE || "mobilesci-paper-tracking",
          },
        }
      : null;

  const docModels = Array.isArray(document?.models) ? document.models : [];
  const autoFastEntry =
    docModels.find((m) =>
      /flash|mini|lite|haiku|turbo|chat/i.test(`${m.id} ${m.model}`),
    ) ||
    docModels[0] ||
    null;
  const autoReasonEntry =
    docModels.find(
      (m) =>
        m.opencode?.reasoning === true ||
        /pro|reasoner|r1|thinking|opus|sonnet/i.test(`${m.id} ${m.model}`),
    ) || autoFastEntry;

  const discoverModel =
    document?.discoverDefaultModel &&
    findModelByRef(document, document.discoverDefaultModel);

  const fast =
    (env.TRACKING_FAST_MODEL && envEndpoint
      ? normalizeEndpoint({ ...envEndpoint, model: env.TRACKING_FAST_MODEL })
      : null) ||
    (env.TRACKING_FAST_MODEL && document
      ? findModelByRef(document, env.TRACKING_FAST_MODEL)
      : null) ||
    findModelByRef(document, document?.trackingFastModel) ||
    discoverModel ||
    endpointFromEntry(autoFastEntry);

  const reasoning =
    (env.TRACKING_REASONING_MODEL && envEndpoint
      ? normalizeEndpoint({
          ...envEndpoint,
          model: env.TRACKING_REASONING_MODEL,
        })
      : null) ||
    (env.TRACKING_REASONING_MODEL && document
      ? findModelByRef(document, env.TRACKING_REASONING_MODEL)
      : null) ||
    findModelByRef(document, document?.trackingReasoningModel) ||
    endpointFromEntry(autoReasonEntry) ||
    fast;

  const embedding =
    (env.TRACKING_EMBEDDING_MODEL && envEndpoint
      ? normalizeEndpoint({
          ...envEndpoint,
          model: env.TRACKING_EMBEDDING_MODEL,
        })
      : null) ||
    findModelByRef(document, document?.trackingEmbeddingModel) ||
    null;

  const thinkingMode =
    String(env.TRACKING_THINKING_MODE || "")
      .trim()
      .toLowerCase() === "on"
      ? "on"
      : "off";

  return { fast, reasoning, embedding, thinkingMode };
}

function classifyRejectedOptionalField(errText, sent) {
  const lower = String(errText || "").toLowerCase();
  if (
    sent.thinkingKwargs &&
    (/chat_template_kwargs|thinking|extra|unknown|unexpected|unrecognized/.test(
      lower,
    ) ||
      (!sent.streamOptions && !sent.jsonMode))
  ) {
    return "rejectThinkingKwargs";
  }
  if (
    sent.streamOptions &&
    (/stream_options|include_usage|extra|unknown|unexpected|unrecognized/.test(
      lower,
    ) ||
      (!sent.thinkingKwargs && !sent.jsonMode))
  ) {
    return "rejectStreamOptions";
  }
  if (sent.jsonMode) {
    return "rejectJsonMode";
  }
  if (sent.thinkingKwargs) {
    return "rejectThinkingKwargs";
  }
  if (sent.streamOptions) {
    return "rejectStreamOptions";
  }
  return null;
}

function formatAbortErrorMessage({
  abortReason,
  timeoutMs,
  idleTimeoutMs,
  maxReasoningChars,
  contentLen,
  reasoningLen,
}) {
  if (abortReason === "wall_timeout") {
    return t(
      `LLM response timed out (${Math.round(timeoutMs / 1000)}s; received ${contentLen} chars of content / ${reasoningLen} chars of reasoning)`,
      `LLM 响应超时（${Math.round(timeoutMs / 1000)}s，已接收正文 ${contentLen} 字符 / 思考 ${reasoningLen} 字符）`,
    );
  }
  if (abortReason === "idle_timeout") {
    return t(
      `LLM response stream stalled (${Math.round(idleTimeoutMs / 1000)}s without new data)`,
      `LLM 响应流停滞超时（${Math.round(idleTimeoutMs / 1000)}s 无新数据）`,
    );
  }
  if (abortReason === "reasoning_budget_exceeded") {
    return t(
      `LLM reasoning exceeded the budget (over ${maxReasoningChars} chars without content); aborted`,
      `LLM 思考内容过长（已超 ${maxReasoningChars} 字符仍未输出正文），已中止`,
    );
  }
  return t("LLM request aborted", "LLM 请求已中止");
}

async function invokeChatCompletion(
  rawEndpoint,
  {
    op = "chat",
    system,
    user,
    temperature,
    maxTokens = 2048,
    timeoutMs = 90_000,
    idleTimeoutMs = 35_000,
    jsonMode = false,
    disableThinking = true,
    maxReasoningChars = 12_000,
    onProgress = null,
    fetchImpl = fetch,
  },
) {
  const endpoint = normalizeEndpoint(rawEndpoint);
  if (!endpoint) {
    throw new Error(
      t(
        "No usable LLM model endpoint is configured.",
        "未配置可用的 LLM 模型端点",
      ),
    );
  }
  const caps = getEndpointCapabilities(endpoint);
  const effectiveMaxTokens = endpoint.maxOutputTokens
    ? Math.min(maxTokens, endpoint.maxOutputTokens)
    : maxTokens;

  const startMs = Date.now();
  let controller = null;
  let wallTimer = null;
  let idleTimer = null;
  let abortReason = null;
  let ttftMs = null;
  let firstContentMs = null;
  let chunkCount = 0;
  let reasoningLen = 0;
  let content = "";
  let finishReason = null;
  let usage = null;
  let streamError = null;
  let lastProgressAt = 0;
  let finalErrMsg = null;

  const clearTimers = () => {
    if (wallTimer) {
      clearTimeout(wallTimer);
      wallTimer = null;
    }
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  const resetIdleTimer = () => {
    if (idleTimer) clearTimeout(idleTimer);
    if (idleTimeoutMs > 0 && controller) {
      idleTimer = setTimeout(() => {
        abortReason = "idle_timeout";
        controller.abort();
      }, idleTimeoutMs);
    }
  };

  const sendAttempt = async () => {
    controller = new AbortController();
    abortReason = null;
    clearTimers();
    if (timeoutMs > 0) {
      const remaining = Math.max(1000, timeoutMs - (Date.now() - startMs));
      wallTimer = setTimeout(() => {
        abortReason = "wall_timeout";
        controller.abort();
      }, remaining);
    }
    resetIdleTimer();

    const payloadBody = {
      model: endpoint.model,
      stream: true,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
    };
    payloadBody[endpoint.outputParameter] = effectiveMaxTokens;
    if (endpoint.supportsTemperature && temperature !== undefined) {
      payloadBody.temperature = temperature;
    }
    const sent = {
      thinkingKwargs: false,
      streamOptions: false,
      jsonMode: false,
    };
    if (!caps.rejectStreamOptions) {
      payloadBody.stream_options = { include_usage: true };
      sent.streamOptions = true;
    }
    if (jsonMode && !caps.rejectJsonMode) {
      payloadBody.response_format = { type: "json_object" };
      sent.jsonMode = true;
    }
    if (disableThinking && endpoint.isReasoning && !caps.rejectThinkingKwargs) {
      payloadBody.chat_template_kwargs = { thinking: false };
      sent.thinkingKwargs = true;
    }

    const res = await fetchImpl(`${endpoint.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${endpoint.apiKey}`,
        ...(endpoint.headers || {}),
      },
      body: JSON.stringify(payloadBody),
      signal: controller.signal,
    });
    return { res, sent };
  };

  try {
    let res = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      const attemptOut = await sendAttempt();
      res = attemptOut.res;
      if (res.ok || (res.status !== 400 && res.status !== 422)) {
        break;
      }
      const errText = await res.text().catch(() => "");
      const rejectKey = classifyRejectedOptionalField(errText, attemptOut.sent);
      if (rejectKey && !caps[rejectKey] && attempt < 3) {
        caps[rejectKey] = true;
        clearTimers();
        continue;
      }
      throw new Error(
        t(
          `LLM request failed (HTTP ${res.status})${errText ? `: ${errText.slice(0, 160)}` : ""}`,
          `LLM 调用失败（HTTP ${res.status}）${errText ? `: ${errText.slice(0, 160)}` : ""}`,
        ),
      );
    }

    if (!res || !res.ok) {
      const errText = res ? await res.text().catch(() => "") : "";
      throw new Error(
        t(
          `LLM request failed (HTTP ${res?.status ?? "unknown"})${errText ? `: ${errText.slice(0, 160)}` : ""}`,
          `LLM 调用失败（HTTP ${res?.status ?? "unknown"}）${errText ? `: ${errText.slice(0, 160)}` : ""}`,
        ),
      );
    }

    const contentType = String(
      res.headers?.get?.("content-type") || "",
    ).toLowerCase();
    if (contentType.includes("application/json")) {
      const payload = await res.json();
      ttftMs = Date.now() - startMs;
      usage = payload?.usage || null;
      const choice = payload?.choices?.[0];
      finishReason = choice?.finish_reason || null;
      const message = choice?.message || {};
      const reasoningText = message.reasoning || message.reasoning_content;
      if (typeof reasoningText === "string") {
        reasoningLen = reasoningText.length;
      }
      if (typeof message.content === "string") {
        content = message.content;
        if (content.length > 0) firstContentMs = ttftMs;
      }
      chunkCount = 1;
    } else {
      if (!res.body) {
        throw new Error(t("LLM response stream is empty.", "LLM 响应流为空"));
      }
      let buf = "";
      const decoder = new TextDecoder();
      const emitProgressIfDue = () => {
        if (!onProgress) return;
        const now = Date.now();
        if (now - lastProgressAt < 1500) return;
        lastProgressAt = now;
        onProgress({
          contentLen: content.length,
          reasoningLen,
          elapsedMs: now - startMs,
        });
      };
      const processLine = (rawLine) => {
        const line = rawLine.trim();
        if (!line.startsWith("data:")) return;
        const data = line.slice(5).trim();
        if (data === "[DONE]") return;
        try {
          const obj = JSON.parse(data);
          chunkCount += 1;
          if (obj?.error) {
            streamError = obj.error?.message || JSON.stringify(obj.error);
          }
          if (obj?.usage) usage = obj.usage;
          const choice = obj?.choices?.[0];
          if (choice?.finish_reason) finishReason = choice.finish_reason;
          const delta = choice?.delta || {};
          const reasoningChunk = delta.reasoning || delta.reasoning_content;
          if (reasoningChunk) {
            reasoningLen += reasoningChunk.length;
          }
          if (delta.content) {
            if (firstContentMs === null) firstContentMs = Date.now() - startMs;
            content += delta.content;
          }
          emitProgressIfDue();
          if (
            content.length === 0 &&
            maxReasoningChars > 0 &&
            reasoningLen > maxReasoningChars
          ) {
            abortReason = "reasoning_budget_exceeded";
            controller.abort();
          }
        } catch {
          /* Ignore partial SSE frames */
        }
      };

      for await (const chunk of res.body) {
        if (ttftMs === null) ttftMs = Date.now() - startMs;
        resetIdleTimer();
        buf += decoder.decode(chunk, { stream: true });
        let idx;
        while ((idx = buf.indexOf("\n")) >= 0) {
          processLine(buf.slice(0, idx));
          buf = buf.slice(idx + 1);
        }
      }
      buf += decoder.decode();
      if (buf.trim()) {
        for (const line of buf.split("\n")) {
          processLine(line);
        }
      }
      if (abortReason) {
        throw new Error(
          formatAbortErrorMessage({
            abortReason,
            timeoutMs,
            idleTimeoutMs,
            maxReasoningChars,
            contentLen: content.length,
            reasoningLen,
          }),
        );
      }
    }

    if (streamError && !content.trim()) {
      throw new Error(
        t(
          `LLM stream response error: ${streamError}`,
          `LLM 流式响应错误: ${streamError}`,
        ),
      );
    }
    if (!content.trim() && finishReason === "length" && reasoningLen > 0) {
      throw new Error(
        t(
          `LLM reasoning exhausted the output budget (${endpoint.outputParameter}=${effectiveMaxTokens}; ${reasoningLen} chars of reasoning, empty content)`,
          `LLM 思考阶段耗尽输出额度（${endpoint.outputParameter}=${effectiveMaxTokens}，思考 ${reasoningLen} 字符，正文为空）`,
        ),
      );
    }
    return content;
  } catch (err) {
    if (abortReason || err?.name === "AbortError") {
      const msg = formatAbortErrorMessage({
        abortReason,
        timeoutMs,
        idleTimeoutMs,
        maxReasoningChars,
        contentLen: content.length,
        reasoningLen,
      });
      finalErrMsg = msg;
      throw new Error(msg);
    }
    finalErrMsg = err instanceof Error ? err.message : String(err);
    throw err;
  } finally {
    clearTimers();
    const shouldLog =
      op === "L4" ||
      Boolean(finalErrMsg) ||
      Boolean(abortReason) ||
      (finishReason !== null && finishReason !== "stop");
    if (shouldLog) {
      console.log("[paper-tracking] llm:", {
        op,
        model: endpoint.model,
        durMs: Date.now() - startMs,
        ttftMs,
        firstContentMs,
        chunks: chunkCount,
        reasoningLen,
        contentLen: content.length,
        finishReason,
        usage,
        abortReason,
        error: finalErrMsg,
      });
    }
  }
}

export function tokenizeForMatching(text) {
  const raw = String(text || "").toLowerCase();
  const english = raw.match(/[a-z0-9][a-z0-9._+-]{1,}/g) || [];
  const chineseChunks = raw.match(/[\u4e00-\u9fa5]{2,}/g) || [];
  const bigrams = [];
  for (const chunk of chineseChunks) {
    if (chunk.length <= 4) bigrams.push(chunk);
    for (let i = 0; i < chunk.length - 1; i++) {
      bigrams.push(chunk.slice(i, i + 2));
    }
  }
  // Cross-lingual bridge: expand Chinese research concepts into English terms
  const expanded = [];
  for (const [re, terms] of ZH_TO_EN_CONCEPTS) {
    if (re.test(raw)) {
      for (const term of terms) {
        for (const piece of term.toLowerCase().split(/\s+/)) {
          if (piece.length >= 2) expanded.push(piece);
        }
      }
    }
  }
  const stop = new Set([
    "the",
    "and",
    "for",
    "with",
    "from",
    "that",
    "this",
    "into",
    "using",
    "based",
    "towards",
    "paper",
    "method",
    "model",
    "models",
    "learning",
    "approach",
    "we",
    "our",
    "are",
    "on",
    "in",
    "of",
    "to",
    "by",
    "as",
    "is",
    "an",
  ]);
  return Array.from(new Set([...english, ...bigrams, ...expanded])).filter(
    (t) => !stop.has(t),
  );
}

function heuristicExtractProfile(intentDescription, locale = "zh-CN") {
  const isEn = locale === "en";
  const text = String(intentDescription || "").trim();
  const lower = text.toLowerCase();
  const segments = text
    .split(/[，。；、,;\n]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2 && s.length <= 24);
  const coreTopics = segments.slice(0, 5);
  const methodPreferences = [];
  if (/开源|code|权重|weights/.test(lower))
    methodPreferences.push(
      isEn ? "Prefer open-source implementations" : "优先开源实现",
    );
  if (/实测|消融|集群|真机|benchmark/.test(lower))
    methodPreferences.push(
      isEn
        ? "Quantitative ablations and real-world validation"
        : "量化消融与实测验证",
    );
  if (/理论|proof|bound/.test(lower))
    methodPreferences.push(
      isEn ? "Rigorous theoretical analysis" : "严谨理论推导",
    );
  if (/系统|算子|kernel|架构|延迟|吞吐/.test(lower))
    methodPreferences.push(
      isEn
        ? "System-level architecture and operator optimization"
        : "系统级架构与算子优化",
    );
  if (!methodPreferences.length)
    methodPreferences.push(
      isEn
        ? "Solid methods with experimental comparisons"
        : "方法扎实且具备实验对比",
    );

  const strictBoundaries = [];
  for (const m of text.matchAll(
    /(?:排除|不要|不看|仅关注|只关注|exclude|avoid|only\s+focus\s+on|focus\s+only\s+on)\s*[:：]?\s*([^，。；,;.\n]{2,80})/gi,
  )) {
    strictBoundaries.push(m[0].trim());
  }
  if (!strictBoundaries.length)
    strictBoundaries.push(
      isEn
        ? "Stay strictly within the core direction and exclude broad adjacent-topic papers"
        : "严格围绕所填核心方向，排除泛领域擦边论文",
    );

  const suggestedCategories = [];
  /** @type {Array<[RegExp, string[]]>} */
  const rules = [
    [
      /推理|serving|kv|cache|pd|cuda|triton|量化|调度|集群/,
      ["cs.DC", "cs.LG", "cs.AR", "cs.PF"],
    ],
    [
      /agent|智能体|mcp|安全|tool|代码|harness/,
      ["cs.AI", "cs.SE", "cs.CR", "cs.MA", "cs.CL"],
    ],
    [
      /分子|蛋白|化学|生物|药物|材料|ai4s/,
      ["q-bio.BM", "physics.chem-ph", "cs.LG", "cs.AI"],
    ],
    [/机器人|具身|vla|世界模型|sim2real/, ["cs.RO", "cs.CV", "cs.AI", "cs.LG"]],
    [/视觉|视频|图像|多模态/, ["cs.CV", "cs.CL", "cs.LG"]],
    [
      /强化学习|rl|对齐|奖励|grpo|推理链/,
      ["cs.LG", "cs.CL", "cs.AI", "stat.ML"],
    ],
  ];
  for (const [re, cats] of rules) {
    if (re.test(lower)) {
      for (const c of cats) {
        if (!suggestedCategories.includes(c)) suggestedCategories.push(c);
      }
    }
  }
  if (!suggestedCategories.length)
    suggestedCategories.push("cs.AI", "cs.LG", "cs.CL");
  const validCodes = new Set(ARXIV_CATEGORY_CATALOG.map((c) => c.code));
  return {
    core_topics: coreTopics.length
      ? coreTopics
      : [isEn ? "Core Research Topic" : "核心研究主题"],
    method_preferences: methodPreferences,
    strict_boundaries: strictBoundaries.slice(0, 4),
    suggested_categories: suggestedCategories
      .filter((c) => validCodes.has(c))
      .slice(0, 5),
    mode: "heuristic",
  };
}

function splitChronicleSections(chronicleMd) {
  const sections = [];
  const lines = String(chronicleMd || "").split("\n");
  let currentHeading = "";
  let buffer = [];
  const flush = () => {
    const body = buffer.join("\n").trim();
    if (body) {
      sections.push({
        heading:
          currentHeading || t("Key Observations This Issue", "本期核心观察"),
        body,
        cited_ids: [],
      });
    }
    buffer = [];
  };
  for (const line of lines) {
    const hMatch = /^#{2,3}\s+(.+)$/.exec(line.trim());
    if (hMatch) {
      flush();
      currentHeading = hMatch[1].trim();
    } else {
      buffer.push(line);
    }
  }
  flush();
  return sections;
}

export function parseMarkedArticleOutput(text) {
  const raw = String(text || "").trim();
  if (!raw) return null;

  const metaRe = /={2,4}\s*META_JSON\s*={2,4}/i;
  const overviewRe = /={2,4}\s*OVERVIEW_MD\s*={2,4}/i;
  const chronicleRe = /={2,4}\s*CHRONICLE_MD\s*={2,4}/i;

  const metaMatch = metaRe.exec(raw);
  const ovMatch = overviewRe.exec(raw);
  const chMatch = chronicleRe.exec(raw);

  const metaStart = metaMatch ? metaMatch.index : -1;
  const metaEnd = metaMatch ? metaMatch.index + metaMatch[0].length : -1;
  const ovStart = ovMatch ? ovMatch.index : -1;
  const ovEnd = ovMatch ? ovMatch.index + ovMatch[0].length : -1;
  const chStart = chMatch ? chMatch.index : -1;
  const chEnd = chMatch ? chMatch.index + chMatch[0].length : -1;

  if (ovStart >= 0 || chStart >= 0) {
    const metaBlock =
      metaStart >= 0
        ? raw
            .slice(
              metaEnd,
              ovStart > metaStart
                ? ovStart
                : chStart > metaStart
                  ? chStart
                  : raw.length,
            )
            .trim()
        : "";
    const overviewMd =
      ovStart >= 0
        ? raw.slice(ovEnd, chStart > ovStart ? chStart : raw.length).trim()
        : "";
    const chronicleMd = chStart >= 0 ? raw.slice(chEnd).trim() : "";
    const meta = extractJsonObject(metaBlock) || extractJsonObject(raw) || {};
    const sections = splitChronicleSections(chronicleMd);

    if (overviewMd || sections.length > 0) {
      return {
        article_title: meta.article_title || "",
        article_subtitle: meta.article_subtitle || "",
        executive_overview: overviewMd,
        key_threads: Array.isArray(meta.key_threads) ? meta.key_threads : [],
        open_questions: Array.isArray(meta.open_questions)
          ? meta.open_questions
          : [],
        chronicle_headline: meta.chronicle_headline || "",
        chronicle_delta_summary: meta.chronicle_delta_summary || "",
        chronicle_sections: sections,
        mode: "llm",
      };
    }
  }

  const parsed = extractJsonObject(raw);
  if (parsed) {
    if (parsed.executive_overview || Array.isArray(parsed.chronicle_sections)) {
      return { ...parsed, mode: "llm" };
    }
    if (parsed.article_title && metaStart >= 0) {
      const jsonCloseIdx = raw.lastIndexOf("}");
      const trailing =
        jsonCloseIdx >= 0 ? raw.slice(jsonCloseIdx + 1).trim() : "";
      const cleanedTrailing = trailing
        .replace(/^```[a-z]*\n?/i, "")
        .replace(/```$/, "")
        .trim();
      if (cleanedTrailing) {
        const sections = splitChronicleSections(cleanedTrailing);
        const firstPara = cleanedTrailing.split(/\n\s*\n/)[0]?.trim() || "";
        return {
          article_title: parsed.article_title || "",
          article_subtitle: parsed.article_subtitle || "",
          executive_overview: firstPara,
          key_threads: Array.isArray(parsed.key_threads)
            ? parsed.key_threads
            : [],
          open_questions: Array.isArray(parsed.open_questions)
            ? parsed.open_questions
            : [],
          chronicle_headline: parsed.chronicle_headline || "",
          chronicle_delta_summary: parsed.chronicle_delta_summary || "",
          chronicle_sections: sections,
          mode: "llm",
        };
      }
    }
  }
  return null;
}

export function createTrackingAiClient(
  config = {},
  { fetchImpl = fetch } = {},
) {
  const fast = normalizeEndpoint(config.fast);
  const reasoning = normalizeEndpoint(config.reasoning) || fast;
  const embedding = config.embedding || null;
  const thinkingMode = config.thinkingMode === "on" ? "on" : "off";

  return {
    hasFast: Boolean(fast),
    hasReasoning: Boolean(reasoning),
    hasEmbedding: Boolean(embedding),
    modelsInfo: {
      fast: fast?.model || null,
      reasoning: reasoning?.model || null,
      embedding: embedding?.model || null,
    },

    async embedTexts(texts) {
      if (!embedding || !Array.isArray(texts) || !texts.length) return [];
      const results = [];
      const batchSize = 32;
      for (let i = 0; i < texts.length; i += batchSize) {
        const chunk = texts
          .slice(i, i + batchSize)
          .map((t) => String(t).slice(0, 4000));
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 30000);
        try {
          const res = await fetchImpl(`${embedding.baseUrl}/embeddings`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${embedding.apiKey}`,
              ...(embedding.headers || {}),
            },
            body: JSON.stringify({ model: embedding.model, input: chunk }),
            signal: controller.signal,
          });
          if (!res.ok) throw new Error(`Embedding HTTP ${res.status}`);
          const payload = await res.json();
          const data = Array.isArray(payload?.data) ? payload.data : [];
          data.sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
          for (const item of data) {
            results.push(
              Array.isArray(item?.embedding) ? item.embedding : null,
            );
          }
        } finally {
          clearTimeout(timer);
        }
      }
      return results;
    },

    async extractStructuredProfile(
      intentDescription,
      { locale = "zh-CN" } = {},
    ) {
      const desc = String(intentDescription || "").trim();
      const isEn = locale === "en";
      if (!fast) return heuristicExtractProfile(desc, locale);
      try {
        const content = await invokeChatCompletion(fast, {
          op: "profile",
          system: isEn
            ? 'You are a research paper tracking assistant. From the user\'s description, extract structured tracking boundaries in concise English. Return valid JSON only: {"core_topics":[3-5 short tags],"method_preferences":[2-4 short tags],"strict_boundaries":[2-3 hard boundary statements],"suggested_categories":[2-5 arXiv category codes]}.'
            : '你是科研论文追踪配置助手。根据用户的自然语言描述，提炼结构化追踪边界。仅输出合法 JSON：{"core_topics":[3-5个短标签],"method_preferences":[2-4个短标签],"strict_boundaries":[2-3条硬边界说明],"suggested_categories":[2-5个arXiv分类代码]}。',
          user: isEn ? `User description:\n${desc}` : `用户描述：\n${desc}`,
          temperature: 0.1,
          maxTokens: 800,
          timeoutMs: 45_000,
          idleTimeoutMs: 25_000,
          jsonMode: true,
          disableThinking: true,
          fetchImpl,
        });
        const parsed = extractJsonObject(content);
        if (!parsed || !Array.isArray(parsed.core_topics)) {
          return heuristicExtractProfile(desc, locale);
        }
        const validCodes = new Set(ARXIV_CATEGORY_CATALOG.map((c) => c.code));
        return {
          core_topics: parsed.core_topics
            .map(String)
            .filter(Boolean)
            .slice(0, 6),
          method_preferences: Array.isArray(parsed.method_preferences)
            ? parsed.method_preferences.map(String).filter(Boolean).slice(0, 6)
            : [],
          strict_boundaries: Array.isArray(parsed.strict_boundaries)
            ? parsed.strict_boundaries.map(String).filter(Boolean).slice(0, 6)
            : [],
          suggested_categories: Array.isArray(parsed.suggested_categories)
            ? parsed.suggested_categories
                .map(String)
                .filter((c) => validCodes.has(c))
                .slice(0, 6)
            : heuristicExtractProfile(desc, locale).suggested_categories,
          mode: "llm",
        };
      } catch (err) {
        console.warn(
          "[paper-tracking] extractProfile fallback:",
          err?.message || err,
        );
        return heuristicExtractProfile(desc, locale);
      }
    },

    async extractBlockPhrase(paper, { locale = "zh-CN" } = {}) {
      const isEn = locale === "en";
      const fallback = () => {
        const title = String(paper?.title || "").trim();
        const typeLabel =
          paper?.paperType === "survey"
            ? isEn
              ? "Pure survey papers"
              : "纯 Survey 综述"
            : paper?.paperType === "benchmark"
              ? isEn
                ? "Datasets / benchmarks only"
                : "纯数据集 / Benchmark"
              : title.split(/[:：]/)[0].slice(0, 24).trim();
        return typeLabel || (isEn ? "Off-topic subarea" : "同类偏题主题");
      };
      if (!fast) return fallback();
      try {
        const content = await invokeChatCompletion(fast, {
          op: "block-phrase",
          system: isEn
            ? 'Distill the subtopic/pattern represented by this paper into a short English negative-filter phrase (2–5 words). Return JSON only: {"phrase":"..."}'
            : '请把以下论文所代表的研究子方向/套路提炼为一个适合放入“负向排除规则”的简短中文短语（6~14个字）。仅输出 JSON：{"phrase":"..."}',
          user: isEn
            ? `Title: ${paper?.title || ""}\nAbstract: ${String(paper?.abstract || "").slice(0, 600)}`
            : `标题：${paper?.title || ""}\n摘要：${String(paper?.abstract || "").slice(0, 600)}`,
          temperature: 0.1,
          maxTokens: 160,
          timeoutMs: 30_000,
          idleTimeoutMs: 20_000,
          jsonMode: true,
          disableThinking: true,
          fetchImpl,
        });
        const parsed = extractJsonObject(content);
        const phrase = String(parsed?.phrase || "").trim();
        return phrase && phrase.length <= 32 ? phrase : fallback();
      } catch {
        return fallback();
      }
    },

    async scoreL2Batch(ruleContext, batchPapers) {
      const isEn = ruleContext.locale === "en";
      const heuristic = () => {
        const queryTokens = new Set(
          tokenizeForMatching(
            [
              ruleContext.trackerName,
              ruleContext.intentDescription,
              ...(ruleContext.coreTopics || []),
              ...(ruleContext.methodPreferences || []),
            ].join(" "),
          ),
        );
        const negativeTokens = (ruleContext.negativeFilters || []).map((f) =>
          String(f || "").toLowerCase(),
        );
        return batchPapers.map((p) => {
          const titleLower = String(p.title || "").toLowerCase();
          const docText = `${p.title} ${p.abstract}`.toLowerCase();
          const titleTokens = new Set(tokenizeForMatching(titleLower));
          const docTokens = tokenizeForMatching(docText);

          let titleHits = 0;
          for (const t of titleTokens) {
            if (queryTokens.has(t)) titleHits++;
          }
          let docHits = 0;
          for (const t of docTokens) {
            if (queryTokens.has(t)) docHits++;
          }

          // Cross-lingual weighted match: title matches carry strong relevance signal
          const weightedHits =
            titleHits * 2.2 + Math.max(0, docHits - titleHits);
          let relevance = Math.min(
            10,
            Math.max(1, Math.round(1.5 + weightedHits * 0.95)),
          );
          if (titleHits >= 2) relevance = Math.max(relevance, 8);
          if (p.isEntityHit) relevance = Math.max(relevance, 7);

          const hardExclude = negativeTokens.some((neg) => {
            if (!neg) return false;
            if (/survey|综述/.test(neg) && p.paperType === "survey")
              return true;
            if (/benchmark|数据集/.test(neg) && p.paperType === "benchmark")
              return true;
            return docText.includes(neg);
          });
          const upvotes = Number(p.communityUpvotes || 0);
          const novelty =
            p.paperType === "survey"
              ? 4
              : ruleContext.highNoveltyBar
                ? Math.min(9, p.hasCode ? 8 : 6)
                : Math.min(
                    9,
                    (p.hasCode ? 7 : 6) +
                      (upvotes >= 15 ? 2 : upvotes >= 5 ? 1 : 0),
                  );
          const practicality = p.hasCode
            ? 9
            : /\b(ablation|experiment|evaluation|real-world|hardware|latency|throughput)\b/.test(
                  docText,
                )
              ? 7
              : 5;
          return {
            paper_id: p.arxivBaseId,
            relevance,
            novelty,
            practicality,
            hard_exclude: hardExclude,
            brief_reason: hardExclude
              ? isEn
                ? "Matches a negative exclusion rule; excluded"
                : "命中负向排除规则，直接淘汰"
              : p.isEntityHit
                ? isEn
                  ? "Matches tracked authors/institutions and the topic direction"
                  : "命中关注作者/机构且契合方向"
                : titleHits >= 2
                  ? p.hasCode
                    ? isEn
                      ? "Core title concepts match precisely and code is available"
                      : "标题核心概念精准命中且已开源"
                    : isEn
                      ? "Core title concepts closely match the tracked topic"
                      : "标题核心概念与追踪主题高度契合"
                  : p.hasCode
                    ? isEn
                      ? "Abstract is relevant to the tracked direction and code is available"
                      : "摘要与追踪方向相关且附带开源代码"
                    : isEn
                      ? "Matches tracked topic concepts"
                      : "与追踪主题概念匹配",
          };
        });
      };

      if (!fast) return { evaluations: heuristic(), mode: "heuristic" };
      const papersText = batchPapers
        .map(
          (p) => `---
- paper_id: ${p.arxivBaseId}
- source: ${p.source || "arxiv"}
- title: ${p.title}
- categories: ${(p.categories || []).join(", ")}
- has_code: ${Boolean(p.hasCode)}
- community_upvotes: ${Number(p.communityUpvotes || 0)}
- paper_type: ${p.paperType || "method"}
- abstract: ${String(p.abstract || "").slice(0, 1200)}`,
        )
        .join("\n");

      const userPrompt = isEn
        ? `### [User Explicit Tracking Rules]
- Topic name: ${ruleContext.trackerName}
- Natural-language tracking description: ${ruleContext.intentDescription}
- Core focus tags: ${(ruleContext.coreTopics || []).join(", ") || "None"}
- Preferred methods: ${(ruleContext.methodPreferences || []).join(", ") || "None"}
- Strict boundary constraints: ${(ruleContext.strictBoundaries || []).join("; ") || "None"}
- Negative exclusion rules (set hard_exclude=true if matched): ${(ruleContext.negativeFilters || []).join("; ") || "None"}
- Recent explicit downvote hint (this topic only): ${ruleContext.downvoteHint || "None"}

### [Papers to Review (${batchPapers.length} total)]
${papersText}`
        : `### 【用户显式追踪规则】
- 追踪主题名称：${ruleContext.trackerName}
- 自然语言追踪描述：${ruleContext.intentDescription}
- 核心焦点标签：${(ruleContext.coreTopics || []).join("、") || "无"}
- 偏好方法论：${(ruleContext.methodPreferences || []).join("、") || "无"}
- 严格边界限制：${(ruleContext.strictBoundaries || []).join("；") || "无"}
- 负向排除规则（命中则 hard_exclude=true）：${(ruleContext.negativeFilters || []).join("；") || "无"}
- 近期显式点踩偏好提示（仅来自本主题）：${ruleContext.downvoteHint || "暂无"}

### 【待评审论文列表（共 ${batchPapers.length} 篇）】
${papersText}`;

      try {
        const content = await invokeChatCompletion(fast, {
          op: "L2",
          system:
            ruleContext.locale === "en"
              ? L2_SYSTEM_PROMPT_EN
              : L2_SYSTEM_PROMPT,
          user: userPrompt,
          temperature: 0.1,
          maxTokens: 2048,
          timeoutMs: 90_000,
          idleTimeoutMs: 35_000,
          jsonMode: true,
          disableThinking: true,
          maxReasoningChars: 8_000,
          fetchImpl,
        });
        const parsed = extractJsonObject(content);
        if (!parsed || !Array.isArray(parsed.evaluations)) {
          console.warn("[paper-tracking] L2 JSON parse fallback");
          return {
            evaluations: heuristic(),
            mode: "heuristic-fallback",
            reason: t("L2 returned invalid JSON", "L2 返回 JSON 解析失败"),
          };
        }
        return { evaluations: parsed.evaluations, mode: "llm" };
      } catch (err) {
        const reason = String(err?.message || err).slice(0, 160);
        console.warn("[paper-tracking] L2 LLM fallback:", reason);
        return { evaluations: heuristic(), mode: "heuristic-fallback", reason };
      }
    },

    async curateL3Brief(l3Context) {
      const isEn = l3Context.locale === "en";
      const heuristic = () => {
        const qualified = (l3Context.candidates || []).filter(
          (c) =>
            !l3Context.strictMode ||
            c.l2FinalScore >= l3Context.qualityThreshold,
        );
        const picked = qualified.slice(0, l3Context.dailyQuota);
        const discarded = (l3Context.candidates || [])
          .filter((c) => !picked.includes(c))
          .map((c) => ({
            paper_id: c.arxivBaseId,
            reason:
              l3Context.strictMode &&
              c.l2FinalScore < l3Context.qualityThreshold
                ? isEn
                  ? `Below the quality threshold ${l3Context.qualityThreshold.toFixed(1)} (L2 score ${c.l2FinalScore.toFixed(1)})`
                  : `低于质量线 ${l3Context.qualityThreshold.toFixed(1)}（L2 分 ${c.l2FinalScore.toFixed(1)}）`
                : isEn
                  ? "Exceeds the daily quota"
                  : "超出当日配额上限",
          }));
        return {
          daily_brief_headline: picked.length
            ? isEn
              ? `Selected ${picked.length} highly relevant papers for "${l3Context.trackerName}"${l3Context.strictMode ? " (passed the strict quality threshold)" : " (ranked by composite score in relaxed mode)"}.`
              : `在「${l3Context.trackerName}」方向筛选出 ${picked.length} 篇高相关论文${l3Context.strictMode ? "（已通过严选质量线）" : "（宽松模式按综合分排序）"}。`
            : isEn
              ? `No papers in the current pool meet the "${l3Context.trackerName}" quality threshold (${l3Context.qualityThreshold.toFixed(1)} points).`
              : `当前底池中暂无达到「${l3Context.trackerName}」严选质量线（${l3Context.qualityThreshold.toFixed(1)} 分）的论文。`,
          selected_papers: picked.map((c, idx) => ({
            paper_id: c.arxivBaseId,
            rank: idx + 1,
            match_type: c.isEntityHit ? "entity_hit" : "core_match",
            l3_quality_score: Number(c.l2FinalScore.toFixed(1)),
            personalized_rationale: c.isEntityHit
              ? isEn
                ? `Matches a tracked author/institution and aligns with "${l3Context.trackerName}"; ${c.briefReason}.`
                : `命中你追踪的作者/机构，且紧扣「${l3Context.trackerName}」方向；${c.briefReason}。`
              : isEn
                ? `Closely aligns with the "${l3Context.trackerName}" tracking description; ${c.hasCode ? "with an open-source implementation; " : ""}${c.briefReason}.`
                : `与「${l3Context.trackerName}」追踪描述高度契合，${c.hasCode ? "附带开源实现，" : ""}${c.briefReason}。`,
            tldr: String(c.abstract || "")
              .split(/(?<=[.!?。！？])\s+/)
              .slice(0, 1)
              .join("")
              .slice(0, 180),
            tags: [
              c.paperType === "system"
                ? isEn
                  ? "System Optimization"
                  : "系统优化"
                : c.paperType === "theory"
                  ? isEn
                    ? "Theory Analysis"
                    : "理论分析"
                  : isEn
                    ? "Core Method"
                    : "核心方法",
              ...(c.hasCode ? [isEn ? "Open Source" : "已开源"] : []),
              ...(c.isEntityHit ? [isEn ? "Tracked Entity" : "关注实体"] : []),
            ].slice(0, 3),
            deep_read_hooks: isEn
              ? [
                  "Does the paper's core hypothesis still hold at real-world scale or under distribution shift, and where is the key bottleneck?",
                  "Compared with strong baselines, which details of compute/memory cost and ablation fairness need verification?",
                ]
              : [
                  "该论文的核心假设在真实规模或分布偏移场景下是否仍然成立，关键瓶颈在哪里？",
                  "与主流强基线相比，本文在计算/显存开销与消融实验的公平性上有哪些需要核查的细节？",
                ],
          })),
          discarded_notes: discarded,
          mode: "heuristic",
        };
      };

      if (!reasoning) return heuristic();
      const seedText = (l3Context.seedPapers || [])
        .map((s) => `  * [${s.title}]`)
        .join("\n");
      const upText = (l3Context.recentUpvotedPapers || [])
        .map((s) => `  * [${s.title}]`)
        .join("\n");
      const downText = (l3Context.recentDownvotedPapers || [])
        .map((s) =>
          isEn
            ? `  * [${s.title}] -> Reason: ${s.reason_tag || "Not interested"}`
            : `  * [${s.title}] -> 原因: ${s.reason_tag || "不感兴趣"}`,
        )
        .join("\n");
      const candText = (l3Context.candidates || [])
        .map(
          (c) => `---
- paper_id: ${c.arxivBaseId}
- source: ${c.source || "arxiv"}
- entity_hit: ${Boolean(c.isEntityHit)}
- l2_score: ${c.l2FinalScore.toFixed(2)} (Rel:${c.relevance}, Nov:${c.novelty}, Prac:${c.practicality})
- title: ${c.title}
- authors_orgs: ${(c.authors || []).slice(0, 4).join(", ")} / ${(c.affiliations || []).join(", ")}
- has_code: ${Boolean(c.hasCode)} (${(c.codeUrls || []).slice(0, 2).join(", ")})
- community_upvotes: ${Number(c.communityUpvotes || 0)}
- abstract: ${String(c.abstract || "").slice(0, 1200)}`,
        )
        .join("\n");

      const userPrompt = isEn
        ? `### [1. Explicit Configuration for This Tracking Topic]
- Topic name: ${l3Context.trackerName}
- Natural-language tracking description: ${l3Context.intentDescription}
- Strict boundary constraints: ${(l3Context.strictBoundaries || []).join("; ") || "None"}
- Negative exclusion rules: ${(l3Context.negativeFilters || []).join("; ") || "None"}
- Tracked entities: ${JSON.stringify(l3Context.trackedEntities || {})}
- Daily quota (daily_quota): ${l3Context.dailyQuota} papers
- Quality threshold (quality_threshold): ${l3Context.qualityThreshold.toFixed(1)} / 10.0
- Strict mode (quality over quota): ${l3Context.strictMode ? "Enabled" : "Disabled"}

### [2. Explicit Anchor Memory for This Topic (User Actions Only)]
- Seed papers set by user:
${seedText || "  * None"}
- Explicitly upvoted papers (last 14 days):
${upText || "  * None"}
- Explicitly downvoted papers & avoid list (last 14 days):
${downText || "  * None"}

### [3. Today's L2 Candidate Paper Pool (${(l3Context.candidates || []).length} total)]
${candText}`
        : `### 【1. 本追踪主题显式配置】
- 追踪主题名称：${l3Context.trackerName}
- 自然语言追踪描述：${l3Context.intentDescription}
- 严格边界限制：${(l3Context.strictBoundaries || []).join("；") || "无"}
- 负向排除规则：${(l3Context.negativeFilters || []).join("；") || "无"}
- 追踪实体：${JSON.stringify(l3Context.trackedEntities || {})}
- 每日配额上限 (daily_quota)：${l3Context.dailyQuota} 篇
- 绝对质量线 (quality_threshold)：${l3Context.qualityThreshold.toFixed(1)} / 10.0
- 宁缺毋滥严格模式：${l3Context.strictMode ? "开启" : "关闭"}

### 【2. 本主题显式锚点记忆（仅限用户主动操作）】
- 用户设定的种子论文：
${seedText || "  * 暂无"}
- 近 14 天显式点赞论文：
${upText || "  * 暂无"}
- 近 14 天显式点踩与避雷记录：
${downText || "  * 暂无"}

### 【3. 今日 L2 候选论文池（共 ${(l3Context.candidates || []).length} 篇）】
${candText}`;

      try {
        const content = await invokeChatCompletion(reasoning, {
          op: "L3",
          system:
            l3Context.locale === "en" ? L3_SYSTEM_PROMPT_EN : L3_SYSTEM_PROMPT,
          user: userPrompt,
          temperature: 0.25,
          maxTokens: 4096,
          timeoutMs: 180_000,
          idleTimeoutMs: 45_000,
          jsonMode: true,
          disableThinking: true,
          maxReasoningChars: 12_000,
          fetchImpl,
        });
        const parsed = extractJsonObject(content);
        if (!parsed || !Array.isArray(parsed.selected_papers)) {
          console.warn("[paper-tracking] L3 JSON parse fallback");
          return {
            ...heuristic(),
            mode: "heuristic-fallback",
            reason: t("L3 returned invalid JSON", "L3 返回 JSON 解析失败"),
          };
        }
        return { ...parsed, mode: "llm" };
      } catch (err) {
        const reason = String(err?.message || err).slice(0, 160);
        console.warn("[paper-tracking] L3 LLM fallback:", reason);
        return { ...heuristic(), mode: "heuristic-fallback", reason };
      }
    },

    async synthesizeTopicArticle({
      subscription,
      existingArticle,
      previousEntries = [],
      newPapers = [],
      batchDate,
      onProgress = null,
      locale = "zh-CN",
    }) {
      const isEn = locale === "en";
      const heuristic = () => {
        const grouped = new Map();
        for (const p of newPapers) {
          const key = p.tags?.[0] || (isEn ? "Key Advances" : "核心进展");
          if (!grouped.has(key)) grouped.set(key, []);
          grouped.get(key).push(p);
        }
        const topIds = newPapers.slice(0, 4).map((p) => p.arxivBaseId);
        const citeInline = (list) =>
          list
            .slice(0, 3)
            .map((p) => `[[${p.arxivBaseId}]]`)
            .join("");
        const openCount = newPapers.filter((p) => p.hasCode).length;
        const threads = Array.from(grouped.entries())
          .slice(0, 4)
          .map(([heading, list]) => ({
            heading: isEn
              ? `${heading}: Direction Evolution`
              : `${heading}方向演进`,
            summary: isEn
              ? `This issue includes ${list.length} representative works in this direction, validating key entry points around "${list[0].title}" ${citeInline(list)}.`
              : `本期在该方向收录 ${list.length} 篇代表性工作，重点围绕「${list[0].title}」等切入点展开验证 ${citeInline(list)}。`,
            takeaways: isEn
              ? [
                  `Representative paper: ${list[0].title.slice(0, 60)}`,
                  list.some((p) => p.hasCode)
                    ? "Open-source implementations are available for reproduction and ablation"
                    : "Currently dominated by method and benchmark validation",
                ]
              : [
                  `代表论文：${list[0].title.slice(0, 60)}`,
                  list.some((p) => p.hasCode)
                    ? "该方向已有开源实现可供复现与消融"
                    : "目前以方法与基准验证为主",
                ],
            cited_ids: list.map((p) => p.arxivBaseId),
          }));
        const sections = Array.from(grouped.entries())
          .slice(0, 3)
          .map(([heading, list]) => ({
            heading: isEn ? `${heading}: New Progress` : `${heading}新进展`,
            body: list
              .map((p) =>
                isEn
                  ? `${p.title} (${p.hasCode ? "open source" : "not yet open source"}) addresses key bottlenecks: ${String(p.tldr || p.abstract || "").slice(0, 140)} [[${p.arxivBaseId}]].`
                  : `${p.title}（${p.hasCode ? "已开源" : "暂未开源"}）针对关键瓶颈提出改进：${String(p.tldr || p.abstract || "").slice(0, 140)} [[${p.arxivBaseId}]]。`,
              )
              .join(""),
            cited_ids: list.map((p) => p.arxivBaseId),
          }));
        return {
          article_title:
            existingArticle?.title ||
            (isEn
              ? `${subscription.name}: Evolving Technical Landscape & Progress Archive`
              : `${subscription.name}：持续演进的技术全景与进展档案`),
          article_subtitle: isEn
            ? `Continuously curating high-quality research around "${subscription.name}"; ${newPapers.length} new papers this issue (${openCount} open source)`
            : `围绕「${subscription.name}」持续沉淀高质量研究，本期新增 ${newPapers.length} 篇（其中 ${openCount} 篇开源）`,
          executive_overview: isEn
            ? `This topic continuously tracks and structures research around "${subscription.name}". Batch ${batchDate} includes ${newPapers.length} highly relevant papers ${citeInline(newPapers)}, with ${openCount} providing open-source code or weights. Focus is shifting from isolated fine-tuning toward system-level controllability, generalization validation, and efficient closed-loop evaluation.`
            : `本专题围绕「${subscription.name}」进行持续跟踪与结构化积累。${batchDate} 批次共纳入 ${newPapers.length} 篇高相关论文 ${citeInline(newPapers)}，其中 ${openCount} 篇已提供开源代码或权重。核心关注点正从单一模块微调转向系统级可控性、泛化验证与高效闭环评估。`,
          key_threads: threads,
          open_questions: [
            {
              question: isEn
                ? "Where are the stability boundaries of new methods in real-world complex environments and long-horizon tasks?"
                : "新方法在真实复杂环境与长程任务下的稳定性边界在哪里？",
              context: isEn
                ? `Further verify out-of-distribution generalization and compute cost against this batch's experimental setups ${topIds
                    .slice(0, 2)
                    .map((id) => `[[${id}]]`)
                    .join("")}.`
                : `需结合本期新入库论文的实验设置进一步核查分布外泛化与算力开销 ${topIds
                    .slice(0, 2)
                    .map((id) => `[[${id}]]`)
                    .join("")}。`,
              cited_ids: topIds.slice(0, 2),
            },
          ],
          chronicle_headline: isEn
            ? `${batchDate} update: ${newPapers.length} new advances added to "${subscription.name}"`
            : `${batchDate} 更新：${newPapers.length} 篇新进展纳入「${subscription.name}」`,
          chronicle_delta_summary: isEn
            ? `Selected ${newPapers.length} new papers from the multi-source pool into the topic map, covering ${Array.from(grouped.keys()).slice(0, 3).join(", ")} and other key subtopics.`
            : `本期从多源底池严选 ${newPapers.length} 篇新论文并入主题脉络，涵盖 ${Array.from(grouped.keys()).slice(0, 3).join("、")} 等关键子方向。`,
          chronicle_sections: sections,
          mode: "heuristic",
        };
      };

      if (!reasoning) return heuristic();

      const existingSection = existingArticle
        ? isEn
          ? `### [Existing Living Review (Current Version v${existingArticle.version})]
- Current title: ${existingArticle.title}
- Current executive overview:\n${String(existingArticle.executive_overview || "")}
- Existing key threads: ${JSON.stringify((existingArticle.key_threads || []).slice(0, 4))}
- Recent updates: ${previousEntries.map((e) => `[#${e.entry_number} ${e.batch_date}] ${e.headline}`).join("; ") || "None"}`
          : `### 【既有活体综述（当前版本 v${existingArticle.version}）】
- 当前标题：${existingArticle.title}
- 当前全景导语：\n${String(existingArticle.executive_overview || "")}
- 既有核心脉络：${JSON.stringify((existingArticle.key_threads || []).slice(0, 4))}
- 历史最近更新：${previousEntries.map((e) => `[#${e.entry_number} ${e.batch_date}] ${e.headline}`).join("；") || "无"}`
        : isEn
          ? "### [Existing Living Review]\nThis is the inaugural issue (v1). Build the first clear, structured, engaging panoramic overview for readers."
          : "### 【既有活体综述】\n当前为首次创刊（v1），请为读者搭好第一版通俗、有脉络、能一口气读懂的全景综述。";

      // 1M context window: pass FULL paper abstracts without truncation
      const papersSection = newPapers
        .map(
          (p) => `---
- paper_id: ${p.arxivBaseId}
- source: ${p.source}
- title: ${p.title}
- authors_orgs: ${(p.authors || []).slice(0, 6).join(", ")} / ${(p.affiliations || []).slice(0, 3).join(", ")}
- has_code: ${Boolean(p.hasCode)}
- community_upvotes: ${Number(p.communityUpvotes || 0)}
- abstract: ${String(p.abstract || "")}`,
        )
        .join("\n");

      const systemPrompt = isEn
        ? `You are the lead science editor at MobileSci, turning frontier AI papers into lucid, deeply engaging serialized articles that both newcomers and domain experts love to read.

### Writing Rules
1. **Plain, vivid academic English**: Avoid dry abstract-paraphrasing. Whenever introducing a technical term or acronym, explain it clearly with an intuitive analogy on first mention.
2. **Problem-driven narrative**: Start from the real-world bottleneck -> group the new works into key breakthroughs -> include one crisp **Markdown comparison table** (Approach | Plain-language idea | Problem solved | Code) -> close with honest limitations and open challenges.
3. **Zero citation hallucinations**: Cite only real input IDs inline as \`[[paper_id]]\` (e.g., \`[[2612.40964]]\`). Never invent IDs.
4. **Output strictly using these three markers (no JSON wrapper around prose):**

===META_JSON===
{"article_title":"Compelling 6–12 word title","article_subtitle":"One-sentence subtitle summarizing the core theme","chronicle_headline":"Concise update headline","chronicle_delta_summary":"40–80 word summary of what moved forward in this batch, citing [[paper_id]]","key_threads":[{"heading":"Short technical thread","summary":"40–70 word explanation citing [[paper_id]]","takeaways":["Takeaway 1","Takeaway 2"],"cited_ids":["id"]}],"open_questions":[{"question":"Open challenge question","context":"Brief context citing [[paper_id]]","cited_ids":["id"]}]}
===OVERVIEW_MD===
(180–300 words of accessible Markdown overview framing the field and how this batch fits together, using **bold**, a \`> blockquote\`, and [[paper_id]] citations.)
===CHRONICLE_MD===
(700–1200 words of structured Markdown analysis across 3–4 \`### headings\`, including one standard Markdown comparison table and [[paper_id]] citations.)`
        : `你是 MobileSci 的金牌科技科普专栏主编，擅长把艰深的前沿 AI 论文写成像《晚点 / 极客公园 / 机器之心》那样**外行小白能一口气看懂、内行专家看了也点头认可**的深度连载文章。

### 写作铁律（最重要！）
1. **绝对说人话，拒绝论文翻译腔与英文堆砌**：
   - 正文必须流畅好读、自然分段，让刚入门的小白也能看懂“这些科学家到底在解决什么现实难题”。
   - **每当首次出现专业名词或英文缩写**（例如 VLA、世界模型、JEPA、Sim2Real、SE(3)、触觉残差、on-policy 蒸馏等），必须顺手用一句大白话 + **生活化比喻**讲清楚它是什么！
     - 好例子：“所谓的 **VLA 模型**，你可以把它想象成给机器人装了一个‘能看懂图、能听懂指令、还能直接指挥手脚动起来’的一体化大脑 [[paper_id]]。”
     - 坏例子：“MF-OPD 提出了一种面向 Multi-Task Flow VLA 的 on-policy distillation 方法。”（严禁这么写！）
2. **用问题驱动故事线，绝不按“论文1…论文2…”点名流水账**：
   - 围绕读者最关心的逻辑层层推进：先抛出现实痛点（为什么现在的机器人总笨手笨脚？）→ 再讲这一期的新研究想出了哪几招妙计 → 用一张清晰的 **Markdown 横向对比表格** 让读者一眼看懂不同方案各自解决什么问题、有没有开源 → 最后点出离真正走进生活还差哪几步。
3. **学术引用零幻觉**：
   - 文中提到某篇论文的观点、比喻支撑或实测结论时，在句中/句末用 \`[[paper_id]]\` 标注真实输入 ID（例如 \`[[2612.40964]]\`）。严禁编造任何未提供的 ID！
   - 这样小白顺畅通读大白话文章，想深究的读者点一下角标 \`[1]\` 就能滑出右侧抽屉看原论文、代码和精读追问。
4. **严格按以下三个分隔标记输出（不要用 JSON 包裹长文正文，避免任何转义问题！）**：

===META_JSON===
{"article_title":"14~24字吸引人且准确的主标题","article_subtitle":"18~36字一句话副标题，用人话说清核心主线","chronicle_headline":"14~24字本期进展标题","chronicle_delta_summary":"60~110字大白话总结本期相比以往到底往前推进了哪一步，含[[paper_id]]","key_threads":[{"heading":"通俗易懂的技术主线名（6~14字）","summary":"70~120字大白话概括这条路线在干嘛、为什么重要，含[[paper_id]]","takeaways":["一句话人话结论1","一句话人话结论2"],"cited_ids":["id"]}],"open_questions":[{"question":"用人话提出的关键悬念或未解难题","context":"40~80字通俗背景说明，含[[paper_id]]","cited_ids":["id"]}]}
===OVERVIEW_MD===
（这里写 300~500 字的**领域全景导读**，使用自然多段 Markdown：第一段用生活场景解释这个领域到底是什么、为什么火；第二段讲清本期这些新研究合在一起拼出了什么大图景，以及它们如何互补。适当使用 **加粗** 和 \`> 金句引用块\`，包含 [[paper_id]] 角标。）
===CHRONICLE_MD===
（这里写 1400~2400 字的**本期深度连载长文**，分 3~4 个 \`### 小标题\` 展开，如：
### 痛点：为什么让机器人干活还是这么难？
### 破局：这批新研究想出的几招妙计
### 一张表看懂：本期新方案横评（必须包含一个标准的 Markdown 表格，列如：方案 | 用大白话讲它在干嘛 | 解决什么痛点 | 开源情况）
### 冷静看边界：离真正好用还差哪几步？
正文多段落、有节奏感、穿插生活比喻、**加粗关键结论**、列表要点和 \`[[paper_id]]\` 引用。）`;

      const userPrompt = isEn
        ? `### [Tracking Topic Boundaries]
- Topic name: ${subscription.name}
- Tracking description: ${subscription.intent_description}
- Batch date: ${batchDate}

${existingSection}

### [Full Details of Newly Selected Papers This Issue (${newPapers.length} total; cite strictly by paper_id)]
${papersSection}`
        : `### 【追踪主题边界】
- 主题名称：${subscription.name}
- 追踪描述：${subscription.intent_description}
- 本期批次日期：${batchDate}

${existingSection}

### 【本期新增入选论文完整信息（共 ${newPapers.length} 篇，引用请严格使用其 paper_id）】
${papersSection}`;

      const disableThinking = thinkingMode !== "on";
      const content = await invokeChatCompletion(reasoning, {
        op: "L4",
        system: systemPrompt,
        user: userPrompt,
        temperature: 0.45,
        maxTokens: disableThinking ? 8192 : 16384,
        timeoutMs: 300_000,
        idleTimeoutMs: 60_000,
        jsonMode: false,
        disableThinking,
        maxReasoningChars: 24_000,
        onProgress,
        fetchImpl,
      });
      const parsed = parseMarkedArticleOutput(content);
      if (!parsed) {
        const rawStr = String(content || "");
        console.error("[paper-tracking] Article parse failed.", {
          length: rawStr.length,
          hasMeta: /META_JSON/i.test(rawStr),
          hasOverview: /OVERVIEW_MD/i.test(rawStr),
          hasChronicle: /CHRONICLE_MD/i.test(rawStr),
          head: rawStr.slice(0, 500),
          tail: rawStr.slice(-400),
        });
        throw new Error(
          isEn
            ? "Failed to parse the generated article format. Click Rewrite to retry."
            : "大模型返回的文章格式解析失败，请点击重新撰写重试",
        );
      }
      return parsed;
    },
  };
}
