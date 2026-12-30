export interface LiteratureAuthor {
  name: string;
  slug: string;
  institution?: string;
  verified?: boolean;
  avatarUrl?: string;
}

export interface PaperBlogSection {
  id: string;
  title: string;
  eyebrow: string;
  paragraphs: string[];
  bullets?: string[];
}

export interface PaperBlogContent {
  dek: string;
  summary: string;
  problem: string;
  method: string;
  results: string;
  takeaways: string;
  metrics: Array<{ value: string; label: string; detail: string }>;
  pipeline: Array<{ title: string; detail: string }>;
  sections: PaperBlogSection[];
}

export type PaperDanmakuAnchorType = "page" | "blog_section" | "global";
export type PaperDanmakuPersona = "mentor" | "reviewer" | "concise";
export type PaperDanmakuCategory =
  | "navigation"
  | "intuition"
  | "critique"
  | "background"
  | "takeaway";

export interface PaperDanmakuItem {
  id: string;
  anchorType: PaperDanmakuAnchorType;
  pageNumber?: number;
  sectionId?: string;
  offsetSec: number;
  persona: PaperDanmakuPersona;
  category: PaperDanmakuCategory;
  text: string;
  evidenceQuote: string;
  followUpPrompt: string;
}

export interface PaperDanmakuContent {
  version: number;
  sourceKind: "local-pdf-pages" | "blog-sections" | "paper-markdown";
  pageCount?: number;
  items: PaperDanmakuItem[];
}

export type DanmakuDisplayMode = "marquee" | "bubble";
export type DanmakuPersonaFilter = "all" | PaperDanmakuPersona;
export type DanmakuDensity = "gentle" | "normal" | "dense";
export type DanmakuFontSize = "sm" | "md" | "lg";
export type DanmakuDisplayArea = "top" | "half" | "full";

export interface DanmakuPreferences {
  enabled: boolean;
  mode: DanmakuDisplayMode;
  persona: DanmakuPersonaFilter;
  density: DanmakuDensity;
  speed: number;
  opacity: number;
  fontSize: DanmakuFontSize;
  displayArea: DanmakuDisplayArea;
  loop: boolean;
  hiddenCategories: PaperDanmakuCategory[];
}

export interface LiteraturePaper {
  id: string;
  title: string;
  authors: LiteratureAuthor[];
  abstract: string;
  date: string;
  categories: string[];
  thumbnailUrl: string;
  pdfPath?: string;
  pdfUrl?: string;
  pdfStorageKey?: string;
  pdfStoredLocally?: boolean;
  pdfSha256?: string;
  paperVersion?: string;
  views: number;
  likes: number;
  commentCount: number;
  institution?: string;
  institutionLogo?: string;
  sourceUrl?: string;
  arxivUrl?: string;
  projectUrl?: string;
  githubUrl?: string;
  githubStars?: number;
  blog?: PaperBlogContent;
  blogLanguage?: "en" | "zh-CN";
  danmaku?: PaperDanmakuContent;
}

export interface UserPaperState {
  paperId: string;
  bookmarked: boolean;
  liked: boolean;
  dismissed: boolean;
  wantToRead: boolean;
  reading: boolean;
  completed: boolean;
  lastPage: number;
  lastReadAt: string;
  noteCount: number;
}

import { m } from "../../paraglide/messages.js";

export interface LibraryPaper extends LiteraturePaper {
  bookmarked: boolean;
  liked: boolean;
  wantToRead: boolean;
  reading: boolean;
  completed: boolean;
  noteCount: number;
  lastReadAt: string;
  lastPage: number;
}

export interface NormRect {
  topRatio: number;
  leftRatio: number;
  widthRatio: number;
  heightRatio: number;
}

export interface LiteratureNote {
  id: string;
  paperId: string;
  pageNumber: number;
  text: string;
  note?: string;
  color: string;
  normRects?: NormRect[];
  pdfSha256?: string;
  paperVersion?: string;
  createdAt: string;
  kind?: "highlight" | "standalone";
}

export interface LiteratureComment {
  id: string;
  paperId: string;
  author: {
    name: string;
    avatarUrl?: string;
    userId?: string;
  };
  content: string;
  createdAt: string;
  likes: number;
  replies?: LiteratureComment[];
}

export interface LiteratureResearcher {
  id: string;
  name: string;
  slug: string;
  avatarUrl?: string;
  paperCount: number;
  topics: string[];
  latestPaperAt?: string;
  latestPaperId?: string;
  latestPaperTitle?: string;
}

export interface LiteratureChatModel {
  id: string;
  name: string;
  providerName: string;
}

export interface LiteratureStatusResponse {
  connected: boolean;
  mode: "native";
  quotaEnabled: boolean;
  chatModels: LiteratureChatModel[];
  defaultChatModel: string | null;
  message: string;
}

export interface LiteraturePaperListResponse {
  papers: LiteraturePaper[];
  viewerStates: Record<string, UserPaperState>;
  authenticated: boolean;
  total: number;
  offset: number;
  hasMore: boolean;
}

export interface LiteraturePaperDetailResponse {
  paper: LiteraturePaper;
  viewerState: UserPaperState | null;
  inCorpus: boolean;
}

export interface PaperDanmakuState {
  status: "ready" | "pending" | "unavailable";
  danmaku?: PaperDanmakuContent;
  canGenerate: boolean;
}

export interface PaperHintPayload {
  title?: string;
  abstract?: string;
  authors?: string[];
  publishedAt?: string;
  categories?: string[];
  githubUrl?: string;
  projectUrl?: string;
}

export type HighlightSwatchKey = "yellow" | "pink" | "green" | "blue" | "purple" | "orange";

export interface HighlightSwatch {
  key: HighlightSwatchKey;
  label: string;
  /** Stored canonical value compatible with historical DeepXiv paper_notes records. */
  storedCode: string;
  bgClass: string;
  cssVar: string;
}

/**
 * Semantic highlight swatches mapped to CSS tokens in theme.css.
 * Legacy hex values stored in PostgreSQL are matched by bare 6-hex string
 * without embedding raw CSS color literals in TS/TSX files.
 */
export const HIGHLIGHT_SWATCHES: readonly HighlightSwatch[] = [
  { key: "yellow", get label() { return m.lit_hl_yellow(); }, storedCode: "yellow", bgClass: "bg-lit-hl-yellow", cssVar: "var(--lit-hl-yellow)" },
  { key: "pink", get label() { return m.lit_hl_pink(); }, storedCode: "pink", bgClass: "bg-lit-hl-pink", cssVar: "var(--lit-hl-pink)" },
  { key: "green", get label() { return m.lit_hl_green(); }, storedCode: "green", bgClass: "bg-lit-hl-green", cssVar: "var(--lit-hl-green)" },
  { key: "blue", get label() { return m.lit_hl_blue(); }, storedCode: "blue", bgClass: "bg-lit-hl-blue", cssVar: "var(--lit-hl-blue)" },
  { key: "purple", get label() { return m.lit_hl_purple(); }, storedCode: "purple", bgClass: "bg-lit-hl-purple", cssVar: "var(--lit-hl-purple)" },
  { key: "orange", get label() { return m.lit_hl_orange(); }, storedCode: "orange", bgClass: "bg-lit-hl-orange", cssVar: "var(--lit-hl-orange)" },
] as const;

const LEGACY_COLOR_LOOKUP: Record<string, HighlightSwatchKey> = {
  yellow: "yellow",
  fef08a: "yellow",
  pink: "pink",
  fbcfe8: "pink",
  green: "green",
  bbf7d0: "green",
  blue: "blue",
  bfdbfe: "blue",
  purple: "purple",
  e9d5ff: "purple",
  orange: "orange",
  fed7aa: "orange",
};

export function resolveHighlightSwatch(rawColor?: string): HighlightSwatch {
  const normalized = (rawColor || "").trim().replace(/^#/, "").toLowerCase();
  const key = LEGACY_COLOR_LOOKUP[normalized] ?? "yellow";
  return HIGHLIGHT_SWATCHES.find((s) => s.key === key) ?? HIGHLIGHT_SWATCHES[0];
}
