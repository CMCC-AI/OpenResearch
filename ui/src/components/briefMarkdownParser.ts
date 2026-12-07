export type BriefInlineToken =
  | { kind: "text"; text: string }
  | { kind: "bold"; children: BriefInlineToken[] }
  | { kind: "italic"; children: BriefInlineToken[] }
  | { kind: "strike"; children: BriefInlineToken[] }
  | { kind: "code"; text: string }
  | { kind: "link"; label: string; href: string }
  | { kind: "citations"; numbers: number[] };

export type BriefBlock =
  | { kind: "heading"; level: 1 | 2 | 3 | 4; text: string }
  | { kind: "hr" }
  | { kind: "code"; language: string; code: string }
  | { kind: "blockquote"; lines: string[] }
  | { kind: "table"; headers: string[]; rows: string[][] }
  | { kind: "list"; ordered: boolean; items: { text: string; indent: number }[] }
  | { kind: "paragraph"; text: string };

function isSafeLinkUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

function pushText(out: BriefInlineToken[], text: string): void {
  if (!text) return;
  const last = out[out.length - 1];
  if (last && last.kind === "text") {
    last.text += text;
  } else {
    out.push({ kind: "text", text });
  }
}

function findClosingDelimiter(
  text: string,
  from: number,
  delim: string,
): number {
  let pos = from;
  while (pos < text.length) {
    const idx = text.indexOf(delim, pos);
    if (idx === -1) return -1;
    if (text[idx - 1] === "\\") {
      pos = idx + delim.length;
      continue;
    }
    if (delim === "*" && text[idx + 1] === "*") {
      pos = idx + 2;
      continue;
    }
    if (delim === "_" && text[idx + 1] === "_") {
      pos = idx + 2;
      continue;
    }
    return idx;
  }
  return -1;
}

function parseCitationNumbers(inner: string): number[] | null {
  const trimmed = inner.trim();
  if (!trimmed) return null;
  if (!/^\d+(?:\s*[,、，;]\s*\d+)*$/.test(trimmed)) return null;
  const nums = trimmed
    .split(/[,、，;]/)
    .map((part) => Number.parseInt(part.trim(), 10))
    .filter((n) => Number.isFinite(n) && n > 0);
  return nums.length > 0 ? nums : null;
}

export function parseBriefInline(text: string): BriefInlineToken[] {
  const out: BriefInlineToken[] = [];
  let i = 0;

  while (i < text.length) {
    const ch = text[i];

    // Escaped markdown punctuation
    if (ch === "\\" && i + 1 < text.length && /[\\`*_{}[\]()#+\-.!~]/.test(text[i + 1])) {
      pushText(out, text[i + 1]);
      i += 2;
      continue;
    }

    // Inline code: `...`
    if (ch === "`") {
      const close = text.indexOf("`", i + 1);
      if (close > i + 1) {
        out.push({ kind: "code", text: text.slice(i + 1, close) });
        i = close + 1;
        continue;
      }
      pushText(out, ch);
      i += 1;
      continue;
    }

    // Bold: **...** or __...__
    if (text.startsWith("**", i) || text.startsWith("__", i)) {
      const delim = text.slice(i, i + 2);
      const close = findClosingDelimiter(text, i + 2, delim);
      if (close > i + 2) {
        const inner = text.slice(i + 2, close);
        out.push({ kind: "bold", children: parseBriefInline(inner) });
        i = close + 2;
        continue;
      }
      pushText(out, delim);
      i += 2;
      continue;
    }

    // Strikethrough: ~~...~~
    if (text.startsWith("~~", i)) {
      const close = findClosingDelimiter(text, i + 2, "~~");
      if (close > i + 2) {
        const inner = text.slice(i + 2, close);
        out.push({ kind: "strike", children: parseBriefInline(inner) });
        i = close + 2;
        continue;
      }
      pushText(out, "~~");
      i += 2;
      continue;
    }

    // Italic: *...* (only when not adjacent to spaces so arithmetic like `a * b` stays text)
    if (ch === "*" && i + 1 < text.length && !/\s/.test(text[i + 1])) {
      const close = findClosingDelimiter(text, i + 1, "*");
      if (close > i + 1 && !/\s/.test(text[close - 1])) {
        const inner = text.slice(i + 1, close);
        out.push({ kind: "italic", children: parseBriefInline(inner) });
        i = close + 1;
        continue;
      }
      pushText(out, ch);
      i += 1;
      continue;
    }

    // Links [label](url) or Citations [n] / [1, 2]
    if (ch === "[") {
      const closeBracket = text.indexOf("]", i + 1);
      if (closeBracket > i + 1) {
        if (text[closeBracket + 1] === "(") {
          const closeParen = text.indexOf(")", closeBracket + 2);
          if (closeParen > closeBracket + 2) {
            const label = text.slice(i + 1, closeBracket).trim();
            const href = text.slice(closeBracket + 2, closeParen).trim();
            if (isSafeLinkUrl(href)) {
              out.push({ kind: "link", label: label || href, href });
              i = closeParen + 1;
              continue;
            }
          }
        } else {
          const inner = text.slice(i + 1, closeBracket);
          const numbers = parseCitationNumbers(inner);
          if (numbers) {
            out.push({ kind: "citations", numbers });
            i = closeBracket + 1;
            continue;
          }
        }
      }
      pushText(out, ch);
      i += 1;
      continue;
    }

    pushText(out, ch);
    i += 1;
  }

  return out;
}

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|")) trimmed = trimmed.slice(0, -1);
  return trimmed.split("|").map((cell) => cell.trim());
}

function isTableSeparatorLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("|") || !trimmed.includes("-")) return false;
  const cells = splitTableRow(trimmed);
  return (
    cells.length > 0 &&
    cells.every((cell) => /^:?-{2,}:?$/.test(cell))
  );
}

function isListStart(line: string): {
  ordered: boolean;
  text: string;
  indent: number;
} | null {
  const match = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line);
  if (!match) return null;
  const indent = Math.floor(match[1].length / 2);
  const marker = match[2];
  const ordered = /^\d/.test(marker);
  return { ordered, text: match[3], indent };
}

function isHeadingLine(line: string): { level: 1 | 2 | 3 | 4; text: string } | null {
  const match = /^\s*(#{1,4})\s+(.+?)\s*$/.exec(line);
  if (!match) return null;
  const level = Math.min(4, Math.max(1, match[1].length)) as 1 | 2 | 3 | 4;
  return { level, text: match[2].replace(/\s+#+$/, "").trim() };
}

function isHrLine(line: string): boolean {
  return /^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line);
}

export function parseBriefBlocks(content: string): BriefBlock[] {
  const lines = content.replace(/\r\n?/g, "\n").split("\n");
  const blocks: BriefBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const raw = lines[i];
    const trimmed = raw.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // Fenced code block
    if (trimmed.startsWith("```")) {
      const language = trimmed.slice(3).trim();
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith("```")) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length && lines[i].trim().startsWith("```")) {
        i += 1;
      }
      blocks.push({ kind: "code", language, code: codeLines.join("\n") });
      continue;
    }

    // Horizontal rule
    if (isHrLine(raw)) {
      blocks.push({ kind: "hr" });
      i += 1;
      continue;
    }

    // Heading
    const heading = isHeadingLine(raw);
    if (heading) {
      blocks.push({ kind: "heading", ...heading });
      i += 1;
      continue;
    }

    // Blockquote
    if (/^\s*>\s?/.test(raw)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, "").trim());
        i += 1;
      }
      blocks.push({ kind: "blockquote", lines: quoteLines });
      continue;
    }

    // GFM Pipe Table
    if (
      raw.includes("|")
      && i + 1 < lines.length
      && isTableSeparatorLine(lines[i + 1])
    ) {
      const headers = splitTableRow(raw);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length) {
        const rowRaw = lines[i];
        const rowTrim = rowRaw.trim();
        if (!rowTrim || !rowTrim.includes("|")) break;
        if (isHeadingLine(rowRaw) || isListStart(rowRaw)) break;
        rows.push(splitTableRow(rowRaw));
        i += 1;
      }
      blocks.push({ kind: "table", headers, rows });
      continue;
    }

    // List
    const firstList = isListStart(raw);
    if (firstList) {
      const ordered = firstList.ordered;
      const items: { text: string; indent: number }[] = [
        { text: firstList.text, indent: firstList.indent },
      ];
      i += 1;
      while (i < lines.length) {
        const nextRaw = lines[i];
        const nextList = isListStart(nextRaw);
        if (nextList) {
          if (nextList.ordered !== ordered && nextList.indent === 0) break;
          items.push({ text: nextList.text, indent: nextList.indent });
          i += 1;
          continue;
        }
        // Continuation line belonging to previous item
        if (/^\s{2,}\S/.test(nextRaw) && !isHeadingLine(nextRaw) && !nextRaw.trim().startsWith(">")) {
          items[items.length - 1].text += ` ${nextRaw.trim()}`;
          i += 1;
          continue;
        }
        break;
      }
      blocks.push({ kind: "list", ordered, items });
      continue;
    }

    // Paragraph (join contiguous plain lines)
    const paraLines: string[] = [trimmed];
    i += 1;
    while (i < lines.length) {
      const nextRaw = lines[i];
      const nextTrim = nextRaw.trim();
      if (
        !nextTrim
        || nextTrim.startsWith("```")
        || isHrLine(nextRaw)
        || isHeadingLine(nextRaw)
        || /^\s*>\s?/.test(nextRaw)
        || isListStart(nextRaw)
        || (nextRaw.includes("|") && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1]))
      ) {
        break;
      }
      paraLines.push(nextTrim);
      i += 1;
    }
    blocks.push({ kind: "paragraph", text: paraLines.join(" ") });
  }

  return blocks;
}
