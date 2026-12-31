import assert from "node:assert/strict";
import test from "node:test";
import {
  buildMermaidInitConfig,
  isMermaidLanguage,
  resolveMermaidTheme,
} from "../src/components/mermaidHelpers.ts";

test("isMermaidLanguage detects language-mermaid token case-insensitively", () => {
  assert.equal(isMermaidLanguage("language-mermaid"), true);
  assert.equal(isMermaidLanguage("hljs language-MERMAID foo"), true);
  assert.equal(isMermaidLanguage("language-typescript"), false);
  assert.equal(isMermaidLanguage("language-mermaidish"), false);
  assert.equal(isMermaidLanguage(undefined), false);
});

test("buildMermaidInitConfig enforces strict securityLevel and disables startOnLoad", () => {
  const light = buildMermaidInitConfig(false);
  assert.equal(light.securityLevel, "strict");
  assert.equal(light.startOnLoad, false);
  assert.equal(light.suppressErrorRendering, true);
  assert.equal(light.theme, "default");

  const dark = buildMermaidInitConfig(true);
  assert.equal(dark.securityLevel, "strict");
  assert.equal(dark.theme, "dark");
  assert.equal(resolveMermaidTheme(true), "dark");
});
