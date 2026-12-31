import { transaction } from "./db.mjs";
import { localize, requestLocale } from "./i18n.mjs";
import {
  check,
  email,
  hash,
  token,
  passwordHash,
  sessionCookie,
  verifyPassword,
} from "./security.mjs";

const USER_NOTE_MAX_LENGTH = 500;

function formatManagedUser(row, quotaEnabled) {
  const user = {
    id: row.id,
    email: row.email,
    name: row.name,
    note: row.note ?? null,
    is_admin: row.is_admin,
    disabled: row.disabled,
    created_at: row.created_at,
    last_login_at: row.last_login_at,
  };
  if (!quotaEnabled) {
    user.token_quota = { enabled: false };
  } else {
    const monthlyLimit = Number(row.quota_monthly_limit);
    const granted = Number(row.quota_granted);
    const used = Number(row.quota_used);
    const reserved = Number(row.quota_reserved);
    user.token_quota = {
      enabled: true,
      period: row.quota_period,
      timezone: "Asia/Shanghai",
      monthlyLimit,
      granted,
      used,
      reserved,
      available: Math.max(0, granted - used - reserved),
    };
  }
  return user;
}

function managedUserSelect(quotaEnabled, limitParam) {
  if (!quotaEnabled) {
    return `SELECT u.id,u.email,u.name,u.note,u.is_admin,u.disabled,u.created_at,u.last_login_at
      FROM platform_users u`;
  }
  return `SELECT u.id,u.email,u.name,u.note,u.is_admin,u.disabled,u.created_at,u.last_login_at,
      to_char(transaction_timestamp() AT TIME ZONE 'Asia/Shanghai','YYYY-MM') AS quota_period,
      COALESCE(a.monthly_limit,${limitParam})::bigint AS quota_monthly_limit,
      COALESCE(p.granted,a.monthly_limit,${limitParam})::bigint AS quota_granted,
      COALESCE(p.used,0)::bigint AS quota_used,
      COALESCE(p.reserved,0)::bigint AS quota_reserved
    FROM platform_users u
    LEFT JOIN token_quota_accounts a ON a.user_id=u.id
    LEFT JOIN token_quota_periods p
      ON p.user_id=u.id
     AND p.period=to_char(transaction_timestamp() AT TIME ZONE 'Asia/Shanghai','YYYY-MM')`;
}

export function accountRoutes({
  config,
  pool,
  limit,
  input,
  json,
  audit,
  tunnels,
}) {
  const quotaEnabled = Boolean(config.tokenQuota?.enabled);
  const defaultQuotaLimit = Number(config.tokenQuota?.monthlyTokens ?? 2000000);
  const deliveries = new Set();
  function deliver(user, secret, locale = "en") {
    const url = new URL("/_account/login", config.origin.origin);
    url.hash = `reset=${secret}`;
    const task = Promise.resolve()
      .then(() =>
        config.sendPasswordReset({ to: user.email, url: url.href, locale }),
      )
      .catch(async () => {
        await pool.query(
          "DELETE FROM password_reset_tokens WHERE token_hash=$1",
          [hash(secret)],
        );
        await audit(pool, user.id, null, "password.reset.delivery_failed");
      });
    deliveries.add(task);
    task.catch(() => {}).finally(() => deliveries.delete(task));
  }
  return {
    close: () => Promise.allSettled([...deliveries]),
    async public(req, res, path) {
      if (path === "/api/platform/auth-options" && req.method === "GET") {
        json(res, { passwordRecovery: !!config.sendPasswordReset });
        return true;
      }
      if (path === "/api/platform/password/forgot" && req.method === "POST") {
        const reqLocale = requestLocale(req);
        check(
          config.sendPasswordReset,
          503,
          localize(
            reqLocale,
            "Password recovery by email is not enabled. Contact an administrator to recover your account.",
            "邮件找回尚未启用，请联系管理员协助恢复账号",
          ),
        );
        await limit(
          `reset-ip:${hash(req.socket.remoteAddress || "")}`,
          10,
          900,
        );
        const address = email((await input(req)).email);
        await limit(`reset-email:${hash(address)}`, 3, 900);
        const secret = token();
        const user = await transaction(pool, async (db) => {
          const { rows } = await db.query(
            "SELECT id,email,locale,password_version FROM platform_users WHERE email=$1 AND NOT disabled FOR UPDATE",
            [address],
          );
          if (!rows[0]) return null;
          await db.query("DELETE FROM password_reset_tokens WHERE user_id=$1", [
            rows[0].id,
          ]);
          await db.query(
            "INSERT INTO password_reset_tokens(token_hash,user_id,password_version,expires_at) VALUES($1,$2,$3,now()+interval '20 minutes')",
            [hash(secret), rows[0].id, rows[0].password_version],
          );
          await audit(db, rows[0].id, null, "password.reset.request");
          return rows[0];
        });
        if (user) deliver(user, secret, requestLocale(req, user));
        json(res, {
          ok: true,
          message: localize(
            reqLocale,
            "If this email is registered and active, you will receive a password reset link shortly. Please check your inbox and spam folder.",
            "如果该邮箱已注册且可用，你将收到密码重置邮件，请检查收件箱及垃圾邮件。",
          ),
        });
        return true;
      }
      if (path === "/api/platform/password/reset" && req.method === "POST") {
        const reqLocale = requestLocale(req);
        await limit(
          `reset-use:${hash(req.socket.remoteAddress || "")}`,
          20,
          900,
        );
        const b = await input(req);
        check(
          typeof b.token === "string" && /^[A-Za-z0-9_-]{43}$/.test(b.token),
          400,
          localize(
            reqLocale,
            "Reset link is invalid or has expired. Please request a new one.",
            "重置链接无效或已过期，请重新申请",
          ),
        );
        const encoded = await passwordHash(b.password);
        const revoked = await transaction(pool, async (db) => {
          const { rows } = await db.query(
            `SELECT u.id FROM password_reset_tokens r JOIN platform_users u ON u.id=r.user_id
            WHERE r.token_hash=$1 AND r.expires_at>now() AND NOT u.disabled AND r.password_version=u.password_version FOR UPDATE OF u,r`,
            [hash(b.token)],
          );
          check(
            rows[0],
            400,
            localize(
              reqLocale,
              "Reset link is invalid or has expired. Please request a new one.",
              "重置链接无效或已过期，请重新申请",
            ),
          );
          const user = rows[0].id;
          const sessions = await db.query(
            "SELECT token_hash FROM platform_sessions WHERE user_id=$1",
            [user],
          );
          await db.query(
            "UPDATE platform_users SET password_hash=$2,password_version=password_version+1 WHERE id=$1",
            [user, encoded],
          );
          await db.query("DELETE FROM password_reset_tokens WHERE user_id=$1", [
            user,
          ]);
          await db.query("DELETE FROM platform_sessions WHERE user_id=$1", [
            user,
          ]);
          await db.query("DELETE FROM local_client_tokens WHERE user_id=$1", [
            user,
          ]);
          await audit(db, user, null, "password.reset.complete");
          return sessions.rows;
        });
        for (const tunnel of tunnels.values())
          for (const row of revoked) tunnel.revokeSession(row.token_hash);
        res.setHeader("set-cookie", sessionCookie("", config.secure, 0));
        json(res, { ok: true });
        return true;
      }
      return false;
    },
    async admin(req, res, path, session) {
      if (!path.startsWith("/api/platform/admin/")) return false;
      const reqLocale = requestLocale(req, session);
      check(
        session.is_admin,
        403,
        localize(
          reqLocale,
          "Administrator access required.",
          "仅系统管理员可访问",
        ),
      );
      const managementRoute = path.match(
        /^\/api\/platform\/admin\/users\/([0-9a-f-]{36})\/(role|delete)$/,
      );
      if (managementRoute) {
        check(req.method === "POST", 405);
        const [, target, action] = managementRoute;
        check(
          target !== session.user_id,
          400,
          localize(
            reqLocale,
            "You cannot delete your own account or change your own role.",
            "不能删除当前账号或变更自己的系统角色",
          ),
        );
        await limit(`admin-manage:${session.user_id}`, 20, 900);
        const b = await input(req);
        if (action === "role")
          check(
            typeof b.isAdmin === "boolean",
            400,
            localize(
              reqLocale,
              "Select a valid system role.",
              "请选择有效的系统角色",
            ),
          );
        const revoked = await transaction(pool, async (db) => {
          const locked = await db.query(
            "SELECT id,email,password_hash,is_admin,disabled,deleted_at FROM platform_users WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE",
            [[session.user_id, target]],
          );
          const actor = locked.rows.find((row) => row.id === session.user_id);
          check(
            actor?.is_admin && !actor.disabled,
            403,
            localize(
              reqLocale,
              "Administrator permissions have changed. Please sign in again.",
              "管理员权限已变更，请重新登录",
            ),
          );
          check(
            await verifyPassword(b.adminPassword, actor.password_hash),
            403,
            localize(
              reqLocale,
              "Current administrator password is incorrect.",
              "管理员当前密码不正确",
            ),
          );
          const user = locked.rows.find(
            (row) => row.id === target && !row.deleted_at,
          );
          check(
            user,
            404,
            localize(
              reqLocale,
              "User not found or already deleted.",
              "用户不存在或已删除",
            ),
          );
          if (action === "delete")
            check(
              b.email === user.email,
              400,
              localize(
                reqLocale,
                "Enter the target user's full email address to confirm deletion.",
                "请输入目标用户的完整邮箱以确认删除",
              ),
            );
          const sessions = await db.query(
            "SELECT token_hash FROM platform_sessions WHERE user_id=$1",
            [target],
          );
          if (action === "role") {
            check(
              !user.disabled,
              400,
              localize(
                reqLocale,
                "Disabled accounts cannot change system roles.",
                "停用账号不能调整系统角色",
              ),
            );
            await db.query(
              "UPDATE platform_users SET is_admin=$2 WHERE id=$1",
              [target, b.isAdmin],
            );
          } else {
            // Retain ownership and audit references; deletion permanently blocks account access.
            await db.query(
              "UPDATE platform_users SET disabled=true,is_admin=false,deleted_at=now(),password_version=password_version+1 WHERE id=$1",
              [target],
            );
          }
          await db.query("DELETE FROM password_reset_tokens WHERE user_id=$1", [
            target,
          ]);
          await db.query("DELETE FROM platform_sessions WHERE user_id=$1", [
            target,
          ]);
          await db.query("DELETE FROM local_client_tokens WHERE user_id=$1", [
            target,
          ]);
          await audit(
            db,
            session.user_id,
            null,
            action === "delete"
              ? "account.delete"
              : b.isAdmin
                ? "account.role.admin"
                : "account.role.user",
            target,
          );
          return sessions.rows;
        });
        for (const tunnel of tunnels.values())
          for (const row of revoked) tunnel.revokeSession(row.token_hash);
        json(res, { ok: true });
        return true;
      }
      const passwordRoute = path.match(
        /^\/api\/platform\/admin\/users\/([0-9a-f-]{36})\/password$/,
      );
      if (passwordRoute) {
        check(req.method === "POST", 405);
        const target = passwordRoute[1];
        await limit(`admin-password:${session.user_id}`, 5, 900);
        const b = await input(req);
        const encoded = await passwordHash(b.password);
        const revoked = await transaction(pool, async (db) => {
          // Lock in stable order, including the actor, against revocation and concurrent resets.
          const locked = await db.query(
            "SELECT id,password_hash,is_admin,disabled,deleted_at FROM platform_users WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE",
            [[session.user_id, target]],
          );
          const actor = locked.rows.find((row) => row.id === session.user_id);
          check(
            actor?.is_admin && !actor.disabled,
            403,
            localize(
              reqLocale,
              "Administrator permissions have changed. Please sign in again.",
              "管理员权限已变更，请重新登录",
            ),
          );
          check(
            await verifyPassword(b.adminPassword, actor.password_hash),
            403,
            localize(
              reqLocale,
              "Current administrator password is incorrect.",
              "管理员当前密码不正确",
            ),
          );
          check(
            locked.rows.some((row) => row.id === target && !row.deleted_at),
            404,
            localize(reqLocale, "User not found.", "用户不存在"),
          );
          const sessions = await db.query(
            "SELECT token_hash FROM platform_sessions WHERE user_id=$1",
            [target],
          );
          await db.query(
            "UPDATE platform_users SET password_hash=$2,password_version=password_version+1 WHERE id=$1",
            [target, encoded],
          );
          await db.query("DELETE FROM password_reset_tokens WHERE user_id=$1", [
            target,
          ]);
          await db.query("DELETE FROM platform_sessions WHERE user_id=$1", [
            target,
          ]);
          await db.query("DELETE FROM local_client_tokens WHERE user_id=$1", [
            target,
          ]);
          await audit(
            db,
            session.user_id,
            null,
            "password.admin.reset",
            target,
          );
          return sessions.rows;
        });
        for (const tunnel of tunnels.values())
          for (const row of revoked) tunnel.revokeSession(row.token_hash);
        const reauthenticate = target === session.user_id;
        if (reauthenticate)
          res.setHeader("set-cookie", sessionCookie("", config.secure, 0));
        json(res, { ok: true, reauthenticate });
        return true;
      }
      const noteRoute = path.match(
        /^\/api\/platform\/admin\/users\/([0-9a-f-]{36})\/note$/,
      );
      if (noteRoute) {
        check(req.method === "POST", 405);
        const target = noteRoute[1];
        await limit(`admin-note:${session.user_id}`, 60, 900);
        const b = await input(req);
        check(
          b.note === null || b.note === undefined || typeof b.note === "string",
          400,
          localize(reqLocale, "Invalid note format.", "备注格式无效"),
        );
        const trimmed = typeof b.note === "string" ? b.note.trim() : "";
        check(
          trimmed.length <= USER_NOTE_MAX_LENGTH,
          400,
          localize(
            reqLocale,
            `Note cannot exceed ${USER_NOTE_MAX_LENGTH} characters.`,
            `备注不能超过 ${USER_NOTE_MAX_LENGTH} 个字符`,
          ),
        );
        const noteValue = trimmed.length > 0 ? trimmed : null;
        const updated = await transaction(pool, async (db) => {
          const locked = await db.query(
            "SELECT id,is_admin,disabled,deleted_at FROM platform_users WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE",
            [[session.user_id, target]],
          );
          const actor = locked.rows.find((row) => row.id === session.user_id);
          check(
            actor?.is_admin && !actor.disabled,
            403,
            localize(
              reqLocale,
              "Administrator permissions have changed. Please sign in again.",
              "管理员权限已变更，请重新登录",
            ),
          );
          const user = locked.rows.find(
            (row) => row.id === target && !row.deleted_at,
          );
          check(
            user,
            404,
            localize(
              reqLocale,
              "User not found or already deleted.",
              "用户不存在或已删除",
            ),
          );
          await db.query("UPDATE platform_users SET note=$2 WHERE id=$1", [
            target,
            noteValue,
          ]);
          await audit(db, session.user_id, null, "account.note.update", target);
          const selectParams = quotaEnabled
            ? [target, defaultQuotaLimit]
            : [target];
          const refreshed = await db.query(
            `${managedUserSelect(quotaEnabled, "$2")} WHERE u.id=$1 AND u.deleted_at IS NULL`,
            selectParams,
          );
          return formatManagedUser(refreshed.rows[0], quotaEnabled);
        });
        json(res, { ok: true, user: updated });
        return true;
      }
      const detailRoute = path.match(
        /^\/api\/platform\/admin\/users\/([0-9a-f-]{36})$/,
      );
      if (detailRoute) {
        check(req.method === "GET", 405);
        const target = detailRoute[1];
        const user = await transaction(pool, async (db) => {
          await db.query(
            "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY",
          );
          const selectParams = quotaEnabled
            ? [target, defaultQuotaLimit]
            : [target];
          const rows = await db.query(
            `${managedUserSelect(quotaEnabled, "$2")} WHERE u.id=$1 AND u.deleted_at IS NULL`,
            selectParams,
          );
          return rows.rows[0]
            ? formatManagedUser(rows.rows[0], quotaEnabled)
            : null;
        });
        check(
          user,
          404,
          localize(
            reqLocale,
            "User not found or already deleted.",
            "用户不存在或已删除",
          ),
        );
        json(res, user);
        return true;
      }
      check(path === "/api/platform/admin/users", 404);
      check(req.method === "GET", 405);
      const params = new URL(req.url, config.origin).searchParams;
      const page = Number(params.get("page") || 1);
      const q = (params.get("q") || "").trim();
      check(
        Number.isSafeInteger(page) &&
          page >= 1 &&
          page <= 100000 &&
          q.length <= 120,
      );
      const result = await transaction(pool, async (db) => {
        await db.query(
          "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY",
        );
        const summary = await db.query(`SELECT count(*)::int AS total,
          count(*) FILTER(WHERE NOT disabled)::int AS enabled,
          count(*) FILTER(WHERE disabled)::int AS disabled,
          count(*) FILTER(WHERE is_admin)::int AS admins FROM platform_users WHERE deleted_at IS NULL`);
        const filtered = await db.query(
          "SELECT count(*)::int AS total FROM platform_users WHERE deleted_at IS NULL AND (email ILIKE $1 OR name ILIKE $1 OR COALESCE(note,'') ILIKE $1)",
          [`%${q}%`],
        );
        const listParams = quotaEnabled
          ? [`%${q}%`, (page - 1) * 25, defaultQuotaLimit]
          : [`%${q}%`, (page - 1) * 25];
        const users = await db.query(
          `${managedUserSelect(quotaEnabled, "$3")} WHERE u.deleted_at IS NULL AND (u.email ILIKE $1 OR u.name ILIKE $1 OR COALESCE(u.note,'') ILIKE $1)
          ORDER BY u.created_at DESC,u.id LIMIT 25 OFFSET $2`,
          listParams,
        );
        return {
          summary: summary.rows[0],
          total: filtered.rows[0].total,
          page,
          pageSize: 25,
          users: users.rows.map((row) => formatManagedUser(row, quotaEnabled)),
        };
      });
      json(res, result);
      return true;
    },
  };
}
