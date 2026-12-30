import type { DiscoverBriefSnapshot } from "./discoverHistoryStore";

const sectionTitles = new Set([
  "### 一句话研究现状",
  "### 主流技术路线与代表作",
  "### 研究发现与局限",
  "### 推荐阅读路径",
]);

// Old snapshots may contain a mix of model drafts and review notes. Preserve
// them in storage, but never reuse them as published text.
export function isPublishedBrief(brief: DiscoverBriefSnapshot) {
  const refs = brief.citations;
  if (brief.publicationVersion !== 1 || !refs?.length || !brief.briefText) return false;
  if (!refs.every((c, i) => c.num === i + 1 && c.quoteStatus === "matched" &&
    c.matchedQuote?.trim() && c.paperId && (c.basis === "abstract"
      ? c.matchedQuote === c.excerpt
      : c.page > 0 && c.lineStart >= 1 && c.lineEnd >= c.lineStart &&
        c.lineEnd <= c.lines?.length && c.lines.slice(c.lineStart - 1, c.lineEnd).join("\n") === c.matchedQuote))) {
    return false;
  }
  const used = new Set<number>();
  for (const raw of brief.briefText.split("\n")) {
    const line = raw.trim();
    if (!line || sectionTitles.has(line)) continue;
    // A paragraph is a sequence of individually cited sentences. Older
    // publications stored one checked claim per Markdown list item.
    if (line.startsWith("- ")) {
      if (!/^- [^\[\]]+(?:\[\d+\])+$/.test(line)) return false;
    } else {
      const sentence = /[^。！？\[\]]+[。]?(?:\[\d+\])+/y;
      while (sentence.lastIndex < line.length) {
        if (!sentence.test(line)) return false;
      }
    }
    for (const match of line.matchAll(/\[(\d+)\]/g)) {
      const n = Number(match[1]);
      if (!refs[n - 1]) return false;
      used.add(n);
    }
  }
  return used.size === refs.length;
}

// Keep each checked sentence with all its sources. Only reflow long
// sections and older snapshots that stored one sentence per list item.
export function briefParagraphs(text: string) {
  const blocks: string[] = [];
  const sentences: string[] = [];
  function flush() {
    const count = sentences.length;
    const groups = sentences.join("").length > 360 || count > 5 ? Math.ceil(count / 3) : 1;
    for (let i = groups; i > 0 && sentences.length; i--) {
      blocks.push(sentences.splice(0, Math.ceil(sentences.length / i)).join(""));
    }
  }
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("- ")) {
      const start = line.indexOf("[");
      const sentence = line.slice(2, start).trimEnd();
      sentences.push(sentence + (/[。！？.!?]$/.test(sentence) ? "" : "。") + line.slice(start));
      continue;
    }
    flush();
    if (sectionTitles.has(line)) {
      blocks.push(line);
    } else {
      sentences.push(...(line.match(/[^\[\]]+(?:\[\d+\])+/g) ?? []));
    }
  }
  flush();
  return blocks.join("\n\n");
}

export function briefWithReferences(brief: DiscoverBriefSnapshot) {
  if (!isPublishedBrief(brief)) return "";
  const sources = brief.citations!.map((c) => {
    const location = c.basis === "abstract" ? "摘要"
      : c.basis === "html" || c.basis === "xml" ? `正文第 ${c.page} 段`
      : `第 ${c.page} 页，第 ${c.lineStart}–${c.lineEnd} 行`;
    const quote = c.matchedQuote!.replace(/\s+/g, " ");
    return `[${c.num}] ${c.paperTitle}（${c.paperId}，${location}）\n\n> ${quote}`;
  });
  return [briefParagraphs(brief.briefText), "### 引用原文", ...sources].join("\n\n");
}
