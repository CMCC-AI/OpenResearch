export type MathSegment =
  | { type: "text"; value: string }
  | { type: "math"; value: string; display?: boolean }
  | { type: "sup"; value: string }
  | { type: "sub"; value: string }
  | { type: "link"; label: string; href: string };

const LATEX_OPERATOR_RE = /[\\^_{}=<>]/;
const CURRENCY_LIKE_RE = /^\d[\d,.]*(?:[kKmMbBtT%])?$/;
const SIMPLE_SUP_RE = /^\^(?:\{([A-Za-z0-9+\-*†‡]+)\}|([A-Za-z0-9+\-*]))$/;
const SIMPLE_SUB_RE = /^_(?:\{([A-Za-z0-9+\-*]+)\}|([A-Za-z0-9+\-*]))$/;

export function cleanAcademicProse(text: string): string {
  let out = text
    .replace(/\\href\{[^{}]*\}\{([^{}]*)\}/g, "$1")
    .replace(/\\url\{([^{}]*)\}/g, "$1");

  const macroRe =
    /\\(?:emph|textbf|textit|texttt|textsc|textrm|text|mathrm|mathsf|mathit|mbox)\{([^{}]*)\}/g;
  for (let pass = 0; pass < 3; pass += 1) {
    const next = out.replace(macroRe, "$1");
    if (next === out) break;
    out = next;
  }

  return out
    .replace(/\\(?:noindent|xspace|newline|par)\b/g, " ")
    .replace(/\\\\/g, " ")
    .replace(/\\%/g, "%")
    .replace(/\\&/g, "&")
    .replace(/\\\$/g, "$")
    .replace(/\\_/g, "_")
    .replace(/\\#/g, "#")
    .replace(/\\[,;:! ]/g, " ")
    .replace(/~/g, " ")
    .replace(/``/g, '"')
    .replace(/''/g, '"')
    .replace(/---/g, "—")
    .replace(/--/g, "–")
    .replace(/[{}]/g, "");
}

function isLikelyMathBody(body: string): boolean {
  if (!body || /^\s|\s$/.test(body)) return false;
  if (LATEX_OPERATOR_RE.test(body)) return true;
  if (CURRENCY_LIKE_RE.test(body)) return false;
  // Reject multi-word English prose accidentally spanning two currency amounts.
  if (/\s/.test(body) && !/[+\-*/=<>^_\\]/.test(body)) return false;
  return /^[A-Za-z0-9+\-*/().,\s]+$/.test(body) && body.length <= 40;
}

function pushMathBody(segments: MathSegment[], body: string, display: boolean) {
  if (!display) {
    const supMatch = SIMPLE_SUP_RE.exec(body);
    if (supMatch) {
      segments.push({ type: "sup", value: supMatch[1] ?? supMatch[2] ?? "" });
      return;
    }
    const subMatch = SIMPLE_SUB_RE.exec(body);
    if (subMatch) {
      segments.push({ type: "sub", value: subMatch[1] ?? subMatch[2] ?? "" });
      return;
    }
  }
  segments.push({ type: "math", value: body, display });
}

/**
 * Split a paper title or abstract into plain-text, superscript/subscript, Markdown link,
 * and LaTeX math segments (`$$...$$`, `\(...\)`, and `$...$`) without mistaking prices for math.
 */
export function parseMathSegments(input: string): MathSegment[] {
  if (!input) return [];
  const segments: MathSegment[] = [];
  let textBuf = "";
  let i = 0;

  const flushText = () => {
    if (textBuf) {
      segments.push({ type: "text", value: cleanAcademicProse(textBuf) });
      textBuf = "";
    }
  };

  while (i < input.length) {
    // Escaped dollar `\$` stays literal prose.
    if (input[i] === "\\" && input[i + 1] === "$") {
      textBuf += "\\$";
      i += 2;
      continue;
    }

    // Inline LaTeX \textsuperscript{...} / \textsubscript{...}
    if (input.startsWith("\\textsuperscript{", i)) {
      const close = input.indexOf("}", i + 17);
      if (close !== -1) {
        flushText();
        segments.push({ type: "sup", value: input.slice(i + 17, close).trim() });
        i = close + 1;
        continue;
      }
    }
    if (input.startsWith("\\textsubscript{", i)) {
      const close = input.indexOf("}", i + 15);
      if (close !== -1) {
        flushText();
        segments.push({ type: "sub", value: input.slice(i + 15, close).trim() });
        i = close + 1;
        continue;
      }
    }

    // Inline Markdown links `[label](https://...)`
    if (input[i] === "[") {
      const mid = input.indexOf("](", i + 1);
      if (mid !== -1 && mid - i <= 120) {
        const label = input.slice(i + 1, mid);
        if (!label.includes("\n") && !label.includes("[")) {
          const closeParen = input.indexOf(")", mid + 2);
          if (closeParen !== -1 && closeParen - mid <= 260) {
            const href = input.slice(mid + 2, closeParen).trim();
            if (/^https?:\/\/\S+$/i.test(href) && !href.includes("[") && !href.includes("]")) {
              flushText();
              segments.push({ type: "link", label: cleanAcademicProse(label) || href, href });
              i = closeParen + 1;
              continue;
            }
          }
        }
      }
    }

    // Inline `\(...\)`
    if (input[i] === "\\" && input[i + 1] === "(") {
      const close = input.indexOf("\\)", i + 2);
      if (close !== -1 && close > i + 2) {
        flushText();
        pushMathBody(segments, input.slice(i + 2, close).trim(), false);
        i = close + 2;
        continue;
      }
    }

    // Display `$$...$$`
    if (input[i] === "$" && input[i + 1] === "$") {
      const close = input.indexOf("$$", i + 2);
      if (close !== -1 && close > i + 2) {
        flushText();
        pushMathBody(segments, input.slice(i + 2, close).trim(), true);
        i = close + 2;
        continue;
      }
    }

    // Inline `$...$`
    if (input[i] === "$") {
      let close = i + 1;
      let found = -1;
      while (close < input.length) {
        if (input[close] === "\\" && close + 1 < input.length) {
          close += 2;
          continue;
        }
        if (input[close] === "\n") break;
        if (input[close] === "$") {
          found = close;
          break;
        }
        close += 1;
      }
      if (found !== -1) {
        const body = input.slice(i + 1, found);
        if (isLikelyMathBody(body)) {
          flushText();
          pushMathBody(segments, body, false);
          i = found + 1;
          continue;
        }
      }
    }

    textBuf += input[i];
    i += 1;
  }

  flushText();
  return segments;
}
