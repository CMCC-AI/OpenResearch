export const FEED_SUBJECTS = [
  { value: "", label: "全部学科" },
  { value: "ai-ml", label: "AI 与机器学习" },
  { value: "computer-science", label: "计算机科学" },
  { value: "mathematics", label: "数学" },
  { value: "physics", label: "物理" },
  { value: "quantitative-biology", label: "定量生物" },
  { value: "quantitative-finance", label: "量化金融" },
  { value: "statistics", label: "统计学" },
  { value: "electrical-engineering", label: "电子工程" },
  { value: "economics", label: "经济学" },
] as const;

export const FEED_DATE_RANGES = [
  { value: 0, label: "全部时间" },
  { value: 3, label: "近 3 天" },
  { value: 7, label: "近 7 天" },
  { value: 30, label: "近 30 天" },
  { value: 90, label: "近 90 天" },
] as const;

export const FEED_SORT_OPTIONS = [
  { value: "default", label: "默认排序" },
  { value: "recent", label: "最新发布" },
  { value: "liked", label: "最多点赞" },
  { value: "code", label: "开源代码优先" },
] as const;

export type FeedSubject = (typeof FEED_SUBJECTS)[number]["value"];
export type FeedDateRange = (typeof FEED_DATE_RANGES)[number]["value"];
export type FeedSort = (typeof FEED_SORT_OPTIONS)[number]["value"];
