export interface MathSegment {
  type: "text" | "math";
  value: string;
  display?: boolean;
}

const LATEX_OPERATOR_RE = /[\\^_{}=<>]/;
const CURRENCY_LIKE_RE = /^\d[\d,.]*(?:[kKmMbBtT%])?$/;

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
    .replace(/\\%/g, "%")
    .replace(/\\&/g, "&")
    .replace(/\\\$/g, "$")
    .replace(/\\_/g, "_")
    .replace(/\\#/g, "#")
    .replace(/\\[,;:!]/g, " ")
    .replace(/~/g, " ")
    .replace(/``/g, '"')
    .replace(/''/g, '"')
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

/**
 * Split a paper title or abstract into plain-text and LaTeX math segments
 * (`$$...$$`, `\(...\)`, and `$...$`) without mistaking prices for math.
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

    // Inline `\(...\)`
    if (input[i] === "\\" && input[i + 1] === "(") {
      const close = input.indexOf("\\)", i + 2);
      if (close !== -1 && close > i + 2) {
        flushText();
        segments.push({ type: "math", value: input.slice(i + 2, close).trim(), display: false });
        i = close + 2;
        continue;
      }
    }

    // Display `$$...$$`
    if (input[i] === "$" && input[i + 1] === "$") {
      const close = input.indexOf("$$", i + 2);
      if (close !== -1 && close > i + 2) {
        flushText();
        segments.push({ type: "math", value: input.slice(i + 2, close).trim(), display: true });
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
          segments.push({ type: "math", value: body, display: false });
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
