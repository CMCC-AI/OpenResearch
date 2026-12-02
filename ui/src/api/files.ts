import { inferFilePresentation } from "../filePreview";
import { decodePreviewText, readPreviewResponse } from "../previewText";
import { projectAssetUrl } from "../readOnlyApi";
import { runtimeFetch } from "../runtimeRequest";
import {
  checkoutQuery,
  get,
  json,
  patch,
  post,
  put,
  writeResponse,
  type CheckoutRef,
  type CheckoutRoot,
  type DiffPayload,
  type FileAction,
  type FileActionResult,
  type FilePresentation,
} from "./client";

export interface ProjectFile {
  path: string;
  content: string;
  truncated: boolean;
  binary: boolean;
  notFound: boolean;
  root: CheckoutRoot;
  presentation: FilePresentation;
  /** Exact live-checkout bytes; null for read-only/incomplete sources and
   * absent when connected to an older remote server. */
  version?: string | null;
}

/** One file from the project — a branch's committed copy when `ref` is given,
 * else a chat session's worktree, else the hub clone — capped server-side
 * (~512 KB). */
export const getProjectFile = (projectId: string, path: string, opts: CheckoutRef = {}, signal?: AbortSignal) =>
  get<ProjectFile>(
    `/api/projects/${projectId}/file?${checkoutQuery(opts, new URLSearchParams({ path }))}`,
    signal,
  );

/** Byte-exact checkout file for browser-native media rendering or download. */
export const projectFileUrl = (projectId: string, path: string, opts: CheckoutRef = {}) =>
  projectAssetUrl(`/api/projects/${projectId}/file/raw?${checkoutQuery(opts, new URLSearchParams({ path }))}`);

/** A file read by absolute path, outside the project's checkout and artifacts
 * (e.g. `/Users/me/.ssh/config`). Same capped/decoded body as `ProjectFile`;
 * the wire `root` is always `"abs"`, so it's dropped here rather than widening
 * `CheckoutRoot` — nothing reads it, and it isn't part of any git tree. */
export type AbsoluteFile = Omit<ProjectFile, "root">;

/** One file by absolute path — the escape hatch for a file an agent references
 * that lives outside the checkout and artifacts. Server-side capped (~512 KB);
 * loopback-only, so it reads whatever the user running `orx up` can read. */
export const getAbsoluteFile = (path: string, signal?: AbortSignal) =>
  get<AbsoluteFile>(`/api/files/abs?path=${encodeURIComponent(path)}`, signal);

/** Byte-exact absolute-path file for browser-native media rendering or download. */
export const absoluteFileUrl = (path: string) =>
  projectAssetUrl(`/api/files/abs/raw?path=${encodeURIComponent(path)}`);

/** Overwrite a text file in the project's live checkout (worktree when
 * `sessionId` is given, else the hub clone). Committed branch trees are
 * read-only, so pass no `ref`. */
export const saveProjectFile = (
  projectId: string,
  path: string,
  content: string,
  opts: { sessionId?: string; expectedVersion: string },
) =>
  put<{ ok: boolean; root: CheckoutRoot; bytesWritten: number; version: string }>(
    `/api/projects/${projectId}/file`,
    { path, content, sessionId: opts.sessionId, expectedVersion: opts.expectedVersion },
  );

export const manageProjectFile = (
  projectId: string,
  path: string,
  action: FileAction,
  opts: { sessionId?: string } = {},
) =>
  patch<FileActionResult>(`/api/projects/${projectId}/file`, {
    path,
    ...action,
    sessionId: opts.sessionId,
  });

/** Open a checkout file on the machine running `orx up`, in the OS default app
 * for its type (the user's editor for source files). */
export const openFileInEditor = (
  projectId: string,
  path: string,
  opts: { sessionId?: string } = {},
) =>
  post<{ ok: boolean }>(`/api/projects/${projectId}/file/open`, {
    path,
    sessionId: opts.sessionId,
  });

/** Reveal a checkout file in the OS file manager on the machine running `orx up`. */
export const revealFileInManager = (
  projectId: string,
  path: string,
  opts: { sessionId?: string } = {},
  personal = false,
) =>
  post<{ ok: boolean }>(`/api/projects/${projectId}/file/reveal`, {
    path,
    sessionId: opts.sessionId,
  }, false, personal);

export interface LatexEngine {
  /** The engine that will run, or null when the machine has none. */
  engine: string | null;
  /** Install guidance, present only when `engine` is null. */
  hint: string | null;
  /** A paste-ready install command, where this platform has one. */
  installCommand: string | null;
}

/** Whether the machine running `orx up` can compile LaTeX. */
export const getLatexEngine = (signal?: AbortSignal) => get<LatexEngine>("/api/latex/engine", signal);

export interface LatexCompileResult {
  ok: boolean;
  /** Checkout-relative path of the produced PDF, null when the run failed. */
  pdfPath: string | null;
  /** What ran: `latexmk (xelatex)`, `tectonic`, `pdflatex`. */
  engine: string;
  /** Set when the toolchain could not honour the document's `% !TeX program`. */
  note: string | null;
  /** The engine reported errors. With `ok` true the PDF exists anyway — TeX
   * recovers from most of them — but the log is worth showing. */
  hadErrors: boolean;
  /** Tail of the engine's output — the only useful thing on a failure. */
  log: string;
}

/** Compile a checkout `.tex` file to a PDF beside it, using whichever LaTeX
 * engine is installed on the machine running `orx up`. Rejects with a message
 * naming the install options when none is. */
export const compileLatex = (
  projectId: string,
  path: string,
  opts: { sessionId?: string } = {},
) =>
  post<LatexCompileResult>(`/api/projects/${projectId}/file/latex`, {
    path,
    sessionId: opts.sessionId,
  });

export interface CodeTree {
  root: CheckoutRoot;
  /** Absolute live checkout path; absent for committed branch listings. */
  path?: string;
  /** The listed branch (`ref` mode), else the checked-out branch, else null
   * (detached HEAD). */
  branch: string | null;
  /** Repo-relative file paths (gitignored trees excluded), sorted. */
  entries: string[];
  /** True when the listing hit the server-side cap (20,000 entries). */
  truncated: boolean;
}

/** Flat file listing of the project — a branch's committed tree when `ref` is
 * given, else a chat session's live worktree when `sessionId` is given, else
 * the hub clone's checkout — plus the branch name. `ref` and `sessionId` are
 * mutually exclusive (the server rejects both). */
export const getCodeTree = (projectId: string, opts: CheckoutRef = {}, signal?: AbortSignal) => {
  const qs = checkoutQuery(opts).toString();
  return get<CodeTree>(`/api/projects/${projectId}/code-tree${qs ? `?${qs}` : ""}`, signal);
};

/** How a file in a session's worktree differs from the diff base. Lowercase to
 * match the server's serialization and the single-letter badges the UI draws. */
export type ChangedStatus = "added" | "modified" | "deleted" | "renamed" | "untracked";

export interface ChangedFile {
  path: string;
  status: ChangedStatus;
  /** Pre-rename path — present only for `renamed` entries. */
  oldPath?: string;
}

/** Live view of a chat session's private worktree. `exists: false` when the
 * agent hasn't started yet (the worktree is created lazily on the first turn)
 * or was pruned — the remaining fields are then absent. `files` is the
 * complete change list even when `diff` truncates (they come from separate git
 * passes); `diff` is the working tree against the baseline merge-base, with
 * untracked files rendered as new-file diffs. */
export interface SessionWorktree {
  exists: boolean;
  /** Checked-out branch, or null when detached at the baseline tip. */
  branch?: string | null;
  baselineBranch?: string;
  baseSha?: string;
  files?: ChangedFile[];
  diff?: DiffPayload;
}

export const getSessionWorktree = (sessionId: string, signal?: AbortSignal) =>
  get<SessionWorktree>(`/api/chat/sessions/${sessionId}/worktree`, signal);

/** A GitHub `tree` URL for a branch. Branch names contain `/` (`orx/<slug>`),
 * so encode each path segment — never the whole string, which would escape the
 * slashes. Unpushed branches 404 on GitHub, which is acceptable. */
export const githubBranchUrl = (owner: string, repo: string, branch: string) =>
  `https://github.com/${owner}/${repo}/tree/${branch
    .split("/")
    .map(encodeURIComponent)
    .join("/")}`;

/** One node of the artifacts tree: a file, or a directory with children. */
export interface ArtifactEntry {
  name: string;
  /** Directory-relative `/`-joined path — the id for read/delete endpoints. */
  path: string;
  isDir: boolean;
  /** 0 for directories. */
  size: number;
  modifiedAt: number;
  presentation?: FilePresentation;
  children?: ArtifactEntry[];
}

/** Listing of the project's on-disk artifacts directory. */
export interface ProjectArtifacts {
  dir: string;
  entries: ArtifactEntry[];
  truncated: boolean;
}

export const getArtifacts = (projectId: string, signal?: AbortSignal) =>
  get<ProjectArtifacts>(`/api/projects/${projectId}/files`, signal);

/** Delete a file or folder in the artifacts directory. */
export const deleteArtifact = (projectId: string, path: string) =>
  writeResponse(`/api/projects/${projectId}/files?path=${encodeURIComponent(path)}`, {
    method: "DELETE",
  }).then((r) => json<{ ok: boolean }>(r));

export const manageArtifactFile = (projectId: string, path: string, action: FileAction) =>
  patch<FileActionResult>(`/api/projects/${projectId}/files`, { path, ...action });

/** Raw artifact bytes served by the compatibility `/files` API. */
export const artifactUrl = (projectId: string, path: string) =>
  projectAssetUrl(`/api/projects/${projectId}/files/file?path=${encodeURIComponent(path)}`);

export interface FileTextBody {
  content: string;
  binary: boolean;
  truncated: boolean;
}

export const FILE_PREVIEW_BYTES = 512_000;

/** Text-safe body of a previewable asset, or `null` when the file is missing. */
const readTextBody = (
  url: string,
  signal?: AbortSignal,
): Promise<FileTextBody | null> => {
  return runtimeFetch(url, {
    signal,
    credentials: "include",
    headers: { Range: `bytes=0-${FILE_PREVIEW_BYTES - 1}` },
  }).then((r) => {
    if (r.status === 404) return null;
    if (r.status === 416 && r.headers.get("content-range") === "bytes */0") {
      return { content: "", binary: false, truncated: false };
    }
    // Bare message — the viewer prefixes "Failed to load file:" itself.
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const total = Number(r.headers.get("content-range")?.split("/").pop());
    return readPreviewResponse(r, FILE_PREVIEW_BYTES).then(({ bytes, truncated }) =>
      decodePreviewText(bytes, truncated || (Number.isFinite(total) && total > bytes.byteLength)),
    );
  });
};

/** Text-safe body of an artifact, or `null` when the file is missing. */
export const getArtifactFileText = (
  projectId: string,
  path: string,
  signal?: AbortSignal,
): Promise<FileTextBody | null> => readTextBody(artifactUrl(projectId, path), signal);

/** 已确认交付的归档文件；URL 带归档哈希，切换交付版本时不会命中旧缓存。 */
export const deliveryArtifactUrl = (studyId: string, path: string, archive: string) =>
  projectAssetUrl(`/api/research/studies/${encodeURIComponent(studyId)}/delivery/file?path=${encodeURIComponent(path)}&archive=${encodeURIComponent(archive)}`);

export const getDeliveryArtifactFileText = (
  studyId: string,
  path: string,
  archive: string,
  signal?: AbortSignal,
): Promise<FileTextBody | null> => readTextBody(deliveryArtifactUrl(studyId, path, archive), signal);

const isFilePresentation = (value: string | null): value is FilePresentation =>
  value === "image" || value === "audio" || value === "video" || value === "pdf" ||
  value === "text" || value === "unknown" || value === "download";

export interface ArtifactFileMetadata {
  size: number;
  presentation: FilePresentation;
}

/** Lightweight existence/type probe used before an artifact preview. */
export const getArtifactFileMetadata = (
  projectId: string,
  path: string,
  signal?: AbortSignal,
): Promise<ArtifactFileMetadata | null> =>
  runtimeFetch(artifactUrl(projectId, path), { signal, method: "HEAD", credentials: "include" }).then((r) => {
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const presentation = r.headers.get("x-openresearch-presentation");
    return {
      size: Number(r.headers.get("content-length")) || 0,
      presentation: isFilePresentation(presentation) ? presentation : inferFilePresentation(path, r.headers.get("content-type") ?? ""),
    };
  });
