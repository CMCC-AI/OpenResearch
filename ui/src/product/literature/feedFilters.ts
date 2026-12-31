import { m } from "../../paraglide/messages.js";

export const FEED_SUBJECTS = [
  { value: "", get label() { return m.lit_subj_all(); } },
  { value: "ai-ml", get label() { return m.lit_subj_ai(); } },
  { value: "computer-science", get label() { return m.lit_subj_cs(); } },
  { value: "mathematics", get label() { return m.lit_subj_math(); } },
  { value: "physics", get label() { return m.lit_subj_phys(); } },
  { value: "quantitative-biology", get label() { return m.lit_subj_qbio(); } },
  { value: "quantitative-finance", get label() { return m.lit_subj_qfin(); } },
  { value: "statistics", get label() { return m.lit_subj_stat(); } },
  { value: "electrical-engineering", get label() { return m.lit_subj_ee(); } },
  { value: "economics", get label() { return m.lit_subj_econ(); } },
] as const;

export const FEED_DATE_RANGES = [
  { value: 0, get label() { return m.lit_date_all(); } },
  { value: 3, get label() { return m.lit_date_3(); } },
  { value: 7, get label() { return m.lit_date_7(); } },
  { value: 30, get label() { return m.lit_date_30(); } },
  { value: 90, get label() { return m.lit_date_90(); } },
] as const;

export const FEED_SORT_OPTIONS = [
  { value: "default", get label() { return m.lit_sort_default(); } },
  { value: "recent", get label() { return m.lit_sort_recent(); } },
  { value: "liked", get label() { return m.lit_sort_liked(); } },
  { value: "code", get label() { return m.lit_sort_code(); } },
] as const;

export type FeedSubject = (typeof FEED_SUBJECTS)[number]["value"];
export type FeedDateRange = (typeof FEED_DATE_RANGES)[number]["value"];
export type FeedSort = (typeof FEED_SORT_OPTIONS)[number]["value"];
