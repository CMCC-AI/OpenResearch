import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { EventEmitter } from "node:events";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import {
  modelGateway,
  classifyUpstreamRejection,
} from "../src/model-gateway.mjs";
import { configuration, createPlatform } from "../src/server.mjs";

test("gateway failures do not cause repeated uncertain reservations", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "gateway-failures-"));
  const file = join(dir, "models.json");
  await writeFile(
    file,
    JSON.stringify({
      models: [
        {
          id: "test",
          model: "test",
          apiKey: "never-leak",
          baseUrl: "https://upstream.invalid/v1",
          contextTokens: 100,
          maxOutputTokens: 10,
        },
      ],
    }),
  );
  try {
    for (const [code, released, errors] of [
      ["UND_ERR_CONNECT_TIMEOUT", true],
      ["ENOTFOUND", true],
      ["ECONNREFUSED", true],
      ["ECONNRESET", false],
      ["UND_ERR_HEADERS_TIMEOUT", false],
      ["UND_ERR_BODY_TIMEOUT", false],
      ["UNKNOWN", false],
      [
        "AGGREGATE_SAFE",
        true,
        [{ code: "ECONNREFUSED" }, { code: "ENETUNREACH" }],
      ],
      [
        "AGGREGATE_MIXED",
        false,
        [{ code: "ECONNREFUSED" }, { code: "ECONNRESET" }],
      ],
      ["AGGREGATE_EMPTY", false, []],
    ]) {
      await t.test(code, async () => {
        const settlements = [],
          pending = [];
        const handle = modelGateway({
          pool: {
            query: async () => ({
              rows: [{ user_id: "user", workspace_id: "workspace" }],
            }),
          },
          quota: {
            reserve: async () => "request-id",
            settle: async (...args) => settlements.push(args),
            pending: async (...args) => pending.push(args),
          },
          settings: { enabled: true, modelsFile: file },
          limit: async () => {},
          fetcher: async () => {
            throw new TypeError("fetch failed", {
              cause: Object.assign(new Error("private upstream details"), {
                code,
                errors,
              }),
            });
          },
        });
        const req = Readable.from([
          Buffer.from(
            JSON.stringify({
              model: "test",
              messages: [{ role: "user", content: "hi" }],
            }),
          ),
        ]);
        req.method = "POST";
        req.headers = {
          authorization: "Bearer " + "x".repeat(43),
          "content-type": "application/json",
        };
        const res = new EventEmitter();
        res.setHeader = () => {};
        res.headersSent = false;
        await assert.rejects(
          handle(req, res, "/api/platform/model-gateway/v1/chat/completions"),
          (error) => {
            assert.equal(
              error.status,
              424,
              "SDK must not automatically retry this failure",
            );
            assert.match(error.message, /request-id/);
            assert.ok(!error.message.includes("private upstream"));
            return true;
          },
        );
        assert.deepEqual(
          settlements,
          released
            ? [["request-id", 0, null, "connection_not_established"]]
            : [],
        );
        assert.deepEqual(
          pending,
          released ? [] : [["request-id", "usage_unconfirmed"]],
        );
      });
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("classifyUpstreamRejection distinguishes context overflow from other rejections", () => {
  for (const [status, body, expectedStatus, expectedCode] of [
    [
      400,
      '{"error":{"code":"context_length_exceeded","message":"secret-token"}}',
      400,
      "context_length_exceeded",
    ],
    [
      400,
      "This model's maximum context length is 128000 tokens.",
      400,
      "context_length_exceeded",
    ],
    [
      400,
      "Range of input length should be [1, 131072]",
      400,
      "context_length_exceeded",
    ],
    [
      400,
      "请求失败：输入内容过长，请精简后重试",
      400,
      "context_length_exceeded",
    ],
    [400, "上下文长度超出模型限制", 400, "context_length_exceeded"],
    [422, "提示词过长，无法处理", 400, "context_length_exceeded"],
    [413, "Payload Too Large", 413, "payload_too_large"],
    [413, "", 413, "payload_too_large"],
    [413, "prompt is too long", 400, "context_length_exceeded"],
    [
      400,
      "context_length_exceeded (trace: a9tpm2x)",
      400,
      "context_length_exceeded",
    ],
  ]) {
    const result = classifyUpstreamRejection(status, body);
    assert.ok(result, `expected match for ${status} ${body}`);
    assert.equal(result.status, expectedStatus);
    assert.equal(result.code, expectedCode);
    assert.equal(result.type, "invalid_request_error");
    assert.ok(!result.message.includes("secret-token"));
  }
  for (const [status, body] of [
    [400, "rate limit exceeded: too many tokens per minute"],
    [400, "TPM limit exceeded"],
    [400, "max_tokens must be less than 8192"],
    [400, "insufficient_quota for organization"],
    [400, "invalid tool_choice parameter"],
    [429, "context_length_exceeded"],
    [500, "context_length_exceeded"],
  ]) {
    assert.equal(
      classifyUpstreamRejection(status, body),
      null,
      `expected null for ${status} ${body}`,
    );
  }
});

test("gateway maps overflow rejections without leaking raw body and settles quota to zero", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "gateway-overflow-"));
  const file = join(dir, "models.json");
  await writeFile(
    file,
    JSON.stringify({
      models: [
        {
          id: "test",
          model: "test",
          apiKey: "never-leak",
          baseUrl: "https://upstream.invalid/v1",
          contextTokens: 100,
          maxOutputTokens: 10,
        },
      ],
    }),
  );
  const makeRequest = (messages) => {
    const req = Readable.from([
      Buffer.from(JSON.stringify({ model: "test", messages })),
    ]);
    req.method = "POST";
    req.headers = {
      authorization: "Bearer " + "x".repeat(43),
      "content-type": "application/json",
    };
    const res = new EventEmitter();
    res.setHeader = () => {};
    res.headersSent = false;
    return { req, res };
  };
  try {
    await t.test("upstream 400 context_length_exceeded", async () => {
      const settlements = [];
      const handle = modelGateway({
        pool: {
          query: async () => ({
            rows: [{ user_id: "user", workspace_id: "workspace" }],
          }),
        },
        quota: {
          reserve: async () => "req-overflow",
          upstream: async () => {},
          settle: async (...args) => settlements.push(args),
          pending: async () => {
            throw new Error("should not remain pending");
          },
        },
        settings: { enabled: true, modelsFile: file },
        limit: async () => {},
        fetcher: async () =>
          new Response(
            JSON.stringify({
              error: {
                code: "context_length_exceeded",
                message: "private-upstream-secret",
              },
            }),
            { status: 400, headers: { "content-type": "application/json" } },
          ),
      });
      const { req, res } = makeRequest([{ role: "user", content: "hi" }]);
      await assert.rejects(
        handle(req, res, "/api/platform/model-gateway/v1/chat/completions"),
        (error) => {
          assert.equal(error.status, 400);
          assert.equal(error.code, "context_length_exceeded");
          assert.equal(error.errorType, "invalid_request_error");
          assert.ok(!error.message.includes("private-upstream-secret"));
          return true;
        },
      );
      assert.deepEqual(settlements, [
        ["req-overflow", 0, null, "provider_rejected"],
      ]);
    });

    await t.test("upstream 413 payload_too_large", async () => {
      const settlements = [];
      const handle = modelGateway({
        pool: {
          query: async () => ({
            rows: [{ user_id: "user", workspace_id: "workspace" }],
          }),
        },
        quota: {
          reserve: async () => "req-413",
          upstream: async () => {},
          settle: async (...args) => settlements.push(args),
          pending: async () => {
            throw new Error("should not remain pending");
          },
        },
        settings: { enabled: true, modelsFile: file },
        limit: async () => {},
        fetcher: async () =>
          new Response("secret-body-413", {
            status: 413,
            headers: { "content-type": "text/plain" },
          }),
      });
      const { req, res } = makeRequest([{ role: "user", content: "hi" }]);
      await assert.rejects(
        handle(req, res, "/api/platform/model-gateway/v1/chat/completions"),
        (error) => {
          assert.equal(error.status, 413);
          assert.equal(error.code, "payload_too_large");
          assert.equal(error.errorType, "invalid_request_error");
          assert.ok(!error.message.includes("secret-body-413"));
          return true;
        },
      );
      assert.deepEqual(settlements, [
        ["req-413", 0, null, "provider_rejected"],
      ]);
    });

    await t.test(
      "messages.length > 1000 maps to context_length_exceeded",
      async () => {
        const handle = modelGateway({
          pool: {
            query: async () => ({
              rows: [{ user_id: "user", workspace_id: "workspace" }],
            }),
          },
          quota: {
            reserve: async () => {
              throw new Error("should not reserve");
            },
            settle: async () => {},
            pending: async () => {},
          },
          settings: { enabled: true, modelsFile: file },
          limit: async () => {},
          fetcher: async () => {
            throw new Error("should not fetch");
          },
        });
        const messages = Array.from({ length: 1001 }, () => ({
          role: "user",
          content: "x",
        }));
        const { req, res } = makeRequest(messages);
        await assert.rejects(
          handle(req, res, "/api/platform/model-gateway/v1/chat/completions"),
          (error) => {
            assert.equal(error.status, 400);
            assert.equal(error.code, "context_length_exceeded");
            assert.equal(error.errorType, "invalid_request_error");
            return true;
          },
        );
      },
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("server.mjs serializes gateway overflow and 413 errors with OpenAI-compatible fields", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gateway-server-err-"));
  const file = join(dir, "models.json");
  await writeFile(
    file,
    JSON.stringify({
      models: [
        {
          id: "test",
          model: "test",
          apiKey: "never-leak",
          baseUrl: "https://upstream.invalid/v1",
          contextTokens: 100,
          maxOutputTokens: 10,
        },
      ],
    }),
  );
  const pool = {
    async end() {},
    async query(sql) {
      if (sql.includes("FROM runners")) {
        return {
          rows: [
            {
              user_id: "user",
              workspace_id: "workspace",
              local_token_id: null,
            },
          ],
        };
      }
      if (sql.includes("auth_limits")) {
        return { rows: [{ attempts: 1 }] };
      }
      return { rows: [] };
    },
  };
  const config = configuration({
    DATABASE_URL: "postgres://unused",
    PLATFORM_ORIGIN: "http://localhost:5300",
    PRIVATE_USER_SPACES: "true",
    MANAGED_EXECUTORS: "true",
    TOKEN_QUOTAS_ENABLED: "true",
    TOKEN_QUOTA_MODELS_FILE: file,
  });
  const app = await createPlatform(config, pool);
  try {
    app.server.listen(0, "127.0.0.1");
    await once(app.server, "listening");
    const base = `http://127.0.0.1:${app.server.address().port}`;
    const auth = {
      authorization: "Bearer " + "x".repeat(43),
      "content-type": "application/json",
    };

    const tooManyMsgs = await fetch(
      `${base}/api/platform/model-gateway/v1/chat/completions`,
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          model: "test",
          messages: Array.from({ length: 1001 }, () => ({
            role: "user",
            content: "x",
          })),
        }),
      },
    );
    assert.equal(tooManyMsgs.status, 400);
    const overflowBody = await tooManyMsgs.json();
    assert.equal(overflowBody.error.type, "invalid_request_error");
    assert.equal(overflowBody.error.code, "context_length_exceeded");

    const oversized = await fetch(
      `${base}/api/platform/model-gateway/v1/chat/completions`,
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          model: "test",
          messages: [
            { role: "user", content: "a".repeat(8 * 1024 * 1024 + 1) },
          ],
        }),
      },
    );
    assert.equal(oversized.status, 413);
    const payloadBody = await oversized.json();
    assert.equal(payloadBody.error.type, "invalid_request_error");
    assert.equal(payloadBody.error.code, "payload_too_large");
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});
