import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import { zhMessages } from "./paraglideMock.mjs";

function loadTrackingApi() {
  const source = readFileSync(
    new URL("../src/product/tracking/trackingApi.ts", import.meta.url),
    "utf8",
  );
  const code = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
  const exports = {};
  const mocks = {
    "../../appBasePath": { appHref: (p) => p },
    "../CloudWorkspace": { isCloudWorkspace: () => false },
    "../../paraglide/messages.js": { m: zhMessages },
  };
  new Function("require", "exports", code)((id) => {
    if (id in mocks) return mocks[id];
    throw new Error(`Unexpected dependency: ${id}`);
  }, exports);
  return exports;
}

test("trackingBaseUrl switches between gateway proxy and platform cookie endpoints", () => {
  const { trackingBaseUrl, trackingEndpointUrl } = loadTrackingApi();
  assert.equal(
    trackingBaseUrl("https://mobilesci.example.com", "gateway"),
    "/api/platform-gateway/paper-tracking",
  );
  assert.equal(
    trackingBaseUrl("https://mobilesci.example.com/", "cookie"),
    "https://mobilesci.example.com/api/platform/paper-tracking",
  );
  assert.equal(
    trackingEndpointUrl(
      "https://mobilesci.example.com/api/platform/paper-tracking/",
      "/subscriptions/abc/run",
    ),
    "https://mobilesci.example.com/api/platform/paper-tracking/subscriptions/abc/run",
  );
});

test("buildDeepReadHookPrompt includes paper metadata, rationale, and selected hook question", () => {
  const { buildDeepReadHookPrompt } = loadTrackingApi();
  const prompt = buildDeepReadHookPrompt(
    {
      id: "d1",
      subscriptionId: "s1",
      batchDate: "2026-12-26",
      arxivBaseId: "2612.04512",
      rankPosition: 1,
      matchType: "core_match",
      l2Scores: { relevance: 9, novelty: 8, practicality: 9, final: 8.7 },
      l3QualityScore: 9.1,
      personalizedRationale: "命中 PD 分离异步 KV 传输瓶颈",
      tldr: "提出 Layer-wise 异步调度",
      tags: ["PD分离"],
      deepReadHooks: ["带宽低于 200Gbps 时是否退化？"],
      status: "unread",
      feedback: null,
      paper: {
        arxivBaseId: "2612.04512",
        latestVersion: "v1",
        title: "Layer-wise Async KV Transfer",
        abstract: "Abstract text",
        authors: ["Alice Zhang"],
        affiliations: ["Tsinghua"],
        categories: ["cs.DC"],
        publishedDate: "2026-12-25",
        pdfUrl: "https://arxiv.org/pdf/2612.04512.pdf",
        codeUrls: ["https://github.com/example/async-kv"],
        hasCode: true,
        paperType: "system",
      },
      createdAt: "2026-12-26T00:00:00Z",
    },
    "带宽低于 200Gbps 时是否退化？",
  );
  assert.ok(prompt.includes("Layer-wise Async KV Transfer"));
  assert.ok(prompt.includes("2612.04512"));
  assert.ok(prompt.includes("https://arxiv.org/pdf/2612.04512.pdf"));
  assert.ok(prompt.includes("带宽低于 200Gbps 时是否退化？"));
});

test("exportArticleToMarkdown and buildArticleDiscussionPrompt render stable bracketed citations", () => {
  const { exportArticleToMarkdown, buildArticleDiscussionPrompt } =
    loadTrackingApi();
  const sub = { name: "具身智能与世界模型", intentDescription: "VLA 与世界模型" };
  const data = {
    article: {
      subscriptionId: "s1",
      version: 2,
      title: "具身世界模型走向闭环控制",
      subtitle: "从视频预测到动作可控",
      executiveOverview: "核心突破见 [[2612.40964]]。",
      keyThreads: [
        {
          heading: "可控仿真",
          summary: "参考 [[2612.40964]]",
          takeaways: ["已开源"],
          citedIds: ["2612.40964"],
        },
      ],
      openQuestions: [
        {
          question: "真机泛化边界在哪？",
          context: "见 [[2612.40964]]",
          citedIds: ["2612.40964"],
        },
      ],
      citationIndex: { "2612.40964": 1 },
      totalPapersIntegrated: 1,
      totalUpdates: 1,
      lastBatchDate: "2026-12-28",
      updatedAt: "2026-12-28T00:00:00Z",
    },
    entries: [
      {
        id: "e1",
        entryNumber: 1,
        batchDate: "2026-12-28",
        headline: "世界模型可练习性突破",
        deltaSummary: "纳入 [[2612.40964]]",
        sections: [{ heading: "主线", body: "详见 [[2612.40964]]", citedIds: ["2612.40964"] }],
        paperIds: ["2612.40964"],
        articleVersion: 2,
        synthesisMode: "llm",
        createdAt: "2026-12-28T00:00:00Z",
      },
    ],
    latestRun: null,
    citationsById: {
      "2612.40964": {
        id: "d1",
        subscriptionId: "s1",
        batchDate: "2026-12-28",
        arxivBaseId: "2612.40964",
        rankPosition: 1,
        matchType: "core_match",
        l2Scores: {},
        l3QualityScore: 8.6,
        personalizedRationale: "精准命中",
        tldr: "World robots can practice in",
        tags: [],
        deepReadHooks: [],
        status: "unread",
        feedback: null,
        paper: {
          arxivBaseId: "2612.40964",
          latestVersion: "v1",
          title: "MoRA-World: A World Robots Can Practice In",
          abstract: "",
          authors: [],
          affiliations: [],
          categories: [],
          publishedDate: "2026-12-28",
          pdfUrl: "https://arxiv.org/pdf/2612.40964.pdf",
          codeUrls: [],
          hasCode: true,
          paperType: "system",
        },
        createdAt: "2026-12-28T00:00:00Z",
      },
    },
    pendingDeliveryCount: 1,
  };
  const md = exportArticleToMarkdown(sub, data);
  assert.ok(md.includes("# 具身世界模型走向闭环控制"));
  assert.ok(md.includes("核心突破见 [1]。"));
  assert.ok(md.includes("[1] MoRA-World: A World Robots Can Practice In (2612.40964)"));

  const disc = buildArticleDiscussionPrompt(sub, data.article, "真机泛化边界在哪？");
  assert.ok(disc.includes("真机泛化边界在哪？"));
  assert.ok(disc.includes("v2"));
});

test("fetchTrackingArticle appends version query parameter when requested", async () => {
  const requestedUrls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    requestedUrls.push(String(url));
    return {
      ok: true,
      async json() {
        return { article: null, entries: [], latestRun: null, citationsById: {}, pendingDeliveryCount: 0 };
      },
    };
  };
  try {
    const { fetchTrackingArticle } = loadTrackingApi();
    await fetchTrackingArticle("/api/platform-gateway/paper-tracking", "sub-123");
    await fetchTrackingArticle("/api/platform-gateway/paper-tracking", "sub-123", { version: 2 });
    assert.equal(
      requestedUrls[0],
      "/api/platform-gateway/paper-tracking/article?subscriptionId=sub-123",
    );
    assert.equal(
      requestedUrls[1],
      "/api/platform-gateway/paper-tracking/article?subscriptionId=sub-123&version=2",
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});
