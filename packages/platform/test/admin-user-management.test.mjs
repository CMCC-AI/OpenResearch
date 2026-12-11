import test from "node:test";
import assert from "node:assert/strict";
import { accountRoutes } from "../src/accounts.mjs";

function makeMockRoutes({
  tokenQuota = { enabled: true, monthlyTokens: 2000000 },
  users = [],
} = {}) {
  const store = users.map((u) => ({ ...u }));
  const audits = [];
  const client = {
    async query(sql, params = []) {
      const normalized = sql.replace(/\s+/g, " ").trim();
      if (normalized.startsWith("SET TRANSACTION")) return { rows: [] };
      if (
        normalized.startsWith("SELECT count(*)::int AS total, count(*) FILTER")
      ) {
        return {
          rows: [
            {
              total: store.filter((u) => !u.deleted_at).length,
              enabled: store.filter((u) => !u.deleted_at && !u.disabled).length,
              disabled: store.filter((u) => !u.deleted_at && u.disabled).length,
              admins: store.filter((u) => !u.deleted_at && u.is_admin).length,
            },
          ],
        };
      }
      if (
        normalized.startsWith(
          "SELECT count(*)::int AS total FROM platform_users",
        )
      ) {
        const pattern = String(params[0] || "")
          .replace(/^%|%$/g, "")
          .toLowerCase();
        const matches = store.filter(
          (u) =>
            !u.deleted_at &&
            (!pattern ||
              u.email.toLowerCase().includes(pattern) ||
              u.name.toLowerCase().includes(pattern) ||
              (u.note || "").toLowerCase().includes(pattern)),
        );
        return { rows: [{ total: matches.length }] };
      }
      if (
        normalized.includes("FROM platform_users u") &&
        normalized.includes("LIMIT 25")
      ) {
        const pattern = String(params[0] || "")
          .replace(/^%|%$/g, "")
          .toLowerCase();
        const matches = store.filter(
          (u) =>
            !u.deleted_at &&
            (!pattern ||
              u.email.toLowerCase().includes(pattern) ||
              u.name.toLowerCase().includes(pattern) ||
              (u.note || "").toLowerCase().includes(pattern)),
        );
        return {
          rows: matches.map((u) => ({
            ...u,
            quota_period: "2026-12",
            quota_monthly_limit:
              u.quota_monthly_limit ?? tokenQuota.monthlyTokens,
            quota_granted: u.quota_granted ?? tokenQuota.monthlyTokens,
            quota_used: u.quota_used ?? 0,
            quota_reserved: u.quota_reserved ?? 0,
          })),
        };
      }
      if (
        normalized.includes("FROM platform_users u") &&
        normalized.includes("WHERE u.id=$1")
      ) {
        const u = store.find((row) => row.id === params[0] && !row.deleted_at);
        if (!u) return { rows: [] };
        return {
          rows: [
            {
              ...u,
              quota_period: "2026-12",
              quota_monthly_limit:
                u.quota_monthly_limit ?? tokenQuota.monthlyTokens,
              quota_granted: u.quota_granted ?? tokenQuota.monthlyTokens,
              quota_used: u.quota_used ?? 0,
              quota_reserved: u.quota_reserved ?? 0,
            },
          ],
        };
      }
      if (
        normalized.startsWith(
          "SELECT id,is_admin,disabled,deleted_at FROM platform_users WHERE id=ANY",
        )
      ) {
        const ids = params[0] || [];
        return { rows: store.filter((u) => ids.includes(u.id)) };
      }
      if (
        normalized.startsWith("UPDATE platform_users SET note=$2 WHERE id=$1")
      ) {
        const u = store.find((row) => row.id === params[0]);
        if (u) u.note = params[1];
        return { rows: [] };
      }
      return { rows: [] };
    },
  };
  const pool = {
    async connect() {
      return {
        async query(sql, params) {
          if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK")
            return { rows: [] };
          return client.query(sql, params);
        },
        release() {},
      };
    },
  };
  let body = {};
  let response = null;
  const routes = accountRoutes({
    config: {
      origin: new URL("http://127.0.0.1:5300"),
      secure: false,
      tokenQuota,
    },
    pool,
    limit: async () => {},
    input: async () => body,
    json: (_res, data, status = 200) => {
      response = { status, data };
    },
    audit: async (_db, actorId, _ws, action, resource) => {
      audits.push({ actorId, action, resource });
    },
    tunnels: new Map(),
  });
  return {
    audits,
    store,
    async call(method, path, session, payload = {}) {
      body = payload;
      response = null;
      await routes.admin(
        { method, url: path },
        {},
        path.split("?")[0],
        session,
      );
      return response;
    },
  };
}

const ADMIN_ID = "00000000-0000-4000-8000-000000000001";
const USER_ID = "00000000-0000-4000-8000-000000000002";

test("admin user management returns note and token quota, enforces permissions, and handles empty notes", async () => {
  const mock = makeMockRoutes({
    tokenQuota: { enabled: true, monthlyTokens: 2000000 },
    users: [
      {
        id: ADMIN_ID,
        email: "admin@test.invalid",
        name: "Admin",
        note: null,
        is_admin: true,
        disabled: false,
        created_at: "2026-12-01T00:00:00Z",
        last_login_at: null,
      },
      {
        id: USER_ID,
        email: "user@test.invalid",
        name: "Alice",
        note: null,
        is_admin: false,
        disabled: false,
        created_at: "2026-12-02T00:00:00Z",
        last_login_at: null,
        quota_monthly_limit: 5000000,
        quota_granted: 5000000,
        quota_used: 120000,
        quota_reserved: 30000,
      },
    ],
  });

  // Non-admin blocked
  await assert.rejects(
    () =>
      mock.call("GET", `/api/platform/admin/users/${USER_ID}`, {
        user_id: USER_ID,
        is_admin: false,
      }),
    (err) => err.status === 403,
  );
  await assert.rejects(
    () =>
      mock.call(
        "POST",
        `/api/platform/admin/users/${USER_ID}/note`,
        { user_id: USER_ID, is_admin: false },
        { note: "x" },
      ),
    (err) => err.status === 403,
  );

  // List returns token_quota with computed available
  const list = await mock.call("GET", "/api/platform/admin/users", {
    user_id: ADMIN_ID,
    is_admin: true,
  });
  assert.equal(list.data.users.length, 2);
  const alice = list.data.users.find((u) => u.id === USER_ID);
  assert.equal(alice.note, null);
  assert.deepEqual(alice.token_quota, {
    enabled: true,
    period: "2026-12",
    timezone: "Asia/Shanghai",
    monthlyLimit: 5000000,
    granted: 5000000,
    used: 120000,
    reserved: 30000,
    available: 4850000,
  });

  // Validation: >500 chars and non-string rejected
  await assert.rejects(
    () =>
      mock.call(
        "POST",
        `/api/platform/admin/users/${USER_ID}/note`,
        { user_id: ADMIN_ID, is_admin: true },
        { note: "x".repeat(501) },
      ),
    (err) => err.status === 400,
  );
  await assert.rejects(
    () =>
      mock.call(
        "POST",
        `/api/platform/admin/users/${USER_ID}/note`,
        { user_id: ADMIN_ID, is_admin: true },
        { note: { text: "bad" } },
      ),
    (err) => err.status === 400,
  );

  // Save trimmed note & search by note
  const updated = await mock.call(
    "POST",
    `/api/platform/admin/users/${USER_ID}/note`,
    { user_id: ADMIN_ID, is_admin: true },
    { note: "  中科院计算所  " },
  );
  assert.equal(updated.data.ok, true);
  assert.equal(updated.data.user.note, "中科院计算所");
  assert.equal(mock.audits.at(-1).action, "account.note.update");

  const search = await mock.call(
    "GET",
    `/api/platform/admin/users?q=${encodeURIComponent("计算所")}`,
    { user_id: ADMIN_ID, is_admin: true },
  );
  assert.equal(search.data.total, 1);
  assert.equal(search.data.users[0].id, USER_ID);

  // Clear note with empty string -> null
  const cleared = await mock.call(
    "POST",
    `/api/platform/admin/users/${USER_ID}/note`,
    { user_id: ADMIN_ID, is_admin: true },
    { note: "   " },
  );
  assert.equal(cleared.data.user.note, null);
});

test("admin user list returns disabled token_quota when quota feature is off", async () => {
  const mock = makeMockRoutes({
    tokenQuota: { enabled: false, monthlyTokens: 2000000 },
    users: [
      {
        id: ADMIN_ID,
        email: "admin@test.invalid",
        name: "Admin",
        note: "核心团队",
        is_admin: true,
        disabled: false,
        created_at: "2026-12-01T00:00:00Z",
        last_login_at: null,
      },
    ],
  });
  const detail = await mock.call(
    "GET",
    `/api/platform/admin/users/${ADMIN_ID}`,
    { user_id: ADMIN_ID, is_admin: true },
  );
  assert.equal(detail.data.note, "核心团队");
  assert.deepEqual(detail.data.token_quota, { enabled: false });
});
