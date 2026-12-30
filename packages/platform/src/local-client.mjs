import { transaction } from "./db.mjs";
import {
  deleteHistoryIndex,
  listHistoryIndex,
  upsertHistoryIndex,
} from "./history-index.mjs";
import { ensurePersonalSpace } from "./personal-spaces.mjs";
import {
  HttpError,
  check,
  hash,
  id,
  pkce,
  sameOrigin,
  token,
} from "./security.mjs";
import { t } from "./i18n.mjs";

const MAX_LOCAL_TOKENS_PER_USER = 10;
const BASE64URL_43 = /^[A-Za-z0-9_-]{43}$/;
const UUID_RE = /^[0-9a-f-]{36}$/i;
const NODE_ONLINE_WINDOW_MS = 150_000;

export function isValidLoopbackRedirect(value) {
  if (typeof value !== "string" || !value || value.length > 256) return false;
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  const port = Number(url.port);
  return (
    url.protocol === "http:" &&
    ["127.0.0.1", "localhost"].includes(url.hostname) &&
    Number.isInteger(port) &&
    port >= 1024 &&
    port <= 65535 &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    url.pathname === "/api/platform-gateway/callback"
  );
}

function normalizedDeviceName(value) {
  if (typeof value !== "string") return "MobileSci Local";
  const cleaned = value.trim().slice(0, 80);
  return cleaned || "MobileSci Local";
}

function cleanShortTag(value, maxLen = 32) {
  if (typeof value !== "string") return "";
  return value.trim().slice(0, maxLen);
}

export function sanitizeHeartbeatPayload(payload) {
  check(
    payload && typeof payload === "object" && !Array.isArray(payload),
    400,
    t("Invalid node heartbeat payload format.", "节点心跳载荷格式无效"),
  );
  const rawJson = JSON.stringify(payload);
  check(
    Buffer.byteLength(rawJson, "utf8") <= 64 * 1024,
    413,
    t(
      "Node heartbeat payload exceeds the 64 KB limit.",
      "节点心跳载荷超过 64 KB 限制",
    ),
  );
  const nodeId = UUID_RE.test(String(payload.nodeId || ""))
    ? String(payload.nodeId)
    : id();
  const deviceName = normalizedDeviceName(payload.deviceName);
  const os = cleanShortTag(payload.os, 32);
  const arch = cleanShortTag(payload.arch, 32);
  const appVersion = cleanShortTag(payload.appVersion, 48);

  const rawCaps =
    payload.capabilities && typeof payload.capabilities === "object"
      ? payload.capabilities
      : {};
  const softwareList = Array.isArray(rawCaps.software)
    ? rawCaps.software.slice(0, 16).map((sw) => ({
        id: cleanShortTag(sw?.id, 32),
        name: cleanShortTag(sw?.name, 64),
        ready: Boolean(sw?.ready),
        source: cleanShortTag(sw?.source, 24),
      }))
    : [];
  const capabilities = {
    cpuCores: Number.isFinite(Number(rawCaps.cpuCores))
      ? Number(rawCaps.cpuCores)
      : 0,
    totalMemoryBytes: Number.isFinite(Number(rawCaps.totalMemoryBytes))
      ? Number(rawCaps.totalMemoryBytes)
      : null,
    availableMemoryBytes: Number.isFinite(Number(rawCaps.availableMemoryBytes))
      ? Number(rawCaps.availableMemoryBytes)
      : null,
    datasetCount: Number.isFinite(Number(rawCaps.datasetCount))
      ? Number(rawCaps.datasetCount)
      : 0,
    software: softwareList,
  };

  const projectsSummary = Array.isArray(payload.projectsSummary)
    ? payload.projectsSummary.slice(0, 20).map((p) => ({
        id: cleanShortTag(p?.id, 64),
        name: cleanShortTag(p?.name, 120),
        updatedAt: Number.isFinite(Number(p?.updatedAt))
          ? Number(p.updatedAt)
          : 0,
      }))
    : [];

  const activeJobs = Array.isArray(payload.activeJobs)
    ? payload.activeJobs.slice(0, 10).map((j) => ({
        id: cleanShortTag(j?.id, 64),
        projectId: cleanShortTag(j?.projectId, 64),
        toolName: cleanShortTag(j?.toolName, 64),
        status: cleanShortTag(j?.status, 24),
        phase: cleanShortTag(j?.phase, 48),
        currentItem: cleanShortTag(j?.currentItem, 120),
        updatedAt: Number.isFinite(Number(j?.updatedAt))
          ? Number(j.updatedAt)
          : 0,
      }))
    : [];

  return {
    nodeId,
    deviceName,
    os,
    arch,
    appVersion,
    capabilities,
    projectsSummary,
    activeJobs,
  };
}

function parseAuthorizeParams({
  redirectUri,
  state,
  codeChallenge,
  codeChallengeMethod,
  deviceName,
}) {
  check(
    isValidLoopbackRedirect(redirectUri),
    400,
    t(
      "Local client redirect URI must be a valid loopback address.",
      "本地客户端回调地址必须是有效的本机回环地址",
    ),
  );
  check(
    BASE64URL_43.test(state || ""),
    400,
    t("Invalid authorization state parameter.", "授权状态参数无效"),
  );
  check(
    BASE64URL_43.test(codeChallenge || ""),
    400,
    t("Invalid PKCE challenge parameter.", "PKCE 校验参数无效"),
  );
  check(
    codeChallengeMethod === "S256",
    400,
    t("Only S256 PKCE is supported.", "仅支持 S256 PKCE"),
  );
  return {
    redirectUri,
    state,
    codeChallenge,
    deviceName: normalizedDeviceName(deviceName),
    targetOrigin: new URL(redirectUri).origin,
  };
}

export async function issueLocalClientToken(
  db,
  {
    userId,
    deviceName = "MobileSci Local",
    os = "",
    arch = "",
    appVersion = "",
  },
) {
  const workspaceId = await ensurePersonalSpace(db, userId);
  await db.query(
    "DELETE FROM local_client_tokens WHERE user_id=$1 AND expires_at<=now() AND (refresh_expires_at IS NULL OR refresh_expires_at<=now())",
    [userId],
  );
  await db.query(
    `DELETE FROM local_client_tokens
     WHERE id IN (
       SELECT id FROM local_client_tokens
       WHERE user_id=$1
       ORDER BY created_at DESC
       OFFSET $2
     )`,
    [userId, MAX_LOCAL_TOKENS_PER_USER - 1],
  );
  const secret = token();
  const refreshSecret = token();
  const tokenId = id();
  const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
  const refreshExpiresAt = new Date(Date.now() + 90 * 24 * 60 * 60 * 1000);
  await db.query(
    `INSERT INTO local_client_tokens(
       id, user_id, workspace_id, token_hash, refresh_token_hash,
       device_name, os, arch, app_version, expires_at, refresh_expires_at
     )
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [
      tokenId,
      userId,
      workspaceId,
      hash(secret),
      hash(refreshSecret),
      normalizedDeviceName(deviceName),
      cleanShortTag(os, 32),
      cleanShortTag(arch, 32),
      cleanShortTag(appVersion, 48),
      expiresAt,
      refreshExpiresAt,
    ],
  );
  return {
    id: tokenId,
    token: secret,
    refreshToken: refreshSecret,
    expiresAt: expiresAt.toISOString(),
    workspaceId,
  };
}

export async function upsertLocalNodeHeartbeat(pool, identity, hb) {
  const capabilitiesJson = JSON.stringify(hb.capabilities);
  const projectsSummaryJson = JSON.stringify(hb.projectsSummary);
  const activeJobsJson = JSON.stringify(hb.activeJobs);

  const updateByToken = (db) =>
    db.query(
      `UPDATE local_nodes
       SET device_name = $1,
           os = $2,
           arch = $3,
           app_version = $4,
           capabilities_json = $5::jsonb,
           projects_summary_json = $6::jsonb,
           active_jobs_json = $7::jsonb,
           last_heartbeat_at = now(),
           updated_at = now()
       WHERE token_id = $8 AND user_id = $9
       RETURNING id`,
      [
        hb.deviceName,
        hb.os,
        hb.arch,
        hb.appVersion,
        capabilitiesJson,
        projectsSummaryJson,
        activeJobsJson,
        identity.token_id,
        identity.user_id,
      ],
    );

  // Fast path: repeat heartbeat on an already-bound token needs no transaction.
  const existingToken = await updateByToken(pool);
  if (existingToken.rows[0]?.id) {
    return existingToken.rows[0].id;
  }

  // Slow path: first heartbeat for this token — safely rebind same-user machine
  // nodeId or allocate a fresh UUID if another user already owns that nodeId.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return await transaction(pool, async (db) => {
        const bound = await updateByToken(db);
        if (bound.rows[0]?.id) {
          return bound.rows[0].id;
        }
        const { rows: existingRows } = await db.query(
          "SELECT id, user_id FROM local_nodes WHERE id = $1 FOR UPDATE",
          [hb.nodeId],
        );
        const existing = existingRows[0];
        if (existing && existing.user_id === identity.user_id) {
          const rebound = await db.query(
            `UPDATE local_nodes
             SET token_id = $1,
                 device_name = $2,
                 os = $3,
                 arch = $4,
                 app_version = $5,
                 capabilities_json = $6::jsonb,
                 projects_summary_json = $7::jsonb,
                 active_jobs_json = $8::jsonb,
                 last_heartbeat_at = now(),
                 updated_at = now()
             WHERE id = $9 AND user_id = $10
             RETURNING id`,
            [
              identity.token_id,
              hb.deviceName,
              hb.os,
              hb.arch,
              hb.appVersion,
              capabilitiesJson,
              projectsSummaryJson,
              activeJobsJson,
              hb.nodeId,
              identity.user_id,
            ],
          );
          if (rebound.rows[0]?.id) {
            return rebound.rows[0].id;
          }
        }
        const targetNodeId = existing ? id() : hb.nodeId;
        const { rows } = await db.query(
          `INSERT INTO local_nodes(
             id, user_id, token_id, device_name, os, arch, app_version,
             capabilities_json, projects_summary_json, active_jobs_json, last_heartbeat_at, updated_at
           )
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10::jsonb,now(),now())
           ON CONFLICT (token_id) DO UPDATE SET
             device_name = EXCLUDED.device_name,
             os = EXCLUDED.os,
             arch = EXCLUDED.arch,
             app_version = EXCLUDED.app_version,
             capabilities_json = EXCLUDED.capabilities_json,
             projects_summary_json = EXCLUDED.projects_summary_json,
             active_jobs_json = EXCLUDED.active_jobs_json,
             last_heartbeat_at = now(),
             updated_at = now()
           RETURNING id`,
          [
            targetNodeId,
            identity.user_id,
            identity.token_id,
            hb.deviceName,
            hb.os,
            hb.arch,
            hb.appVersion,
            capabilitiesJson,
            projectsSummaryJson,
            activeJobsJson,
          ],
        );
        return rows[0]?.id || targetNodeId;
      });
    } catch (error) {
      if (attempt === 0 && error?.code === "23505") {
        continue;
      }
      throw error;
    }
  }
  throw new Error("Heartbeat upsert retry limit exceeded");
}

export async function listLocalNodesForUser(pool, userId) {
  const { rows } = await pool.query(
    `SELECT n.id, n.device_name, n.os, n.arch, n.app_version,
            n.capabilities_json, n.projects_summary_json, n.active_jobs_json,
            n.last_heartbeat_at
     FROM local_nodes n
     WHERE n.user_id = $1
     ORDER BY n.last_heartbeat_at DESC`,
    [userId],
  );
  const now = Date.now();
  return rows.map((r) => {
    const hb = r.last_heartbeat_at
      ? new Date(r.last_heartbeat_at).getTime()
      : 0;
    return {
      id: r.id,
      deviceName: r.device_name,
      os: r.os,
      arch: r.arch,
      appVersion: r.app_version,
      online: hb > 0 && now - hb <= NODE_ONLINE_WINDOW_MS,
      lastHeartbeatAt: r.last_heartbeat_at,
      capabilities: r.capabilities_json || {},
      projectsSummary: r.projects_summary_json || [],
      activeJobs: r.active_jobs_json || [],
    };
  });
}

export async function listDevicesForUser(pool, userId, currentTokenId = null) {
  const { rows } = await pool.query(
    `SELECT t.id, t.device_name, t.os, t.arch, t.app_version, t.expires_at,
            t.last_used_at, t.created_at,
            (t.expires_at <= now()) AS expired,
            n.id AS node_id, n.last_heartbeat_at,
            n.capabilities_json, n.projects_summary_json, n.active_jobs_json
     FROM local_client_tokens t
     LEFT JOIN local_nodes n ON n.token_id = t.id
     WHERE t.user_id = $1 AND t.expires_at > now()
     ORDER BY COALESCE(n.last_heartbeat_at, t.last_used_at, t.created_at) DESC`,
    [userId],
  );
  const now = Date.now();
  return rows.map((r) => {
    const hb = r.last_heartbeat_at
      ? new Date(r.last_heartbeat_at).getTime()
      : 0;
    const projects = Array.isArray(r.projects_summary_json)
      ? r.projects_summary_json
      : [];
    const jobs = Array.isArray(r.active_jobs_json) ? r.active_jobs_json : [];
    return {
      id: r.id,
      nodeId: r.node_id || null,
      deviceName: r.device_name,
      os: r.os || null,
      arch: r.arch || null,
      appVersion: r.app_version || null,
      online: hb > 0 && now - hb <= NODE_ONLINE_WINDOW_MS,
      current: Boolean(currentTokenId && r.id === currentTokenId),
      expired: Boolean(r.expired),
      lastUsedAt: r.last_used_at,
      lastHeartbeatAt: r.last_heartbeat_at,
      expiresAt: r.expires_at,
      createdAt: r.created_at,
      capabilities: r.capabilities_json || null,
      projectsCount: projects.length,
      activeJobsCount: jobs.length,
    };
  });
}

export async function revokeDeviceForUser(
  pool,
  userId,
  deviceId,
  currentTokenId = null,
) {
  check(
    UUID_RE.test(deviceId || ""),
    400,
    t("Invalid device ID.", "设备 ID 无效"),
  );
  const res = await pool.query(
    "DELETE FROM local_client_tokens WHERE id=$1 AND user_id=$2",
    [deviceId, userId],
  );
  check(
    res.rowCount > 0,
    404,
    t("Matching local device token not found.", "未找到对应的本机设备令牌"),
  );
  return {
    ok: true,
    revokedCurrent: Boolean(currentTokenId && deviceId === currentTokenId),
  };
}

export function localClientRoutes({
  config,
  pool,
  quota,
  limit,
  input,
  json,
  audit,
  session,
  staticFile,
  publicDir,
}) {
  function invalidBearer(message) {
    return new HttpError(401, message, {
      code: "invalid_local_token",
      headers: {
        "www-authenticate": 'Bearer realm="MobileSci", error="invalid_token"',
      },
    });
  }

  async function authenticateBearer(req) {
    check(
      !req.headers.origin,
      403,
      t(
        "Local client endpoints do not accept browser origins.",
        "本地客户端接口不接受浏览器来源",
      ),
    );
    const match = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(
      req.headers.authorization || "",
    );
    if (!match)
      throw invalidBearer(
        t("Invalid local client token.", "本地客户端令牌无效"),
      );
    const { rows } = await pool.query(
      `SELECT t.id AS token_id,t.user_id,t.workspace_id,u.email,u.name,u.is_admin,
              n.id AS node_id
       FROM local_client_tokens t
       JOIN platform_users u ON u.id=t.user_id
       LEFT JOIN local_nodes n ON n.token_id=t.id
       WHERE t.token_hash=$1 AND t.expires_at>now() AND NOT u.disabled AND u.deleted_at IS NULL`,
      [hash(match[1])],
    );
    if (!rows[0])
      throw invalidBearer(
        t(
          "Local client token has expired or been revoked.",
          "本地客户端令牌已过期或已撤销",
        ),
      );
    void pool
      .query("UPDATE local_client_tokens SET last_used_at=now() WHERE id=$1", [
        rows[0].token_id,
      ])
      .catch(() => {});
    return rows[0];
  }

  function authorizeContextFromUrl(req) {
    const url = new URL(req.url, config.origin);
    return parseAuthorizeParams({
      redirectUri: url.searchParams.get("redirect_uri") || "",
      state: url.searchParams.get("state") || "",
      codeChallenge: url.searchParams.get("code_challenge") || "",
      codeChallengeMethod: url.searchParams.get("code_challenge_method") || "",
      deviceName: url.searchParams.get("device_name") || "",
    });
  }

  return {
    authenticateBearer,
    async handleBrowserSessionLocalToken(req, res, path, s) {
      if (path !== "/api/platform/local-client/token") return false;
      if (req.method === "POST") {
        await limit(`local-token:${s.user_id}`, 30, 900);
        let payload = {};
        if ((req.headers["content-length"] || "0") !== "0") {
          payload = await input(req).catch(() => ({}));
        }
        const issued = await transaction(pool, async (db) => {
          const result = await issueLocalClientToken(db, {
            userId: s.user_id,
            deviceName: payload.deviceName,
          });
          await audit(
            db,
            s.user_id,
            result.workspaceId,
            "local_client.token.issued",
            normalizedDeviceName(payload.deviceName),
          );
          return result;
        });
        json(res, {
          token: issued.token,
          refreshToken: issued.refreshToken,
          expiresAt: issued.expiresAt,
          workspaceId: issued.workspaceId,
          gatewayEnabled: Boolean(config.tokenQuota?.enabled),
          accountUrl: config.origin.origin,
          user: {
            id: s.user_id,
            email: s.email,
            name: s.name,
            isAdmin: s.is_admin,
          },
          deepLiteratureUrl:
            config.deepLiterature?.webUrl ||
            config.deepLiterature?.origin ||
            null,
        });
        return true;
      }
      if (req.method === "DELETE") {
        await transaction(pool, async (db) => {
          await db.query("DELETE FROM local_client_tokens WHERE user_id=$1", [
            s.user_id,
          ]);
          await audit(db, s.user_id, null, "local_client.token.revoked");
        });
        json(res, { ok: true });
        return true;
      }
      check(false, 405, t("Unsupported operation.", "不支持的操作"));
      return true;
    },

    async handleBrowserPortal(req, res, path, s) {
      if (path === "/api/platform/local-nodes") {
        check(req.method === "GET", 405);
        const nodes = await listLocalNodesForUser(pool, s.user_id);
        json(res, { nodes });
        return true;
      }
      if (path === "/api/platform/local-client/devices") {
        check(req.method === "GET", 405);
        const devices = await listDevicesForUser(pool, s.user_id);
        json(res, { devices });
        return true;
      }
      const deviceMatch =
        /^\/api\/platform\/local-client\/devices\/([^/]+)$/.exec(path);
      if (deviceMatch) {
        check(req.method === "DELETE", 405);
        const result = await revokeDeviceForUser(
          pool,
          s.user_id,
          decodeURIComponent(deviceMatch[1]),
        );
        await audit(
          pool,
          s.user_id,
          null,
          "local_client.device.revoked",
          deviceMatch[1],
        );
        json(res, result);
        return true;
      }
      if (path === "/api/platform/history-index") {
        if (req.method === "GET") {
          const url = new URL(req.url, config.origin);
          const items = await listHistoryIndex(
            pool,
            s.user_id,
            url.searchParams.get("limit"),
          );
          json(res, { items });
          return true;
        }
        if (req.method === "POST") {
          const b = await input(req);
          const item = await upsertHistoryIndex(pool, s.user_id, b, {
            workspaceId: b?.workspaceId || null,
          });
          json(res, { item });
          return true;
        }
        check(false, 405, t("Unsupported operation.", "不支持的操作"));
      }
      const historyMatch = /^\/api\/platform\/history-index\/([^/]+)$/.exec(
        path,
      );
      if (historyMatch) {
        check(req.method === "DELETE", 405);
        const result = await deleteHistoryIndex(
          pool,
          s.user_id,
          decodeURIComponent(historyMatch[1]),
        );
        json(res, result);
        return true;
      }
      return false;
    },

    async handleDirect(req, res, path) {
      if (path === "/api/platform/local-client/session") {
        check(req.method === "GET", 405);
        const identity = await authenticateBearer(req);
        json(res, {
          user: {
            id: identity.user_id,
            email: identity.email,
            name: identity.name,
            isAdmin: identity.is_admin,
          },
          workspaceId: identity.workspace_id,
          nodeId: identity.node_id || null,
          gatewayEnabled: Boolean(config.tokenQuota?.enabled),
          accountUrl: config.origin.origin,
          deepLiteratureUrl:
            config.deepLiterature?.webUrl ||
            config.deepLiterature?.origin ||
            null,
        });
        return true;
      }

      if (path === "/api/platform/local-client/quota") {
        check(req.method === "GET", 405);
        const identity = await authenticateBearer(req);
        await limit(`local-quota:${identity.user_id}`, 120, 60);
        json(
          res,
          config.tokenQuota?.enabled
            ? { enabled: true, ...(await quota.balance(identity.user_id)) }
            : { enabled: false },
        );
        return true;
      }

      if (path === "/api/platform/local-client/refresh") {
        check(req.method === "POST", 405);
        check(
          !req.headers.origin,
          403,
          t(
            "Token refresh does not accept browser origins.",
            "令牌刷新不接受浏览器来源",
          ),
        );
        await limit(
          `local-refresh:${hash(req.socket.remoteAddress || "")}`,
          60,
          60,
        );
        const b = await input(req);
        check(
          BASE64URL_43.test(b.refreshToken || ""),
          401,
          t("Invalid refresh token.", "刷新令牌无效"),
        );
        const nextAccess = token();
        const nextRefresh = token();
        const nextExpiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
        const nextRefreshExpiresAt = new Date(
          Date.now() + 90 * 24 * 60 * 60 * 1000,
        );
        const rotated = await transaction(pool, async (db) => {
          const { rows } = await db.query(
            `UPDATE local_client_tokens t
             SET token_hash=$2,
                 refresh_token_hash=$3,
                 expires_at=$4,
                 refresh_expires_at=$5,
                 last_used_at=now()
             FROM platform_users u
             WHERE t.user_id=u.id
               AND t.refresh_token_hash=$1
               AND t.refresh_expires_at>now()
               AND NOT u.disabled
               AND u.deleted_at IS NULL
             RETURNING t.id, t.user_id, t.workspace_id`,
            [
              hash(b.refreshToken),
              hash(nextAccess),
              hash(nextRefresh),
              nextExpiresAt,
              nextRefreshExpiresAt,
            ],
          );
          check(
            rows[0],
            401,
            t(
              "Refresh token has expired. Please sign in again.",
              "刷新令牌已过期，请重新登录",
            ),
          );
          await audit(
            db,
            rows[0].user_id,
            rows[0].workspace_id,
            "local_client.token.refreshed",
          );
          return rows[0];
        });
        json(res, {
          token: nextAccess,
          refreshToken: nextRefresh,
          expiresAt: nextExpiresAt.toISOString(),
          workspaceId: rotated.workspace_id,
        });
        return true;
      }

      if (path === "/api/platform/local-client/nodes/heartbeat") {
        check(req.method === "POST", 405);
        const identity = await authenticateBearer(req);
        await limit(`local-hb:${identity.user_id}`, 120, 60);
        const b = await input(req);
        const hb = sanitizeHeartbeatPayload(b);
        const nodeId = await upsertLocalNodeHeartbeat(pool, identity, hb);
        json(res, { ok: true, nodeId });
        return true;
      }

      if (path === "/api/platform/local-client/devices") {
        check(req.method === "GET", 405);
        const identity = await authenticateBearer(req);
        const devices = await listDevicesForUser(
          pool,
          identity.user_id,
          identity.token_id,
        );
        json(res, { devices });
        return true;
      }

      const bearerDeviceMatch =
        /^\/api\/platform\/local-client\/devices\/([^/]+)$/.exec(path);
      if (bearerDeviceMatch) {
        check(req.method === "DELETE", 405);
        const identity = await authenticateBearer(req);
        const decodedDeviceId = decodeURIComponent(bearerDeviceMatch[1]);
        const result = await revokeDeviceForUser(
          pool,
          identity.user_id,
          decodedDeviceId,
          identity.token_id,
        );
        json(res, result);
        return true;
      }

      if (path === "/api/platform/local-client/history") {
        const identity = await authenticateBearer(req);
        if (req.method === "GET") {
          const url = new URL(req.url, config.origin);
          const items = await listHistoryIndex(
            pool,
            identity.user_id,
            url.searchParams.get("limit"),
          );
          json(res, { items });
          return true;
        }
        if (req.method === "POST") {
          await limit(`local-history:${identity.user_id}`, 60, 60);
          const b = await input(req);
          const item = await upsertHistoryIndex(pool, identity.user_id, b, {
            forceSourceKind: "local",
            workspaceId: identity.workspace_id,
          });
          json(res, { item });
          return true;
        }
        check(false, 405, t("Unsupported operation.", "不支持的操作"));
      }

      const bearerHistoryMatch =
        /^\/api\/platform\/local-client\/history\/([^/]+)$/.exec(path);
      if (bearerHistoryMatch) {
        check(req.method === "DELETE", 405);
        const identity = await authenticateBearer(req);
        const result = await deleteHistoryIndex(
          pool,
          identity.user_id,
          decodeURIComponent(bearerHistoryMatch[1]),
        );
        json(res, result);
        return true;
      }

      if (path === "/api/platform/local-client/revoke") {
        check(req.method === "POST", 405);
        const identity = await authenticateBearer(req);
        await pool.query("DELETE FROM local_client_tokens WHERE id=$1", [
          identity.token_id,
        ]);
        await audit(
          pool,
          identity.user_id,
          identity.workspace_id,
          "local_client.token.revoked",
        );
        json(res, { ok: true });
        return true;
      }

      if (path === "/api/platform/local-client/exchange") {
        check(req.method === "POST", 405);
        check(
          !req.headers.origin,
          403,
          t(
            "Authorization code exchange does not accept browser origins.",
            "授权换码不接受浏览器来源",
          ),
        );
        await limit(
          `local-exchange:${hash(req.socket.remoteAddress || "")}`,
          60,
          60,
        );
        const b = await input(req);
        check(
          BASE64URL_43.test(b.code || ""),
          401,
          t("Invalid authorization code.", "授权码无效"),
        );
        check(
          BASE64URL_43.test(b.verifier || ""),
          401,
          t("Invalid code verifier.", "校验码无效"),
        );
        check(
          isValidLoopbackRedirect(b.redirectUri || ""),
          401,
          t("Invalid redirect URI.", "回调地址无效"),
        );
        const result = await transaction(pool, async (db) => {
          const consumed = await db.query(
            `DELETE FROM local_client_auth_codes
             WHERE token_hash=$1 AND expires_at>now()
             RETURNING *`,
            [hash(b.code)],
          );
          const issued = consumed.rows[0];
          check(
            issued,
            401,
            t(
              "Authorization code has expired. Start local client connection again.",
              "授权码已过期，请重新发起本机连接",
            ),
          );
          check(
            issued.redirect_uri === b.redirectUri &&
              pkce(b.verifier) === issued.code_challenge,
            401,
            t("Authorization verification failed.", "授权校验失败"),
          );
          const users = await db.query(
            "SELECT id,email,name,is_admin,disabled,deleted_at FROM platform_users WHERE id=$1 FOR UPDATE",
            [issued.user_id],
          );
          const user = users.rows[0];
          check(
            user && !user.disabled && !user.deleted_at,
            401,
            t("Account is unavailable.", "账号不可用"),
          );
          const tokenResult = await issueLocalClientToken(db, {
            userId: user.id,
            deviceName: issued.device_name,
            os: b.os,
            arch: b.arch,
            appVersion: b.appVersion,
          });
          await audit(
            db,
            user.id,
            tokenResult.workspaceId,
            "local_client.exchange",
            issued.device_name,
          );
          return {
            token: tokenResult.token,
            refreshToken: tokenResult.refreshToken,
            expiresAt: tokenResult.expiresAt,
            workspaceId: tokenResult.workspaceId,
            gatewayEnabled: Boolean(config.tokenQuota?.enabled),
            accountUrl: config.origin.origin,
            user: {
              id: user.id,
              email: user.email,
              name: user.name,
              isAdmin: user.is_admin,
            },
            deepLiteratureUrl:
              config.deepLiterature?.webUrl ||
              config.deepLiterature?.origin ||
              null,
          };
        });
        json(res, result);
        return true;
      }

      if (path === "/api/platform/local-client/authorize") {
        if (req.method === "GET") {
          authorizeContextFromUrl(req);
          try {
            await session(req, res);
          } catch (err) {
            if (err?.status === 401) {
              res.writeHead(303, {
                location: `/_account/login?continue=${encodeURIComponent(req.url)}`,
              });
              res.end();
              return true;
            }
            throw err;
          }
          await staticFile(res, publicDir, "/local-authorize.html");
          return true;
        }
        if (req.method === "POST") {
          sameOrigin(req, config.origin.origin);
          const s = await session(req, res);
          await limit(`local-authorize:${s.user_id}`, 30, 60);
          const b = await input(req);
          const params = parseAuthorizeParams(b);
          const code = token();
          await transaction(pool, async (db) => {
            const workspaceId = await ensurePersonalSpace(db, s.user_id);
            await db.query(
              `INSERT INTO local_client_auth_codes(token_hash,user_id,workspace_id,code_challenge,redirect_uri,state,device_name,expires_at)
               VALUES($1,$2,$3,$4,$5,$6,$7,now()+interval '60 seconds')`,
              [
                hash(code),
                s.user_id,
                workspaceId,
                params.codeChallenge,
                params.redirectUri,
                params.state,
                params.deviceName,
              ],
            );
            await audit(
              db,
              s.user_id,
              workspaceId,
              "local_client.authorize",
              params.deviceName,
            );
          });
          const destination = new URL(params.redirectUri);
          destination.searchParams.set("code", code);
          destination.searchParams.set("state", params.state);
          json(res, { redirectUrl: destination.href });
          return true;
        }
        check(false, 405, t("Unsupported operation.", "不支持的操作"));
        return true;
      }

      if (path === "/api/platform/local-client/authorize/context") {
        check(req.method === "GET", 405);
        const s = await session(req, res);
        const params = authorizeContextFromUrl(req);
        json(res, {
          email: s.email,
          name: s.name,
          targetOrigin: params.targetOrigin,
        });
        return true;
      }

      return false;
    },
  };
}
