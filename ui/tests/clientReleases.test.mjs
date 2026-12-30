import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { overwriteGetLocale } from "../src/paraglide/runtime.js";
import {
  buildPlatformCards,
  compareSemver,
  detectClientPlatformSync,
  formatFileSize,
  formatPlatformLinkLabel,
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

test("buildPlatformCards renders per-arch macOS, universal, and empty manifests", () => {
  const mkArtifact = (key, os, arch, label, filename) => ({
    os,
    arch,
    label,
    filename,
    url: `/downloads/releases/v0.2.30-mobilesci.1/${filename}`,
    size: 100,
    sha256: "a".repeat(64),
    installerType: os === "macos" ? "dmg" : os === "windows" ? "inno-exe" : "appimage",
    signed: false,
    notarized: false,
    autoUpdateMode: os === "linux" ? "in-place" : "installer-guided",
  });
  const baseManifest = (platforms) => ({
    schemaVersion: 1,
    product: "MobileSci",
    channel: "production",
    version: "0.2.30-mobilesci.1",
    tag: "v0.2.30-mobilesci.1",
    publishedAt: "2026-12-26T00:00:00Z",
    minSupportedVersion: null,
    releaseNotes: null,
    platforms,
  });

  // darwin-arm64 only
  const armOnly = buildPlatformCards(
    baseManifest({
      "darwin-arm64": mkArtifact("darwin-arm64", "macos", ["arm64"], "macOS (Apple Silicon)", "MobileSci-arm64.dmg"),
      "windows-x64": mkArtifact("windows-x64", "windows", ["x64"], "Windows (64 位)", "MobileSci-Setup.exe"),
    }),
    { key: "darwin-arm64", artifact: mkArtifact("darwin-arm64", "macos", ["arm64"], "macOS (Apple Silicon)", "MobileSci-arm64.dmg") },
  );
  assert.deepEqual(
    armOnly.map((c) => c.key),
    ["darwin-arm64", "windows-x64", "linux-x64", "linux-arm64"],
  );
  assert.equal(armOnly[0].label, "macOS (Apple Silicon)");
  assert.equal(armOnly[0].isRecommended, true);
  assert.equal(armOnly[0].artifact?.filename, "MobileSci-arm64.dmg");

  // darwin-arm64 + darwin-x64
  const bothMac = buildPlatformCards(
    baseManifest({
      "darwin-arm64": mkArtifact("darwin-arm64", "macos", ["arm64"], "macOS (Apple Silicon)", "MobileSci-arm64.dmg"),
      "darwin-x64": mkArtifact("darwin-x64", "macos", ["x64"], "macOS (Intel)", "MobileSci-x64.dmg"),
    }),
    null,
  );
  assert.deepEqual(
    bothMac.map((c) => c.key),
    ["darwin-arm64", "darwin-x64", "windows-x64", "linux-x64", "linux-arm64"],
  );
  assert.equal(bothMac[1].label, "macOS (Intel)");

  // darwin-universal
  const universal = buildPlatformCards(
    baseManifest({
      "darwin-universal": mkArtifact("darwin-universal", "macos", ["arm64", "x64"], "macOS 通用版", "MobileSci-universal.dmg"),
    }),
    null,
  );
  assert.deepEqual(
    universal.map((c) => c.key),
    ["darwin-universal", "windows-x64", "linux-x64", "linux-arm64"],
  );

  // null manifest placeholder
  const empty = buildPlatformCards(null, null);
  assert.deepEqual(
    empty.map((c) => c.key),
    ["darwin-universal", "windows-x64", "linux-x64", "linux-arm64"],
  );
  assert.equal(empty[0].artifact, null);
});

test("web download entry points are wired across landing, menu, settings, and workbench", () => {
  const zh = JSON.parse(readFileSync(new URL("../messages/zh-CN.json", import.meta.url), "utf8"));
  const files = [
    ["../src/product/LandingDownload.tsx", "m.download_hero_heading", zh.download_hero_heading, "下载 MobileSci 桌面版"],
    ["../src/product/LandingPage.tsx", "LandingDownloadSection"],
    ["../src/product/LandingPage.tsx", "HeroDownloadDropdown"],
    ["../src/product/LandingPage.tsx", "#download"],
    ["../src/routes/download.tsx", 'hash: "download"'],
    ["../src/components/AccountMenu.tsx", "m.account_download_desktop", zh.account_download_desktop, "下载桌面客户端"],
    ["../src/product/MetabolomicsWorkbench.tsx", "m.meta_wb_dl_desktop", zh.meta_wb_dl_desktop, "下载桌面客户端"],
    ["../src/product/PersonalSettingsPage.tsx", "m.personal_clients_download", zh.personal_clients_download, "下载桌面客户端"],
    ["../src/components/settings/DesktopTab.tsx", "m.desktop_go_download", zh.desktop_go_download, "前往下载桌面客户端"],
  ];
  for (const [relPath, expected, localizedValue, expectedText] of files) {
    const src = readFileSync(new URL(relPath, import.meta.url), "utf8");
    assert.ok(src.includes(expected), `${relPath} missing ${expected}`);
    if (expectedText) assert.equal(localizedValue, expectedText, `${relPath} zh-CN mismatch`);
  }
});

test("formatPlatformLinkLabel distinguishes architectures in history links", () => {
  const mk = (os, arch, label, filename) => ({
    os,
    arch,
    label,
    filename,
    url: `/downloads/releases/v1/${filename}`,
    size: 100,
    sha256: "a".repeat(64),
    installerType: "dmg",
    signed: false,
    notarized: false,
    autoUpdateMode: "installer-guided",
  });
  assert.equal(
    formatPlatformLinkLabel("darwin-arm64", mk("macos", ["arm64"], "macOS", "app-arm64.dmg")),
    "macOS (Apple Silicon)",
  );
  assert.equal(
    formatPlatformLinkLabel("darwin-x64", mk("macos", ["x64"], "macOS", "app-x64.dmg")),
    "macOS (Intel)",
  );
  assert.equal(
    formatPlatformLinkLabel("linux-x64", mk("linux", ["x64"], "Linux", "app-x64.AppImage")),
    "Linux (x86_64)",
  );
  assert.equal(
    formatPlatformLinkLabel("linux-arm64", mk("linux", ["arm64"], "Linux", "app-arm64.AppImage")),
    "Linux (ARM64)",
  );
  assert.equal(
    formatPlatformLinkLabel("custom-freebsd", mk("linux", ["riscv64"], "Linux", "app.bin")),
    "Linux (riscv64)",
  );

  overwriteGetLocale(() => "zh-CN");
  try {
    assert.equal(
      formatPlatformLinkLabel("darwin-arm64", mk("macos", ["arm64"], "macOS", "app-arm64.dmg")),
      "macOS (Apple 芯片)",
    );
    assert.equal(
      formatPlatformLinkLabel("darwin-x64", mk("macos", ["x64"], "macOS", "app-x64.dmg")),
      "macOS (Intel 芯片)",
    );
    assert.equal(
      formatPlatformLinkLabel("darwin-universal", mk("macos", ["arm64", "x64"], "macOS", "app-univ.dmg")),
      "macOS 通用版",
    );
    assert.equal(
      formatPlatformLinkLabel("windows-x64", mk("windows", ["x64"], "Windows", "app-x64.exe")),
      "Windows (64 位)",
    );
  } finally {
    overwriteGetLocale(() => "en");
  }

  const src = readFileSync(new URL("../src/product/LandingDownload.tsx", import.meta.url), "utf8");
  assert.ok(src.includes("releaseQuery.isPending ?"));
  assert.ok(src.includes("!releaseQuery.isError &&"));
  assert.ok(src.includes("formatPlatformLinkLabel(platformKey, artifact)"));
});
