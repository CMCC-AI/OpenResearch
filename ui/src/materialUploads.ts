import type { ComposerAttachment } from "./composerStash";
import type { ChatImageAttachment } from "./api";
import { projectRequest } from "./readOnlyApi";
import { m } from "./paraglide/messages.js";

export const MAX_MATERIAL_FILE = 100 * 1024 * 1024;
export const MAX_MATERIAL_ARCHIVE = 512 * 1024 * 1024;
export const MAX_MATERIAL_TOTAL = 512 * 1024 * 1024;
export const MAX_MATERIAL_FILES = 2000;
export const MATERIAL_CHUNK_SIZE = 4 * 1024 * 1024;
const LEGACY_MAX_MATERIAL_FILE = 32 * 1024 * 1024;

export interface MaterialLimits {
  maxFileBytes: number;
  maxArchiveBytes: number;
  maxTotalBytes: number;
  maxFiles: number;
  chunkBytes: number;
  maxChunkBytes: number;
  maxPreviewTextBytes: number;
  maxPreviewFileBytes: number;
}

const DEFAULT_LIMITS: MaterialLimits = {
  maxFileBytes: MAX_MATERIAL_FILE,
  maxArchiveBytes: MAX_MATERIAL_ARCHIVE,
  maxTotalBytes: MAX_MATERIAL_TOTAL,
  maxFiles: MAX_MATERIAL_FILES,
  chunkBytes: MATERIAL_CHUNK_SIZE,
  maxChunkBytes: 8 * 1024 * 1024,
  maxPreviewTextBytes: 1024 * 1024,
  maxPreviewFileBytes: MAX_MATERIAL_FILE,
};

let activeLimits: MaterialLimits = { ...DEFAULT_LIMITS };
let limitsPromise: Promise<MaterialLimits> | null = null;

export function getMaterialLimits(): MaterialLimits {
  return activeLimits;
}

export async function loadMaterialLimits(): Promise<MaterialLimits> {
  if (limitsPromise) return limitsPromise;
  limitsPromise = (async () => {
    try {
      const res = await projectRequest("/api/materials/limits");
      if (!res.ok) return activeLimits;
      const data = await res.json() as Partial<MaterialLimits>;
      if (
        typeof data.maxFileBytes === "number" && data.maxFileBytes > 0 &&
        typeof data.maxArchiveBytes === "number" && data.maxArchiveBytes > 0 &&
        typeof data.maxTotalBytes === "number" && data.maxTotalBytes > 0 &&
        typeof data.maxFiles === "number" && data.maxFiles > 0 &&
        typeof data.chunkBytes === "number" && data.chunkBytes > 0
      ) {
        activeLimits = { ...DEFAULT_LIMITS, ...data };
      }
    } catch {
      // Keep default client limits when running offline or against an older server.
    }
    return activeLimits;
  })();
  return limitsPromise;
}

function isZipName(name: string): boolean {
  return name.trim().toLowerCase().endsWith(".zip");
}

function formatMiB(bytes: number): string {
  const mib = 1024 * 1024;
  return bytes % mib === 0 ? `${bytes / mib} MiB` : `${(bytes / mib).toFixed(1)} MiB`;
}

export function validateMaterialFiles(files: { name: string; size: number }[], existing: { size: number }[] = []) {
  const limits = activeLimits;
  if (files.length + existing.length > limits.maxFiles) throw new Error(m.mat_up_max_files({ count: limits.maxFiles }));
  for (const file of files) {
    if (isZipName(file.name)) {
      if (file.size > limits.maxArchiveBytes) throw new Error(m.mat_up_exceeds({ name: file.name, limit: formatMiB(limits.maxArchiveBytes) }));
    } else if (file.size > limits.maxFileBytes) {
      throw new Error(m.mat_up_exceeds({ name: file.name, limit: formatMiB(limits.maxFileBytes) }));
    }
  }
  if ([...files, ...existing].reduce((n, f) => n + f.size, 0) > limits.maxTotalBytes) {
    throw new Error(m.mat_up_total_limit({ limit: formatMiB(limits.maxTotalBytes) }));
  }
}
const ignoredMaterialPath = (path: string) => path.split("/").some(part =>
  [".git", "node_modules", "__pycache__", ".DS_Store", "__MACOSX", "Thumbs.db"].includes(part));

export function pendingMaterials(files: File[], paths?: string[]): ComposerAttachment[] {
  const entries = files.map((file, i) => ({
    file, dataUrl: "", mediaType: file.type || "application/octet-stream",
    name: paths?.[i] || file.webkitRelativePath || file.name, size: file.size,
  })).filter(entry => !ignoredMaterialPath(entry.name));
  validateMaterialFiles(entries);
  return entries;
}

/** Read every batch of directory entries; Chromium may return only 100 per batch. */
export async function droppedMaterials(transfer: DataTransfer): Promise<ComposerAttachment[]> {
  const items = Array.from(transfer.items).filter(i => i.kind === "file");
  if (!items.length) return pendingMaterials(Array.from(transfer.files));
  // Capture browser-owned items before awaiting; the drop data store expires after the event.
  const captured = items.map(item => ({ entry: item.webkitGetAsEntry?.(), file: item.getAsFile?.() }));
  if (captured.some(item => !item.entry && !item.file)) {
    throw new Error(m.mat_up_drop_unsupported());
  }
  const result: ComposerAttachment[] = [];
  const visit = async (entry: FileSystemEntry, prefix: string): Promise<void> => {
    const path = prefix + entry.name;
    if (ignoredMaterialPath(path)) return;
    if (entry.isFile) {
      const file = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject));
      validateMaterialFiles([file], result);
      result.push(...pendingMaterials([file], [path]));
    } else if (entry.isDirectory) {
      const reader = (entry as FileSystemDirectoryEntry).createReader();
      for (;;) {
        const children = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
        if (!children.length) break;
        for (const child of children) await visit(child, `${path}/`);
      }
    }
  };
  for (const { entry, file } of captured) {
    if (entry) await visit(entry, "");
    else if (file) {
      const pending = pendingMaterials([file]);
      validateMaterialFiles(pending.map(a => ({ name: a.name || file.name, size: a.size })), result);
      result.push(...pending);
    }
  }
  return result;
}

type Snapshot = { id: string; projectId: string; ready: boolean; files: { id: string; path: string; status: string; note?: string }[] };
type UploadSession = { uploadId: string; path: string; size: number; chunkSize: number; totalChunks: number; received: number[] };
type ChunkState = { uploadId: string; chunkSize: number; totalChunks: number; received: Set<number> };
type UploadProjectState = {
  id?: string;
  uploaded?: Set<ComposerAttachment>;
  sessions?: Map<ComposerAttachment, ChunkState>;
  promise?: Promise<ChatImageAttachment[]>;
  complete?: ChatImageAttachment[];
};
// Same draft retry reuses its upload; no repeated copies after a message/network failure.
const uploads = new WeakMap<ComposerAttachment[], Map<string, UploadProjectState>>();
function sizeError(filename: string): string {
  const limit = isZipName(filename) ? activeLimits.maxArchiveBytes : activeLimits.maxFileBytes;
  const kind = isZipName(filename) ? m.mat_up_kind_archive() : m.mat_up_kind_file();
  return m.mat_up_413({ name: filename, kind, limit: formatMiB(limit) });
}
export class MaterialUploadError extends Error {
  readonly code?: string;
  readonly retryable: boolean;
  constructor(
    message: string,
    code?: string,
    retryable = false,
  ) {
    super(message);
    this.name = "MaterialUploadError";
    this.code = code;
    this.retryable = retryable;
  }
}

async function parseUploadErrorBody(result: Response): Promise<{ message: string; code?: string }> {
  const raw = await result.text().catch(() => "");
  try {
    const parsed = JSON.parse(raw) as { error?: unknown; code?: unknown };
    return {
      message: typeof parsed.error === "string" && parsed.error ? parsed.error : raw,
      code: typeof parsed.code === "string" ? parsed.code : undefined,
    };
  } catch {
    return { message: raw };
  }
}

function isMissingUploadSessionError(error: unknown): boolean {
  if (error instanceof MaterialUploadError && error.code === "UPLOAD_SESSION_NOT_FOUND") {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return message.includes("\u5206\u7247\u4e0a\u4f20\u4f1a\u8bdd\u4e0d\u5b58\u5728") || /upload session (not found|expired)/i.test(message); // i18n-legacy-cjk
}

async function response<T>(result: Response, filename?: string): Promise<T> {
  if (!result.ok) {
    if (result.status === 413 && filename) {
      throw new MaterialUploadError(sizeError(filename), "MATERIAL_TOO_LARGE", false);
    }
    const { message, code } = await parseUploadErrorBody(result);
    throw new MaterialUploadError(
      m.mat_up_failed({ name: filename ? ` (${filename})` : "", message }),
      code,
      TRANSIENT_STATUSES.has(result.status),
    );
  }
  return result.json() as Promise<T>;
}
const TRANSIENT_STATUSES = new Set([429, 502, 503, 504]);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function uploadChunkWithRetry(url: string, chunk: Blob, filename: string): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await projectRequest(url, {
        method: "PUT",
        headers: { "Content-Type": "application/octet-stream" },
        body: chunk,
      });
      if (res.ok) return;
      if (res.status === 413) throw new MaterialUploadError(sizeError(filename), "MATERIAL_TOO_LARGE", false);
      if (!TRANSIENT_STATUSES.has(res.status) || attempt === 2) {
        const { message, code } = await parseUploadErrorBody(res);
        throw new MaterialUploadError(
          m.mat_up_failed({ name: ` (${filename})`, message }),
          code,
          TRANSIENT_STATUSES.has(res.status),
        );
      }
    } catch (error) {
      if (attempt === 2 || (error instanceof MaterialUploadError && !error.retryable)) throw error;
    }
    await sleep(250 * (attempt + 1));
  }
}
export async function prepareMaterialAttachments(projectId: string, attachments: ComposerAttachment[]): Promise<ChatImageAttachment[]> {
  if (!attachments.some(a => a.file)) return attachments.map(a => ({ mediaType: a.mediaType, dataBase64: a.dataUrl.slice(a.dataUrl.indexOf(",") + 1), name: a.name }));
  let projects = uploads.get(attachments);
  if (!projects) { projects = new Map(); uploads.set(attachments, projects); }
  let state = projects.get(projectId);
  if (!state) { state = {}; projects.set(projectId, state); }
  if (state.complete) return state.complete;
  if (state.promise) return state.promise;
  const current = state;
  const uploaded = current.uploaded ?? (current.uploaded = new Set());
  const sessions = current.sessions ?? (current.sessions = new Map());
  current.promise = (async () => {
    const base = `/api/projects/${encodeURIComponent(projectId)}/materials`;
    if (!current.id) current.id = (await response<Snapshot>(await projectRequest(base, { method: "POST" }))).id;
    const previous = await response<Snapshot>(await projectRequest(`${base}/${current.id}`));
    if (!previous.ready) for (const attachment of attachments.filter(a => a.file && !uploaded.has(a))) {
      const file = attachment.file!;
      const filename = attachment.name || file.name;
      const uploadsUrl = `${base}/${current.id}/uploads`;
      let session = sessions.get(attachment);
      if (!session) {
        const initRes = await projectRequest(uploadsUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ path: filename, size: file.size, chunkSize: activeLimits.chunkBytes }),
        });
        if (initRes.status === 404) {
          if (file.size > LEGACY_MAX_MATERIAL_FILE) {
            throw new Error(m.mat_up_legacy_chunk({ limit: formatMiB(LEGACY_MAX_MATERIAL_FILE) }));
          }
          await response<Snapshot>(await projectRequest(`${base}/${current.id}/files?path=${encodeURIComponent(filename)}`, { method: "PUT", headers: { "Content-Type": "application/octet-stream" }, body: file }), filename);
          uploaded.add(attachment);
          continue;
        }
        const created = await response<UploadSession>(initRes, filename);
        session = { uploadId: created.uploadId, chunkSize: created.chunkSize, totalChunks: created.totalChunks, received: new Set(created.received) };
        sessions.set(attachment, session);
      }
      try {
        for (let index = 0; index < session.totalChunks; index++) {
          if (session.received.has(index)) continue;
          const start = index * session.chunkSize;
          const end = Math.min(file.size, start + session.chunkSize);
          await uploadChunkWithRetry(`${uploadsUrl}/${encodeURIComponent(session.uploadId)}/chunks/${index}`, file.slice(start, end), filename);
          session.received.add(index);
        }
        await response<Snapshot>(await projectRequest(`${uploadsUrl}/${encodeURIComponent(session.uploadId)}/complete`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        }), filename);
      } catch (error) {
        if (isMissingUploadSessionError(error)) sessions.delete(attachment);
        throw error;
      }
      sessions.delete(attachment);
      uploaded.add(attachment);
    }
    const snapshot = await response<Snapshot>(await projectRequest(`${base}/${current.id}/finalize`, { method: "POST" }));
    const legacy = attachments.filter(a => !a.file).map(a => ({ mediaType: a.mediaType, dataBase64: a.dataUrl.slice(a.dataUrl.indexOf(",") + 1), name: a.name }));
    current.complete = [...legacy, { mediaType: "application/vnd.orx.materials", dataBase64: "", materialId: snapshot.id, name: m.mat_up_package_name({ count: snapshot.files.length }) }];
    return current.complete;
  })();
  try { return await current.promise; } finally { current.promise = undefined; }
}
