import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyPaperType,
  extractCodeUrls,
  normalizeArxivBaseId,
  normalizePaperId,
  parseArxivAtomFeed,
  parseHuggingFaceDailyPapers,
  parseOpenAlexWorks,
  reconstructOpenAlexAbstract,
} from "../src/paper-tracking-arxiv.mjs";
import {
  createTrackingAiClient,
  expandEnglishKeywords,
  parseMarkedArticleOutput,
  resetTrackingEndpointCapabilityCache,
  resolveTrackingModelConfig,
} from "../src/paper-tracking-ai.mjs";
import {
  loadTopicArticleBundle,
  sanitizeArticleCitations,
  updateTopicArticleFromBatch,
} from "../src/paper-tracking-article.mjs";
import {
  computeL2Score,
  computeWeightedCentroid,
  decayedWeight,
  runL1Recall,
  runTrackingFunnelForSubscription,
  sanitizeL3Selection,
} from "../src/paper-tracking-funnel.mjs";
import { paperTrackingRoutes } from "../src/paper-tracking-routes.mjs";
import { runWithRequestLocale } from "../src/i18n.mjs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";

test("normalizeArxivBaseId handles modern, legacy, versioned, and URL forms", () => {
  assert.deepEqual(normalizeArxivBaseId("2612.04512v2"), {
    baseId: "2612.04512",
    version: "v2",
  });
  assert.deepEqual(normalizeArxivBaseId("arXiv:2401.12345"), {
    baseId: "2401.12345",
    version: "v1",
  });
  assert.deepEqual(
    normalizeArxivBaseId("https://arxiv.org/pdf/2503.00123v3.pdf?download=1"),
    { baseId: "2503.00123", version: "v3" },
  );
  assert.deepEqual(normalizeArxivBaseId("cs/0601001v2"), {
    baseId: "cs/0601001",
    version: "v2",
  });
  assert.equal(normalizeArxivBaseId("not-an-arxiv-id"), null);
});

test("parseArxivAtomFeed extracts metadata, affiliations, code URLs, and paperType", () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
  <feed xmlns="http://www.w3.org/2005/Atom" xmlns:arxiv="http://arxiv.org/schemas/atom">
    <entry>
      <id>http://arxiv.org/abs/2612.04512v2</id>
      <published>2026-12-25T14:00:00Z</published>
      <title>Layer-wise Async KV Transfer for Disaggregated LLM Serving</title>
      <summary>We design a disaggregated serving system with RDMA zero-copy scheduling. Code at https://github.com/example/async-kv.</summary>
      <author>
        <name>Alice Zhang</name>
        <arxiv:affiliation>Tsinghua University</arxiv:affiliation>
      </author>
      <category term="cs.DC" />
      <category term="cs.LG" />
    </entry>
  </feed>`;
  const entries = parseArxivAtomFeed(xml);
  assert.equal(entries.length, 1);
  const p = entries[0];
  assert.equal(p.arxivBaseId, "2612.04512");
  assert.equal(p.latestVersion, "v2");
  assert.equal(p.hasCode, true);
  assert.deepEqual(p.codeUrls, ["https://github.com/example/async-kv"]);
  assert.deepEqual(p.affiliations, ["Tsinghua University"]);
  assert.equal(p.paperType, "system");
  assert.equal(
    classifyPaperType("A Survey of Reasoning LLMs", "Overview of methods"),
    "survey",
  );
  assert.deepEqual(extractCodeUrls("See https://huggingface.co/org/model."), [
    "https://huggingface.co/org/model",
  ]);
});

test("decayedWeight uses 30-day half-life and prunes weights below 0.1", () => {
  assert.equal(decayedWeight(0.6, 0), 0.6);
  const half = decayedWeight(0.6, 30);
  assert.ok(Math.abs(half - 0.3) < 1e-6);
  assert.equal(decayedWeight(0.6, 90), 0); // 0.075 < 0.1 pruned
  assert.equal(decayedWeight(-0.8, 0), -0.8);
});

test("computeWeightedCentroid and runL1Recall rescue cross-category high-similarity papers", () => {
  const centroid = computeWeightedCentroid([
    { vector: [1, 0, 0], weight: 1.0 },
    { vector: [0.9, 0.1, 0], weight: 0.6 },
  ]);
  assert.ok(centroid && centroid[0] > 0.9);

  const sub = {
    name: "推理系统加速",
    intent_description: "PD 分离与 KV Cache 调度",
    structured_profile: { core_topics: ["KV Cache", "PD 分离"] },
    arxiv_categories: ["cs.DC"],
    negative_filters: ["纯 Survey 综述"],
    tracked_entities: { authors: ["Tri Dao"], orgs: [], repos: [] },
    explicit_positive_centroid: [1, 0, 0],
    explicit_negative_centroid: null,
  };
  const papers = [
    {
      arxiv_base_id: "2612.00001",
      title: "Cross-Category Exact Match",
      abstract: "KV transfer scheduling",
      categories: ["cs.OS"], // outside cs.DC but sim=1.0 > 0.85
      embedding: [1, 0, 0],
      authors: ["Someone"],
      paper_type: "system",
    },
    {
      arxiv_base_id: "2612.00002",
      title: "Entity Hit Paper",
      abstract: "Flash attention kernel",
      categories: ["cs.LG"],
      embedding: [0, 1, 0],
      authors: ["Tri Dao"],
      paper_type: "system",
    },
    {
      arxiv_base_id: "2612.00003",
      title: "Already Delivered Paper",
      abstract: "KV cache",
      categories: ["cs.DC"],
      embedding: [1, 0, 0],
      authors: ["Bob"],
      paper_type: "system",
    },
  ];
  const recalled = runL1Recall({
    subscription: sub,
    papers,
    deliveredIds: new Set(["2612.00003"]),
  });
  const ids = recalled.map((r) => r.paper.arxiv_base_id);
  assert.ok(!ids.includes("2612.00003"));
  assert.ok(ids.includes("2612.00001")); // rescued cross-category
  assert.ok(ids.includes("2612.00002")); // entity hit guaranteed
  assert.equal(
    recalled.find((r) => r.paper.arxiv_base_id === "2612.00002")?.isEntityHit,
    true,
  );
});

test("computeL2Score applies PRD weights precisely", () => {
  const score = computeL2Score({
    relevance: 9,
    novelty: 8,
    practicality: 8,
    isEntityHit: true,
    negativePenalty: 0.5,
  });
  // 0.5*9 + 0.25*8 + 0.15*8 + 0.1*10 - 0.5 = 4.5 + 2.0 + 1.2 + 1.0 - 0.5 = 8.2
  assert.ok(Math.abs(score - 8.2) < 1e-6);
});

test("sanitizeL3Selection blocks hallucinated IDs, strips fabricated citations, and enforces quality threshold", () => {
  const candidates = [
    { arxivBaseId: "2612.04512", l2FinalScore: 8.8, isEntityHit: false },
    { arxivBaseId: "2612.04600", l2FinalScore: 6.2, isEntityHit: false },
  ];
  const sanitized = sanitizeL3Selection({
    rawOutput: {
      daily_brief_headline: "严选 1 篇",
      selected_papers: [
        {
          paper_id: "2612.99999", // hallucinated ID
          l3_quality_score: 9.5,
          personalized_rationale: "Fake paper",
        },
        {
          paper_id: "2612.04512",
          l3_quality_score: 9.0,
          match_type: "core_match",
          personalized_rationale:
            "相比种子论文 [Mooncake] 以及不存在的 [GhostPaper2099]，本文降低 31% 抖动。",
          tldr: "Layer-wise KV overlap",
          tags: ["PD分离"],
          deep_read_hooks: ["Q1", "Q2", "Q3"],
        },
        {
          paper_id: "2612.04600",
          l3_quality_score: 6.4, // below threshold 7.0
          personalized_rationale: "Slightly below bar",
        },
      ],
      discarded_notes: [],
    },
    candidates,
    allowedCitationTitles: [
      "Mooncake: A KVCache-centric Disaggregated Architecture",
    ],
    dailyQuota: 5,
    qualityThreshold: 7.0,
    strictMode: true,
  });

  assert.equal(sanitized.selectedPapers.length, 1);
  const picked = sanitized.selectedPapers[0];
  assert.equal(picked.paperId, "2612.04512");
  assert.ok(picked.personalizedRationale.includes("[Mooncake]"));
  assert.ok(!picked.personalizedRationale.includes("GhostPaper2099"));
  assert.deepEqual(picked.deepReadHooks, ["Q1", "Q2"]);
  assert.equal(sanitized.discardedNotes.length, 2); // hallucinated ID + below threshold
});

function createMockReq(method, url, bodyObj = null) {
  const payload = bodyObj
    ? Buffer.from(JSON.stringify(bodyObj), "utf8")
    : Buffer.alloc(0);
  const req = Readable.from(payload.length ? [payload] : []);
  req.method = method;
  req.url = url;
  req.headers = {
    "content-type": "application/json",
    "content-length": String(payload.length),
  };
  return req;
}

function createMockRes() {
  return {
    status: 200,
    headers: {},
    body: null,
    setHeader(k, v) {
      this.headers[k.toLowerCase()] = v;
    },
  };
}

test("paperTrackingRoutes enforces dual auth paths, 3-tracker limit, and strict signal_scope isolation", async () => {
  const userId = "11111111-1111-1111-1111-111111111111";
  const subId = "22222222-2222-2222-2222-222222222222";
  const deliveryId = "33333333-3333-3333-3333-333333333333";

  let trackerCount = 3;
  const feedbackInserts = [];
  const negativeFilterUpdates = [];

  const mockPool = {
    async query(sql, params = []) {
      if (sql.includes("FROM arxiv_sync_batches")) {
        return { rows: [] };
      }
      if (
        sql.includes("SELECT count(*)::int AS count FROM track_subscriptions")
      ) {
        return { rows: [{ count: trackerCount }] };
      }
      if (
        sql.includes("UPDATE track_daily_deliveries") &&
        sql.includes("RETURNING")
      ) {
        return {
          rows: [
            {
              id: deliveryId,
              delivery_item_status: params[1],
              subscription_id: subId,
              arxiv_base_id: "2612.04512",
            },
          ],
        };
      }
      if (sql.includes("INSERT INTO track_feedback_events")) {
        feedbackInserts.push({ sql, params });
        return { rows: [] };
      }
      if (
        sql.includes(
          "SELECT * FROM track_subscriptions WHERE id = $1 AND user_id = $2",
        )
      ) {
        return { rows: [{ id: subId, user_id: userId, negative_filters: [] }] };
      }
      if (sql.includes("SET negative_filters = CASE")) {
        negativeFilterUpdates.push(params[1]);
        return { rows: [] };
      }
      if (sql.includes("SELECT id, seed_paper_ids FROM track_subscriptions")) {
        return { rows: [{ id: subId, seed_paper_ids: [] }] };
      }
      return { rows: [] };
    },
  };

  const routes = paperTrackingRoutes({
    config: { origin: new URL("https://mobilesci.example.com") },
    pool: mockPool,
    json: (res, data, status = 200) => {
      res.status = status;
      res.body = data;
    },
    limit: async () => {},
    aiClientOverride: {
      hasEmbedding: false,
      modelsInfo: { fast: null, reasoning: null, embedding: null },
    },
  });

  // Browser cookie /meta
  const resMetaBrowser = createMockRes();
  await routes.handleBrowser(
    createMockReq("GET", "/api/platform/paper-tracking/meta"),
    resMetaBrowser,
    "/api/platform/paper-tracking/meta",
    { user_id: userId },
  );
  assert.equal(resMetaBrowser.status, 200);
  assert.equal(resMetaBrowser.body.limits.maxTrackers, 3);

  // Local client Bearer /meta
  const resMetaBearer = createMockRes();
  await routes.handleLocalClient(
    createMockReq("GET", "/api/platform/local-client/paper-tracking/meta"),
    resMetaBearer,
    "/api/platform/local-client/paper-tracking/meta",
    async () => ({ user_id: userId }),
  );
  assert.equal(resMetaBearer.status, 200);
  assert.equal(resMetaBearer.body.templates.length, 6);

  // 4th tracker rejected with 409
  await assert.rejects(
    () =>
      routes.handleBrowser(
        createMockReq("POST", "/api/platform/paper-tracking/subscriptions", {
          name: "第 4 个主题",
          intentDescription: "测试超过三个追踪主题的硬限制",
          arxivCategories: ["cs.AI"],
        }),
        createMockRes(),
        "/api/platform/paper-tracking/subscriptions",
        { user_id: userId },
      ),
    (err) => err.status === 409,
  );

  // deep_reading status strictly writes proposal_only signal
  const resStatus = createMockRes();
  await routes.handleBrowser(
    createMockReq(
      "POST",
      `/api/platform/paper-tracking/deliveries/${deliveryId}/status`,
      { status: "deep_reading" },
    ),
    resStatus,
    `/api/platform/paper-tracking/deliveries/${deliveryId}/status`,
    { user_id: userId },
  );
  assert.equal(resStatus.status, 200);
  assert.equal(feedbackInserts.length, 1);
  assert.ok(feedbackInserts[0].sql.includes("'proposal_only'"));

  // Explicit block_topic feedback writes ranking_active and updates negative_filters
  const resBlock = createMockRes();
  await routes.handleBrowser(
    createMockReq("POST", "/api/platform/paper-tracking/feedback", {
      subscriptionId: subId,
      arxivBaseId: "2612.04512",
      signalScope: "ranking_active",
      eventType: "block_topic",
      reasonTag: "block_topic",
      blockPhrase: "端侧 NPU 稀疏剪枝",
    }),
    resBlock,
    "/api/platform/paper-tracking/feedback",
    { user_id: userId },
  );
  assert.equal(resBlock.status, 200);
  assert.equal(resBlock.body.addedFilter, "端侧 NPU 稀疏剪枝");
  assert.equal(feedbackInserts.length, 2);
  assert.equal(feedbackInserts[1].params[4], "ranking_active");
  assert.deepEqual(negativeFilterUpdates, ["端侧 NPU 稀疏剪枝"]);
});

test("cross-lingual heuristic L2 scores English embodied/world-model papers highly from Chinese tracker", async () => {
  const ai = createTrackingAiClient({});
  const keywords = expandEnglishKeywords("具身智能与世界模型");
  assert.ok(keywords.includes("embodied"));
  assert.ok(keywords.includes("world model"));

  const { evaluations, mode } = await ai.scoreL2Batch(
    {
      trackerName: "具身智能与世界模型",
      intentDescription:
        "追踪机器人具身操作中的 Vision-Language-Action (VLA) 策略、可控物理世界模型与 Sim2Real 迁移。",
      coreTopics: ["VLA 策略", "世界模型"],
      methodPreferences: ["真机实验验证"],
      negativeFilters: ["纯 Survey 综述"],
    },
    [
      {
        arxivBaseId: "2612.41448",
        title: "Motion World Models for Robot Control",
        abstract:
          "We introduce controllable motion world models for embodied robot manipulation and real-world control.",
        categories: ["cs.RO"],
        hasCode: true,
        paperType: "method",
        communityUpvotes: 18,
      },
      {
        arxivBaseId: "2612.99900",
        title: "RGBX-SR: RGB-Guided Intrinsic Super-Resolution",
        abstract: "Image super-resolution benchmark on synthetic photos.",
        categories: ["cs.CV"],
        hasCode: true,
        paperType: "benchmark",
        communityUpvotes: 0,
      },
    ],
  );
  assert.equal(mode, "heuristic");
  const wm = evaluations.find((e) => e.paper_id === "2612.41448");
  const sr = evaluations.find((e) => e.paper_id === "2612.99900");
  assert.ok(
    wm && wm.relevance >= 8,
    `Expected high relevance, got ${wm?.relevance}`,
  );
  assert.equal(wm.hard_exclude, false);
  assert.ok(sr && sr.relevance < wm.relevance);
});

test("parseHuggingFaceDailyPapers, parseOpenAlexWorks, and normalizePaperId handle multi-source entries", () => {
  assert.deepEqual(normalizePaperId("oa:W4401234567"), {
    baseId: "oa:W4401234567",
    version: "v1",
    source: "openalex",
  });
  const hf = parseHuggingFaceDailyPapers([
    {
      paper: {
        id: "2612.41454",
        title: "WAM Beats VLA on Most Tasks",
        summary: "Controlled comparison of world action models vs VLAs.",
        authors: [{ name: "Jane Doe" }],
        upvotes: 42,
        githubRepo: "https://github.com/example/wam-vs-vla",
      },
      organization: { fullname: "OpenRobotics Lab" },
      publishedAt: "2026-12-27T08:00:00Z",
    },
  ]);
  assert.equal(hf.length, 1);
  assert.equal(hf[0].source, "huggingface");
  assert.equal(hf[0].communityUpvotes, 42);
  assert.equal(hf[0].hasCode, true);
  assert.deepEqual(hf[0].affiliations, ["OpenRobotics Lab"]);

  assert.equal(
    reconstructOpenAlexAbstract({ World: [0], models: [1], work: [2] }),
    "World models work",
  );
  const oa = parseOpenAlexWorks(
    {
      results: [
        {
          id: "https://openalex.org/W4409998888",
          title: "Tactile World Models for Dexterous Manipulation",
          publication_date: "2026-12-25",
          abstract_inverted_index: {
            We: [0],
            present: [1],
            tactile: [2],
            world: [3],
            models: [4],
            for: [5],
            dexterous: [6],
            robot: [7],
            manipulation: [8],
            in: [9],
            real: [10],
            hardware: [11],
            "settings.": [12],
          },
          authorships: [
            {
              author: { display_name: "Bob Lee" },
              institutions: [{ display_name: "MIT" }],
            },
          ],
          open_access: { oa_url: "https://example.org/tactile.pdf" },
          cited_by_count: 3,
        },
      ],
    },
    { fallbackCategories: ["cs.RO"] },
  );
  assert.equal(oa.length, 1);
  assert.equal(oa[0].arxivBaseId, "oa:W4409998888");
  assert.equal(oa[0].source, "openalex");
  assert.deepEqual(oa[0].affiliations, ["MIT"]);
});

test("sanitizeArticleCitations strips hallucinated [[paper_id]] tokens and updateTopicArticleFromBatch increments version cleanly", async () => {
  const sanitized = sanitizeArticleCitations(
    {
      article_title: "具身世界模型进入可控闭环阶段",
      article_subtitle: "从视频预测转向动作可控与真机验证",
      executive_overview:
        "本期表明 [[2612.40964]] 与虚构论文 [[9999.99999]] 推动了突破。",
      key_threads: [
        {
          heading: "可控世界模型",
          summary: "核心工作 [[2612.40964]] 验证了闭环练习。",
          takeaways: ["支持真机迁移 [[2612.40964]]"],
          cited_ids: ["2612.40964", "8888.88888"],
        },
      ],
      open_questions: [
        {
          question: "长程稳定性如何保障？",
          context: "参见 [[2612.40964]] 与 [[0000.00000]]。",
        },
      ],
      chronicle_headline: "本期聚焦可控交互世界",
      chronicle_delta_summary: "新增 [[2612.40964]]。",
      chronicle_sections: [
        {
          heading: "世界动作模型对比",
          body: "相比旧基线，[[2612.40964]] 显著提升了任务成功率。",
        },
      ],
    },
    new Set(["2612.40964"]),
  );
  assert.ok(sanitized.executiveOverview.includes("[[2612.40964]]"));
  assert.ok(!sanitized.executiveOverview.includes("9999.99999"));
  assert.deepEqual(sanitized.keyThreads[0].citedIds, ["2612.40964"]);
  assert.ok(!sanitized.openQuestions[0].context.includes("0000.00000"));

  const queries = [];
  const fakeClient = {
    async query(sql, params) {
      queries.push({ sql, params });
      return { rows: [] };
    },
    release() {},
  };
  const mockPool = {
    async query(sql) {
      if (sql.includes("FROM track_topic_articles")) {
        return {
          rows: [
            {
              version: 1,
              title: "Old Title",
              executive_overview: "Old overview",
              key_threads: [],
              citation_index: { 2612.40964: 1 },
              total_updates: 1,
            },
          ],
        };
      }
      if (sql.includes("SELECT entry_number, batch_date")) {
        return {
          rows: [{ entry_number: 1, batch_date: "2026-12-27", headline: "H1" }],
        };
      }
      if (sql.includes("SELECT entry_number FROM track_article_entries")) {
        return { rows: [] };
      }
      return { rows: [] };
    },
    async connect() {
      return fakeClient;
    },
  };

  const result = await updateTopicArticleFromBatch({
    pool: mockPool,
    aiClient: createTrackingAiClient({}),
    subscription: {
      id: "22222222-2222-2222-2222-222222222222",
      user_id: "11111111-1111-1111-1111-111111111111",
      name: "具身智能与世界模型",
      intent_description: "世界模型与 VLA",
    },
    batchDate: "2026-12-28",
    newPapers: [
      {
        arxivBaseId: "2612.37438",
        title: "Roll-JEPA",
        abstract: "Compressing the world without losing control",
        hasCode: true,
        tags: ["世界模型"],
      },
    ],
  });
  assert.equal(result.version, 2);
  assert.equal(result.entryNumber, 2);
  assert.equal(result.totalPapers, 2);
  const articleInsert = queries.find((q) =>
    q.sql.includes("INSERT INTO track_topic_articles"),
  );
  assert.ok(articleInsert);
  const savedIdx = JSON.parse(articleInsert.params[8]);
  assert.equal(savedIdx["2612.40964"], 1);
  assert.equal(savedIdx["2612.37438"], 2);
  const versionInserts = queries.filter((q) =>
    q.sql.includes("INSERT INTO track_topic_article_versions"),
  );
  assert.equal(versionInserts.length, 2);
  assert.equal(versionInserts[0].params[3], 1);
  assert.equal(versionInserts[1].params[3], 2);
});

test("loadTopicArticleBundle returns historyVersions and serves immutable historical version snapshot", async () => {
  const mockPool = {
    async query(sql, params) {
      if (sql.includes("FROM track_topic_articles")) {
        return {
          rows: [
            {
              subscription_id: "sub-1",
              version: 2,
              title: "新版标题",
              subtitle: "新版副标题",
              executive_overview: "新版导读",
              key_threads: [],
              open_questions: [],
              citation_index: { 2612.40964: 1 },
              total_papers_integrated: 2,
              total_updates: 2,
              last_batch_date: "2026-12-28",
              created_at: "2026-12-27T00:00:00Z",
              updated_at: "2026-12-28T00:00:00Z",
            },
          ],
        };
      }
      if (sql.includes("ORDER BY version DESC")) {
        return {
          rows: [
            {
              version: 2,
              batch_date: "2026-12-28",
              title: "新版标题",
              subtitle: "新版副标题",
              total_papers_integrated: 2,
              total_updates: 2,
              created_at: "2026-12-28T00:00:00Z",
            },
            {
              version: 1,
              batch_date: "2026-12-27",
              title: "旧版标题",
              subtitle: "旧版副标题",
              total_papers_integrated: 1,
              total_updates: 1,
              created_at: "2026-12-27T00:00:00Z",
            },
          ],
        };
      }
      if (sql.includes("AND version = $3") && params[2] === 1) {
        return {
          rows: [
            {
              subscription_id: "sub-1",
              version: 1,
              last_batch_date: "2026-12-27",
              title: "旧版标题",
              subtitle: "旧版副标题",
              executive_overview: "旧版导读",
              key_threads: [],
              open_questions: [],
              citation_index: { 2612.40964: 1 },
              total_papers_integrated: 1,
              total_updates: 1,
              entry_snapshot: {
                id: "e-v1",
                entryNumber: 1,
                batchDate: "2026-12-27",
                headline: "首期进展",
                deltaSummary: "首期总结",
                sections: [
                  { heading: "小节一", body: "旧版正文", citedIds: [] },
                ],
                paperIds: ["2612.40964"],
                articleVersion: 1,
                synthesisMode: "llm",
                createdAt: "2026-12-27T00:00:00Z",
              },
              updated_at: "2026-12-27T00:00:00Z",
            },
          ],
        };
      }
      if (sql.includes("FROM track_article_entries")) {
        return {
          rows: [
            {
              id: "e-v2",
              entry_number: 2,
              batch_date: "2026-12-28",
              headline: "二期进展",
              delta_summary: "二期总结",
              sections: [],
              paper_ids: ["2612.37438"],
              article_version: 2,
              synthesis_mode: "llm",
              created_at: "2026-12-28T00:00:00Z",
            },
          ],
        };
      }
      return { rows: [] };
    },
  };

  const bundle = await loadTopicArticleBundle({
    pool: mockPool,
    subscriptionId: "sub-1",
    userId: "user-1",
    version: 1,
  });
  assert.equal(bundle.isHistorical, true);
  assert.equal(bundle.latestVersion, 2);
  assert.equal(bundle.viewingVersion, 1);
  assert.equal(bundle.article.title, "旧版标题");
  assert.equal(bundle.historyVersions.length, 2);
  assert.equal(bundle.entries.length, 1);
  assert.equal(bundle.entries[0].headline, "首期进展");
});

test("parseMarkedArticleOutput parses META_JSON, multi-paragraph OVERVIEW_MD, and CHRONICLE_MD with tables", () => {
  const raw = `===META_JSON===
{"article_title":"机器人怎么学会干活？","article_subtitle":"从闭门练功到真机上岗","chronicle_headline":"这一批新研究给机器人建了练功房","chronicle_delta_summary":"用通俗视角看懂 8 篇进展 [[2612.40964]]","key_threads":[{"heading":"虚拟练功房","summary":"先在电脑里练熟 [[2612.40964]]","takeaways":["省钱","更安全"],"cited_ids":["2612.40964"]}],"open_questions":[{"question":"家里这么乱能适应吗？","context":"参见 [[2612.40964]]","cited_ids":["2612.40964"]}]}
===OVERVIEW_MD===
第一段用大白话解释什么是 **世界模型** [[2612.40964]]。

> 一句话：它就是机器人的“脑内彩排室”。
===CHRONICLE_MD===
### 痛点：为什么机器人总笨手笨脚？

因为真机摔一次太贵了 [[2612.40964]]。

### 一张表看懂

| 方案 | 大白话 | 开源 |
| --- | --- | --- |
| MoRA-World | 给机器人建练功房 [[2612.40964]] | 是 |`;

  const parsed = parseMarkedArticleOutput(raw);
  assert.ok(parsed);
  assert.equal(parsed.mode, "llm");
  assert.equal(parsed.article_title, "机器人怎么学会干活？");
  assert.ok(parsed.executive_overview.includes("\n\n"));
  assert.equal(parsed.chronicle_sections.length, 2);
  assert.ok(parsed.chronicle_sections[1].body.includes("| MoRA-World |"));
});

test("POST /subscriptions auto-starts background job, GET /article exposes activeJob, and POST /run deduplicates", async () => {
  const userId = "11111111-1111-1111-1111-111111111111";
  let createdSub = null;
  let executorCalls = 0;
  let resolveJob;
  const jobDonePromise = new Promise((resolve) => {
    resolveJob = resolve;
  });

  const mockPool = {
    async query(sql, params = []) {
      if (
        sql.includes("SELECT count(*)::int AS count FROM track_subscriptions")
      ) {
        return { rows: [{ count: 0 }] };
      }
      if (sql.includes("INSERT INTO track_subscriptions")) {
        createdSub = {
          id: params[0],
          user_id: params[1],
          name: params[2],
          track_status: params[3],
          intent_description: params[4],
          structured_profile: JSON.parse(params[5]),
          negative_filters: params[6],
          tracked_entities: JSON.parse(params[7]),
          seed_paper_ids: params[8],
          arxiv_categories: params[9],
          daily_quota: params[10],
          quality_threshold: params[11],
          strict_mode: params[12],
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        };
        return { rows: [createdSub] };
      }
      if (sql.includes("SELECT id FROM track_subscriptions WHERE id = $1")) {
        return { rows: createdSub ? [{ id: createdSub.id }] : [] };
      }
      if (
        sql.includes(
          "SELECT * FROM track_subscriptions WHERE id = $1 AND user_id = $2",
        )
      ) {
        return { rows: createdSub ? [createdSub] : [] };
      }
      return { rows: [] };
    },
  };

  const routes = paperTrackingRoutes({
    config: { origin: new URL("https://mobilesci.example.com") },
    pool: mockPool,
    json: (res, data, status = 200) => {
      res.status = status;
      res.body = data;
    },
    limit: async () => {},
    aiClientOverride: {
      hasEmbedding: false,
      modelsInfo: { fast: null, reasoning: null, embedding: null },
    },
    jobExecutorOverride: async ({ updateJob }) => {
      executorCalls += 1;
      updateJob({ stage: "writing", stageMessage: "正在撰写文章…" });
      await jobDonePromise;
      return { scannedCount: 50, selectedCount: 5, articleVersion: 1 };
    },
  });

  // 1. Create returns 201 immediately with running job
  const resCreate = createMockRes();
  await routes.handleBrowser(
    createMockReq("POST", "/api/platform/paper-tracking/subscriptions", {
      name: "自动启动测试主题",
      intentDescription: "追踪大模型推理加速、KV 量化与系统优化方法",
      arxivCategories: ["cs.LG", "cs.DC"],
    }),
    resCreate,
    "/api/platform/paper-tracking/subscriptions",
    { user_id: userId },
  );
  assert.equal(resCreate.status, 201);
  assert.ok(resCreate.body.job);
  assert.equal(resCreate.body.job.status, "running");
  assert.equal(executorCalls, 1);

  const subId = resCreate.body.subscription.id;

  // 2. GET /article exposes activeJob while running
  const resArticleRunning = createMockRes();
  await routes.handleBrowser(
    createMockReq(
      "GET",
      `/api/platform/paper-tracking/article?subscriptionId=${subId}`,
    ),
    resArticleRunning,
    "/api/platform/paper-tracking/article",
    { user_id: userId },
  );
  assert.equal(resArticleRunning.status, 200);
  assert.equal(resArticleRunning.body.activeJob?.status, "running");
  assert.equal(resArticleRunning.body.activeJob?.stage, "writing");

  // 3. POST /run deduplicates while running and returns 202 immediately
  const resDupRun = createMockRes();
  await routes.handleBrowser(
    createMockReq(
      "POST",
      `/api/platform/paper-tracking/subscriptions/${subId}/run`,
      { forceSync: true },
    ),
    resDupRun,
    `/api/platform/paper-tracking/subscriptions/${subId}/run`,
    { user_id: userId },
  );
  assert.equal(resDupRun.status, 202);
  assert.equal(resDupRun.body.accepted, true);
  assert.equal(executorCalls, 1);

  // 4. After completion, GET /article clears activeJob
  resolveJob();
  await new Promise((r) => setTimeout(r, 20));
  const resArticleDone = createMockRes();
  await routes.handleBrowser(
    createMockReq(
      "GET",
      `/api/platform/paper-tracking/article?subscriptionId=${subId}`,
    ),
    resArticleDone,
    "/api/platform/paper-tracking/article",
    { user_id: userId },
  );
  assert.equal(resArticleDone.status, 200);
  assert.equal(resArticleDone.body.activeJob, null);
});

function createSseResponse(events) {
  const payload = events
    .map((e) =>
      e === "[DONE]" ? "data: [DONE]\n\n" : `data: ${JSON.stringify(e)}\n\n`,
    )
    .join("");
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(payload));
        controller.close();
      },
    }),
    {
      status: 200,
      headers: { "content-type": "text/event-stream; charset=utf-8" },
    },
  );
}

test("resolveTrackingModelConfig extracts model capability metadata and thinkingMode", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orx-tracking-models-"));
  const modelsPath = join(dir, "models.json");
  try {
    await writeFile(
      modelsPath,
      JSON.stringify({
        models: [
          {
            id: "deepseek-flash",
            providerId: "CmccRouter",
            model: "deepseek/deepseek-flash",
            baseUrl: "http://router.local/v1",
            apiKey: "k-ds",
            maxOutputTokens: 16384,
            outputParameter: "max_tokens",
            opencode: { reasoning: true },
          },
          {
            id: "kimi-k3",
            providerId: "moonshotai-cn",
            model: "kimi-k3",
            baseUrl: "https://api.moonshot.cn/v1",
            apiKey: "k-kimi",
            maxOutputTokens: 4096,
            outputParameter: "max_completion_tokens",
            opencode: { reasoning: true, temperature: false },
          },
        ],
        trackingReasoningModel: "moonshotai-cn/kimi-k3",
      }),
      "utf8",
    );

    const cfgOff = await resolveTrackingModelConfig({
      modelsFile: modelsPath,
      env: {},
    });
    assert.equal(cfgOff.thinkingMode, "off");
    assert.equal(cfgOff.fast.isReasoning, true);
    assert.equal(cfgOff.fast.supportsTemperature, true);
    assert.equal(cfgOff.fast.outputParameter, "max_tokens");
    assert.equal(cfgOff.fast.maxOutputTokens, 16384);
    assert.equal(cfgOff.reasoning.model, "kimi-k3");
    assert.equal(cfgOff.reasoning.supportsTemperature, false);
    assert.equal(cfgOff.reasoning.outputParameter, "max_completion_tokens");
    assert.equal(cfgOff.reasoning.maxOutputTokens, 4096);

    const cfgOn = await resolveTrackingModelConfig({
      modelsFile: modelsPath,
      env: { TRACKING_THINKING_MODE: "ON" },
    });
    assert.equal(cfgOn.thinkingMode, "on");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("createTrackingAiClient enforces capability payload, caches 400 fallback, and handles streaming & reasoning guards", async () => {
  resetTrackingEndpointCapabilityCache();
  try {
    const calls = [];
    const strictEndpoint = {
      baseUrl: "http://strict.local/v1",
      apiKey: "k",
      model: "deepseek/deepseek-flash",
      isReasoning: true,
      supportsTemperature: false,
      outputParameter: "max_completion_tokens",
      maxOutputTokens: 1024,
    };
    const ai = createTrackingAiClient(
      { fast: strictEndpoint, reasoning: strictEndpoint, thinkingMode: "off" },
      {
        fetchImpl: async (_url, init) => {
          const body = JSON.parse(init.body);
          calls.push(body);
          if ("chat_template_kwargs" in body) {
            return new Response(
              JSON.stringify({
                error: { message: "Unknown field chat_template_kwargs" },
              }),
              {
                status: 400,
                headers: { "content-type": "application/json" },
              },
            );
          }
          return createSseResponse([
            {
              choices: [
                {
                  delta: {
                    content:
                      '{"evaluations":[{"paper_id":"2612.1","relevance":9,"novelty":8,"practicality":8,"hard_exclude":false,"brief_reason":"匹配"}]}',
                  },
                  finish_reason: "stop",
                },
              ],
            },
            "[DONE]",
          ]);
        },
      },
    );

    const r1 = await ai.scoreL2Batch(
      { trackerName: "LLM", intentDescription: "推理优化" },
      [{ arxivBaseId: "2612.1", title: "FastKV", abstract: "KV cache" }],
    );
    assert.equal(r1.mode, "llm");
    assert.equal(calls.length, 2);
    assert.equal(calls[0].stream, true);
    assert.equal(calls[0].max_completion_tokens, 1024);
    assert.equal("max_tokens" in calls[0], false);
    assert.equal("temperature" in calls[0], false);
    assert.deepEqual(calls[0].chat_template_kwargs, { thinking: false });
    assert.equal("chat_template_kwargs" in calls[1], false);

    // Cached capability: next call skips chat_template_kwargs immediately
    const r2 = await ai.scoreL2Batch(
      { trackerName: "LLM", intentDescription: "推理优化" },
      [{ arxivBaseId: "2612.1", title: "FastKV", abstract: "KV cache" }],
    );
    assert.equal(r2.mode, "llm");
    assert.equal(calls.length, 3);
    assert.equal("chat_template_kwargs" in calls[2], false);

    // finish_reason=length with empty content returns fallback with diagnostic reason
    const aiExhausted = createTrackingAiClient(
      {
        fast: {
          baseUrl: "http://exhaust.local/v1",
          apiKey: "k",
          model: "deepseek/deepseek-flash",
          isReasoning: true,
        },
      },
      {
        fetchImpl: async () =>
          createSseResponse([
            {
              choices: [
                {
                  delta: { reasoning_content: "thinking deeply..." },
                  finish_reason: "length",
                },
              ],
            },
            "[DONE]",
          ]),
      },
    );
    const exhaustedOut = await aiExhausted.scoreL2Batch(
      { trackerName: "LLM", intentDescription: "推理优化" },
      [{ arxivBaseId: "2612.2", title: "KV", abstract: "KV cache" }],
    );
    assert.equal(exhaustedOut.mode, "heuristic-fallback");
    assert.ok(exhaustedOut.reason.includes("exhausted the output budget"));

    // L4 streaming triggers onProgress and parses marked output
    const progressEvents = [];
    const aiL4 = createTrackingAiClient(
      {
        reasoning: {
          baseUrl: "http://l4.local/v1",
          apiKey: "k",
          model: "deepseek/deepseek-flash",
          isReasoning: true,
        },
        thinkingMode: "off",
      },
      {
        fetchImpl: async (_url, init) => {
          const body = JSON.parse(init.body);
          assert.equal(body.max_tokens, 8192);
          assert.deepEqual(body.chat_template_kwargs, { thinking: false });
          return createSseResponse([
            {
              choices: [
                {
                  delta: {
                    content:
                      '===META_JSON===\n{"article_title":"推理系统演进","article_subtitle":"从显存到调度","chronicle_headline":"本期进展","chronicle_delta_summary":"总结 [[2612.3]]","key_threads":[],"open_questions":[]}\n===OVERVIEW_MD===\n全景导读 [[2612.3]]。\n===CHRONICLE_MD===\n### 破局\n\n详细内容 [[2612.3]]。',
                  },
                  finish_reason: "stop",
                },
              ],
            },
            "[DONE]",
          ]);
        },
      },
    );
    const article = await aiL4.synthesizeTopicArticle({
      subscription: { name: "推理", intent_description: "加速" },
      newPapers: [
        {
          arxivBaseId: "2612.3",
          title: "FastServe",
          abstract: "Serving",
          hasCode: true,
        },
      ],
      batchDate: "2026-12-29",
      onProgress: (p) => progressEvents.push(p),
    });
    assert.equal(article.article_title, "推理系统演进");
    assert.ok(progressEvents.length >= 1);
    assert.ok(progressEvents[0].contentLen > 0);
  } finally {
    resetTrackingEndpointCapabilityCache();
  }
});

test("runTrackingFunnelForSubscription tracks partial L2 fallback and handles same-day retry idempotency", async () => {
  const makePapers = (count) =>
    Array.from({ length: count }, (_, i) => ({
      arxiv_base_id: `2612.${String(10000 + i)}`,
      latest_version: "v1",
      title: `LLM Inference Serving Paper ${i}`,
      abstract: "Prefill-decode disaggregation and KV cache scheduling.",
      authors: ["Alice"],
      authors_text: "Alice",
      affiliations: ["Lab"],
      categories: ["cs.DC"],
      published_date: "2026-12-29",
      pdf_url: `https://arxiv.org/pdf/2612.${10000 + i}.pdf`,
      code_urls: [],
      has_code: true,
      paper_type: "system",
      embedding: null,
      source: "arxiv",
      external_url: null,
      community_upvotes: 0,
    }));

  const runScenario = async ({ hasEntry }) => {
    const clientQueries = [];
    const sub = {
      id: "sub-1",
      user_id: "user-1",
      name: "大模型推理系统加速",
      intent_description: "Prefill-Decode KV Cache 推理加速",
      structured_profile: {
        core_topics: ["KV Cache", "PD分离"],
        method_preferences: [],
        strict_boundaries: [],
      },
      negative_filters: [],
      tracked_entities: { authors: [], orgs: [], repos: [] },
      seed_paper_ids: [],
      arxiv_categories: ["cs.DC"],
      daily_quota: 4,
      quality_threshold: 6.0,
      strict_mode: true,
    };
    const fakeClient = {
      async query(sql, params = []) {
        clientQueries.push({ sql, params });
        return { rows: [] };
      },
      release() {},
    };
    const mockPool = {
      async query(sql) {
        if (sql.includes("FROM track_subscriptions")) return { rows: [sub] };
        if (sql.includes("FROM arxiv_papers")) return { rows: makePapers(12) };
        if (sql.includes("FROM track_article_entries")) {
          return { rows: [{ has_entry: hasEntry }] };
        }
        if (sql.includes("FROM track_daily_deliveries")) {
          return {
            rows: [
              {
                arxiv_base_id: "2612.10000",
                batch_date: "2026-12-29",
                delivery_item_status: "unread",
              },
            ],
          };
        }
        return { rows: [] };
      },
      async connect() {
        return fakeClient;
      },
    };
    let batchIdx = 0;
    const aiClient = {
      hasEmbedding: false,
      async scoreL2Batch(_ctx, batch) {
        const idx = batchIdx++;
        if (idx === 0) {
          return {
            evaluations: batch.map((p) => ({
              paper_id: p.arxivBaseId,
              relevance: 9,
              novelty: 7,
              practicality: 8,
              hard_exclude: false,
              brief_reason: "fallback",
            })),
            mode: "heuristic-fallback",
            reason: "L2 超时降级",
          };
        }
        return {
          evaluations: batch.map((p) => ({
            paper_id: p.arxivBaseId,
            relevance: 9,
            novelty: 8,
            practicality: 9,
            hard_exclude: false,
            brief_reason: "llm",
          })),
          mode: "llm",
        };
      },
      async curateL3Brief({ candidates }) {
        return {
          daily_brief_headline: "精选",
          selected_papers: candidates.slice(0, 2).map((c, i) => ({
            paper_id: c.arxivBaseId,
            rank: i + 1,
            match_type: "core_match",
            l3_quality_score: 8.5,
            personalized_rationale: "高度契合",
            tldr: "摘要",
            tags: ["推理"],
            deep_read_hooks: ["Q1", "Q2"],
          })),
          discarded_notes: [],
          mode: "llm",
        };
      },
      async synthesizeTopicArticle() {
        return {
          article_title: "标题",
          article_subtitle: "副标题",
          executive_overview: "导读",
          key_threads: [],
          open_questions: [],
          chronicle_headline: "更新",
          chronicle_delta_summary: "总结",
          chronicle_sections: [],
          mode: "llm",
        };
      },
    };
    await runTrackingFunnelForSubscription({
      pool: mockPool,
      aiClient,
      subscriptionId: "sub-1",
      batchDate: "2026-12-29",
    });
    return clientQueries;
  };

  const retryQueries = await runScenario({ hasEntry: false });
  assert.ok(
    retryQueries.some((q) =>
      q.sql.includes("DELETE FROM track_daily_deliveries"),
    ),
  );
  const runInsert = retryQueries.find((q) =>
    q.sql.includes("INSERT INTO track_daily_runs"),
  );
  const meta = JSON.parse(runInsert.params[11]);
  assert.equal(meta.l2Mode, "partial-fallback");
  assert.equal(meta.l2Stats.totalBatches, 2);
  assert.equal(meta.l2Stats.llmBatches, 1);
  assert.equal(meta.l2Stats.fallbackBatches, 1);
  assert.deepEqual(meta.l2Stats.degradedReasons, ["L2 超时降级"]);

  const publishedQueries = await runScenario({ hasEntry: true });
  assert.ok(
    !publishedQueries.some((q) =>
      q.sql.includes("DELETE FROM track_daily_deliveries"),
    ),
  );
});

test("loadTopicArticleBundle counts only unintegrated deliveries in pendingDeliveryCount", async () => {
  const mockPool = {
    async query(sql) {
      if (sql.includes("FROM track_topic_articles")) {
        return {
          rows: [
            {
              subscription_id: "sub-1",
              version: 1,
              title: "T",
              subtitle: "S",
              executive_overview: "O",
              key_threads: [],
              open_questions: [],
              citation_index: { 2612.10001: 1 },
              total_papers_integrated: 1,
              total_updates: 1,
              last_batch_date: "2026-12-29",
              created_at: "2026-12-29T00:00:00Z",
              updated_at: "2026-12-29T00:00:00Z",
            },
          ],
        };
      }
      if (sql.includes("FROM track_daily_deliveries")) {
        return {
          rows: [
            {
              id: "d1",
              subscription_id: "sub-1",
              batch_date: "2026-12-29",
              arxiv_base_id: "2612.10001",
              rank_position: 1,
              match_type: "core_match",
              l2_scores: {},
              l3_quality_score: 8,
              personalized_rationale: "R",
              tldr: "TLDR",
              tags: [],
              deep_read_hooks: [],
              delivery_item_status: "unread",
              latest_version: "v1",
              title: "P1",
              abstract: "A1",
              authors: [],
              affiliations: [],
              categories: [],
              published_date: "2026-12-29",
              pdf_url: "https://arxiv.org/pdf/2612.10001.pdf",
              code_urls: [],
              has_code: false,
              paper_type: "system",
              source: "arxiv",
              external_url: null,
              community_upvotes: 0,
              created_at: "2026-12-29T00:00:00Z",
            },
            {
              id: "d2",
              subscription_id: "sub-1",
              batch_date: "2026-12-29",
              arxiv_base_id: "2612.10002",
              rank_position: 2,
              match_type: "core_match",
              l2_scores: {},
              l3_quality_score: 8,
              personalized_rationale: "R",
              tldr: "TLDR",
              tags: [],
              deep_read_hooks: [],
              delivery_item_status: "unread",
              latest_version: "v1",
              title: "P2",
              abstract: "A2",
              authors: [],
              affiliations: [],
              categories: [],
              published_date: "2026-12-29",
              pdf_url: "https://arxiv.org/pdf/2612.10002.pdf",
              code_urls: [],
              has_code: false,
              paper_type: "system",
              source: "arxiv",
              external_url: null,
              community_upvotes: 0,
              created_at: "2026-12-29T00:00:00Z",
            },
          ],
        };
      }
      return { rows: [] };
    },
  };
  const bundle = await loadTopicArticleBundle({
    pool: mockPool,
    subscriptionId: "sub-1",
    userId: "user-1",
  });
  assert.equal(bundle.pendingDeliveryCount, 1);
});

test("GET /api/platform/paper-tracking/meta returns English metadata for x-orx-locale: en", async () => {
  const routes = paperTrackingRoutes({
    config: { origin: new URL("https://mobilesci.example.com") },
    pool: { query: async () => ({ rows: [] }) },
    json: (res, data, status = 200) => {
      res.status = status;
      res.body = data;
    },
    limit: async () => {},
    aiClientOverride: {
      hasEmbedding: false,
      modelsInfo: { fast: null, reasoning: null, embedding: null },
    },
  });
  const req = createMockReq("GET", "/api/platform/paper-tracking/meta");
  req.headers["x-orx-locale"] = "en";
  const res = createMockRes();
  await routes.handleBrowser(req, res, "/api/platform/paper-tracking/meta", {
    user_id: "user-1",
  });
  assert.equal(res.status, 200);
  const data = res.body;
  assert.ok(Array.isArray(data.categories) && data.categories.length > 0);
  assert.ok(Array.isArray(data.quickExcludes) && data.quickExcludes.length > 0);
  assert.ok(Array.isArray(data.templates) && data.templates.length > 0);
  const cjk = /[\u4e00-\u9fff]/;
  for (const cat of data.categories) {
    assert.ok(
      !cjk.test(cat.label),
      `expected English category label, got ${cat.label}`,
    );
  }
  for (const ex of data.quickExcludes) {
    assert.ok(!cjk.test(ex), `expected English quickExclude, got ${ex}`);
  }
  for (const tpl of data.templates) {
    assert.ok(
      !cjk.test(tpl.name),
      `expected English template name, got ${tpl.name}`,
    );
  }
});

test("English paper-tracking LLM prompts, fallbacks, and HTTP errors contain no CJK", async () => {
  const cjk = /[\u4e00-\u9fff]/;
  const captured = [];
  const makeJsonResponse = (obj) =>
    new Response(
      JSON.stringify({
        choices: [{ message: { content: JSON.stringify(obj) } }],
      }),
      {
        status: 200,
        headers: { "content-type": "application/json" },
      },
    );
  const fetchMock = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}"));
    captured.push(body.messages || []);
    const systemMsg = body.messages?.[0]?.content || "";
    if (systemMsg.includes("academic screening reviewer")) {
      return makeJsonResponse({ evaluations: [] });
    }
    if (systemMsg.includes("dedicated research assistant")) {
      return makeJsonResponse({
        daily_brief_headline: "OK",
        selected_papers: [],
        discarded_notes: [],
      });
    }
    return new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: `===META_JSON===
{"article_title":"Test","article_subtitle":"Sub","chronicle_headline":"Head","chronicle_delta_summary":"Delta","key_threads":[],"open_questions":[]}
===OVERVIEW_MD===
Overview text.
===CHRONICLE_MD===
### Section
Body text.`,
            },
          },
        ],
      }),
      {
        status: 200,
        headers: { "content-type": "application/json" },
      },
    );
  };

  const mockEndpoint = {
    baseUrl: "https://llm.example.test/v1",
    apiKey: "test-key",
    model: "test-model",
  };
  const aiWithModel = createTrackingAiClient(
    { fast: mockEndpoint, reasoning: mockEndpoint },
    { fetchImpl: fetchMock },
  );
  const samplePaper = {
    arxivBaseId: "2612.90001",
    source: "arxiv",
    title: "Fast World Model Planning",
    abstract: "We present a fast world model planning approach with code.",
    categories: ["cs.RO"],
    authors: ["Ada Lovelace"],
    affiliations: ["Example Lab"],
    hasCode: true,
    codeUrls: ["https://github.com/example/repo"],
    communityUpvotes: 12,
    paperType: "method",
    l2FinalScore: 8.5,
    relevance: 9,
    novelty: 8,
    practicality: 9,
    briefReason: "Matches tracked topic",
  };

  await runWithRequestLocale("en", async () => {
    await aiWithModel.scoreL2Batch(
      {
        locale: "en",
        trackerName: "World Models",
        intentDescription: "Track world models for robotic planning.",
        coreTopics: ["world models", "planning"],
        methodPreferences: ["open source"],
        strictBoundaries: ["exclude pure surveys"],
        negativeFilters: ["survey"],
        downvoteHint: "",
      },
      [samplePaper],
    );
    await aiWithModel.curateL3Brief({
      locale: "en",
      trackerName: "World Models",
      intentDescription: "Track world models for robotic planning.",
      strictBoundaries: ["exclude pure surveys"],
      negativeFilters: ["survey"],
      trackedEntities: {},
      dailyQuota: 3,
      qualityThreshold: 7.0,
      strictMode: true,
      seedPapers: [],
      recentUpvotedPapers: [],
      recentDownvotedPapers: [
        { title: "Off-topic survey", reason_tag: "too broad" },
      ],
      candidates: [samplePaper],
    });
    await aiWithModel.synthesizeTopicArticle({
      locale: "en",
      subscription: {
        name: "World Models",
        intent_description: "Track world models for robotic planning.",
      },
      existingArticle: null,
      previousEntries: [],
      newPapers: [samplePaper],
      batchDate: "2026-12-30",
    });
  });

  assert.equal(captured.length, 3);
  for (const msgs of captured) {
    assert.ok(!cjk.test(msgs[0].content), "system prompt must not contain CJK");
    assert.ok(!cjk.test(msgs[1].content), "user prompt must not contain CJK");
  }

  // Heuristic fallbacks with no model endpoints configured
  const aiHeuristic = createTrackingAiClient({});
  await runWithRequestLocale("en", async () => {
    const profile = await aiHeuristic.extractStructuredProfile(
      "World models for robotics; exclude pure surveys",
      { locale: "en" },
    );
    const phrase = await aiHeuristic.extractBlockPhrase(
      { title: "A Survey on Robots", paperType: "survey" },
      { locale: "en" },
    );
    const l2 = await aiHeuristic.scoreL2Batch(
      {
        locale: "en",
        trackerName: "World Models",
        intentDescription: "World models for robotics",
        coreTopics: ["world models"],
      },
      [samplePaper],
    );
    const l3 = await aiHeuristic.curateL3Brief({
      locale: "en",
      trackerName: "World Models",
      dailyQuota: 2,
      qualityThreshold: 6.0,
      strictMode: true,
      candidates: [samplePaper],
    });
    const article = await aiHeuristic.synthesizeTopicArticle({
      locale: "en",
      subscription: { name: "World Models" },
      newPapers: [samplePaper],
      batchDate: "2026-12-30",
    });
    for (const value of [profile, phrase, l2, l3, article]) {
      assert.ok(
        !cjk.test(JSON.stringify(value)),
        `unexpected CJK in English heuristic output: ${JSON.stringify(value)}`,
      );
    }
  });

  // HTTP 500 error message under English locale
  const failingAi = createTrackingAiClient(
    { fast: mockEndpoint },
    {
      fetchImpl: async () =>
        new Response("upstream error", {
          status: 500,
          headers: { "content-type": "text/plain" },
        }),
    },
  );
  await runWithRequestLocale("en", async () => {
    const out = await failingAi.scoreL2Batch(
      {
        locale: "en",
        trackerName: "World Models",
        intentDescription: "World models",
      },
      [samplePaper],
    );
    assert.equal(out.mode, "heuristic-fallback");
    assert.ok(out.reason.includes("LLM request failed (HTTP 500)"));
    assert.ok(!cjk.test(out.reason));
  });
});
