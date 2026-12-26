import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  compareSemver,
  detectClientPlatformSync,
  formatFileSize,
  isVersionOutdated,
  pickRecommendedArtifact,
  resolveReleaseAssetUrl,
} from "../src/product/clientReleases.ts";

test("detectClientPlatformSync identifies macOS, Windows, and Linux", () => {
  assert.equal(detectClientPlatformSync({ platform: "MacIntel", userAgent: "" }).os, "macos");
  assert.equal(detectClientPlatformSync({ platform: "Win32", userAgent: "" }).os, "windows");
  const lx = detectClientPlatformSync({ platform: "Linux aarch64", userAgent: "" });
  assert.equal(lx.os, "linux");
  assert.equal(lx.arch, "arm64");
  assert.equal(detectClientPlatformSync({ platform: "FreeBSD", userAgent: "" }).os, "unknown");
});

test("pickRecommendedArtifact chooses best match and falls back cleanly", () => {
  const manifest = {
    schemaVersion: 1,
    product: "MobileSci",
    channel: "production",
    version: "0.2.30-mobilesci.1",
    tag: "v0.2.30-mobilesci.1",
    publishedAt: "2026-12-26T00:00:00Z",
    minSupportedVersion: null,
    releaseNotes: null,
    platforms: {
      "darwin-universal": {
        os: "macos",
        arch: ["arm64", "x64"],
        label: "macOS 通用版",
        filename: "MobileSci-universal.dmg",
        url: "/downloads/releases/v0.2.30-mobilesci.1/MobileSci-universal.dmg",
        size: 100,
        sha256: "a".repeat(64),
        installerType: "dmg",
        signed: false,
        notarized: false,
        autoUpdateMode: "installer-guided",
      },
      "windows-x64": {
        os: "windows",
        arch: ["x64"],
        label: "Windows (64 位)",
        filename: "MobileSci-Setup-x64.exe",
        url: "/downloads/releases/v0.2.30-mobilesci.1/MobileSci-Setup-x64.exe",
        size: 200,
        sha256: "b".repeat(64),
        installerType: "inno-exe",
        signed: false,
        notarized: false,
        autoUpdateMode: "installer-guided",
      },
    },
  };
  assert.equal(pickRecommendedArtifact(manifest, { os: "macos", arch: "arm64" })?.key, "darwin-universal");
  assert.equal(pickRecommendedArtifact(manifest, { os: "windows", arch: "x64" })?.key, "windows-x64");
  assert.equal(pickRecommendedArtifact(manifest, { os: "linux", arch: "x64" })?.key, "darwin-universal");
});

test("compareSemver, isVersionOutdated, resolveReleaseAssetUrl, and formatFileSize", () => {
  assert.equal(compareSemver("0.2.9", "0.2.10"), -1);
  assert.equal(compareSemver("0.2.30-mobilesci.1", "0.2.30-mobilesci.2"), -1);
  assert.equal(isVersionOutdated("0.2.28-mobilesci.1", "0.2.30-mobilesci.1"), true);
  assert.equal(isVersionOutdated("0.2.30-mobilesci.1", "0.2.30-mobilesci.1"), false);
  assert.equal(
    resolveReleaseAssetUrl("http://49.232.238.110:20281/", "/downloads/releases/v1/a.dmg"),
    "http://49.232.238.110:20281/downloads/releases/v1/a.dmg",
  );
  assert.equal(formatFileSize(1024 * 1024 * 2.5), "2.5 MB");
});

test("web download entry points are wired across landing, menu, settings, and workbench", () => {
  const files = [
    ["../src/product/DownloadPage.tsx", "下载 MobileSci 桌面版"],
    ["../src/product/LandingPage.tsx", "/download"],
    ["../src/components/AccountMenu.tsx", "下载桌面客户端"],
    ["../src/product/MetabolomicsWorkbench.tsx", "下载桌面客户端"],
    ["../src/product/PersonalSettingsPage.tsx", "下载桌面客户端"],
    ["../src/components/settings/DesktopTab.tsx", "前往下载桌面客户端"],
  ];
  for (const [relPath, expected] of files) {
    const src = readFileSync(new URL(relPath, import.meta.url), "utf8");
    assert.ok(src.includes(expected), `${relPath} missing ${expected}`);
  }
});
