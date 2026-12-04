import katex from "katex";
import { useMemo } from "react";
import { parseMathSegments } from "./mathTextParser";

export function MathText({ text, className }: { text: string; className?: string }) {
  const segments = useMemo(() => parseMathSegments(text), [text]);
  return (
    <span className={className}>
      {segments.map((seg, index) => {
        if (seg.type === "text") {
          return <span key={index}>{seg.value}</span>;
        }
        const html = katex.renderToString(seg.value, {
          output: "html",
          throwOnError: false,
          strict: false,
          displayMode: Boolean(seg.display),
        });
        return (
          <span
            key={index}
            className={seg.display ? "my-1 block overflow-x-auto" : "inline-block align-baseline"}
            dangerouslySetInnerHTML={{ __html: html }}
          />
        );
      })}
    </span>
  );
}
