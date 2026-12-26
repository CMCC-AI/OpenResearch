import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import {
  clientReleaseRoutes,
  resolvePlatformDownload,
  validateReleaseManifest,
} from "../src/client-releases.mjs";

function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function makeConfig(clientReleasesDir, overrides = {}) {
  return {
    origin: new URL("http://localhost:5300"),
    appOrigin: "http://localhost:4791",
    clientReleasesDir,
    clientReleaseChannel: "staging",
    ...overrides,
  };
}

async function startTestServer(config) {
  const routes = clientReleaseRoutes({ config });
  const server = http.createServer(async (req, res) => {
    try {
      const path = new URL(req.url, config.origin).pathname;
      const handled = await routes.handlePublic(req, res, path);
      if (!handled) {
        res.writeHead(404);
        res.end("not handled");
      }
    } catch (error) {
      res.writeHead(error.status || 500, {
        "content-type": "application/json",
      });
      res.end(JSON.stringify({ error: error.message }));
    }
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((done) => server.close(done)),
  };
}

test("returns available:false when releases dir is unset or manifest missing", async () => {
  const emptyDir = await mkdtemp(join(tmpdir(), "mobilesci-rel-empty-"));
  const server = await startTestServer(makeConfig(emptyDir));
  try {
    const res = await fetch(
      `${server.baseUrl}/api/platform/client-releases/latest`,
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-cache");
    const body = await res.json();
    assert.equal(body.available, false);
    assert.equal(body.channel, "staging");
    assert.equal(body.manifest, null);
    assert.equal(body.manifestRaw, null);
  } finally {
    await server.close();
    await rm(emptyDir, { recursive: true, force: true });
  }
});

test("serves manifest, signature, history, redirects, streaming Range, and strict CORS", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mobilesci-rel-"));
  const tag = "v0.2.30-mobilesci.1";
  const versionDir = join(dir, tag);
  await mkdir(versionDir, { recursive: true });
  const dmgBytes = Buffer.from("0123456789abcdefghijklmnopqrstuvwxyz");
  const exeBytes = Buffer.from("windows-installer-payload");
  const appImageBytes = Buffer.from("linux-appimage-payload");
  await writeFile(join(versionDir, "MobileSci-universal.dmg"), dmgBytes);
  await writeFile(join(versionDir, "MobileSci-Setup-x64.exe"), exeBytes);
  await writeFile(join(versionDir, "MobileSci-x86_64.AppImage"), appImageBytes);

  const manifest = {
    schemaVersion: 1,
    product: "MobileSci",
    channel: "production",
    version: "0.2.30-mobilesci.1",
    tag,
    publishedAt: "2026-12-26T08:00:00.000Z",
    minSupportedVersion: "0.2.28-mobilesci.1",
    releaseNotes: {
      summary: "桌面客户端首版",
      highlights: ["支持三端下载与更新"],
      changelogUrl: null,
    },
    platforms: {
      "darwin-universal": {
        os: "macos",
        arch: ["arm64", "x64"],
        label: "macOS 通用版",
        filename: "MobileSci-universal.dmg",
        url: `/downloads/releases/${tag}/MobileSci-universal.dmg`,
        size: dmgBytes.length,
        sha256: sha256(dmgBytes),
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
        url: `/downloads/releases/${tag}/MobileSci-Setup-x64.exe`,
        size: exeBytes.length,
        sha256: sha256(exeBytes),
        installerType: "inno-exe",
        signed: false,
        notarized: false,
        autoUpdateMode: "installer-guided",
      },
      "linux-x64": {
        os: "linux",
        arch: ["x86_64"],
        label: "Linux (x86_64)",
        filename: "MobileSci-x86_64.AppImage",
        url: `/downloads/releases/${tag}/MobileSci-x86_64.AppImage`,
        size: appImageBytes.length,
        sha256: sha256(appImageBytes),
        installerType: "appimage",
        signed: false,
        notarized: false,
        autoUpdateMode: "in-place",
      },
    },
  };
  const manifestRaw = JSON.stringify(manifest, null, 2) + "\n";
  await writeFile(join(dir, "manifest.json"), manifestRaw);
  await writeFile(join(dir, "manifest.sig"), "ZmFrZS1zaWc=\n");
  await writeFile(join(dir, "history.json"), JSON.stringify([manifest]));

  const server = await startTestServer(makeConfig(dir));
  try {
    // Allowed CORS origin
    const allowedRes = await fetch(
      `${server.baseUrl}/api/platform/client-releases/latest`,
      { headers: { origin: "http://localhost:4791" } },
    );
    assert.equal(allowedRes.status, 200);
    assert.equal(
      allowedRes.headers.get("access-control-allow-origin"),
      "http://localhost:4791",
    );
    const body = await allowedRes.json();
    assert.equal(body.available, true);
    assert.equal(body.manifestRaw, manifestRaw);
    assert.equal(body.signature, "ZmFrZS1zaWc=");
    assert.equal(body.manifest.version, "0.2.30-mobilesci.1");

    // Disallowed origin must not be echoed
    const deniedRes = await fetch(
      `${server.baseUrl}/api/platform/client-releases/latest`,
      { headers: { origin: "https://evil.example" } },
    );
    assert.equal(deniedRes.headers.get("access-control-allow-origin"), null);

    // History endpoint
    const histRes = await fetch(
      `${server.baseUrl}/api/platform/client-releases/history`,
    );
    assert.equal(histRes.status, 200);
    const hist = await histRes.json();
    assert.equal(hist.items.length, 1);

    // Platform alias redirects
    for (const [alias, expectedFile] of [
      ["macos", "MobileSci-universal.dmg"],
      ["windows", "MobileSci-Setup-x64.exe"],
      ["linux-x86_64", "MobileSci-x86_64.AppImage"],
    ]) {
      const redir = await fetch(`${server.baseUrl}/downloads/latest/${alias}`, {
        redirect: "manual",
      });
      assert.equal(redir.status, 302);
      assert.equal(
        redir.headers.get("location"),
        `/downloads/releases/${tag}/${expectedFile}`,
      );
    }

    // Missing platform returns 404
    const miss = await fetch(`${server.baseUrl}/downloads/latest/linux-arm64`, {
      redirect: "manual",
    });
    assert.equal(miss.status, 404);

    // Full download
    const full = await fetch(
      `${server.baseUrl}/downloads/releases/${tag}/MobileSci-universal.dmg`,
    );
    assert.equal(full.status, 200);
    assert.equal(
      full.headers.get("content-disposition"),
      'attachment; filename="MobileSci-universal.dmg"',
    );
    assert.equal(full.headers.get("accept-ranges"), "bytes");
    assert.equal(
      Buffer.from(await full.arrayBuffer()).toString(),
      dmgBytes.toString(),
    );

    // Range download (206)
    const partial = await fetch(
      `${server.baseUrl}/downloads/releases/${tag}/MobileSci-universal.dmg`,
      { headers: { range: "bytes=0-9" } },
    );
    assert.equal(partial.status, 206);
    assert.equal(
      partial.headers.get("content-range"),
      `bytes 0-9/${dmgBytes.length}`,
    );
    assert.equal(await partial.text(), "0123456789");

    // Invalid range (416)
    const badRange = await fetch(
      `${server.baseUrl}/downloads/releases/${tag}/MobileSci-universal.dmg`,
      { headers: { range: "bytes=999-1000" } },
    );
    assert.equal(badRange.status, 416);

    // Path traversal blocked
    const trav = await fetch(
      `${server.baseUrl}/downloads/releases/${tag}/..%2Fmanifest.json`,
    );
    assert.equal(trav.status, 404);
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("validateReleaseManifest rejects unsafe URLs and resolvePlatformDownload falls back", () => {
  assert.throws(() =>
    validateReleaseManifest({
      schemaVersion: 1,
      product: "MobileSci",
      channel: "production",
      version: "0.2.30",
      tag: "v0.2.30",
      publishedAt: "2026-12-26T00:00:00Z",
      platforms: {
        "windows-x64": {
          os: "windows",
          arch: ["x64"],
          label: "Win",
          filename: "a.exe",
          url: "javascript:alert(1)",
          size: 10,
          sha256: "a".repeat(64),
          installerType: "inno-exe",
          signed: false,
          notarized: false,
          autoUpdateMode: "installer-guided",
        },
      },
    }),
  );
  const resolved = resolvePlatformDownload(
    {
      platforms: {
        "darwin-universal": { filename: "u.dmg" },
      },
    },
    "darwin-arm64",
  );
  assert.equal(resolved.key, "darwin-universal");
});
