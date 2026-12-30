import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { getReadOnlyApi, projectAssetUrl, projectRequest } from "./readOnlyApi";
import { readPreviewResponse, decodePreviewText } from "./previewText";
import { m } from "./paraglide/messages.js";
import { materialKind, materialUrl, MATERIAL_TEXT_LIMIT, MATERIAL_FILE_LIMIT, type MaterialFile } from "./materialReader";

export async function loadMaterialPreview(id: string, file: MaterialFile, signal: AbortSignal) {
  const kind = materialKind(file);
  if (kind === "unsupported") throw new Error(m.mat_prev_unsupported());
  const text = kind === "text" || kind === "markdown";
  const limit = text ? MATERIAL_TEXT_LIMIT : MATERIAL_FILE_LIMIT;
  if (file.size > limit) throw new Error(text ? m.mat_prev_text_limit() : m.mat_prev_file_limit());
  // Published cases read their immutable originals, never the viewer's private executor.
  const readOnly = getReadOnlyApi();
  let response = readOnly
    ? await fetch(projectAssetUrl(materialUrl(id, file.id, "download")), { signal })
    : await projectRequest(materialUrl(id, file.id, "preview"), { signal });
  // Vite can update before the Rust process restarts. Only a missing route
  // may use the older download API; resource/auth/version failures stay errors.
  if (!readOnly && response.status === 404) {
    const detail = await response.clone().json().catch(() => null);
    if (detail?.error === "route not found") {
      signal.throwIfAborted();
      response = await projectRequest(materialUrl(id, file.id, "download"), { signal });
    }
  }
  if (!response.ok) {
    const detail = await response.json().catch(() => null);
    throw new Error(typeof detail?.error === "string" ? detail.error : m.mat_prev_read_failed({ status: response.status }));
  }
  const { bytes, truncated } = await readPreviewResponse(response, limit);
  signal.throwIfAborted();
  if (truncated || bytes.length !== file.size || bytesToHex(sha256(bytes)) !== file.sha256) throw new Error(m.mat_prev_version_mismatch());
  if (text) {
    const decoded = decodePreviewText(bytes);
    if (decoded.binary) throw new Error(m.mat_prev_binary());
    return { kind, content: decoded.content, bytes: null };
  }
  return { kind, content: null, bytes };
}
