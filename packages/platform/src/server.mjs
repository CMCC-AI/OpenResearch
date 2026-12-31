import {
  quotaConfiguration,
  loadQuotaModels,
  modelGateway,
} from "./model-gateway.mjs";
import { tokenQuotas, ensureTokenQuota } from "./token-quotas.mjs";
import { tokenQuotaRoutes } from "./token-quota-routes.mjs";
import {
  ensurePersonalSpace,
  preparePersonalSpace,
} from "./personal-spaces.mjs";
import {
  quotaModelSettings,
  normalizeDiscoverModelPreference,
} from "./quota-model-settings.mjs";
import { opencodeSettings } from "./opencode-settings.mjs";
import { accountRoutes } from "./accounts.mjs";
import { localClientRoutes } from "./local-client.mjs";
import { clientReleaseRoutes } from "./client-releases.mjs";
import { resetMailer } from "./mail.mjs";
import { featuredCaseRoutes } from "./featured-cases.mjs";
import { paperTrackingRoutes } from "./paper-tracking-routes.mjs";
import { startPaperTrackingScheduler } from "./paper-tracking-scheduler.mjs";
import { literatureRoutes } from "./literature.mjs";
import { storageAccess, storageSettings } from "./storage.mjs";
import { researchLimit } from "./research-limits.mjs";
import {
  localize,
  normalizeLocale,
  parseLocaleTag,
  requestLocale,
  runWithRequestLocale,
} from "./i18n.mjs";
import { leaseRuntime, personalRuntimeTunnel } from "./runtime-pool.mjs";
import { createHash } from "node:crypto";
import http from "node:http";
import { readFile, stat } from "node:fs/promises";
import { resolve, extname, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { WebSocketServer } from "ws";
import { createPool, transaction } from "./db.mjs";
import {
  check,
  HttpError,
  id,
  token,
  hash,
  text,
  email,
  passwordHash,
  verifyPassword,
  cookie,
  cookieName,
  DEFAULT_SESSION_ABSOLUTE_TTL,
  DEFAULT_SESSION_IDLE_TTL,
  sessionCookie,
  sessionRenewal,
  hostWorkspace,
  workspaceOrigin,
  workspaceEntryOrigin,
  sameOrigin,
  browserSessionOrigin,
  permitted,
  secretEqual,
  pkce,
} from "./security.mjs";
import { Tunnel, body } from "./tunnel.mjs";

import {
  audit,
  configuration,
  inlineScriptHashes,
  input,
  json,
  portalAssets,
  publicDir,
} from "./server-config.mjs";
import { SECURITY_HEADERS } from "./security.mjs";
export { configuration };

export async function createPlatform(
  config,
  pool = createPool(config.database),
) {
  config.tokenQuota ||= { enabled: false, monthlyTokens: 2000000 };
  if (config.tokenQuota.enabled)
    await loadQuotaModels(config.tokenQuota.modelsFile, { allowEmpty: true });
  const quota = tokenQuotas(pool, config.tokenQuota.monthlyTokens);
  const quotaRoutes = tokenQuotaRoutes({ config, pool, quota, input, json });
  const gateway = modelGateway({
    pool,
    quota,
    settings: config.tokenQuota,
    limit,
  });
  const tunnels = new Map();
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 12 * 1024 * 1024,
    perMessageDeflate: false,
  });
  async function limit(key, maximum, seconds, locale = "en") {
    const { rows } = await pool.query(
      `INSERT INTO auth_limits(key,attempts,expires_at) VALUES($1,1,now()+$2*interval '1 second')
      ON CONFLICT(key) DO UPDATE SET attempts=CASE WHEN auth_limits.expires_at<now() THEN 1 ELSE auth_limits.attempts+1 END,
      expires_at=CASE WHEN auth_limits.expires_at<now() THEN now()+$2*interval '1 second' ELSE auth_limits.expires_at END RETURNING attempts`,
      [key, seconds],
    );
    check(
      rows[0].attempts <= maximum,
      429,
      localize(
        locale,
        "Too many requests. Please try again later.",
        "请求过于频繁，请稍后再试",
      ),
    );
  }
  async function session(req, res = null) {
    const rawToken = cookie(req, cookieName(config.secure));
    const digest = hash(rawToken);
    const { rows } = await pool.query(
      `SELECT s.*,u.email,u.name,u.is_admin,u.locale,
      p.expires_at AS parent_expires_at,p.max_expires_at AS parent_max_expires_at,p.created_at AS parent_created_at,
      now() AS db_now
      FROM platform_sessions s JOIN platform_users u ON u.id=s.user_id
      LEFT JOIN platform_sessions p ON p.token_hash=s.parent_hash
      WHERE s.token_hash=$1 AND s.host=$2 AND s.expires_at>now() AND NOT u.disabled
      AND (s.parent_hash IS NULL OR p.expires_at>now())`,
      [digest, req.headers.host],
    );
    const current = rows[0];
    check(
      current,
      401,
      localize(requestLocale(req), "Please sign in to continue.", "请先登录"),
    );
    const renewal = sessionRenewal(
      current,
      config.sessionIdleTtl,
      config.sessionAbsoluteTtl,
    );
    if (renewal.renew || renewal.renewParent) {
      if (renewal.renew) {
        await pool.query(
          `UPDATE platform_sessions
          SET expires_at=LEAST(COALESCE(max_expires_at,created_at+$3*interval '1 second'),now()+$2*interval '1 second')
          WHERE token_hash=$1 AND expires_at>now()`,
          [digest, config.sessionIdleTtl, config.sessionAbsoluteTtl],
        );
      }
      if (renewal.renewParent && current.parent_hash) {
        await pool.query(
          `UPDATE platform_sessions
          SET expires_at=LEAST(COALESCE(max_expires_at,created_at+$3*interval '1 second'),now()+$2*interval '1 second')
          WHERE token_hash=$1 AND expires_at>now()`,
          [
            current.parent_hash,
            config.sessionIdleTtl,
            config.sessionAbsoluteTtl,
          ],
        );
      }
      if (
        renewal.renew &&
        res &&
        !res.headersSent &&
        typeof res.setHeader === "function" &&
        req.method !== "OPTIONS"
      ) {
        res.setHeader(
          "set-cookie",
          sessionCookie(rawToken, config.secure, renewal.nextMaxAge),
        );
      }
    }
    return current;
  }
  // Private research access is determined only by immutable user identity.
  // Legacy membership rows are retained for rollback, but never grant access.
  async function spaceOwner(user, workspace, db = pool, locale = "en") {
    check(
      /^[0-9a-f-]{36}$/.test(workspace),
      404,
      localize(locale, "Workspace not found.", "工作空间不存在"),
    );
    const { rows } = await db.query(
      "SELECT id FROM workspaces WHERE id=$1 AND created_by=$2",
      [workspace, user],
    );
    check(
      rows.length,
      404,
      localize(locale, "Workspace not found.", "工作空间不存在"),
    );
  }
  async function access(req, workspace, websocket = false, res = null) {
    const s = await session(req, res);
    await spaceOwner(s.user_id, workspace, pool, requestLocale(req, s));
    const url = new URL(req.url, config.origin);
    check(
      permitted(req.method, url.pathname),
      403,
      localize(
        requestLocale(req),
        "This action is not allowed through the research gateway.",
        "此操作不允许通过科研网关访问",
      ),
    );
    if (
      config.opencodeConfigFile &&
      /^\/api\/local-models(?:\/|$)/.test(url.pathname) &&
      !["GET", "HEAD"].includes(req.method)
    )
      check(
        s.is_admin,
        403,
        localize(
          requestLocale(req),
          "Only system administrators can configure AI models.",
          "仅系统管理员可配置 AI 模型",
        ),
      );
    if (websocket || !["GET", "HEAD"].includes(req.method))
      sameOrigin(req, workspaceOrigin(config, workspace));
    return { s };
  }
  async function personalAccess(req, websocket = false, res = null) {
    const s = await session(req, res);
    const { rows } = await pool.query(
      "SELECT workspace_id FROM personal_spaces WHERE user_id=$1",
      [s.user_id],
    );
    check(
      rows.length,
      409,
      localize(
        requestLocale(req),
        "Personal space is being prepared. Refresh the page and try again.",
        "个人空间正在准备，请刷新页面",
      ),
    );
    const workspace = rows[0].workspace_id;
    await spaceOwner(s.user_id, workspace, pool, requestLocale(req, s));
    const path = new URL(req.url, config.origin).pathname;
    check(
      permitted(req.method, path),
      403,
      localize(
        requestLocale(req),
        "This action is not allowed through the research gateway.",
        "此操作不允许通过科研网关访问",
      ),
    );
    if (
      config.opencodeConfigFile &&
      /^\/api\/local-models(?:\/|$)/.test(path) &&
      !["GET", "HEAD"].includes(req.method)
    )
      check(
        s.is_admin,
        403,
        localize(
          requestLocale(req),
          "Only system administrators can configure AI models.",
          "仅系统管理员可配置 AI 模型",
        ),
      );
    if (websocket || !["GET", "HEAD"].includes(req.method))
      sameOrigin(req, config.origin.origin);
    return { s, workspace };
  }
  // Keep the browser connected to the gateway while compute is absent. This
  // stream owns no compute lease and never wakes an idle container by itself.
  function pendingEvents(
    req,
    res,
    workspace,
    /** @type {() => Promise<unknown>} */
    authorize = () => personalAccess(req),
  ) {
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-store",
      "x-accel-buffering": "no",
    });
    res.write(": connected\n\n");
    let pending = false;
    const timer = setInterval(async () => {
      if (pending || res.destroyed || res.writableEnded) return;
      pending = true;
      try {
        await authorize();
        const { rows } = await pool.query(
          "SELECT status,desired FROM workspace_runtimes WHERE workspace_id=$1",
          [workspace],
        );
        if (
          rows[0]?.desired === "deleted" ||
          rows[0]?.status === "failed" ||
          (rows[0]?.status === "ready" && tunnels.has(workspace))
        )
          res.end();
        else res.write(": keepalive\n\n");
      } catch {
        res.end();
      } finally {
        pending = false;
      }
    }, 5000);
    timer.unref();
    res.once("close", () => clearInterval(timer));
  }
  async function newSession(db, user, host, parent = null) {
    const secret = token();
    if (parent) {
      await db.query(
        `INSERT INTO platform_sessions(token_hash,user_id,host,parent_hash,expires_at,max_expires_at)
        SELECT $1,$2,$3,$4,
        LEAST(COALESCE(p.max_expires_at,p.created_at+$6*interval '1 second'),now()+$5*interval '1 second'),
        COALESCE(p.max_expires_at,p.created_at+$6*interval '1 second')
        FROM platform_sessions p WHERE p.token_hash=$4`,
        [
          hash(secret),
          user,
          host,
          parent,
          config.sessionIdleTtl,
          config.sessionAbsoluteTtl,
        ],
      );
    } else {
      await db.query(
        `INSERT INTO platform_sessions(token_hash,user_id,host,parent_hash,expires_at,max_expires_at)
        VALUES($1,$2,$3,NULL,now()+$4*interval '1 second',now()+$5*interval '1 second')`,
        [
          hash(secret),
          user,
          host,
          config.sessionIdleTtl,
          config.sessionAbsoluteTtl,
        ],
      );
    }
    return secret;
  }
  function deepLiteratureRedirect() {
    check(config.deepLiterature, 404, "Deep Literature SSO is disabled");
    return `${config.deepLiterature.origin}${config.deepLiterature.path || ""}/api/auth/openresearch/callback`;
  }
  async function authorizeDeepLiterature(req, res, s, workspace = null) {
    if (config.researchOwnerEmail && !config.privateSpaces)
      check(
        s.email === config.researchOwnerEmail,
        403,
        localize(
          requestLocale(req),
          "This account cannot access this literature portal.",
          "该账号无权访问此文献入口",
        ),
      );
    await limit(`sso-authorize:${s.user_id}`, 120, 60, requestLocale(req, s));
    const url = new URL(req.url, config.origin);
    check(url.searchParams.get("client_id") === "deeplit", 400);
    const redirectUri = url.searchParams.get("redirect_uri") || "";
    check(
      redirectUri === deepLiteratureRedirect(),
      400,
      "Invalid redirect URI",
    );
    const state = url.searchParams.get("state") || "";
    const challenge = url.searchParams.get("code_challenge") || "";
    check(/^[A-Za-z0-9_-]{43}$/.test(state), 400, "Invalid state");
    check(/^[A-Za-z0-9_-]{43}$/.test(challenge), 400, "Invalid PKCE challenge");
    check(url.searchParams.get("code_challenge_method") === "S256", 400);
    const code = token();
    const root = s.parent_hash || s.token_hash;
    await pool.query(
      `INSERT INTO sso_authorization_codes(token_hash,root_session_hash,user_id,workspace_id,redirect_uri,code_challenge,state,expires_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,now()+interval '60 seconds')`,
      [hash(code), root, s.user_id, workspace, redirectUri, challenge, state],
    );
    await audit(pool, s.user_id, workspace, "sso.authorize", "deeplit");
    const destination = new URL(redirectUri);
    destination.searchParams.set("code", code);
    destination.searchParams.set("state", state);
    res.writeHead(303, { location: destination.href });
    res.end();
  }
  function requireSsoService(req) {
    check(config.deepLiterature, 404, "Deep Literature SSO is disabled");
    check(
      secretEqual(
        req.headers["x-sso-client-secret"],
        config.deepLiterature.secret,
      ),
      401,
      "Invalid client credentials",
    );
  }
  async function ssoIdentity(grantId, subject) {
    const { rows } = await pool.query(
      `SELECT g.id,g.user_id,g.workspace_id,g.expires_at,u.name,u.email
       FROM sso_grants g JOIN platform_sessions s ON s.token_hash=g.root_session_hash
       JOIN platform_users u ON u.id=g.user_id
       LEFT JOIN workspaces w ON w.id=g.workspace_id AND w.created_by=g.user_id
       WHERE g.id=$1 AND g.user_id=$2 AND g.expires_at>now() AND s.expires_at>now()
       AND NOT u.disabled AND (g.workspace_id IS NULL OR w.id IS NOT NULL)`,
      [grantId, subject],
    );
    check(rows[0], 401, "SSO session expired");
    const row = rows[0];
    return {
      issuer: "openresearch",
      audience: "deeplit",
      subject: row.user_id,
      name: row.name,
      email: row.email,
      sessionId: row.id,
      workspaceId: row.workspace_id,
      expiresAt: new Date(row.expires_at).toISOString(),
      requestId: null,
    };
  }
  async function staticFile(res, directory, pathname, locale = "en") {
    check(!pathname.includes("\\") && !pathname.includes("\0"), 400);
    const path = resolve(directory, `.${pathname}`);
    check(path === directory || path.startsWith(directory + sep), 404);
    let file = path;
    try {
      if (!(await stat(file)).isFile()) file = resolve(directory, "index.html");
    } catch {
      if (extname(pathname))
        throw new HttpError(
          404,
          localize(locale, "File not found.", "文件不存在"),
        );
      file = resolve(directory, "index.html");
    }
    const types = {
      ".html": "text/html; charset=utf-8",
      ".js": "application/javascript",
      ".mjs": "application/javascript",
      ".css": "text/css",
      ".json": "application/json; charset=utf-8",
      ".svg": "image/svg+xml",
      ".png": "image/png",
      ".webp": "image/webp",
      ".ico": "image/x-icon",
      ".woff": "font/woff",
      ".woff2": "font/woff2",
      ".ttf": "font/ttf",
      ".wasm": "application/wasm",
    };
    const bytes = await readFile(file);
    const headers = {
      ...SECURITY_HEADERS,
      "content-type": types[extname(file)] || "application/octet-stream",
    };
    if (directory === config.ui && extname(file) === ".html") {
      headers["content-security-policy"] = contentSecurityPolicy(
        ["'self'", ...inlineScriptHashes(bytes.toString("utf8"))],
        "'self'",
      );
    }
    res.writeHead(200, headers);
    res.end(bytes);
  }
  const accounts = accountRoutes({
    config,
    pool,
    limit,
    input,
    json,
    audit,
    tunnels,
  });
  const featuredCases = featuredCaseRoutes({
    config,
    pool,
    session,
    json,
    audit,
    limit,
  });
  const literature = literatureRoutes({
    config,
    pool,
    session,
    quota,
    limit,
    json,
  });
  const paperTracking = paperTrackingRoutes({
    config,
    pool,
    json,
    limit,
  });
  const paperTrackingScheduler = startPaperTrackingScheduler({
    pool,
    getAiClient: paperTracking.getAiClient,
  });
  const localClient = localClientRoutes({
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
  });
  const clientReleases = clientReleaseRoutes({ config });
  const modelSettings = config.tokenQuota.enabled
    ? quotaModelSettings(config.tokenQuota.modelsFile)
    : opencodeSettings(config.opencodeConfigFile, config.opencodeAdminUrl);
  async function changePassword(req, res, s) {
    const b = await input(req);
    await limit(`password:${s.user_id}`, 5, 900, requestLocale(req, s));
    const next = await passwordHash(b.password);
    const revoked = await transaction(pool, async (db) => {
      const user = await db.query(
        "SELECT password_hash FROM platform_users WHERE id=$1 AND NOT disabled FOR UPDATE",
        [s.user_id],
      );
      check(
        user.rows[0] &&
          (await verifyPassword(b.current, user.rows[0].password_hash)),
        403,
        localize(
          requestLocale(req),
          "Current password is incorrect.",
          "当前密码错误",
        ),
      );
      const sessions = await db.query(
        "SELECT token_hash FROM platform_sessions WHERE user_id=$1",
        [s.user_id],
      );
      await db.query(
        "UPDATE platform_users SET password_hash=$2,password_version=password_version+1 WHERE id=$1",
        [s.user_id, next],
      );
      await db.query("DELETE FROM platform_sessions WHERE user_id=$1", [
        s.user_id,
      ]);
      await db.query("DELETE FROM password_reset_tokens WHERE user_id=$1", [
        s.user_id,
      ]);
      await db.query("DELETE FROM local_client_tokens WHERE user_id=$1", [
        s.user_id,
      ]);
      await audit(db, s.user_id, null, "password.change");
      return sessions.rows;
    });
    for (const tunnel of tunnels.values())
      for (const row of revoked) tunnel.revokeSession(row.token_hash);
    res.setHeader("set-cookie", sessionCookie("", config.secure, 0));
    return json(res, { ok: true });
  }
  async function handleAdminOpencode(req, res, s) {
    check(
      s.is_admin,
      403,
      localize(
        requestLocale(req),
        "Only system administrators can configure AI models.",
        "仅系统管理员可配置 AI 模型",
      ),
    );
    check(["GET", "POST"].includes(req.method), 405);
    if (req.method === "GET") return json(res, await modelSettings.read());
    const settings = await input(req);
    check(
      settings.action === undefined ||
        (config.tokenQuota.enabled
          ? [
              "remove",
              "default",
              "connectProvider",
              "disconnectProvider",
              "probeModels",
              "setOpenCodeFreeModels",
              "probeOpenCodeFreeModels",
              "setDiscoverDefaultModel",
            ]
          : ["disconnect", "verify"]
        ).includes(settings.action),
      400,
      localize(
        requestLocale(req),
        "Unsupported model configuration action.",
        "不支持的模型配置操作",
      ),
    );
    const disconnect = settings.action === "disconnect";
    const verify = settings.action === "verify";
    if (
      verify ||
      settings.action === "probeModels" ||
      settings.action === "probeOpenCodeFreeModels"
    )
      await limit(`model-verify:${s.user_id}`, 12, 60, requestLocale(req, s));
    const saved = await modelSettings[
      config.tokenQuota.enabled
        ? settings.action || "save"
        : verify
          ? "verify"
          : disconnect
            ? "disconnect"
            : "save"
    ](settings, async () => {
      await audit(
        pool,
        s.user_id,
        null,
        config.tokenQuota.enabled
          ? `quota.model.${settings.action || "save"}`
          : verify
            ? "opencode.model.verify"
            : disconnect
              ? "opencode.provider.disconnect"
              : "opencode.config.update",
        config.tokenQuota.enabled
          ? settings.id ||
              settings.providerId ||
              (settings.action === "setDiscoverDefaultModel"
                ? settings.model || "default"
                : settings.action === "setOpenCodeFreeModels" ||
                    settings.action === "probeOpenCodeFreeModels"
                  ? "opencode"
                  : undefined)
          : settings.providerId,
      );
    });
    if (
      config.tokenQuota.enabled &&
      !["probeModels", "probeOpenCodeFreeModels"].includes(settings.action)
    ) {
      for (const tunnel of tunnels.values()) {
        tunnel.notify({ type: "sync-model-config" });
      }
    }
    return json(res, saved);
  }
  async function handleLocalClientAdmin(req, res, path) {
    const prefix = "/api/platform/local-client/admin/";
    if (!path.startsWith(prefix)) return false;
    res.setHeader("cache-control", "private, no-store");
    const identity = await localClient.authenticateBearer(req);
    check(
      identity.is_admin,
      403,
      localize(
        requestLocale(req),
        "Administrator access required.",
        "仅系统管理员可访问系统管理",
      ),
    );
    await limit(
      `admin-users:${identity.user_id}`,
      180,
      60,
      requestLocale(req, identity),
    );
    const mappedPath = `/api/platform/admin/${path.slice(prefix.length)}`;
    if (await quotaRoutes(req, res, mappedPath, identity, null)) return true;
    if (mappedPath === "/api/platform/admin/opencode") {
      await handleAdminOpencode(req, res, identity);
      return true;
    }
    if (await accounts.admin(req, res, mappedPath, identity)) return true;
    throw new HttpError(
      404,
      localize(
        requestLocale(req),
        "Admin endpoint not found.",
        "管理接口不存在",
      ),
    );
  }
  async function accountBrowserRequests(
    req,
    res,
    origin,
    currentSession = null,
  ) {
    browserSessionOrigin(req, origin);
    res.setHeader("access-control-allow-origin", origin);
    res.setHeader("access-control-allow-credentials", "true");
    res.setHeader("vary", "Origin");
    if (req.method === "OPTIONS") {
      res.setHeader(
        "access-control-allow-methods",
        "GET, POST, PATCH, DELETE, OPTIONS",
      );
      res.setHeader(
        "access-control-allow-headers",
        "content-type, x-orx-locale",
      );
      res.writeHead(204);
      return res.end();
    }
    const s = currentSession || (await session(req, res));
    await limit(`admin-users:${s.user_id}`, 180, 60, requestLocale(req, s));
    const path = new URL(req.url, config.origin).pathname;
    if (await localClient.handleBrowserPortal(req, res, path, s)) return;
    if (await quotaRoutes(req, res, path, s, origin)) return;
    if (await paperTracking.handleBrowser(req, res, path, s)) return;
    if (path === "/api/platform/me/preferences") {
      check(req.method === "PATCH", 405);
      const b = await input(req);
      const nextLocale = parseLocaleTag(b.locale);
      check(
        nextLocale,
        400,
        localize(
          requestLocale(req, s),
          'Unsupported locale; expected "en" or "zh-CN".',
          "不支持的语言设置，仅支持 en 或 zh-CN。",
        ),
      );
      await pool.query("UPDATE platform_users SET locale=$1 WHERE id=$2", [
        nextLocale,
        s.user_id,
      ]);
      // Tracking runs happen in the background; keep all topics (including paused
      // ones resumed later) in step with the user's interface language.
      await pool.query(
        "UPDATE track_subscriptions SET language=$1 WHERE user_id=$2",
        [nextLocale, s.user_id],
      );
      return json(res, { locale: nextLocale });
    }
    if (path === "/api/platform/password") {
      check(req.method === "POST", 405);
      return await changePassword(req, res, s);
    }
    if (path === "/api/platform/admin/opencode") {
      return await handleAdminOpencode(req, res, s);
    }
    await accounts.admin(req, res, path, s);
  }
  const contentSecurityPolicy = (
    scriptSources = ["'self'"],
    baseUri = "'none'",
  ) =>
    `default-src 'self'; script-src ${scriptSources.join(" ")}; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; frame-src 'self' blob:; object-src 'none'; base-uri ${baseUri}; frame-ancestors 'none'; form-action 'self' ${config.origin.protocol}//*.${config.origin.host}`;
  async function handleRequest(req, res) {
    res.setHeader("cache-control", "no-store");
    res.setHeader("referrer-policy", "no-referrer");
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("content-security-policy", contentSecurityPolicy());
    if (config.secure)
      res.setHeader(
        "strict-transport-security",
        "max-age=31536000; includeSubDomains",
      );
    try {
      const path = new URL(req.url, config.origin).pathname;
      if (await gateway(req, res, path)) return;
      const ssoServicePath = [
        "/api/auth/sso/exchange",
        "/api/auth/sso/session",
        "/api/auth/sso/logout",
      ].includes(path);
      const localDockerHost =
        config.origin.hostname === "localhost" &&
        (req.headers.host ===
          `host.docker.internal:${config.origin.port || "80"}` ||
          req.headers.host === `host.docker.internal:${config.port}`);
      const localDockerSsoBridge =
        ssoServicePath && req.method === "POST" && localDockerHost;
      const requestedWorkspace =
        localDockerSsoBridge || (localDockerHost && path === "/healthz")
          ? null
          : hostWorkspace(config, req.headers.host);
      if (await featuredCases(req, res, path, requestedWorkspace)) return;
      if (await literature(req, res, path, requestedWorkspace)) return;
      if (requestedWorkspace) {
        const workspace = requestedWorkspace;
        if (path === "/_platform/enter" && req.method === "GET")
          return await staticFile(
            res,
            publicDir,
            "/workspace-enter.html",
            requestLocale(req),
          );
        if (path === "/workspace-enter.js" && req.method === "GET")
          return await staticFile(res, publicDir, path, requestLocale(req));
        if (path === "/_platform/enter" && req.method === "POST") {
          workspaceEntryOrigin(req, workspaceOrigin(config, workspace));
          const params = new URLSearchParams(
            (await body(req, 4096)).toString(),
          );
          const secret = await transaction(pool, async (db) => {
            const { rows } = await db.query(
              `DELETE FROM launch_tickets WHERE token_hash=$1 AND workspace_id=$2 AND expires_at>now() RETURNING session_hash`,
              [hash(params.get("ticket") || ""), workspace],
            );
            check(
              rows[0],
              401,
              localize(
                requestLocale(req),
                "Workspace link has expired. Open it again.",
                "工作空间链接已过期，请重新打开",
              ),
            );
            const root = await db.query(
              `SELECT s.* FROM platform_sessions s JOIN platform_users u ON u.id=s.user_id WHERE token_hash=$1 AND expires_at>now() AND NOT u.disabled`,
              [rows[0].session_hash],
            );
            check(
              root.rows[0],
              401,
              localize(
                requestLocale(req),
                "Please sign in again.",
                "请重新登录",
              ),
            );
            await spaceOwner(
              root.rows[0].user_id,
              workspace,
              db,
              requestLocale(req),
            );
            return newSession(
              db,
              root.rows[0].user_id,
              req.headers.host,
              rows[0].session_hash,
            );
          });
          res.writeHead(303, {
            "set-cookie": sessionCookie(
              secret,
              config.secure,
              config.sessionIdleTtl,
            ),
            location: "/projects",
          });
          return res.end();
        }
        const s = await session(req, res);
        await spaceOwner(s.user_id, workspace, pool, requestLocale(req, s));
        if (
          /^\/api\/platform\/(?:token-quota|password|local-nodes|local-client\/devices(?:\/[^/]+)?|history-index(?:\/[^/]+)?|paper-tracking(?:\/.*)?|admin\/(?:token-quotas(?:\/reconcile)?|users(?:\/[0-9a-f-]{36}\/(?:password|role|delete))?|opencode))$/.test(
            path,
          )
        )
          return await accountBrowserRequests(
            req,
            res,
            workspaceOrigin(config, workspace),
            s,
          );
        if (path === "/api/auth/sso/authorize" && req.method === "GET")
          return await authorizeDeepLiterature(req, res, s, workspace);
        if (path === "/_platform/activity" && req.method === "POST") {
          check(config.privateSpaces && config.managed, 404);
          sameOrigin(req, workspaceOrigin(config, workspace));
          await limit(
            `runtime:${workspace}:${s.user_id}`,
            60,
            60,
            requestLocale(req, s),
          );
          const data = await input(req);
          await transaction(pool, async (db) => {
            const prepared = await preparePersonalSpace(
              db,
              s.user_id,
              config.managedCapacity,
              !!data.retry,
            );
            check(prepared === workspace, 403);
          });
          return json(res, { ok: true });
        }
        if (path === "/_platform/context" && req.method === "GET")
          return json(res, {
            workspace,
            online: tunnels.has(workspace),
            portal: config.origin.origin,
            privateSpaces: !!config.privateSpaces,
            storage: storageAccess(config, s, true),
            deepLiteratureUrl:
              config.deepLiterature?.webUrl ||
              config.deepLiterature?.origin ||
              null,
            nativeLiterature: Boolean(config.literatureApi),
            user: {
              id: s.user_id,
              name: s.name,
              email: s.email,
              isAdmin: s.is_admin,
              locale: normalizeLocale(s.locale),
            },
            canAccessResearch: true,
          });
        if (path === "/_platform/logout" && req.method === "POST") {
          sameOrigin(req, workspaceOrigin(config, workspace));
          const root = s.parent_hash || s.token_hash;
          const children = await pool.query(
            "SELECT token_hash FROM platform_sessions WHERE token_hash=$1 OR parent_hash=$1",
            [root],
          );
          await pool.query(
            "DELETE FROM platform_sessions WHERE token_hash=$1",
            [root],
          );
          for (const tunnel of tunnels.values())
            for (const row of children.rows)
              tunnel.revokeSession(row.token_hash);
          res.setHeader("set-cookie", sessionCookie("", config.secure, 0));
          return json(res, { ok: true });
        }
        if (path === "/_orx/runtime" && req.method === "GET")
          return json(res, { kind: "local", version: "platform" });
        // Navigation and model selection are personal preferences, never shared runner state.
        if (
          path === "/api/settings/ui-state" ||
          /^\/api\/projects\/[a-zA-Z0-9_-]+\/ui-state$/.test(path)
        ) {
          check(["GET", "POST"].includes(req.method), 405);
          const global = path === "/api/settings/ui-state";
          if (req.method === "POST") {
            sameOrigin(req, workspaceOrigin(config, workspace));
            const data = await input(req);
            check(data && typeof data === "object" && !Array.isArray(data));
            if (global) {
              check(
                Object.keys(data).every((key) =>
                  [
                    "workspace",
                    "tourCompleted",
                    "preferredAgent",
                    "discoverModel",
                  ].includes(key),
                ),
              );
              if (Object.prototype.hasOwnProperty.call(data, "discoverModel"))
                data.discoverModel = normalizeDiscoverModelPreference(
                  data.discoverModel,
                );
            }
            await pool.query(
              `INSERT INTO workspace_preferences VALUES($1,$2,$3,$4) ON CONFLICT(workspace_id,user_id,key) DO UPDATE SET data=CASE WHEN $5 THEN workspace_preferences.data || excluded.data ELSE excluded.data END`,
              [workspace, s.user_id, path, JSON.stringify(data), global],
            );
          }
          const result = await pool.query(
            "SELECT data FROM workspace_preferences WHERE workspace_id=$1 AND user_id=$2 AND key=$3",
            [workspace, s.user_id, path],
          );
          return json(
            res,
            global
              ? {
                  workspace: null,
                  onboardingCompleted: true,
                  tourCompleted: false,
                  preferredAgent: null,
                  discoverModel: null,
                  ...result.rows[0]?.data,
                }
              : result.rows[0]?.data || null,
          );
        }
        if (path.startsWith("/api/")) {
          await access(req, workspace, false, res);
          let tunnel;
          if (config.privateSpaces && config.managed) {
            try {
              tunnel = await personalRuntimeTunnel(
                pool,
                workspace,
                tunnels,
                res,
                !["GET", "HEAD"].includes(req.method),
                path === "/api/events",
              );
            } catch (error) {
              if (
                error.runtimePending &&
                path === "/api/events" &&
                req.method === "GET"
              )
                return pendingEvents(req, res, workspace, () =>
                  access(req, workspace),
                );
              throw error;
            }
          } else {
            tunnel = tunnels.get(workspace);
            check(
              tunnel,
              503,
              localize(
                requestLocale(req),
                "The executor is offline. Contact the workspace administrator.",
                "执行器离线，请联系工作空间管理员",
              ),
            );
            if (path !== "/api/events")
              await leaseRuntime(
                pool,
                workspace,
                res,
                !["GET", "HEAD"].includes(req.method),
              );
          }
          const policy = researchLimit(req.method, path);
          await limit(
            `api-${policy.bucket}:${workspace}:${s.user_id}`,
            policy.maximum,
            60,
            requestLocale(req, s),
          );
          if (!["GET", "HEAD"].includes(req.method))
            await audit(
              pool,
              s.user_id,
              workspace,
              `research.${req.method}`,
              path,
            );
          await tunnel.http(req, res, s.token_hash, () =>
            access(req, workspace),
          );
          return;
        }
        check(req.method === "GET" || req.method === "HEAD", 405);
        return await staticFile(res, config.ui, path, requestLocale(req));
      }
      // The shared UI never chooses a tenant: the authenticated user selects it.
      if (
        config.sharedOriginSpaces &&
        path.startsWith("/api/") &&
        !path.startsWith("/api/platform/") &&
        !path.startsWith("/api/auth/")
      ) {
        const { s, workspace } = await personalAccess(req, false, res);
        let tunnel;
        try {
          tunnel = await personalRuntimeTunnel(
            pool,
            workspace,
            tunnels,
            res,
            !["GET", "HEAD"].includes(req.method),
            path === "/api/events",
          );
        } catch (error) {
          if (
            error.runtimePending &&
            path === "/api/events" &&
            req.method === "GET"
          )
            return pendingEvents(req, res, workspace);
          throw error;
        }
        const policy = researchLimit(req.method, path);
        await limit(
          `api-${policy.bucket}:${workspace}:${s.user_id}`,
          policy.maximum,
          60,
          requestLocale(req, s),
        );
        if (!["GET", "HEAD"].includes(req.method))
          await audit(
            pool,
            s.user_id,
            workspace,
            `research.${req.method}`,
            path,
          );
        return await tunnel.http(req, res, s.token_hash, () =>
          personalAccess(req),
        );
      }
      if (path === "/healthz") {
        await pool.query("SELECT 1");
        return json(res, { ok: true });
      }
      if (path === "/api/auth/sso/authorize" && req.method === "GET") {
        const s = await session(req, res);
        return await authorizeDeepLiterature(req, res, s);
      }
      if (
        [
          "/api/auth/sso/exchange",
          "/api/auth/sso/session",
          "/api/auth/sso/logout",
        ].includes(path) &&
        req.method === "POST"
      ) {
        requireSsoService(req);
        await limit(
          `sso-service:${path}:${hash(req.socket.remoteAddress || "")}`,
          path === "/api/auth/sso/session" ? 6000 : 300,
          60,
          requestLocale(req),
        );
        const b = await input(req);
        if (path === "/api/auth/sso/exchange") {
          check(/^[A-Za-z0-9_-]{43}$/.test(b.code || ""), 401);
          check(/^[A-Za-z0-9_-]{43}$/.test(b.verifier || ""), 401);
          check(b.redirectUri === deepLiteratureRedirect(), 401);
          const grant = id();
          // Consume before validation so a bad verifier cannot be retried online.
          const consumed = await pool.query(
            `DELETE FROM sso_authorization_codes
             WHERE token_hash=$1 AND expires_at>now()
             RETURNING *`,
            [hash(b.code)],
          );
          const issued = consumed.rows[0];
          check(issued, 401, "Authorization code expired");
          check(
            issued.redirect_uri === b.redirectUri &&
              pkce(b.verifier) === issued.code_challenge,
            401,
            "Invalid authorization code",
          );
          const inserted = await pool.query(
            `INSERT INTO sso_grants(id,client,root_session_hash,user_id,workspace_id,expires_at)
             SELECT $1,'deeplit',$2,$3,$4,LEAST(expires_at,now()+$5*interval '1 second')
             FROM platform_sessions WHERE token_hash=$2 AND expires_at>now()
             RETURNING expires_at`,
            [
              grant,
              issued.root_session_hash,
              issued.user_id,
              issued.workspace_id,
              config.sessionIdleTtl,
            ],
          );
          check(inserted.rows[0], 401, "Platform session expired");
          const identity = await ssoIdentity(grant, issued.user_id);
          identity.requestId = issued.state;
          return json(res, { code: 200, data: identity });
        }
        check(/^[0-9a-f-]{36}$/.test(b.subject || ""), 401);
        check(/^[0-9a-f-]{36}$/.test(b.sessionId || ""), 401);
        if (path === "/api/auth/sso/session")
          return json(res, {
            code: 200,
            data: await ssoIdentity(b.sessionId, b.subject),
          });
        const grant = await pool.query(
          "SELECT root_session_hash FROM sso_grants WHERE id=$1 AND user_id=$2",
          [b.sessionId, b.subject],
        );
        check(grant.rows[0], 401, "SSO session expired");
        const children = await pool.query(
          "SELECT token_hash FROM platform_sessions WHERE token_hash=$1 OR parent_hash=$1",
          [grant.rows[0].root_session_hash],
        );
        await pool.query("DELETE FROM platform_sessions WHERE token_hash=$1", [
          grant.rows[0].root_session_hash,
        ]);
        for (const tunnel of tunnels.values())
          for (const row of children.rows) tunnel.revokeSession(row.token_hash);
        return json(res, { code: 200, data: { ok: true } });
      }
      const hasBearerAuth = /^bearer\s+/i.test(
        String(req.headers.authorization || "").trim(),
      );
      if (
        /^\/api\/platform\/(?:me\/preferences|token-quota|password|local-nodes|local-client\/devices(?:\/[^/]+)?|history-index(?:\/[^/]+)?|paper-tracking(?:\/.*)?|admin\/(?:token-quotas(?:\/reconcile)?|users(?:\/[0-9a-f-]{36}\/(?:password|role|delete))?|opencode))$/.test(
          path,
        ) &&
        !(
          hasBearerAuth &&
          /^\/api\/platform\/local-client\/devices(?:\/[^/]+)?$/.test(path)
        )
      ) {
        const origin =
          !req.headers.origin || req.headers.origin === config.origin.origin
            ? config.origin.origin
            : config.appOrigin;
        return await accountBrowserRequests(req, res, origin);
      }
      const browserSessionPath = [
        "/api/platform/catalog-session",
        "/api/platform/browser-session",
        "/api/platform/browser-logout",
        "/api/platform/local-client/token",
      ].includes(path);
      if (browserSessionPath) {
        browserSessionOrigin(req, config.appOrigin);
        res.setHeader("access-control-allow-origin", config.appOrigin);
        res.setHeader("access-control-allow-credentials", "true");
        res.setHeader("vary", "Origin");
        if (req.method === "OPTIONS") {
          res.setHeader(
            "access-control-allow-methods",
            "GET, POST, DELETE, OPTIONS",
          );
          res.setHeader(
            "access-control-allow-headers",
            "content-type, x-orx-locale",
          );
          res.writeHead(204);
          return res.end();
        }
        const s = await session(req, res);
        if (await localClient.handleBrowserSessionLocalToken(req, res, path, s))
          return;
        if (
          [
            "/api/platform/browser-session",
            "/api/platform/catalog-session",
          ].includes(path) &&
          req.method === "GET"
        ) {
          const canAccessResearch =
            !!config.sharedOriginSpaces ||
            !config.researchOwnerEmail ||
            s.email === config.researchOwnerEmail;
          if (path === "/api/platform/browser-session")
            check(
              canAccessResearch,
              403,
              localize(
                requestLocale(req),
                "This account cannot access this research space.",
                "该账号无权访问此研究空间",
              ),
            );
          return json(res, {
            user: {
              id: s.user_id,
              email: s.email,
              name: s.name,
              isAdmin: s.is_admin,
              locale: normalizeLocale(s.locale),
            },
            canAccessResearch,
            privateResearch: !!config.sharedOriginSpaces,
            storage: storageAccess(config, s),
            deepLiteratureUrl:
              config.deepLiterature?.webUrl ||
              config.deepLiterature?.origin ||
              null,
            nativeLiterature: Boolean(config.literatureApi),
          });
        }
        if (path === "/api/platform/browser-logout" && req.method === "POST") {
          const children = await pool.query(
            "SELECT token_hash FROM platform_sessions WHERE token_hash=$1 OR parent_hash=$1",
            [s.token_hash],
          );
          await pool.query(
            "DELETE FROM platform_sessions WHERE token_hash=$1",
            [s.token_hash],
          );
          for (const tunnel of tunnels.values())
            for (const row of children.rows)
              tunnel.revokeSession(row.token_hash);
          res.setHeader("set-cookie", sessionCookie("", config.secure, 0));
          return json(res, { ok: true });
        }
        throw new HttpError(
          405,
          localize(
            requestLocale(req),
            "Unsupported operation.",
            "不支持的操作",
          ),
        );
      }
      if (
        config.sharedOriginSpaces &&
        path === "/_orx/runtime" &&
        req.method === "GET"
      )
        return json(res, {
          kind: "local",
          version: "platform",
          accountUrl: config.origin.origin,
        });
      if (await localClient.handleDirect(req, res, path)) return;
      if (
        await featuredCases.localClient(
          req,
          res,
          path,
          localClient.authenticateBearer,
        )
      )
        return;
      if (
        await literature.localClient(
          req,
          res,
          path,
          localClient.authenticateBearer,
        )
      )
        return;
      if (
        await paperTracking.handleLocalClient(
          req,
          res,
          path,
          localClient.authenticateBearer,
        )
      )
        return;
      if (
        await featuredCases.localClientAdmin(
          req,
          res,
          path,
          localClient.authenticateBearer,
        )
      )
        return;
      if (await handleLocalClientAdmin(req, res, path)) return;
      if (await clientReleases.handlePublic(req, res, path)) return;
      if (!path.startsWith("/api/platform/")) {
        check(req.method === "GET" || req.method === "HEAD", 405);
        if (config.sharedOriginSpaces) {
          if (portalAssets.has(path))
            return await staticFile(
              res,
              publicDir,
              path === "/_account/login" ? "/" : path,
              requestLocale(req),
            );
          check(
            !path.startsWith("/api/"),
            404,
            localize(requestLocale(req), "Endpoint not found.", "接口不存在"),
          );
          return await staticFile(res, config.ui, path, requestLocale(req));
        }
        if (config.privateSpaces && path === "/projects") {
          res.writeHead(303, { location: "/" });
          return res.end();
        }
        return await staticFile(res, publicDir, path, requestLocale(req));
      }
      if (!["GET", "HEAD"].includes(req.method))
        sameOrigin(req, config.origin.origin);
      if (await accounts.public(req, res, path)) return;
      if (path === "/api/platform/login" && req.method === "POST") {
        await limit(
          `login-ip:${hash(req.socket.remoteAddress || "")}`,
          40,
          900,
          requestLocale(req),
        );
        const b = await input(req);
        const address = email(b.email);
        await limit(
          `login-email:${hash(address)}`,
          10,
          900,
          requestLocale(req),
        );
        const secret = await transaction(pool, async (db) => {
          // Serialize authentication with password reset/change for this user.
          const { rows } = await db.query(
            "SELECT * FROM platform_users WHERE email=$1 FOR UPDATE",
            [address],
          );
          const valid = await verifyPassword(
            b.password,
            rows[0]?.password_hash,
          );
          check(
            valid && !rows[0].disabled,
            401,
            localize(
              requestLocale(req),
              "Incorrect email or password.",
              "邮箱或密码错误",
            ),
          );
          const secret = await newSession(db, rows[0].id, req.headers.host);
          await db.query(
            "UPDATE platform_users SET last_login_at=now() WHERE id=$1",
            [rows[0].id],
          );
          await audit(db, rows[0].id, null, "login");
          return secret;
        });
        res.setHeader(
          "set-cookie",
          sessionCookie(secret, config.secure, config.sessionIdleTtl),
        );
        return json(res, { ok: true });
      }
      if (path === "/api/platform/register" && req.method === "POST") {
        await limit(
          `register-ip:${hash(req.socket.remoteAddress || "")}`,
          120,
          3600,
          requestLocale(req),
        );
        const b = await input(req);
        const address = email(b.email);
        const name = text(b.name);
        const encoded = await passwordHash(b.password);
        const user = id();
        let secret;
        try {
          secret = await transaction(pool, async (db) => {
            const initialLocale = requestLocale(req);
            await db.query(
              "INSERT INTO platform_users(id,email,name,password_hash,locale,last_login_at) VALUES($1,$2,$3,$4,$5,now())",
              [user, address, name, encoded, initialLocale],
            );
            await ensurePersonalSpace(db, user);
            if (config.tokenQuota.enabled)
              await ensureTokenQuota(db, user, config.tokenQuota.monthlyTokens);
            const created = await newSession(db, user, req.headers.host);
            await audit(db, user, null, "account.register");
            return created;
          });
        } catch (error) {
          if (error.code === "23505")
            throw new HttpError(
              409,
              localize(
                requestLocale(req),
                "This email is already registered. Please sign in instead.",
                "该邮箱已注册，请直接登录",
              ),
            );
          throw error;
        }
        res.setHeader(
          "set-cookie",
          sessionCookie(secret, config.secure, config.sessionIdleTtl),
        );
        return json(res, { ok: true }, 201);
      }
      if (path === "/api/platform/invites/accept")
        throw new HttpError(
          404,
          localize(
            requestLocale(req),
            "Team invitations have been removed.",
            "团队邀请功能已移除",
          ),
        );
      const s = await session(req, res);
      await limit(`portal:${s.user_id}`, 180, 60, requestLocale(req, s));
      if (path === "/api/platform/storage") {
        check(
          req.method === "GET",
          405,
          localize(
            requestLocale(req),
            "Server storage is read-only.",
            "服务器存储仅支持查看",
          ),
        );
        return json(res, await storageSettings(config, s));
      }
      if (await quotaRoutes(req, res, path, s)) return;
      if (await accounts.admin(req, res, path, s)) return;
      if (path === "/api/platform/capabilities" && req.method === "GET")
        return json(res, {
          privateSpaces: !!config.privateSpaces,
          sharedOriginSpaces: !!config.sharedOriginSpaces,
          deepLiteratureUrl:
            config.deepLiterature?.webUrl ||
            config.deepLiterature?.origin ||
            null,
          openResearchAppUrl: `${config.appEntry || config.appOrigin}/projects`,
        });
      if (path === "/api/platform/me" && req.method === "GET")
        return json(res, {
          id: s.user_id,
          email: s.email,
          name: s.name,
          isAdmin: s.is_admin,
          locale: normalizeLocale(s.locale),
        });
      if (path === "/api/platform/personal-space") {
        check(
          config.privateSpaces && config.managed,
          409,
          localize(
            requestLocale(req),
            "Managed private spaces are not enabled.",
            "私人托管空间未启用",
          ),
        );
        check(["GET", "POST"].includes(req.method), 405);
        const retry =
          req.method === "POST" && req.headers["content-type"]
            ? !!(await input(req)).retry
            : false;
        const workspace = await transaction(pool, async (db) => {
          if (req.method === "POST")
            return preparePersonalSpace(
              db,
              s.user_id,
              config.managedCapacity || 4,
              retry,
            );
          await db.query(
            "SELECT id FROM platform_users WHERE id=$1 FOR UPDATE",
            [s.user_id],
          );
          return ensurePersonalSpace(db, s.user_id);
        });
        const result = await pool.query(
          "SELECT status,error FROM workspace_runtimes WHERE workspace_id=$1 AND desired='running'",
          [workspace],
        );
        await pool.query(
          "UPDATE workspace_runtimes SET last_requested_at=now() WHERE workspace_id=$1 AND status='waiting'",
          [workspace],
        );
        return json(res, {
          id: workspace,
          status: result.rows[0]?.status || "not_started",
          error: result.rows[0]?.error || null,
          online: tunnels.has(workspace),
        });
      }
      if (path === "/api/platform/logout" && req.method === "POST") {
        const children = await pool.query(
          "SELECT token_hash FROM platform_sessions WHERE token_hash=$1 OR parent_hash=$1",
          [s.token_hash],
        );
        await pool.query("DELETE FROM platform_sessions WHERE token_hash=$1", [
          s.token_hash,
        ]);
        for (const tunnel of tunnels.values())
          for (const row of children.rows) tunnel.revokeSession(row.token_hash);
        res.setHeader("set-cookie", sessionCookie("", config.secure, 0));
        return json(res, { ok: true });
      }

      if (path === "/api/platform/workspaces") {
        if (req.method === "GET") {
          const { rows } = await pool.query(
            `SELECT w.id,w.name,r.last_seen,r.expires_at AS credential_expires_at,rt.status AS runtime_status,rt.error AS runtime_error FROM workspaces w LEFT JOIN runners r ON r.workspace_id=w.id LEFT JOIN workspace_runtimes rt ON rt.workspace_id=w.id WHERE w.created_by=$1 AND ($2::boolean OR NOT EXISTS(SELECT 1 FROM personal_spaces p WHERE p.workspace_id=w.id)) ORDER BY w.created_at`,
            [s.user_id, !!config.privateSpaces],
          );
          return json(
            res,
            rows.map((w) => ({ ...w, online: tunnels.has(w.id) })),
          );
        }
        check(req.method === "POST", 405);
        check(
          !config.privateSpaces,
          403,
          localize(
            requestLocale(req),
            "Private spaces are created automatically by the platform.",
            "私人空间由平台自动创建",
          ),
        );
        const b = await input(req);
        const managed = b.mode === "managed";
        check(!b.mode || ["managed", "external"].includes(b.mode));
        check(
          !managed || config.managed,
          409,
          localize(
            requestLocale(req),
            "Platform-managed hosting is not enabled.",
            "平台托管暂未启用",
          ),
        );
        const workspace = id();
        await transaction(pool, async (db) => {
          if (managed) {
            await db.query("SELECT pg_advisory_xact_lock(721947)");
            const capacity = await db.query(
              "SELECT count(*)::int AS n FROM workspace_runtimes WHERE desired='running'",
            );
            check(
              capacity.rows[0].n < (config.managedCapacity || 4),
              409,
              localize(
                requestLocale(req),
                "Managed local hosting is at capacity (4 spaces). Delete an idle space and try again.",
                "本地托管容量已满（4 个空间），请删除闲置空间后重试",
              ),
            );
          }
          await db.query(
            "SELECT id FROM platform_users WHERE id=$1 FOR UPDATE",
            [s.user_id],
          );
          const count = await db.query(
            "SELECT count(*)::int AS n FROM workspaces WHERE created_by=$1",
            [s.user_id],
          );
          check(
            count.rows[0].n < 10,
            409,
            localize(
              requestLocale(req),
              "Each account can create at most 10 workspaces.",
              "每个账户最多创建 10 个工作空间",
            ),
          );
          await db.query(
            "INSERT INTO workspaces(id,name,created_by) VALUES($1,$2,$3)",
            [workspace, text(b.name), s.user_id],
          );
          await audit(db, s.user_id, workspace, "workspace.create");
          if (managed)
            await db.query(
              "INSERT INTO workspace_runtimes(workspace_id) VALUES($1)",
              [workspace],
            );
        });
        return json(res, { id: workspace }, 201);
      }
      const deleteWorkspace = path.match(
        /^\/api\/platform\/workspaces\/([0-9a-f-]{36})$/,
      );
      if (deleteWorkspace && req.method === "PATCH") {
        const workspace = deleteWorkspace[1];
        const b = await input(req);
        const name = text(b.name);
        await transaction(pool, async (db) => {
          await db.query("SELECT id FROM workspaces WHERE id=$1 FOR UPDATE", [
            workspace,
          ]);
          await spaceOwner(s.user_id, workspace, db, requestLocale(req, s));
          await db.query("UPDATE workspaces SET name=$2 WHERE id=$1", [
            workspace,
            name,
          ]);
          await audit(db, s.user_id, workspace, "workspace.rename", name);
        });
        return json(res, { name });
      }
      if (deleteWorkspace && req.method === "DELETE") {
        const workspace = deleteWorkspace[1];
        const b = await input(req);
        const revoked = await transaction(pool, async (db) => {
          const found = await db.query(
            "SELECT name FROM workspaces WHERE id=$1 FOR UPDATE",
            [workspace],
          );
          check(
            found.rows[0],
            404,
            localize(
              requestLocale(req),
              "Workspace not found.",
              "工作空间不存在",
            ),
          );
          await spaceOwner(s.user_id, workspace, db, requestLocale(req, s));
          check(
            b.name === found.rows[0].name,
            409,
            localize(
              requestLocale(req),
              "Workspace name does not match.",
              "空间名称不匹配",
            ),
          );
          await db.query(
            "UPDATE workspace_runtimes SET desired='deleted',checked_at=NULL WHERE workspace_id=$1",
            [workspace],
          );
          // Shared-origin spaces have no UUID subdomain, and deleting one user's
          // space must never revoke every account on the shared origin.
          const sessions = config.sharedOriginSpaces
            ? await db.query(
                "DELETE FROM platform_sessions WHERE user_id=$1 RETURNING token_hash",
                [s.user_id],
              )
            : await db.query(
                "DELETE FROM platform_sessions WHERE host=$1 RETURNING token_hash",
                [new URL(workspaceOrigin(config, workspace)).host],
              );
          await db.query("DELETE FROM launch_tickets WHERE workspace_id=$1", [
            workspace,
          ]);
          await db.query(
            "DELETE FROM workspace_invites WHERE workspace_id=$1",
            [workspace],
          );
          await db.query(
            "DELETE FROM workspace_preferences WHERE workspace_id=$1",
            [workspace],
          );
          await db.query("DELETE FROM runners WHERE workspace_id=$1", [
            workspace,
          ]);
          await db.query("DELETE FROM memberships WHERE workspace_id=$1", [
            workspace,
          ]);
          await db.query(
            "UPDATE audit_events SET workspace_id=NULL WHERE workspace_id=$1",
            [workspace],
          );
          await db.query("DELETE FROM personal_spaces WHERE workspace_id=$1", [
            workspace,
          ]);
          await db.query("DELETE FROM workspaces WHERE id=$1", [workspace]);
          await audit(
            db,
            s.user_id,
            null,
            "workspace.delete",
            `${workspace}:${found.rows[0].name}`,
          );
          return sessions.rows;
        });
        const tunnel = tunnels.get(workspace);
        for (const row of revoked) tunnel?.revokeSession(row.token_hash);
        tunnel?.close();
        return json(res, { ok: true });
      }
      const match = path.match(
        /^\/api\/platform\/workspaces\/([0-9a-f-]{36})\/(launch|runner|runtime|audit)$/,
      );
      check(
        match,
        404,
        localize(requestLocale(req), "Endpoint not found.", "接口不存在"),
      );
      const [, workspace, action] = match;
      check(
        !config.privateSpaces || action !== "runner",
        403,
        localize(
          requestLocale(req),
          "Connections for private spaces are managed by the platform.",
          "私人空间的连接由平台管理",
        ),
      );
      await spaceOwner(s.user_id, workspace, pool, requestLocale(req, s));
      if (action === "runtime") {
        if (req.method === "POST") {
          check(
            config.managed,
            409,
            localize(
              requestLocale(req),
              "Platform-managed hosting is not enabled.",
              "平台托管暂未启用",
            ),
          );
          await transaction(pool, async (db) => {
            await db.query("SELECT id FROM workspaces WHERE id=$1 FOR UPDATE", [
              workspace,
            ]);
            await spaceOwner(s.user_id, workspace, db, requestLocale(req, s));
            const result = await db.query(
              "UPDATE workspace_runtimes SET status='queued',error=NULL,checked_at=NULL WHERE workspace_id=$1 AND desired='running' AND status='failed' RETURNING workspace_id",
              [workspace],
            );
            check(
              result.rows.length,
              409,
              localize(
                requestLocale(req),
                "Only failed managed environments can be retried.",
                "仅失败的托管环境可以重试",
              ),
            );
            await audit(db, s.user_id, workspace, "runtime.retry");
          });
        } else check(req.method === "GET", 405);
        const { rows } = await pool.query(
          "SELECT status,error,checked_at FROM workspace_runtimes WHERE workspace_id=$1",
          [workspace],
        );
        check(
          rows[0],
          404,
          localize(
            requestLocale(req),
            "This space uses its own device.",
            "该空间使用自有设备",
          ),
        );
        return json(res, { ...rows[0], online: tunnels.has(workspace) });
      }
      if (action === "runner" && req.method !== "GET") {
        const managed = await pool.query(
          "SELECT workspace_id FROM workspace_runtimes WHERE workspace_id=$1",
          [workspace],
        );
        check(
          !managed.rows.length,
          409,
          localize(
            requestLocale(req),
            "Connection credentials for managed spaces are managed automatically by the platform.",
            "托管空间的连接凭据由平台自动管理",
          ),
        );
      }
      if (action === "launch" && req.method === "POST") {
        const ticket = token();
        await pool.query(
          `INSERT INTO launch_tickets VALUES($1,$2,$3,now()+interval '60 seconds')`,
          [hash(ticket), workspace, s.token_hash],
        );
        return json(res, {
          url: `${workspaceOrigin(config, workspace)}/_platform/enter`,
          ticket,
        });
      }
      if (action === "runner" && req.method === "GET") {
        const { rows } = await pool.query(
          "SELECT last_seen,expires_at FROM runners WHERE workspace_id=$1",
          [workspace],
        );
        return json(res, {
          issued: !!rows[0],
          online: tunnels.has(workspace),
          lastSeen: rows[0]?.last_seen || null,
          expiresAt: rows[0]?.expires_at || null,
        });
      }
      if (action === "runner" && req.method === "POST") {
        const secret = token();
        await transaction(pool, async (db) => {
          await db.query("SELECT id FROM workspaces WHERE id=$1 FOR UPDATE", [
            workspace,
          ]);
          await spaceOwner(s.user_id, workspace, db, requestLocale(req, s));
          await db.query(
            `INSERT INTO runners(id,workspace_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '90 days') ON CONFLICT(workspace_id) DO UPDATE SET token_hash=excluded.token_hash,expires_at=excluded.expires_at,last_seen=NULL`,
            [id(), workspace, hash(secret)],
          );
          await audit(db, s.user_id, workspace, "runner.rotate");
        });
        tunnels.get(workspace)?.close();
        return json(
          res,
          { token: secret, platform: config.origin.origin, expiresInDays: 90 },
          201,
        );
      }
      if (action === "runner" && req.method === "DELETE") {
        await transaction(pool, async (db) => {
          await db.query("SELECT id FROM workspaces WHERE id=$1 FOR UPDATE", [
            workspace,
          ]);
          await spaceOwner(s.user_id, workspace, db, requestLocale(req, s));
          await db.query("DELETE FROM runners WHERE workspace_id=$1", [
            workspace,
          ]);
          await audit(db, s.user_id, workspace, "runner.revoke");
        });
        tunnels.get(workspace)?.close();
        return json(res, { ok: true });
      }
      if (action === "audit" && req.method === "GET") {
        const { rows } = await pool.query(
          "SELECT action,actor_id,resource,created_at FROM audit_events WHERE workspace_id=$1 ORDER BY id DESC LIMIT 100",
          [workspace],
        );
        return json(res, rows);
      }
      throw new HttpError(
        405,
        localize(requestLocale(req), "Unsupported operation.", "不支持的操作"),
      );
    } catch (error) {
      if (res.headersSent) return res.destroy();
      const failedPath = new URL(req.url, config.origin).pathname;
      if (
        error.status === 401 &&
        req.method === "GET" &&
        failedPath === "/api/auth/sso/authorize"
      ) {
        const destination = new URL(config.origin);
        destination.searchParams.set("continue", req.url);
        res.writeHead(303, { location: destination.href });
        return res.end();
      }
      if (
        error.status === 401 &&
        req.method === "GET" &&
        req.headers.accept?.includes("text/html")
      ) {
        res.writeHead(303, { location: config.origin.origin });
        return res.end();
      }
      if (error.runtimePending) {
        res.setHeader("x-orx-runtime-pending", "1");
        res.setHeader("retry-after", "2");
      }
      if (error.status === 429) res.setHeader("retry-after", "60");
      if (error instanceof HttpError && error.headers) {
        for (const [headerName, headerValue] of Object.entries(error.headers)) {
          res.setHeader(headerName, headerValue);
        }
      }
      const errLocale = requestLocale(req);
      const gatewayType =
        error instanceof HttpError && error.errorType
          ? error.errorType
          : error.status === 402
            ? "insufficient_quota"
            : error.status === 413
              ? "invalid_request_error"
              : "model_gateway_error";
      const gatewayCode =
        error instanceof HttpError && error.code
          ? error.code
          : error.status === 402
            ? "insufficient_quota"
            : error.status === 413
              ? "payload_too_large"
              : "gateway_error";
      json(
        res,
        failedPath.startsWith("/api/platform/model-gateway/")
          ? {
              error: {
                message:
                  error instanceof HttpError
                    ? error.message
                    : localize(
                        errLocale,
                        "Model gateway is temporarily unavailable.",
                        "模型网关暂不可用",
                      ),
                type: gatewayType,
                code: gatewayCode,
              },
            }
          : {
              error:
                error instanceof HttpError
                  ? error.message
                  : localize(
                      errLocale,
                      "Service is temporarily unavailable.",
                      "服务暂不可用",
                    ),
              ...(error instanceof HttpError && error.code
                ? { code: error.code }
                : {}),
            },
        error.status || 500,
      );
      if (!error.status)
        console.error("Platform request failed", error.code || error.name);
    }
  }
  const server = http.createServer((req, res) => {
    void runWithRequestLocale(requestLocale(req), () =>
      handleRequest(req, res),
    );
  });
  server.on("upgrade", (req, socket, head) => {
    void runWithRequestLocale(requestLocale(req), async () => {
      try {
        const localDockerRunner =
          config.origin.hostname === "localhost" &&
          req.url === "/_platform/runner" &&
          req.headers.host === `host.docker.internal:${config.port}`;
        let workspace = localDockerRunner
          ? null
          : hostWorkspace(config, req.headers.host);
        if (!workspace && req.url === "/_platform/runner") {
          check(!req.headers.origin, 403);
          const secret =
            req.headers.authorization?.replace(/^Bearer /, "") || "";
          const { rows } = await pool.query(
            "SELECT * FROM runners WHERE token_hash=$1 AND expires_at>now()",
            [hash(secret)],
          );
          check(rows[0], 401);
          const runner = rows[0];
          check(
            !tunnels.has(runner.workspace_id),
            409,
            localize(
              requestLocale(req),
              "Executor is already connected.",
              "执行器已连接",
            ),
          );
          if (config.managed)
            await pool.query(
              "UPDATE workspace_runtimes SET status='ready',error=NULL,checked_at=now() WHERE workspace_id=$1 AND desired='running' AND status='starting'",
              [runner.workspace_id],
            );
          wss.handleUpgrade(req, socket, head, (ws) => {
            const tunnel = new Tunnel(ws);
            tunnels.set(runner.workspace_id, tunnel);
            if (config.tokenQuota.enabled) {
              tunnel.notify({ type: "sync-model-config" });
            }
            ws.on("pong", () => {
              ws.alive = true;
            });
            ws.alive = true;
            const interval = setInterval(async () => {
              try {
                const valid = await pool.query(
                  "UPDATE runners SET last_seen=now() WHERE id=$1 AND token_hash=$2 AND expires_at>now() RETURNING id",
                  [runner.id, runner.token_hash],
                );
                if (!valid.rows.length || !ws.alive) return ws.terminate();
                ws.alive = false;
                ws.ping();
              } catch {
                ws.terminate();
              }
            }, 15000);
            ws.on("close", () => {
              clearInterval(interval);
              if (tunnels.get(runner.workspace_id) === tunnel)
                tunnels.delete(runner.workspace_id);
            });
          });
        } else {
          let s, authorize;
          if (!workspace && config.sharedOriginSpaces) {
            const selected = await personalAccess(req, true);
            workspace = selected.workspace;
            s = selected.s;
            authorize = () => personalAccess(req, true);
          } else {
            check(workspace, 404);
            ({ s } = await access(req, workspace, true));
            authorize = () => access(req, workspace, true);
          }
          check(
            /\/terminal(?:\?|$)/.test(req.url),
            403,
            localize(
              requestLocale(req),
              "Only research terminal connections are allowed.",
              "仅允许科研终端连接",
            ),
          );
          const tunnel = tunnels.get(workspace);
          check(tunnel, 503);
          await leaseRuntime(pool, workspace, socket, true);
          wss.handleUpgrade(req, socket, head, (ws) => {
            try {
              tunnel.socket(req, ws, s.token_hash, authorize);
            } catch {
              ws.close(1013);
            }
          });
        }
      } catch (error) {
        socket.end(
          `HTTP/1.1 ${error.status || 503} Rejected\r\nConnection: close\r\n\r\n`,
        );
      }
    });
  });
  server.requestTimeout = 30000;
  server.headersTimeout = 15000;
  server.maxConnections = 4096;
  const cleanup = setInterval(
    () =>
      pool
        .query(
          `DELETE FROM password_reset_tokens WHERE expires_at<now(); DELETE FROM auth_limits WHERE expires_at<now(); DELETE FROM platform_sessions WHERE expires_at<now(); DELETE FROM launch_tickets WHERE expires_at<now(); DELETE FROM workspace_invites WHERE expires_at<now(); DELETE FROM sso_authorization_codes WHERE expires_at<now(); DELETE FROM sso_grants WHERE expires_at<now(); DELETE FROM local_client_tokens WHERE expires_at<now(); DELETE FROM local_client_auth_codes WHERE expires_at<now()`,
        )
        .catch(() => {}),
    60000,
  );
  const close = async () => {
    clearInterval(cleanup);
    for (const tunnel of tunnels.values()) tunnel.ws.terminate();
    paperTrackingScheduler.stop();
    wss.close();
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    await accounts.close();
    await pool.end();
  };
  return { server, pool, tunnels, close };
}
async function main() {
  const config = configuration();
  const app = await createPlatform(config);
  await app.pool.query("SELECT 1 FROM platform_users LIMIT 1");
  app.server.listen(config.port, config.bind, () =>
    console.log(`Research platform: ${config.origin.origin}`),
  );
  for (const signal of ["SIGTERM", "SIGINT"])
    process.on(signal, () => app.close().then(() => process.exit(0)));
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch((error) => {
    console.error("Platform startup failed", error.code || error.message);
    process.exit(1);
  });
