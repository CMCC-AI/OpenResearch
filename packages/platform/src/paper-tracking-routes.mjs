import { randomUUID } from "node:crypto";
import {
  normalizeArxivBaseId,
  normalizePaperId,
  resolveAndUpsertSeedPapers,
  syncDailyArxivPool,
} from "./paper-tracking-arxiv.mjs";
import {
  createTrackingAiClient,
  expandEnglishKeywords,
  resolveTrackingModelConfig,
} from "./paper-tracking-ai.mjs";
import {
  recomputeExplicitCentroids,
  runTrackingFunnelForSubscription,
} from "./paper-tracking-funnel.mjs";
import {
  loadTopicArticleBundle,
  updateTopicArticleFromBatch,
} from "./paper-tracking-article.mjs";
import {
  ARXIV_CATEGORY_CATALOG,
  QUICK_EXCLUDE_OPTIONS,
  TRACKING_PRESET_TEMPLATES,
  getLocalizedTrackingMeta,
} from "./paper-tracking-presets.mjs";
import { localize, requestLocale } from "./i18n.mjs";
import { check, HttpError } from "./security.mjs";
import { body } from "./tunnel.mjs";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuid = (v) => typeof v === "string" && UUID_RE.test(v);

const MAX_ACTIVE_TRACKERS_PER_USER = 3;
const MAX_SEEDS_PER_TRACKER = 10;
const VALID_STATUSES = new Set(["draft", "active", "paused", "archived"]);
const VALID_ITEM_STATUSES = new Set([
  "unread",
  "viewed",
  "deep_reading",
  "bookmarked",
  "dismissed",
]);
const VALID_REASONS = new Set([
  "off_topic",
  "incremental",
  "duplicate",
  "block_topic",
]);

async function readJsonBody(req) {
  const buf = await body(req, 64 * 1024);
  if (!buf.length) return {};
  try {
    const parsed = JSON.parse(buf.toString("utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed
      : {};
  } catch {
    throw new HttpError(
      400,
      localize(
        requestLocale(req),
        "Request body is not valid JSON",
        "请求体不是合法 JSON",
      ),
    );
  }
}

function cleanStringList(input, { max = 20, maxLen = 80 } = {}) {
  if (!Array.isArray(input)) return [];
  const seen = new Set();
  const out = [];
  for (const item of input) {
    const s = String(item || "").trim();
    if (!s || s.length > maxLen || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
    if (out.length >= max) break;
  }
  return out;
}

function serializeSubscription(row, seedPapersMap = new Map()) {
  const seedIds = Array.isArray(row.seed_paper_ids) ? row.seed_paper_ids : [];
  return {
    id: row.id,
    name: row.name,
    trackStatus: row.track_status,
    intentDescription: row.intent_description,
    structuredProfile: row.structured_profile || {
      core_topics: [],
      method_preferences: [],
      strict_boundaries: [],
    },
    negativeFilters: Array.isArray(row.negative_filters)
      ? row.negative_filters
      : [],
    trackedEntities: row.tracked_entities || {
      authors: [],
      orgs: [],
      repos: [],
    },
    seedPaperIds: seedIds,
    seedPapers: seedIds
      .map((id) => seedPapersMap.get(id))
      .filter(Boolean)
      .map((p) => ({
        arxivBaseId: p.arxiv_base_id,
        title: p.title,
        authors: Array.isArray(p.authors) ? p.authors.slice(0, 3) : [],
        publishedDate: p.published_date,
        categories: Array.isArray(p.categories) ? p.categories : [],
      })),
    arxivCategories: Array.isArray(row.arxiv_categories)
      ? row.arxiv_categories
      : [],
    dailyQuota: Number(row.daily_quota) || 8,
    qualityThreshold: Number(row.quality_threshold) || 7.0,
    strictMode: Boolean(row.strict_mode),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function serializeDeliveryRow(row) {
  return {
    id: row.id,
    subscriptionId: row.subscription_id,
    batchDate: row.batch_date,
    arxivBaseId: row.arxiv_base_id,
    rankPosition: Number(row.rank_position),
    matchType: row.match_type,
    l2Scores: row.l2_scores || {},
    l3QualityScore: Number(row.l3_quality_score) || 0,
    personalizedRationale: row.personalized_rationale,
    tldr: row.tldr,
    tags: Array.isArray(row.tags) ? row.tags : [],
    deepReadHooks: Array.isArray(row.deep_read_hooks)
      ? row.deep_read_hooks
      : [],
    status: row.delivery_item_status,
    feedback: row.latest_feedback || null,
    paper: {
      arxivBaseId: row.arxiv_base_id,
      latestVersion: row.latest_version,
      title: row.title,
      abstract: row.abstract,
      authors: Array.isArray(row.authors) ? row.authors : [],
      affiliations: Array.isArray(row.affiliations) ? row.affiliations : [],
      categories: Array.isArray(row.categories) ? row.categories : [],
      publishedDate: row.published_date,
      pdfUrl: row.pdf_url,
      codeUrls: Array.isArray(row.code_urls) ? row.code_urls : [],
      hasCode: Boolean(row.has_code),
      paperType: row.paper_type || null,
      source: row.source || "arxiv",
      externalUrl: row.external_url || null,
      communityUpvotes: Number(row.community_upvotes || 0),
    },
    createdAt: row.created_at,
  };
}

function buildWeeklyReview(items, locale = "zh-CN") {
  const clusterMap = new Map();
  for (const item of items) {
    const clusterKey =
      item.tags?.[0] ||
      item.paper?.categories?.[0] ||
      localize(locale, "Core Tracking", "核心追踪");
    if (!clusterMap.has(clusterKey)) clusterMap.set(clusterKey, []);
    clusterMap.get(clusterKey).push(item);
  }
  return {
    totalDelivered: items.length,
    positiveCount: items.filter(
      (i) =>
        i.feedback?.eventType === "upvote" ||
        i.status === "deep_reading" ||
        i.status === "bookmarked",
    ).length,
    deepReadCount: items.filter((i) => i.status === "deep_reading").length,
    clusters: Array.from(clusterMap.entries())
      .map(([label, papers]) => ({ label, count: papers.length, papers }))
      .sort((a, b) => b.count - a.count),
  };
}

export function paperTrackingRoutes({
  config,
  pool,
  json,
  limit,
  aiClientOverride = null,
  autoRunOnCreate = true,
  jobExecutorOverride = null,
}) {
  const lastManualRunAt = new Map();
  const activeJobs = new Map();

  async function persistRunningStub({
    subscriptionId,
    userId,
    batchDate,
    stage,
    stageMessage,
  }) {
    await pool
      .query(
        `INSERT INTO track_daily_runs (
           id, subscription_id, user_id, batch_date,
           scanned_count, l1_candidate_count, l2_passed_count, selected_count,
           daily_brief_headline, discarded_notes, near_miss_papers, funnel_meta,
           duration_ms, run_status, error_message, created_at
         ) VALUES (
           $1,$2,$3,$4::date,0,0,0,0,'','[]'::jsonb,'[]'::jsonb,
           jsonb_build_object('stage', $5::text, 'stageMessage', $6::text, 'startedAt', now()),
           0,'running',NULL,now()
         )
         ON CONFLICT (subscription_id, batch_date) DO UPDATE SET
           run_status = 'running',
           error_message = NULL,
           funnel_meta = COALESCE(track_daily_runs.funnel_meta, '{}'::jsonb) ||
             jsonb_build_object('stage', $5::text, 'stageMessage', $6::text, 'startedAt', now()),
           created_at = now()`,
        [randomUUID(), subscriptionId, userId, batchDate, stage, stageMessage],
      )
      .catch(() => {});
  }

  async function enqueueTrackingJob({
    sub,
    userId,
    batchDate,
    forceSync = false,
    mode = "full",
    locale = "zh-CN",
  }) {
    const existing = activeJobs.get(sub.id);
    if (existing && existing.status === "running") {
      return existing;
    }
    const nowIso = new Date().toISOString();
    const initialStage = mode === "synthesize" ? "writing" : "syncing";
    const initialMsg =
      mode === "synthesize"
        ? localize(
            locale,
            "Thinking deeply and drafting topic synthesis…",
            "正在深度思考并撰写专题文章…",
          )
        : localize(
            locale,
            "Syncing latest multi-source paper pool…",
            "正在同步最新多源文献池…",
          );
    const job = {
      subscriptionId: sub.id,
      userId,
      batchDate,
      status: "running",
      stage: initialStage,
      stageMessage: initialMsg,
      startedAt: nowIso,
      updatedAt: nowIso,
      finishedAt: null,
      scannedCount: 0,
      selectedCount: 0,
      articleVersion: null,
      error: null,
    };
    activeJobs.set(sub.id, job);

    const updateJob = (patch) => {
      const current = activeJobs.get(sub.id);
      if (!current) return;
      Object.assign(current, patch, { updatedAt: new Date().toISOString() });
    };

    await persistRunningStub({
      subscriptionId: sub.id,
      userId,
      batchDate,
      stage: initialStage,
      stageMessage: initialMsg,
    });

    const runWorker = async () => {
      try {
        if (jobExecutorOverride) {
          const out = await jobExecutorOverride({
            sub,
            userId,
            batchDate,
            forceSync,
            mode,
            updateJob,
          });
          updateJob({
            status: "completed",
            stage: "completed",
            stageMessage: localize(locale, "Completed", "已完成"),
            scannedCount: Number(out?.scannedCount ?? 0),
            selectedCount: Number(out?.selectedCount ?? 0),
            articleVersion: out?.articleVersion ?? null,
            finishedAt: new Date().toISOString(),
            error: null,
          });
          return;
        }

        const aiClient = await getAiClient();
        if (mode === "synthesize") {
          const maxPapers = Math.max(
            1,
            Math.min(20, Number(sub.daily_quota) || 8),
          );
          updateJob({
            stage: "writing",
            stageMessage: localize(
              locale,
              "Drafting topic synthesis…",
              "正在撰写专题文章…",
            ),
          });
          const papers = (
            await pool.query(
              `SELECT d.arxiv_base_id, d.tldr, d.personalized_rationale, d.tags,
                      p.title, p.abstract, p.authors, p.affiliations, p.source,
                      p.has_code, p.community_upvotes
               FROM track_daily_deliveries d
               JOIN arxiv_papers p ON p.arxiv_base_id = d.arxiv_base_id
               WHERE d.subscription_id = $1 AND d.batch_date = $2::date
               ORDER BY d.l3_quality_score DESC, d.rank_position ASC, d.created_at DESC
               LIMIT $3`,
              [sub.id, batchDate, maxPapers],
            )
          ).rows;
          const result = await updateTopicArticleFromBatch({
            pool,
            aiClient,
            subscription: sub,
            batchDate,
            newPapers: papers,
            locale,
            onProgress: ({ contentLen }) => {
              updateJob({
                stage: "writing",
                stageMessage:
                  contentLen > 0
                    ? localize(
                        locale,
                        `Drafting topic synthesis (~${contentLen} chars)…`,
                        `正在撰写专题文章（已生成约 ${contentLen} 字）…`,
                      )
                    : localize(
                        locale,
                        "Outlining article structure…",
                        "正在构思文章脉络…",
                      ),
                selectedCount: papers.length,
              });
            },
          });
          await pool
            .query(
              `UPDATE track_daily_runs
               SET run_status = 'completed',
                   error_message = NULL,
                   funnel_meta = COALESCE(funnel_meta, '{}'::jsonb) || '{"stage":"completed"}'::jsonb
               WHERE subscription_id = $1 AND batch_date = $2::date`,
              [sub.id, batchDate],
            )
            .catch(() => {});
          updateJob({
            status: "completed",
            stage: "completed",
            stageMessage: localize(
              locale,
              "Topic synthesis ready",
              "专题文章已生成",
            ),
            selectedCount: papers.length,
            articleVersion: result?.version ?? null,
            finishedAt: new Date().toISOString(),
            error: null,
          });
          return;
        }

        const poolCount = (
          await pool.query(
            `SELECT count(*)::int AS count FROM arxiv_papers
             WHERE published_date >= ($1::date - INTERVAL '14 days')
               AND categories && $2::text[]`,
            [batchDate, sub.arxiv_categories || []],
          )
        ).rows[0].count;
        if (poolCount < 15 || forceSync) {
          updateJob({
            stage: "syncing",
            stageMessage: localize(
              locale,
              "Syncing latest papers from arXiv / HuggingFace / OpenAlex…",
              "正在从 arXiv / HuggingFace / OpenAlex 同步最新文献…",
            ),
          });
          const topicKeywords = expandEnglishKeywords(
            [
              sub.name,
              sub.intent_description,
              ...(sub.structured_profile?.core_topics || []),
            ].join(" "),
          );
          await syncDailyArxivPool({
            pool,
            aiClient,
            categories: sub.arxiv_categories,
            topicKeywords,
            maxResults: 180,
            batchDate,
          }).catch((err) => {
            console.warn(
              "[paper-tracking] background sync error:",
              err?.message || err,
            );
          });
        }

        updateJob({
          stage: "screening",
          stageMessage: localize(
            locale,
            "Screening candidate papers against tracking rules…",
            "正在按追踪规则精准筛选候选论文…",
          ),
        });
        const runResult = await runTrackingFunnelForSubscription({
          pool,
          aiClient,
          subscriptionId: sub.id,
          batchDate,
          locale,
          onProgress: (p) => {
            updateJob({
              stage: p.stage,
              stageMessage: p.stageMessage,
              ...(p.scannedCount !== undefined
                ? { scannedCount: p.scannedCount }
                : {}),
              ...(p.selectedCount !== undefined
                ? { selectedCount: p.selectedCount }
                : {}),
            });
          },
        });
        lastManualRunAt.set(sub.id, Date.now());
        updateJob({
          status: "completed",
          stage: "completed",
          stageMessage: localize(
            locale,
            "Background curation and article update complete",
            "后台采编与文章更新完成",
          ),
          scannedCount: runResult.scannedCount,
          selectedCount: runResult.selectedCount,
          articleVersion: runResult.articleVersion ?? null,
          finishedAt: new Date().toISOString(),
          error: null,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn("[paper-tracking] background job failed:", msg);
        updateJob({
          status: "failed",
          stage: "failed",
          stageMessage: localize(
            locale,
            "Background generation failed. Click to retry.",
            "后台生成失败，可点击重试",
          ),
          error: msg.slice(0, 300),
          finishedAt: new Date().toISOString(),
        });
        await pool
          .query(
            `UPDATE track_daily_runs
             SET run_status = 'failed',
                 error_message = $3,
                 funnel_meta = COALESCE(funnel_meta, '{}'::jsonb) || '{"stage":"failed"}'::jsonb
             WHERE subscription_id = $1 AND batch_date = $2::date`,
            [sub.id, batchDate, msg.slice(0, 500)],
          )
          .catch(() => {});
      }
    };

    void runWorker();
    return { ...job };
  }

  function resolveActiveJobForArticle(
    subscriptionId,
    bundle,
    locale = "zh-CN",
  ) {
    const inMem = activeJobs.get(subscriptionId) || null;
    if (inMem) {
      if (inMem.status === "running") return { ...inMem };
      if (inMem.status === "failed" && inMem.finishedAt) {
        const ageMs = Date.now() - new Date(inMem.finishedAt).getTime();
        if (ageMs < 10 * 60 * 1000) return { ...inMem };
      }
    }
    const run = bundle?.latestRun;
    if (!run) return null;
    if (run.runStatus === "running" && run.createdAt) {
      const ageMs = Date.now() - new Date(run.createdAt).getTime();
      if (ageMs < 10 * 60 * 1000) {
        return {
          subscriptionId,
          batchDate: run.batchDate,
          status: "running",
          stage: run.funnelMeta?.stage || "screening",
          stageMessage:
            run.funnelMeta?.stageMessage ||
            localize(
              locale,
              "Background curation and drafting in progress…",
              "后台正在采编并撰写专题文章…",
            ),
          startedAt: run.funnelMeta?.startedAt || run.createdAt,
          updatedAt: run.createdAt,
          finishedAt: null,
          scannedCount: run.scannedCount || 0,
          selectedCount: run.selectedCount || 0,
          articleVersion: null,
          error: null,
        };
      }
    }
    if (run.runStatus === "failed" && !bundle?.article) {
      return {
        subscriptionId,
        batchDate: run.batchDate,
        status: "failed",
        stage: "failed",
        stageMessage: localize(
          locale,
          "Background generation failed. Click to retry.",
          "后台生成失败，可点击重试",
        ),
        startedAt: run.funnelMeta?.startedAt || run.createdAt,
        updatedAt: run.createdAt,
        finishedAt: run.createdAt,
        scannedCount: run.scannedCount || 0,
        selectedCount: run.selectedCount || 0,
        articleVersion: null,
        error:
          run.errorMessage ||
          localize(
            locale,
            "Generation failed. Please try again later.",
            "生成失败，请稍后重试",
          ),
      };
    }
    return null;
  }

  async function getAiClient() {
    if (aiClientOverride) return aiClientOverride;
    const modelCfg = await resolveTrackingModelConfig();
    return createTrackingAiClient(modelCfg);
  }

  async function loadSeedPaperMap(rows) {
    const ids = Array.from(
      new Set(
        rows.flatMap((r) =>
          Array.isArray(r.seed_paper_ids) ? r.seed_paper_ids : [],
        ),
      ),
    );
    const map = new Map();
    if (!ids.length) return map;
    const res = await pool.query(
      `SELECT arxiv_base_id, title, authors, published_date::text AS published_date, categories
       FROM arxiv_papers
       WHERE arxiv_base_id = ANY($1::text[])`,
      [ids],
    );
    for (const r of res.rows) map.set(r.arxiv_base_id, r);
    return map;
  }

  async function handle(req, res, subpath, userId, searchParams) {
    await limit(`paper-tracking:${userId}`, 180, 60);
    const locale = requestLocale(req);
    const parts = subpath.split("/").filter(Boolean);

    // GET /meta
    if (parts.length === 1 && parts[0] === "meta" && req.method === "GET") {
      const aiClient = await getAiClient();
      const batchRes = await pool.query(
        `SELECT batch_date::text AS batch_date, total_fetched, embedded_count, sync_status, last_synced_at
         FROM arxiv_sync_batches ORDER BY batch_date DESC LIMIT 1`,
      );
      const localizedMeta = getLocalizedTrackingMeta(locale);
      json(res, {
        categories: localizedMeta.categories,
        quickExcludes: localizedMeta.quickExcludes,
        templates: localizedMeta.templates,
        limits: {
          maxTrackers: MAX_ACTIVE_TRACKERS_PER_USER,
          maxSeeds: MAX_SEEDS_PER_TRACKER,
          minQuota: 3,
          maxQuota: 20,
        },
        models: aiClient.modelsInfo,
        latestBatch: batchRes.rows[0] || null,
      });
      return true;
    }

    // GET /subscriptions
    if (
      parts.length === 1 &&
      parts[0] === "subscriptions" &&
      req.method === "GET"
    ) {
      const rows = (
        await pool.query(
          `SELECT * FROM track_subscriptions
           WHERE user_id = $1 AND track_status != 'archived'
           ORDER BY created_at ASC`,
          [userId],
        )
      ).rows;
      const seedMap = await loadSeedPaperMap(rows);
      json(res, {
        subscriptions: rows.map((r) => serializeSubscription(r, seedMap)),
      });
      return true;
    }

    // POST /subscriptions
    if (
      parts.length === 1 &&
      parts[0] === "subscriptions" &&
      req.method === "POST"
    ) {
      const countRes = await pool.query(
        `SELECT count(*)::int AS count FROM track_subscriptions
         WHERE user_id = $1 AND track_status != 'archived'`,
        [userId],
      );
      check(
        countRes.rows[0].count < MAX_ACTIVE_TRACKERS_PER_USER,
        409,
        localize(
          locale,
          `You can track up to ${MAX_ACTIVE_TRACKERS_PER_USER} topics at once. Archive or delete an older topic first.`,
          `最多同时维护 ${MAX_ACTIVE_TRACKERS_PER_USER} 个追踪主题，请先归档或删除旧主题`,
        ),
      );
      const data = await readJsonBody(req);
      const name = String(data.name || "").trim();
      const intentDescription = String(data.intentDescription || "").trim();
      check(
        name.length >= 1 && name.length <= 100,
        400,
        localize(
          locale,
          "Enter a topic name between 1 and 100 characters.",
          "请输入 1~100 字的主题名称",
        ),
      );
      check(
        intentDescription.length >= 10 && intentDescription.length <= 1000,
        400,
        localize(
          locale,
          "Tracking description must be between 10 and 1000 characters.",
          "请输入至少 10 字的追踪描述",
        ),
      );
      const categories = cleanStringList(data.arxivCategories, {
        max: 12,
        maxLen: 32,
      });
      check(
        categories.length > 0,
        400,
        localize(
          locale,
          "Select at least one arXiv category.",
          "请至少选择一个 arXiv 学科分类",
        ),
      );
      const status = VALID_STATUSES.has(data.trackStatus)
        ? data.trackStatus
        : "active";
      const seedIds = cleanStringList(data.seedPaperIds, {
        max: MAX_SEEDS_PER_TRACKER,
        maxLen: 32,
      })
        .map((s) => normalizeArxivBaseId(s)?.baseId)
        .filter(Boolean);
      const quota = Math.max(
        1,
        Math.min(
          20,
          Number.isFinite(Number(data.dailyQuota))
            ? Math.round(Number(data.dailyQuota))
            : 8,
        ),
      );
      const threshold = Math.max(
        0,
        Math.min(
          10,
          Number.isFinite(Number(data.qualityThreshold))
            ? Number(data.qualityThreshold)
            : 7.0,
        ),
      );
      const strictMode = data.strictMode !== false;
      const profile = {
        core_topics: cleanStringList(data.structuredProfile?.core_topics, {
          max: 8,
          maxLen: 40,
        }),
        method_preferences: cleanStringList(
          data.structuredProfile?.method_preferences,
          { max: 8, maxLen: 40 },
        ),
        strict_boundaries: cleanStringList(
          data.structuredProfile?.strict_boundaries,
          { max: 8, maxLen: 80 },
        ),
      };
      const negativeFilters = cleanStringList(data.negativeFilters, {
        max: 20,
        maxLen: 60,
      });
      const trackedEntities = {
        authors: cleanStringList(data.trackedEntities?.authors, {
          max: 20,
          maxLen: 80,
        }),
        orgs: cleanStringList(data.trackedEntities?.orgs, {
          max: 20,
          maxLen: 80,
        }),
        repos: cleanStringList(data.trackedEntities?.repos, {
          max: 20,
          maxLen: 80,
        }),
      };
      const subId = randomUUID();
      const inserted = await pool.query(
        `INSERT INTO track_subscriptions (
           id, user_id, name, track_status, intent_description, structured_profile,
           negative_filters, tracked_entities, seed_paper_ids, arxiv_categories,
           daily_quota, quality_threshold, strict_mode, language
         ) VALUES (
           $1,$2,$3,$4,$5,$6::jsonb,$7::text[],$8::jsonb,$9::text[],$10::text[],$11,$12,$13,$14
         ) RETURNING *`,
        [
          subId,
          userId,
          name,
          status,
          intentDescription,
          JSON.stringify(profile),
          negativeFilters,
          JSON.stringify(trackedEntities),
          seedIds,
          categories,
          quota,
          threshold,
          strictMode,
          locale,
        ],
      );
      if (seedIds.length > 0) {
        const aiClient = await getAiClient();
        await resolveAndUpsertSeedPapers({
          pool,
          aiClient,
          inputs: seedIds,
        }).catch(() => {});
        await recomputeExplicitCentroids(pool, subId).catch(() => {});
      }
      const createdSub = inserted.rows[0];
      let job = null;
      if (autoRunOnCreate && status === "active" && data.autoRun !== false) {
        job = await enqueueTrackingJob({
          sub: createdSub,
          userId,
          batchDate: new Date().toISOString().slice(0, 10),
          forceSync: true,
          mode: "full",
          locale,
        });
      }
      const seedMap = await loadSeedPaperMap(inserted.rows);
      json(
        res,
        { subscription: serializeSubscription(createdSub, seedMap), job },
        201,
      );
      return true;
    }

    // PATCH/DELETE /subscriptions/:id
    if (parts.length === 2 && parts[0] === "subscriptions") {
      const subId = parts[1];
      check(
        uuid(subId),
        400,
        localize(locale, "Invalid tracking topic ID.", "追踪主题 ID 无效"),
      );
      const existing = (
        await pool.query(
          `SELECT * FROM track_subscriptions WHERE id = $1 AND user_id = $2`,
          [subId, userId],
        )
      ).rows[0];
      check(
        existing,
        404,
        localize(locale, "Tracking topic not found.", "追踪主题不存在"),
      );

      if (req.method === "DELETE") {
        activeJobs.delete(subId);
        await pool.query(`DELETE FROM track_subscriptions WHERE id = $1`, [
          subId,
        ]);
        json(res, { ok: true });
        return true;
      }

      check(
        req.method === "PATCH",
        405,
        localize(locale, "Unsupported request method.", "不支持的请求方法"),
      );
      const data = await readJsonBody(req);
      const nextName =
        data.name !== undefined ? String(data.name).trim() : existing.name;
      check(
        nextName.length >= 1 && nextName.length <= 100,
        400,
        localize(locale, "Topic name length is invalid.", "主题名称长度无效"),
      );
      const nextStatus =
        data.trackStatus !== undefined && VALID_STATUSES.has(data.trackStatus)
          ? data.trackStatus
          : existing.track_status;
      const nextIntent =
        data.intentDescription !== undefined
          ? String(data.intentDescription).trim()
          : existing.intent_description;
      const nextProfile =
        data.structuredProfile !== undefined
          ? {
              core_topics: cleanStringList(
                data.structuredProfile?.core_topics,
                { max: 8, maxLen: 40 },
              ),
              method_preferences: cleanStringList(
                data.structuredProfile?.method_preferences,
                { max: 8, maxLen: 40 },
              ),
              strict_boundaries: cleanStringList(
                data.structuredProfile?.strict_boundaries,
                { max: 8, maxLen: 80 },
              ),
            }
          : existing.structured_profile;
      const nextNeg =
        data.negativeFilters !== undefined
          ? cleanStringList(data.negativeFilters, { max: 20, maxLen: 60 })
          : existing.negative_filters;
      const nextEntities =
        data.trackedEntities !== undefined
          ? {
              authors: cleanStringList(data.trackedEntities?.authors, {
                max: 20,
                maxLen: 80,
              }),
              orgs: cleanStringList(data.trackedEntities?.orgs, {
                max: 20,
                maxLen: 80,
              }),
              repos: cleanStringList(data.trackedEntities?.repos, {
                max: 20,
                maxLen: 80,
              }),
            }
          : existing.tracked_entities;
      const nextSeeds =
        data.seedPaperIds !== undefined
          ? cleanStringList(data.seedPaperIds, {
              max: MAX_SEEDS_PER_TRACKER,
              maxLen: 32,
            })
              .map((s) => normalizeArxivBaseId(s)?.baseId)
              .filter(Boolean)
          : existing.seed_paper_ids;
      const nextCats =
        data.arxivCategories !== undefined
          ? cleanStringList(data.arxivCategories, { max: 12, maxLen: 32 })
          : existing.arxiv_categories;
      check(
        nextCats.length > 0,
        400,
        localize(
          locale,
          "Select at least one arXiv category.",
          "请至少选择一个 arXiv 学科分类",
        ),
      );
      const nextQuota =
        data.dailyQuota !== undefined
          ? Math.max(1, Math.min(20, Math.round(Number(data.dailyQuota))))
          : existing.daily_quota;
      const nextThreshold =
        data.qualityThreshold !== undefined
          ? Math.max(0, Math.min(10, Number(data.qualityThreshold)))
          : existing.quality_threshold;
      const nextStrict =
        data.strictMode !== undefined
          ? Boolean(data.strictMode)
          : existing.strict_mode;

      const updated = await pool.query(
        `UPDATE track_subscriptions SET
           name = $2,
           track_status = $3,
           intent_description = $4,
           structured_profile = $5::jsonb,
           negative_filters = $6::text[],
           tracked_entities = $7::jsonb,
           seed_paper_ids = $8::text[],
           arxiv_categories = $9::text[],
           daily_quota = $10,
           quality_threshold = $11,
           strict_mode = $12,
           language = $13,
           updated_at = now()
         WHERE id = $1
         RETURNING *`,
        [
          subId,
          nextName,
          nextStatus,
          nextIntent,
          JSON.stringify(nextProfile),
          nextNeg,
          JSON.stringify(nextEntities),
          nextSeeds,
          nextCats,
          nextQuota,
          nextThreshold,
          nextStrict,
          locale,
        ],
      );
      await recomputeExplicitCentroids(pool, subId).catch(() => {});
      const updatedSub = updated.rows[0];
      const rulesChanged =
        data.intentDescription !== undefined ||
        data.arxivCategories !== undefined ||
        data.negativeFilters !== undefined ||
        data.strictMode !== undefined ||
        data.qualityThreshold !== undefined ||
        data.seedPaperIds !== undefined;
      let job = null;
      if (autoRunOnCreate && nextStatus === "active" && rulesChanged) {
        const hasArticleRes = await pool
          .query(
            `SELECT 1 FROM track_topic_articles WHERE subscription_id = $1 LIMIT 1`,
            [subId],
          )
          .catch(() => ({ rows: [] }));
        if (hasArticleRes.rows.length === 0) {
          job = await enqueueTrackingJob({
            sub: updatedSub,
            userId,
            batchDate: new Date().toISOString().slice(0, 10),
            forceSync: true,
            mode: "full",
            locale,
          });
        }
      }
      const seedMap = await loadSeedPaperMap(updated.rows);
      json(res, {
        subscription: serializeSubscription(updatedSub, seedMap),
        job,
      });
      return true;
    }

    // POST /extract-profile
    if (
      parts.length === 1 &&
      parts[0] === "extract-profile" &&
      req.method === "POST"
    ) {
      const data = await readJsonBody(req);
      const intentDescription = String(data.intentDescription || "").trim();
      check(
        intentDescription.length >= 10,
        400,
        localize(
          locale,
          "Enter a research description of at least 10 characters.",
          "请输入至少 10 字的研究描述",
        ),
      );
      const aiClient = await getAiClient();
      const profile = await aiClient.extractStructuredProfile(
        intentDescription,
        { locale },
      );
      json(res, profile);
      return true;
    }

    // POST /seeds/resolve
    if (
      parts.length === 2 &&
      parts[0] === "seeds" &&
      parts[1] === "resolve" &&
      req.method === "POST"
    ) {
      const data = await readJsonBody(req);
      const inputs = Array.isArray(data.inputs)
        ? data.inputs
        : data.input
          ? [data.input]
          : [];
      check(
        inputs.length > 0 && inputs.length <= MAX_SEEDS_PER_TRACKER,
        400,
        localize(
          locale,
          "Provide 1 to 10 arXiv IDs or links.",
          "请提供 1~10 个 arXiv ID 或链接",
        ),
      );
      const aiClient = await getAiClient();
      const result = await resolveAndUpsertSeedPapers({
        pool,
        aiClient,
        inputs,
      });
      json(res, result);
      return true;
    }

    // POST /subscriptions/:id/seeds
    if (
      parts.length === 3 &&
      parts[0] === "subscriptions" &&
      parts[2] === "seeds" &&
      req.method === "POST"
    ) {
      const subId = parts[1];
      check(
        uuid(subId),
        400,
        localize(locale, "Invalid tracking topic ID.", "追踪主题 ID 无效"),
      );
      const sub = (
        await pool.query(
          `SELECT * FROM track_subscriptions WHERE id = $1 AND user_id = $2`,
          [subId, userId],
        )
      ).rows[0];
      check(
        sub,
        404,
        localize(locale, "Tracking topic not found.", "追踪主题不存在"),
      );
      const data = await readJsonBody(req);
      const parsed = normalizeArxivBaseId(
        String(data.arxivId || data.input || ""),
      );
      check(
        parsed,
        400,
        localize(
          locale,
          "Enter a valid arXiv ID or link.",
          "请输入合法的 arXiv ID 或链接",
        ),
      );
      const existingSeeds = Array.isArray(sub.seed_paper_ids)
        ? sub.seed_paper_ids
        : [];
      if (!existingSeeds.includes(parsed.baseId)) {
        check(
          existingSeeds.length < MAX_SEEDS_PER_TRACKER,
          409,
          localize(
            locale,
            `A tracking topic can anchor at most ${MAX_SEEDS_PER_TRACKER} seed papers.`,
            `每个追踪主题最多锚定 ${MAX_SEEDS_PER_TRACKER} 篇种子论文`,
          ),
        );
      }
      const aiClient = await getAiClient();
      await resolveAndUpsertSeedPapers({
        pool,
        aiClient,
        inputs: [parsed.baseId],
      }).catch(() => {});
      const nextSeeds = existingSeeds.includes(parsed.baseId)
        ? existingSeeds
        : [...existingSeeds, parsed.baseId];
      const updated = await pool.query(
        `UPDATE track_subscriptions SET seed_paper_ids = $2::text[], updated_at = now() WHERE id = $1 RETURNING *`,
        [subId, nextSeeds],
      );
      await pool.query(
        `INSERT INTO track_feedback_events (id, subscription_id, user_id, arxiv_base_id, signal_scope, event_type, base_weight)
         VALUES ($1,$2,$3,$4,'ranking_active','add_seed',1.0)`,
        [randomUUID(), subId, userId, parsed.baseId],
      );
      await recomputeExplicitCentroids(pool, subId).catch(() => {});
      const updatedSub = updated.rows[0];
      const rulesChanged =
        data.intentDescription !== undefined ||
        data.arxivCategories !== undefined ||
        data.negativeFilters !== undefined ||
        data.strictMode !== undefined ||
        data.qualityThreshold !== undefined ||
        data.seedPaperIds !== undefined;
      let job = null;
      if (autoRunOnCreate && nextStatus === "active" && rulesChanged) {
        const hasArticleRes = await pool
          .query(
            `SELECT 1 FROM track_topic_articles WHERE subscription_id = $1 LIMIT 1`,
            [subId],
          )
          .catch(() => ({ rows: [] }));
        if (hasArticleRes.rows.length === 0) {
          job = await enqueueTrackingJob({
            sub: updatedSub,
            userId,
            batchDate: new Date().toISOString().slice(0, 10),
            forceSync: true,
            mode: "full",
            locale,
          });
        }
      }
      const seedMap = await loadSeedPaperMap(updated.rows);
      json(res, {
        subscription: serializeSubscription(updatedSub, seedMap),
        job,
      });
      return true;
    }

    // DELETE /subscriptions/:id/seeds/:arxivId
    if (
      parts.length === 4 &&
      parts[0] === "subscriptions" &&
      parts[2] === "seeds" &&
      req.method === "DELETE"
    ) {
      const subId = parts[1];
      const targetId = normalizeArxivBaseId(
        decodeURIComponent(parts[3]),
      )?.baseId;
      check(
        uuid(subId) && targetId,
        400,
        localize(locale, "Invalid parameters.", "参数无效"),
      );
      const sub = (
        await pool.query(
          `SELECT * FROM track_subscriptions WHERE id = $1 AND user_id = $2`,
          [subId, userId],
        )
      ).rows[0];
      check(
        sub,
        404,
        localize(locale, "Tracking topic not found.", "追踪主题不存在"),
      );
      const nextSeeds = (sub.seed_paper_ids || []).filter(
        (id) => id !== targetId,
      );
      const updated = await pool.query(
        `UPDATE track_subscriptions SET seed_paper_ids = $2::text[], updated_at = now() WHERE id = $1 RETURNING *`,
        [subId, nextSeeds],
      );
      await recomputeExplicitCentroids(pool, subId).catch(() => {});
      const updatedSub = updated.rows[0];
      const rulesChanged =
        data.intentDescription !== undefined ||
        data.arxivCategories !== undefined ||
        data.negativeFilters !== undefined ||
        data.strictMode !== undefined ||
        data.qualityThreshold !== undefined ||
        data.seedPaperIds !== undefined;
      let job = null;
      if (autoRunOnCreate && nextStatus === "active" && rulesChanged) {
        const hasArticleRes = await pool
          .query(
            `SELECT 1 FROM track_topic_articles WHERE subscription_id = $1 LIMIT 1`,
            [subId],
          )
          .catch(() => ({ rows: [] }));
        if (hasArticleRes.rows.length === 0) {
          job = await enqueueTrackingJob({
            sub: updatedSub,
            userId,
            batchDate: new Date().toISOString().slice(0, 10),
            forceSync: true,
            mode: "full",
            locale,
          });
        }
      }
      const seedMap = await loadSeedPaperMap(updated.rows);
      json(res, {
        subscription: serializeSubscription(updatedSub, seedMap),
        job,
      });
      return true;
    }

    // POST /subscriptions/:id/run
    if (
      parts.length === 3 &&
      parts[0] === "subscriptions" &&
      parts[2] === "run" &&
      req.method === "POST"
    ) {
      const subId = parts[1];
      check(
        uuid(subId),
        400,
        localize(locale, "Invalid tracking topic ID.", "追踪主题 ID 无效"),
      );
      const sub = (
        await pool.query(
          `SELECT * FROM track_subscriptions WHERE id = $1 AND user_id = $2`,
          [subId, userId],
        )
      ).rows[0];
      check(
        sub,
        404,
        localize(locale, "Tracking topic not found.", "追踪主题不存在"),
      );

      const existingJob = activeJobs.get(subId);
      if (existingJob && existingJob.status === "running") {
        json(res, { accepted: true, job: { ...existingJob } }, 202);
        return true;
      }

      const now = Date.now();
      const prev = lastManualRunAt.get(subId) || 0;
      if (now - prev < 15_000) {
        throw new HttpError(
          429,
          localize(
            locale,
            "Screening already ran recently. Please try again later.",
            "筛选刚执行过，请稍后再试",
          ),
        );
      }

      const data = await readJsonBody(req);
      const batchDate = /^\d{4}-\d{2}-\d{2}$/.test(String(data.batchDate || ""))
        ? String(data.batchDate)
        : new Date().toISOString().slice(0, 10);

      const job = await enqueueTrackingJob({
        sub,
        userId,
        batchDate,
        forceSync: data.forceSync === true,
        mode: "full",
        locale,
      });
      json(res, { accepted: true, job }, 202);
      return true;
    }

    // GET /article
    if (parts.length === 1 && parts[0] === "article" && req.method === "GET") {
      const subscriptionId = searchParams.get("subscriptionId") || "";
      check(
        uuid(subscriptionId),
        400,
        localize(
          locale,
          "Missing a valid tracking topic ID.",
          "缺少有效的追踪主题 ID",
        ),
      );
      const sub = (
        await pool.query(
          `SELECT id FROM track_subscriptions WHERE id = $1 AND user_id = $2`,
          [subscriptionId, userId],
        )
      ).rows[0];
      check(
        sub,
        404,
        localize(locale, "Tracking topic not found.", "追踪主题不存在"),
      );
      const rawVer = searchParams.get("version");
      const version = rawVer && /^\d+$/.test(rawVer) ? Number(rawVer) : null;
      const bundle = await loadTopicArticleBundle({
        pool,
        subscriptionId,
        userId,
        version,
      });
      const activeJob = resolveActiveJobForArticle(
        subscriptionId,
        bundle,
        locale,
      );
      json(res, { ...bundle, activeJob });
      return true;
    }

    // POST /subscriptions/:id/synthesize
    if (
      parts.length === 3 &&
      parts[0] === "subscriptions" &&
      parts[2] === "synthesize" &&
      req.method === "POST"
    ) {
      const subId = parts[1];
      check(
        uuid(subId),
        400,
        localize(locale, "Invalid tracking topic ID.", "追踪主题 ID 无效"),
      );
      const sub = (
        await pool.query(
          `SELECT * FROM track_subscriptions WHERE id = $1 AND user_id = $2`,
          [subId, userId],
        )
      ).rows[0];
      check(
        sub,
        404,
        localize(locale, "Tracking topic not found.", "追踪主题不存在"),
      );
      const data = await readJsonBody(req);
      let batchDate = /^\d{4}-\d{2}-\d{2}$/.test(String(data.batchDate || ""))
        ? String(data.batchDate)
        : null;
      if (!batchDate) {
        const latest = (
          await pool.query(
            `SELECT batch_date::text AS batch_date FROM track_daily_deliveries
             WHERE subscription_id = $1 ORDER BY batch_date DESC LIMIT 1`,
            [subId],
          )
        ).rows[0];
        batchDate = latest?.batch_date || null;
      }
      check(
        batchDate,
        400,
        localize(
          locale,
          "No curated papers are available for synthesis yet. Run screening first.",
          "暂无可用于合成文章的已严选论文，请先运行一次筛选",
        ),
      );
      const countRes = (
        await pool.query(
          `SELECT count(*)::int AS count
           FROM track_daily_deliveries
           WHERE subscription_id = $1 AND batch_date = $2::date`,
          [subId, batchDate],
        )
      ).rows[0];
      check(
        Number(countRes?.count || 0) > 0,
        400,
        localize(
          locale,
          "No selected papers in this batch.",
          "该批次暂无入选论文",
        ),
      );
      const job = await enqueueTrackingJob({
        sub,
        userId,
        batchDate,
        mode: "synthesize",
        locale,
      });
      json(res, { accepted: true, job }, 202);
      return true;
    }

    // GET /brief
    if (parts.length === 1 && parts[0] === "brief" && req.method === "GET") {
      const subscriptionId = searchParams.get("subscriptionId") || "";
      check(
        uuid(subscriptionId),
        400,
        localize(
          locale,
          "Missing a valid tracking topic ID.",
          "缺少有效的追踪主题 ID",
        ),
      );
      const sub = (
        await pool.query(
          `SELECT * FROM track_subscriptions WHERE id = $1 AND user_id = $2`,
          [subscriptionId, userId],
        )
      ).rows[0];
      check(
        sub,
        404,
        localize(locale, "Tracking topic not found.", "追踪主题不存在"),
      );

      const viewMode =
        searchParams.get("mode") === "weekly" ? "weekly" : "daily";
      const requestedDate = searchParams.get("batchDate");

      const datesRes = await pool.query(
        `SELECT DISTINCT batch_date::text AS batch_date
         FROM track_daily_runs
         WHERE subscription_id = $1
         ORDER BY batch_date DESC
         LIMIT 14`,
        [subscriptionId],
      );
      const availableDates = datesRes.rows.map((r) => r.batch_date);
      const activeDate =
        requestedDate && /^\d{4}-\d{2}-\d{2}$/.test(requestedDate)
          ? requestedDate
          : availableDates[0] || new Date().toISOString().slice(0, 10);

      const runRes = await pool.query(
        `SELECT batch_date::text AS batch_date, scanned_count, l1_candidate_count,
                l2_passed_count, selected_count, daily_brief_headline,
                discarded_notes, near_miss_papers, funnel_meta, duration_ms, run_status, created_at
         FROM track_daily_runs
         WHERE subscription_id = $1 AND batch_date = $2::date`,
        [subscriptionId, activeDate],
      );
      const runRow = runRes.rows[0] || null;

      const deliveriesQuery =
        viewMode === "weekly"
          ? `SELECT d.*, p.latest_version, p.title, p.abstract, p.authors, p.affiliations,
                    p.categories, p.published_date::text AS published_date, p.pdf_url,
                    p.code_urls, p.has_code, p.paper_type, p.source, p.external_url, p.community_upvotes,
                    (SELECT jsonb_build_object('eventType', f.event_type, 'reasonTag', f.reason_tag)
                     FROM track_feedback_events f
                     WHERE f.subscription_id = d.subscription_id
                       AND f.arxiv_base_id = d.arxiv_base_id
                       AND f.signal_scope = 'ranking_active'
                       AND f.event_type IN ('upvote', 'downvote')
                     ORDER BY f.created_at DESC LIMIT 1) AS latest_feedback
             FROM track_daily_deliveries d
             JOIN arxiv_papers p ON p.arxiv_base_id = d.arxiv_base_id
             WHERE d.subscription_id = $1
               AND d.batch_date >= ($2::date - INTERVAL '7 days')
             ORDER BY d.batch_date DESC, d.rank_position ASC
             LIMIT 60`
          : `SELECT d.*, p.latest_version, p.title, p.abstract, p.authors, p.affiliations,
                    p.categories, p.published_date::text AS published_date, p.pdf_url,
                    p.code_urls, p.has_code, p.paper_type, p.source, p.external_url, p.community_upvotes,
                    (SELECT jsonb_build_object('eventType', f.event_type, 'reasonTag', f.reason_tag)
                     FROM track_feedback_events f
                     WHERE f.subscription_id = d.subscription_id
                       AND f.arxiv_base_id = d.arxiv_base_id
                       AND f.signal_scope = 'ranking_active'
                       AND f.event_type IN ('upvote', 'downvote')
                     ORDER BY f.created_at DESC LIMIT 1) AS latest_feedback
             FROM track_daily_deliveries d
             JOIN arxiv_papers p ON p.arxiv_base_id = d.arxiv_base_id
             WHERE d.subscription_id = $1 AND d.batch_date = $2::date
             ORDER BY d.rank_position ASC`;

      const items = (
        await pool.query(deliveriesQuery, [subscriptionId, activeDate])
      ).rows.map((r) =>
        serializeDeliveryRow({
          ...r,
          batch_date:
            typeof r.batch_date === "string"
              ? r.batch_date.slice(0, 10)
              : new Date(r.batch_date).toISOString().slice(0, 10),
        }),
      );

      const proposalsRes = await pool.query(
        `SELECT id, subscription_id, proposal_type, summary_text, evidence_paper_ids,
                suggested_patch, proposal_status, created_at
         FROM track_profile_proposals
         WHERE user_id = $1 AND proposal_status = 'pending'
           AND (subscription_id = $2 OR subscription_id IS NULL)
         ORDER BY created_at DESC LIMIT 2`,
        [userId, subscriptionId],
      );

      json(res, {
        mode: viewMode,
        batchDate: activeDate,
        availableDates,
        run: runRow
          ? {
              batchDate: runRow.batch_date,
              scannedCount: runRow.scanned_count,
              l1CandidateCount: runRow.l1_candidate_count,
              l2PassedCount: runRow.l2_passed_count,
              selectedCount: runRow.selected_count,
              dailyBriefHeadline: runRow.daily_brief_headline,
              discardedNotes: runRow.discarded_notes || [],
              nearMissPapers: runRow.near_miss_papers || [],
              funnelMeta: runRow.funnel_meta || {},
              durationMs: runRow.duration_ms,
              runStatus: runRow.run_status,
            }
          : null,
        items,
        weeklyReview:
          viewMode === "weekly" ? buildWeeklyReview(items, locale) : null,
        proposals: proposalsRes.rows,
      });
      return true;
    }

    // POST /deliveries/:id/status
    if (
      parts.length === 3 &&
      parts[0] === "deliveries" &&
      parts[2] === "status" &&
      req.method === "POST"
    ) {
      const deliveryId = parts[1];
      check(
        uuid(deliveryId),
        400,
        localize(locale, "Invalid delivery card ID.", "推送卡片 ID 无效"),
      );
      const data = await readJsonBody(req);
      check(
        VALID_ITEM_STATUSES.has(data.status),
        400,
        localize(locale, "Invalid card status.", "无效的卡片状态"),
      );
      const updated = await pool.query(
        `UPDATE track_daily_deliveries
         SET delivery_item_status = $2
         WHERE id = $1 AND user_id = $3
         RETURNING id, delivery_item_status, subscription_id, arxiv_base_id`,
        [deliveryId, data.status, userId],
      );
      check(
        updated.rows[0],
        404,
        localize(locale, "Delivery record not found.", "推送记录不存在"),
      );
      if (data.status === "deep_reading") {
        // Strictly proposal_only signal — never contaminates daily ranking
        await pool.query(
          `INSERT INTO track_feedback_events (id, subscription_id, user_id, arxiv_base_id, signal_scope, event_type, base_weight)
           VALUES ($1,$2,$3,$4,'proposal_only','deep_read',0)`,
          [
            randomUUID(),
            updated.rows[0].subscription_id,
            userId,
            updated.rows[0].arxiv_base_id,
          ],
        );
      }
      json(res, {
        id: updated.rows[0].id,
        status: updated.rows[0].delivery_item_status,
      });
      return true;
    }

    // POST /feedback/extract-block-phrase
    if (
      parts.length === 2 &&
      parts[0] === "feedback" &&
      parts[1] === "extract-block-phrase" &&
      req.method === "POST"
    ) {
      const data = await readJsonBody(req);
      const parsed = normalizePaperId(String(data.arxivBaseId || ""));
      check(parsed, 400, localize(locale, "Invalid paper ID.", "论文 ID 无效"));
      const paper = (
        await pool.query(
          `SELECT title, abstract, paper_type FROM arxiv_papers WHERE arxiv_base_id = $1`,
          [parsed.baseId],
        )
      ).rows[0];
      const aiClient = await getAiClient();
      const phrase = await aiClient.extractBlockPhrase(paper || {}, { locale });
      json(res, { phrase });
      return true;
    }

    // POST /feedback
    if (
      parts.length === 1 &&
      parts[0] === "feedback" &&
      req.method === "POST"
    ) {
      const data = await readJsonBody(req);
      const subscriptionId = data.subscriptionId || null;
      const scope =
        data.signalScope === "proposal_only"
          ? "proposal_only"
          : "ranking_active";
      if (scope === "ranking_active") {
        check(
          uuid(subscriptionId),
          400,
          localize(
            locale,
            "Explicit feedback must be linked to a tracking topic.",
            "显式反馈必须绑定追踪主题",
          ),
        );
        const own = (
          await pool.query(
            `SELECT * FROM track_subscriptions WHERE id = $1 AND user_id = $2`,
            [subscriptionId, userId],
          )
        ).rows[0];
        check(
          own,
          404,
          localize(locale, "Tracking topic not found.", "追踪主题不存在"),
        );
      }
      const parsed = normalizePaperId(String(data.arxivBaseId || ""));
      check(parsed, 400, localize(locale, "Invalid paper ID.", "论文 ID 无效"));
      const eventType = String(data.eventType || "").trim();
      const reasonTag = VALID_REASONS.has(data.reasonTag)
        ? data.reasonTag
        : null;

      const baseWeight =
        scope === "proposal_only"
          ? 0
          : eventType === "add_seed"
            ? 1.0
            : eventType === "upvote"
              ? 0.6
              : eventType === "downvote"
                ? reasonTag === "incremental"
                  ? -0.5
                  : -0.8
                : 0;

      await pool.query(
        `INSERT INTO track_feedback_events (
           id, subscription_id, user_id, arxiv_base_id, signal_scope,
           event_type, reason_tag, extracted_notes, base_weight
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          randomUUID(),
          subscriptionId,
          userId,
          parsed.baseId,
          scope,
          eventType,
          reasonTag,
          data.extractedNotes
            ? String(data.extractedNotes).slice(0, 500)
            : null,
          baseWeight,
        ],
      );

      let addedFilter = null;
      if (eventType === "block_topic" && subscriptionId) {
        const phrase = String(data.blockPhrase || "")
          .trim()
          .slice(0, 60);
        check(
          phrase.length >= 2,
          400,
          localize(
            locale,
            "Confirm the topic phrase to block.",
            "请确认要屏蔽的主题短语",
          ),
        );
        await pool.query(
          `UPDATE track_subscriptions
           SET negative_filters = CASE
             WHEN $2 = ANY(negative_filters) THEN negative_filters
             ELSE array_append(negative_filters, $2)
           END,
           updated_at = now()
           WHERE id = $1 AND user_id = $3`,
          [subscriptionId, phrase, userId],
        );
        addedFilter = phrase;
      }

      if (subscriptionId && scope === "ranking_active") {
        if (eventType === "downvote" || eventType === "block_topic") {
          await pool.query(
            `UPDATE track_daily_deliveries
             SET delivery_item_status = 'dismissed'
             WHERE subscription_id = $1 AND arxiv_base_id = $2`,
            [subscriptionId, parsed.baseId],
          );
        }
        await recomputeExplicitCentroids(pool, subscriptionId).catch(() => {});
      }

      json(res, { ok: true, addedFilter });
      return true;
    }

    throw new HttpError(
      404,
      localize(
        locale,
        "Paper tracking endpoint not found.",
        "论文追踪接口不存在",
      ),
    );
  }

  return {
    getAiClient,
    async handleBrowser(req, res, path, session) {
      const prefix = "/api/platform/paper-tracking";
      if (path !== prefix && !path.startsWith(`${prefix}/`)) return false;
      const url = new URL(req.url, config.origin);
      const subpath = path.slice(prefix.length);
      return await handle(req, res, subpath, session.user_id, url.searchParams);
    },
    async handleLocalClient(req, res, path, authenticateBearer) {
      const prefix = "/api/platform/local-client/paper-tracking";
      if (path !== prefix && !path.startsWith(`${prefix}/`)) return false;
      res.setHeader("cache-control", "private, no-store");
      const identity = await authenticateBearer(req);
      const url = new URL(req.url, config.origin);
      const subpath = path.slice(prefix.length);
      return await handle(
        req,
        res,
        subpath,
        identity.user_id,
        url.searchParams,
      );
    },
  };
}
