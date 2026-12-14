import test from "node:test";
import assert from "node:assert/strict";
import {
  isValidLoopbackRedirect,
  issueLocalClientToken,
  localClientRoutes,
} from "../src/local-client.mjs";
import { pkce, hash } from "../src/security.mjs";

test("isValidLoopbackRedirect accepts only local callback URLs with valid ports", () => {
  assert.equal(
    isValidLoopbackRedirect(
      "http://127.0.0.1:4791/api/platform-gateway/callback",
    ),
    true,
  );
  assert.equal(
    isValidLoopbackRedirect(
      "http://localhost:5201/api/platform-gateway/callback",
    ),
    true,
  );
  assert.equal(
    isValidLoopbackRedirect(
      "https://127.0.0.1:4791/api/platform-gateway/callback",
    ),
    false,
  );
  assert.equal(
    isValidLoopbackRedirect(
      "http://192.168.1.2:4791/api/platform-gateway/callback",
    ),
    false,
  );
  assert.equal(
    isValidLoopbackRedirect(
      "http://127.0.0.1:80/api/platform-gateway/callback",
    ),
    false,
  );
  assert.equal(
    isValidLoopbackRedirect("http://127.0.0.1:4791/other/path"),
    false,
  );
  assert.equal(
    isValidLoopbackRedirect(
      "http://127.0.0.1:4791/api/platform-gateway/callback?x=1",
    ),
    false,
  );
});

test("issueLocalClientToken stores hashed token bounded to user workspace", async () => {
  const queries = [];
  const fakeDb = {
    async query(sql, params = []) {
      queries.push({ sql, params });
      if (sql.includes("SELECT workspace_id FROM personal_spaces")) {
        return { rows: [{ workspace_id: "ws-1" }] };
      }
      if (sql.includes("UPDATE workspace_runtimes")) {
        return { rows: [] };
      }
      return { rows: [] };
    },
  };

  const issued = await issueLocalClientToken(fakeDb, {
    userId: "user-1",
    deviceName: "Lab Mac",
  });

  assert.match(issued.token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(issued.workspaceId, "ws-1");
  const insertCall = queries.find((q) =>
    q.sql.includes("INSERT INTO local_client_tokens"),
  );
  assert.ok(insertCall);
  assert.equal(insertCall.params[1], "user-1");
  assert.equal(insertCall.params[2], "ws-1");
  assert.equal(insertCall.params[3], hash(issued.token));
  assert.equal(insertCall.params[4], "Lab Mac");
});

test("localClientRoutes exchange rejects requests carrying browser Origin header", async () => {
  const verifier = "B".repeat(43);
  const challenge = pkce(verifier);
  assert.match(challenge, /^[A-Za-z0-9_-]{43}$/);

  const routes = localClientRoutes({
    config: {
      origin: new URL("https://research.example.org"),
      tokenQuota: { enabled: true },
      deepLiterature: null,
    },
    pool: {
      async query() {
        return { rows: [] };
      },
    },
    quota: {
      async balance() {
        return {};
      },
    },
    limit: async () => {},
    input: async () => ({}),
    json: () => {},
    audit: async () => {},
    session: async () => {
      throw new Error("should not check session");
    },
    staticFile: async () => {},
    publicDir: "/tmp",
  });

  await assert.rejects(
    () =>
      routes.handleDirect(
        {
          method: "POST",
          headers: { origin: "https://evil.example" },
        },
        {},
        "/api/platform/local-client/exchange",
      ),
    (err) => err?.status === 403,
  );
});
