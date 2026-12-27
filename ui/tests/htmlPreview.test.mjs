import assert from "node:assert/strict";
import test from "node:test";
import {
  HTML_PREVIEW_SANDBOX,
  LARGE_HTML_BLOB_THRESHOLD_BYTES,
  shouldUseBlobUrl,
  utf8ByteLength,
} from "../src/components/htmlPreviewMode.ts";

test("HTML preview sandbox never grants allow-same-origin", () => {
  assert.equal(HTML_PREVIEW_SANDBOX.includes("allow-same-origin"), false);
  assert.equal(HTML_PREVIEW_SANDBOX.includes("allow-scripts"), true);
});

test("shouldUseBlobUrl respects UTF-8 byte threshold including multibyte CJK", () => {
  assert.equal(shouldUseBlobUrl("<p>hello</p>"), false);
  const justBelow = "a".repeat(LARGE_HTML_BLOB_THRESHOLD_BYTES - 1);
  const atThreshold = "a".repeat(LARGE_HTML_BLOB_THRESHOLD_BYTES);
  assert.equal(shouldUseBlobUrl(justBelow), false);
  assert.equal(shouldUseBlobUrl(atThreshold), true);

  // Each CJK char is 3 bytes in UTF-8; 90_000 chars = 270_000 bytes >= 256 KiB.
  const cjk = "中".repeat(90_000);
  assert.equal(utf8ByteLength(cjk), 270_000);
  assert.equal(shouldUseBlobUrl(cjk), true);
});
