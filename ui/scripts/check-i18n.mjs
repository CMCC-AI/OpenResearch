import { existsSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const uiDir = dirname(dirname(fileURLToPath(import.meta.url)));
const srcDir = join(uiDir, "src");
const allowlistPath = join(uiDir, "scripts/i18n-allowlist.json");
const updateAllowlist = process.argv.includes("--update-allowlist");

const settings = await readJson(join(uiDir, "project.inlang/settings.json"));
const catalogs = new Map();
const errors = [];

for (const locale of settings.locales) {
  const file = join(uiDir, "messages", `${locale}.json`);
  try {
    catalogs.set(locale, await readJson(file));
  } catch (error) {
    errors.push(`${locale}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

const base = catalogs.get(settings.baseLocale);
if (!base) {
  errors.push(`Base locale catalog is unavailable: ${settings.baseLocale}`);
} else {
  const baseKeys = messageKeys(base);
  for (const [locale, catalog] of catalogs) {
    const keys = messageKeys(catalog);
    const missing = baseKeys.filter((key) => !keys.includes(key));
    const unexpected = keys.filter((key) => !baseKeys.includes(key));
    const invalid = keys.filter(
      (key) => typeof catalog[key] !== "string" || catalog[key].trim() === "",
    );
    const placeholderMismatch = keys.filter(
      (key) =>
        typeof catalog[key] === "string" &&
        placeholders(catalog[key]).join(",") !== placeholders(base[key]).join(","),
    );
    const entities = keys.filter(
      (key) => typeof catalog[key] === "string" && /&(?:apos|quot|amp|lt|gt);/.test(catalog[key]),
    );
    if (missing.length) errors.push(`${locale}: missing keys: ${missing.join(", ")}`);
    if (unexpected.length) errors.push(`${locale}: unexpected keys: ${unexpected.join(", ")}`);
    if (invalid.length) errors.push(`${locale}: empty or non-string values: ${invalid.join(", ")}`);
    if (placeholderMismatch.length) errors.push(`${locale}: placeholder mismatch: ${placeholderMismatch.join(", ")}`);
    if (entities.length) errors.push(`${locale}: HTML entities must be decoded: ${entities.join(", ")}`);
  }
}

// 1. Check index.html pre-paint supported locales match project.inlang/settings.json
const indexHtmlPath = join(uiDir, "index.html");
if (existsSync(indexHtmlPath)) {
  try {
    const indexHtml = await readFile(indexHtmlPath, "utf8");
    const match = /var\s+supported\s*=\s*(\[[^\]]+\])/.exec(indexHtml);
    if (!match) {
      errors.push("index.html: missing `var supported = [...]` locale list");
    } else {
      const htmlLocales = JSON.parse(match[1]);
      if (JSON.stringify(htmlLocales) !== JSON.stringify(settings.locales)) {
        errors.push(
          `index.html: supported locales ${JSON.stringify(htmlLocales)} do not match project.inlang/settings.json ${JSON.stringify(settings.locales)}`,
        );
      }
    }
  } catch (error) {
    errors.push(`index.html: ${error instanceof Error ? error.message : String(error)}`);
  }
}

// 2. Scan ui/src for CJK in non-comment lines and CSS localized attribute selectors
const CJK_RE = /[\u4e00-\u9fff]/;
const CSS_LOCALIZED_ATTR_RE = /\[(?:aria-label|title)\s*[*^$~|]?=\s*["'][^"']*[\u4e00-\u9fff][^"']*["']\]/g;
const SOURCE_EXT_RE = /\.(?:ts|tsx|json|css)$/;

if (existsSync(srcDir)) {
  const currentCounts = {};
  const files = await walkSourceFiles(srcDir);
  for (const file of files) {
    const rel = relative(uiDir, file).replace(/\\/g, "/");
    const raw = await readFile(file, "utf8");
    const stripped = file.endsWith(".json")
      ? raw
      : stripComments(raw, file.endsWith(".css"));

    if (file.endsWith(".css")) {
      const badSelectors = stripped.match(CSS_LOCALIZED_ATTR_RE);
      if (badSelectors) {
        errors.push(`${rel}: CSS selector must not match localized attribute text: ${badSelectors.join(", ")}`);
      }
    }

    let cjkLines = 0;
    const rawLines = raw.split("\n");
    for (const line of stripped.split("\n")) {
      if (CJK_RE.test(line)) cjkLines += 1;
    }
    if (cjkLines > 0) {
      currentCounts[rel] = cjkLines;
    }

    // `\uXXXX`-escaped CJK inside string/template literals would bypass CJK_RE above.
    // Allow legacy matching constants (e.g. comparing stored Chinese titles) only
    // when the source line explicitly opts out with `i18n-legacy-cjk`.
    for (const lineNumber of escapedCjkStringLines(stripped)) {
      if (rawLines[lineNumber - 1]?.includes("i18n-legacy-cjk")) continue;
      errors.push(
        `${rel}:${lineNumber}: escaped CJK text in a string literal; localize it or mark intentional legacy matching with i18n-legacy-cjk`,
      );
    }
  }

  if (updateAllowlist) {
    const sorted = Object.fromEntries(
      Object.entries(currentCounts).sort(([a], [b]) => a.localeCompare(b)),
    );
    await writeFile(allowlistPath, `${JSON.stringify(sorted, null, 2)}\n`, "utf8");
    console.log(`Updated ${relative(uiDir, allowlistPath)} (${Object.keys(sorted).length} files).`);
  } else {
    let allowlist = null;
    try {
      allowlist = await readJson(allowlistPath);
    } catch (error) {
      errors.push(`i18n-allowlist.json: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (allowlist) {
      for (const [rel, count] of Object.entries(currentCounts).sort(([a], [b]) => a.localeCompare(b))) {
        if (!(rel in allowlist)) {
          errors.push(`${rel}: new hardcoded CJK text (${count} line${count === 1 ? "" : "s"}); move to ui/messages/*.json`);
        } else if (count > allowlist[rel]) {
          errors.push(`${rel}: CJK lines increased (${count} > baseline ${allowlist[rel]})`);
        }
      }
      for (const rel of Object.keys(allowlist).sort()) {
        if (!(rel in currentCounts)) {
          errors.push(`${rel}: cleaned up! Remove from scripts/i18n-allowlist.json`);
        }
      }
    }
  }
}

if (errors.length) {
  console.error(`Localization lint failed:\n${errors.map((error) => `- ${error}`).join("\n")}`);
  process.exitCode = 1;
}

async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    throw new Error(`${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function messageKeys(catalog) {
  return Object.keys(catalog)
    .filter((key) => !key.startsWith("$"))
    .sort();
}

function placeholders(message) {
  if (typeof message !== "string") return [];
  return [...message.matchAll(/\{([A-Za-z][A-Za-z0-9_]*)\}/g)]
    .map((match) => match[1])
    .sort();
}

async function walkSourceFiles(dir) {
  const result = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "paraglide" || entry.name === "node_modules") continue;
      result.push(...(await walkSourceFiles(full)));
    } else if (SOURCE_EXT_RE.test(entry.name)) {
      result.push(full);
    }
  }
  return result;
}

/**
 * Return 1-based line numbers of string/template literals containing a
 * `\uXXXX` escape that decodes into the CJK Unified Ideographs block.
 */
function escapedCjkStringLines(source) {
  const lines = new Set();
  let line = 1;
  let quote = null;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === "\n") line += 1;
    if (quote) {
      if (ch === "\\" && source[i + 1] === "u") {
        const hex = source.slice(i + 2, i + 6);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          const code = Number.parseInt(hex, 16);
          if (code >= 0x4e00 && code <= 0x9fff) lines.add(line);
          i += 5;
          continue;
        }
      }
      if (ch === "\\") {
        if (source[i + 1] !== "\n") i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
    }
  }
  return [...lines].sort((a, b) => a - b);
}

/**
 * Strip `/* ... *\/` block comments and (for non-CSS files) `// ...` line comments
 * while preserving newlines and ignoring comment markers inside quoted strings.
 */
function stripComments(source, isCss) {
  let out = "";
  let i = 0;
  let quote = null;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (quote) {
      out += ch;
      if (ch === "\\" && i + 1 < source.length) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'" || (!isCss && ch === "`")) {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") out += "\n";
        i += 1;
      }
      i += 2;
      continue;
    }
    if (!isCss && ch === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}
