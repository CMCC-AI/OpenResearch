import type { ComposerAttachment } from "./composerStash";
import type { ChatImageAttachment } from "./api";
import { projectRequest } from "./readOnlyApi";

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
  if (files.length + existing.length > limits.maxFiles) throw new Error(`每次最多上传 ${limits.maxFiles} 个文件。`);
  for (const file of files) {
    if (isZipName(file.name)) {
      if (file.size > limits.maxArchiveBytes) throw new Error(`${file.name} 超过 ${formatMiB(limits.maxArchiveBytes)}。`);
    } else if (file.size > limits.maxFileBytes) {
      throw new Error(`${file.name} 超过 ${formatMiB(limits.maxFileBytes)}。`);
    }
  }
  if ([...files, ...existing].reduce((n, f) => n + f.size, 0) > limits.maxTotalBytes) {
    throw new Error(`材料总大小不能超过 ${formatMiB(limits.maxTotalBytes)}。`);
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
    throw new Error("浏览器无法读取拖入的材料，请使用文件或文件夹选择按钮。");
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
  const kind = isZipName(filename) ? "压缩包" : "单文件";
  return `材料「${filename}」上传失败：服务器拒绝了文件大小（HTTP 413）。${kind}支持上限为 ${formatMiB(limit)}，请联系管理员检查服务器上传限制。`;
}
async function response<T>(result: Response, filename?: string): Promise<T> {
  if (!result.ok) {
    if (result.status === 413 && filename) throw new Error(sizeError(filename));
    throw new Error(`材料上传失败${filename ? `（${filename}）` : ""}：${await result.text()}`);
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
      if (res.status === 413) throw new Error(sizeError(filename));
      if (!TRANSIENT_STATUSES.has(res.status) || attempt === 2) {
        throw new Error(`材料上传失败（${filename}）：${await res.text()}`);
      }
    } catch (error) {
      if (attempt === 2 || (error instanceof Error && error.message.startsWith("材料"))) throw error;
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
            throw new Error(`当前工作空间版本暂不支持超过 ${formatMiB(LEGACY_MAX_MATERIAL_FILE)} 的分片上传，请刷新或稍后重试。`);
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
        if (error instanceof Error && error.message.includes("分片上传会话不存在")) sessions.delete(attachment);
        throw error;
      }
      sessions.delete(attachment);
      uploaded.add(attachment);
    }
    const snapshot = await response<Snapshot>(await projectRequest(`${base}/${current.id}/finalize`, { method: "POST" }));
    const legacy = attachments.filter(a => !a.file).map(a => ({ mediaType: a.mediaType, dataBase64: a.dataUrl.slice(a.dataUrl.indexOf(",") + 1), name: a.name }));
    current.complete = [...legacy, { mediaType: "application/vnd.orx.materials", dataBase64: "", materialId: snapshot.id, name: `研究材料 · ${snapshot.files.length} 个文件` }];
    return current.complete;
  })();
  try { return await current.promise; } finally { current.promise = undefined; }
}
