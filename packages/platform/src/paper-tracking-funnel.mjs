import { randomUUID } from "node:crypto";
import { tokenizeForMatching } from "./paper-tracking-ai.mjs";
import { updateTopicArticleFromBatch } from "./paper-tracking-article.mjs";

const HALF_LIFE_DAYS = 30;
const MIN_DECAY_WEIGHT = 0.1;
const RRF_K = 60;
const CROSS_CATEGORY_RESCUE_SIM = 0.85;
const L1_TOP_LIMIT = 150;
const L2_BATCH_SIZE = 10;
const L2_CONCURRENCY = 4;
const L2_TOP_LIMIT = 25;
const L2_MIN_RELEVANCE = 6;
const L2_MIN_SCORE = 5.8;

export function decayedWeight(baseWeight, ageDays) {
  const days = Math.max(0, Number(ageDays) || 0);
  const w = Number(baseWeight) * Math.pow(0.5, days / HALF_LIFE_DAYS);
  return Math.abs(w) < MIN_DECAY_WEIGHT ? 0 : w;
}

export function cosineSimilarity(a, b) {
  if (
    !Array.isArray(a) ||
    !Array.isArray(b) ||
    !a.length ||
    a.length !== b.length
  ) {
    return 0;
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const x = Number(a[i]) || 0;
    const y = Number(b[i]) || 0;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  if (normA <= 0 || normB <= 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

export function computeWeightedCentroid(weightedVectors) {
  const valid = (weightedVectors || []).filter(
    (item) =>
      Array.isArray(item?.vector) &&
      item.vector.length > 0 &&
      Number.isFinite(item.weight) &&
      item.weight > 0,
  );
  if (!valid.length) return null;
  const dim = valid[0].vector.length;
  const acc = new Array(dim).fill(0);
  let totalWeight = 0;
  for (const { vector, weight } of valid) {
    if (vector.length !== dim) continue;
    totalWeight += weight;
    for (let i = 0; i < dim; i++) {
      acc[i] += (Number(vector[i]) || 0) * weight;
    }
  }
  if (totalWeight <= 0) return null;
  return acc.map((v) => v / totalWeight);
}

export function computeL2Score({
  relevance,
  novelty,
  practicality,
  isEntityHit = false,
  negativePenalty = 0,
}) {
  const rel = Math.max(0, Math.min(10, Number(relevance) || 0));
  const nov = Math.max(0, Math.min(10, Number(novelty) || 0));
  const prac = Math.max(0, Math.min(10, Number(practicality) || 0));
  const entityBonus = isEntityHit ? 10 : 0;
  const penalty = Math.max(0, Number(negativePenalty) || 0);
  return 0.5 * rel + 0.25 * nov + 0.15 * prac + 0.1 * entityBonus - penalty;
}

export function matchTrackedEntity(paper, trackedEntities = {}) {
  const authors = Array.isArray(trackedEntities?.authors)
    ? trackedEntities.authors
    : [];
  const orgs = Array.isArray(trackedEntities?.orgs) ? trackedEntities.orgs : [];
  const repos = Array.isArray(trackedEntities?.repos)
    ? trackedEntities.repos
    : [];
  const paperAuthors = String(
    (paper.authors || []).join(" ") + " " + (paper.authors_text || ""),
  ).toLowerCase();
  const paperAffs = String((paper.affiliations || []).join(" ")).toLowerCase();
  const paperCode = String((paper.code_urls || []).join(" ")).toLowerCase();
  const paperText =
    `${paper.title || ""} ${paper.abstract || ""}`.toLowerCase();

  for (const name of authors) {
    const clean = String(name || "")
      .trim()
      .toLowerCase();
    if (clean.length >= 2 && paperAuthors.includes(clean)) {
      return { hit: true, reason: `author:${name}` };
    }
  }
  for (const org of orgs) {
    const clean = String(org || "")
      .trim()
      .toLowerCase();
    if (
      clean.length >= 2 &&
      (paperAffs.includes(clean) || paperText.includes(clean))
    ) {
      return { hit: true, reason: `org:${org}` };
    }
  }
  for (const repo of repos) {
    const clean = String(repo || "")
      .trim()
      .toLowerCase();
    if (
      clean.length >= 2 &&
      (paperCode.includes(clean) || paperText.includes(clean))
    ) {
      return { hit: true, reason: `repo:${repo}` };
    }
  }
  return { hit: false, reason: null };
}

function lexicalScore(queryTokenSet, docText) {
  if (!queryTokenSet.size) return 0;
  const docTokens = tokenizeForMatching(docText);
  if (!docTokens.length) return 0;
  let hits = 0;
  for (const t of docTokens) {
    if (queryTokenSet.has(t)) hits++;
  }
  return hits / Math.sqrt(docTokens.length + 10);
}

export function runL1Recall({
  subscription,
  papers,
  deliveredIds = new Set(),
  intentEmbedding = null,
}) {
  const allowedCats = new Set(subscription.arxiv_categories || []);
  const posCentroid = Array.isArray(subscription.explicit_positive_centroid)
    ? subscription.explicit_positive_centroid
    : null;
  const negCentroid = Array.isArray(subscription.explicit_negative_centroid)
    ? subscription.explicit_negative_centroid
    : null;
  const negativeFilters = (subscription.negative_filters || [])
    .map((f) =>
      String(f || "")
        .trim()
        .toLowerCase(),
    )
    .filter(Boolean);
  const profile = subscription.structured_profile || {};
  const queryTokens = new Set(
    tokenizeForMatching(
      [
        subscription.name,
        subscription.intent_description,
        ...(profile.core_topics || []),
        ...(profile.method_preferences || []),
      ].join(" "),
    ),
  );

  const scored = [];
  for (const paper of papers) {
    const baseId = paper.arxiv_base_id;
    if (!baseId || deliveredIds.has(baseId)) continue;
    const emb = Array.isArray(paper.embedding) ? paper.embedding : null;
    const inCategory =
      !allowedCats.size ||
      (paper.categories || []).some((c) => allowedCats.has(c)) ||
      ((paper.source === "huggingface" || paper.source === "openalex") &&
        (!Array.isArray(paper.categories) || paper.categories.length === 0));
    const seedSim = posCentroid && emb ? cosineSimilarity(posCentroid, emb) : 0;
    const rescued = !inCategory && seedSim > CROSS_CATEGORY_RESCUE_SIM;
    const entityMatch = matchTrackedEntity(
      paper,
      subscription.tracked_entities,
    );
    if (!inCategory && !rescued && !entityMatch.hit) continue;

    const intentSim =
      intentEmbedding && emb ? cosineSimilarity(intentEmbedding, emb) : 0;
    const lexScore = lexicalScore(
      queryTokens,
      `${paper.title || ""} ${paper.abstract || ""}`,
    );
    const negSim = negCentroid && emb ? cosineSimilarity(negCentroid, emb) : 0;
    const docLower =
      `${paper.title || ""} ${paper.abstract || ""}`.toLowerCase();
    const negFilterHit = negativeFilters.some((neg) => {
      if (/survey|综述/.test(neg) && paper.paper_type === "survey") return true;
      if (/benchmark|数据集/.test(neg) && paper.paper_type === "benchmark")
        return true;
      return neg.length >= 2 && docLower.includes(neg);
    });
    const negativePenalty =
      (negFilterHit ? 1.5 : 0) + (negSim > 0.72 ? (negSim - 0.72) * 3 : 0);

    scored.push({
      paper,
      intentScore: intentSim * 0.7 + lexScore * 0.3,
      seedScore: seedSim,
      negPenalty: negativePenalty,
      negFilterHit,
      isEntityHit: entityMatch.hit,
      entityReason: entityMatch.reason,
      rescuedCrossCategory: rescued,
    });
  }

  // Multi-route RRF fusion
  const byIntent = [...scored].sort((a, b) => b.intentScore - a.intentScore);
  const bySeed = [...scored].sort((a, b) => b.seedScore - a.seedScore);
  const intentRank = new Map();
  const seedRank = new Map();
  byIntent.forEach((item, idx) =>
    intentRank.set(item.paper.arxiv_base_id, idx + 1),
  );
  bySeed.forEach((item, idx) =>
    seedRank.set(item.paper.arxiv_base_id, idx + 1),
  );

  const fused = scored.map((item) => {
    const id = item.paper.arxiv_base_id;
    const rIntent = 1 / (RRF_K + (intentRank.get(id) || 1000));
    const rSeed = posCentroid ? 1 / (RRF_K + (seedRank.get(id) || 1000)) : 0;
    const entityBoost = item.isEntityHit ? 0.04 : 0;
    const penaltyFactor = item.negPenalty * 0.008;
    const rrfScore = rIntent + rSeed + entityBoost - penaltyFactor;
    return {
      ...item,
      rrfScore,
    };
  });

  // Entity-hit papers (not hard negative) are guaranteed entry into L2
  const guaranteed = fused.filter((x) => x.isEntityHit && !x.negFilterHit);
  const others = fused
    .filter((x) => !(x.isEntityHit && !x.negFilterHit))
    .sort((a, b) => b.rrfScore - a.rrfScore);
  return [...guaranteed, ...others].slice(0, L1_TOP_LIMIT);
}

export function sanitizeL3Selection({
  rawOutput,
  candidates,
  allowedCitationTitles,
  dailyQuota,
  qualityThreshold,
  strictMode = true,
  locale = "zh-CN",
}) {
  const candidateMap = new Map(
    (candidates || []).map((c) => [c.arxivBaseId, c]),
  );
  const seen = new Set();
  const normalizedAllowedTitles = (allowedCitationTitles || [])
    .map((t) =>
      String(t || "")
        .trim()
        .toLowerCase(),
    )
    .filter((t) => t.length >= 3);

  const hasValidCitation = (rawName) => {
    const name = String(rawName || "")
      .trim()
      .toLowerCase();
    if (!name) return false;
    return normalizedAllowedTitles.some(
      (t) => t === name || t.includes(name) || name.includes(t.slice(0, 24)),
    );
  };

  const selected = [];
  const rejectedByGuard = [];
  const rawSelected = Array.isArray(rawOutput?.selected_papers)
    ? rawOutput.selected_papers
    : [];

  for (const item of rawSelected) {
    const paperId = String(item?.paper_id || "").trim();
    if (!paperId || !candidateMap.has(paperId)) {
      rejectedByGuard.push({
        paper_id: paperId || "unknown",
        reason:
          locale === "en"
            ? "Hallucination guard: paper_id is not in this round's L2 candidate pool"
            : "防幻觉拦截：paper_id 不在本轮 L2 候选池内",
      });
      continue;
    }
    if (seen.has(paperId)) continue;
    seen.add(paperId);

    const score = Number(item?.l3_quality_score);
    const qualityScore = Number.isFinite(score)
      ? Math.max(0, Math.min(10, score))
      : candidateMap.get(paperId).l2FinalScore;

    if (strictMode && qualityScore < qualityThreshold) {
      rejectedByGuard.push({
        paper_id: paperId,
        reason:
          locale === "en"
            ? `Quality gate: L3 score ${qualityScore.toFixed(1)} is below threshold ${qualityThreshold.toFixed(1)}`
            : `宁缺毋滥拦截：L3 综合分 ${qualityScore.toFixed(1)} 低于质量线 ${qualityThreshold.toFixed(1)}`,
      });
      continue;
    }

    // Verify bracketed [paper title] citations in personalized_rationale
    let rationale = String(item?.personalized_rationale || "").trim();
    const removedHallucinations = [];
    rationale = rationale.replace(/\[([^\[\]\n]{3,80})\]/g, (full, inner) => {
      if (hasValidCitation(inner)) return full;
      removedHallucinations.push(inner);
      return "";
    });
    rationale = rationale.replace(/\s{2,}/g, " ").trim();
    if (!rationale) {
      rationale =
        locale === "en"
          ? "Strongly aligned with the core research question and methodological scope of this topic."
          : "与当前追踪主题的核心研究问题及方法边界高度契合。";
    }

    const matchType =
      item?.match_type === "entity_hit" && candidateMap.get(paperId).isEntityHit
        ? "entity_hit"
        : "core_match";

    const hooks = Array.isArray(item?.deep_read_hooks)
      ? item.deep_read_hooks
          .map((h) => String(h || "").trim())
          .filter(Boolean)
          .slice(0, 2)
      : [];

    selected.push({
      paperId,
      rankPosition: selected.length + 1,
      matchType,
      l3QualityScore: Number(qualityScore.toFixed(1)),
      personalizedRationale: rationale,
      tldr: String(item?.tldr || "").trim(),
      tags: Array.isArray(item?.tags)
        ? item.tags
            .map((t) => String(t || "").trim())
            .filter(Boolean)
            .slice(0, 3)
        : [],
      deepReadHooks: hooks,
      removedHallucinations,
    });

    if (selected.length >= dailyQuota) break;
  }

  const rawDiscarded = Array.isArray(rawOutput?.discarded_notes)
    ? rawOutput.discarded_notes
        .map((d) => ({
          paper_id: String(d?.paper_id || "").trim(),
          reason: String(d?.reason || "").trim(),
        }))
        .filter((d) => d.paper_id && d.reason)
    : [];

  return {
    headline: String(rawOutput?.daily_brief_headline || "").trim(),
    selectedPapers: selected,
    discardedNotes: [...rawDiscarded, ...rejectedByGuard].slice(0, 40),
  };
}

export async function recomputeExplicitCentroids(pool, subscriptionId) {
  const subRes = await pool.query(
    `SELECT id, seed_paper_ids FROM track_subscriptions WHERE id = $1`,
    [subscriptionId],
  );
  const sub = subRes.rows[0];
  if (!sub) return;

  // Strictly ONLY ranking_active signals are allowed here (proposal_only is strictly excluded)
  const feedbackRes = await pool.query(
    `SELECT arxiv_base_id, event_type, reason_tag, base_weight,
            EXTRACT(EPOCH FROM (now() - created_at)) / 86400.0 AS age_days
     FROM track_feedback_events
     WHERE subscription_id = $1
       AND signal_scope = 'ranking_active'
       AND event_type IN ('upvote', 'downvote', 'add_seed')
     ORDER BY created_at DESC
     LIMIT 300`,
    [subscriptionId],
  );

  const seedIds = Array.isArray(sub.seed_paper_ids) ? sub.seed_paper_ids : [];
  const allIds = Array.from(
    new Set([...seedIds, ...feedbackRes.rows.map((r) => r.arxiv_base_id)]),
  );
  if (!allIds.length) {
    await pool.query(
      `UPDATE track_subscriptions
       SET explicit_positive_centroid = NULL,
           explicit_negative_centroid = NULL,
           updated_at = now()
       WHERE id = $1`,
      [subscriptionId],
    );
    return;
  }

  const embRes = await pool.query(
    `SELECT arxiv_base_id, embedding FROM arxiv_papers WHERE arxiv_base_id = ANY($1::text[]) AND embedding IS NOT NULL`,
    [allIds],
  );
  const embMap = new Map();
  for (const row of embRes.rows) {
    if (Array.isArray(row.embedding) && row.embedding.length > 0) {
      embMap.set(row.arxiv_base_id, row.embedding);
    }
  }

  const posVectors = [];
  const negVectors = [];
  // Seed papers have permanent +1.0 weight (no decay)
  for (const sid of seedIds) {
    const v = embMap.get(sid);
    if (v) posVectors.push({ vector: v, weight: 1.0 });
  }
  for (const ev of feedbackRes.rows) {
    const v = embMap.get(ev.arxiv_base_id);
    if (!v) continue;
    const w = decayedWeight(ev.base_weight, ev.age_days);
    if (w === 0) continue;
    if (w > 0 && ev.event_type === "upvote") {
      posVectors.push({ vector: v, weight: w });
    } else if (w < 0 && ev.reason_tag === "off_topic") {
      negVectors.push({ vector: v, weight: Math.abs(w) });
    }
  }

  const posCentroid = computeWeightedCentroid(posVectors);
  const negCentroid = computeWeightedCentroid(negVectors);

  await pool.query(
    `UPDATE track_subscriptions
     SET explicit_positive_centroid = $2::real[],
         explicit_negative_centroid = $3::real[],
         updated_at = now()
     WHERE id = $1`,
    [subscriptionId, posCentroid, negCentroid],
  );
}

async function mapWithConcurrency(items, concurrency, fn) {
  const results = new Array(items.length);
  let cursor = 0;
  async function worker() {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await fn(items[idx], idx);
    }
  }
  const workers = Array.from(
    { length: Math.min(concurrency, items.length) },
    () => worker(),
  );
  await Promise.all(workers);
  return results;
}

export async function runTrackingFunnelForSubscription({
  pool,
  aiClient,
  subscriptionId,
  batchDate = new Date().toISOString().slice(0, 10),
  lookbackDays = 14,
  onProgress = null,
  locale = "zh-CN",
}) {
  const isEn = locale === "en";
  const startMs = Date.now();
  const subRes = await pool.query(
    `SELECT * FROM track_subscriptions WHERE id = $1`,
    [subscriptionId],
  );
  const sub = subRes.rows[0];
  if (!sub)
    throw new Error(isEn ? "Tracking topic not found" : "追踪主题不存在");

  await recomputeExplicitCentroids(pool, subscriptionId);
  const refreshed = (
    await pool.query(`SELECT * FROM track_subscriptions WHERE id = $1`, [
      subscriptionId,
    ])
  ).rows[0];

  const papersRes = await pool.query(
    `SELECT arxiv_base_id, latest_version, title, abstract, authors, authors_text,
            affiliations, categories, published_date::text AS published_date, pdf_url,
            code_urls, has_code, paper_type, embedding, source, external_url, community_upvotes
     FROM arxiv_papers
     WHERE published_date >= ($1::date - ($2::int * INTERVAL '1 day'))
     ORDER BY published_date DESC
     LIMIT 2000`,
    [batchDate, lookbackDays],
  );
  const papers = papersRes.rows;
  onProgress?.({
    stage: "screening",
    stageMessage: isEn
      ? `Loaded ${papers.length} candidate papers, screening against your rules…`
      : `已加载 ${papers.length} 篇候选文献，正在按追踪规则严选…`,
    scannedCount: papers.length,
  });
  const sourceBreakdown = {};
  for (const p of papers) {
    const key = p.source || "arxiv";
    sourceBreakdown[key] = (sourceBreakdown[key] || 0) + 1;
  }

  const publishedEntryRes = await pool.query(
    `SELECT EXISTS (
       SELECT 1 FROM track_article_entries
       WHERE subscription_id = $1 AND batch_date = $2::date
     ) AS has_entry`,
    [subscriptionId, batchDate],
  );
  const hasPublishedEntryForDate = Boolean(
    publishedEntryRes.rows[0]?.has_entry,
  );

  const deliveredRes = await pool.query(
    `SELECT arxiv_base_id, batch_date::text AS batch_date, delivery_item_status
     FROM track_daily_deliveries
     WHERE subscription_id = $1`,
    [subscriptionId],
  );
  const deliveredIds = new Set(
    deliveredRes.rows
      .filter((r) => {
        if (hasPublishedEntryForDate) return true;
        return (
          r.batch_date !== batchDate ||
          (r.delivery_item_status && r.delivery_item_status !== "unread")
        );
      })
      .map((r) => r.arxiv_base_id),
  );

  let intentEmbedding = null;
  if (aiClient?.hasEmbedding) {
    const embList = await aiClient
      .embedTexts([
        `${refreshed.name}\n${refreshed.intent_description}\n${(refreshed.structured_profile?.core_topics || []).join(" ")}`,
      ])
      .catch(() => []);
    intentEmbedding = embList[0] || null;
  }

  // L1 Recall
  const l1Candidates = runL1Recall({
    subscription: refreshed,
    papers,
    deliveredIds,
    intentEmbedding,
  });

  // Explicit 14-day feedback context (strictly ranking_active)
  const fbRes = await pool.query(
    `SELECT f.arxiv_base_id, f.event_type, f.reason_tag, p.title
     FROM track_feedback_events f
     LEFT JOIN arxiv_papers p ON p.arxiv_base_id = f.arxiv_base_id
     WHERE f.subscription_id = $1
       AND f.signal_scope = 'ranking_active'
       AND f.created_at >= now() - INTERVAL '14 days'
     ORDER BY f.created_at DESC
     LIMIT 40`,
    [subscriptionId],
  );
  const recentUpvoted = fbRes.rows.filter(
    (r) => r.event_type === "upvote" && r.title,
  );
  const recentDownvoted = fbRes.rows.filter(
    (r) => r.event_type === "downvote" && r.title,
  );
  const highNoveltyBar = recentDownvoted.some(
    (r) => r.reason_tag === "incremental",
  );

  const seedPapersRes =
    refreshed.seed_paper_ids?.length > 0
      ? await pool.query(
          `SELECT arxiv_base_id, title, abstract FROM arxiv_papers WHERE arxiv_base_id = ANY($1::text[])`,
          [refreshed.seed_paper_ids],
        )
      : { rows: [] };

  // L2 Batch Scoring
  const l2RuleContext = {
    trackerName: refreshed.name,
    intentDescription: refreshed.intent_description,
    coreTopics: refreshed.structured_profile?.core_topics || [],
    methodPreferences: refreshed.structured_profile?.method_preferences || [],
    strictBoundaries: refreshed.structured_profile?.strict_boundaries || [],
    negativeFilters: refreshed.negative_filters || [],
    highNoveltyBar,
    downvoteHint: recentDownvoted.length
      ? recentDownvoted
          .slice(0, 6)
          .map((d) =>
            isEn
              ? `${d.title} (${d.reason_tag || "not interested"})`
              : `${d.title}（${d.reason_tag || "不感兴趣"}）`,
          )
          .join(isEn ? "; " : "；")
      : isEn
        ? "None"
        : "暂无",
  };

  const batches = [];
  for (let i = 0; i < l1Candidates.length; i += L2_BATCH_SIZE) {
    batches.push(
      l1Candidates.slice(i, i + L2_BATCH_SIZE).map((item) => ({
        arxivBaseId: item.paper.arxiv_base_id,
        title: item.paper.title,
        abstract: item.paper.abstract,
        authors: item.paper.authors || [],
        affiliations: item.paper.affiliations || [],
        categories: item.paper.categories || [],
        codeUrls: item.paper.code_urls || [],
        hasCode: Boolean(item.paper.has_code),
        paperType: item.paper.paper_type,
        source: item.paper.source || "arxiv",
        externalUrl: item.paper.external_url || null,
        communityUpvotes: Number(item.paper.community_upvotes || 0),
        isEntityHit: item.isEntityHit,
        negPenalty: item.negPenalty,
      })),
    );
  }

  const l2Stats = {
    totalBatches: batches.length,
    llmBatches: 0,
    fallbackBatches: 0,
    heuristicBatches: 0,
    degradedReasons: [],
  };
  const recordDegradedReason = (reason) => {
    const clean = String(reason || "").trim();
    if (!clean) return;
    if (
      !l2Stats.degradedReasons.includes(clean) &&
      l2Stats.degradedReasons.length < 3
    ) {
      l2Stats.degradedReasons.push(clean);
    }
  };
  const batchOutputs = await mapWithConcurrency(
    batches,
    L2_CONCURRENCY,
    async (batch) => {
      const out = await aiClient.scoreL2Batch(
        { ...l2RuleContext, locale },
        batch,
      );
      const mode = out.mode || "heuristic";
      if (mode === "llm") {
        l2Stats.llmBatches += 1;
      } else if (mode === "heuristic-fallback") {
        l2Stats.fallbackBatches += 1;
        recordDegradedReason(out.reason);
      } else {
        l2Stats.heuristicBatches += 1;
      }
      return { batch, evaluations: out.evaluations || [] };
    },
  );
  const l2Mode =
    l2Stats.totalBatches === 0
      ? "none"
      : l2Stats.llmBatches === l2Stats.totalBatches
        ? "llm"
        : l2Stats.llmBatches > 0
          ? "partial-fallback"
          : l2Stats.fallbackBatches > 0
            ? "heuristic-fallback"
            : "heuristic";

  const isStrict = refreshed.strict_mode !== false;
  const minRelevance = isStrict ? L2_MIN_RELEVANCE : 4;
  const minScore = isStrict ? L2_MIN_SCORE : 4.5;

  const l2Evaluated = [];
  for (const { batch, evaluations } of batchOutputs) {
    const evalMap = new Map(
      evaluations.map((e) => [String(e?.paper_id || "").trim(), e]),
    );
    for (const p of batch) {
      const ev = evalMap.get(p.arxivBaseId);
      if (!ev) continue;
      const finalScore = computeL2Score({
        relevance: ev.relevance,
        novelty: ev.novelty,
        practicality: ev.practicality,
        isEntityHit: p.isEntityHit,
        negativePenalty: p.negPenalty,
      });
      const passed =
        !ev.hard_exclude &&
        Number(ev.relevance) >= minRelevance &&
        finalScore >= minScore;
      l2Evaluated.push({
        ...p,
        relevance: Number(ev.relevance) || 0,
        novelty: Number(ev.novelty) || 0,
        practicality: Number(ev.practicality) || 0,
        hardExclude: Boolean(ev.hard_exclude),
        briefReason: String(ev.brief_reason || "").trim(),
        l2FinalScore: finalScore,
        passed,
      });
    }
  }

  let l2Passed = l2Evaluated
    .filter((x) => x.passed)
    .sort((a, b) => b.l2FinalScore - a.l2FinalScore)
    .slice(0, L2_TOP_LIMIT);

  // When strict mode is off, guarantee top non-excluded candidates enter L3 review
  if (!isStrict && l2Passed.length === 0) {
    l2Passed = l2Evaluated
      .filter((x) => !x.hardExclude)
      .sort((a, b) => b.l2FinalScore - a.l2FinalScore)
      .slice(0, 10);
  }

  const nearMissPapers = l2Evaluated
    .filter((x) => !x.passed && !x.hardExclude)
    .sort((a, b) => b.l2FinalScore - a.l2FinalScore)
    .slice(0, 5)
    .map((x) => ({
      arxivBaseId: x.arxivBaseId,
      title: x.title,
      categories: x.categories,
      hasCode: x.hasCode,
      l2FinalScore: Number(x.l2FinalScore.toFixed(2)),
      relevance: x.relevance,
      novelty: x.novelty,
      practicality: x.practicality,
      briefReason:
        x.briefReason ||
        (isEn
          ? "Below the composite score threshold for final selection"
          : "未达到进入终选的综合分阈值"),
    }));

  // L3 Final Curation
  let l3Mode = "none";
  let l3FallbackReason = null;
  let sanitized = {
    headline: isEn
      ? `Scanned ${papers.length} arXiv papers today; none met the curation threshold for "${refreshed.name}".`
      : `今日扫描 ${papers.length} 篇 arXiv 论文，未发现满足「${refreshed.name}」严选门槛的论文。`,
    selectedPapers: [],
    discardedNotes: [],
  };

  if (l2Passed.length > 0) {
    const rawL3 = await aiClient.curateL3Brief({
      trackerName: refreshed.name,
      intentDescription: refreshed.intent_description,
      strictBoundaries: refreshed.structured_profile?.strict_boundaries || [],
      negativeFilters: refreshed.negative_filters || [],
      trackedEntities: refreshed.tracked_entities || {},
      dailyQuota: refreshed.daily_quota,
      qualityThreshold: refreshed.quality_threshold,
      strictMode: refreshed.strict_mode,
      seedPapers: seedPapersRes.rows,
      recentUpvotedPapers: recentUpvoted,
      recentDownvotedPapers: recentDownvoted,
      candidates: l2Passed,
      locale,
    });
    l3Mode = rawL3.mode || l3Mode;
    l3FallbackReason = rawL3.reason || null;
    sanitized = sanitizeL3Selection({
      rawOutput: rawL3,
      candidates: l2Passed,
      allowedCitationTitles: [
        ...seedPapersRes.rows.map((s) => s.title),
        ...recentUpvoted.map((u) => u.title),
      ],
      dailyQuota: refreshed.daily_quota,
      qualityThreshold: refreshed.quality_threshold,
      strictMode: refreshed.strict_mode,
      locale,
    });
  }

  const l2ById = new Map(l2Passed.map((x) => [x.arxivBaseId, x]));
  const durationMs = Date.now() - startMs;

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    if (!hasPublishedEntryForDate) {
      await client.query(
        `DELETE FROM track_daily_deliveries
         WHERE subscription_id = $1
           AND batch_date = $2::date
           AND delivery_item_status = 'unread'`,
        [subscriptionId, batchDate],
      );
    }
    for (const item of sanitized.selectedPapers) {
      const l2 = l2ById.get(item.paperId);
      await client.query(
        `INSERT INTO track_daily_deliveries (
           id, subscription_id, user_id, batch_date, arxiv_base_id,
           rank_position, match_type, l2_scores, l3_quality_score,
           personalized_rationale, tldr, tags, deep_read_hooks, delivery_item_status
         ) VALUES (
           $1,$2,$3,$4::date,$5,$6,$7,$8::jsonb,$9,$10,$11,$12::text[],$13::jsonb,'unread'
         )
         ON CONFLICT (subscription_id, arxiv_base_id) DO NOTHING`,
        [
          randomUUID(),
          subscriptionId,
          refreshed.user_id,
          batchDate,
          item.paperId,
          item.rankPosition,
          item.matchType,
          JSON.stringify({
            relevance: l2?.relevance ?? 0,
            novelty: l2?.novelty ?? 0,
            practicality: l2?.practicality ?? 0,
            final: Number((l2?.l2FinalScore ?? 0).toFixed(2)),
          }),
          item.l3QualityScore,
          item.personalizedRationale,
          item.tldr,
          item.tags,
          JSON.stringify(item.deepReadHooks),
        ],
      );
    }

    await client.query(
      `INSERT INTO track_daily_runs (
         id, subscription_id, user_id, batch_date,
         scanned_count, l1_candidate_count, l2_passed_count, selected_count,
         daily_brief_headline, discarded_notes, near_miss_papers, funnel_meta,
         duration_ms, run_status, error_message, created_at
       ) VALUES (
         $1,$2,$3,$4::date,$5,$6,$7,$8,$9,$10::jsonb,$11::jsonb,$12::jsonb,$13,$14,NULL,now()
       )
       ON CONFLICT (subscription_id, batch_date) DO UPDATE SET
         scanned_count = EXCLUDED.scanned_count,
         l1_candidate_count = EXCLUDED.l1_candidate_count,
         l2_passed_count = EXCLUDED.l2_passed_count,
         selected_count = EXCLUDED.selected_count,
         daily_brief_headline = EXCLUDED.daily_brief_headline,
         discarded_notes = EXCLUDED.discarded_notes,
         near_miss_papers = EXCLUDED.near_miss_papers,
         funnel_meta = EXCLUDED.funnel_meta,
         duration_ms = EXCLUDED.duration_ms,
         run_status = EXCLUDED.run_status,
         error_message = NULL,
         created_at = now()`,
      [
        randomUUID(),
        subscriptionId,
        refreshed.user_id,
        batchDate,
        papers.length,
        l1Candidates.length,
        l2Passed.length,
        sanitized.selectedPapers.length,
        sanitized.headline,
        JSON.stringify(sanitized.discardedNotes),
        JSON.stringify(nearMissPapers),
        JSON.stringify({
          l2Mode,
          l2Stats,
          l3Mode,
          ...(l3FallbackReason ? { l3FallbackReason } : {}),
          embeddingEnabled: Boolean(aiClient?.hasEmbedding),
          highNoveltyBar,
          strictMode: isStrict,
          sourceBreakdown,
          stage: sanitized.selectedPapers.length > 0 ? "writing" : "completed",
        }),
        durationMs,
        sanitized.selectedPapers.length > 0 ? "running" : "completed",
      ],
    );
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }

  let articleResult = null;
  if (sanitized.selectedPapers.length > 0) {
    const selectedCount = sanitized.selectedPapers.length;
    onProgress?.({
      stage: "writing",
      stageMessage: isEn
        ? `Curated ${selectedCount} relevant papers, drafting topic synthesis…`
        : `已严选 ${selectedCount} 篇高相关论文，正在撰写专题文章…`,
      scannedCount: papers.length,
      selectedCount,
    });
    const newPapersForArticle = sanitized.selectedPapers
      .map((item) => {
        const l2 = l2ById.get(item.paperId);
        if (!l2) return null;
        return {
          ...l2,
          tldr: item.tldr,
          personalizedRationale: item.personalizedRationale,
          tags: item.tags,
        };
      })
      .filter(Boolean);
    try {
      articleResult = await updateTopicArticleFromBatch({
        pool,
        aiClient,
        subscription: refreshed,
        batchDate,
        newPapers: newPapersForArticle,
        locale,
        onProgress: ({ contentLen }) => {
          onProgress?.({
            stage: "writing",
            stageMessage:
              contentLen > 0
                ? isEn
                  ? `Curated ${selectedCount} relevant papers, drafting topic synthesis (~${contentLen} chars)…`
                  : `已严选 ${selectedCount} 篇高相关论文，正在撰写专题文章（已生成约 ${contentLen} 字）…`
                : isEn
                  ? `Curated ${selectedCount} relevant papers, outlining article structure…`
                  : `已严选 ${selectedCount} 篇高相关论文，正在构思文章脉络…`,
            scannedCount: papers.length,
            selectedCount,
          });
        },
      });
      await pool
        .query(
          `UPDATE track_daily_runs
           SET run_status = 'completed',
               error_message = NULL,
               duration_ms = $3,
               funnel_meta = funnel_meta || '{"stage":"completed"}'::jsonb
           WHERE subscription_id = $1 AND batch_date = $2::date`,
          [subscriptionId, batchDate, Date.now() - startMs],
        )
        .catch(() => {});
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      console.warn("[paper-tracking] Article synthesis error:", errMsg);
      await pool
        .query(
          `UPDATE track_daily_runs
           SET run_status = 'failed',
               error_message = $3,
               duration_ms = $4,
               funnel_meta = funnel_meta || '{"stage":"failed","failedStage":"writing"}'::jsonb
           WHERE subscription_id = $1 AND batch_date = $2::date`,
          [
            subscriptionId,
            batchDate,
            errMsg.slice(0, 500),
            Date.now() - startMs,
          ],
        )
        .catch(() => {});
      throw err;
    }
  }

  return {
    batchDate,
    scannedCount: papers.length,
    l1CandidateCount: l1Candidates.length,
    l2PassedCount: l2Passed.length,
    selectedCount: sanitized.selectedPapers.length,
    articleVersion: articleResult?.version ?? null,
    durationMs: Date.now() - startMs,
  };
}
