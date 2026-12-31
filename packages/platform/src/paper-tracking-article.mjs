import { randomUUID } from "node:crypto";

const INLINE_CITE_RE = /\[\[([^\[\]\s]{2,48})\]\]/g;

function extractInlineIds(text) {
  const ids = [];
  const raw = String(text || "");
  INLINE_CITE_RE.lastIndex = 0;
  let m;
  while ((m = INLINE_CITE_RE.exec(raw)) !== null) {
    ids.push(m[1].trim());
  }
  return ids;
}

function cleanTextCitations(text, allowedSet) {
  return String(text || "")
    .replace(INLINE_CITE_RE, (full, rawId) => {
      const id = String(rawId || "").trim();
      return allowedSet.has(id) ? `[[${id}]]` : "";
    })
    .replace(/[ \t]{2,}/g, " ")
    .replace(/[ \t]+([，。；：、,.!?;:])/g, "$1")
    .trim();
}

export function sanitizeArticleCitations(raw, allowedIds) {
  const allowedSet = new Set(
    Array.from(allowedIds || []).map((id) => String(id || "").trim()),
  );
  const sanitizeCitedList = (list, text) => {
    const combined = new Set([
      ...(Array.isArray(list) ? list.map((x) => String(x || "").trim()) : []),
      ...extractInlineIds(text),
    ]);
    return Array.from(combined).filter((id) => allowedSet.has(id));
  };

  const title = String(raw?.article_title || raw?.title || "").trim();
  const subtitle = String(raw?.article_subtitle || raw?.subtitle || "").trim();
  const executiveOverview = cleanTextCitations(
    raw?.executive_overview || raw?.executiveOverview || "",
    allowedSet,
  );

  const rawThreads = Array.isArray(raw?.key_threads || raw?.keyThreads)
    ? raw.key_threads || raw.keyThreads
    : [];
  const keyThreads = rawThreads
    .map((t) => {
      const heading = String(t?.heading || "").trim();
      const summary = cleanTextCitations(t?.summary || "", allowedSet);
      const takeaways = Array.isArray(t?.takeaways)
        ? t.takeaways
            .map((x) => cleanTextCitations(x, allowedSet))
            .filter(Boolean)
            .slice(0, 4)
        : [];
      const citedIds = sanitizeCitedList(
        t?.citedIds || t?.cited_ids,
        `${summary} ${takeaways.join(" ")}`,
      );
      if (!heading || !summary) return null;
      return { heading, summary, takeaways, citedIds };
    })
    .filter(Boolean)
    .slice(0, 6);

  const rawQuestions = Array.isArray(raw?.open_questions || raw?.openQuestions)
    ? raw.open_questions || raw.openQuestions
    : [];
  const openQuestions = rawQuestions
    .map((q) => {
      const question = cleanTextCitations(q?.question || "", allowedSet);
      const context = cleanTextCitations(q?.context || "", allowedSet);
      const citedIds = sanitizeCitedList(
        q?.citedIds || q?.cited_ids,
        `${question} ${context}`,
      );
      if (!question) return null;
      return { question, context, citedIds };
    })
    .filter(Boolean)
    .slice(0, 5);

  const chronicleHeadline = String(
    raw?.chronicle_headline || raw?.headline || "",
  ).trim();
  const chronicleDeltaSummary = cleanTextCitations(
    raw?.chronicle_delta_summary || raw?.deltaSummary || "",
    allowedSet,
  );
  const rawSections = Array.isArray(raw?.chronicle_sections || raw?.sections)
    ? raw.chronicle_sections || raw.sections
    : [];
  const chronicleSections = rawSections
    .map((s) => {
      const heading = String(s?.heading || "").trim();
      const body = cleanTextCitations(s?.body || "", allowedSet);
      const citedIds = sanitizeCitedList(s?.citedIds || s?.cited_ids, body);
      if (!heading || !body) return null;
      return { heading, body, citedIds };
    })
    .filter(Boolean)
    .slice(0, 8);

  return {
    title,
    subtitle,
    executiveOverview,
    keyThreads,
    openQuestions,
    chronicleHeadline,
    chronicleDeltaSummary,
    chronicleSections,
    mode: String(raw?.mode || "llm"),
  };
}

function buildStableCitationIndex(existingIndex, newPaperIds) {
  const next = { ...(existingIndex || {}) };
  let maxNum = 0;
  for (const val of Object.values(next)) {
    const n = Number(val);
    if (Number.isInteger(n) && n > maxNum) maxNum = n;
  }
  for (const id of newPaperIds || []) {
    const clean = String(id || "").trim();
    if (!clean || next[clean] !== undefined) continue;
    maxNum += 1;
    next[clean] = maxNum;
  }
  return next;
}

function formatDateKey(val) {
  if (!val) return new Date().toISOString().slice(0, 10);
  if (typeof val === "string") return val.slice(0, 10);
  return new Date(val).toISOString().slice(0, 10);
}

export async function updateTopicArticleFromBatch({
  pool,
  aiClient,
  subscription,
  batchDate,
  newPapers,
  onProgress = null,
  locale = "zh-CN",
}) {
  const normalizedDate = formatDateKey(batchDate);
  if (!Array.isArray(newPapers) || newPapers.length === 0) {
    return null;
  }

  const existingRes = await pool.query(
    `SELECT * FROM track_topic_articles WHERE subscription_id = $1`,
    [subscription.id],
  );
  const existingArticle = existingRes.rows[0] || null;

  const prevEntriesRes = await pool.query(
    `SELECT entry_number, batch_date::text AS batch_date, headline, delta_summary, paper_ids
     FROM track_article_entries
     WHERE subscription_id = $1
     ORDER BY batch_date DESC, entry_number DESC
     LIMIT 5`,
    [subscription.id],
  );
  const previousEntries = prevEntriesRes.rows;

  const existingEntryForDate = (
    await pool.query(
      `SELECT entry_number FROM track_article_entries
       WHERE subscription_id = $1 AND batch_date = $2::date`,
      [subscription.id, normalizedDate],
    )
  ).rows[0];

  const newPaperIds = newPapers.map((p) => p.arxivBaseId || p.arxiv_base_id);
  const citationIndex = buildStableCitationIndex(
    existingArticle?.citation_index || {},
    newPaperIds,
  );
  const allowedIds = new Set(Object.keys(citationIndex));

  const rawSynthesis = await aiClient.synthesizeTopicArticle({
    subscription,
    existingArticle,
    previousEntries,
    locale,
    newPapers: newPapers.map((p) => ({
      arxivBaseId: p.arxivBaseId || p.arxiv_base_id,
      title: p.title,
      abstract: p.abstract || "",
      authors: Array.isArray(p.authors) ? p.authors : [],
      affiliations: Array.isArray(p.affiliations) ? p.affiliations : [],
      source: p.source || "arxiv",
      hasCode: Boolean(p.hasCode ?? p.has_code),
      communityUpvotes: Number(p.communityUpvotes ?? p.community_upvotes ?? 0),
      tldr: p.tldr || "",
      personalizedRationale:
        p.personalizedRationale || p.personalized_rationale || "",
      tags: Array.isArray(p.tags) ? p.tags : [],
    })),
    batchDate: normalizedDate,
    onProgress,
  });

  const clean = sanitizeArticleCitations(rawSynthesis, allowedIds);
  const nextVersion = existingArticle ? Number(existingArticle.version) + 1 : 1;
  const maxEntryNumber = previousEntries.reduce(
    (acc, r) => Math.max(acc, Number(r.entry_number) || 0),
    0,
  );
  const entryNumber = existingEntryForDate
    ? Number(existingEntryForDate.entry_number)
    : maxEntryNumber + 1;

  const totalPapers = Object.keys(citationIndex).length;
  const totalUpdates = existingEntryForDate
    ? Math.max(Number(existingArticle?.total_updates || 1), entryNumber)
    : Number(existingArticle?.total_updates || 0) + 1;

  const finalTitle =
    clean.title ||
    existingArticle?.title ||
    (locale === "en"
      ? `${subscription.name}: Frontier Progress & Synthesis`
      : `${subscription.name}：前沿进展与技术脉络综述`);
  const finalSubtitle =
    clean.subtitle ||
    existingArticle?.subtitle ||
    (locale === "en"
      ? `Continuous tracking of core breakthroughs and evolving methods in ${subscription.name}`
      : `持续追踪 ${subscription.name} 方向核心突破与方法演进`);
  const finalHeadline =
    clean.chronicleHeadline ||
    (locale === "en"
      ? `${normalizedDate} update: ${newPaperIds.length} new core papers`
      : `${normalizedDate} 追踪更新：新增 ${newPaperIds.length} 篇核心文献`);

  const entryId = randomUUID();
  const newEntrySnapshot = {
    id: entryId,
    entryNumber,
    batchDate: normalizedDate,
    headline: finalHeadline,
    deltaSummary: clean.chronicleDeltaSummary,
    sections: clean.chronicleSections,
    paperIds: newPaperIds,
    articleVersion: nextVersion,
    synthesisMode: clean.mode,
    createdAt: new Date().toISOString(),
  };

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    if (existingArticle) {
      await client.query(
        `INSERT INTO track_topic_article_versions (
           id, subscription_id, user_id, version, batch_date,
           title, subtitle, executive_overview, key_threads, open_questions,
           citation_index, total_papers_integrated, total_updates,
           entry_snapshot, synthesis_mode, created_at
         ) VALUES (
           $1,$2,$3,$4,$5::date,$6,$7,$8,$9::jsonb,$10::jsonb,$11::jsonb,$12,$13,
           COALESCE(
             (
               SELECT jsonb_build_object(
                 'id', e.id,
                 'entryNumber', e.entry_number,
                 'batchDate', e.batch_date::text,
                 'headline', e.headline,
                 'deltaSummary', e.delta_summary,
                 'sections', e.sections,
                 'paperIds', e.paper_ids,
                 'articleVersion', e.article_version,
                 'synthesisMode', e.synthesis_mode,
                 'createdAt', e.created_at
               )
               FROM track_article_entries e
               WHERE e.subscription_id = $2
               ORDER BY (e.article_version = $4) DESC, e.batch_date DESC, e.entry_number DESC
               LIMIT 1
             ),
             '{}'::jsonb
           ),
           COALESCE(
             (
               SELECT e.synthesis_mode
               FROM track_article_entries e
               WHERE e.subscription_id = $2
               ORDER BY (e.article_version = $4) DESC, e.batch_date DESC, e.entry_number DESC
               LIMIT 1
             ),
             'llm'
           ),
           COALESCE($14::timestamptz, now())
         )
         ON CONFLICT (subscription_id, version) DO NOTHING`,
        [
          randomUUID(),
          subscription.id,
          subscription.user_id,
          Number(existingArticle.version),
          existingArticle.last_batch_date || null,
          existingArticle.title || "",
          existingArticle.subtitle || "",
          existingArticle.executive_overview || "",
          JSON.stringify(
            Array.isArray(existingArticle.key_threads)
              ? existingArticle.key_threads
              : [],
          ),
          JSON.stringify(
            Array.isArray(existingArticle.open_questions)
              ? existingArticle.open_questions
              : [],
          ),
          JSON.stringify(existingArticle.citation_index || {}),
          Number(existingArticle.total_papers_integrated || 0),
          Number(existingArticle.total_updates || 0),
          existingArticle.updated_at || null,
        ],
      );
    }

    await client.query(
      `INSERT INTO track_topic_articles (
         subscription_id, user_id, version, title, subtitle,
         executive_overview, key_threads, open_questions, citation_index,
         total_papers_integrated, total_updates, last_batch_date, updated_at
       ) VALUES (
         $1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9::jsonb,$10,$11,$12::date,now()
       )
       ON CONFLICT (subscription_id) DO UPDATE SET
         version = EXCLUDED.version,
         title = EXCLUDED.title,
         subtitle = EXCLUDED.subtitle,
         executive_overview = EXCLUDED.executive_overview,
         key_threads = EXCLUDED.key_threads,
         open_questions = EXCLUDED.open_questions,
         citation_index = EXCLUDED.citation_index,
         total_papers_integrated = EXCLUDED.total_papers_integrated,
         total_updates = EXCLUDED.total_updates,
         last_batch_date = EXCLUDED.last_batch_date,
         updated_at = now()`,
      [
        subscription.id,
        subscription.user_id,
        nextVersion,
        finalTitle,
        finalSubtitle,
        clean.executiveOverview,
        JSON.stringify(clean.keyThreads),
        JSON.stringify(clean.openQuestions),
        JSON.stringify(citationIndex),
        totalPapers,
        totalUpdates,
        normalizedDate,
      ],
    );

    await client.query(
      `INSERT INTO track_article_entries (
         id, subscription_id, user_id, entry_number, batch_date,
         headline, delta_summary, sections, paper_ids, article_version, synthesis_mode
       ) VALUES (
         $1,$2,$3,$4,$5::date,$6,$7,$8::jsonb,$9::text[],$10,$11
       )
       ON CONFLICT (subscription_id, batch_date) DO UPDATE SET
         headline = EXCLUDED.headline,
         delta_summary = EXCLUDED.delta_summary,
         sections = EXCLUDED.sections,
         paper_ids = ARRAY(SELECT DISTINCT x FROM unnest(track_article_entries.paper_ids || EXCLUDED.paper_ids) AS x),
         article_version = EXCLUDED.article_version,
         synthesis_mode = EXCLUDED.synthesis_mode,
         created_at = now()`,
      [
        entryId,
        subscription.id,
        subscription.user_id,
        entryNumber,
        normalizedDate,
        finalHeadline,
        clean.chronicleDeltaSummary,
        JSON.stringify(clean.chronicleSections),
        newPaperIds,
        nextVersion,
        clean.mode,
      ],
    );

    await client.query(
      `INSERT INTO track_topic_article_versions (
         id, subscription_id, user_id, version, batch_date,
         title, subtitle, executive_overview, key_threads, open_questions,
         citation_index, total_papers_integrated, total_updates,
         entry_snapshot, synthesis_mode, created_at
       ) VALUES (
         $1,$2,$3,$4,$5::date,$6,$7,$8,$9::jsonb,$10::jsonb,$11::jsonb,$12,$13,$14::jsonb,$15,now()
       )
       ON CONFLICT (subscription_id, version) DO UPDATE SET
         batch_date = EXCLUDED.batch_date,
         title = EXCLUDED.title,
         subtitle = EXCLUDED.subtitle,
         executive_overview = EXCLUDED.executive_overview,
         key_threads = EXCLUDED.key_threads,
         open_questions = EXCLUDED.open_questions,
         citation_index = EXCLUDED.citation_index,
         total_papers_integrated = EXCLUDED.total_papers_integrated,
         total_updates = EXCLUDED.total_updates,
         entry_snapshot = EXCLUDED.entry_snapshot,
         synthesis_mode = EXCLUDED.synthesis_mode,
         created_at = now()`,
      [
        randomUUID(),
        subscription.id,
        subscription.user_id,
        nextVersion,
        normalizedDate,
        finalTitle,
        finalSubtitle,
        clean.executiveOverview,
        JSON.stringify(clean.keyThreads),
        JSON.stringify(clean.openQuestions),
        JSON.stringify(citationIndex),
        totalPapers,
        totalUpdates,
        JSON.stringify(newEntrySnapshot),
        clean.mode,
      ],
    );
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }

  return {
    version: nextVersion,
    entryNumber,
    batchDate: normalizedDate,
    totalPapers,
    mode: clean.mode,
  };
}

export async function loadTopicArticleBundle({
  pool,
  subscriptionId,
  userId,
  version = null,
}) {
  const articleRes = await pool.query(
    `SELECT subscription_id, version, title, subtitle, executive_overview,
            key_threads, open_questions, citation_index,
            total_papers_integrated, total_updates,
            last_batch_date::text AS last_batch_date, created_at, updated_at
     FROM track_topic_articles
     WHERE subscription_id = $1 AND user_id = $2`,
    [subscriptionId, userId],
  );
  const articleRow = articleRes.rows[0] || null;
  const latestVersion = articleRow ? Number(articleRow.version) : null;

  const versionsRes = await pool.query(
    `SELECT version, batch_date::text AS batch_date, title, subtitle,
            total_papers_integrated, total_updates, created_at
     FROM track_topic_article_versions
     WHERE subscription_id = $1 AND user_id = $2
     ORDER BY version DESC
     LIMIT 50`,
    [subscriptionId, userId],
  );
  let historyVersions = versionsRes.rows.map((r) => ({
    version: Number(r.version),
    batchDate: r.batch_date || null,
    title: r.title,
    subtitle: r.subtitle || "",
    totalPapersIntegrated: Number(r.total_papers_integrated || 0),
    totalUpdates: Number(r.total_updates || 0),
    createdAt: r.created_at,
  }));
  if (historyVersions.length === 0 && articleRow) {
    historyVersions = [
      {
        version: Number(articleRow.version),
        batchDate: articleRow.last_batch_date || null,
        title: articleRow.title,
        subtitle: articleRow.subtitle || "",
        totalPapersIntegrated: Number(articleRow.total_papers_integrated || 0),
        totalUpdates: Number(articleRow.total_updates || 0),
        createdAt: articleRow.updated_at || articleRow.created_at,
      },
    ];
  }

  let selectedArticleRow = articleRow;
  let historicalEntrySnapshot = null;
  let isHistorical = false;
  let viewingVersion = latestVersion;

  if (
    version !== null &&
    Number.isInteger(version) &&
    version > 0 &&
    latestVersion !== null &&
    version !== latestVersion
  ) {
    const snapRes = await pool.query(
      `SELECT subscription_id, version, batch_date::text AS last_batch_date,
              title, subtitle, executive_overview, key_threads, open_questions,
              citation_index, total_papers_integrated, total_updates,
              entry_snapshot, created_at AS updated_at
       FROM track_topic_article_versions
       WHERE subscription_id = $1 AND user_id = $2 AND version = $3`,
      [subscriptionId, userId, version],
    );
    const snap = snapRes.rows[0] || null;
    if (snap) {
      selectedArticleRow = snap;
      historicalEntrySnapshot =
        snap.entry_snapshot && typeof snap.entry_snapshot === "object"
          ? snap.entry_snapshot
          : null;
      isHistorical = true;
      viewingVersion = Number(snap.version);
    }
  }

  const entriesRes = await pool.query(
    `SELECT id, entry_number, batch_date::text AS batch_date, headline,
            delta_summary, sections, paper_ids, article_version, synthesis_mode, created_at
     FROM track_article_entries
     WHERE subscription_id = $1 AND user_id = $2
     ORDER BY batch_date DESC, entry_number DESC
     LIMIT 30`,
    [subscriptionId, userId],
  );

  const deliveriesRes = await pool.query(
    `SELECT d.*, p.latest_version, p.title, p.abstract, p.authors, p.affiliations,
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
     WHERE d.subscription_id = $1 AND d.user_id = $2
     ORDER BY d.batch_date DESC, d.rank_position ASC`,
    [subscriptionId, userId],
  );

  const citationsById = {};
  for (const row of deliveriesRes.rows) {
    citationsById[row.arxiv_base_id] = {
      id: row.id,
      subscriptionId: row.subscription_id,
      batchDate: formatDateKey(row.batch_date),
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
        publishedDate: formatDateKey(row.published_date),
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

  const runRes = await pool.query(
    `SELECT batch_date::text AS batch_date, scanned_count, l1_candidate_count,
            l2_passed_count, selected_count, daily_brief_headline,
            discarded_notes, near_miss_papers, funnel_meta, duration_ms, run_status, error_message, created_at
     FROM track_daily_runs
     WHERE subscription_id = $1 AND user_id = $2
     ORDER BY batch_date DESC
     LIMIT 1`,
    [subscriptionId, userId],
  );
  const runRow = runRes.rows[0] || null;

  let mappedEntries = entriesRes.rows.map((e) => ({
    id: e.id,
    entryNumber: Number(e.entry_number),
    batchDate: e.batch_date,
    headline: e.headline,
    deltaSummary: e.delta_summary,
    sections: Array.isArray(e.sections) ? e.sections : [],
    paperIds: Array.isArray(e.paper_ids) ? e.paper_ids : [],
    articleVersion: Number(e.article_version),
    synthesisMode: e.synthesis_mode,
    createdAt: e.created_at,
  }));

  if (isHistorical && viewingVersion !== null) {
    mappedEntries = mappedEntries.filter(
      (e) => e.articleVersion <= viewingVersion,
    );
    if (
      historicalEntrySnapshot &&
      (historicalEntrySnapshot.headline ||
        Array.isArray(historicalEntrySnapshot.sections))
    ) {
      const snapEntry = {
        id: historicalEntrySnapshot.id || `snapshot-v${viewingVersion}`,
        entryNumber: Number(historicalEntrySnapshot.entryNumber || 1),
        batchDate:
          historicalEntrySnapshot.batchDate ||
          selectedArticleRow?.last_batch_date ||
          "",
        headline: historicalEntrySnapshot.headline || "",
        deltaSummary: historicalEntrySnapshot.deltaSummary || "",
        sections: Array.isArray(historicalEntrySnapshot.sections)
          ? historicalEntrySnapshot.sections
          : [],
        paperIds: Array.isArray(historicalEntrySnapshot.paperIds)
          ? historicalEntrySnapshot.paperIds
          : [],
        articleVersion: Number(
          historicalEntrySnapshot.articleVersion || viewingVersion,
        ),
        synthesisMode: historicalEntrySnapshot.synthesisMode || "llm",
        createdAt:
          historicalEntrySnapshot.createdAt || selectedArticleRow?.updated_at,
      };
      const existingIdx = mappedEntries.findIndex(
        (e) => e.batchDate === snapEntry.batchDate,
      );
      if (existingIdx >= 0) {
        mappedEntries[existingIdx] = snapEntry;
      } else {
        mappedEntries.push(snapEntry);
      }
      mappedEntries.sort((a, b) => {
        if (b.batchDate !== a.batchDate) {
          return String(b.batchDate).localeCompare(String(a.batchDate));
        }
        return b.entryNumber - a.entryNumber;
      });
    }
  }

  return {
    article: selectedArticleRow
      ? {
          subscriptionId: selectedArticleRow.subscription_id,
          version: Number(selectedArticleRow.version),
          title: selectedArticleRow.title,
          subtitle: selectedArticleRow.subtitle,
          executiveOverview: selectedArticleRow.executive_overview,
          keyThreads: Array.isArray(selectedArticleRow.key_threads)
            ? selectedArticleRow.key_threads
            : [],
          openQuestions: Array.isArray(selectedArticleRow.open_questions)
            ? selectedArticleRow.open_questions
            : [],
          citationIndex: selectedArticleRow.citation_index || {},
          totalPapersIntegrated: Number(
            selectedArticleRow.total_papers_integrated,
          ),
          totalUpdates: Number(selectedArticleRow.total_updates),
          lastBatchDate: selectedArticleRow.last_batch_date,
          updatedAt: selectedArticleRow.updated_at,
        }
      : null,
    entries: mappedEntries,
    historyVersions,
    latestVersion,
    viewingVersion,
    isHistorical,
    latestRun: runRow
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
          errorMessage: runRow.error_message || null,
          createdAt: runRow.created_at,
        }
      : null,
    citationsById,
    pendingDeliveryCount: (() => {
      const integratedIds = new Set(
        Object.keys(articleRow?.citation_index || {}),
      );
      return deliveriesRes.rows.filter(
        (r) => !integratedIds.has(r.arxiv_base_id),
      ).length;
    })(),
  };
}
