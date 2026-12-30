import { createHash } from "node:crypto";
import { gzip } from "node:zlib";
import { transaction } from "./db.mjs";
import { parseLocaleTag, t } from "./i18n.mjs";
import { body } from "./tunnel.mjs";
import {
  check,
  id,
  text,
  browserSessionOrigin,
  workspaceOrigin,
} from "./security.mjs";

const gzipAsync = (buf) =>
  new Promise((resolve, reject) =>
    gzip(buf, (error, result) => (error ? reject(error) : resolve(result))),
  );

export const CASE_FILE_LIMIT = 25 * 1024 * 1024;
export const CASE_TOTAL_LIMIT = 200 * 1024 * 1024;
const NATIVE_FILE_LIMIT = 128 * 1024 * 1024;
const NATIVE_TOTAL_LIMIT = 512 * 1024 * 1024;
// Team conversations retain expert transcripts and per-session research state.
// Reserve separate space for the create-request envelope around the workspace.
export const NATIVE_METADATA_LIMIT = 64 * 1024 * 1024;
const CASE_JSON_LIMIT = NATIVE_METADATA_LIMIT + 1024 * 1024;
const uuid = (value) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
const fields =
  "id,title,summary,category,cover,locale,translations,status,revision,sort_order,created_at,updated_at,published_at";
const SUPPORTED_CASE_LOCALES = ["en", "zh-CN"];
function normalizeCaseLocale(value) {
  if (value === undefined || value === null || value === "") return null;
  check(typeof value === "string", 400, "Invalid case locale");
  const normalized = parseLocaleTag(value);
  check(normalized, 400, "Invalid case locale");
  return normalized;
}
function normalizeTranslations(value) {
  if (value === undefined || value === null) return null;
  check(
    value && typeof value === "object" && !Array.isArray(value),
    400,
    "Invalid case translations",
  );
  const out = {};
  for (const [key, entry] of Object.entries(value)) {
    check(
      SUPPORTED_CASE_LOCALES.includes(key),
      400,
      "Unsupported translation locale",
    );
    if (entry === null || entry === undefined) continue;
    check(
      typeof entry === "object" && !Array.isArray(entry),
      400,
      "Invalid translation entry",
    );
    const cleaned = {};
    if (typeof entry.title === "string") {
      const trimmed = entry.title.trim();
      if (trimmed) {
        check(trimmed.length <= 200, 400, "Translation title too long");
        cleaned.title = trimmed;
      }
    }
    if (typeof entry.summary === "string") {
      const trimmed = entry.summary.trim();
      if (trimmed) {
        check(trimmed.length <= 4000, 400, "Translation summary too long");
        cleaned.summary = trimmed;
      }
    }
    if (typeof entry.category === "string") {
      const trimmed = entry.category.trim();
      if (trimmed) {
        check(trimmed.length <= 80, 400, "Translation category too long");
        cleaned.category = trimmed;
      }
    }
    if (Object.keys(cleaned).length > 0) {
      out[key] = cleaned;
    }
  }
  return out;
}
function projectCaseForLocale(row, locale, { admin = false } = {}) {
  if (!row || typeof row !== "object") return row;
  const caseLocale = row.locale || "zh-CN";
  const translations =
    row.translations &&
    typeof row.translations === "object" &&
    !Array.isArray(row.translations)
      ? row.translations
      : {};
  if (admin || !locale || locale === caseLocale) {
    return { ...row, locale: caseLocale, translations };
  }
  const tr = translations[locale];
  if (!tr || typeof tr !== "object") {
    return { ...row, locale: caseLocale, translations };
  }
  return {
    ...row,
    locale: caseLocale,
    translations,
    title:
      typeof tr.title === "string" && tr.title.trim() ? tr.title : row.title,
    summary:
      typeof tr.summary === "string" && tr.summary.trim()
        ? tr.summary
        : row.summary,
    category:
      typeof tr.category === "string" && tr.category.trim()
        ? tr.category
        : row.category,
  };
}
const COVER_PATTERN =
  /^(?:preset:[a-z0-9_-]{1,40}|asset:(?:native|cover)-[0-9a-f]{64}\.(?:png|jpg|jpeg|webp|svg))$/i;
function normalizeCover(value) {
  if (value === undefined || value === null || value === "") return null;
  check(
    typeof value === "string" && COVER_PATTERN.test(value.trim()),
    400,
    t("Invalid cover reference format.", "封面标识格式无效"),
  );
  return value.trim();
}

// PostgreSQL jsonb rejects U+0000 and unpaired UTF-16 surrogates (22P05).
// Tool output from binary files or truncated text can contain either, so
// replace only those code units with U+FFFD; everything else stays verbatim.
const LONE_SURROGATE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const jsonbText = (value) =>
  value.replace(/\u0000/g, "\uFFFD").replace(LONE_SURROGATE, "\uFFFD");
export function jsonbSafe(value) {
  if (typeof value === "string") return jsonbText(value);
  if (Array.isArray(value)) return value.map(jsonbSafe);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        jsonbText(key),
        jsonbSafe(item),
      ]),
    );
  return value;
}
export const jsonbString = (value) => JSON.stringify(jsonbSafe(value));

// Only allowlisted metadata reaches the public copy. Conversation text is kept
// verbatim for administrator review, including any paths it already contains.
function validateParts(parts, depth = 0) {
  check(
    Array.isArray(parts) && depth <= 32,
    400,
    t(
      "Invalid message part format or nesting too deep.",
      "消息片段格式无效或嵌套过深",
    ),
  );
  for (const part of parts) {
    check(part && typeof part === "object" && !Array.isArray(part));
    check(typeof part.id === "string" && part.id.length <= 200);
    check(typeof part.type === "string" && part.type.length <= 100);
    check(part.text == null || typeof part.text === "string");
    check(part.name == null || typeof part.name === "string");
    check(part.tool == null || typeof part.tool === "string");
    if (part.state != null) {
      check(typeof part.state === "object" && !Array.isArray(part.state));
      if (part.state.input != null) object(part.state.input);
      for (const key of ["status", "title", "output", "error"]) {
        check(part.state[key] == null || typeof part.state[key] === "string");
      }
    }
    if (part.prompt != null) {
      const prompt = part.prompt;
      object(prompt);
      if (prompt.toolInput != null) object(prompt.toolInput);
      check(["plan", "permission", "question"].includes(prompt.kind));
      for (const key of ["plan", "question", "header", "tool", "note"])
        if (prompt[key] != null) string(prompt[key]);
      if (prompt.options != null)
        list(prompt.options, (option) => {
          object(option);
          string(option.label);
          if (option.description != null) string(option.description);
        });
      if (prompt.answers != null) strings(prompt.answers);
      if (prompt.annotations != null)
        list(prompt.annotations, (annotation) => {
          object(annotation);
          string(annotation.text);
        });
    }
    if (part.children != null) validateParts(part.children, depth + 1);
  }
  return parts;
}

const object = (value) =>
  check(value && typeof value === "object" && !Array.isArray(value));
const string = (value, max = 2 * 1024 * 1024) => {
  check(typeof value === "string" && Buffer.byteLength(value, "utf8") <= max);
  return value;
};
const timestamp = (value) => {
  check(Number.isSafeInteger(value) && value >= 0 && value <= 8640000000000000);
  return value;
};
const list = (value, map, max = 10000) => {
  check(Array.isArray(value) && value.length <= max);
  return value.map(map);
};
const strings = (value) => list(value, (item) => string(item));
function normalizeRuns(value) {
  return list(value, (run) => {
    object(run);
    check(
      ["done", "failed", "cancelled"].includes(run.status),
      400,
      t(
        "Experiments are still running; cannot capture a completed project snapshot.",
        "实验仍在执行，不能生成完成项目快照",
      ),
    );
    return {
      id: string(run.id, 100),
      experimentId: string(run.experimentId, 100),
      projectId: "snapshot",
      status: run.status,
      createdAt: timestamp(run.createdAt),
      updatedAt: timestamp(run.updatedAt),
      endedAt: run.endedAt == null ? null : timestamp(run.endedAt),
      cancelRequested: false,
      resultMarkdown:
        run.resultMarkdown == null ? null : string(run.resultMarkdown),
      command: run.command == null ? null : string(run.command),
      commitSha: run.commitSha == null ? null : string(run.commitSha, 200),
      exitCode: Number.isSafeInteger(run.exitCode) ? run.exitCode : null,
    };
  });
}
function normalizeStudy(study, sessionIds) {
  if (study == null) return null;
  object(study);
  check(
    [
      "team",
      "design",
      "diagnosis",
      "review",
      "literature",
      "reproduction",
      "analysis",
      "proposal",
    ].includes(study.mode),
  );
  const sessionId = (value) => (sessionIds.has(value) ? value : null);
  const result = {
    id: string(study.id, 100),
    sessionId: sessionId(study.sessionId),
    mode: study.mode,
    objective: string(study.objective),
    status: string(study.status, 100),
    plans: list(study.plans, (plan) => {
      object(plan);
      check(Number.isSafeInteger(plan.version) && plan.version >= 0);
      check(
        plan.workflow == null ||
          ["literature", "reproduction", "analysis", "proposal"].includes(
            plan.workflow,
          ),
      );
      return {
        version: plan.version,
        workflow: plan.workflow ?? null,
        summary: string(plan.summary),
        tasks: list(plan.tasks, (task) => {
          object(task);
          return {
            id: string(task.id, 100),
            role: string(task.role, 100),
            brief: string(task.brief),
            dependsOn: strings(task.dependsOn),
            outputs: strings(task.outputs),
            state: string(task.state, 100),
            sessionId: sessionId(task.sessionId),
            summary: task.summary == null ? null : string(task.summary),
            runIds: strings(task.runIds),
            artifacts: list(task.artifacts, (artifact) => {
              object(artifact);
              check(
                Number.isSafeInteger(artifact.bytes) && artifact.bytes >= 0,
              );
              return {
                path: string(artifact.path),
                sha256: string(artifact.sha256, 100),
                bytes: artifact.bytes,
              };
            }),
            ...(task.runContract?.experimentId
              ? {
                  runContract: {
                    experimentId: string(task.runContract.experimentId, 100),
                  },
                }
              : {}),
          };
        }),
      };
    }),
    decisions: list(study.decisions, (decision) => {
      object(decision);
      check(Number.isSafeInteger(decision.version));
      check(["pending", "approved", "rejected"].includes(decision.status));
      return {
        id: string(decision.id, 100),
        gate: string(decision.gate, 100),
        version: decision.version,
        scope: string(decision.scope),
        scopeHash: string(decision.scopeHash, 200),
        status: decision.status,
        reason: decision.reason == null ? null : string(decision.reason),
      };
    }),
    claims: list(study.claims ?? [], (claim) => {
      object(claim);
      return Object.fromEntries(
        ["id", "text", "support", "source", "location", "runId", "excerpt"]
          .filter((key) => claim[key] != null)
          .map((key) => [key, string(claim[key])]),
      );
    }),
  };
  check(
    result.sessionId,
    400,
    t(
      "Research records must reference a saved case session.",
      "研究记录必须关联已保存的案例会话",
    ),
  );
  check(
    Buffer.byteLength(JSON.stringify(result), "utf8") <= 2 * 1024 * 1024,
    413,
    t(
      "Research state exceeds 2 MB; it cannot be truncated for publishing.",
      "研究状态超过 2 MB，不能截断发布",
    ),
  );
  return result;
}

export function normalizeNativeWorkspace(value) {
  object(value);
  check(value.version === 1);
  string(value.projectId, 100);
  string(value.sessionId, 100);
  object(value.responses);
  object(value.assets);
  const projects = value.responses["/api/projects"]?.projects;
  check(
    Array.isArray(projects) &&
      projects.length === 1 &&
      projects[0].id === value.projectId,
    400,
    t(
      "The project copy must contain exactly the current project.",
      "项目副本必须且只能包含当前项目",
    ),
  );
  const sessions = Object.values(value.responses).find((response) =>
    Array.isArray(response?.sessions),
  )?.sessions;
  check(
    Array.isArray(sessions) &&
      sessions.some((session) => session.id === value.sessionId),
  );
  check(
    sessions.every(
      (session) => session.projectId === value.projectId && !session.busy,
    ),
  );
  if (value.sourceSessionId !== undefined) {
    string(value.sourceSessionId, 100);
    check(
      value.sourceSessionId === value.sessionId,
      400,
      t(
        "The case source conversation must be the current session.",
        "案例来源对话必须为当前会话",
      ),
    );
  }
  const sessionIds = new Set(sessions.map((session) => session.id));
  let fileScope;
  const scopedAssetKeys = new Set();
  if (value.fileScope !== undefined) {
    object(value.fileScope);
    const paths = value.fileScope.artifactPaths;
    const safePath = (path) =>
      typeof path === "string" &&
      path.length <= 4096 &&
      !/[\\\x00-\x1f\x7f]/.test(path) &&
      path.split("/").every((part) => part && part !== "." && part !== "..");
    check(
      value.sourceSessionId &&
        value.fileScope.kind === "conversation-results" &&
        Array.isArray(paths) &&
        paths.length <= 200 &&
        new Set(paths).size === paths.length,
      400,
      t("Invalid case artifact scope.", "案例成果范围无效"),
    );
    const roots = new Set();
    for (const session of sessions) {
      const study =
        value.responses[`/api/research/sessions/${session.id}`]?.study;
      if (
        study &&
        study.projectId === value.projectId &&
        sessionIds.has(study.sessionId) &&
        typeof study.id === "string" &&
        /^[a-z0-9_-]+$/i.test(study.id)
      )
        roots.add(`research/${study.id}`);
    }
    check(
      paths.every(
        (path) =>
          safePath(path) &&
          [...roots].some((root) => path.startsWith(root + "/")),
      ),
      400,
      t(
        "Only artifact subdirectories or files linked to the selected conversations can be published.",
        "只能公开所选对话关联的成果子目录或文件",
      ),
    );
    const listing = value.responses[`/api/projects/${value.projectId}/files`];
    check(
      listing &&
        typeof listing.dir === "string" &&
        listing.dir &&
        Array.isArray(listing.entries) &&
        listing.truncated === false,
      400,
      t("Case artifact manifest is incomplete.", "案例成果清单不完整"),
    );
    const nodes = new Set();
    let count = 0,
      bytes = 0;
    const canonical = (path) => {
      const url = new URL(path, "http://snapshot.invalid");
      url.searchParams.sort();
      return url.pathname + url.search;
    };
    const visit = (entries, parent = "") => {
      check(Array.isArray(entries));
      for (const entry of entries) {
        check(
          entry &&
            safePath(entry.path) &&
            !nodes.has(entry.path) &&
            (!parent || entry.path.startsWith(parent + "/")),
          400,
          t("Invalid or duplicate artifact path.", "成果路径无效或重复"),
        );
        nodes.add(entry.path);
        if (entry.isDir) {
          check(
            paths.some(
              (path) =>
                path === entry.path ||
                path.startsWith(entry.path + "/") ||
                entry.path.startsWith(path + "/"),
            ),
            400,
            t(
              "Artifact directory is outside the selected scope.",
              "成果目录超出所选范围",
            ),
          );
          visit(entry.children ?? [], entry.path);
        } else {
          check(
            paths.some(
              (path) =>
                path === entry.path || entry.path.startsWith(path + "/"),
            ),
            400,
            t(
              "Artifact file is outside the selected scope.",
              "成果文件超出所选范围",
            ),
          );
          check(
            Number.isSafeInteger(entry.size) &&
              entry.size >= 0 &&
              entry.size <= NATIVE_FILE_LIMIT,
          );
          count++;
          bytes += entry.size;
          const raw = canonical(
            `/api/projects/${value.projectId}/files/file?path=${encodeURIComponent(entry.path)}`,
          );
          const name = value.assets[raw];
          check(
            typeof name === "string",
            400,
            t(
              "Selected artifact file has not finished copying.",
              "所选成果文件尚未复制完整",
            ),
          );
          scopedAssetKeys.add(raw);
          const absolute = canonical(
            `/api/files/abs/raw?path=${encodeURIComponent(listing.dir.replace(/\/$/, "") + "/" + entry.path)}`,
          );
          if (value.assets[absolute] !== undefined)
            check(
              value.assets[absolute] === name,
              400,
              t(
                "Artifact file references are inconsistent.",
                "成果文件引用不一致",
              ),
            );
          scopedAssetKeys.add(absolute);
        }
      }
    };
    visit(listing.entries);
    check(
      paths.every((path) => nodes.has(path)) &&
        count <= 2000 &&
        bytes <= NATIVE_TOTAL_LIMIT,
      413,
      t(
        "Selected artifacts exceed limits or manifest is missing.",
        "所选成果超限或清单缺失",
      ),
    );
    fileScope = { kind: "conversation-results", artifactPaths: paths };
  }
  const materialRefs = new Set();
  for (const session of sessions) {
    const messages =
      value.responses[`/api/chat/sessions/${session.id}/messages`]?.messages;
    if (!Array.isArray(messages)) continue;
    for (const message of messages) {
      if (!Array.isArray(message?.parts)) continue;
      for (const part of message.parts)
        if (part?.type === "material" && typeof part.text === "string")
          materialRefs.add(part.text);
    }
  }
  const materials = new Map();
  const runs =
    value.responses[`/api/projects/${value.projectId}/runs`]?.runs ?? [];
  const experiments =
    value.responses[`/api/projects/${value.projectId}/experiments`]
      ?.experiments ?? [];
  const runIds = new Set(runs.map((run) => run.id)),
    experimentIds = new Set(experiments.map((experiment) => experiment.id));
  const allowed =
    /^\/api\/(?:projects(?:\/activity|\/[^/?]+(?:\/(?:ui-state|experiments|runs|files|code-tree|file))?)?|chat\/sessions(?:\/[^/?]+(?:\/(?:messages|worktree))?)?|research\/sessions\/[^/?]+|materials\/[^/?]+(?:\/coverage)?|settings\/(?:ui-state|compute)|files\/abs|harnesses|skills|runs\/[^/?]+\/(?:diff|log)|experiments\/[^/?]+\/diff)(?:\?|$)/;
  for (const [path, response] of Object.entries(value.responses)) {
    check(
      allowed.test(path),
      400,
      t(
        "Project copy contains unsupported resources.",
        "项目副本含不支持的资源",
      ),
    );
    const route = new URL(path, "http://snapshot.invalid").pathname;
    const project = route.match(/^\/api\/projects\/([^/]+)/);
    if (project && project[1] !== "activity")
      check(
        project[1] === value.projectId,
        400,
        t(
          "Project copy mixes in resources from another project.",
          "项目副本混入其他项目资源",
        ),
      );
    const chat = route.match(/^\/api\/(?:chat|research)\/sessions\/([^/]+)/);
    if (chat)
      check(
        sessionIds.has(chat[1]),
        400,
        t(
          "Project copy mixes in resources from another session.",
          "项目副本混入其他会话资源",
        ),
      );
    const run = route.match(/^\/api\/runs\/([^/]+)/);
    if (run) check(runIds.has(run[1]));
    const experiment = route.match(/^\/api\/experiments\/([^/]+)/);
    if (experiment) check(experimentIds.has(experiment[1]));
    check(response && typeof response === "object");
    if (fileScope) {
      check(
        !/^\/api\/projects\/[^/]+\/file$/.test(route) &&
          route !== "/api/files/abs",
        400,
        t(
          "Conversation artifact cases cannot include project workspace files.",
          "对话成果案例不能混入项目工作区文件",
        ),
      );
      if (route.endsWith("/code-tree"))
        check(
          Array.isArray(response.entries) && response.entries.length === 0,
          400,
          t(
            "Project workspace files should stay in the original project.",
            "项目工作区文件应留在原项目",
          ),
        );
      if (route.endsWith("/worktree"))
        check(
          response.exists === false,
          400,
          t(
            "Workspace should stay in the original project.",
            "工作区应留在原项目",
          ),
        );
    }
    const material = route.match(/^\/api\/materials\/([^/]+)$/);
    if (material) {
      const materialId = material[1];
      check(
        path === route &&
          uuid(materialId) &&
          materialRefs.has(materialId) &&
          response.id === materialId &&
          response.projectId === value.projectId,
        400,
        t(
          "Project copy mixes in another project or unreferenced materials.",
          "项目副本混入其他项目或未引用的材料",
        ),
      );
      check(
        Array.isArray(response.files),
        400,
        t("Invalid material file manifest.", "材料文件清单无效"),
      );
      const fileIds = new Set();
      for (const file of response.files) {
        check(
          file &&
            typeof file.id === "string" &&
            /^[a-z0-9_-]{1,100}$/i.test(file.id) &&
            !fileIds.has(file.id),
          400,
          t("Invalid or duplicate material file ID.", "材料文件标识无效或重复"),
        );
        fileIds.add(file.id);
        const assetName =
          value.assets[`/api/materials/${materialId}/${file.id}/download`];
        check(
          typeof file.sha256 === "string" &&
            /^[0-9a-f]{64}$/i.test(file.sha256) &&
            (fileScope
              ? assetName === undefined
              : typeof assetName === "string" &&
                assetName.startsWith(`native-${file.sha256}.`)),
          400,
          t(
            "Material source file copy is missing or hash mismatch.",
            "材料原文件副本缺失或哈希不一致",
          ),
        );
      }
      materials.set(materialId, fileIds);
    }
  }
  // Validate after collecting all manifests; response property order is not
  // an authorization boundary. Only complete, package-scoped snapshots belong here.
  for (const [path, response] of Object.entries(value.responses)) {
    const match = new URL(path, "http://snapshot.invalid").pathname.match(
      /^\/api\/materials\/([^/]+)\/coverage$/,
    );
    if (!match) continue;
    const id = match[1];
    const query = new URL(path, "http://snapshot.invalid").searchParams;
    const source = query.get("source");
    check(
      materials.has(id) && (source === null || materials.get(id).has(source)),
      400,
      t(
        "Read scope does not belong to case materials.",
        "读取范围不属于案例材料",
      ),
    );
    check(
      path ===
        `/api/materials/${id}/coverage${source === null ? "" : `?source=${encodeURIComponent(source)}`}`,
      400,
      t(
        "Read scope query must belong to the complete material package or its sources.",
        "读取范围查询必须属于完整材料包或其中来源",
      ),
    );
    check(
      response.schemaVersion === 1 &&
        response.projectId === value.projectId &&
        response.packageId === id &&
        response.source === source &&
        response.session === null &&
        response.study === null,
      400,
      t("Read scope copy identity mismatch.", "读取范围副本身份不一致"),
    );
    const coverage = response.coverage;
    check(
      coverage &&
        Array.isArray(coverage.groups) &&
        coverage.groups.length <= 512 &&
        Number.isSafeInteger(coverage.consideredEvents) &&
        coverage.consideredEvents >= 0 &&
        coverage.consideredEvents <= 10000,
      400,
      t(
        "Read scope copy exceeds limits or is incomplete.",
        "读取范围副本超限或不完整",
      ),
    );
    for (const group of coverage.groups) {
      const scope = group?.scope;
      const file = value.responses[`/api/materials/${id}`].files.find(
        (file) => file.id === scope?.source,
      );
      check(
        file &&
          scope.packageId === id &&
          (source === null || scope.source === source) &&
          scope.sha256 === file.sha256 &&
          scope.path === file.path &&
          scope.format === file.format &&
          ["text", "pdf", "notebook"].includes(scope.format),
        400,
        t(
          "Read scope mixes in other sources or versions.",
          "读取范围混入其他来源或版本",
        ),
      );
    }
  }
  for (const [path, name] of Object.entries(value.assets)) {
    if (fileScope)
      check(
        scopedAssetKeys.has(path),
        400,
        t(
          "Case mixes in unselected artifacts or original uploads.",
          "案例混入未选择的成果或原始上传件",
        ),
      );
    check(
      /^\/api\/(?:projects\/[^/?]+\/(?:file\/raw|files\/file)|chat\/attachments\/[^/?]+|files\/abs\/raw|research\/studies\/[^/?]+\/package|materials\/[^/?]+\/[^/?]+\/download)(?:\?|$)/.test(
        path,
      ),
    );
    const materialAsset = path.match(
      /^\/api\/materials\/([^/?]+)\/([^/?]+)\/download$/,
    );
    if (path.startsWith("/api/materials/"))
      check(
        materialAsset && materials.get(materialAsset[1])?.has(materialAsset[2]),
        400,
        t(
          "Material download resource does not belong to the copied material manifest.",
          "材料下载资源不属于已复制的材料清单",
        ),
      );
    check(
      typeof name === "string" &&
        /^native-[0-9a-f]{64}\.[a-z0-9]{1,10}$/i.test(name),
    );
  }
  check(
    Buffer.byteLength(JSON.stringify(value), "utf8") <= NATIVE_METADATA_LIMIT,
    413,
    t(
      "Case snapshot exceeds 64 MiB; research records cannot be truncated for publishing.",
      "案例快照超过 64 MiB，不能截断研究记录发布",
    ),
  );
  return {
    version: 1,
    projectId: value.projectId,
    sessionId: value.sessionId,
    ...(value.sourceSessionId !== undefined
      ? { sourceSessionId: value.sourceSessionId }
      : {}),
    ...(fileScope ? { fileScope } : {}),
    responses: value.responses,
    assets: value.assets,
  };
}

export function normalizeCase(value) {
  check(value && typeof value === "object");
  if (value.workspace != null)
    return {
      workspace: normalizeNativeWorkspace(value.workspace),
      sessions: [],
      ...(value.projectName
        ? { projectName: text(value.projectName, 300) }
        : {}),
    };
  check(
    Array.isArray(value.sessions) &&
      value.sessions.length > 0 &&
      value.sessions.length <= 500,
    400,
    t(
      "Research conversations including the project are required, with at most 500 sessions.",
      "需要包含项目的研究对话，最多 500 个会话",
    ),
  );
  const sessionIds = new Set(
    value.sessions.map(
      (session, index) => session?.id ?? `session-${index + 1}`,
    ),
  );
  check(
    sessionIds.size === value.sessions.length,
    400,
    t("Duplicate session IDs.", "会话 ID 重复"),
  );
  const runs = value.runs == null ? undefined : normalizeRuns(value.runs);
  let count = 0;
  const sessions = value.sessions.map((session, index) => {
    check(session && typeof session === "object" && !Array.isArray(session));
    check(Array.isArray(session.messages) && session.messages.length <= 10000);
    check(
      session.messages.every(
        (message) =>
          message && typeof message === "object" && !Array.isArray(message),
      ),
    );
    const identifiers = new Set(session.messages.map((message) => message.id));
    check(
      identifiers.size === session.messages.length,
      400,
      t("Duplicate message IDs.", "对话消息 ID 重复"),
    );
    if (session.id != null)
      check(
        typeof session.id === "string" &&
          /^[a-zA-Z0-9_-]{1,100}$/.test(session.id),
      );
    if (session.harness != null)
      check(
        ["claude-code", "codex", "opencode", "cursor", "antigravity"].includes(
          session.harness,
        ),
      );
    if (session.activeLeafId != null)
      check(identifiers.has(session.activeLeafId));
    return {
      ...(session.id != null ? { id: session.id } : {}),
      ...(session.harness != null ? { harness: session.harness } : {}),
      ...(session.archived != null
        ? { archived: Boolean(session.archived) }
        : {}),
      ...(session.parentSessionId != null
        ? {
            parentSessionId: sessionIds.has(session.parentSessionId)
              ? session.parentSessionId
              : null,
          }
        : {}),
      ...(session.activeLeafId != null
        ? { activeLeafId: session.activeLeafId }
        : {}),
      ...(session.research != null
        ? {
            research: {
              study: normalizeStudy(session.research.study, sessionIds),
              runs:
                session.research.runs == null
                  ? (runs ?? [])
                  : normalizeRuns(session.research.runs),
            },
          }
        : {}),
      title: text(session.title, 300),
      messages: session.messages.map((message) => {
        count++;
        check(
          typeof message.id === "string" &&
            /^[a-zA-Z0-9_-]{1,100}$/.test(message.id),
        );
        check(["user", "assistant"].includes(message.role));
        check(
          Number.isSafeInteger(message.createdAt) &&
            message.createdAt >= 0 &&
            message.createdAt <= 8640000000000000,
        );
        check(
          typeof message.content === "string" &&
            Buffer.byteLength(message.content, "utf8") <= 2 * 1024 * 1024,
          413,
          t(
            "A message exceeds 2 MB and cannot be truncated for publishing.",
            "单条消息超过 2 MB，不能截断发布",
          ),
        );
        check(
          message.parentId == null ||
            (message.parentId !== message.id &&
              identifiers.has(message.parentId)),
        );
        if (message.parts != null) {
          check(
            Buffer.byteLength(JSON.stringify(message.parts), "utf8") <=
              2 * 1024 * 1024,
            413,
            t(
              "A message part exceeds 2 MB and cannot be truncated for publishing.",
              "单条消息片段超过 2 MB，不能截断发布",
            ),
          );
          validateParts(message.parts);
        }
        return {
          ...(message.parts != null ? { parts: message.parts } : {}),
          id: message.id,
          parentId: message.parentId ?? null,
          role: message.role,
          createdAt: message.createdAt,
          ...(message.completedAt != null
            ? { completedAt: timestamp(message.completedAt) }
            : {}),
          content: message.content,
        };
      }),
    };
  });
  check(
    count > 0 && count <= 50000,
    400,
    t(
      "A case requires research records with at most 50,000 messages.",
      "案例需要包含研究记录，最多 50,000 条消息",
    ),
  );
  return {
    sessions,
    ...(value.workspace != null
      ? { workspace: normalizeNativeWorkspace(value.workspace) }
      : {}),
    ...(value.projectName != null
      ? { projectName: text(value.projectName, 300) }
      : {}),
    ...(runs ? { runs } : {}),
    ...(value.experiments != null
      ? {
          experiments: list(value.experiments, (experiment) => {
            object(experiment);
            return {
              id: string(experiment.id, 100),
              projectId: "snapshot",
              slug: string(experiment.slug, 300),
              branchName: string(experiment.branchName, 1000),
              title: experiment.title == null ? null : string(experiment.title),
              description:
                experiment.description == null
                  ? null
                  : string(experiment.description),
              runCommand: string(experiment.runCommand),
              agentStatus: string(experiment.agentStatus, 100),
              createdAt: timestamp(experiment.createdAt),
              updatedAt: timestamp(experiment.updatedAt),
              archived: Boolean(experiment.archived),
              chatSessionId: sessionIds.has(experiment.chatSessionId)
                ? experiment.chatSessionId
                : null,
            };
          }),
        }
      : {}),
  };
}

export async function caseInput(req, maxBytes = CASE_JSON_LIMIT) {
  check(req.headers["content-type"]?.split(";")[0] === "application/json", 415);
  let value;
  try {
    value = JSON.parse((await body(req, maxBytes)).toString("utf8"));
  } catch (error) {
    if (error.status === 413)
      check(
        false,
        413,
        t(
          `Case request exceeds the ${Math.floor(maxBytes / 1024 / 1024)} MiB limit; check the selected conversation scope.`,
          `案例请求超过 ${Math.floor(maxBytes / 1024 / 1024)} MiB 上限，请检查所选对话范围`,
        ),
      );
    if (error.status) throw error;
    check(false, 400, t("Invalid JSON format.", "JSON 格式无效"));
  }
  check(value && typeof value === "object" && !Array.isArray(value));
  return value;
}

export {
  fields,
  list,
  NATIVE_FILE_LIMIT,
  NATIVE_TOTAL_LIMIT,
  normalizeCaseLocale,
  normalizeCover,
  normalizeTranslations,
  object,
  projectCaseForLocale,
  string,
  uuid,
};
