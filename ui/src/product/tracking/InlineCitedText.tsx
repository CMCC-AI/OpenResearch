import type { ReactNode } from "react";
import { m } from "../../paraglide/messages.js";
import type { TrackingDeliveryItem } from "./trackingTypes";

interface InlineCitedTextProps {
  text: string;
  citationIndex: Record<string, number>;
  citationsById: Record<string, TrackingDeliveryItem>;
  onSelectPaper: (paperId: string) => void;
}

export function InlineCitedText({
  text,
  citationIndex,
  citationsById,
  onSelectPaper,
}: InlineCitedTextProps) {
  const parts = String(text || "").split(/(\[\[[^\[\]\s]{2,48}\]\])/g);
  const nodes: ReactNode[] = parts.map((segment, idx) => {
    const match = /^\[\[([^\[\]\s]{2,48})\]\]$/.exec(segment);
    if (!match) {
      return <span key={idx}>{segment}</span>;
    }
    const paperId = match[1];
    const num = citationIndex[paperId];
    const item = citationsById[paperId];
    if (!num) return null;
    const title = item?.paper.title || paperId;
    return (
      <button
        key={`${paperId}-${idx}`}
        type="button"
        title={`[${num}] ${title}`}
        aria-label={m.tracking_cite_aria({ num, title })}
        onClick={() => onSelectPaper(paperId)}
        className="mx-0.5 inline-flex h-4.5 min-w-4.5 cursor-pointer items-center justify-center rounded px-1 align-super font-mono text-xs font-medium leading-none tabular-nums bg-primary-subtle text-primary transition-colors hover:bg-primary hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
      >
        {num}
      </button>
    );
  });
  return <>{nodes}</>;
}
