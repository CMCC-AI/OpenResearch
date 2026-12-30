import { appHref } from "../../appBasePath";
import { m } from "../../paraglide/messages.js";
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

function withActiveLocaleHeaders(headers?: HeadersInit): Headers {
  const merged = new Headers(headers);
  let locale = "en";
  try {
    const raw =
      (typeof localStorage !== "undefined" ? localStorage.getItem("orx:locale") : null) ||
      (typeof document !== "undefined" ? document.documentElement.lang : null);
    if (raw) {
      const cleaned = raw.trim().split(/[.@]/)[0].trim().toLowerCase();
      if (cleaned === "zh" || cleaned.startsWith("zh-") || cleaned.startsWith("zh_")) {
        locale = "zh-CN";
      }
    }
  } catch {
    // Ignore storage access errors in restricted contexts.
  }
  if (!merged.has("x-orx-locale")) merged.set("X-Orx-Locale", locale);
  if (!merged.has("accept-language")) merged.set("Accept-Language", locale);
  return merged;
}

async function trackingRequest<T>(
  base: string,
  path: string,
  init: RequestInit = {},
): Promise<T> {
  const headers = withActiveLocaleHeaders(init.headers);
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
    throw new Error(
      err?.error || m.tracking_request_failed({ status: response.status }),
    );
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
    m.tracking_md_topic({ name: subscription.name }),
    m.tracking_md_version({ version: article.version }),
    m.tracking_md_updates({ count: article.totalUpdates }),
    m.tracking_md_papers({ count: article.totalPapersIntegrated }),
    article.lastBatchDate
      ? m.tracking_md_last_updated({ date: article.lastBatchDate })
      : "",
    "",
    m.tracking_md_overview_heading(),
    "",
    fmt(article.executiveOverview),
    "",
  ];

  if (article.keyThreads.length > 0) {
    lines.push(m.tracking_md_threads_heading(), "");
    for (const thread of article.keyThreads) {
      lines.push(`### ${thread.heading}`, "", fmt(thread.summary), "");
      for (const tk of thread.takeaways || []) {
        lines.push(`- ${fmt(tk)}`);
      }
      lines.push("");
    }
  }

  if (article.openQuestions.length > 0) {
    lines.push(m.tracking_md_questions_heading(), "");
    for (const q of article.openQuestions) {
      lines.push(`- **${fmt(q.question)}**：${fmt(q.context)}`);
    }
    lines.push("");
  }

  if (data.entries.length > 0) {
    lines.push(m.tracking_md_chronicle_heading(), "");
    for (const entry of data.entries) {
      lines.push(
        m.tracking_md_update_heading({
          num: String(entry.entryNumber).padStart(2, "0"),
          date: entry.batchDate,
          headline: entry.headline,
        }),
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
    lines.push(m.tracking_md_refs_heading(), "", ...orderedRefs, "");
  }

  return lines.filter((line, i, arr) => !(line === "" && arr[i - 1] === "")).join("\n");
}

export function buildArticleDiscussionPrompt(
  subscription: Pick<TrackingSubscription, "name" | "intentDescription">,
  article: TopicArticle,
  focusQuestion?: string,
): string {
  const lines = [
    m.tracking_prompt_topic_intro({
      name: subscription.name,
      version: article.version,
      count: article.totalPapersIntegrated,
    }),
    "",
    m.tracking_prompt_overview_heading(),
    article.executiveOverview.replace(/\[\[([^\[\]\s]+)\]\]/g, "($1)"),
    "",
    article.keyThreads.length
      ? `${m.tracking_prompt_threads_heading()}\n${article.keyThreads
          .map((t) =>
            m.tracking_prompt_thread_item({
              heading: t.heading,
              summary: t.summary.replace(/\[\[([^\[\]\s]+)\]\]/g, "($1)"),
            }),
          )
          .join("\n")}`
      : "",
    "",
    focusQuestion?.trim()
      ? m.tracking_prompt_focus_question({ question: focusQuestion.trim() })
      : m.tracking_prompt_default_question(),
  ];
  return lines.filter(Boolean).join("\n");
}

export function buildDeepReadHookPrompt(
  item: TrackingDeliveryItem,
  focusQuestion?: string,
): string {
  const lines = [
    m.tracking_deepread_intro(),
    m.tracking_deepread_title({ title: item.paper.title }),
    `- **arXiv ID**：${item.arxivBaseId}`,
    `- **PDF**：${item.paper.pdfUrl}`,
    item.paper.authors.length
      ? m.tracking_deepread_authors({
          authors: item.paper.authors.slice(0, 6).join(", "),
        })
      : "",
    item.paper.codeUrls.length
      ? m.tracking_deepread_code({
          urls: item.paper.codeUrls.slice(0, 2).join(" , "),
        })
      : "",
    m.tracking_deepread_rationale({ rationale: item.personalizedRationale }),
    m.tracking_deepread_tldr({ tldr: item.tldr }),
    "",
    focusQuestion?.trim()
      ? m.tracking_deepread_focus_question({ question: focusQuestion.trim() })
      : m.tracking_deepread_default_question(),
  ];
  return lines.filter(Boolean).join("\n");
}
