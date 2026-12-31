import { AsyncLocalStorage } from "node:async_hooks";

export const SUPPORTED_LOCALES = ["en", "zh-CN"];

/**
 * Parse a single BCP 47 / POSIX locale tag into a supported locale.
 * Returns null for unsupported tags (e.g. "fr-FR").
 */
export function parseLocaleTag(value) {
  if (typeof value !== "string") return null;
  const cleaned = value.trim().split(/[.@]/)[0].trim().toLowerCase();
  if (!cleaned) return null;
  if (
    cleaned === "zh" ||
    cleaned.startsWith("zh-") ||
    cleaned.startsWith("zh_")
  ) {
    return "zh-CN";
  }
  if (
    cleaned === "en" ||
    cleaned.startsWith("en-") ||
    cleaned.startsWith("en_")
  ) {
    return "en";
  }
  return null;
}

/**
 * Normalize an arbitrary locale tag to "en" or "zh-CN".
 * Policy: Chinese tags map to "zh-CN"; everything else defaults to "en".
 */
export function normalizeLocale(value) {
  return parseLocaleTag(value) || "en";
}

/**
 * Parse an HTTP Accept-Language header respecting `;q=` weights.
 */
export function parseAcceptLanguage(header) {
  if (typeof header !== "string" || !header.trim()) return null;
  const entries = header
    .split(",")
    .map((part, index) => {
      const segments = part.split(";");
      const tag = (segments[0] || "").trim();
      if (!tag || tag === "*") return null;
      let weight = 1;
      for (const param of segments.slice(1)) {
        const trimmed = param.trim();
        const match = /^q=(.+)$/i.exec(trimmed);
        if (match) {
          const parsed = Number(match[1].trim());
          if (!Number.isFinite(parsed)) return null;
          weight = Math.min(1, Math.max(0, parsed));
        }
      }
      return weight > 0 ? { weight, index, tag } : null;
    })
    .filter(Boolean)
    .sort((a, b) => b.weight - a.weight || a.index - b.index);
  for (const entry of entries) {
    const parsed = parseLocaleTag(entry.tag);
    if (parsed) return parsed;
  }
  return null;
}

/**
 * Resolve the effective locale for a platform HTTP request.
 * Priority: X-Orx-Locale -> Accept-Language -> user.locale -> "en".
 */
export function requestLocale(req, user = null) {
  const headers = req?.headers || {};
  const explicit = parseLocaleTag(headers["x-orx-locale"]);
  if (explicit) return explicit;
  const accepted = parseAcceptLanguage(headers["accept-language"]);
  if (accepted) return accepted;
  if (user?.locale) return normalizeLocale(user.locale);
  return "en";
}

/**
 * Pick localized text for the resolved locale.
 */
export function localize(locale, en, zh) {
  return normalizeLocale(locale) === "zh-CN" ? zh : en;
}

const requestLocaleContext = new AsyncLocalStorage();

/** Run `fn` with the locale of the incoming request available to nested helpers. */
export function runWithRequestLocale(locale, fn) {
  return requestLocaleContext.run(locale, fn);
}

/** Locale for the current request context; defaults to English outside requests. */
export function currentLocale() {
  return requestLocaleContext.getStore() || "en";
}

/** Shorthand for localizing copy outside functions that receive `req`. */
export function t(en, zh) {
  return localize(currentLocale(), en, zh);
}
