export type TrackStatus = "draft" | "active" | "paused" | "archived";
export type DeliveryItemStatus =
  | "unread"
  | "viewed"
  | "deep_reading"
  | "bookmarked"
  | "dismissed";
export type DownvoteReason =
  | "off_topic"
  | "incremental"
  | "duplicate"
  | "block_topic";

export interface StructuredProfile {
  core_topics: string[];
  method_preferences: string[];
  strict_boundaries: string[];
}

export interface TrackedEntities {
  authors: string[];
  orgs: string[];
  repos: string[];
}

export interface SeedPaperSummary {
  arxivBaseId: string;
  title: string;
  authors: string[];
  publishedDate: string;
  categories: string[];
}

export interface TrackingSubscription {
  id: string;
  name: string;
  trackStatus: TrackStatus;
  intentDescription: string;
  structuredProfile: StructuredProfile;
  negativeFilters: string[];
  trackedEntities: TrackedEntities;
  seedPaperIds: string[];
  seedPapers: SeedPaperSummary[];
  arxivCategories: string[];
  dailyQuota: number;
  qualityThreshold: number;
  strictMode: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface TrackingCategoryOption {
  code: string;
  label: string;
  group: string;
}

export interface TrackingTemplate {
  id: string;
  name: string;
  tagline: string;
  intentDescription: string;
  structuredProfile: StructuredProfile;
  negativeFilters: string[];
  arxivCategories: string[];
  dailyQuota: number;
  qualityThreshold: number;
  strictMode: boolean;
}

export interface TrackingMetaResponse {
  categories: TrackingCategoryOption[];
  quickExcludes: string[];
  templates: TrackingTemplate[];
  limits: {
    maxTrackers: number;
    maxSeeds: number;
    minQuota: number;
    maxQuota: number;
  };
  models: {
    fast: string | null;
    reasoning: string | null;
    embedding: string | null;
  };
  latestBatch: {
    batch_date: string;
    total_fetched: number;
    embedded_count: number;
    sync_status: string;
    last_synced_at: string;
  } | null;
}

export interface TrackingDeliveryItem {
  id: string;
  subscriptionId: string;
  batchDate: string;
  arxivBaseId: string;
  rankPosition: number;
  matchType: "core_match" | "entity_hit";
  l2Scores: {
    relevance?: number;
    novelty?: number;
    practicality?: number;
    final?: number;
  };
  l3QualityScore: number;
  personalizedRationale: string;
  tldr: string;
  tags: string[];
  deepReadHooks: string[];
  status: DeliveryItemStatus;
  feedback: {
    eventType: "upvote" | "downvote";
    reasonTag: DownvoteReason | null;
  } | null;
  paper: {
    arxivBaseId: string;
    latestVersion: string;
    title: string;
    abstract: string;
    authors: string[];
    affiliations: string[];
    categories: string[];
    publishedDate: string;
    pdfUrl: string;
    codeUrls: string[];
    hasCode: boolean;
    paperType: string | null;
    source?: string;
    externalUrl?: string | null;
    communityUpvotes?: number;
  };
  createdAt: string;
}

export interface TrackingNearMissPaper {
  arxivBaseId: string;
  title: string;
  categories: string[];
  hasCode: boolean;
  l2FinalScore: number;
  relevance: number;
  novelty: number;
  practicality: number;
  briefReason: string;
}

export interface TrackingDailyRun {
  batchDate: string;
  scannedCount: number;
  l1CandidateCount: number;
  l2PassedCount: number;
  selectedCount: number;
  dailyBriefHeadline: string;
  discardedNotes: { paper_id: string; reason: string }[];
  nearMissPapers: TrackingNearMissPaper[];
  funnelMeta: {
    l2Mode?: string;
    l2Stats?: {
      totalBatches: number;
      llmBatches: number;
      fallbackBatches: number;
      heuristicBatches: number;
      degradedReasons?: string[];
    };
    l3Mode?: string;
    l3FallbackReason?: string | null;
    failedStage?: string | null;
    embeddingEnabled?: boolean;
    highNoveltyBar?: boolean;
    strictMode?: boolean;
    sourceBreakdown?: Record<string, number>;
  };
  durationMs: number;
  runStatus: string;
  errorMessage?: string | null;
}

export interface TrackingBackgroundJob {
  subscriptionId: string;
  batchDate: string;
  status: "running" | "completed" | "failed";
  stage:
    | "queued"
    | "syncing"
    | "screening"
    | "writing"
    | "completed"
    | "failed";
  stageMessage: string;
  startedAt: string;
  updatedAt: string;
  finishedAt: string | null;
  scannedCount?: number;
  selectedCount?: number;
  articleVersion?: number | null;
  error?: string | null;
}

export interface TrackingWeeklyCluster {
  label: string;
  count: number;
  papers: TrackingDeliveryItem[];
}

export interface TrackingBriefResponse {
  mode: "daily" | "weekly";
  batchDate: string;
  availableDates: string[];
  run: TrackingDailyRun | null;
  items: TrackingDeliveryItem[];
  weeklyReview: {
    totalDelivered: number;
    positiveCount: number;
    deepReadCount: number;
    clusters: TrackingWeeklyCluster[];
  } | null;
  proposals: {
    id: string;
    proposal_type: string;
    summary_text: string;
    evidence_paper_ids: string[];
  }[];
}

export interface SubscriptionDraftPayload {
  name: string;
  trackStatus?: TrackStatus;
  intentDescription: string;
  structuredProfile: StructuredProfile;
  negativeFilters: string[];
  trackedEntities: TrackedEntities;
  seedPaperIds: string[];
  arxivCategories: string[];
  dailyQuota: number;
  qualityThreshold: number;
  strictMode: boolean;
}

export interface ArticleKeyThread {
  heading: string;
  summary: string;
  takeaways: string[];
  citedIds: string[];
}

export interface ArticleOpenQuestion {
  question: string;
  context: string;
  citedIds: string[];
}

export interface ArticleChronicleSection {
  heading: string;
  body: string;
  citedIds: string[];
}

export interface TopicArticle {
  subscriptionId: string;
  version: number;
  title: string;
  subtitle: string;
  executiveOverview: string;
  keyThreads: ArticleKeyThread[];
  openQuestions: ArticleOpenQuestion[];
  citationIndex: Record<string, number>;
  totalPapersIntegrated: number;
  totalUpdates: number;
  lastBatchDate: string | null;
  updatedAt: string;
}

export interface ArticleChronicleEntry {
  id: string;
  entryNumber: number;
  batchDate: string;
  headline: string;
  deltaSummary: string;
  sections: ArticleChronicleSection[];
  paperIds: string[];
  articleVersion: number;
  synthesisMode: string;
  createdAt: string;
}

export interface ArticleVersionSummary {
  version: number;
  batchDate: string | null;
  title: string;
  subtitle: string;
  totalPapersIntegrated: number;
  totalUpdates: number;
  createdAt: string;
}

export interface TrackingArticleResponse {
  article: TopicArticle | null;
  entries: ArticleChronicleEntry[];
  historyVersions?: ArticleVersionSummary[];
  latestVersion?: number | null;
  viewingVersion?: number | null;
  isHistorical?: boolean;
  activeJob?: TrackingBackgroundJob | null;
  latestRun: TrackingDailyRun | null;
  citationsById: Record<string, TrackingDeliveryItem>;
  pendingDeliveryCount: number;
}
