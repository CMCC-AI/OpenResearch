export function usagePercent(used: number | null, total: number | null): number | null {
  if (used === null || total === null || !Number.isFinite(used) || !Number.isFinite(total) || total <= 0) {
    return null;
  }
  const pct = (used / total) * 100;
  return Math.round(Math.min(100, Math.max(0, pct)) * 10) / 10;
}

export function usageToneClass(percent: number | null): string {
  if (percent === null) return "bg-muted";
  if (percent >= 90) return "bg-accent-red";
  if (percent >= 75) return "bg-accent-amber";
  return "bg-primary";
}

function formatGiB(bytes: number): string {
  const gib = bytes / (1024 ** 3);
  if (gib >= 10) return `${gib.toFixed(1)} GiB`;
  if (gib >= 1) return `${gib.toFixed(2)} GiB`;
  const mib = bytes / (1024 ** 2);
  return `${mib.toFixed(0)} MiB`;
}

export function formatMemoryRatio(usedBytes: number | null, totalBytes: number | null): string {
  if (totalBytes === null || !Number.isFinite(totalBytes) || totalBytes <= 0) return "—";
  if (usedBytes === null || !Number.isFinite(usedBytes) || usedBytes < 0) return formatGiB(totalBytes);
  return `${formatGiB(usedBytes)} / ${formatGiB(totalBytes)}`;
}

export function formatVramRatio(usedMib: number | null, totalMib: number | null): string {
  if (totalMib === null || !Number.isFinite(totalMib) || totalMib <= 0) return "—";
  const totalBytes = totalMib * 1024 * 1024;
  if (usedMib === null || !Number.isFinite(usedMib) || usedMib < 0) return formatGiB(totalBytes);
  return `${formatGiB(usedMib * 1024 * 1024)} / ${formatGiB(totalBytes)}`;
}
