import { appHref } from "../../appBasePath";
import type { AuthSessionSource } from "../AuthSession";
import { isCloudWorkspace } from "../CloudWorkspace";
import type {
  DeliveryItemStatus,
  DownvoteReason,
  SeedPaperSummary,
  StructuredProfile,
  SubscriptionDraftPayload,
  TopicArticle,
  TrackingArticleResponse,
  TrackingBackgroundJob,
  TrackingBriefResponse,
  TrackingDeliveryItem,
  TrackingMetaResponse,
  TrackingSubscription,
} from "./trackingTypes";

export function trackingBaseUrl(
  accountUrl: string,
  sessionSource?: AuthSessionSource | null,
): string {
  if (sessionSource === "gateway") {
    return appHref("/api/platform-gateway/paper-tracking");
  }
  if (isCloudWorkspace()) {
    return "/api/platform/paper-tracking";
  }
  const trimmed = accountUrl.replace(/\/$/, "");
  return `${trimmed}/api/platform/paper-tracking`;
}

export function trackingEndpointUrl(base: string, path: string): string {
  const cleanBase = base.replace(/\/$/, "");
  const cleanPath = path.replace(/^\/+/, "");
  return cleanPath ? `${cleanBase}/${cleanPath}` : cleanBase;
}

async function trackingRequest<T>(
  base: string,
  path: string,
  init: RequestInit = {},
): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body !== undefined && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  const response = await fetch(trackingEndpointUrl(base, path), {
    ...init,
    headers,
    credentials: "include",
    cache: "no-store",
  });
  if (!response.ok) {
    const err = (await response.json().catch(() => null)) as {
      error?: string;
    } | null;
    throw new Error(err?.error || `请求失败（${response.status}）`);
  }
  return response.json() as Promise<T>;
}

export function fetchTrackingMeta(
  base: string,
  signal?: AbortSignal,
): Promise<TrackingMetaResponse> {
  return trackingRequest(base, "meta", { signal });
}

export function fetchTrackingSubscriptions(
  base: string,
  signal?: AbortSignal,
): Promise<{ subscriptions: TrackingSubscription[] }> {
  return trackingRequest(base, "subscriptions", { signal });
}

export function createTrackingSubscription(
  base: string,
  payload: SubscriptionDraftPayload,
): Promise<{
  subscription: TrackingSubscription;
  job?: TrackingBackgroundJob | null;
}> {
  return trackingRequest(base, "subscriptions", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export function updateTrackingSubscription(
  base: string,
  id: string,
  payload: Partial<SubscriptionDraftPayload>,
): Promise<{
  subscription: TrackingSubscription;
  job?: TrackingBackgroundJob | null;
}> {
  return trackingRequest(base, `subscriptions/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(payload),
  });
}

export function deleteTrackingSubscription(
  base: string,
  id: string,
): Promise<{ ok: boolean }> {
  return trackingRequest(base, `subscriptions/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

export function extractTrackingProfile(
  base: string,
  intentDescription: string,
): Promise<
  StructuredProfile & {
    suggested_categories: string[];
    mode: string;
  }
> {
  return trackingRequest(base, "extract-profile", {
    method: "POST",
    body: JSON.stringify({ intentDescription }),
  });
}

export function resolveSeedPapers(
  base: string,
  inputs: string[],
): Promise<{
  papers: SeedPaperSummary[];
  invalid: string[];
  notFound: string[];
}> {
  return trackingRequest(base, "seeds/resolve", {
    method: "POST",
    body: JSON.stringify({ inputs }),
  });
}

export function addSeedToSubscription(
  base: string,
  subscriptionId: string,
  arxivId: string,
): Promise<{ subscription: TrackingSubscription }> {
  return trackingRequest(
    base,
    `subscriptions/${encodeURIComponent(subscriptionId)}/seeds`,
    {
      method: "POST",
      body: JSON.stringify({ arxivId }),
    },
  );
}

export function fetchTrackingBrief(
  base: string,
  subscriptionId: string,
  options: { mode?: "daily" | "weekly"; batchDate?: string; signal?: AbortSignal } = {},
): Promise<TrackingBriefResponse> {
  const params = new URLSearchParams({ subscriptionId });
  if (options.mode) params.set("mode", options.mode);
  if (options.batchDate) params.set("batchDate", options.batchDate);
  return trackingRequest(base, `brief?${params.toString()}`, {
    signal: options.signal,
  });
}

export function triggerTrackingRun(
  base: string,
  subscriptionId: string,
  options: { batchDate?: string; forceSync?: boolean } = {},
): Promise<{
  accepted?: boolean;
  job?: TrackingBackgroundJob | null;
}> {
  return trackingRequest(
    base,
    `subscriptions/${encodeURIComponent(subscriptionId)}/run`,
    {
      method: "POST",
      body: JSON.stringify(options),
    },
  );
}

export function updateDeliveryStatus(
  base: string,
  deliveryId: string,
  status: DeliveryItemStatus,
): Promise<{ id: string; status: DeliveryItemStatus }> {
  return trackingRequest(
    base,
    `deliveries/${encodeURIComponent(deliveryId)}/status`,
    {
      method: "POST",
      body: JSON.stringify({ status }),
    },
  );
}

export function extractBlockTopicPhrase(
  base: string,
  arxivBaseId: string,
): Promise<{ phrase: string }> {
  return trackingRequest(base, "feedback/extract-block-phrase", {
    method: "POST",
    body: JSON.stringify({ arxivBaseId }),
  });
}

export function submitTrackingFeedback(
  base: string,
  payload: {
    subscriptionId?: string;
    arxivBaseId: string;
    signalScope?: "ranking_active" | "proposal_only";
    eventType: "upvote" | "downvote" | "add_seed" | "block_topic" | "deep_read";
    reasonTag?: DownvoteReason;
    blockPhrase?: string;
    extractedNotes?: string;
  },
): Promise<{ ok: boolean; addedFilter: string | null }> {
  return trackingRequest(base, "feedback", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export function fetchTrackingArticle(
  base: string,
  subscriptionId: string,
  options?: AbortSignal | { version?: number | null; signal?: AbortSignal },
): Promise<TrackingArticleResponse> {
  const signal = options instanceof AbortSignal ? options : options?.signal;
  const version =
    options && !(options instanceof AbortSignal) ? options.version : null;
  const params = new URLSearchParams({ subscriptionId });
  if (typeof version === "number" && Number.isInteger(version) && version > 0) {
    params.set("version", String(version));
  }
  return trackingRequest(base, `article?${params.toString()}`, { signal });
}

export function triggerArticleSynthesize(
  base: string,
  subscriptionId: string,
  options: { batchDate?: string } = {},
): Promise<{
  accepted?: boolean;
  job?: TrackingBackgroundJob | null;
}> {
  return trackingRequest(
    base,
    `subscriptions/${encodeURIComponent(subscriptionId)}/synthesize`,
    {
      method: "POST",
      body: JSON.stringify(options),
    },
  );
}

function replaceInlineCitationsForMarkdown(
  text: string,
  citationIndex: Record<string, number>,
): string {
  return String(text || "").replace(/\[\[([^\[\]\s]{2,48})\]\]/g, (_, id) => {
    const num = citationIndex[id];
    return num ? `[${num}]` : "";
  });
}

export function exportArticleToMarkdown(
  subscription: Pick<TrackingSubscription, "name" | "intentDescription">,
  data: TrackingArticleResponse,
): string {
  const article = data.article;
  if (!article) return "";
  const idx = article.citationIndex || {};
  const fmt = (t: string) => replaceInlineCitationsForMarkdown(t, idx);
  const lines: string[] = [
    `# ${article.title}`,
    "",
    article.subtitle ? `> ${article.subtitle}` : "",
    "",
    `- **追踪主题**：${subscription.name}`,
    `- **当前版本**：v${article.version}`,
    `- **累计更新**：${article.totalUpdates} 期`,
    `- **沉淀文献**：${article.totalPapersIntegrated} 篇`,
    article.lastBatchDate ? `- **最近更新**：${article.lastBatchDate}` : "",
    "",
    "## 领域全景综述",
    "",
    fmt(article.executiveOverview),
    "",
  ];

  if (article.keyThreads.length > 0) {
    lines.push("## 核心技术脉络", "");
    for (const thread of article.keyThreads) {
      lines.push(`### ${thread.heading}`, "", fmt(thread.summary), "");
      for (const tk of thread.takeaways || []) {
        lines.push(`- ${fmt(tk)}`);
      }
      lines.push("");
    }
  }

  if (article.openQuestions.length > 0) {
    lines.push("## 关键分歧与研究前沿", "");
    for (const q of article.openQuestions) {
      lines.push(`- **${fmt(q.question)}**：${fmt(q.context)}`);
    }
    lines.push("");
  }

  if (data.entries.length > 0) {
    lines.push("## 研究进展编年史", "");
    for (const entry of data.entries) {
      lines.push(
        `### 更新 #${String(entry.entryNumber).padStart(2, "0")} · ${entry.batchDate} — ${entry.headline}`,
        "",
        `> ${fmt(entry.deltaSummary)}`,
        "",
      );
      for (const sec of entry.sections || []) {
        lines.push(`#### ${sec.heading}`, "", fmt(sec.body), "");
      }
    }
  }

  const orderedRefs = Object.entries(idx)
    .sort((a, b) => Number(a[1]) - Number(b[1]))
    .map(([id, num]) => {
      const item = data.citationsById[id];
      if (!item) return null;
      const url = item.paper.pdfUrl || item.paper.externalUrl || "";
      return `[${num}] ${item.paper.title} (${id})${url ? ` — ${url}` : ""}`;
    })
    .filter((line): line is string => Boolean(line));

  if (orderedRefs.length > 0) {
    lines.push("## 参考文献", "", ...orderedRefs, "");
  }

  return lines.filter((line, i, arr) => !(line === "" && arr[i - 1] === "")).join("\n");
}

export function buildArticleDiscussionPrompt(
  subscription: Pick<TrackingSubscription, "name" | "intentDescription">,
  article: TopicArticle,
  focusQuestion?: string,
): string {
  const lines = [
    `我正在持续追踪研究主题「${subscription.name}」（当前活体文章 v${article.version}，累计沉淀 ${article.totalPapersIntegrated} 篇文献）。`,
    "",
    `### 主题全景摘要`,
    article.executiveOverview.replace(/\[\[([^\[\]\s]+)\]\]/g, "($1)"),
    "",
    article.keyThreads.length
      ? `### 核心技术脉络\n${article.keyThreads.map((t) => `- **${t.heading}**：${t.summary.replace(/\[\[([^\[\]\s]+)\]\]/g, "($1)")}`).join("\n")}`
      : "",
    "",
    focusQuestion?.trim()
      ? `请围绕以下开放研究问题展开深度剖析，给出可能的技术路径、实验验证思路与潜在风险：\n> ${focusQuestion.trim()}`
      : "请结合上述研究脉络，帮我梳理接下来 3~6 个月最值得押注的技术突破口与可复现切入点。",
  ];
  return lines.filter(Boolean).join("\n");
}

export function buildDeepReadHookPrompt(
  item: TrackingDeliveryItem,
  focusQuestion?: string,
): string {
  const lines = [
    "请对以下论文进行结构化深度精读：",
    `- **标题**：${item.paper.title}`,
    `- **arXiv ID**：${item.arxivBaseId}`,
    `- **PDF**：${item.paper.pdfUrl}`,
    item.paper.authors.length
      ? `- **作者**：${item.paper.authors.slice(0, 6).join(", ")}`
      : "",
    item.paper.codeUrls.length
      ? `- **代码/资源**：${item.paper.codeUrls.slice(0, 2).join(" , ")}`
      : "",
    `- **命中依据**：${item.personalizedRationale}`,
    `- **核心摘要（TL;DR）**：${item.tldr}`,
    "",
    focusQuestion?.trim()
      ? `请**优先围绕以下技术追问**结合论文原文与方法细节给出严谨剖析，再补充整体架构评估：\n> ${focusQuestion.trim()}`
      : "请按「核心问题与假设边界 → 方法架构与关键创新 → 实验消融与基线公平性 → 对我当前研究的借鉴与局限」四部分展开深度精读。",
  ];
  return lines.filter(Boolean).join("\n");
}
