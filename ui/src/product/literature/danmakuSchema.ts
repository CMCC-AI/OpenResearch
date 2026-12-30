import { m } from "../../paraglide/messages.js";
import type {
  DanmakuDensity,
  DanmakuDisplayArea,
  DanmakuDisplayMode,
  DanmakuFontSize,
  DanmakuPersonaFilter,
  DanmakuPreferences,
  PaperDanmakuCategory,
  PaperDanmakuContent,
  PaperDanmakuItem,
  PaperDanmakuPersona,
} from "./types";

export const DANMAKU_CONTENT_VERSION = 2;
export const DANMAKU_SPEED_MIN = 0.5;
export const DANMAKU_SPEED_MAX = 2.0;
export const DANMAKU_OPACITY_MIN = 0.3;
export const DANMAKU_OPACITY_MAX = 1.0;

export const DEFAULT_DANMAKU_PREFERENCES: DanmakuPreferences = {
  enabled: true,
  mode: "marquee",
  persona: "all",
  density: "normal",
  speed: 1.0,
  opacity: 0.88,
  fontSize: "md",
  displayArea: "top",
  loop: true,
  hiddenCategories: [],
};

export const DANMAKU_PERSONAS: readonly PaperDanmakuPersona[] = [
  "mentor",
  "reviewer",
  "concise",
] as const;

export const DANMAKU_CATEGORIES: readonly PaperDanmakuCategory[] = [
  "navigation",
  "intuition",
  "critique",
  "background",
  "takeaway",
] as const;

export const DANMAKU_PERSONA_META: Record<
  PaperDanmakuPersona,
  { label: string; shortLabel: string; description: string }
> = {
  mentor: {
    get label() { return m.dmk_persona_mentor(); },
    get shortLabel() { return m.dmk_persona_mentor_s(); },
    get description() { return m.dmk_persona_mentor_d(); },
  },
  reviewer: {
    get label() { return m.dmk_persona_reviewer(); },
    get shortLabel() { return m.dmk_persona_reviewer_s(); },
    get description() { return m.dmk_persona_reviewer_d(); },
  },
  concise: {
    get label() { return m.dmk_persona_concise(); },
    get shortLabel() { return m.dmk_persona_concise_s(); },
    get description() { return m.dmk_persona_concise_d(); },
  },
};

export const DANMAKU_CATEGORY_META: Record<PaperDanmakuCategory, { label: string }> = {
  navigation: { get label() { return m.dmk_cat_nav(); } },
  intuition: { get label() { return m.dmk_cat_intuition(); } },
  critique: { get label() { return m.dmk_cat_critique(); } },
  background: { get label() { return m.dmk_cat_bg(); } },
  takeaway: { get label() { return m.dmk_cat_takeaway(); } },
};

export function formatDanmakuSpeedLabel(speed: number): string {
  if (speed <= 0.7) return m.dmk_speed_slow();
  if (speed <= 0.9) return m.dmk_speed_slower();
  if (speed <= 1.15) return m.dmk_speed_normal();
  if (speed <= 1.45) return m.dmk_speed_faster();
  return m.dmk_speed_fast();
}

const VALID_MODES = new Set<DanmakuDisplayMode>(["marquee", "bubble"]);
const VALID_PERSONAS = new Set<DanmakuPersonaFilter>(["all", ...DANMAKU_PERSONAS]);
const VALID_DENSITIES = new Set<DanmakuDensity>(["gentle", "normal", "dense"]);
const VALID_FONT_SIZES = new Set<DanmakuFontSize>(["sm", "md", "lg"]);
const VALID_AREAS = new Set<DanmakuDisplayArea>(["top", "half", "full"]);
const VALID_CATEGORIES = new Set<PaperDanmakuCategory>(DANMAKU_CATEGORIES);

export function normalizeDanmakuPreferences(raw: unknown): DanmakuPreferences {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ...DEFAULT_DANMAKU_PREFERENCES, hiddenCategories: [] };
  }
  const c = raw as Record<string, unknown>;
  const speedRaw = typeof c.speed === "number" && Number.isFinite(c.speed) ? c.speed : DEFAULT_DANMAKU_PREFERENCES.speed;
  const opacityRaw = typeof c.opacity === "number" && Number.isFinite(c.opacity) ? c.opacity : DEFAULT_DANMAKU_PREFERENCES.opacity;
  const hiddenCategories: PaperDanmakuCategory[] = [];
  if (Array.isArray(c.hiddenCategories)) {
    const seen = new Set<PaperDanmakuCategory>();
    for (const item of c.hiddenCategories) {
      if (typeof item === "string" && VALID_CATEGORIES.has(item as PaperDanmakuCategory) && !seen.has(item as PaperDanmakuCategory)) {
        seen.add(item as PaperDanmakuCategory);
        hiddenCategories.push(item as PaperDanmakuCategory);
      }
    }
  }
  return {
    enabled: typeof c.enabled === "boolean" ? c.enabled : DEFAULT_DANMAKU_PREFERENCES.enabled,
    mode: typeof c.mode === "string" && VALID_MODES.has(c.mode as DanmakuDisplayMode) ? (c.mode as DanmakuDisplayMode) : DEFAULT_DANMAKU_PREFERENCES.mode,
    persona: typeof c.persona === "string" && VALID_PERSONAS.has(c.persona as DanmakuPersonaFilter) ? (c.persona as DanmakuPersonaFilter) : DEFAULT_DANMAKU_PREFERENCES.persona,
    density: typeof c.density === "string" && VALID_DENSITIES.has(c.density as DanmakuDensity) ? (c.density as DanmakuDensity) : DEFAULT_DANMAKU_PREFERENCES.density,
    speed: Math.round(Math.min(DANMAKU_SPEED_MAX, Math.max(DANMAKU_SPEED_MIN, speedRaw)) * 10) / 10,
    opacity: Math.round(Math.min(DANMAKU_OPACITY_MAX, Math.max(DANMAKU_OPACITY_MIN, opacityRaw)) * 100) / 100,
    fontSize: typeof c.fontSize === "string" && VALID_FONT_SIZES.has(c.fontSize as DanmakuFontSize) ? (c.fontSize as DanmakuFontSize) : DEFAULT_DANMAKU_PREFERENCES.fontSize,
    displayArea: typeof c.displayArea === "string" && VALID_AREAS.has(c.displayArea as DanmakuDisplayArea) ? (c.displayArea as DanmakuDisplayArea) : DEFAULT_DANMAKU_PREFERENCES.displayArea,
    loop: typeof c.loop === "boolean" ? c.loop : DEFAULT_DANMAKU_PREFERENCES.loop,
    hiddenCategories,
  };
}

function getDensityLimit(density: DanmakuDensity): number {
  if (density === "dense") return 14;
  if (density === "normal") return 6;
  return 3;
}

function rotateSlice<T>(list: T[], startOffset: number, limit: number): T[] {
  if (list.length <= limit) return list;
  const start = ((startOffset % list.length) + list.length) % list.length;
  return [...list.slice(start), ...list.slice(0, start)].slice(0, limit);
}

export function selectDanmakuForAnchor(
  danmaku: PaperDanmakuContent | undefined,
  context: {
    activeTab: "paper" | "blog";
    pageNumber: number;
    activeBlogSectionId?: string | null;
    persona: DanmakuPersonaFilter;
    density: DanmakuDensity;
    hiddenCategories?: PaperDanmakuCategory[];
  },
): PaperDanmakuItem[] {
  if (!danmaku || !Array.isArray(danmaku.items) || danmaku.items.length === 0) return [];
  const limit = getDensityLimit(context.density);
  const hiddenSet = new Set(context.hiddenCategories || []);
  const matches = (item: PaperDanmakuItem) =>
    (context.persona === "all" || item.persona === context.persona) &&
    !hiddenSet.has(item.category);

  const globals = danmaku.items
    .filter((item) => item.anchorType === "global" && matches(item))
    .sort((a, b) => a.offsetSec - b.offsetSec);

  if (context.activeTab === "paper") {
    const hasPageItems = danmaku.items.some((item) => item.anchorType === "page");
    const pageItems = danmaku.items
      .filter((item) => item.anchorType === "page" && item.pageNumber === context.pageNumber && matches(item))
      .sort((a, b) => a.offsetSec - b.offsetSec);

    if (pageItems.length > 0) {
      if (context.density === "dense" && pageItems.length < 4 && globals.length > 0) {
        const seen = new Set(pageItems.map((i) => i.id));
        const extra = globals.filter((i) => !seen.has(i.id)).slice(0, Math.min(3, 4 - pageItems.length));
        return [...pageItems, ...extra].slice(0, limit);
      }
      return pageItems.slice(0, limit);
    }
    if (!hasPageItems) {
      return rotateSlice(globals, Math.max(0, context.pageNumber - 1) * 2, limit);
    }
    if (globals.length > 0) {
      return rotateSlice(globals, Math.max(0, context.pageNumber - 1), Math.min(2, limit));
    }
    return [];
  }

  const hasBlogItems = danmaku.items.some((item) => item.anchorType === "blog_section");
  if (context.activeBlogSectionId) {
    const secItems = danmaku.items
      .filter(
        (item) =>
          item.anchorType === "blog_section" &&
          item.sectionId === context.activeBlogSectionId &&
          matches(item),
      )
      .sort((a, b) => a.offsetSec - b.offsetSec);
    if (secItems.length > 0) return secItems.slice(0, limit);
    if (!hasBlogItems) return globals.slice(0, limit);
    if (globals.length > 0) return globals.slice(0, Math.min(2, limit));
    return [];
  }
  return globals.slice(0, limit);
}
