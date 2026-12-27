/** Reports at or above this UTF-8 byte size render via a sandboxed Blob URL instead of `srcDoc`. */
export const LARGE_HTML_BLOB_THRESHOLD_BYTES = 256 * 1024;

/**
 * Sandboxed iframe capabilities for HTML previews.
 * NEVER include `allow-same-origin` — repo/agent HTML must stay in an opaque origin.
 */
export const HTML_PREVIEW_SANDBOX = "allow-scripts allow-popups allow-downloads";

const encoder = new TextEncoder();

export function utf8ByteLength(text: string): number {
  return encoder.encode(text).byteLength;
}

export function shouldUseBlobUrl(html: string): boolean {
  return utf8ByteLength(html) >= LARGE_HTML_BLOB_THRESHOLD_BYTES;
}
