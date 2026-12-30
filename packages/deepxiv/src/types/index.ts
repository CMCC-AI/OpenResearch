/* ── Paper Types ───────────────────────────────────────────── */

export interface Author {
  name: string;
  slug: string;
  institution?: string;
  verified?: boolean;
  avatarUrl?: string;
}

export interface Paper {
  id: string;
  title: string;
  authors: Author[];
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
  blogLanguage?: 'en' | 'zh-CN';
  danmaku?: PaperDanmakuContent;
}

/* ── Danmaku Types ────────────────────────────────────────── */

export type PaperDanmakuAnchorType = 'page' | 'blog_section' | 'global';

export type PaperDanmakuPersona = 'mentor' | 'reviewer' | 'concise';

export type PaperDanmakuCategory =
  | 'navigation'
  | 'intuition'
  | 'critique'
  | 'background'
  | 'takeaway';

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
  sourceKind: 'local-pdf-pages' | 'blog-sections' | 'paper-markdown';
  pageCount?: number;
  items: PaperDanmakuItem[];
}

export type DanmakuDisplayMode = 'marquee' | 'bubble';
export type DanmakuPersonaFilter = 'all' | PaperDanmakuPersona;
export type DanmakuDensity = 'gentle' | 'normal' | 'dense';
export type DanmakuFontSize = 'sm' | 'md' | 'lg';
export type DanmakuDisplayArea = 'top' | 'half' | 'full';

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

export interface LibraryPaper extends Paper {
  bookmarked: boolean;
  liked: boolean;
  wantToRead: boolean;
  reading: boolean;
  completed: boolean;
  noteCount: number;
  lastReadAt: string;
  lastPage: number;
}

export interface AccountUser {
  id: string;
  email: string | null;
  name: string;
  interests: string[];
  role: 'user' | 'admin';
  createdAt: string;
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

/* ── Comment Types ────────────────────────────────────────── */

export interface Comment {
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
  replies?: Comment[];
}

/* ── Researcher Types ─────────────────────────────────────── */

export interface Researcher {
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

/* ── Chat Types ───────────────────────────────────────────── */

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  timestamp?: string;
  citations?: {
    label: string;
    section: string;
  }[];
}

/* ── Note Types ────────────────────────────────────────────── */

export interface NormRect {
  topRatio: number;
  leftRatio: number;
  widthRatio: number;
  heightRatio: number;
}

export interface Note {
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
  kind?: 'highlight' | 'standalone';
}
