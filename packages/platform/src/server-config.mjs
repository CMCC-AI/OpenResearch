import { createHash } from "node:crypto";
import { resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { resetMailer } from "./mail.mjs";
import { quotaConfiguration } from "./model-gateway.mjs";
import {
  check,
  DEFAULT_SESSION_ABSOLUTE_TTL,
  DEFAULT_SESSION_IDLE_TTL,
  HttpError,
  SECURITY_HEADERS,
  workspaceOrigin,
} from "./security.mjs";
import { t } from "./i18n.mjs";
import { body } from "./tunnel.mjs";

export function configuration(env = process.env) {
  const origin = new URL(env.PLATFORM_ORIGIN || "http://localhost:5300");
  check(
    !origin.username &&
      !origin.password &&
      origin.pathname === "/" &&
      !origin.search &&
      !origin.hash,
  );
  const approvedHttpOrigin = env.PLATFORM_INSECURE_PUBLIC_ORIGIN || "";
  const permitsHttp = (url) =>
    url.protocol === "http:" && url.origin === approvedHttpOrigin;
  const secure = origin.protocol === "https:";
  check(
    secure ||
      (origin.protocol === "http:" && origin.hostname === "localhost") ||
      permitsHttp(origin),
    400,
    "Public deployments require HTTPS",
  );
  const appOrigin = new URL(
    env.OPENRESEARCH_APP_ORIGIN || "http://127.0.0.1:4791",
  );
  check(
    !appOrigin.username &&
      !appOrigin.password &&
      appOrigin.pathname === "/" &&
      !appOrigin.search &&
      !appOrigin.hash &&
      (appOrigin.protocol === "https:" ||
        (appOrigin.protocol === "http:" &&
          ["localhost", "127.0.0.1"].includes(appOrigin.hostname)) ||
        permitsHttp(appOrigin)),
    500,
    "OPENRESEARCH_APP_ORIGIN must be HTTPS or a loopback HTTP origin",
  );
  check(env.DATABASE_URL, 500, "DATABASE_URL is required");
  check(
    env.PRIVATE_USER_SPACES !== "true" || env.MANAGED_EXECUTORS === "true",
    500,
    "PRIVATE_USER_SPACES requires MANAGED_EXECUTORS",
  );
  const sharedOriginSpaces = env.PRIVATE_SPACE_ROUTING === "shared-origin";
  check(
    !sharedOriginSpaces ||
      (env.PRIVATE_USER_SPACES === "true" &&
        env.MANAGED_EXECUTORS === "true" &&
        appOrigin.origin === origin.origin),
    500,
    "Shared-origin private spaces require private managed spaces and the same app origin",
  );
  const appPath = env.OPENRESEARCH_APP_PATH || "";
  check(
    appPath === "" || appPath === "/mobilesci",
    500,
    "Unsupported application path",
  );
  const managedCapacity = Number(env.MANAGED_CAPACITY || 4);
  check(
    Number.isSafeInteger(managedCapacity) && managedCapacity > 0,
    500,
    "MANAGED_CAPACITY must be a positive integer",
  );
  const sessionIdleTtl = Number(
    env.SESSION_IDLE_TTL_SECONDS || DEFAULT_SESSION_IDLE_TTL,
  );
  const sessionAbsoluteTtl = Number(
    env.SESSION_ABSOLUTE_TTL_SECONDS || DEFAULT_SESSION_ABSOLUTE_TTL,
  );
  check(
    Number.isSafeInteger(sessionIdleTtl) && sessionIdleTtl > 0,
    500,
    "SESSION_IDLE_TTL_SECONDS must be a positive integer",
  );
  check(
    Number.isSafeInteger(sessionAbsoluteTtl) &&
      sessionAbsoluteTtl >= sessionIdleTtl,
    500,
    "SESSION_ABSOLUTE_TTL_SECONDS must be at least SESSION_IDLE_TTL_SECONDS",
  );
  const deepLiteratureOrigin = env.DEEPLIT_ORIGIN
    ? new URL(env.DEEPLIT_ORIGIN)
    : null;
  const deepLiteraturePath = env.DEEPLIT_WEB_PATH || "";
  check(
    ["", "/deepxiv"].includes(deepLiteraturePath),
    500,
    "Unsupported literature path",
  );
  const deepLiteratureSecret = env.DEEPLIT_SSO_CLIENT_SECRET || "";
  check(
    (!deepLiteratureOrigin && !deepLiteratureSecret) ||
      (deepLiteratureOrigin && deepLiteratureSecret.length >= 32),
    500,
    "DEEPLIT_ORIGIN and a 32-character DEEPLIT_SSO_CLIENT_SECRET are required together",
  );
  if (deepLiteratureOrigin)
    check(
      ["http:", "https:"].includes(deepLiteratureOrigin.protocol) &&
        !deepLiteratureOrigin.username &&
        !deepLiteratureOrigin.password &&
        deepLiteratureOrigin.pathname === "/" &&
        !deepLiteratureOrigin.search &&
        !deepLiteratureOrigin.hash &&
        (deepLiteratureOrigin.protocol === "https:" ||
          deepLiteratureOrigin.hostname === "localhost" ||
          permitsHttp(deepLiteratureOrigin)),
      500,
      "DEEPLIT_ORIGIN must be an HTTPS origin (localhost may use HTTP)",
    );
  const literatureApiUrl = env.LITERATURE_API_URL
    ? new URL(env.LITERATURE_API_URL)
    : null;
  const literatureInternalSecret = env.LITERATURE_INTERNAL_SECRET || "";
  check(
    (!literatureApiUrl && !literatureInternalSecret) ||
      (literatureApiUrl && literatureInternalSecret.length >= 32),
    500,
    "LITERATURE_API_URL and a 32-character LITERATURE_INTERNAL_SECRET are required together",
  );
  if (literatureApiUrl)
    check(
      ["http:", "https:"].includes(literatureApiUrl.protocol) &&
        !literatureApiUrl.username &&
        !literatureApiUrl.password &&
        literatureApiUrl.pathname === "/" &&
        !literatureApiUrl.search &&
        !literatureApiUrl.hash,
      500,
      "LITERATURE_API_URL must be an HTTP(S) origin without credentials, path, query, or fragment",
    );
  const clientReleaseChannel = String(env.CLIENT_RELEASE_CHANNEL || "").trim();
  check(
    clientReleaseChannel === "" ||
      ["production", "staging", "development"].includes(clientReleaseChannel),
    500,
    "Unsupported CLIENT_RELEASE_CHANNEL",
  );
  return {
    origin,
    tokenQuota: quotaConfiguration(env),
    opencodeConfigFile: env.OPENCODE_ADMIN_CONFIG_FILE || "",
    opencodeAdminUrl: env.OPENCODE_ADMIN_URL || "",
    clientReleasesDir: env.CLIENT_RELEASES_DIR
      ? resolve(env.CLIENT_RELEASES_DIR)
      : "",
    clientReleaseChannel,
    sendPasswordReset: resetMailer(env),
    appOrigin: appOrigin.origin,
    appEntry: `${appOrigin.origin}${appPath}`,
    secure,
    researchOwnerEmail: env.PLATFORM_RESEARCH_OWNER_EMAIL || "",
    managed: env.MANAGED_EXECUTORS === "true",
    privateSpaces: env.PRIVATE_USER_SPACES === "true",
    sharedOriginSpaces,
    managedCapacity,
    sessionIdleTtl,
    sessionAbsoluteTtl,
    database: env.DATABASE_URL,
    port: Number(env.PORT || 5300),
    bind: env.BIND_ADDRESS || "127.0.0.1",
    deepLiterature: deepLiteratureOrigin
      ? {
          origin: deepLiteratureOrigin.origin,
          path: deepLiteraturePath,
          webUrl: `${deepLiteratureOrigin.origin}${deepLiteraturePath}`,
          secret: deepLiteratureSecret,
        }
      : null,
    literatureApi: literatureApiUrl
      ? {
          origin: literatureApiUrl.origin,
          secret: literatureInternalSecret,
        }
      : null,
    ui: resolve(
      env.ORX_UI_DIST ||
        fileURLToPath(new URL("../../../ui/dist", import.meta.url)),
    ),
  };
}
export const publicDir = fileURLToPath(new URL("../public", import.meta.url));
export const portalAssets = new Set([
  "/",
  "/_account/login",
  "/platform.js",
  "/platform.css",
  "/brand.svg",
  "/workspace-enter.html",
  "/workspace-enter.js",
  "/local-authorize.html",
  "/local-authorize.js",
]);
export const inlineScriptHashes = (html) => {
  const hashes = [];
  for (const match of html.matchAll(
    /<script(?![^>]*\bsrc\s*=)[^>]*>([\s\S]*?)<\/script>/gi,
  )) {
    if (match[1])
      hashes.push(
        `'sha256-${createHash("sha256").update(match[1], "utf8").digest("base64")}'`,
      );
  }
  return hashes;
};
export const json = (res, value, status = 200) => {
  const payload = Buffer.from(JSON.stringify(value), "utf8");
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    "content-type": "application/json; charset=utf-8",
    "content-length": payload.length,
  });
  res.end(payload);
};
export const input = async (req) => {
  check(req.headers["content-type"]?.split(";")[0] === "application/json", 415);
  try {
    const value = JSON.parse((await body(req, 32 * 1024)).toString());
    check(value && typeof value === "object" && !Array.isArray(value));
    return value;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, t("Invalid JSON format.", "JSON 格式无效"));
  }
};
export const audit = (db, actor, workspace, action, resource = null) =>
  db.query(
    "INSERT INTO audit_events(actor_id,workspace_id,action,resource) VALUES($1,$2,$3,$4)",
    [actor, workspace, action, resource],
  );
