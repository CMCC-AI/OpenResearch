import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { check, HttpError, SECURITY_HEADERS } from "./security.mjs";
import { t } from "./i18n.mjs";

const ALLOWED_CHANNELS = new Set(["production", "staging", "development"]);
const ALLOWED_PLATFORMS = new Set([
  "darwin-universal",
  "darwin-arm64",
  "darwin-x64",
  "windows-x64",
  "linux-x64",
  "linux-arm64",
]);
const ALLOWED_UPDATE_MODES = new Set([
  "in-place",
  "installer-guided",
  "manual",
]);
const SAFE_TAG_RE = /^v[0-9A-Za-z._-]+$/;
const SAFE_FILE_RE = /^[0-9A-Za-z._-]+$/;
const SHA256_RE = /^[0-9a-f]{64}$/i;

const PLATFORM_ALIAS_CANDIDATES = {
  macos: ["darwin-universal", "darwin-arm64", "darwin-x64"],
  darwin: ["darwin-universal", "darwin-arm64", "darwin-x64"],
  "darwin-universal": ["darwin-universal", "darwin-arm64", "darwin-x64"],
  "darwin-arm64": ["darwin-arm64", "darwin-universal"],
  "macos-arm64": ["darwin-arm64", "darwin-universal"],
  "darwin-x64": ["darwin-x64", "darwin-universal"],
  "macos-x64": ["darwin-x64", "darwin-universal"],
  windows: ["windows-x64"],
  "windows-x64": ["windows-x64"],
  win: ["windows-x64"],
  win32: ["windows-x64"],
  linux: ["linux-x64"],
  "linux-x64": ["linux-x64"],
  "linux-x86_64": ["linux-x64"],
  "linux-arm64": ["linux-arm64"],
  "linux-aarch64": ["linux-arm64"],
};

const CONTENT_TYPES = {
  ".dmg": "application/x-apple-diskimage",
  ".exe": "application/vnd.microsoft.portable-executable",
  ".appimage": "application/octet-stream",
  ".zip": "application/zip",
  ".md": "text/markdown; charset=utf-8",
  ".json": "application/json; charset=utf-8",
};

const ATTACHMENT_EXTENSIONS = new Set([".dmg", ".exe", ".appimage", ".zip"]);

function isSafeArtifactUrl(value) {
  if (typeof value !== "string" || !value.trim()) return false;
  if (value.includes("\\") || value.includes("\0")) return false;
  if (value.startsWith("/downloads/releases/")) {
    const parts = value.slice("/downloads/releases/".length).split("/");
    return (
      parts.length === 2 &&
      SAFE_TAG_RE.test(parts[0]) &&
      SAFE_FILE_RE.test(parts[1]) &&
      parts[1] !== "." &&
      parts[1] !== ".."
    );
  }
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

export function validateReleaseManifest(raw) {
  check(
    raw && typeof raw === "object" && !Array.isArray(raw),
    500,
    t("Invalid client release manifest format.", "客户端版本清单格式无效"),
  );
  check(
    raw.schemaVersion === 1,
    500,
    t(
      "Unsupported client release manifest schema version.",
      "不支持的客户端版本清单协议版本",
    ),
  );
  check(
    typeof raw.product === "string" && raw.product.trim().length > 0,
    500,
    t(
      "Client release manifest is missing product.",
      "客户端版本清单缺少 product",
    ),
  );
  check(
    ALLOWED_CHANNELS.has(raw.channel),
    500,
    t("Invalid client release channel.", "客户端发布通道无效"),
  );
  check(
    typeof raw.version === "string" &&
      /^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z._-]+)?$/.test(raw.version),
    500,
    t("Invalid client version.", "客户端版本号无效"),
  );
  check(
    typeof raw.tag === "string" && SAFE_TAG_RE.test(raw.tag),
    500,
    t("Invalid client version tag.", "客户端版本标签无效"),
  );
  check(
    typeof raw.publishedAt === "string" && raw.publishedAt.length > 0,
    500,
    t("Invalid client release time.", "客户端发布时间无效"),
  );
  const minSupportedVersion =
    raw.minSupportedVersion == null ? null : String(raw.minSupportedVersion);
  if (minSupportedVersion !== null) {
    check(
      /^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z._-]+)?$/.test(
        minSupportedVersion,
      ),
      500,
      t("Invalid minimum compatible version.", "最低兼容版本号无效"),
    );
  }
  let releaseNotes = null;
  if (raw.releaseNotes != null) {
    check(
      typeof raw.releaseNotes === "object" && !Array.isArray(raw.releaseNotes),
      500,
      t("Invalid changelog format.", "更新日志格式无效"),
    );
    const summary =
      typeof raw.releaseNotes.summary === "string"
        ? raw.releaseNotes.summary
        : "";
    const highlights = Array.isArray(raw.releaseNotes.highlights)
      ? raw.releaseNotes.highlights
          .filter((item) => typeof item === "string" && item.trim().length > 0)
          .slice(0, 30)
      : [];
    const changelogUrl =
      typeof raw.releaseNotes.changelogUrl === "string" &&
      isSafeArtifactUrl(raw.releaseNotes.changelogUrl)
        ? raw.releaseNotes.changelogUrl
        : null;
    releaseNotes = { summary, highlights, changelogUrl };
  }
  check(
    raw.platforms &&
      typeof raw.platforms === "object" &&
      !Array.isArray(raw.platforms),
    500,
    t("Invalid client platform manifest format.", "客户端平台清单格式无效"),
  );
  const platforms = {};
  for (const [key, item] of Object.entries(raw.platforms)) {
    check(
      ALLOWED_PLATFORMS.has(key),
      500,
      t(`Unknown platform identifier: ${key}`, `未知平台标识：${key}`),
    );
    check(
      item && typeof item === "object" && !Array.isArray(item),
      500,
      t(`Invalid platform entry: ${key}`, `平台条目无效：${key}`),
    );
    check(
      typeof item.os === "string" &&
        ["macos", "windows", "linux"].includes(item.os),
      500,
      t(`Invalid platform OS identifier: ${key}`, `平台系统标识无效：${key}`),
    );
    check(
      Array.isArray(item.arch) &&
        item.arch.length > 0 &&
        item.arch.every((a) => typeof a === "string" && a.trim().length > 0),
      500,
      t(
        `Invalid platform architecture list: ${key}`,
        `平台架构列表无效：${key}`,
      ),
    );
    check(
      typeof item.label === "string" && item.label.trim().length > 0,
      500,
      t(`Invalid platform name: ${key}`, `平台名称无效：${key}`),
    );
    check(
      typeof item.filename === "string" &&
        SAFE_FILE_RE.test(item.filename) &&
        item.filename !== "." &&
        item.filename !== "..",
      500,
      t(`Invalid installer filename: ${key}`, `安装包文件名无效：${key}`),
    );
    check(
      isSafeArtifactUrl(item.url),
      500,
      t(`Invalid installer download URL: ${key}`, `安装包下载地址无效：${key}`),
    );
    check(
      Number.isSafeInteger(item.size) && item.size >= 0,
      500,
      t(`Invalid installer size: ${key}`, `安装包大小无效：${key}`),
    );
    check(
      typeof item.sha256 === "string" && SHA256_RE.test(item.sha256),
      500,
      t(`Invalid installer checksum: ${key}`, `安装包校验和无效：${key}`),
    );
    check(
      typeof item.installerType === "string" && item.installerType.length > 0,
      500,
      t(`Invalid installer type: ${key}`, `安装包类型无效：${key}`),
    );
    check(
      ALLOWED_UPDATE_MODES.has(item.autoUpdateMode),
      500,
      t(`Invalid update mode: ${key}`, `更新模式无效：${key}`),
    );
    platforms[key] = {
      os: item.os,
      arch: item.arch,
      label: item.label,
      filename: item.filename,
      url: item.url,
      size: item.size,
      sha256: item.sha256.toLowerCase(),
      installerType: item.installerType,
      signed: Boolean(item.signed),
      notarized: Boolean(item.notarized),
      autoUpdateMode: item.autoUpdateMode,
      ...(typeof item.runtimeHash === "string" && item.runtimeHash
        ? { runtimeHash: item.runtimeHash }
        : {}),
    };
  }
  return {
    schemaVersion: 1,
    product: raw.product,
    channel: raw.channel,
    version: raw.version,
    tag: raw.tag,
    publishedAt: raw.publishedAt,
    minSupportedVersion,
    releaseNotes,
    platforms,
  };
}

export function resolvePlatformDownload(manifest, alias) {
  if (!manifest?.platforms) return null;
  const key = String(alias || "")
    .trim()
    .toLowerCase();
  const candidates = PLATFORM_ALIAS_CANDIDATES[key];
  if (!candidates) return null;
  for (const candidate of candidates) {
    if (manifest.platforms[candidate]) {
      return { key: candidate, artifact: manifest.platforms[candidate] };
    }
  }
  return null;
}

function parseByteRange(rangeHeader, totalSize) {
  if (typeof rangeHeader !== "string" || !rangeHeader.startsWith("bytes=")) {
    return null;
  }
  const spec = rangeHeader.slice("bytes=".length).split(",")[0].trim();
  const match = /^(\d*)-(\d*)$/.exec(spec);
  if (!match || (!match[1] && !match[2])) return { invalid: true };
  if (totalSize === 0) return { invalid: true };
  let start;
  let end;
  if (!match[1]) {
    const suffix = Number.parseInt(match[2], 10);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { invalid: true };
    start = Math.max(0, totalSize - suffix);
    end = totalSize - 1;
  } else {
    start = Number.parseInt(match[1], 10);
    end = match[2] ? Number.parseInt(match[2], 10) : totalSize - 1;
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start >= totalSize ||
      end < start
    ) {
      return { invalid: true };
    }
    end = Math.min(end, totalSize - 1);
  }
  return { start, end };
}

function applyStrictCors(req, res, config) {
  const origin = req.headers.origin;
  if (origin && origin === config.appOrigin) {
    res.setHeader("access-control-allow-origin", config.appOrigin);
    res.setHeader("vary", "Origin");
  }
}

async function readManifestBundle(releasesDir) {
  if (!releasesDir) return null;
  const manifestPath = resolve(releasesDir, "manifest.json");
  let manifestRaw;
  try {
    manifestRaw = await readFile(manifestPath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  let parsed;
  try {
    parsed = JSON.parse(manifestRaw);
  } catch {
    throw new HttpError(
      500,
      t(
        "Failed to parse client release manifest JSON.",
        "客户端版本清单 JSON 解析失败",
      ),
    );
  }
  const manifest = validateReleaseManifest(parsed);
  let signature = null;
  try {
    const sigRaw = await readFile(resolve(releasesDir, "manifest.sig"), "utf8");
    const trimmed = sigRaw.trim();
    if (trimmed) signature = trimmed;
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  return { manifest, manifestRaw, signature };
}

function jsonNoCache(req, res, value, status = 200) {
  res.setHeader("cache-control", "no-cache");
  const payload = Buffer.from(JSON.stringify(value), "utf8");
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    "content-type": "application/json; charset=utf-8",
    "content-length": payload.length,
    "cache-control": "no-cache",
  });
  res.end(req.method === "HEAD" ? undefined : payload);
}

export function clientReleaseRoutes({ config }) {
  return {
    async handlePublic(req, res, path) {
      if (
        path === "/api/platform/client-releases/latest" ||
        path === "/api/platform/client-releases/history"
      ) {
        applyStrictCors(req, res, config);
        if (req.method === "OPTIONS") {
          res.setHeader("access-control-allow-methods", "GET, HEAD, OPTIONS");
          res.setHeader(
            "access-control-allow-headers",
            "content-type, x-orx-locale",
          );
          res.writeHead(204);
          res.end();
          return true;
        }
        check(req.method === "GET" || req.method === "HEAD", 405);
        const channelFallback = config.clientReleaseChannel || "production";
        if (path === "/api/platform/client-releases/latest") {
          const bundle = await readManifestBundle(config.clientReleasesDir);
          if (!bundle) {
            jsonNoCache(req, res, {
              available: false,
              channel: channelFallback,
              manifest: null,
              manifestRaw: null,
              signature: null,
              downloadBaseUrl: config.origin.origin,
            });
            return true;
          }
          jsonNoCache(req, res, {
            available: true,
            channel: bundle.manifest.channel,
            manifest: bundle.manifest,
            manifestRaw: bundle.manifestRaw,
            signature: bundle.signature,
            downloadBaseUrl: config.origin.origin,
          });
          return true;
        }
        let items = [];
        if (config.clientReleasesDir) {
          try {
            const historyRaw = await readFile(
              resolve(config.clientReleasesDir, "history.json"),
              "utf8",
            );
            const parsed = JSON.parse(historyRaw);
            if (Array.isArray(parsed)) {
              items = parsed
                .slice(0, 10)
                .map((entry) => validateReleaseManifest(entry));
            }
          } catch (error) {
            if (error?.code !== "ENOENT") throw error;
            const bundle = await readManifestBundle(config.clientReleasesDir);
            if (bundle) items = [bundle.manifest];
          }
        }
        jsonNoCache(req, res, { items });
        return true;
      }

      const latestMatch = /^\/downloads\/latest\/([a-zA-Z0-9_-]+)$/.exec(path);
      if (latestMatch) {
        check(req.method === "GET" || req.method === "HEAD", 405);
        const bundle = await readManifestBundle(config.clientReleasesDir);
        const resolved = resolvePlatformDownload(
          bundle?.manifest,
          latestMatch[1],
        );
        if (!resolved) {
          jsonNoCache(
            req,
            res,
            {
              error: t(
                "No client installer has been published for this platform yet.",
                "当前环境暂未发布该平台客户端安装包",
              ),
            },
            404,
          );
          return true;
        }
        res.writeHead(302, {
          ...SECURITY_HEADERS,
          location: resolved.artifact.url,
          "cache-control": "no-cache",
        });
        res.end();
        return true;
      }

      const releaseMatch = /^\/downloads\/releases\/([^/]+)\/([^/]+)$/.exec(
        path,
      );
      if (releaseMatch) {
        check(req.method === "GET" || req.method === "HEAD", 405);
        check(
          Boolean(config.clientReleasesDir),
          404,
          t(
            "Client releases directory is not configured.",
            "客户端安装包目录未配置",
          ),
        );
        let tag;
        let filename;
        try {
          tag = decodeURIComponent(releaseMatch[1]);
          filename = decodeURIComponent(releaseMatch[2]);
        } catch {
          throw new HttpError(
            400,
            t("Invalid download path encoding.", "下载路径编码无效"),
          );
        }
        if (
          !SAFE_TAG_RE.test(tag) ||
          !SAFE_FILE_RE.test(filename) ||
          filename === "." ||
          filename === ".."
        ) {
          throw new HttpError(404, t("File not found.", "文件不存在"));
        }
        const rootDir = resolve(config.clientReleasesDir);
        const filePath = resolve(rootDir, tag, filename);
        check(
          filePath.startsWith(rootDir + sep),
          404,
          t("File not found.", "文件不存在"),
        );
        let info;
        try {
          info = await stat(filePath);
        } catch (error) {
          if (error?.code === "ENOENT")
            throw new HttpError(404, t("File not found.", "文件不存在"));
          throw error;
        }
        check(info.isFile(), 404, t("File not found.", "文件不存在"));
        const ext = extname(filename).toLowerCase();
        const headers = {
          ...SECURITY_HEADERS,
          "content-type": CONTENT_TYPES[ext] || "application/octet-stream",
          "cache-control": "public, max-age=31536000, immutable",
          "accept-ranges": "bytes",
        };
        if (ATTACHMENT_EXTENSIONS.has(ext)) {
          headers["content-disposition"] = `attachment; filename="${filename}"`;
        }
        const parsedRange = parseByteRange(req.headers.range, info.size);
        if (parsedRange?.invalid) {
          res.writeHead(416, {
            ...headers,
            "content-range": `bytes */${info.size}`,
          });
          res.end();
          return true;
        }
        if (parsedRange) {
          const { start, end } = parsedRange;
          headers["content-range"] = `bytes ${start}-${end}/${info.size}`;
          headers["content-length"] = String(end - start + 1);
          res.writeHead(206, headers);
          if (req.method === "HEAD") {
            res.end();
            return true;
          }
          await new Promise((done, reject) => {
            const stream = createReadStream(filePath, { start, end });
            stream.on("error", reject);
            stream.on("end", done);
            stream.pipe(res);
          });
          return true;
        }
        headers["content-length"] = String(info.size);
        res.writeHead(200, headers);
        if (req.method === "HEAD") {
          res.end();
          return true;
        }
        await new Promise((done, reject) => {
          const stream = createReadStream(filePath);
          stream.on("error", reject);
          stream.on("end", done);
          stream.pipe(res);
        });
        return true;
      }

      return false;
    },
  };
}
