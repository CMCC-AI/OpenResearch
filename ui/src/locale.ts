import { createContext, createElement, useEffect, useSyncExternalStore, type ReactNode } from "react";
import {
  getLocale,
  setLocale as setParaglideLocale,
  type Locale,
} from "./paraglide/runtime.js";

export const SUPPORTED_LOCALES: readonly Locale[] = ["en", "zh-CN"];

export const LOCALE_DISPLAY_NAMES: Record<Locale, string> = {
  en: "English",
  "zh-CN": "\u7b80\u4f53\u4e2d\u6587", // i18n-legacy-cjk
};

const listeners = new Set<() => void>();
let accountLocaleSync: ((locale: Locale) => void) | null = null;

/**
 * Normalize an arbitrary locale tag to a supported UI locale.
 * Policy: Chinese tags (`zh*`) map to `"zh-CN"`, everything else defaults to `"en"`.
 */
export function normalizeLocale(tag?: string | null): Locale {
  if (!tag) return "en";
  const cleaned = tag.trim().split(/[.@]/)[0].trim().toLowerCase();
  if (cleaned === "zh" || cleaned.startsWith("zh-") || cleaned.startsWith("zh_")) {
    return "zh-CN";
  }
  return "en";
}

/**
 * Attach `X-Orx-Locale` and `Accept-Language` headers matching the active locale
 * when the caller has not already provided them.
 */
export function withLocaleHeaders(headers?: HeadersInit): Headers {
  const merged = new Headers(headers);
  const current = getLocale();
  if (!merged.has("x-orx-locale")) merged.set("X-Orx-Locale", current);
  if (!merged.has("accept-language")) merged.set("Accept-Language", current);
  return merged;
}

/**
 * Register a callback invoked when the user explicitly switches locale so the
 * authenticated platform account preference stays in sync without circular imports.
 */
export function registerAccountLocaleSync(fn: ((locale: Locale) => void) | null): void {
  accountLocaleSync = fn;
}

export interface SetLocaleOptions {
  /** Persist the new locale to the local engine. Defaults to true. */
  syncLocal?: boolean;
  /** Persist the new locale to the registered platform account. Defaults to true. */
  syncRemote?: boolean;
}

export function setLocale(next: Locale, options?: SetLocaleOptions): void {
  if (next === getLocale()) return;
  void setParaglideLocale(next, { reload: false });
  if (typeof document !== "undefined") {
    document.documentElement.lang = next;
  }
  for (const listener of listeners) listener();
  if (options?.syncLocal !== false && typeof fetch === "function") {
    void fetch("/api/settings/locale", {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        "X-Orx-Locale": next,
        "Accept-Language": next,
      },
      body: JSON.stringify({ locale: next }),
    }).catch(() => {
      // Best-effort sync; localStorage remains authoritative on the client.
    });
  }
  if (options?.syncRemote !== false) {
    accountLocaleSync?.(next);
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useLocale(): Locale {
  return useSyncExternalStore(subscribe, getLocale, getLocale);
}

export const LocaleContext = createContext<Locale>("en");

export function LocaleProvider({ children }: { children: ReactNode }) {
  const locale = useLocale();
  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);
  return createElement(LocaleContext.Provider, { value: locale }, children);
}
