import test from "node:test";
import assert from "node:assert/strict";
import {
  deleteHistoryIndex,
  listHistoryIndex,
  upsertHistoryIndex,
} from "../src/history-index.mjs";

test("upsertHistoryIndex validates size limits and scopes to userId", async () => {
  const calls = [];
  const fakePool = {
    async query(sql, params = []) {
      calls.push({ sql, params });
      if (sql.includes("SELECT id FROM local_nodes")) {
        return { rows: [{ id: params[0] }] };
      }
      if (sql.includes("INSERT INTO user_history_index")) {
        return {
          rows: [
            {
              id: params[0],
              source_kind: params[2],
              node_id: params[3],
              workspace_id: params[4],
              external_ref: params[5],
              title: params[6],
              domain: params[7],
              status: params[8],
              summary_json: JSON.parse(params[9]),
              created_at: "2026-12-14T10:00:00Z",
              updated_at: "2026-12-14T10:00:00Z",
            },
          ],
        };
      }
      if (
        sql.trimStart().startsWith("SELECT") &&
        sql.includes("FROM user_history_index")
      ) {
        return { rows: [] };
      }
      return { rowCount: 1, rows: [] };
    },
  };

  const saved = await upsertHistoryIndex(
    fakePool,
    "user-1",
    {
      sourceKind: "local",
      nodeId: "11111111-1111-4111-8111-111111111111",
      externalRef: "proj-1",
      title: "暴露代谢组学测试",
      domain: "metabolomics",
      status: "completed",
      summary: { mountCount: 1 },
      reportMarkdown: "# 报告",
    },
    { forceSourceKind: "local" },
  );
  assert.equal(saved.sourceKind, "local");
  assert.equal(saved.title, "暴露代谢组学测试");

  await assert.rejects(
    () =>
      upsertHistoryIndex(fakePool, "user-1", {
        externalRef: "proj-big",
        title: "Too Large",
        reportMarkdown: "x".repeat(512 * 1024 + 1),
      }),
    (err) => err?.status === 413,
  );

  const list = await listHistoryIndex(fakePool, "user-1");
  assert.deepEqual(list, []);

  const deleted = await deleteHistoryIndex(
    fakePool,
    "user-1",
    "22222222-2222-4222-8222-222222222222",
  );
  assert.deepEqual(deleted, { ok: true });
});
