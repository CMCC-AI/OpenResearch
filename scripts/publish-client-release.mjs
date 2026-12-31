#!/usr/bin/env node
/**
 * Unified MobileSci desktop client release publisher & Ed25519 signer.
 *
 * Usage examples:
 *   node scripts/publish-client-release.mjs --keygen --out .secrets/release-signing
 *   node scripts/publish-client-release.mjs --env staging --version 0.2.30-mobilesci.1 \
 *     --macos dist/MobileSci.dmg --windows dist/MobileSci-Setup.exe \
 *     --linux-x64 dist/MobileSci-x86_64.AppImage --notes release-notes/v0.2.30-mobilesci.1.md
 *   node scripts/publish-client-release.mjs --env production --rollback v0.2.29-mobilesci.1
 */
import { execFileSync } from "node:child_process";
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { createReadStream, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { copyFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(fileURLToPath(import.meta.url), "../..");
const SAFE_TAG_RE = /^v[0-9A-Za-z._-]+$/;
const SEMVER_RE = /^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z._-]+)?$/;

const ENV_PRESETS = {
  staging: {
    channel: "staging",
    sshTarget: "root@10.7.0.17",
    remoteDir: "/opt/mobilesci/client-releases",
    expectedAccountUrl: "http://101.42.117.250:20281",
    publicOrigin: "http://101.42.117.250:20281",
  },
  production: {
    channel: "production",
    sshTarget: "root@10.7.0.18",
    remoteDir: "/opt/mobilesci/client-releases",
    expectedAccountUrl: "http://49.232.238.110:20281",
    publicOrigin: "http://49.232.238.110:20281",
  },
  local: {
    channel: "development",
    sshTarget: null,
    remoteDir: null,
    expectedAccountUrl: null,
    publicOrigin: null,
  },
};

export function generateEd25519Keypair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const publicKeyDer = publicKey.export({ type: "spki", format: "der" });
  // SPKI header for Ed25519 is always 12 bytes followed by the 32-byte raw key.
  const rawPublicKey = publicKeyDer.subarray(publicKeyDer.length - 32);
  return {
    privateKeyPem,
    publicKeyBase64: rawPublicKey.toString("base64"),
  };
}

export function signManifestRaw(manifestRaw, privateKeyPem) {
  const key = createPrivateKey(privateKeyPem);
  return sign(null, Buffer.from(manifestRaw, "utf8"), key).toString("base64");
}

export function verifyManifestRaw(manifestRaw, signatureBase64, publicKeyBase64) {
  const rawPub = Buffer.from(publicKeyBase64, "base64");
  if (rawPub.length !== 32) {
    throw new Error("Ed25519 public key must be 32 raw bytes (base64)");
  }
  const spkiPrefix = Buffer.from("302a300506032b6570032100", "hex");
  const publicKey = createPublicKey({
    key: Buffer.concat([spkiPrefix, rawPub]),
    format: "der",
    type: "spki",
  });
  return verify(
    null,
    Buffer.from(manifestRaw, "utf8"),
    publicKey,
    Buffer.from(signatureBase64.trim(), "base64"),
  );
}

export async function sha256File(filePath) {
  return await new Promise((done, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => done(hash.digest("hex")));
  });
}

export function parseReleaseNotesMarkdown(markdown) {
  const lines = String(markdown || "")
    .split(/\r?\n/)
    .map((line) => line.trim());
  let summary = "";
  const highlights = [];
  for (const line of lines) {
    if (!line || line.startsWith("#")) continue;
    const bullet = /^[-*]\s+(.+)$/.exec(line);
    if (bullet) {
      highlights.push(bullet[1].trim());
      continue;
    }
    if (!summary) {
      summary = line;
    }
  }
  return {
    summary: summary || "本次发布包含客户端稳定性与体验改进。",
    highlights: highlights.slice(0, 20),
  };
}

export function extractMacOsAccountUrl(dmgPath) {
  if (process.platform !== "darwin") return null;
  const out = execFileSync(
    "/usr/bin/hdiutil",
    ["attach", "-nobrowse", "-readonly", "-noautoopen", dmgPath],
    { encoding: "utf8" },
  );
  const mount = out
    .split(/\r?\n/)
    .map((line) => line.split("\t").at(-1)?.trim() || "")
    .find((field) => field.startsWith("/Volumes/"));
  if (!mount) {
    throw new Error(`无法挂载 DMG 校验 account-url.txt：${dmgPath}`);
  }
  try {
    const candidate = join(mount, "MobileSci.app/Contents/Resources/account-url.txt");
    if (!existsSync(candidate)) return "";
    return readFileSync(candidate, "utf8").trim().replace(/\/+$/, "");
  } finally {
    try {
      execFileSync("/usr/bin/hdiutil", ["detach", mount, "-force"], {
        stdio: "ignore",
      });
    } catch {
      // Best-effort detach.
    }
  }
}

function readDefaultVersion() {
  const cargoToml = readFileSync(join(ROOT, "Cargo.toml"), "utf8");
  const match = /^version\s*=\s*"([^"]+)"/m.exec(cargoToml);
  if (!match) throw new Error("无法从 Cargo.toml 读取版本号");
  return match[1];
}

const ARTIFACT_SPECS = [
  {
    key: "darwin-universal",
    flag: "macos",
    os: "macos",
    arch: ["arm64", "x64"],
    label: "macOS 通用版 (Apple Silicon & Intel)",
    filenameFor: (v) => `MobileSci-${v}-universal.dmg`,
    installerType: "dmg",
    defaultUpdateMode: "installer-guided",
  },
  {
    key: "darwin-arm64",
    flag: "macosArm64",
    os: "macos",
    arch: ["arm64"],
    label: "macOS (Apple Silicon)",
    filenameFor: (v) => `MobileSci-${v}-arm64.dmg`,
    installerType: "dmg",
    defaultUpdateMode: "installer-guided",
  },
  {
    key: "darwin-x64",
    flag: "macosX64",
    os: "macos",
    arch: ["x64"],
    label: "macOS (Intel)",
    filenameFor: (v) => `MobileSci-${v}-x64.dmg`,
    installerType: "dmg",
    defaultUpdateMode: "installer-guided",
  },
  {
    key: "windows-x64",
    flag: "windows",
    os: "windows",
    arch: ["x64"],
    label: "Windows (64 位)",
    filenameFor: (v) => `MobileSci-Setup-${v}-x64.exe`,
    installerType: "inno-exe",
    defaultUpdateMode: "installer-guided",
  },
  {
    key: "linux-x64",
    flag: "linuxX64",
    os: "linux",
    arch: ["x86_64"],
    label: "Linux (x86_64 AppImage)",
    filenameFor: (v) => `MobileSci-${v}-x86_64.AppImage`,
    installerType: "appimage",
    defaultUpdateMode: "in-place",
  },
  {
    key: "linux-arm64",
    flag: "linuxArm64",
    os: "linux",
    arch: ["aarch64"],
    label: "Linux (ARM64 AppImage)",
    filenameFor: (v) => `MobileSci-${v}-aarch64.AppImage`,
    installerType: "appimage",
    defaultUpdateMode: "in-place",
  },
];

export async function buildManifest({
  channel,
  version,
  tag,
  minSupportedVersion = null,
  artifacts = {},
  notesPath = null,
  signedFlags = {},
  publishedAt = new Date().toISOString(),
}) {
  if (!SEMVER_RE.test(version)) {
    throw new Error(`无效版本号：${version}`);
  }
  if (!SAFE_TAG_RE.test(tag)) {
    throw new Error(`无效版本标签：${tag}`);
  }
  if (minSupportedVersion && !SEMVER_RE.test(minSupportedVersion)) {
    throw new Error(`无效最低兼容版本号：${minSupportedVersion}`);
  }

  const platforms = {};
  const stagedFiles = [];
  for (const spec of ARTIFACT_SPECS) {
    const srcPath = artifacts[spec.key];
    if (!srcPath) continue;
    const resolved = resolve(srcPath);
    const info = await stat(resolved);
    if (!info.isFile()) throw new Error(`安装包不是文件：${resolved}`);
    const filename = spec.filenameFor(version);
    const digest = await sha256File(resolved);
    const isSigned = Boolean(signedFlags[spec.key]?.signed);
    const isNotarized = Boolean(signedFlags[spec.key]?.notarized);
    const autoUpdateMode =
      spec.os === "macos" && isSigned && isNotarized
        ? "in-place"
        : spec.defaultUpdateMode;
    platforms[spec.key] = {
      os: spec.os,
      arch: spec.arch,
      label: spec.label,
      filename,
      url: `/downloads/releases/${tag}/${filename}`,
      size: info.size,
      sha256: digest,
      installerType: spec.installerType,
      signed: isSigned,
      notarized: isNotarized,
      autoUpdateMode,
    };
    stagedFiles.push({ source: resolved, filename, sha256: digest, size: info.size });
  }

  if (Object.keys(platforms).length === 0) {
    throw new Error("至少需要提供一个平台安装包（--macos / --windows / --linux-x64 / --linux-arm64）");
  }

  let releaseNotes = null;
  let changelogSource = null;
  if (notesPath) {
    const resolvedNotes = resolve(notesPath);
    const markdown = await readFile(resolvedNotes, "utf8");
    const parsed = parseReleaseNotesMarkdown(markdown);
    releaseNotes = {
      summary: parsed.summary,
      highlights: parsed.highlights,
      changelogUrl: `/downloads/releases/${tag}/CHANGELOG.md`,
    };
    changelogSource = resolvedNotes;
  }

  const manifest = {
    schemaVersion: 1,
    product: "MobileSci",
    channel,
    version,
    tag,
    publishedAt,
    minSupportedVersion: minSupportedVersion || null,
    releaseNotes,
    platforms,
  };
  return { manifest, stagedFiles, changelogSource };
}

async function readJsonOrDefault(filePath, fallback) {
  try {
    return JSON.parse(await readFile(filePath, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return fallback;
    throw error;
  }
}

async function atomicWriteFile(targetPath, content, mode) {
  const tmp = `${targetPath}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tmp, content, mode ? { mode } : undefined);
  await rename(tmp, targetPath);
}

function updateHistoryList(existing, manifest, maxEntries = 10) {
  const rest = Array.isArray(existing)
    ? existing.filter((entry) => entry && entry.tag !== manifest.tag)
    : [];
  return [manifest, ...rest].slice(0, maxEntries);
}

async function pruneOldReleases(rootDir, activeTag, keep) {
  const entries = await readdir(rootDir, { withFileTypes: true });
  const versionDirs = entries
    .filter((entry) => entry.isDirectory() && SAFE_TAG_RE.test(entry.name))
    .map((entry) => {
      const fullPath = join(rootDir, entry.name);
      return {
        name: entry.name,
        fullPath,
        mtimeMs: statSync(fullPath).mtimeMs,
      };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  const retained = new Set([activeTag]);
  for (const dir of versionDirs) {
    if (retained.size >= keep) break;
    retained.add(dir.name);
  }
  const removed = [];
  for (const dir of versionDirs) {
    if (!retained.has(dir.name)) {
      await rm(dir.fullPath, { recursive: true, force: true });
      removed.push(dir.name);
    }
  }
  return removed;
}

export async function publishLocalRelease({
  targetDir,
  manifest,
  stagedFiles,
  changelogSource = null,
  privateKeyPem = null,
  keep = 3,
}) {
  const rootDir = resolve(targetDir);
  const versionDir = join(rootDir, manifest.tag);
  await mkdir(versionDir, { recursive: true });

  for (const file of stagedFiles) {
    const dest = join(versionDir, file.filename);
    const tmp = `${dest}.tmp-${process.pid}`;
    await copyFile(file.source, tmp);
    const actualSha = await sha256File(tmp);
    if (actualSha !== file.sha256) {
      await rm(tmp, { force: true });
      throw new Error(`拷贝校验失败：${file.filename}`);
    }
    await rename(tmp, dest);
  }
  if (changelogSource) {
    await copyFile(changelogSource, join(versionDir, "CHANGELOG.md"));
  }

  const historyPath = join(rootDir, "history.json");
  const existingHistory = await readJsonOrDefault(historyPath, []);
  const nextHistory = updateHistoryList(existingHistory, manifest);
  await atomicWriteFile(historyPath, JSON.stringify(nextHistory, null, 2) + "\n");

  const manifestRaw = JSON.stringify(manifest, null, 2) + "\n";
  if (privateKeyPem) {
    const sig = signManifestRaw(manifestRaw, privateKeyPem);
    await atomicWriteFile(join(rootDir, "manifest.sig"), sig + "\n");
  }
  await atomicWriteFile(join(rootDir, "manifest.json"), manifestRaw);

  const removed = await pruneOldReleases(rootDir, manifest.tag, Math.max(1, keep));
  return { manifest, manifestRaw, removed };
}

export async function rollbackLocalRelease({
  targetDir,
  tag,
  privateKeyPem = null,
}) {
  const rootDir = resolve(targetDir);
  const history = await readJsonOrDefault(join(rootDir, "history.json"), []);
  const target = Array.isArray(history) ? history.find((item) => item?.tag === tag) : null;
  if (!target) {
    throw new Error(`history.json 中未找到可回滚的版本标签：${tag}`);
  }
  for (const [key, artifact] of Object.entries(target.platforms || {})) {
    const filePath = join(rootDir, tag, artifact.filename);
    if (!existsSync(filePath)) {
      throw new Error(`回滚目标文件不存在（${key}）：${filePath}`);
    }
    const actualSha = await sha256File(filePath);
    if (actualSha !== artifact.sha256) {
      throw new Error(`回滚目标文件 SHA-256 不匹配（${key}）：${filePath}`);
    }
  }
  const manifestRaw = JSON.stringify(target, null, 2) + "\n";
  if (privateKeyPem) {
    const sig = signManifestRaw(manifestRaw, privateKeyPem);
    await atomicWriteFile(join(rootDir, "manifest.sig"), sig + "\n");
  }
  await atomicWriteFile(join(rootDir, "manifest.json"), manifestRaw);
  return { manifest: target, manifestRaw };
}

function parseArgs(argv) {
  const opts = {
    keep: 3,
    dryRun: false,
    skipAccountUrlCheck: false,
    keygen: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`参数缺少值：${arg}`);
      return argv[++i];
    };
    switch (arg) {
      case "--keygen": opts.keygen = true; break;
      case "--out": opts.out = next(); break;
      case "--env": opts.env = next(); break;
      case "--version": opts.version = next(); break;
      case "--tag": opts.tag = next(); break;
      case "--min-supported": opts.minSupported = next(); break;
      case "--macos": opts.macos = next(); break;
      case "--macos-arm64": opts.macosArm64 = next(); break;
      case "--macos-x64": opts.macosX64 = next(); break;
      case "--windows": opts.windows = next(); break;
      case "--linux-x64": opts.linuxX64 = next(); break;
      case "--linux-arm64": opts.linuxArm64 = next(); break;
      case "--notes": opts.notes = next(); break;
      case "--sign-key": opts.signKey = next(); break;
      case "--ssh-target": opts.sshTarget = next(); break;
      case "--remote-dir": opts.remoteDir = next(); break;
      case "--local-dir": opts.localDir = next(); break;
      case "--expected-account-url": opts.expectedAccountUrl = next(); break;
      case "--public-origin": opts.publicOrigin = next(); break;
      case "--keep": opts.keep = Number.parseInt(next(), 10); break;
      case "--rollback": opts.rollback = next(); break;
      case "--dry-run": opts.dryRun = true; break;
      case "--skip-account-url-check": opts.skipAccountUrlCheck = true; break;
      default:
        throw new Error(`未知参数：${arg}`);
    }
  }
  return opts;
}

async function smokeCheckPublicOrigin(publicOrigin, manifest) {
  const base = publicOrigin.replace(/\/+$/, "");
  const res = await fetch(`${base}/api/platform/client-releases/latest`);
  if (!res.ok) throw new Error(`上线冒烟失败：GET latest 返回 ${res.status}`);
  const payload = await res.json();
  if (!payload.available || payload.manifest?.tag !== manifest.tag) {
    throw new Error(`上线冒烟失败：期望标签 ${manifest.tag}，实际为 ${payload.manifest?.tag}`);
  }
  for (const [key, artifact] of Object.entries(manifest.platforms)) {
    const fileUrl = new URL(artifact.url, base).href;
    const rangeRes = await fetch(fileUrl, { headers: { range: "bytes=0-63" } });
    if (rangeRes.status !== 206 && rangeRes.status !== 200) {
      throw new Error(`上线冒烟失败：${key} Range 请求返回 ${rangeRes.status} (${fileUrl})`);
    }
  }
  console.log(`✓ 公网冒烟验收通过：${base} (${manifest.tag})`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.keygen) {
    const { privateKeyPem, publicKeyBase64 } = generateEd25519Keypair();
    if (opts.out) {
      const outDir = resolve(opts.out);
      await mkdir(outDir, { recursive: true });
      await atomicWriteFile(join(outDir, "ed25519-private.pem"), privateKeyPem, 0o600);
      await atomicWriteFile(join(outDir, "ed25519-public.b64"), publicKeyBase64 + "\n", 0o644);
      console.log(`✓ 已生成 Ed25519 密钥对到 ${outDir}`);
      console.log(`  私钥（妥善保管，严禁提交）：${join(outDir, "ed25519-private.pem")}`);
      console.log(`  公钥环境变量：ORX_UPDATE_PUBLIC_KEY=${publicKeyBase64}`);
    } else {
      console.log(`ORX_UPDATE_PUBLIC_KEY=${publicKeyBase64}`);
    }
    return;
  }

  const preset = ENV_PRESETS[opts.env];
  if (!preset) {
    throw new Error(`请通过 --env 指定环境：${Object.keys(ENV_PRESETS).join(" | ")}`);
  }
  const signKeyPath = opts.signKey || process.env.MOBILESCI_RELEASE_SIGNING_KEY_FILE || "";
  const privateKeyPem = signKeyPath
    ? await readFile(resolve(signKeyPath), "utf8")
    : process.env.MOBILESCI_RELEASE_SIGNING_KEY || null;

  const sshTarget = opts.sshTarget ?? preset.sshTarget;
  const remoteDir = opts.remoteDir ?? preset.remoteDir;
  const expectedAccountUrl = (opts.expectedAccountUrl ?? preset.expectedAccountUrl)?.replace(/\/+$/, "") || null;
  const publicOrigin = opts.publicOrigin ?? preset.publicOrigin;

  if (opts.rollback) {
    if (opts.localDir || opts.env === "local") {
      const dir = opts.localDir || join(ROOT, "dist/releases");
      const { manifest } = await rollbackLocalRelease({
        targetDir: dir,
        tag: opts.rollback,
        privateKeyPem,
      });
      console.log(`✓ 本地回滚完成：${dir} -> ${manifest.tag}`);
      return;
    }
    const rollbackPy = [
      "import hashlib, json, os, sys",
      "os.chdir(sys.argv[1])",
      "tag = sys.argv[2]",
      "history = json.load(open('history.json', encoding='utf-8'))",
      "target = next((e for e in history if isinstance(e, dict) and e.get('tag') == tag), None)",
      "if target is None:",
      "    raise SystemExit('history.json missing ' + tag)",
      "for k, a in (target.get('platforms') or {}).items():",
      "    p = os.path.join(tag, a['filename'])",
      "    if not os.path.exists(p):",
      "        raise SystemExit('missing ' + p)",
      "    h = hashlib.sha256()",
      "    with open(p, 'rb') as f:",
      "        for chunk in iter(lambda: f.read(1024 * 1024), b''):",
      "            h.update(chunk)",
      "    if h.hexdigest() != a['sha256']:",
      "        raise SystemExit('sha256 mismatch ' + p)",
      "with open('manifest.json.tmp', 'w', encoding='utf-8') as f:",
      "    json.dump(target, f, indent=2)",
      "    f.write('\\n')",
      "os.chmod('manifest.json.tmp', 0o644)",
      "os.replace('manifest.json.tmp', 'manifest.json')",
      "",
    ].join("\n");
    if (opts.dryRun) {
      console.log(`[dry-run] 回滚 ${sshTarget}:${remoteDir} -> ${opts.rollback}`);
      return;
    }
    execFileSync(
      "ssh",
      [sshTarget, `python3 - ${JSON.stringify(remoteDir)} ${JSON.stringify(opts.rollback)}`],
      { input: rollbackPy, stdio: ["pipe", "inherit", "inherit"] },
    );
    if (privateKeyPem) {
      const raw = execFileSync("ssh", [sshTarget, `cat ${JSON.stringify(remoteDir + "/manifest.json")}`], { encoding: "utf8" });
      const sig = signManifestRaw(raw, privateKeyPem) + "\n";
      const tmp = mkdtempSync(join(tmpdir(), "mobilesci-sig-"));
      try {
        const sigPath = join(tmp, "manifest.sig.tmp");
        await writeFile(sigPath, sig);
        execFileSync("scp", [sigPath, `${sshTarget}:${remoteDir}/manifest.sig.tmp`], { stdio: "inherit" });
        execFileSync("ssh", [sshTarget, `chmod 0644 ${JSON.stringify(remoteDir + "/manifest.sig.tmp")} && mv -f ${JSON.stringify(remoteDir + "/manifest.sig.tmp")} ${JSON.stringify(remoteDir + "/manifest.sig")}`], { stdio: "inherit" });
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    }
    console.log(`✓ 远端回滚完成：${sshTarget}:${remoteDir} -> ${opts.rollback}`);
    return;
  }

  const version = opts.version || readDefaultVersion();
  const tag = opts.tag || `v${version}`;
  const artifacts = {};
  for (const spec of ARTIFACT_SPECS) {
    if (opts[spec.flag]) artifacts[spec.key] = opts[spec.flag];
  }

  // Anti-mistake check: verify macOS DMG bundled account-url.txt matches target env.
  if (!opts.skipAccountUrlCheck && expectedAccountUrl) {
    for (const key of ["darwin-universal", "darwin-arm64", "darwin-x64"]) {
      if (!artifacts[key]) continue;
      const bundledUrl = extractMacOsAccountUrl(resolve(artifacts[key]));
      if (bundledUrl !== null && bundledUrl !== expectedAccountUrl) {
        throw new Error(
          `防串环境校验失败：${artifacts[key]} 内置 account-url.txt 为 "${bundledUrl}"，与目标环境 ${opts.env} 期望值 "${expectedAccountUrl}" 不一致！`,
        );
      }
    }
  }

  const { manifest, stagedFiles, changelogSource } = await buildManifest({
    channel: preset.channel,
    version,
    tag,
    minSupportedVersion: opts.minSupported || null,
    artifacts,
    notesPath: opts.notes || null,
  });

  if (opts.dryRun) {
    console.log("[dry-run] 生成的 manifest.json：\n" + JSON.stringify(manifest, null, 2));
    return;
  }

  if (opts.localDir || opts.env === "local") {
    const dir = opts.localDir || join(ROOT, "dist/releases");
    const result = await publishLocalRelease({
      targetDir: dir,
      manifest,
      stagedFiles,
      changelogSource,
      privateKeyPem,
      keep: opts.keep,
    });
    console.log(`✓ 本地发布完成：${dir}/${manifest.tag}（清理旧版本：${result.removed.join(", ") || "无"}）`);
    return;
  }

  // Remote atomic publish via ssh + rsync.
  const remoteVersionDir = `${remoteDir}/${manifest.tag}`;
  execFileSync(
    "ssh",
    [sshTarget, `mkdir -p ${JSON.stringify(remoteVersionDir)} && chmod 0755 ${JSON.stringify(remoteDir)} ${JSON.stringify(remoteVersionDir)}`],
    { stdio: "inherit" },
  );

  const stageTmp = mkdtempSync(join(tmpdir(), "mobilesci-release-"));
  try {
    for (const file of stagedFiles) {
      execFileSync(
        "rsync",
        ["-av", "--partial", file.source, `${sshTarget}:${remoteVersionDir}/${file.filename}`],
        { stdio: "inherit" },
      );
      const remoteSum = execFileSync(
        "ssh",
        [sshTarget, `chmod 0644 ${JSON.stringify(`${remoteVersionDir}/${file.filename}`)} && sha256sum ${JSON.stringify(`${remoteVersionDir}/${file.filename}`)} | awk '{print $1}'`],
        { encoding: "utf8" },
      ).trim();
      if (remoteSum !== file.sha256) {
        throw new Error(`远端 SHA-256 校验失败：${file.filename} (expected ${file.sha256}, got ${remoteSum})`);
      }
    }
    if (changelogSource) {
      execFileSync("scp", [changelogSource, `${sshTarget}:${remoteVersionDir}/CHANGELOG.md`], { stdio: "inherit" });
      execFileSync("ssh", [sshTarget, `chmod 0644 ${JSON.stringify(`${remoteVersionDir}/CHANGELOG.md`)}`], { stdio: "inherit" });
    }

    let existingHistory = [];
    try {
      const rawHistory = execFileSync("ssh", [sshTarget, `cat ${JSON.stringify(`${remoteDir}/history.json`)}`], { encoding: "utf8" });
      existingHistory = JSON.parse(rawHistory);
    } catch {
      existingHistory = [];
    }
    const nextHistory = updateHistoryList(existingHistory, manifest);
    const historyTmp = join(stageTmp, "history.json.tmp");
    await writeFile(historyTmp, JSON.stringify(nextHistory, null, 2) + "\n");
    execFileSync("scp", [historyTmp, `${sshTarget}:${remoteDir}/history.json.tmp`], { stdio: "inherit" });

    const manifestRaw = JSON.stringify(manifest, null, 2) + "\n";
    const manifestTmp = join(stageTmp, "manifest.json.tmp");
    await writeFile(manifestTmp, manifestRaw);
    execFileSync("scp", [manifestTmp, `${sshTarget}:${remoteDir}/manifest.json.tmp`], { stdio: "inherit" });

    let sigMove = "";
    if (privateKeyPem) {
      const sigTmp = join(stageTmp, "manifest.sig.tmp");
      await writeFile(sigTmp, signManifestRaw(manifestRaw, privateKeyPem) + "\n");
      execFileSync("scp", [sigTmp, `${sshTarget}:${remoteDir}/manifest.sig.tmp`], { stdio: "inherit" });
      sigMove = `chmod 0644 ${JSON.stringify(`${remoteDir}/manifest.sig.tmp`)} && mv -f ${JSON.stringify(`${remoteDir}/manifest.sig.tmp`)} ${JSON.stringify(`${remoteDir}/manifest.sig`)}`;
    }

    execFileSync(
      "ssh",
      [
        sshTarget,
        `set -euo pipefail; chmod 0644 ${JSON.stringify(`${remoteDir}/history.json.tmp`)} ${JSON.stringify(`${remoteDir}/manifest.json.tmp`)}; mv -f ${JSON.stringify(`${remoteDir}/history.json.tmp`)} ${JSON.stringify(`${remoteDir}/history.json`)}; ${sigMove ? sigMove + "; " : ""}mv -f ${JSON.stringify(`${remoteDir}/manifest.json.tmp`)} ${JSON.stringify(`${remoteDir}/manifest.json`)}`,
      ],
      { stdio: "inherit" },
    );

    // Prune older release directories beyond --keep.
    const prunePy = [
      "import os, re, shutil, sys",
      "root, active, keep = sys.argv[1], sys.argv[2], int(sys.argv[3])",
      "dirs = []",
      "for name in os.listdir(root):",
      "    full = os.path.join(root, name)",
      "    if os.path.isdir(full) and re.fullmatch(r'v[0-9A-Za-z._-]+', name):",
      "        dirs.append((os.stat(full).st_mtime, name, full))",
      "dirs.sort(key=lambda item: item[0], reverse=True)",
      "retained = {active}",
      "for _, name, _ in dirs:",
      "    if len(retained) >= keep:",
      "        break",
      "    retained.add(name)",
      "for _, name, full in dirs:",
      "    if name not in retained:",
      "        shutil.rmtree(full, ignore_errors=True)",
      "",
    ].join("\n");
    execFileSync(
      "ssh",
      [sshTarget, `python3 - ${JSON.stringify(remoteDir)} ${JSON.stringify(manifest.tag)} ${JSON.stringify(String(Math.max(1, opts.keep)))}`],
      { input: prunePy, stdio: ["pipe", "inherit", "inherit"] },
    );
  } finally {
    rmSync(stageTmp, { recursive: true, force: true });
  }

  console.log(`✓ 远端发布完成：${sshTarget}:${remoteVersionDir}`);
  if (publicOrigin) {
    await smokeCheckPublicOrigin(publicOrigin, manifest);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`发布失败：${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
