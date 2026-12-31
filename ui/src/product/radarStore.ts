import { m } from "../paraglide/messages.js";
import type { RadarFeedResponse } from "../api";

const RADAR_STORAGE_PREFIX = "orx:discover-radar:v1:";

function normalizeRadarOwnerKey(ownerKey?: string | null): string {
  const trimmed = ownerKey?.trim();
  return trimmed ? trimmed : "local";
}

function safeLocalStorage(): Storage | null {
  if (typeof localStorage === "undefined") return null;
  try {
    return localStorage;
  } catch {
    return null;
  }
}

function radarStorageKey(ownerKey: string, tab: string): string {
  return `${RADAR_STORAGE_PREFIX}${normalizeRadarOwnerKey(ownerKey)}:${tab.trim() || "all"}`;
}

function isValidRadarPayload(raw: unknown): raw is RadarFeedResponse {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const rec = raw as Record<string, unknown>;
  return (
    typeof rec.tab === "string"
    && Array.isArray(rec.entries)
    && rec.entries.length > 0
  );
}

function trimRadarPayloadForQuota(payload: RadarFeedResponse): RadarFeedResponse {
  return {
    ...payload,
    entries: payload.entries.map((entry) => ({
      ...entry,
      paper: {
        ...entry.paper,
        abstract:
          entry.paper.abstract && entry.paper.abstract.length > 280
            ? `${entry.paper.abstract.slice(0, 280)}…`
            : entry.paper.abstract,
      },
    })),
  };
}

export function loadRadarSnapshot(
  ownerKey: string,
  tab: string,
): RadarFeedResponse | null {
  const storage = safeLocalStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(radarStorageKey(ownerKey, tab));
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!isValidRadarPayload(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function saveRadarSnapshot(
  ownerKey: string,
  tab: string,
  payload: RadarFeedResponse,
): void {
  if (!Array.isArray(payload.entries) || payload.entries.length === 0) return;
  const storage = safeLocalStorage();
  if (!storage) return;
  const key = radarStorageKey(ownerKey, tab);
  const toStore: RadarFeedResponse = {
    ...payload,
    refreshing: false,
  };
  try {
    storage.setItem(key, JSON.stringify(toStore));
  } catch {
    try {
      storage.setItem(key, JSON.stringify(trimRadarPayloadForQuota(toStore)));
    } catch {
      /* Local radar cache persistence is best-effort. */
    }
  }
}

export function formatRadarFreshnessZh(
  fetchedAt: number | null | undefined,
  now = Date.now(),
): string | null {
  if (typeof fetchedAt !== "number" || !Number.isFinite(fetchedAt) || fetchedAt <= 0) {
    return null;
  }
  const diffMs = Math.max(0, now - fetchedAt);
  const minutes = Math.floor(diffMs / 60_000);
  if (minutes < 1) return m.radar_fresh_just_now();
  if (minutes < 60) return m.radar_fresh_mins({ count: minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return m.radar_fresh_hours({ count: hours });
  const days = Math.floor(hours / 24);
  return m.radar_fresh_days({ count: days });
}
