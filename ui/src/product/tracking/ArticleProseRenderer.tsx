import type { ReactNode } from "react";
import { m } from "../../paraglide/messages.js";
import type { TrackingDeliveryItem } from "./trackingTypes";

interface ArticleProseRendererProps {
  text: string;
  citationIndex: Record<string, number>;
  citationsById: Record<string, TrackingDeliveryItem>;
  onSelectPaper: (paperId: string) => void;
  compact?: boolean;
}

function renderInline(
  raw: string,
  citationIndex: Record<string, number>,
  citationsById: Record<string, TrackingDeliveryItem>,
  onSelectPaper: (paperId: string) => void,
  keyPrefix: string,
): ReactNode[] {
  const tokenRe =
    /(\[\[[^\[\]\s]{2,48}\]\]|\*\*[^*\n]+\*\*|`[^`\n]+`|\*[^*\n]+\*)/g;
  const parts = String(raw || "").split(tokenRe);
  return parts.map((segment, idx) => {
    const key = `${keyPrefix}-${idx}`;
    if (!segment) return null;
    const citeMatch = /^\[\[([^\[\]\s]{2,48})\]\]$/.exec(segment);
    if (citeMatch) {
      const paperId = citeMatch[1];
      const num = citationIndex[paperId];
      const item = citationsById[paperId];
      if (!num) return null;
      const title = item?.paper.title || paperId;
      return (
        <button
          key={key}
          type="button"
          title={`[${num}] ${title}`}
          aria-label={m.tracking_cite_aria({ num, title })}
          onClick={() => onSelectPaper(paperId)}
          className="mx-0.5 inline-flex h-4.5 min-w-4.5 cursor-pointer items-center justify-center rounded px-1 align-super font-mono text-xs font-medium leading-none tabular-nums bg-primary-subtle text-primary transition-colors hover:bg-primary hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
        >
          {num}
        </button>
      );
    }
    if (segment.startsWith("**") && segment.endsWith("**")) {
      return (
        <strong key={key} className="font-semibold text-text">
          {renderInline(
            segment.slice(2, -2),
            citationIndex,
            citationsById,
            onSelectPaper,
            `${key}-b`,
          )}
        </strong>
      );
    }
    if (segment.startsWith("`") && segment.endsWith("`")) {
      return (
        <code
          key={key}
          className="rounded bg-surface px-1.5 py-0.5 font-mono text-xs text-text"
        >
          {segment.slice(1, -1)}
        </code>
      );
    }
    if (segment.startsWith("*") && segment.endsWith("*")) {
      return (
        <em key={key} className="italic text-subtext">
          {segment.slice(1, -1)}
        </em>
      );
    }
    return <span key={key}>{segment}</span>;
  });
}

function parseTableCells(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((c) => c.trim());
}

function isTableSeparator(line: string): boolean {
  const cells = parseTableCells(line);
  return cells.length >= 2 && cells.every((c) => /^:?-{2,}:?$/.test(c));
}

export function ArticleProseRenderer({
  text,
  citationIndex,
  citationsById,
  onSelectPaper,
  compact = false,
}: ArticleProseRendererProps) {
  const lines = String(text || "").split("\n");
  const blocks: ReactNode[] = [];
  let i = 0;
  let blockIdx = 0;

  while (i < lines.length) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    if (!trimmed) {
      i++;
      continue;
    }

    // Markdown table
    if (
      trimmed.includes("|") &&
      i + 1 < lines.length &&
      isTableSeparator(lines[i + 1])
    ) {
      const headers = parseTableCells(trimmed);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim().includes("|")) {
        rows.push(parseTableCells(lines[i]));
        i++;
      }
      const key = `tbl-${blockIdx++}`;
      blocks.push(
        <div
          key={key}
          className="my-4 overflow-x-auto rounded-xl border border-border-variant bg-background"
        >
          <table className="w-full border-collapse text-start text-sm">
            <thead>
              <tr className="border-b border-border-variant bg-surface">
                {headers.map((h, hIdx) => (
                  <th
                    key={hIdx}
                    className="px-3.5 py-2.5 text-start text-xs font-semibold text-text"
                  >
                    {renderInline(
                      h,
                      citationIndex,
                      citationsById,
                      onSelectPaper,
                      `${key}-h-${hIdx}`,
                    )}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-border-variant">
              {rows.map((row, rIdx) => (
                <tr key={rIdx} className="hover:bg-surface/40">
                  {headers.map((_, cIdx) => (
                    <td
                      key={cIdx}
                      className="px-3.5 py-2.5 align-top text-xs leading-6 text-subtext"
                    >
                      {renderInline(
                        row[cIdx] || "",
                        citationIndex,
                        citationsById,
                        onSelectPaper,
                        `${key}-r-${rIdx}-${cIdx}`,
                      )}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    // Blockquote
    if (trimmed.startsWith(">")) {
      const qLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith(">")) {
        qLines.push(lines[i].trim().replace(/^>\s?/, ""));
        i++;
      }
      const key = `bq-${blockIdx++}`;
      blocks.push(
        <blockquote
          key={key}
          className="my-3 rounded-r-xl border-s-2 border-primary bg-highlight/50 px-4 py-3 text-sm leading-7 text-pretty text-text"
        >
          {renderInline(
            qLines.join(" "),
            citationIndex,
            citationsById,
            onSelectPaper,
            key,
          )}
        </blockquote>,
      );
      continue;
    }

    // Unordered list
    if (/^[-*•]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*•]\s+/.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(/^[-*•]\s+/, ""));
        i++;
      }
      const key = `ul-${blockIdx++}`;
      blocks.push(
        <ul
          key={key}
          className={`my-2.5 mb-0 list-disc space-y-1.5 ps-5 ${
            compact ? "text-sm leading-7" : "text-base leading-8"
          } text-subtext`}
        >
          {items.map((it, idx) => (
            <li key={idx}>
              {renderInline(
                it,
                citationIndex,
                citationsById,
                onSelectPaper,
                `${key}-${idx}`,
              )}
            </li>
          ))}
        </ul>,
      );
      continue;
    }

    // Ordered list
    if (/^\d+\.\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(/^\d+\.\s+/, ""));
        i++;
      }
      const key = `ol-${blockIdx++}`;
      blocks.push(
        <ol
          key={key}
          className={`my-2.5 mb-0 list-decimal space-y-1.5 ps-5 ${
            compact ? "text-sm leading-7" : "text-base leading-8"
          } text-subtext`}
        >
          {items.map((it, idx) => (
            <li key={idx}>
              {renderInline(
                it,
                citationIndex,
                citationsById,
                onSelectPaper,
                `${key}-${idx}`,
              )}
            </li>
          ))}
        </ol>,
      );
      continue;
    }

    // Sub-heading inside section
    if (/^####\s+/.test(trimmed)) {
      const key = `h4-${blockIdx++}`;
      blocks.push(
        <h5 key={key} className="mt-4 mb-1 text-sm font-semibold text-text">
          {trimmed.replace(/^####\s+/, "")}
        </h5>,
      );
      i++;
      continue;
    }

    // Standard paragraph (join consecutive plain lines until blank/special line)
    const pLines: string[] = [];
    while (i < lines.length) {
      const l = lines[i].trim();
      if (
        !l ||
        l.startsWith(">") ||
        /^[-*•]\s+/.test(l) ||
        /^\d+\.\s+/.test(l) ||
        /^####\s+/.test(l) ||
        (l.includes("|") &&
          i + 1 < lines.length &&
          isTableSeparator(lines[i + 1]))
      ) {
        break;
      }
      pLines.push(l);
      i++;
    }
    const key = `p-${blockIdx++}`;
    blocks.push(
      <p
        key={key}
        className={`m-0 text-pretty ${
          compact
            ? "text-sm leading-7 text-subtext"
            : "text-base leading-8 text-text"
        }`}
      >
        {renderInline(
          pLines.join(" "),
          citationIndex,
          citationsById,
          onSelectPaper,
          key,
        )}
      </p>,
    );
  }

  return <div className={compact ? "space-y-3" : "space-y-4"}>{blocks}</div>;
}
