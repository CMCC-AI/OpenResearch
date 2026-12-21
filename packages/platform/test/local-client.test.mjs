import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isValidLoopbackRedirect,
  issueLocalClientToken,
  localClientRoutes,
  sanitizeHeartbeatPayload,
} from "../src/local-client.mjs";
import { configuration, createPlatform } from "../src/server.mjs";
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

test("server routes Bearer /api/platform/local-client/devices requests to handleDirect while keeping cookie mode", async () => {
  const uiDir = await mkdtemp(join(tmpdir(), "platform-local-devices-"));
  const bearerToken = "A".repeat(43);
  const deviceId = "22222222-2222-4222-8222-222222222222";
  const nodeId = "33333333-3333-4333-8333-333333333333";
  let deleted = false;

  const pool = {
    async query(sql, params = []) {
      if (
        sql.includes("FROM local_client_tokens t") &&
        sql.includes("WHERE t.token_hash=$1")
      ) {
        assert.equal(params[0], hash(bearerToken));
        return {
          rows: [
            {
              token_id: deviceId,
              user_id: "user-1",
              workspace_id: "ws-1",
              email: "owner@research.local",
              name: "Research Admin",
              is_admin: true,
              node_id: nodeId,
            },
          ],
        };
      }
      if (
        sql.includes("FROM local_client_tokens t") &&
        sql.includes("WHERE t.user_id = $1")
      ) {
        return {
          rows: [
            {
              id: deviceId,
              device_name: "Win11-Workstation",
              os: "windows",
              arch: "x86_64",
              app_version: "0.2.30",
              expires_at: "2027-01-15T00:00:00.000Z",
              last_used_at: new Date().toISOString(),
              created_at: new Date().toISOString(),
              node_id: nodeId,
              last_heartbeat_at: new Date().toISOString(),
            },
          ],
        };
      }
      if (
        sql.includes(
          "DELETE FROM local_client_tokens WHERE id=$1 AND user_id=$2",
        )
      ) {
        deleted = params[0] === deviceId && params[1] === "user-1";
        return { rowCount: deleted ? 1 : 0, rows: [] };
      }
      return { rows: [], rowCount: 0 };
    },
    async end() {},
  };

  const config = configuration({
    DATABASE_URL: "postgres://unused",
    PLATFORM_ORIGIN: "http://localhost:5401",
    OPENRESEARCH_APP_ORIGIN: "http://localhost:5401",
    ORX_UI_DIST: uiDir,
  });
  const app = await createPlatform(config, pool);
  await new Promise((done) => app.server.listen(0, "127.0.0.1", done));
  const { port } = app.server.address();
  config.origin = new URL(`http://localhost:${port}`);
  config.appOrigin = config.origin.origin;

  const request = (method, path, headers = {}) =>
    new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port,
          path,
          method,
          headers: { host: `localhost:${port}`, ...headers },
        },
        (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () =>
            resolve({
              status: res.statusCode,
              headers: res.headers,
              body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
            }),
          );
        },
      );
      req.on("error", reject);
      req.end();
    });

  try {
    const unauth = await request("GET", "/api/platform/local-client/devices");
    assert.equal(unauth.status, 401);
    assert.equal(unauth.body.code, undefined);

    const badBearer = await request("GET", "/api/platform/local-client/devices", {
      authorization: "Bearer invalid-token",
    });
    assert.equal(badBearer.status, 401);
    assert.equal(badBearer.body.code, "invalid_local_token");
    assert.equal(
      badBearer.headers["www-authenticate"],
      'Bearer realm="MobileSci", error="invalid_token"',
    );

    const listRes = await request("GET", "/api/platform/local-client/devices", {
      authorization: `Bearer ${bearerToken}`,
    });
    assert.equal(listRes.status, 200);
    assert.equal(listRes.body.devices.length, 1);
    assert.equal(listRes.body.devices[0].id, deviceId);
    assert.equal(listRes.body.devices[0].current, true);

    const revokeRes = await request(
      "DELETE",
      `/api/platform/local-client/devices/${deviceId}`,
      {
        authorization: `Bearer ${bearerToken}`,
      },
    );
    assert.equal(revokeRes.status, 200);
    assert.equal(revokeRes.body.ok, true);
    assert.equal(revokeRes.body.revokedCurrent, true);
    assert.equal(deleted, true);
  } finally {
    await app.close();
    await rm(uiDir, { recursive: true, force: true });
  }
});
