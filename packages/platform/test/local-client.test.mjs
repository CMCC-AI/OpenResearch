import test from "node:test";
import assert from "node:assert/strict";
import {
  isValidLoopbackRedirect,
  issueLocalClientToken,
  localClientRoutes,
  sanitizeHeartbeatPayload,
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
  assert.match(issued.refreshToken, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(issued.workspaceId, "ws-1");
  const insertCall = queries.find((q) =>
    q.sql.includes("INSERT INTO local_client_tokens"),
  );
  assert.ok(insertCall);
  assert.equal(insertCall.params[1], "user-1");
  assert.equal(insertCall.params[2], "ws-1");
  assert.equal(insertCall.params[3], hash(issued.token));
  assert.equal(insertCall.params[4], hash(issued.refreshToken));
  assert.equal(insertCall.params[5], "Lab Mac");
});

test("sanitizeHeartbeatPayload strips raw local paths and enforces schema bounds", () => {
  const sanitized = sanitizeHeartbeatPayload({
    nodeId: "11111111-1111-4111-8111-111111111111",
    deviceName: "MassSpec-Win11",
    os: "windows",
    arch: "x86_64",
    appVersion: "0.2.30",
    capabilities: {
      cpuCores: 16,
      totalMemoryBytes: 64 * 1024 * 1024 * 1024,
      availableMemoryBytes: 32 * 1024 * 1024 * 1024,
      datasetCount: 2,
      software: [
        {
          id: "msconvert",
          name: "ProteoWizard msconvert",
          ready: true,
          source: "registry",
          path: "C:\\Secret\\msconvert.exe",
        },
      ],
    },
    projectsSummary: [
      {
        id: "p1",
        name: "Cohort A",
        repoPath: "D:\\Confidential\\CohortA",
        updatedAt: 12345,
      },
    ],
    activeJobs: [
      {
        id: "job1",
        projectId: "p1",
        toolName: "run_msdial_annotation",
        status: "running",
        phase: "peak_picking",
        currentItem: "S01_POS.mzML",
        updatedAt: 12346,
      },
    ],
  });

  assert.equal(sanitized.deviceName, "MassSpec-Win11");
  assert.equal(sanitized.capabilities.software[0].path, undefined);
  assert.equal(sanitized.projectsSummary[0].repoPath, undefined);
  assert.equal(sanitized.activeJobs[0].phase, "peak_picking");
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
