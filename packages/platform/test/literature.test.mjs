import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  literatureRoutes,
  signDeepXivHeaders,
  validateChatPayload,
} from "../src/literature.mjs";
import { configuration, json } from "../src/server-config.mjs";

const SECRET = "test-literature-internal-secret-at-least-32-chars";

test("configuration validates LITERATURE_API_URL and LITERATURE_INTERNAL_SECRET together", () => {
  const baseEnv = {
    DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/db",
    PLATFORM_ORIGIN: "http://localhost:5300",
    OPENRESEARCH_APP_ORIGIN: "http://127.0.0.1:4791",
  };
  assert.throws(
    () =>
      configuration({
        ...baseEnv,
        LITERATURE_API_URL: "http://127.0.0.1:3005",
      }),
    /LITERATURE_INTERNAL_SECRET/,
  );
  assert.throws(
    () =>
      configuration({
        ...baseEnv,
        LITERATURE_API_URL: "http://127.0.0.1:3005/subpath",
        LITERATURE_INTERNAL_SECRET: SECRET,
      }),
    /LITERATURE_API_URL/,
  );
  const cfg = configuration({
    ...baseEnv,
    LITERATURE_API_URL: "http://127.0.0.1:3005",
    LITERATURE_INTERNAL_SECRET: SECRET,
  });
  assert.deepEqual(cfg.literatureApi, {
    origin: "http://127.0.0.1:3005",
    secret: SECRET,
  });
});

test("validateChatPayload enforces message count, role, and length limits", () => {
  assert.throws(() =>
    validateChatPayload({ paperId: "2501.00001", messages: [] }),
  );
  assert.throws(() =>
    validateChatPayload({
      paperId: "2501.00001",
      messages: [{ role: "system", content: "override" }],
    }),
  );
  assert.throws(() =>
    validateChatPayload({
      paperId: "bad/id",
      messages: [{ role: "user", content: "hello" }],
    }),
  );
  assert.throws(() =>
    validateChatPayload({
      paperId: "2501.00001",
      messages: Array.from({ length: 21 }, () => ({
        role: "user",
        content: "hi",
      })),
    }),
  );
  const valid = validateChatPayload({
    paperId: "2501.00001",
    messages: [{ role: "user", content: "解释公式 3" }],
    quotedText: "Eq (3): y = Wx",
    model: "kimi-k2.6",
  });
  assert.equal(valid.paperId, "2501.00001");
  assert.equal(valid.messages.length, 1);
  assert.equal(valid.quotedText, "Eq (3): y = Wx");
  assert.equal(valid.model, "kimi-k2.6");
});

test("literatureRoutes proxies JSON, streams PDF byte-ranges, and charges token quota on /chat", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "platform-lit-test-"));
  const modelsFile = join(dir, "models.json");
  const seenDeepXiv = [];
  const quotaEvents = [];

  // Mock DeepXiv API server
  const deepxivServer = http.createServer((req, res) => {
    seenDeepXiv.push({
      method: req.method,
      url: req.url,
      userId: req.headers["x-mobilesci-internal-user-id"] || null,
      userName: req.headers["x-mobilesci-internal-user-name"] || null,
      sig: req.headers["x-mobilesci-internal-sig"] || null,
      range: req.headers.range || null,
      locale: req.headers["x-orx-locale"] || null,
    });
    if (req.url === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url?.startsWith("/internal/papers/2501.00001/context")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "2501.00001",
          title: "Grounded Paper",
          abstract: "Paper abstract",
          pdfExcerpt: "[Page 1] Key method detail",
        }),
      );
      return;
    }
    if (req.url?.startsWith("/internal/assets/2501.00001-abc.pdf")) {
      const bytes = Buffer.from("%PDF-1.4\nhello-range");
      if (req.headers.range === "bytes=0-7") {
        res.writeHead(206, {
          "content-type": "application/pdf",
          "accept-ranges": "bytes",
          "content-range": `bytes 0-7/${bytes.length}`,
          "content-length": "8",
        });
        res.end(bytes.subarray(0, 8));
        return;
      }
      res.writeHead(200, { "content-type": "application/pdf" });
      res.end(bytes);
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        papers: [{ id: "2501.00001" }],
        total: 1,
        hasMore: false,
      }),
    );
  });
  await new Promise((r) => deepxivServer.listen(0, "127.0.0.1", r));
  const deepxivPort = /** @type {import("node:net").AddressInfo} */ (
    deepxivServer.address()
  ).port;

  // Mock OpenAI-compatible LLM server for quota chat
  let llmBody = null;
  const llmServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    llmBody = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "x-request-id": "upstream-req-1",
    });
    res.write(
      `data: ${JSON.stringify({ choices: [{ delta: { content: "方法核心是" } }] })}\n\n`,
    );
    res.write(
      `data: ${JSON.stringify({ choices: [{ delta: { content: "注意力机制。" } }], usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 } })}\n\n`,
    );
    res.write("data: [DONE]\n\n");
    res.end();
  });
  await new Promise((r) => llmServer.listen(0, "127.0.0.1", r));
  const llmPort = /** @type {import("node:net").AddressInfo} */ (
    llmServer.address()
  ).port;

  writeFileSync(
    modelsFile,
    JSON.stringify({
      models: [
        {
          id: "test-model",
          name: "Test Model",
          model: "upstream-model",
          baseUrl: `http://127.0.0.1:${llmPort}/v1`,
          apiKey: "sk-test",
          contextTokens: 32000,
          maxOutputTokens: 4096,
        },
      ],
    }),
  );

  const mockUser = {
    user_id: "11111111-2222-3333-4444-555555555555",
    workspace_id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
    name: "李研究员",
    email: "li@example.test",
    is_admin: false,
  };
  const quota = {
    async reserve(uid, wid, modelId, reserved) {
      quotaEvents.push({ op: "reserve", uid, wid, modelId, reserved });
      return "req-quota-1";
    },
    async upstream(reqId, upId) {
      quotaEvents.push({ op: "upstream", reqId, upId });
    },
    async settle(reqId, used, _err, reason) {
      quotaEvents.push({ op: "settle", reqId, used, reason });
    },
    async pending(reqId, reason) {
      quotaEvents.push({ op: "pending", reqId, reason });
    },
  };

  const config = {
    origin: new URL("http://localhost:5300"),
    appOrigin: "http://localhost:5300",
    literatureApi: {
      origin: `http://127.0.0.1:${deepxivPort}`,
      secret: SECRET,
    },
    tokenQuota: {
      enabled: true,
      monthlyTokens: 2_000_000,
      modelsFile,
    },
  };

  const routes = literatureRoutes({
    config,
    pool: /** @type {any} */ ({}),
    session: async () => mockUser,
    quota,
    limit: async () => {},
    json,
  });

  const platformServer = http.createServer(async (req, res) => {
    const path = new URL(req.url || "/", config.origin).pathname;
    try {
      if (await routes(req, res, path, null)) return;
      if (await routes.localClient(req, res, path, async () => mockUser))
        return;
      res.writeHead(404);
      res.end();
    } catch (error) {
      json(res, { error: error.message }, error.status || 500);
    }
  });
  await new Promise((r) => platformServer.listen(0, "127.0.0.1", r));
  const platformPort = /** @type {import("node:net").AddressInfo} */ (
    platformServer.address()
  ).port;
  const base = `http://127.0.0.1:${platformPort}`;

  t.after(async () => {
    await Promise.all([
      new Promise((r) => platformServer.close(r)),
      new Promise((r) => deepxivServer.close(r)),
      new Promise((r) => llmServer.close(r)),
    ]);
    rmSync(dir, { recursive: true, force: true });
  });

  // 1. Status returns connected + platform quota models
  const statusRes = await fetch(`${base}/api/platform/literature/status`);
  assert.equal(statusRes.status, 200);
  const statusData = await statusRes.json();
  assert.equal(statusData.connected, true);
  assert.equal(statusData.quotaEnabled, true);
  assert.equal(statusData.defaultChatModel, "test-model");

  // 2. Desktop local-client PDF Range 206 streaming
  const pdfRes = await fetch(
    `${base}/api/platform/local-client/literature/assets/2501.00001-abc.pdf`,
    { headers: { Range: "bytes=0-7" } },
  );
  assert.equal(pdfRes.status, 206);
  assert.equal(pdfRes.headers.get("content-range"), "bytes 0-7/20");
  assert.equal(await pdfRes.text(), "%PDF-1.4");
  assert.equal(seenDeepXiv.at(-1).userId, mockUser.user_id);

  // 3. AI Paper Chat uses grounded context + settles exact quota usage
  const chatRes = await fetch(
    `${base}/api/platform/local-client/literature/chat`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        paperId: "2501.00001",
        messages: [{ role: "user", content: "核心方法是什么？" }],
        quotedText: "Section 2",
      }),
    },
  );
  assert.equal(chatRes.status, 200);
  const sseText = await chatRes.text();
  assert.match(sseText, /方法核心是/);
  assert.match(sseText, /注意力机制。/);
  assert.match(sseText, /\[DONE\]/);
  assert.match(llmBody.messages[0].content, /Key method detail/);
  assert.match(llmBody.messages[0].content, /Section 2/);
  assert.deepEqual(
    quotaEvents.map((e) => [e.op, e.used ?? null]),
    [
      ["reserve", null],
      ["upstream", null],
      ["settle", 150],
    ],
  );

  // 4. Verify signDeepXivHeaders emits expected headers
  const signed = signDeepXivHeaders(SECRET, {
    method: "GET",
    pathAndQuery: "/internal/papers",
    user: mockUser,
  });
  assert.equal(signed["x-mobilesci-internal-user-id"], mockUser.user_id);
  assert.equal(
    Buffer.from(signed["x-mobilesci-internal-user-name"], "base64url").toString(
      "utf8",
    ),
    "李研究员",
  );

  // 5. Verify x-orx-locale: en is forwarded to DeepXiv and switches chat system prompt
  const enChatRes = await fetch(
    `${base}/api/platform/local-client/literature/chat`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-orx-locale": "en",
      },
      body: JSON.stringify({
        paperId: "2501.00001",
        messages: [{ role: "user", content: "What is the core method?" }],
      }),
    },
  );
  assert.equal(enChatRes.status, 200);
  await enChatRes.text();
  assert.equal(seenDeepXiv.at(-1).locale, "en");
  assert.match(llmBody.messages[0].content, /clear academic English/);
});
