import { transaction } from "./db.mjs";
import { ensurePersonalSpace } from "./personal-spaces.mjs";
import { check, hash, id, pkce, sameOrigin, token } from "./security.mjs";

const MAX_LOCAL_TOKENS_PER_USER = 10;
const BASE64URL_43 = /^[A-Za-z0-9_-]{43}$/;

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
    "本地客户端回调地址必须是有效的本机回环地址",
  );
  check(BASE64URL_43.test(state || ""), 400, "授权状态参数无效");
  check(BASE64URL_43.test(codeChallenge || ""), 400, "PKCE 校验参数无效");
  check(codeChallengeMethod === "S256", 400, "仅支持 S256 PKCE");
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
  { userId, deviceName = "MobileSci Local" },
) {
  const workspaceId = await ensurePersonalSpace(db, userId);
  await db.query(
    "DELETE FROM local_client_tokens WHERE user_id=$1 AND expires_at<=now()",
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
  const tokenId = id();
  const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
  await db.query(
    `INSERT INTO local_client_tokens(id,user_id,workspace_id,token_hash,device_name,expires_at)
     VALUES($1,$2,$3,$4,$5,$6)`,
    [
      tokenId,
      userId,
      workspaceId,
      hash(secret),
      normalizedDeviceName(deviceName),
      expiresAt,
    ],
  );
  return {
    id: tokenId,
    token: secret,
    expiresAt: expiresAt.toISOString(),
    workspaceId,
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
  async function authenticateBearer(req) {
    check(!req.headers.origin, 403, "本地客户端接口不接受浏览器来源");
    const match = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(
      req.headers.authorization || "",
    );
    check(match, 401, "本地客户端令牌无效");
    const { rows } = await pool.query(
      `SELECT t.id AS token_id,t.user_id,t.workspace_id,u.email,u.name,u.is_admin
       FROM local_client_tokens t
       JOIN platform_users u ON u.id=t.user_id
       WHERE t.token_hash=$1 AND t.expires_at>now() AND NOT u.disabled AND u.deleted_at IS NULL`,
      [hash(match[1])],
    );
    check(rows[0], 401, "本地客户端令牌已过期或已撤销");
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
      check(false, 405, "不支持的操作");
      return true;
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
        check(!req.headers.origin, 403, "授权换码不接受浏览器来源");
        await limit(
          `local-exchange:${hash(req.socket.remoteAddress || "")}`,
          60,
          60,
        );
        const b = await input(req);
        check(BASE64URL_43.test(b.code || ""), 401, "授权码无效");
        check(BASE64URL_43.test(b.verifier || ""), 401, "校验码无效");
        check(
          isValidLoopbackRedirect(b.redirectUri || ""),
          401,
          "回调地址无效",
        );
        const result = await transaction(pool, async (db) => {
          const consumed = await db.query(
            `DELETE FROM local_client_auth_codes
             WHERE token_hash=$1 AND expires_at>now()
             RETURNING *`,
            [hash(b.code)],
          );
          const issued = consumed.rows[0];
          check(issued, 401, "授权码已过期，请重新发起本机连接");
          check(
            issued.redirect_uri === b.redirectUri &&
              pkce(b.verifier) === issued.code_challenge,
            401,
            "授权校验失败",
          );
          const users = await db.query(
            "SELECT id,email,name,is_admin,disabled,deleted_at FROM platform_users WHERE id=$1 FOR UPDATE",
            [issued.user_id],
          );
          const user = users.rows[0];
          check(user && !user.disabled && !user.deleted_at, 401, "账号不可用");
          const tokenResult = await issueLocalClientToken(db, {
            userId: user.id,
            deviceName: issued.device_name,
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
        check(false, 405, "不支持的操作");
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
