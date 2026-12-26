import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildManifest,
  generateEd25519Keypair,
  parseReleaseNotesMarkdown,
  publishLocalRelease,
  rollbackLocalRelease,
  signManifestRaw,
  verifyManifestRaw,
} from "./publish-client-release.mjs";

test("Ed25519 keygen, sign, verify, and tamper rejection", () => {
  const { privateKeyPem, publicKeyBase64 } = generateEd25519Keypair();
  const payload = JSON.stringify({ version: "0.2.30-mobilesci.1" }) + "\n";
  const sig = signManifestRaw(payload, privateKeyPem);
  assert.equal(verifyManifestRaw(payload, sig, publicKeyBase64), true);
  assert.equal(verifyManifestRaw(payload + " ", sig, publicKeyBase64), false);
});

test("parseReleaseNotesMarkdown extracts summary and bullet highlights", () => {
  const md = [
    "# v0.2.30-mobilesci.1",
    "",
    "支持网页端统一下载与客户端更新闭环。",
    "- 新增 macOS / Windows / Linux 下载中心",
    "- 支持 Ed25519 清单验签与 SHA-256 校验",
  ].join("\n");
  const parsed = parseReleaseNotesMarkdown(md);
  assert.equal(parsed.summary, "支持网页端统一下载与客户端更新闭环。");
  assert.equal(parsed.highlights.length, 2);
});

test("publishLocalRelease writes manifest, sig, history, prunes old dirs, and rollback restores", async () => {
  const work = await mkdtemp(join(tmpdir(), "mobilesci-pub-"));
  const out = join(work, "releases");
  const { privateKeyPem, publicKeyBase64 } = generateEd25519Keypair();
  try {
    const dmg = join(work, "app.dmg");
    const exe = join(work, "setup.exe");
    const appImage = join(work, "app.AppImage");
    const notes = join(work, "notes.md");
    await writeFile(dmg, "dmg-content-v1");
    await writeFile(exe, "exe-content-v1");
    await writeFile(appImage, "appimage-content-v1");
    await writeFile(notes, "首发版本说明\n- 支持三端安装包\n");

    const v1 = await buildManifest({
      channel: "staging",
      version: "0.2.30-mobilesci.1",
      tag: "v0.2.30-mobilesci.1",
      artifacts: {
        "darwin-universal": dmg,
        "windows-x64": exe,
        "linux-x64": appImage,
      },
      notesPath: notes,
    });
    await publishLocalRelease({
      targetDir: out,
      ...v1,
      privateKeyPem,
      keep: 2,
    });

    const manifestRaw1 = await readFile(join(out, "manifest.json"), "utf8");
    const sig1 = await readFile(join(out, "manifest.sig"), "utf8");
    assert.equal(verifyManifestRaw(manifestRaw1, sig1, publicKeyBase64), true);

    await writeFile(dmg, "dmg-content-v2");
    const v2 = await buildManifest({
      channel: "staging",
      version: "0.2.30-mobilesci.2",
      tag: "v0.2.30-mobilesci.2",
      artifacts: { "darwin-universal": dmg },
      notesPath: notes,
    });
    await publishLocalRelease({
      targetDir: out,
      ...v2,
      privateKeyPem,
      keep: 2,
    });

    await writeFile(dmg, "dmg-content-v3");
    const v3 = await buildManifest({
      channel: "staging",
      version: "0.2.30-mobilesci.3",
      tag: "v0.2.30-mobilesci.3",
      artifacts: { "darwin-universal": dmg },
      notesPath: notes,
    });
    await publishLocalRelease({
      targetDir: out,
      ...v3,
      privateKeyPem,
      keep: 2,
    });

    // Oldest dir v1 should be pruned when keep=2
    assert.equal(existsSync(join(out, "v0.2.30-mobilesci.1")), false);
    assert.equal(existsSync(join(out, "v0.2.30-mobilesci.2")), true);
    assert.equal(existsSync(join(out, "v0.2.30-mobilesci.3")), true);

    // Rollback to v2 succeeds and re-signs cleanly
    const rb = await rollbackLocalRelease({
      targetDir: out,
      tag: "v0.2.30-mobilesci.2",
      privateKeyPem,
    });
    assert.equal(rb.manifest.tag, "v0.2.30-mobilesci.2");
    const rbSig = await readFile(join(out, "manifest.sig"), "utf8");
    assert.equal(verifyManifestRaw(rb.manifestRaw, rbSig, publicKeyBase64), true);

    // Rollback to pruned/missing tag throws
    await assert.rejects(() =>
      rollbackLocalRelease({
        targetDir: out,
        tag: "v0.2.30-mobilesci.1",
        privateKeyPem,
      }),
    );
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});
