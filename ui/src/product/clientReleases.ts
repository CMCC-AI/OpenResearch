export type ClientReleaseChannel = "production" | "staging" | "development";

export interface ClientReleaseNotes {
  summary: string;
  highlights: string[];
  changelogUrl: string | null;
}

export interface ClientPlatformArtifact {
  os: "macos" | "windows" | "linux";
  arch: string[];
  label: string;
  filename: string;
  url: string;
  size: number;
  sha256: string;
  installerType: string;
  signed: boolean;
  notarized: boolean;
  autoUpdateMode: "in-place" | "installer-guided" | "manual";
  runtimeHash?: string;
}

export interface ClientReleaseManifest {
  schemaVersion: 1;
  product: string;
  channel: ClientReleaseChannel;
  version: string;
  tag: string;
  publishedAt: string;
  minSupportedVersion: string | null;
  releaseNotes: ClientReleaseNotes | null;
  platforms: Record<string, ClientPlatformArtifact>;
}

export interface ClientReleaseResponse {
  available: boolean;
  channel: ClientReleaseChannel;
  manifest: ClientReleaseManifest | null;
  manifestRaw: string | null;
  signature: string | null;
  downloadBaseUrl: string;
}

export interface DetectedClientPlatform {
  os: "macos" | "windows" | "linux" | "unknown";
  arch: "arm64" | "x64" | "unknown";
}

export function detectClientPlatformSync(
  nav: { platform?: string; userAgent?: string } = typeof navigator !== "undefined" ? navigator : {},
): DetectedClientPlatform {
  const platform = String(nav.platform || "");
  const ua = String(nav.userAgent || "");
  const combined = `${platform} ${ua}`;
  if (/Mac/i.test(platform) || /Macintosh|Mac OS X/i.test(ua)) {
    const isArm = /arm64|aarch64/i.test(combined);
    return { os: "macos", arch: isArm ? "arm64" : "unknown" };
  }
  if (/Win/i.test(platform) || /Windows/i.test(ua)) {
    return { os: "windows", arch: "x64" };
  }
  if (/Linux/i.test(platform) || /Linux/i.test(ua)) {
    if (/aarch64|arm64/i.test(combined)) return { os: "linux", arch: "arm64" };
    if (/x86_64|amd64|x64/i.test(combined)) return { os: "linux", arch: "x64" };
    return { os: "linux", arch: "x64" };
  }
  return { os: "unknown", arch: "unknown" };
}

export async function detectClientPlatform(): Promise<DetectedClientPlatform> {
  const fallback = detectClientPlatformSync();
  if (typeof navigator === "undefined") return fallback;
  const uaData = (navigator as Navigator & {
    userAgentData?: {
      platform?: string;
      getHighEntropyValues?: (hints: string[]) => Promise<{ architecture?: string; platform?: string }>;
    };
  }).userAgentData;
  if (!uaData?.getHighEntropyValues) return fallback;
  try {
    const info = await uaData.getHighEntropyValues(["architecture", "platform"]);
    const plat = String(info.platform || uaData.platform || "");
    const archRaw = String(info.architecture || "").toLowerCase();
    const arch = archRaw === "arm" || archRaw === "arm64" || archRaw === "aarch64"
      ? "arm64"
      : archRaw === "x86" || archRaw === "x64" || archRaw === "x86_64"
        ? "x64"
        : fallback.arch;
    if (/mac/i.test(plat)) return { os: "macos", arch };
    if (/win/i.test(plat)) return { os: "windows", arch: "x64" };
    if (/linux/i.test(plat)) return { os: "linux", arch: arch === "arm64" ? "arm64" : "x64" };
  } catch {
    // Ignore denied client-hints APIs.
  }
  return fallback;
}

export function pickRecommendedArtifact(
  manifest: ClientReleaseManifest | null | undefined,
  detected: DetectedClientPlatform,
): { key: string; artifact: ClientPlatformArtifact } | null {
  if (!manifest?.platforms) return null;
  let candidates: string[] = [];
  if (detected.os === "macos") {
    candidates =
      detected.arch === "arm64"
        ? ["darwin-arm64", "darwin-universal", "darwin-x64"]
        : detected.arch === "x64"
          ? ["darwin-x64", "darwin-universal", "darwin-arm64"]
          : ["darwin-universal", "darwin-arm64", "darwin-x64"];
  } else if (detected.os === "windows") {
    candidates = ["windows-x64"];
  } else if (detected.os === "linux") {
    candidates =
      detected.arch === "arm64"
        ? ["linux-arm64", "linux-x64"]
        : ["linux-x64", "linux-arm64"];
  } else {
    candidates = ["darwin-universal", "windows-x64", "linux-x64"];
  }
  for (const key of candidates) {
    const artifact = manifest.platforms[key];
    if (artifact) return { key, artifact };
  }
  const first = Object.entries(manifest.platforms)[0];
  return first ? { key: first[0], artifact: first[1] } : null;
}

export function resolveReleaseAssetUrl(baseUrl: string, rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) return trimmed;
  if (trimmed.startsWith("/")) {
    const cleanBase = baseUrl.trim().replace(/\/+$/, "");
    return cleanBase ? `${cleanBase}${trimmed}` : trimmed;
  }
  return trimmed;
}

export function formatFileSize(bytes: number | null | undefined): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function parseSemverParts(raw: string): { core: number[]; pre: string[] } | null {
  const cleaned = raw.trim().replace(/^v/i, "").split("+")[0];
  const dashIdx = cleaned.indexOf("-");
  const coreStr = dashIdx === -1 ? cleaned : cleaned.slice(0, dashIdx);
  const preStr = dashIdx === -1 ? "" : cleaned.slice(dashIdx + 1);
  const core = coreStr.split(".").map((n) => Number.parseInt(n, 10));
  if (core.length !== 3 || core.some((n) => !Number.isFinite(n) || n < 0)) return null;
  return { core, pre: preStr ? preStr.split(".") : [] };
}

export function compareSemver(a: string, b: string): number {
  const pa = parseSemverParts(a);
  const pb = parseSemverParts(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i += 1) {
    if (pa.core[i] !== pb.core[i]) return pa.core[i] < pb.core[i] ? -1 : 1;
  }
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
  if (pa.pre.length === 0) return 1;
  if (pb.pre.length === 0) return -1;
  const len = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < len; i += 1) {
    const la = pa.pre[i];
    const lb = pb.pre[i];
    if (la === undefined) return -1;
    if (lb === undefined) return 1;
    const na = /^\d+$/.test(la);
    const nb = /^\d+$/.test(lb);
    if (na && nb) {
      const diff = Number(la) - Number(lb);
      if (diff !== 0) return diff < 0 ? -1 : 1;
    } else if (na !== nb) {
      return na ? -1 : 1;
    } else if (la !== lb) {
      return la < lb ? -1 : 1;
    }
  }
  return 0;
}

export function isVersionOutdated(current: string | null | undefined, latest: string | null | undefined): boolean {
  if (!current || !latest) return false;
  return compareSemver(current, latest) < 0;
}

function apiBase(accountUrl?: string | null): string {
  const trimmed = String(accountUrl || "").trim().replace(/\/+$/, "");
  if (trimmed) return trimmed;
  return typeof location !== "undefined" ? location.origin : "";
}

import { m } from "../paraglide/messages.js";

export async function fetchLatestClientRelease(
  accountUrl?: string | null,
  signal?: AbortSignal,
): Promise<ClientReleaseResponse> {
  const base = apiBase(accountUrl);
  const res = await fetch(`${base}/api/platform/client-releases/latest`, {
    signal,
    cache: "no-store",
  });
  if (!res.ok) {
    throw new Error(m.client_releases_fetch_failed({ status: String(res.status) }));
  }
  return (await res.json()) as ClientReleaseResponse;
}

export async function fetchClientReleaseHistory(
  accountUrl?: string | null,
  signal?: AbortSignal,
): Promise<ClientReleaseManifest[]> {
  const base = apiBase(accountUrl);
  const res = await fetch(`${base}/api/platform/client-releases/history`, {
    signal,
    cache: "no-store",
  });
  if (!res.ok) return [];
  const data = (await res.json()) as { items?: ClientReleaseManifest[] };
  return Array.isArray(data.items) ? data.items : [];
}

export interface ClientPlatformCard {
  key: string;
  os: "macos" | "windows" | "linux";
  label: string;
  subtitle: string;
  artifact: ClientPlatformArtifact | null;
  isRecommended: boolean;
}

export function getAllPlatformSlots(): {
  key: string;
  os: "macos" | "windows" | "linux";
  label: string;
  subtitle: string;
}[] {
  return [
    { key: "darwin-universal", os: "macos", label: m.client_releases_macos_universal(), subtitle: "Apple Silicon (M1–M4) & Intel" },
    { key: "windows-x64", os: "windows", label: m.client_releases_win_x64(), subtitle: m.client_releases_win_x64_sub() },
    { key: "linux-x64", os: "linux", label: m.client_releases_linux_x64(), subtitle: "AppImage · glibc 2.35+" },
    { key: "linux-arm64", os: "linux", label: m.client_releases_linux_arm64(), subtitle: "AppImage · aarch64" },
  ];
}

export function buildPlatformCards(
  manifest: ClientReleaseManifest | null | undefined,
  recommended: { key: string; artifact: ClientPlatformArtifact } | null,
): ClientPlatformCard[] {
  const platforms = manifest?.platforms;
  const slots = getAllPlatformSlots();
  const cards: ClientPlatformCard[] = [];

  if (platforms?.["darwin-universal"]) {
    cards.push({
      key: "darwin-universal",
      os: "macos",
      label: m.client_releases_macos_universal(),
      subtitle: "Apple Silicon (M1–M4) & Intel",
      artifact: platforms["darwin-universal"],
      isRecommended: recommended?.key === "darwin-universal",
    });
  } else if (platforms?.["darwin-arm64"] || platforms?.["darwin-x64"]) {
    if (platforms["darwin-arm64"]) {
      cards.push({
        key: "darwin-arm64",
        os: "macos",
        label: m.client_releases_macos_arm64(),
        subtitle: "Apple Silicon (M1–M4) · arm64",
        artifact: platforms["darwin-arm64"],
        isRecommended: recommended?.key === "darwin-arm64",
      });
    }
    if (platforms["darwin-x64"]) {
      cards.push({
        key: "darwin-x64",
        os: "macos",
        label: m.client_releases_macos_x64(),
        subtitle: "Intel Mac · x86_64",
        artifact: platforms["darwin-x64"],
        isRecommended: recommended?.key === "darwin-x64",
      });
    }
  } else {
    cards.push({
      key: "darwin-universal",
      os: "macos",
      label: m.client_releases_macos_universal(),
      subtitle: "Apple Silicon (M1–M4) & Intel",
      artifact: null,
      isRecommended: false,
    });
  }

  for (const slot of slots.slice(1)) {
    cards.push({
      ...slot,
      artifact: platforms?.[slot.key] ?? null,
      isRecommended: recommended?.key === slot.key,
    });
  }

  return cards;
}

export function formatPlatformLinkLabel(
  key: string,
  artifact: ClientPlatformArtifact,
): string {
  switch (key) {
    case "darwin-arm64":
      return m.client_releases_macos_arm64();
    case "darwin-x64":
      return m.client_releases_macos_x64();
    case "darwin-universal":
      return m.client_releases_macos_universal();
    case "windows-x64":
      return m.client_releases_win_x64();
    case "linux-x64":
      return m.client_releases_linux_x64();
    case "linux-arm64":
      return m.client_releases_linux_arm64();
    default: {
      const osName =
        artifact.os === "macos"
          ? "macOS"
          : artifact.os === "windows"
            ? "Windows"
            : "Linux";
      if (artifact.arch?.length) {
        return `${osName} (${artifact.arch.join(" / ")})`;
      }
      return artifact.label || osName;
    }
  }
}
