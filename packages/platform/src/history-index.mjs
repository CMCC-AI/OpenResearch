import { check, id } from "./security.mjs";
import { t } from "./i18n.mjs";

const MAX_SUMMARY_BYTES = 64 * 1024;
const MAX_REPORT_CHARS = 512 * 1024;
const UUID_RE = /^[0-9a-f-]{36}$/i;

function cleanText(value, maxLen, fallback = "") {
  if (typeof value !== "string") return fallback;
  return value.trim().slice(0, maxLen);
}

function sanitizeSummary(summary) {
  if (!summary || typeof summary !== "object" || Array.isArray(summary)) {
    return {};
  }
  const serialized = JSON.stringify(summary);
  check(
    Buffer.byteLength(serialized, "utf8") <= MAX_SUMMARY_BYTES,
    413,
    "历史摘要体积超过 64 KB 限制",
  );
  return summary;
}

export async function listHistoryIndex(pool, userId, limit = 60) {
  const safeLimit = Math.min(200, Math.max(1, Number(limit) || 60));
  const { rows } = await pool.query(
    `SELECT h.id, h.source_kind, h.node_id, h.workspace_id, h.external_ref, h.title,
            h.domain, h.status, h.summary_json,
            (h.report_markdown IS NOT NULL AND length(h.report_markdown) > 0) AS has_report,
            h.report_markdown, h.created_at, h.updated_at,
            n.device_name AS node_device_name
     FROM user_history_index h
     LEFT JOIN local_nodes n ON n.id = h.node_id
     WHERE h.user_id = $1
     ORDER BY h.updated_at DESC
     LIMIT $2`,
    [userId, safeLimit],
  );
  return rows.map((r) => ({
    id: r.id,
    sourceKind: r.source_kind,
    nodeId: r.node_id,
    nodeDeviceName: r.node_device_name || null,
    workspaceId: r.workspace_id,
    externalRef: r.external_ref,
    title: r.title,
    domain: r.domain,
    status: r.status,
    summary: r.summary_json || {},
    hasReport: Boolean(r.has_report),
    reportMarkdown: r.report_markdown || null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }));
}

export async function upsertHistoryIndex(pool, userId, payload, options = {}) {
  const sourceKind =
    options.forceSourceKind ||
    (payload?.sourceKind === "local" ? "local" : "cloud");
  check(
    ["cloud", "local"].includes(sourceKind),
    400,
    t("Invalid history source kind.", "历史来源类型无效"),
  );
  const externalRef = cleanText(payload?.externalRef, 128);
  const title = cleanText(payload?.title, 160);
  check(
    externalRef,
    400,
    t(
      "Missing external reference externalRef.",
      "缺少外部关联标识 externalRef",
    ),
  );
  check(title, 400, t("Missing history record title.", "缺少历史记录标题"));
  const domain = cleanText(payload?.domain, 40, "general") || "general";
  const status = cleanText(payload?.status, 32, "completed") || "completed";
  const nodeId =
    payload?.nodeId && UUID_RE.test(String(payload.nodeId))
      ? String(payload.nodeId)
      : null;
  const workspaceId =
    options.workspaceId && UUID_RE.test(String(options.workspaceId))
      ? String(options.workspaceId)
      : null;
  const summary = sanitizeSummary(payload?.summary);
  let reportMarkdown = null;
  if (typeof payload?.reportMarkdown === "string" && payload.reportMarkdown) {
    check(
      payload.reportMarkdown.length <= MAX_REPORT_CHARS,
      413,
      "归档报告正文超过 512 KB 限制",
    );
    reportMarkdown = payload.reportMarkdown;
  }

  let verifiedNodeId = null;
  if (nodeId) {
    const nodeCheck = await pool.query(
      "SELECT id FROM local_nodes WHERE id=$1 AND user_id=$2",
      [nodeId, userId],
    );
    if (nodeCheck.rows[0]) verifiedNodeId = nodeId;
  }

  const entryId = id();
  const { rows } = await pool.query(
    `INSERT INTO user_history_index(
       id, user_id, source_kind, node_id, workspace_id, external_ref,
       title, domain, status, summary_json, report_markdown
     )
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11)
     ON CONFLICT (user_id, source_kind, external_ref) DO UPDATE SET
       node_id = COALESCE(EXCLUDED.node_id, user_history_index.node_id),
       workspace_id = COALESCE(EXCLUDED.workspace_id, user_history_index.workspace_id),
       title = EXCLUDED.title,
       domain = EXCLUDED.domain,
       status = EXCLUDED.status,
       summary_json = EXCLUDED.summary_json,
       report_markdown = COALESCE(EXCLUDED.report_markdown, user_history_index.report_markdown),
       updated_at = now()
     RETURNING id, source_kind, node_id, workspace_id, external_ref, title, domain, status, summary_json, created_at, updated_at`,
    [
      entryId,
      userId,
      sourceKind,
      verifiedNodeId,
      workspaceId,
      externalRef,
      title,
      domain,
      status,
      JSON.stringify(summary),
      reportMarkdown,
    ],
  );
  const r = rows[0];
  return {
    id: r.id,
    sourceKind: r.source_kind,
    nodeId: r.node_id,
    workspaceId: r.workspace_id,
    externalRef: r.external_ref,
    title: r.title,
    domain: r.domain,
    status: r.status,
    summary: r.summary_json || {},
    hasReport: Boolean(reportMarkdown),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export async function deleteHistoryIndex(pool, userId, entryId) {
  check(
    UUID_RE.test(entryId || ""),
    400,
    t("Invalid history record ID.", "历史记录 ID 无效"),
  );
  const res = await pool.query(
    "DELETE FROM user_history_index WHERE id=$1 AND user_id=$2",
    [entryId, userId],
  );
  check(
    res.rowCount > 0,
    404,
    t("History record not found.", "未找到对应的历史记录"),
  );
  return { ok: true };
}
