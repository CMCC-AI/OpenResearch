import { createHash } from "node:crypto";
import { gzip } from "node:zlib";
import { transaction } from "./db.mjs";
import { localize, requestLocale } from "./i18n.mjs";
import { body } from "./tunnel.mjs";
import {
  check,
  id,
  SECURITY_HEADERS,
  text,
  browserSessionOrigin,
  workspaceOrigin,
} from "./security.mjs";
import {
  CASE_FILE_LIMIT,
  CASE_TOTAL_LIMIT,
  NATIVE_FILE_LIMIT,
  NATIVE_METADATA_LIMIT,
  NATIVE_TOTAL_LIMIT,
  caseInput,
  fields,
  jsonbSafe,
  jsonbString,
  list,
  normalizeCase,
  normalizeCaseLocale,
  normalizeCover,
  normalizeNativeWorkspace,
  normalizeTranslations,
  object,
  projectCaseForLocale,
  string,
  uuid,
} from "./featured-cases-normalize.mjs";

export {
  CASE_FILE_LIMIT,
  CASE_TOTAL_LIMIT,
  NATIVE_METADATA_LIMIT,
  jsonbSafe,
  jsonbString,
  normalizeCase,
  normalizeNativeWorkspace,
};

const gzipAsync = (buf) =>
  new Promise((resolve, reject) =>
    gzip(buf, (error, result) => (error ? reject(error) : resolve(result))),
  );

export function featuredCaseRoutes({
  config,
  pool,
  session,
  json,
  audit,
  limit,
}) {
  async function handleList(req, res, admin) {
    const locale = requestLocale(req);
    const result = await pool.query(
      `SELECT ${fields}${admin ? ",source_project_id,snapshot #>> '{workspace,sourceSessionId}' AS source_session_id" : ""} FROM featured_cases ${admin ? "" : "WHERE status='published'"} ORDER BY sort_order,published_at DESC NULLS LAST,created_at DESC LIMIT 200`,
    );
    json(res, {
      cases: result.rows.map((row) =>
        projectCaseForLocale(row, locale, { admin }),
      ),
    });
    return true;
  }
  async function handleRead(
    req,
    res,
    caseId,
    action,
    fileId,
    admin,
    isLocalClient = false,
  ) {
    const locale = requestLocale(req);
    if (action === "assets" && !fileId) {
      check(req.method === "GET" || req.method === "HEAD", 405);
      const name = new URL(req.url, config.origin).searchParams.get("name");
      check(
        typeof name === "string" &&
          /^(?:native|cover)-[0-9a-f]{64}\.[a-z0-9]{1,10}$/i.test(name),
        404,
      );
      const result = await pool.query(
        `SELECT f.content,f.size,f.sha256 FROM featured_case_files f JOIN featured_cases c ON c.id=f.case_id WHERE c.id=$1 AND f.name=$2 ${admin ? "" : "AND c.status='published'"}`,
        [caseId, name],
      );
      const file = result.rows[0];
      check(
        file,
        404,
        localize(
          locale,
          "Case file not found or case is unpublished",
          "案例文件不存在或案例已下架",
        ),
      );
      const extension = name.split(".").at(-1).toLowerCase();
      const mime =
        {
          png: "image/png",
          jpg: "image/jpeg",
          jpeg: "image/jpeg",
          gif: "image/gif",
          webp: "image/webp",
          svg: "image/svg+xml",
          pdf: "application/pdf",
          zip: "application/zip",
        }[extension] || "text/plain; charset=utf-8";
      let content = file.content;
      let status = 200;
      const range = req.headers.range?.match(/^bytes=(\d+)-(\d*)$/);
      const headers = {};
      if (range && req.method !== "HEAD") {
        const start = Number(range[1]),
          end = range[2]
            ? Math.min(Number(range[2]), file.size - 1)
            : file.size - 1;
        if (start >= file.size || end < start) {
          res.writeHead(416, { "content-range": `bytes */${file.size}` });
          res.end();
          return true;
        }
        content = content.subarray(start, end + 1);
        status = 206;
        headers["content-range"] = `bytes ${start}-${end}/${file.size}`;
      }
      res.writeHead(status, {
        ...SECURITY_HEADERS,
        ...headers,
        "accept-ranges": "bytes",
        "content-type": mime,
        "content-length": content.length,
        "content-security-policy": "sandbox; default-src 'none'",
        "x-openresearch-presentation": [
          "png",
          "jpg",
          "jpeg",
          "gif",
          "webp",
          "svg",
        ].includes(extension)
          ? "image"
          : extension === "pdf"
            ? "pdf"
            : [
                  "md",
                  "txt",
                  "json",
                  "csv",
                  "py",
                  "js",
                  "ts",
                  "html",
                  "tex",
                ].includes(extension)
              ? "text"
              : "download",
      });
      res.end(req.method === "HEAD" ? undefined : content);
      return true;
    }
    if (action === "files" && fileId) {
      check(uuid(fileId) && req.method === "GET", 404);
      const result = await pool.query(
        `SELECT f.name,f.size,f.sha256,f.content FROM featured_case_files f JOIN featured_cases c ON c.id=f.case_id WHERE c.id=$1 AND f.id=$2 ${admin ? "" : "AND c.status='published'"}`,
        [caseId, fileId],
      );
      const file = result.rows[0];
      check(
        file,
        404,
        localize(
          locale,
          "Artifact file not found or case is unpublished",
          "成果文件不存在或案例已下架",
        ),
      );
      const name = encodeURIComponent(file.name).replace(
        /['()*]/g,
        (char) => "%" + char.charCodeAt(0).toString(16),
      );
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        "content-type": "application/octet-stream",
        "content-disposition": `attachment; filename="research-artifact"; filename*=UTF-8''${name}`,
        "content-length": file.size,
        "content-security-policy": "sandbox; default-src 'none'",
      });
      res.end(file.content);
      return true;
    }
    if (!action && req.method === "GET") {
      const metaOnly =
        Boolean(req.url) &&
        new URL(req.url, config.origin).searchParams.get("meta") === "1";
      if (metaOnly) {
        const result = await pool.query(
          `SELECT ${fields}${admin ? ",source_project_id,expected_file_count,snapshot #>> '{workspace,sourceSessionId}' AS source_session_id" : ""} FROM featured_cases WHERE id=$1 ${admin ? "" : "AND status='published'"}`,
          [caseId],
        );
        check(
          result.rows[0],
          404,
          localize(
            locale,
            "Case not found or not yet published",
            "案例不存在或尚未发布",
          ),
        );
        json(res, projectCaseForLocale(result.rows[0], locale, { admin }));
        return true;
      }
      const result = await pool.query(
        `SELECT ${fields},snapshot${admin ? ",source_project_id,expected_file_count,snapshot #>> '{workspace,sourceSessionId}' AS source_session_id" : ""} FROM featured_cases WHERE id=$1 ${admin ? "" : "AND status='published'"}`,
        [caseId],
      );
      check(
        result.rows[0],
        404,
        localize(
          locale,
          "Case not found or not yet published",
          "案例不存在或尚未发布",
        ),
      );
      const files = await pool.query(
        "SELECT id,name,size,sha256 FROM featured_case_files WHERE case_id=$1 ORDER BY name,id",
        [caseId],
      );
      const payload = {
        ...projectCaseForLocale(result.rows[0], locale, { admin }),
        files: files.rows,
      };
      const acceptsGzip = String(req.headers?.["accept-encoding"] ?? "")
        .toLowerCase()
        .includes("gzip");
      if (
        acceptsGzip &&
        typeof res.writeHead === "function" &&
        typeof res.end === "function"
      ) {
        const raw = Buffer.from(JSON.stringify(payload), "utf8");
        if (raw.length >= 2048) {
          const compressed = await gzipAsync(raw);
          res.setHeader(
            "vary",
            isLocalClient ? "Accept-Encoding" : "Origin, Accept-Encoding",
          );
          res.writeHead(200, {
            ...SECURITY_HEADERS,
            "content-type": "application/json; charset=utf-8",
            "content-encoding": "gzip",
            "content-length": compressed.length,
            "x-case-json-bytes": String(raw.length),
          });
          res.end(compressed);
          return true;
        }
      }
      json(res, payload);
      return true;
    }
    return false;
  }
  const handler = async (req, res, path, workspace, options = null) => {
    const isLocalAdmin = Boolean(options?.localClientAdmin);
    const admin = isLocalAdmin
      ? true
      : path === "/api/platform/admin/cases" ||
        path.startsWith("/api/platform/admin/cases/");
    const prefix = isLocalAdmin
      ? "/api/platform/local-client/admin/cases"
      : admin
        ? "/api/platform/admin/cases"
        : "/api/platform/cases";
    if (
      !isLocalAdmin &&
      !admin &&
      path !== prefix &&
      !path.startsWith(prefix + "/")
    )
      return false;
    if (isLocalAdmin && path !== prefix && !path.startsWith(prefix + "/"))
      return false;
    const locale = requestLocale(req);
    if (!isLocalAdmin) {
      const origin =
        req.headers.origin === config.origin.origin
          ? config.origin.origin
          : workspace
            ? workspaceOrigin(config, workspace)
            : config.appOrigin;
      browserSessionOrigin(req, origin);
      res.setHeader("access-control-allow-origin", origin);
      res.setHeader("access-control-allow-credentials", "true");
      res.setHeader("vary", "Origin");
      res.setHeader(
        "access-control-expose-headers",
        "content-length,content-range,accept-ranges,x-openresearch-presentation,x-case-json-bytes",
      );
      res.setHeader("cache-control", "private, no-store");
      if (req.method === "OPTIONS") {
        res.setHeader(
          "access-control-allow-methods",
          "GET, HEAD, POST, DELETE, OPTIONS",
        );
        res.setHeader(
          "access-control-allow-headers",
          "content-type,range,x-orx-locale",
        );
        res.writeHead(204);
        res.end();
        return true;
      }
    } else {
      res.setHeader("cache-control", "private, no-store");
    }
    const authorize = async () => {
      const user = isLocalAdmin
        ? await options.authenticateBearer(req)
        : await session(req);
      if (admin) {
        const locale = requestLocale(req);
        check(
          user.is_admin,
          403,
          localize(
            locale,
            "Only system administrators can manage featured cases",
            "仅系统管理员可发布精选案例",
          ),
        );
      }
      return user;
    };
    const user = await authorize();
    await limit(`cases:${user.user_id}`, admin ? 600 : 300, 60);
    if (!admin)
      check(
        req.method === "GET" ||
          (req.method === "HEAD" && path.endsWith("/assets")),
        405,
      );
    const suffix = path.slice(prefix.length).split("/").filter(Boolean);
    check(suffix.length <= 3, 404);
    if (suffix.length === 0) {
      if (req.method === "GET") return await handleList(req, res, admin);
      check(admin && req.method === "POST", 405);
      const value = await caseInput(req);
      const snapshot = normalizeCase(value.snapshot);
      check(
        Number.isSafeInteger(value.expectedFileCount) &&
          value.expectedFileCount >= 0 &&
          value.expectedFileCount <= (value.snapshot.workspace ? 2000 : 200),
      );
      const source = text(value.sourceProjectId, 100);
      const cover = normalizeCover(value.cover);
      const hasLocaleFields =
        value.locale !== undefined || value.translations !== undefined;
      const caseLocale =
        value.locale === undefined
          ? "zh-CN"
          : normalizeCaseLocale(value.locale) || "zh-CN";
      const caseTranslations =
        value.translations === undefined
          ? {}
          : normalizeTranslations(value.translations) || {};
      const caseId = id();
      await authorize();
      await transaction(pool, async (db) => {
        if (hasLocaleFields) {
          await db.query(
            `INSERT INTO featured_cases(id,created_by,source_project_id,title,summary,category,snapshot,expected_file_count,cover,locale,translations) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb)`,
            [
              caseId,
              user.user_id,
              source,
              text(value.title, 200),
              text(value.summary, 4000),
              text(value.category, 80),
              jsonbString(snapshot),
              value.expectedFileCount,
              cover,
              caseLocale,
              jsonbString(caseTranslations),
            ],
          );
        } else {
          await db.query(
            `INSERT INTO featured_cases(id,created_by,source_project_id,title,summary,category,snapshot,expected_file_count,cover) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
            [
              caseId,
              user.user_id,
              source,
              text(value.title, 200),
              text(value.summary, 4000),
              text(value.category, 80),
              jsonbString(snapshot),
              value.expectedFileCount,
              cover,
            ],
          );
        }
        await audit(db, user.user_id, null, "case.draft", caseId);
      });
      json(res, { id: caseId }, 201);
      return true;
    }
    const [caseId, action, fileId] = suffix;
    check(uuid(caseId), 404);
    check(!fileId || action === "files", 404);
    if (await handleRead(req, res, caseId, action, fileId, admin, isLocalAdmin))
      return true;
    if (action === "native" && !fileId) {
      check(admin && req.method === "POST", 405);
      const value = await caseInput(req, 768 * 1024 * 1024);
      const native = normalizeNativeWorkspace(value.workspace);
      const nextTitle =
        value.title === undefined ? null : text(value.title, 200);
      const nextSummary =
        value.summary === undefined ? null : text(value.summary, 4000);
      const nextCategory =
        value.category === undefined ? null : text(value.category, 80);
      const updateCover = value.cover !== undefined;
      const nextCover = updateCover ? normalizeCover(value.cover) : null;
      const manifestNames = new Set(Object.values(native.assets));
      check(
        manifestNames.size <= 2000,
        413,
        localize(
          locale,
          "Original project copy can contain at most 2,000 files.",
          "原项目副本最多包含 2,000 个文件",
        ),
      );
      const copies = list(
        value.assets ?? [],
        (file) => {
          object(file);
          string(file.name, 255);
          check(/^native-[0-9a-f]{64}\.[a-z0-9]{1,10}$/i.test(file.name));
          check(
            typeof file.content === "string" &&
              file.content.length <= Math.ceil(NATIVE_FILE_LIMIT / 3) * 4 + 4,
            413,
          );
          const content = Buffer.from(file.content, "base64");
          check(content.length <= NATIVE_FILE_LIMIT, 413);
          const sha256 = createHash("sha256").update(content).digest("hex");
          check(
            file.name.startsWith(`native-${sha256}.`),
            400,
            localize(locale, "File verification failed.", "文件校验失败"),
          );
          return {
            id: id(),
            name: file.name,
            size: content.length,
            sha256,
            content,
          };
        },
        2000,
      );
      check(
        copies.reduce((sum, file) => sum + file.size, 0) <= NATIVE_TOTAL_LIMIT,
        413,
      );
      const names = new Set(copies.map((file) => file.name));
      check(names.size === copies.length);
      check(
        [...names].every((name) => manifestNames.has(name)),
        400,
        localize(
          locale,
          "Uploaded files do not belong to the original project.",
          "上传了不属于原项目的文件",
        ),
      );
      await authorize();
      await transaction(pool, async (db) => {
        const current = (
          await db.query(
            "SELECT revision,snapshot,source_project_id FROM featured_cases WHERE id=$1 FOR UPDATE",
            [caseId],
          )
        ).rows[0];
        check(current, 404);
        check(
          current.revision === value.revision,
          409,
          localize(
            locale,
            "Case has changed. Reload and try again.",
            "案例已变化，请重新读取",
          ),
        );
        check(
          current.source_project_id === native.projectId,
          400,
          localize(
            locale,
            "Only the originally linked project can be synced.",
            "只允许同步原关联项目",
          ),
        );
        check(
          (current.snapshot?.workspace?.sourceSessionId ?? null) ===
            (native.sourceSessionId ?? null),
          400,
          localize(
            locale,
            "Only the originally linked conversation scope can be synced.",
            "只允许同步原关联对话范围",
          ),
        );
        const existing = await db.query(
          "SELECT name FROM featured_case_files WHERE case_id=$1",
          [caseId],
        );
        await db.query(
          "DELETE FROM featured_case_files WHERE case_id=$1 AND NOT (name = ANY($2::text[]))",
          [caseId, [...manifestNames]],
        );
        for (const file of copies)
          await db.query(
            "INSERT INTO featured_case_files VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(case_id,name) DO UPDATE SET size=EXCLUDED.size,sha256=EXCLUDED.sha256,content=EXCLUDED.content",
            [file.id, caseId, file.name, file.size, file.sha256, file.content],
          );
        await db.query(
          "UPDATE featured_cases SET snapshot=$2,expected_file_count=$3,title=COALESCE($4,title),summary=COALESCE($5,summary),category=COALESCE($6,category),cover=CASE WHEN $7 THEN $8 ELSE cover END,revision=revision+1,updated_at=now() WHERE id=$1",
          [
            caseId,
            jsonbString({
              sessions: [],
              projectName: native.responses["/api/projects"].projects[0].name,
              workspace: native,
            }),
            manifestNames.size,
            nextTitle,
            nextSummary,
            nextCategory,
            updateCover,
            nextCover,
          ],
        );
        await audit(db, user.user_id, null, "case.native", caseId);
      });
      json(res, { ok: true });
      return true;
    }
    check(admin, 405);
    if (action === "files") {
      check(!fileId && req.method === "POST", 405);
      const name = text(
        new URL(req.url, config.origin).searchParams.get("name"),
        255,
      );
      check(
        !/[\\/\x00-\x1f\x7f]/.test(name) && ![".", ".."].includes(name),
        400,
        localize(
          locale,
          "Use a public filename without directory separators.",
          "请使用不含目录的公开文件名",
        ),
      );
      check(req.headers["content-type"] === "application/octet-stream", 415);
      const nativeFile = /^native-[0-9a-f]{64}\.[a-z0-9]{1,10}$/i.test(name);
      const content = await body(
        req,
        nativeFile ? NATIVE_FILE_LIMIT : CASE_FILE_LIMIT,
      );
      await authorize();
      const file = {
        id: id(),
        name,
        size: content.length,
        sha256: createHash("sha256").update(content).digest("hex"),
      };
      await transaction(pool, async (db) => {
        const row = (
          await db.query(
            "SELECT status FROM featured_cases WHERE id=$1 FOR UPDATE",
            [caseId],
          )
        ).rows[0];
        check(row, 404);
        check(
          row.status === "draft",
          409,
          localize(
            locale,
            "Unpublish the case before editing public content.",
            "请先下架案例，再修改公开内容",
          ),
        );
        const usage = (
          await db.query(
            "SELECT count(*)::int AS count,coalesce(sum(size),0)::bigint AS bytes FROM featured_case_files WHERE case_id=$1",
            [caseId],
          )
        ).rows[0];
        check(
          usage.count < (nativeFile ? 2000 : 200) &&
            Number(usage.bytes) + content.length <=
              (nativeFile ? NATIVE_TOTAL_LIMIT : CASE_TOTAL_LIMIT),
          413,
          nativeFile
            ? localize(
                locale,
                "Original project copy allows at most 2,000 files and 512 MB total",
                "原项目副本最多 2,000 个文件，总计 512 MB",
              )
            : localize(
                locale,
                "Supplementary artifacts allow at most 200 files and 200 MB total",
                "补充成果最多 200 个文件，总计 200 MB",
              ),
        );
        const exists = await db.query(
          "SELECT 1 FROM featured_case_files WHERE case_id=$1 AND name=$2",
          [caseId, name],
        );
        check(
          !exists.rows.length,
          409,
          localize(locale, "Public filename already exists.", "公开文件名重复"),
        );
        await db.query(
          "INSERT INTO featured_case_files VALUES($1,$2,$3,$4,$5,$6)",
          [file.id, caseId, name, file.size, file.sha256, content],
        );
        await db.query(
          "UPDATE featured_cases SET revision=revision+1,updated_at=now() WHERE id=$1",
          [caseId],
        );
        await audit(db, user.user_id, null, "case.file", caseId);
      });
      json(res, file, 201);
      return true;
    }
    if (action === "cover" && !fileId) {
      check(req.method === "POST", 405);
      const mimeType = String(req.headers["content-type"] || "")
        .split(";")[0]
        .trim()
        .toLowerCase();
      const extension = {
        "image/png": "png",
        "image/jpeg": "jpg",
        "image/webp": "webp",
        "image/svg+xml": "svg",
      }[mimeType];
      check(
        extension,
        415,
        localize(
          locale,
          "Cover image must be PNG, JPG, WebP, or SVG.",
          "仅支持 PNG、JPG、WebP 或 SVG 格式封面图",
        ),
      );
      const content = await body(req, 5 * 1024 * 1024);
      check(
        content.length > 0,
        400,
        localize(locale, "Cover image cannot be empty.", "封面图不能为空"),
      );
      const revisionParam = new URL(req.url, config.origin).searchParams.get(
        "revision",
      );
      const expectedRevision =
        revisionParam === null ? null : Number(revisionParam);
      if (expectedRevision !== null) {
        check(Number.isSafeInteger(expectedRevision), 400);
      }
      await authorize();
      const sha256 = createHash("sha256").update(content).digest("hex");
      const name = `cover-${sha256}.${extension}`;
      const cover = `asset:${name}`;
      await transaction(pool, async (db) => {
        const row = (
          await db.query(
            "SELECT revision FROM featured_cases WHERE id=$1 FOR UPDATE",
            [caseId],
          )
        ).rows[0];
        check(row, 404);
        check(
          expectedRevision === null || row.revision === expectedRevision,
          409,
          localize(
            locale,
            "Case has changed. Reload and try again.",
            "案例已变化，请重新读取",
          ),
        );
        await db.query(
          "DELETE FROM featured_case_files WHERE case_id=$1 AND name LIKE 'cover-%' AND name <> $2",
          [caseId, name],
        );
        await db.query(
          "INSERT INTO featured_case_files VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(case_id,name) DO UPDATE SET size=EXCLUDED.size,sha256=EXCLUDED.sha256,content=EXCLUDED.content",
          [id(), caseId, name, content.length, sha256, content],
        );
        await db.query(
          "UPDATE featured_cases SET cover=$2,revision=revision+1,updated_at=now() WHERE id=$1",
          [caseId, cover],
        );
        await audit(db, user.user_id, null, "case.cover", caseId);
      });
      json(res, { ok: true, cover, name }, 201);
      return true;
    }
    if (!action && req.method === "DELETE") {
      await transaction(pool, async (db) => {
        const row = (
          await db.query(
            "SELECT status FROM featured_cases WHERE id=$1 FOR UPDATE",
            [caseId],
          )
        ).rows[0];
        check(row, 404);
        check(
          row.status === "draft",
          409,
          localize(locale, "Unpublish the case first.", "请先下架案例"),
        );
        await db.query("DELETE FROM featured_cases WHERE id=$1", [caseId]);
        await audit(db, user.user_id, null, "case.delete", caseId);
      });
      json(res, { ok: true });
      return true;
    }
    check(
      req.method === "POST" &&
        ["publish", "unpublish", "order", "meta"].includes(action),
      405,
    );
    const value = await caseInput(req);
    await authorize();
    await transaction(pool, async (db) => {
      const row = (
        await db.query(
          "SELECT status,revision,expected_file_count FROM featured_cases WHERE id=$1 FOR UPDATE",
          [caseId],
        )
      ).rows[0];
      check(row, 404);
      check(
        Number.isSafeInteger(value.revision) && row.revision === value.revision,
        409,
        localize(
          locale,
          "Case has changed. Preview and confirm again.",
          "案例已变化，请重新预览确认",
        ),
      );
      if (action === "publish") {
        check(
          row.status === "draft" && value.reviewed === true,
          400,
          localize(
            locale,
            "Review the full conversation and artifact files before publishing.",
            "请先审核完整对话和成果文件",
          ),
        );
        const files = await db.query(
          "SELECT count(*)::int AS count FROM featured_case_files WHERE case_id=$1 AND name NOT LIKE 'cover-%'",
          [caseId],
        );
        check(
          files.rows[0].count === row.expected_file_count,
          409,
          localize(
            locale,
            "Artifact files have not finished copying, so the case cannot be published. Delete the draft and re-import.",
            "成果文件尚未复制完整，不能发布；请删除草稿后重新导入",
          ),
        );
        await db.query(
          "UPDATE featured_cases SET status='published',published_at=now(),revision=revision+1,updated_at=now() WHERE id=$1",
          [caseId],
        );
      } else if (action === "unpublish") {
        await db.query(
          "UPDATE featured_cases SET status='draft',revision=revision+1,updated_at=now() WHERE id=$1",
          [caseId],
        );
      } else if (action === "meta") {
        const nextTitle = text(value.title, 200);
        const nextSummary = text(value.summary, 4000);
        const nextCategory = text(value.category, 80);
        const updateCover = value.cover !== undefined;
        const nextCover = updateCover ? normalizeCover(value.cover) : null;
        const updateTranslations = value.translations !== undefined;
        const nextTranslations = updateTranslations
          ? (normalizeTranslations(value.translations) ?? {})
          : null;
        const nextLocale =
          value.locale === undefined ? null : normalizeCaseLocale(value.locale);
        if (updateTranslations || value.locale !== undefined) {
          await db.query(
            "UPDATE featured_cases SET title=$2,summary=$3,category=$4,cover=CASE WHEN $5 THEN $6 ELSE cover END,translations=CASE WHEN $7 THEN $8::jsonb ELSE translations END,locale=COALESCE($9,locale),revision=revision+1,updated_at=now() WHERE id=$1",
            [
              caseId,
              nextTitle,
              nextSummary,
              nextCategory,
              updateCover,
              nextCover,
              updateTranslations,
              nextTranslations ? jsonbString(nextTranslations) : null,
              nextLocale,
            ],
          );
        } else {
          await db.query(
            "UPDATE featured_cases SET title=$2,summary=$3,category=$4,cover=CASE WHEN $5 THEN $6 ELSE cover END,revision=revision+1,updated_at=now() WHERE id=$1",
            [
              caseId,
              nextTitle,
              nextSummary,
              nextCategory,
              updateCover,
              nextCover,
            ],
          );
        }
      } else {
        check(
          Number.isSafeInteger(value.order) && Math.abs(value.order) <= 100000,
        );
        await db.query(
          "UPDATE featured_cases SET sort_order=$2,revision=revision+1,updated_at=now() WHERE id=$1",
          [caseId, value.order],
        );
      }
      await audit(db, user.user_id, null, `case.${action}`, caseId);
    });
    json(res, { ok: true });
    return true;
  };
  handler.localClient = async (req, res, path, authenticateBearer) => {
    const prefix = "/api/platform/local-client/cases";
    if (path !== prefix && !path.startsWith(prefix + "/")) return false;
    res.setHeader("cache-control", "private, no-store");
    const user = await authenticateBearer(req);
    await limit(`cases:${user.user_id}`, 300, 60);
    check(
      req.method === "GET" ||
        (req.method === "HEAD" && path.endsWith("/assets")),
      405,
    );
    const suffix = path.slice(prefix.length).split("/").filter(Boolean);
    check(suffix.length <= 3, 404);
    if (suffix.length === 0) return await handleList(req, res, false);
    const [caseId, action, fileId] = suffix;
    check(uuid(caseId), 404);
    check(!fileId || action === "files", 404);
    const handled = await handleRead(
      req,
      res,
      caseId,
      action,
      fileId,
      false,
      true,
    );
    check(handled, 405);
    return true;
  };
  handler.localClientAdmin = async (req, res, path, authenticateBearer) => {
    const prefix = "/api/platform/local-client/admin/cases";
    if (path !== prefix && !path.startsWith(prefix + "/")) return false;
    return await handler(req, res, path, null, {
      localClientAdmin: true,
      authenticateBearer,
    });
  };
  return handler;
}
