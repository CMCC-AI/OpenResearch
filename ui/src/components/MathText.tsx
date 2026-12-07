import katex from "katex";
import { useMemo } from "react";
import { parseMathSegments } from "./mathTextParser";

export function MathText({
  text,
  className,
  disableLinks = false,
}: {
  text: string;
  className?: string;
  disableLinks?: boolean;
}) {
  const segments = useMemo(() => parseMathSegments(text), [text]);
  return (
    <span className={className}>
      {segments.map((seg, index) => {
        if (seg.type === "text") {
          return <span key={index}>{seg.value}</span>;
        }
        if (seg.type === "sup") {
          return (
            <sup key={index} className="ml-0.5 text-xs font-normal leading-none">
              {seg.value}
            </sup>
          );
        }
        if (seg.type === "sub") {
          return (
            <sub key={index} className="ml-0.5 text-xs font-normal leading-none">
              {seg.value}
            </sub>
          );
        }
        if (seg.type === "link") {
          if (disableLinks) {
            return <span key={index}>{seg.label}</span>;
          }
          return (
            <a
              key={index}
              href={seg.href}
              target="_blank"
              rel="noopener noreferrer"
              className="text-primary underline-offset-2 hover:underline"
            >
              {seg.label}
            </a>
          );
        }
        const tex = seg.value.startsWith("^") || seg.value.startsWith("_") ? `{}${seg.value}` : seg.value;
        const html = katex.renderToString(tex, {
          output: "html",
          throwOnError: false,
          strict: false,
          displayMode: Boolean(seg.display),
        });
        return (
          <span
            key={index}
            className={seg.display ? "my-1 block overflow-x-auto" : "inline align-baseline"}
            dangerouslySetInnerHTML={{ __html: html }}
          />
        );
      })}
    </span>
  );
}
